//! Source registry, circuit breaker and deterministic candidate selection.
//! No source sees another source's credentials or candidates.

use crate::source_health::SourceHealthService;
use crate::{ServiceError, SourceError};
use chrono::{DateTime, Utc};
use sc_core::{StreamCandidate, StreamProtocol};
use sc_sources::{SourceInfo, SourceRequest, StreamSource};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

pub struct SourceService {
    sources: Vec<Arc<dyn StreamSource>>,
    health: SourceHealthService,
}

impl SourceService {
    pub fn new(sources: Vec<Arc<dyn StreamSource>>, health: SourceHealthService) -> Self {
        Self { sources, health }
    }

    pub fn health(&self) -> &SourceHealthService {
        &self.health
    }

    pub fn sources(&self) -> &[Arc<dyn StreamSource>] {
        &self.sources
    }

    pub fn add_source(&mut self, source: Arc<dyn StreamSource>) -> Result<(), ServiceError> {
        if self.sources.iter().any(|s| s.id() == source.id()) {
            return Err(ServiceError::Invalid(format!(
                "source id '{}' is already registered",
                source.id()
            )));
        }
        self.sources.push(source);
        Ok(())
    }

    pub fn get_source(&self, source_id: &str) -> Option<&Arc<dyn StreamSource>> {
        self.sources.iter().find(|s| s.id() == source_id)
    }

    async fn probe_source(
        &self,
        source: &Arc<dyn StreamSource>,
        now: DateTime<Utc>,
    ) -> Result<SourceInfo, ServiceError> {
        if !self.health.can_attempt(source.id(), now)? {
            return Err(ServiceError::CircuitOpen(source.id().to_owned()));
        }
        let started = Instant::now();
        match source.probe().await {
            Ok(info) => {
                self.health
                    .record_success(source.id(), now, Some(latency_ms(started)), None)?;
                Ok(info)
            }
            Err(error) => {
                self.health.record_failure(
                    source.id(),
                    now,
                    &error.to_string(),
                    Some(latency_ms(started)),
                )?;
                Err(ServiceError::Source(error))
            }
        }
    }

    /// Probe every registered source. A failed source does not abort the list:
    /// its error is returned alongside the others' results.
    pub async fn probe_all(
        &self,
        now: DateTime<Utc>,
    ) -> Vec<(String, Result<SourceInfo, ServiceError>)> {
        let mut results = Vec::with_capacity(self.sources.len());
        for source in &self.sources {
            results.push((source.id().to_owned(), self.probe_source(source, now).await));
        }
        results
    }

    pub async fn candidates_from(
        &self,
        source_id: &str,
        request: &SourceRequest,
        now: DateTime<Utc>,
    ) -> Result<Vec<StreamCandidate>, ServiceError> {
        let source = self
            .get_source(source_id)
            .ok_or_else(|| ServiceError::NotFound(format!("source '{source_id}'")))?;
        if !self.health.can_attempt(source.id(), now)? {
            return Err(ServiceError::CircuitOpen(source_id.to_owned()));
        }
        let started = Instant::now();
        match source.candidates(request).await {
            Ok(candidates) => {
                self.health
                    .record_success(source.id(), now, Some(latency_ms(started)), None)?;
                Ok(candidates)
            }
            Err(error) => {
                self.health.record_failure(
                    source.id(),
                    now,
                    &error.to_string(),
                    Some(latency_ms(started)),
                )?;
                Err(ServiceError::Source(error))
            }
        }
    }

    /// Ask every healthy source and merge their candidates. Individual source
    /// failures are recorded in health and otherwise ignored.
    pub async fn candidates_all(
        &self,
        request: &SourceRequest,
        now: DateTime<Utc>,
    ) -> Result<Vec<StreamCandidate>, ServiceError> {
        let mut all = Vec::new();
        for source in &self.sources {
            if !self.health.can_attempt(source.id(), now)? {
                continue;
            }
            if let Ok(mut candidates) = self.candidates_from(source.id(), request, now).await {
                all.append(&mut candidates);
            }
        }
        Ok(all)
    }

    /// Pick the best non-expired candidate: last known good first, then higher
    /// resolution, then direct/local before adaptive HLS, then stable id.
    pub async fn select_candidate(
        &self,
        request: &SourceRequest,
        now: DateTime<Utc>,
    ) -> Result<Option<StreamCandidate>, ServiceError> {
        let mut candidates = self.candidates_all(request, now).await?;
        candidates.retain(|candidate| !candidate.is_expired(now));
        let mut last_good = HashMap::new();
        for health in self.health.list()? {
            if let Some(candidate_id) = health.last_good_candidate_id {
                last_good.insert(health.source_id, candidate_id);
            }
        }
        candidates.sort_by(|left, right| {
            let left_good = last_good
                .get(&left.source_id)
                .is_some_and(|id| id == left.id.as_str());
            let right_good = last_good
                .get(&right.source_id)
                .is_some_and(|id| id == right.id.as_str());
            right_good
                .cmp(&left_good)
                .then_with(|| {
                    right
                        .quality
                        .height
                        .unwrap_or(0)
                        .cmp(&left.quality.height.unwrap_or(0))
                })
                .then_with(|| protocol_rank(left.protocol).cmp(&protocol_rank(right.protocol)))
                .then_with(|| left.id.as_str().cmp(right.id.as_str()))
        });
        let selected = candidates.into_iter().next();
        if let Some(candidate) = &selected {
            self.health
                .mark_last_good(&candidate.source_id, candidate.id.as_str(), now)?;
        }
        Ok(selected)
    }
}

fn latency_ms(started: Instant) -> u32 {
    u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX)
}

fn protocol_rank(protocol: StreamProtocol) -> u8 {
    match protocol {
        StreamProtocol::Local => 3,
        StreamProtocol::Progressive => 2,
        StreamProtocol::Hls => 1,
    }
}

/// Convenience: whether an error is a policy-style rejection from a source.
pub fn is_policy_error(error: &SourceError) -> bool {
    matches!(error, SourceError::Policy(_))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SourceHealthPolicy;
    use async_trait::async_trait;
    use chrono::TimeZone;
    use sc_core::{CandidateId, Quality, SourceOrigin, StreamProtocol};
    use sc_sources::SourceKind;
    use sc_store::Store;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    fn at(secs: i64) -> DateTime<Utc> {
        Utc.timestamp_opt(secs, 0).unwrap()
    }

    fn candidate(source: &str, id: &str, height: u16) -> StreamCandidate {
        StreamCandidate {
            id: CandidateId::new(format!("{source}:{id}")).unwrap(),
            source_id: source.into(),
            title: format!("Title {id}"),
            url: url::Url::parse(&format!("https://cdn.example.com/{id}.mp4")).unwrap(),
            protocol: StreamProtocol::Progressive,
            quality: Quality {
                height: Some(height),
                bitrate_kbps: None,
            },
            audio_languages: vec!["ru".into()],
            subtitle_languages: vec![],
            headers: Default::default(),
            expires_at: None,
            origin: SourceOrigin::builtin(),
        }
    }

    struct FakeSource {
        id: String,
        candidates: Vec<StreamCandidate>,
        fail: AtomicBool,
        calls: AtomicUsize,
        probes: AtomicUsize,
    }

    impl FakeSource {
        fn new(id: &str, candidates: Vec<StreamCandidate>) -> Arc<Self> {
            Arc::new(Self {
                id: id.into(),
                candidates,
                fail: AtomicBool::new(false),
                calls: AtomicUsize::new(0),
                probes: AtomicUsize::new(0),
            })
        }
    }

    #[async_trait]
    impl StreamSource for FakeSource {
        fn id(&self) -> &str {
            &self.id
        }

        fn display_name(&self) -> &str {
            &self.id
        }

        fn kind(&self) -> SourceKind {
            SourceKind::Manual
        }

        async fn probe(&self) -> Result<SourceInfo, SourceError> {
            self.probes.fetch_add(1, Ordering::SeqCst);
            if self.fail.load(Ordering::SeqCst) {
                return Err(SourceError::Network("offline".into()));
            }
            Ok(SourceInfo {
                id: self.id.clone(),
                display_name: self.id.clone(),
                kind: SourceKind::Manual,
                available: true,
                description: None,
            })
        }

        async fn candidates(
            &self,
            _request: &SourceRequest,
        ) -> Result<Vec<StreamCandidate>, SourceError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.fail.load(Ordering::SeqCst) {
                return Err(SourceError::Network("offline".into()));
            }
            Ok(self.candidates.clone())
        }
    }

    fn service_with(sources: Vec<Arc<FakeSource>>) -> SourceService {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let health = SourceHealthService::new(store, SourceHealthPolicy::default());
        let dyn_sources: Vec<Arc<dyn StreamSource>> = sources
            .into_iter()
            .map(|source| source as Arc<dyn StreamSource>)
            .collect();
        SourceService::new(dyn_sources, health)
    }

    #[tokio::test]
    async fn circuit_opens_after_three_failures_and_allows_half_open_retry() {
        let fake = FakeSource::new("bad", vec![]);
        fake.fail.store(true, Ordering::SeqCst);
        let service = service_with(vec![fake.clone()]);
        for second in 0..3 {
            assert!(service
                .candidates_all(&SourceRequest::default(), at(second))
                .await
                .unwrap()
                .is_empty());
        }
        assert_eq!(fake.calls.load(Ordering::SeqCst), 3);
        assert!(service
            .candidates_all(&SourceRequest::default(), at(3))
            .await
            .unwrap()
            .is_empty());
        assert_eq!(fake.calls.load(Ordering::SeqCst), 3);
        assert!(!service.health().can_attempt("bad", at(61)).unwrap());
        assert!(service.health().can_attempt("bad", at(62)).unwrap());

        fake.fail.store(false, Ordering::SeqCst);
        let candidates = service
            .candidates_all(&SourceRequest::default(), at(62))
            .await
            .unwrap();
        assert!(candidates.is_empty());
        assert_eq!(fake.calls.load(Ordering::SeqCst), 4);
        let health = service.health().get("bad").unwrap().unwrap();
        assert_eq!(health.consecutive_failures, 0);
        assert_eq!(health.circuit_open_until, None);
    }

    #[tokio::test]
    async fn failing_source_does_not_hide_healthy_source() {
        let bad = FakeSource::new("bad", vec![]);
        bad.fail.store(true, Ordering::SeqCst);
        let good = FakeSource::new("good", vec![candidate("good", "a", 1080)]);
        let service = service_with(vec![bad, good]);
        let all = service
            .candidates_all(&SourceRequest::default(), at(0))
            .await
            .unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].source_id, "good");
        assert_eq!(
            service
                .health()
                .get("bad")
                .unwrap()
                .unwrap()
                .consecutive_failures,
            1
        );
    }

    #[tokio::test]
    async fn selection_prefers_quality_then_last_good_and_skips_expired() {
        let fake = FakeSource::new(
            "s",
            vec![
                candidate("s", "720", 720),
                candidate("s", "1080", 1080),
                StreamCandidate {
                    expires_at: Some(at(5)),
                    ..candidate("s", "2160", 2160)
                },
            ],
        );
        let service = service_with(vec![fake]);
        let chosen = service
            .select_candidate(&SourceRequest::default(), at(10))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(chosen.id.as_str(), "s:1080");
        service
            .health()
            .mark_last_good("s", "s:720", at(10))
            .unwrap();
        let chosen = service
            .select_candidate(&SourceRequest::default(), at(10))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(chosen.id.as_str(), "s:720");
    }

    #[tokio::test]
    async fn probe_updates_health_and_respects_cooldown() {
        let fake = FakeSource::new("s", vec![]);
        let service = service_with(vec![fake.clone()]);
        let results = service.probe_all(at(0)).await;
        assert!(results[0].1.is_ok());
        assert_eq!(fake.probes.load(Ordering::SeqCst), 1);
        fake.fail.store(true, Ordering::SeqCst);
        for second in 1..=3 {
            let _ = service.probe_all(at(second)).await;
        }
        assert_eq!(fake.probes.load(Ordering::SeqCst), 4);
        let results = service.probe_all(at(3)).await;
        assert!(matches!(results[0].1, Err(ServiceError::CircuitOpen(_))));
        assert_eq!(fake.probes.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn duplicate_source_id_is_rejected() {
        let source = FakeSource::new("dup", vec![]);
        let mut service = service_with(vec![source.clone()]);
        assert!(service.add_source(source.clone()).is_err());
    }
}

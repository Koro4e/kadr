//! Per-source circuit breaker persisted in the store. Health is advisory: the
//! policy decides how many consecutive failures open the circuit and how long
//! to leave it open before a half-open retry is allowed.

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use sc_core::SourceHealth;
use sc_store::{Store, StoreError};
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SourceHealthPolicy {
    pub failure_threshold: u32,
    pub cooldown: Duration,
}

impl Default for SourceHealthPolicy {
    fn default() -> Self {
        Self {
            failure_threshold: 3,
            cooldown: Duration::from_secs(60),
        }
    }
}

impl SourceHealthPolicy {
    pub fn new(failure_threshold: u32, cooldown: Duration) -> Self {
        Self {
            failure_threshold: failure_threshold.max(1),
            cooldown,
        }
    }

    fn cooldown_chrono(self) -> ChronoDuration {
        ChronoDuration::from_std(self.cooldown).unwrap_or_else(|_| ChronoDuration::seconds(60))
    }
}

#[derive(Clone)]
pub struct SourceHealthService {
    store: Arc<Store>,
    policy: SourceHealthPolicy,
}

impl SourceHealthService {
    pub fn new(store: Arc<Store>, policy: SourceHealthPolicy) -> Self {
        Self { store, policy }
    }

    pub fn policy(&self) -> SourceHealthPolicy {
        self.policy
    }

    pub fn get(&self, source_id: &str) -> Result<Option<SourceHealth>, StoreError> {
        self.store.get_source_health(source_id)
    }

    pub fn list(&self) -> Result<Vec<SourceHealth>, StoreError> {
        self.store.list_source_health()
    }

    /// True when an attempt may be made now. An expired circuit is half-open:
    /// the next attempt is let through, and its result either closes the
    /// circuit again (failure) or resets it (success).
    pub fn can_attempt(&self, source_id: &str, now: DateTime<Utc>) -> Result<bool, StoreError> {
        Ok(self
            .store
            .get_source_health(source_id)?
            .map_or(true, |health| !health.circuit_is_open(now)))
    }

    pub fn record_success(
        &self,
        source_id: &str,
        now: DateTime<Utc>,
        latency_ms: Option<u32>,
        candidate_id: Option<&str>,
    ) -> Result<SourceHealth, StoreError> {
        let mut health = self
            .store
            .get_source_health(source_id)?
            .unwrap_or_else(|| SourceHealth::new(source_id));
        health.consecutive_failures = 0;
        health.circuit_open_until = None;
        health.last_success_at = Some(now);
        health.last_error = None;
        health.last_latency_ms = latency_ms;
        if let Some(candidate_id) = candidate_id.filter(|id| !id.trim().is_empty()) {
            health.last_good_candidate_id = Some(candidate_id.to_owned());
        }
        self.store.save_source_health(&health)?;
        Ok(health)
    }

    pub fn record_failure(
        &self,
        source_id: &str,
        now: DateTime<Utc>,
        error: &str,
        latency_ms: Option<u32>,
    ) -> Result<SourceHealth, StoreError> {
        let mut health = self
            .store
            .get_source_health(source_id)?
            .unwrap_or_else(|| SourceHealth::new(source_id));
        health.consecutive_failures = health.consecutive_failures.saturating_add(1);
        health.last_failure_at = Some(now);
        health.last_latency_ms = latency_ms;
        health.last_error = Some(sanitize_error(error));
        if health.consecutive_failures >= self.policy.failure_threshold {
            health.circuit_open_until = Some(now + self.policy.cooldown_chrono());
        }
        self.store.save_source_health(&health)?;
        Ok(health)
    }

    pub fn mark_last_good(
        &self,
        source_id: &str,
        candidate_id: &str,
        now: DateTime<Utc>,
    ) -> Result<SourceHealth, StoreError> {
        let mut health = self
            .store
            .get_source_health(source_id)?
            .unwrap_or_else(|| SourceHealth::new(source_id));
        health.last_good_candidate_id = Some(candidate_id.to_owned());
        if health.last_success_at.is_none() {
            health.last_success_at = Some(now);
        }
        self.store.save_source_health(&health)?;
        Ok(health)
    }
}

/// Last-resort scrub before an error string is persisted: control characters
/// are removed and anything that looks like an embedded credential key is
/// shortened to a fixed marker.
fn sanitize_error(error: &str) -> String {
    let mut clean = error
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(300)
        .collect::<String>();
    for needle in ["api_key=", "apikey=", "token=", "password=", "passwd="] {
        while let Some(index) = clean.to_ascii_lowercase().find(needle) {
            let end = clean[index..]
                .find(|c: char| c.is_whitespace() || c == '&' || c == '"' || c == '\'')
                .map(|offset| index + offset)
                .unwrap_or(clean.len());
            clean.replace_range(index..end, "[redacted]");
        }
    }
    clean.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use std::time::Duration;

    fn store() -> Arc<Store> {
        Arc::new(Store::open_in_memory().unwrap())
    }

    fn at(secs: i64) -> DateTime<Utc> {
        Utc.timestamp_opt(secs, 0).unwrap()
    }

    #[test]
    fn opens_after_three_failures_and_recovers_after_cooldown() {
        let service = SourceHealthService::new(store(), SourceHealthPolicy::default());
        assert!(service.can_attempt("s", at(0)).unwrap());
        for index in 0..2 {
            service
                .record_failure("s", at(index), "offline", None)
                .unwrap();
            assert!(service.can_attempt("s", at(index)).unwrap());
        }
        let health = service
            .record_failure("s", at(2), "still offline", None)
            .unwrap();
        assert_eq!(health.consecutive_failures, 3);
        assert_eq!(health.circuit_open_until, Some(at(62)));
        assert!(!service.can_attempt("s", at(61)).unwrap());
        assert!(service.can_attempt("s", at(62)).unwrap());
    }

    #[test]
    fn success_resets_failures_and_circuit() {
        let service = SourceHealthService::new(store(), SourceHealthPolicy::default());
        for index in 0..3 {
            service
                .record_failure("s", at(index), "offline", None)
                .unwrap();
        }
        assert!(!service.can_attempt("s", at(3)).unwrap());
        let health = service
            .record_success("s", at(4), Some(25), Some("candidate-1"))
            .unwrap();
        assert_eq!(health.consecutive_failures, 0);
        assert_eq!(health.circuit_open_until, None);
        assert_eq!(
            health.last_good_candidate_id.as_deref(),
            Some("candidate-1")
        );
        assert!(service.can_attempt("s", at(4)).unwrap());
    }

    #[test]
    fn policy_requires_at_least_one_failure() {
        let service =
            SourceHealthService::new(store(), SourceHealthPolicy::new(0, Duration::from_secs(5)));
        let health = service.record_failure("s", at(0), "boom", None).unwrap();
        assert_eq!(health.circuit_open_until, Some(at(5)));
    }

    #[test]
    fn persisted_errors_are_scrubbed() {
        let service = SourceHealthService::new(store(), SourceHealthPolicy::default());
        let health = service
            .record_failure(
                "s",
                at(0),
                "GET https://x/video?api_key=topsecret&static=true failed\n",
                None,
            )
            .unwrap();
        let message = health.last_error.unwrap();
        assert!(!message.contains("topsecret"));
        assert!(message.contains("[redacted]"));
    }
}

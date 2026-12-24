//! Source Hub: parallel provider fan-out with per-provider/total budgets,
//! cooperative cancellation, early return on the first valid candidate,
//! normalization, dedupe, scoring and a short-TTL search cache.
//! (docs/sources-engine.md §4)

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::task::JoinSet;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::scorer::now_ms;
use crate::models::{
    PreparedPlayback, Protocol, ProviderDescriptor, SearchQuery, StreamCandidate,
};
use crate::policy::{Policy, PolicyError};
use crate::provider::{CallCtx, Health, ProviderError, SourceProvider};
use crate::scorer::{self, ScoreInputs, UserPrefs};

/// Upper bound of catalog rows resolved per provider during `search`.
pub const MAX_ITEMS_PER_PROVIDER: usize = 8;
/// Search cache TTL bounds from §4 (15–60 s).
pub const CACHE_TTL_MIN_SECS: u64 = 15;
pub const CACHE_TTL_MAX_SECS: u64 = 60;
pub const CACHE_MAX_ENTRIES: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Budget {
    /// Time by which the first candidate is expected; a candidate arriving at
    /// any time before that is returned immediately.
    pub first_candidate_ms: u64,
    /// After the first valid candidate, how long to keep collecting from the
    /// remaining providers before answering. Providers that beat this window
    /// are included; slower ones are dropped.
    pub collect_after_first_ms: u64,
    /// Hard ceiling for a search with no valid candidate.
    pub search_total_ms: u64,
    /// Timeout of one provider call (search + resolve of its items).
    pub per_provider_ms: u64,
    /// Hard ceiling for `resolve`.
    pub resolve_ms: u64,
    /// Reserved for the F1 Prober (unused in F0).
    pub probe_cap_ms: u64,
}

impl Default for Budget {
    fn default() -> Self {
        Budget {
            first_candidate_ms: 2500,
            collect_after_first_ms: 1200,
            search_total_ms: 6000,
            per_provider_ms: 4000,
            resolve_ms: 5000,
            probe_cap_ms: 1500,
        }
    }
}

/// Stable candidate id: FNV-1a 64 of `provider|item_id|url`, hex prefix `c_`.
pub fn candidate_id(provider: &str, item_id: &str, url: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in provider.bytes().chain(b"|".iter().copied()).chain(item_id.bytes()).chain(b"|".iter().copied()).chain(url.bytes()) {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("c_{hash:016x}")
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct MetricsSnapshot {
    pub searches: u64,
    pub candidates: u64,
    pub errors: u64,
    pub avg_ms: u64,
    #[serde(default)]
    pub cache_hits: u64,
    #[serde(default)]
    pub resolves: u64,
    #[serde(default)]
    pub policy_rejections: u64,
}

#[derive(Default)]
struct MetricsInner {
    searches: u64,
    candidates: u64,
    errors: u64,
    total_ms: u64,
    timed_searches: u64,
    cache_hits: u64,
    resolves: u64,
    policy_rejections: u64,
}

/// In-memory counters for `GET /api/sources/metrics` (F0).
#[derive(Default)]
pub struct EngineMetrics {
    inner: Mutex<MetricsInner>,
}

impl EngineMetrics {
    pub fn snapshot(&self) -> MetricsSnapshot {
        let g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        MetricsSnapshot {
            searches: g.searches,
            candidates: g.candidates,
            errors: g.errors,
            avg_ms: if g.timed_searches > 0 { g.total_ms / g.timed_searches } else { 0 },
            cache_hits: g.cache_hits,
            resolves: g.resolves,
            policy_rejections: g.policy_rejections,
        }
    }

    fn record_search(&self, ms: u64, candidates: usize, errors: u64, policy_rejections: u64, cached: bool) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.searches += 1;
        if cached {
            g.cache_hits += 1;
        } else {
            g.timed_searches += 1;
            g.total_ms += ms;
        }
        g.candidates += candidates as u64;
        g.errors += errors;
        g.policy_rejections += policy_rejections;
    }

    fn record_resolve(&self, errors: u64) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.resolves += 1;
        g.errors += errors;
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProviderFailure {
    pub provider: String,
    pub code: String,
    pub reason: String,
}

#[derive(Clone, Debug)]
pub struct SearchOutcome {
    pub candidates: Vec<StreamCandidate>,
    pub took_ms: u64,
    pub cached: bool,
    pub failures: Vec<ProviderFailure>,
    pub cancelled: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum EngineError {
    #[error("{code}: {reason}")]
    NotFound { code: &'static str, reason: String },
    #[error("policy_violation: {0}")]
    PolicyViolation(String),
    #[error("request timed out")]
    Timeout,
    #[error("cancelled")]
    Cancelled,
    #[error("upstream error: {0}")]
    Upstream(String),
    #[error("bad request: {0}")]
    BadRequest(String),
    /// Fast-path refusal: the provider host list/policy is already known to
    /// reject this URL (no upstream request was attempted).
    #[error("policy_violation: {0}")]
    RouteBlocked(String),
}

impl EngineError {
    /// HTTP status + stable error code + reason for the REST layer.
    pub fn wire(&self) -> (u16, &'static str, String) {
        match self {
            EngineError::NotFound { code, reason } => (404, code, reason.clone()),
            EngineError::PolicyViolation(r) => (422, "policy_violation", r.clone()),
            EngineError::Timeout => (504, "timeout", self.to_string()),
            EngineError::Cancelled => (503, "cancelled", self.to_string()),
            EngineError::Upstream(r) => (502, "upstream_error", r.clone()),
            EngineError::BadRequest(r) => (400, "bad_request", r.clone()),
            EngineError::RouteBlocked(r) => (422, "policy_violation", r.clone()),
        }
    }
}

struct CacheEntry {
    inserted: Instant,
    candidates: Vec<StreamCandidate>,
}

pub struct Hub {
    providers: Vec<Arc<dyn SourceProvider>>,
    budget: Budget,
    prefs: UserPrefs,
    dev_loopback: bool,
    cache: Mutex<HashMap<String, CacheEntry>>,
    cache_ttl: Duration,
    metrics: Arc<EngineMetrics>,
}

impl Hub {
    pub fn new(providers: Vec<Arc<dyn SourceProvider>>) -> Self {
        Hub {
            providers,
            budget: Budget::default(),
            prefs: UserPrefs::default(),
            dev_loopback: false,
            cache: Mutex::new(HashMap::new()),
            cache_ttl: Duration::from_secs(30),
            metrics: Arc::new(EngineMetrics::default()),
        }
    }

    pub fn with_budget(mut self, budget: Budget) -> Self {
        self.budget = budget;
        self
    }
    pub fn with_prefs(mut self, prefs: UserPrefs) -> Self {
        self.prefs = prefs;
        self
    }
    pub fn with_dev_loopback(mut self, dev: bool) -> Self {
        self.dev_loopback = dev;
        self
    }
    pub fn with_cache_ttl(mut self, ttl: Duration) -> Self {
        self.cache_ttl = ttl.clamp(
            Duration::from_secs(CACHE_TTL_MIN_SECS),
            Duration::from_secs(CACHE_TTL_MAX_SECS),
        );
        self
    }
    pub fn with_metrics(mut self, metrics: Arc<EngineMetrics>) -> Self {
        self.metrics = metrics;
        self
    }

    pub fn metrics(&self) -> Arc<EngineMetrics> {
        Arc::clone(&self.metrics)
    }

    pub fn budget(&self) -> Budget {
        self.budget
    }

    pub fn providers(&self) -> &[Arc<dyn SourceProvider>] {
        &self.providers
    }

    pub fn provider(&self, id: &str) -> Option<&Arc<dyn SourceProvider>> {
        self.providers.iter().find(|p| p.descriptor().id == id)
    }

    /// Policy for candidates coming from `provider`: its declared hosts plus
    /// the global allowlist; loopback over plain http only in dev mode.
    fn policy_for(&self, descriptor: &ProviderDescriptor) -> Policy {
        let mut p = Policy::for_plugin(&descriptor.hosts, true, self.dev_loopback);
        if descriptor.hosts.iter().any(|h| h == "localhost" || h == "127.0.0.1") {
            // A manifest explicitly listing a loopback host is honoured only
            // in dev mode; otherwise the loopback host entry stays dead.
            p.dev_loopback = self.dev_loopback;
        }
        p
    }

    /// Normalize one provider's raw candidates: policy, headers, protocol,
    /// expiry, deterministic ids, dedupe (by canonical url) and score.
    pub fn normalize(
        &self,
        provider: &str,
        policy: &Policy,
        raw: Vec<StreamCandidate>,
        prefs: &UserPrefs,
    ) -> (Vec<StreamCandidate>, Vec<(String, PolicyError)>) {
        let now = now_ms();
        let mut rejected = Vec::new();
        let mut seen: BTreeMap<String, StreamCandidate> = BTreeMap::new();
        for mut c in raw {
            let id = candidate_id(provider, &c.item_id, c.url.trim());
            let url = match policy.validate(&c.url) {
                Ok(u) => u,
                Err(e) => {
                    rejected.push((id, e));
                    continue;
                }
            };
            let headers = match Policy::sanitize_candidate_headers(&c.headers) {
                Ok(h) => h,
                Err(e) => {
                    rejected.push((id, e));
                    continue;
                }
            };
            let key = Policy::dedupe_key(&url);
            if let Some(existing) = seen.get_mut(&key) {
                if !existing.providers.contains(&provider.to_string()) {
                    existing.providers.push(provider.to_string());
                }
                continue;
            }
            if c.expires_at.is_some_and(|e| e <= now) {
                // Expired: not playable; the resolver re-resolves on demand.
                continue;
            }
            c.id = id;
            c.provider = provider.to_string();
            c.url = url.to_string();
            c.headers = headers;
            if c.protocol == Protocol::Other {
                c.protocol = Protocol::from_url(&c.url);
            }
            if c.attestation.is_none() {
                c.attestation = Some(crate::models::SourceAttestation {
                    provider: provider.to_string(),
                    version: None,
                    legal: true,
                });
            }
            scorer::apply(&mut c, prefs);
            if !matches!(c.protocol, Protocol::Hls | Protocol::Dash | Protocol::Mp4 | Protocol::Webm) {
                c.playable = false;
            }
            seen.insert(key, c);
        }
        let mut out: Vec<StreamCandidate> = seen.into_values().collect();
        sort_candidates(&mut out);
        (out, rejected)
    }

    fn merge_dedupe(&self, all: &mut Vec<StreamCandidate>, incoming: Vec<StreamCandidate>) {
        for c in incoming {
            if let Some(existing) = all.iter_mut().find(|e| e.url == c.url) {
                if existing.provider != c.provider && !existing.providers.contains(&c.provider) {
                    existing.providers.push(c.provider.clone());
                }
                continue;
            }
            all.push(c);
        }
        sort_candidates(all);
    }

    /// Parallel search across eligible providers. Returns as soon as the
    /// first provider yields ≥1 valid candidate; otherwise until total budget.
    pub async fn search(&self, q: SearchQuery, cancel: CancellationToken) -> SearchOutcome {
        let started = Instant::now();
        if q.is_empty() {
            return SearchOutcome {
                candidates: Vec::new(),
                took_ms: 0,
                cached: false,
                failures: Vec::new(),
                cancelled: false,
            };
        }
        let q = SearchQuery {
            page: q.page.max(1),
            ..q
        };
        let eligible: Vec<Arc<dyn SourceProvider>> = self
            .providers
            .iter()
            .filter(|p| {
                let caps = &p.descriptor().capabilities;
                caps.iter().any(|c| c == "search" || c == "catalog")
            })
            .cloned()
            .collect();
        if eligible.is_empty() {
            self.metrics.record_search(0, 0, 0, 0, false);
            return SearchOutcome {
                candidates: Vec::new(),
                took_ms: 0,
                cached: false,
                failures: Vec::new(),
                cancelled: false,
            };
        }
        let provider_key: String = eligible
            .iter()
            .map(|p| p.descriptor().id.clone())
            .collect::<Vec<_>>()
            .join("+");
        let cache_key = format!("{provider_key}#{}", q.cache_key(""));
        if let Some(hit) = self.cache_get(&cache_key) {
            let ms = started.elapsed().as_millis() as u64;
            self.metrics.record_search(ms, hit.len(), 0, 0, true);
            return SearchOutcome {
                candidates: hit,
                took_ms: ms,
                cached: true,
                failures: Vec::new(),
                cancelled: false,
            };
        }
        if cancel.is_cancelled() {
            return SearchOutcome {
                candidates: Vec::new(),
                took_ms: started.elapsed().as_millis() as u64,
                cached: false,
                failures: Vec::new(),
                cancelled: true,
            };
        }

        let per_provider = Duration::from_millis(self.budget.per_provider_ms);
        let total = started + Duration::from_millis(self.budget.search_total_ms);
        let early_deadline = started + Duration::from_millis(self.budget.first_candidate_ms);
        let mut set: JoinSet<(String, Result<Vec<StreamCandidate>, ProviderError>)> = JoinSet::new();
        for p in &eligible {
            let p = Arc::clone(p);
            let q = q.clone();
            let work_cancel = cancel.child_token();
            set.spawn(async move {
                let id = p.descriptor().id.clone();
                let fut = resolve_search(p, q, per_provider, work_cancel);
                let res = match tokio::time::timeout(per_provider, fut).await {
                    Ok(r) => r,
                    Err(_) => Err(ProviderError::Timeout),
                };
                (id, res)
            });
        }

        let mut all: Vec<StreamCandidate> = Vec::new();
        let mut failures: Vec<ProviderFailure> = Vec::new();
        let mut policy_rejections: u64 = 0;
        let mut cancelled = false;
        let mut pending = set.len();
        let mut early_noted = false;
        let mut finished: Vec<String> = Vec::new();
        let mut first_valid_at: Option<Instant> = None;
        let mut first_valid_deadline: Option<Instant> = None;
        tokio::pin! {
            let early_sleep = tokio::time::sleep_until(early_deadline);
            let total_sleep = tokio::time::sleep_until(total);
        }
        loop {
            if pending == 0 {
                break;
            }
            // Grace window after the first candidate: once it expires, answer
            // with everything collected so far.
            if let Some(deadline) = first_valid_deadline {
                if Instant::now() >= deadline {
                    set.abort_all();
                    break;
                }
            }
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    cancelled = true;
                    set.abort_all();
                    break;
                }
                joined = set.join_next() => {
                    let Some(joined) = joined else { break };
                    pending -= 1;
                    if let Ok((id, _)) = &joined { finished.push(id.clone()); }
                    match joined {
                        Ok((id, Ok(raw))) => {
                            let policy = self
                                .provider(&id)
                                .map(|p| self.policy_for(p.descriptor()))
                                .unwrap_or_default();
                            let (valid, rejected) = self.normalize(&id, &policy, raw, &self.prefs);
                            policy_rejections += rejected.len() as u64;
                            for (cid, err) in &rejected {
                                failures.push(ProviderFailure {
                                    provider: id.clone(),
                                    code: err.code.clone(),
                                    reason: format!("{cid}: {}", err.reason),
                                });
                            }
                            let got_valid = !valid.is_empty();
                            self.merge_dedupe(&mut all, valid);
                            if got_valid && !all.is_empty() && first_valid_at.is_none() {
                                // First valid candidate: stop waiting for every
                                // provider, but keep the rest of the grace
                                // window so faster-answering peers still land
                                // in the list. Aborting here made the result
                                // depend on who answered first: one fast
                                // provider hid all slower ones entirely.
                                first_valid_at = Some(Instant::now());
                                first_valid_deadline = Some(
                                    Instant::now()
                                        + Duration::from_millis(self.budget.collect_after_first_ms),
                                );
                            }
                        }
                        Ok((id, Err(e))) => {
                            failures.push(ProviderFailure {
                                provider: id,
                                code: provider_error_code(&e).to_string(),
                                reason: e.to_string(),
                            });
                        }
                        Err(join_err) => {
                            // A panicking provider task must not poison the hub.
                            failures.push(ProviderFailure {
                                provider: "*".into(),
                                code: "task_failed".into(),
                                reason: if join_err.is_panic() { "provider task panicked".into() } else { "provider task aborted".into() },
                            });
                        }
                    }
                }
                _ = &mut early_sleep, if !early_noted => {
                    early_noted = true;
                    // First-candidate budget elapsed without a candidate: keep
                    // waiting for the remaining providers until the total budget.
                }
                _ = &mut total_sleep => {
                    set.abort_all();
                    for p in &eligible {
                        let pid = p.descriptor().id.clone();
                        if !finished.contains(&pid) {
                            failures.push(ProviderFailure { provider: pid, code: "timeout".into(), reason: "search total budget exceeded".into() });
                        }
                    }
                    break;
                }
            }
        }
        drop(set); // aborts any still-running provider tasks
        let took_ms = started.elapsed().as_millis() as u64;
        let err_count = failures.iter().filter(|f| f.code != "policy_violation" && f.code != "host_not_allowed").count() as u64;
        if !cancelled && !all.is_empty() {
            self.cache_put(cache_key, all.clone());
        }
        self.metrics.record_search(took_ms, all.len(), err_count, policy_rejections, false);
        SearchOutcome {
            candidates: all,
            took_ms,
            cached: false,
            failures,
            cancelled,
        }
    }

    fn cache_get(&self, key: &str) -> Option<Vec<StreamCandidate>> {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = cache.get(key) {
            if entry.inserted.elapsed() < self.cache_ttl {
                return Some(entry.candidates.clone());
            }
            cache.remove(key);
        }
        None
    }

    fn cache_put(&self, key: String, candidates: Vec<StreamCandidate>) {
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|_, e| e.inserted.elapsed() < self.cache_ttl);
        if cache.len() >= CACHE_MAX_ENTRIES {
            if let Some(oldest) = cache.iter().min_by_key(|(_, e)| e.inserted).map(|(k, _)| k.clone()) {
                cache.remove(&oldest);
            }
        }
        cache.insert(
            key,
            CacheEntry {
                inserted: Instant::now(),
                candidates,
            },
        );
    }

    /// Resolve an item to direct URL(s) by plugin id (or all stream providers).
    /// `candidate_id` selects one of the normalized candidates.
    pub async fn resolve(
        &self,
        plugin_id: Option<&str>,
        item_id: &str,
        candidate_id: Option<&str>,
        cancel: CancellationToken,
    ) -> Result<PreparedPlayback, EngineError> {
        let item_id = item_id.trim();
        if item_id.is_empty() || item_id.len() > 512 {
            return Err(EngineError::BadRequest("itemId must be 1..=512 characters".into()));
        }
        let selected: Vec<Arc<dyn SourceProvider>> = match plugin_id {
            Some(pid) => {
                let p = self.provider(pid).ok_or_else(|| EngineError::NotFound {
                    code: "plugin_not_found",
                    reason: format!("no provider with id '{pid}'"),
                })?;
                vec![Arc::clone(p)]
            }
            None => self
                .providers
                .iter()
                .filter(|p| p.descriptor().capabilities.iter().any(|c| c == "stream"))
                .cloned()
                .collect(),
        };
        if selected.is_empty() {
            self.metrics.record_resolve(0);
            return Err(EngineError::NotFound {
                code: "plugin_not_found",
                reason: "no stream provider is available".into(),
            });
        }
        if cancel.is_cancelled() {
            return Err(EngineError::Cancelled);
        }
        let per_provider = Duration::from_millis(self.budget.per_provider_ms.min(self.budget.resolve_ms));
        let mut set: JoinSet<(ProviderDescriptor, Result<Vec<StreamCandidate>, ProviderError>)> = JoinSet::new();
        for p in &selected {
            let p = Arc::clone(p);
            let item = item_id.to_string();
            let work_cancel = cancel.child_token();
            set.spawn(async move {
                let desc = p.descriptor().clone();
                let cx = CallCtx::new(per_provider, work_cancel);
                let res = match cx.guard(p.resolve_id(&item, &cx)).await {
                    Ok(r) => r,
                    Err(e) => Err(e),
                };
                (desc, res)
            });
        }
        let deadline = tokio::time::sleep_until(Instant::now() + Duration::from_millis(self.budget.resolve_ms));
        tokio::pin!(deadline);
        let mut valid_all: Vec<StreamCandidate> = Vec::new();
        let mut rejected_all: Vec<(String, PolicyError)> = Vec::new();
        let mut provider_errors: Vec<ProviderError> = Vec::new();
        let mut timed_out = false;
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    set.abort_all();
                    self.metrics.record_resolve(1);
                    return Err(EngineError::Cancelled);
                }
                joined = set.join_next() => {
                    let Some(joined) = joined else { break };
                    match joined {
                        Ok((desc, Ok(raw))) => {
                            let policy = self.policy_for(&desc);
                            let (valid, rejected) = self.normalize(&desc.id, &policy, raw, &self.prefs);
                            self.merge_dedupe(&mut valid_all, valid);
                            rejected_all.extend(rejected);
                        }
                        Ok((_, Err(e))) => provider_errors.push(e),
                        Err(_) => provider_errors.push(ProviderError::Upstream("provider task failed".into())),
                    }
                }
                _ = &mut deadline => {
                    timed_out = true;
                    set.abort_all();
                    break;
                }
            }
        }
        drop(set);
        let err_count = provider_errors.len() as u64
            + rejected_all
                .iter()
                .filter(|(_, e)| e.code != "policy_violation" && e.code != "host_not_allowed")
                .count() as u64;
        self.metrics.record_resolve(err_count);

        // Pick candidate.
        //
        // `candidate_id` is FNV(provider, item_id, url), and some providers hand
        // out a freshly signed URL on every call (Dailymotion rotates `sec=`),
        // so the recomputed id legitimately differs from the one search returned.
        // Match on the id first, then on the same item: the candidate the client
        // asked for is still the one it gets, and an id from another item stays
        // an error.
        let chosen: Option<StreamCandidate> = match candidate_id {
            Some(cid) => valid_all
                .iter()
                .find(|c| c.id == cid)
                .or_else(|| valid_all.iter().find(|c| c.item_id == item_id))
                .cloned(),
            None => valid_all.first().cloned(),
        };
        let Some(chosen) = chosen else {
            // If the requested candidate (or every raw candidate) was rejected
            // by policy, that is a 422 policy_violation, not a plain 404.
            let policy_hit = match candidate_id {
                Some(cid) => rejected_all.iter().find(|(rid, _)| rid == cid).map(|(_, e)| e.clone()),
                None if !rejected_all.is_empty() => rejected_all.first().map(|(_, e)| e.clone()),
                None => None,
            };
            if let Some(e) = policy_hit {
                return Err(EngineError::PolicyViolation(e.reason));
            }
            if candidate_id.is_some() && !valid_all.is_empty() {
                return Err(EngineError::NotFound {
                    code: "candidate_not_found",
                    reason: "candidate_id does not belong to this item".into(),
                });
            }
            if timed_out && valid_all.is_empty() {
                if let Some(e) = provider_errors.iter().find(|e| matches!(e, ProviderError::Timeout)) {
                    let _ = e;
                }
                return Err(EngineError::Timeout);
            }
            if let Some(ProviderError::PolicyViolation(r)) = provider_errors.iter().find(|e| matches!(e, ProviderError::PolicyViolation(_))) {
                return Err(EngineError::PolicyViolation(r.clone()));
            }
            if let Some(ProviderError::NotFound) = provider_errors.iter().find(|e| matches!(e, ProviderError::NotFound)) {
                if provider_errors.len() == selected.len() || valid_all.is_empty() {
                    return Err(EngineError::NotFound {
                        code: "item_not_found",
                        reason: format!("item '{item_id}' was not found by the provider"),
                    });
                }
            }
            if let Some(e) = provider_errors.first() {
                return Err(match e {
                    ProviderError::Timeout => EngineError::Timeout,
                    ProviderError::Cancelled => EngineError::Cancelled,
                    ProviderError::NotFound => EngineError::NotFound {
                        code: "item_not_found",
                        reason: format!("item '{item_id}' was not found by the provider"),
                    },
                    ProviderError::PolicyViolation(r) => EngineError::PolicyViolation(r.clone()),
                    other => EngineError::Upstream(other.to_string()),
                });
            }
            return Err(EngineError::NotFound {
                code: "no_candidate",
                reason: format!("no playable open stream for '{item_id}'"),
            });
        };
        Ok(PreparedPlayback {
            candidate_id: chosen.id.clone(),
            provider: chosen.provider.clone(),
            play_url: chosen.url.clone(),
            protocol: chosen.protocol,
            headers: chosen.headers.clone(),
            start_level: 0,
            hls_js: chosen.protocol == Protocol::Hls,
            candidates: valid_all,
        })
    }
    #[doc(hidden)]
    pub fn merge_dedupe_for_test(&self, all: &mut Vec<StreamCandidate>, incoming: Vec<StreamCandidate>) {
        self.merge_dedupe(all, incoming)
    }
    #[doc(hidden)]
    pub fn cache_ttl_for_test(&self) -> Duration { self.cache_ttl }
    #[doc(hidden)]
    pub fn budget_for_test(&self) -> Budget { self.budget }
}

/// Run provider search, then resolve up to `MAX_ITEMS_PER_PROVIDER` items
/// concurrently inside the same per-provider budget.
async fn resolve_search(
    p: Arc<dyn SourceProvider>,
    q: SearchQuery,
    per_provider: Duration,
    cancel: CancellationToken,
) -> Result<Vec<StreamCandidate>, ProviderError> {
    let cx = CallCtx::new(per_provider, cancel.clone());
    let items = match cx.guard(p.search(&q, &cx)).await {
        Ok(r) => r?,
        Err(e) => return Err(e),
    };
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let mut set = JoinSet::new();
    for item in items.into_iter().take(MAX_ITEMS_PER_PROVIDER) {
        let p = Arc::clone(&p);
        let c = cancel.clone();
        let deadline = cx.deadline;
        set.spawn(async move {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(Vec::new());
            }
            let cx = CallCtx { deadline, cancel: c };
            cx.guard(p.resolve(&item, &cx)).await?
        });
    }
    let mut out = Vec::new();
    let mut first_err: Option<ProviderError> = None;
    let mut ok_any = false;
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok(Ok(mut c)) => {
                ok_any = true;
                out.append(&mut c);
            }
            Ok(Err(e)) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
            Err(_) => {
                if first_err.is_none() {
                    first_err = Some(ProviderError::Upstream("provider task failed".into()));
                }
            }
        }
    }
    if !ok_any {
        if let Some(e) = first_err {
            if !matches!(e, ProviderError::Cancelled) && !cancel.is_cancelled() {
                return Err(e);
            }
        }
    }
    Ok(out)
}

pub fn sort_candidates(list: &mut [StreamCandidate]) {
    list.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.quality.height_or_zero().cmp(&a.quality.height_or_zero()))
            .then_with(|| a.provider.cmp(&b.provider))
            .then_with(|| a.url.cmp(&b.url))
    });
}

fn provider_error_code(e: &ProviderError) -> &'static str {
    match e {
        ProviderError::Unauthorized => "unauthorized",
        ProviderError::RateLimited { .. } => "rate_limited",
        ProviderError::NotFound => "not_found",
        ProviderError::Timeout => "timeout",
        ProviderError::Cancelled => "cancelled",
        ProviderError::BadStatus { .. } => "bad_status",
        ProviderError::BadResponse(_) => "bad_response",
        ProviderError::Upstream(_) => "upstream",
        ProviderError::PolicyViolation(_) => "policy_violation",
        ProviderError::NotConfigured(_) => "not_configured",
    }
}

#[allow(dead_code)]
fn _keep(_: Health, _: ScoreInputs) {}

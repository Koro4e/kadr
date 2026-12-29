//! Source Hub tests: parallel fan-out, per-provider timeout does not block
//! others, early return on first valid candidate, dedupe, cache TTL,
//! cancellation, policy rejection, resolve semantics.

use async_trait::async_trait;
use sc_source_engine::*;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

fn raw_candidate(provider_url: &str, item: &str, height: u16) -> StreamCandidate {
    StreamCandidate {
        id: String::new(),
        provider: String::new(),
        item_id: item.to_string(),
        title: format!("Item {item}"),
        protocol: Protocol::Other,
        url: provider_url.to_string(),
        headers: BTreeMap::new(),
        quality: Quality {
            height: Some(height),
            width: Some((height as u32 * 4 / 3) as u16),
            bitrate_kbps: Some(1000),
            ..Quality::default()
        },
        score: 0.0,
        playable: false,
        expires_at: None,
        providers: vec![],
        probe: None,
        drm: None,
        attestation: None,
        legal: None,
        year: None,
        subtitle: None,
        poster: None,
    }
}

/// Configurable fake provider.
struct Fake {
    desc: ProviderDescriptor,
    delay: Duration,
    candidates: Vec<StreamCandidate>,
    search_calls: Arc<AtomicUsize>,
    search_result: Result<Vec<CatalogItem>, ProviderError>,
    resolve_delay: Duration,
    fail_resolve: Option<ProviderError>,
    fail_search: Arc<std::sync::atomic::AtomicBool>,
}

impl Fake {
    fn new(id: &str, host: &str, delay_ms: u64, url: &str, height: u16) -> Self {
        Fake {
            desc: ProviderDescriptor {
                id: id.into(),
                name: id.into(),
                version: Some("1.0.0".into()),
                kinds: vec!["source-provider".into()],
                capabilities: vec!["catalog".into(), "search".into(), "stream".into()],
                hosts: vec![host.into()],
            },
            delay: Duration::from_millis(delay_ms),
            candidates: vec![raw_candidate(url, "item-1", height)],
            search_calls: Arc::new(AtomicUsize::new(0)),
            search_result: Ok(vec![CatalogItem {
                item_id: "item-1".into(),
                title: "Item 1".into(),
                subtitle: None,
                year: None,
                poster: None,
                kind: None,
            }]),
            resolve_delay: Duration::from_millis(0),
            fail_resolve: None,
            fail_search: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }
}

#[async_trait]
impl SourceProvider for Fake {
    fn descriptor(&self) -> &ProviderDescriptor {
        &self.desc
    }
    async fn search(&self, _q: &SearchQuery, cx: &CallCtx) -> Result<Vec<CatalogItem>, ProviderError> {
        self.search_calls.fetch_add(1, Ordering::SeqCst);
        let d = self.delay;
        let res: Result<Vec<CatalogItem>, ProviderError> = tokio::select! {
            _ = cx.cancel.cancelled() => Err(ProviderError::Cancelled),
            _ = tokio::time::sleep(d) => self.search_result.clone(),
        };
        if self.fail_search.load(Ordering::SeqCst) {
            return Err(ProviderError::BadResponse("transient provider failure".into()));
        }
        res
    }
    async fn resolve(&self, _item: &CatalogItem, cx: &CallCtx) -> Result<Vec<StreamCandidate>, ProviderError> {
        if self.resolve_delay > Duration::ZERO {
            tokio::select! {
                _ = cx.cancel.cancelled() => return Err(ProviderError::Cancelled),
                _ = tokio::time::sleep(self.resolve_delay) => {}
            }
        }
        if let Some(e) = &self.fail_resolve {
            return Err(e.clone());
        }
        // Different items have different URLs unless the fake is given one item.
        Ok(self.candidates.clone())
    }
}

fn ids(hub: &Hub) -> Vec<String> {
    hub.providers().iter().map(|p| p.descriptor().id.clone()).collect()
}

#[test]
fn budget_defaults_match_design() {
    let b = Budget::default();
    assert_eq!(b.first_candidate_ms, 2500);
    assert_eq!(b.collect_after_first_ms, 1200);
    assert_eq!(b.search_total_ms, 6000);
    assert_eq!(b.per_provider_ms, 4000);
    assert_eq!(b.resolve_ms, 5000);
    assert_eq!(b.probe_cap_ms, 1500);
}

fn flaky_mark_failing(f: &Fake) {
    f.fail_search.store(true, Ordering::SeqCst);
}

fn flaky_mark_ok(f: &Fake) {
    f.fail_search.store(false, Ordering::SeqCst);
}

#[tokio::test]
async fn every_eligible_provider_is_awaited_and_fast_candidate_is_kept() {
    let slow = Arc::new(Fake::new("p.slow", "archive.org", 600, "https://archive.org/download/slow/a.mp4", 480));
    let fast = Arc::new(Fake::new("p.fast", "download.blender.org", 50, "https://download.blender.org/fast/b.mp4", 720));
    // Zero grace window used to abort the slow provider as soon as p.fast
    // answered; now both providers must land in the result.
    let hub = Hub::new(vec![slow.clone(), fast.clone()]).with_budget(Budget {
        collect_after_first_ms: 0,
        per_provider_ms: 2000,
        search_total_ms: 3000,
        ..Budget::default()
    });
    let t = Instant::now();
    let out = hub.search(SearchQuery::new("cuckoo"), CancellationToken::new()).await;
    let elapsed = t.elapsed();
    let providers: Vec<&str> = out.candidates.iter().map(|c| c.provider.as_str()).collect();
    assert!(providers.contains(&"p.fast"), "p.fast missing: {providers:?}");
    assert!(providers.contains(&"p.slow"), "p.slow missing: {providers:?}");
    assert!(out.candidates.iter().all(|c| c.playable));
    assert!(elapsed >= Duration::from_millis(550), "waited for slow provider, got {elapsed:?}");
    assert!(elapsed < Duration::from_millis(2500), "did not wait for total budget, got {elapsed:?}");
    assert!(!out.cancelled);
    assert!(out.candidates.iter().any(|c| c.protocol == Protocol::Mp4 && !c.id.is_empty()));
}

#[tokio::test]
async fn partial_candidates_survive_total_budget_and_are_not_cached() {
    let hang = Arc::new(Fake::new("p.hang", "archive.org", 60_000, "https://archive.org/download/hang/a.mp4", 480));
    let fast = Arc::new(Fake::new("p.fast", "download.blender.org", 30, "https://download.blender.org/fast/b.mp4", 720));
    let hub = Hub::new(vec![hang.clone(), fast.clone()]).with_budget(Budget {
        per_provider_ms: 5000,
        search_total_ms: 300,
        collect_after_first_ms: 0,
        ..Budget::default()
    });
    let t = Instant::now();
    let first = hub.search(SearchQuery::new("budget"), CancellationToken::new()).await;
    assert!(t.elapsed() < Duration::from_millis(1200), "cut off at total budget: {:?}", t.elapsed());
    assert!(first.candidates.iter().any(|c| c.provider == "p.fast"), "fast candidate lost: {:?}", first.candidates);
    assert!(!first.cached);
    assert!(first.failures.iter().any(|f| f.provider == "p.hang" && f.code == "timeout"), "hang timeout missing: {:?}", first.failures);
    // A truncated sweep must not be served from cache on the next call.
    let second = hub.search(SearchQuery::new("budget"), CancellationToken::new()).await;
    assert!(!second.cached, "truncated result was cached");
}

#[tokio::test]
async fn provider_failure_is_not_cached_but_a_clean_sweep_is() {
    let ok = Arc::new(Fake::new("p.ok", "download.blender.org", 10, "https://download.blender.org/fast/b.mp4", 720));
    let flaky = Arc::new(Fake::new("p.flaky", "archive.org", 10, "https://archive.org/download/flaky/a.mp4", 480));
    flaky_mark_failing(&flaky);
    let hub = Hub::new(vec![ok.clone(), Arc::clone(&flaky) as Arc<dyn SourceProvider>]).with_budget(Budget {
        per_provider_ms: 1000,
        search_total_ms: 2000,
        ..Budget::default()
    });
    let first = hub.search(SearchQuery::new("flaky"), CancellationToken::new()).await;
    assert!(first.candidates.iter().any(|c| c.provider == "p.ok"));
    assert!(!first.failures.is_empty(), "failure must be reported");
    assert!(!first.cached);
    let second = hub.search(SearchQuery::new("flaky"), CancellationToken::new()).await;
    assert!(!second.cached, "failed sweep was cached");
    // Once the provider recovers, the clean sweep is cached.
    flaky_mark_ok(&flaky);
    let third = hub.search(SearchQuery::new("flaky"), CancellationToken::new()).await;
    assert!(!third.cached && third.failures.is_empty());
    assert!(third.candidates.iter().any(|c| c.provider == "p.flaky"));
    let fourth = hub.search(SearchQuery::new("flaky"), CancellationToken::new()).await;
    assert!(fourth.cached, "clean sweep was not cached");
    assert_eq!(fourth.candidates.len(), third.candidates.len());
}

#[tokio::test]
async fn grace_window_includes_providers_that_answer_right_after_the_first() {
    // Both providers are fast; the slower one must still be in the result.
    let a = Arc::new(Fake::new("p.a", "archive.org", 50, "https://archive.org/download/a/x.mp4", 480));
    let b = Arc::new(Fake::new("p.b", "download.blender.org", 150, "https://download.blender.org/b/y.mp4", 720));
    let hub = Hub::new(vec![a.clone(), b.clone()]).with_budget(Budget {
        first_candidate_ms: 2500,
        collect_after_first_ms: 800,
        search_total_ms: 3000,
        per_provider_ms: 1000,
        ..Budget::default()
    });
    let out = hub.search(SearchQuery::new("cuckoo"), CancellationToken::new()).await;
    let providers: Vec<&str> = out.candidates.iter().map(|c| c.provider.as_str()).collect();
    assert!(providers.contains(&"p.a"), "p.a missing: {providers:?}");
    assert!(providers.contains(&"p.b"), "p.b missing: {providers:?}");
}

#[tokio::test]
async fn hanging_provider_times_out_without_blocking_others() {
    let hang = Arc::new(Fake::new("p.hang", "archive.org", 60_000, "https://archive.org/download/hang/a.mp4", 1080));
    let slowish = Arc::new(Fake::new("p.slowish", "download.blender.org", 400, "https://download.blender.org/slowish/b.mp4", 480));
    let budget = Budget {
        first_candidate_ms: 2500,
        collect_after_first_ms: 0,
        search_total_ms: 3000,
        per_provider_ms: 800,
        resolve_ms: 1000,
        probe_cap_ms: 100,
    };
    let hub = Hub::new(vec![hang, slowish]).with_budget(budget);
    let t = Instant::now();
    let out = hub.search(SearchQuery::new("film"), CancellationToken::new()).await;
    let elapsed = t.elapsed();
    assert_eq!(out.candidates.len(), 1);
    assert_eq!(out.candidates[0].provider, "p.slowish");
    // Hang provider is killed by per-provider budget (800ms) — total well
    // below its own 60s delay and below total budget.
    assert!(elapsed < Duration::from_millis(2500), "elapsed {elapsed:?}");
}

#[tokio::test]
async fn all_providers_hanging_respects_total_budget() {
    let a = Arc::new(Fake::new("p.a", "archive.org", 60_000, "https://archive.org/download/a/b.mp4", 480));
    let b = Arc::new(Fake::new("p.b", "download.blender.org", 60_000, "https://download.blender.org/c/d.mp4", 720));
    let budget = Budget {
        first_candidate_ms: 150,
        collect_after_first_ms: 0,
        search_total_ms: 400,
        per_provider_ms: 5000,
        resolve_ms: 1000,
        probe_cap_ms: 100,
    };
    let hub = Hub::new(vec![a, b]).with_budget(budget);
    let t = Instant::now();
    let out = hub.search(SearchQuery::new("film"), CancellationToken::new()).await;
    let elapsed = t.elapsed();
    assert!(out.candidates.is_empty());
    assert!(elapsed >= Duration::from_millis(380), "waited until total budget: {elapsed:?}");
    assert!(elapsed < Duration::from_millis(1200), "but not beyond: {elapsed:?}");
    assert!(out.failures.iter().any(|f| f.code == "timeout"));
}

#[tokio::test]
async fn dedupe_same_url_across_providers_merges_providers() {
    let url = "https://storage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4";
    let a = Arc::new(Fake::new("p.a", "storage.googleapis.com", 10, url, 720));
    let b = Arc::new(Fake::new("p.b", "storage.googleapis.com", 20, url, 720));
    let hub = Hub::new(vec![a, b]).with_budget(Budget {
        first_candidate_ms: 3000,
        collect_after_first_ms: 0,
        search_total_ms: 3000,
        per_provider_ms: 1000,
        resolve_ms: 1000,
        probe_cap_ms: 100,
    });
    let (cands, rejected) = hub.normalize(
        "p.a",
        &Policy::for_plugin(&["storage.googleapis.com".into()], true, false),
        vec![
            raw_candidate(url, "i", 720),
            raw_candidate(&format!("{url}#t=10"), "i", 720),
            raw_candidate(&format!("{url} "), "i", 720),
        ],
        &UserPrefs::default(),
    );
    assert_eq!(cands.len(), 1, "same url with fragment/trailing space deduped");
    assert!(rejected.is_empty());
    // Hub-level merge keeps one entry and records both providers.
    let mut merged = Vec::new();
    hub.merge_dedupe_for_test(&mut merged, cands.clone());
    let other = hub.normalize(
        "p.b",
        &Policy::for_plugin(&["storage.googleapis.com".into()], true, false),
        vec![raw_candidate(url, "i", 720)],
        &UserPrefs::default(),
    )
    .0;
    hub.merge_dedupe_for_test(&mut merged, other);
    assert_eq!(merged.len(), 1);
    assert_eq!(merged[0].provider, "p.a");
    assert_eq!(merged[0].providers, vec!["p.a".to_string(), "p.b".to_string()]);
    let mut m2 = Vec::new();
    hub.merge_dedupe_for_test(&mut m2, cands);
    assert_eq!(m2.len(), 1);
}

#[tokio::test]
async fn policy_rejects_unlisted_host_and_drm_candidates() {
    let bad_host = Arc::new(Fake::new("p.evil", "archive.org", 10, "https://evil.example/video.mp4", 1080));
    let drm = Arc::new(Fake::new("p.drm", "archive.org", 10, "https://archive.org/x?licenseUrl=https://widevine.example/lic", 1080));
    let magnet = Arc::new(Fake::new("p.magnet", "archive.org", 10, "magnet:?xt=urn:btih:abc", 1080));
    let torrent = Arc::new(Fake::new("p.torrent", "archive.org", 10, "https://archive.org/dl/movie.torrent", 1080));
    let http = Arc::new(Fake::new("p.http", "archive.org", 10, "http://archive.org/movie.mp4", 1080));
    let hub = Hub::new(vec![bad_host, drm, magnet, torrent, http]).with_budget(Budget {
        first_candidate_ms: 1000,
        collect_after_first_ms: 0,
        search_total_ms: 500,
        per_provider_ms: 300,
        resolve_ms: 500,
        probe_cap_ms: 100,
    });
    let out = hub.search(SearchQuery::new("movie"), CancellationToken::new()).await;
    assert!(out.candidates.is_empty(), "all invalid: {:?}", out.candidates);
    assert!(out.failures.iter().any(|f| f.provider == "p.evil" && f.code == "host_not_allowed"), "{:?}", out.failures);
    assert!(out.failures.iter().any(|f| f.provider == "p.drm" && f.code == "policy_violation"), "{:?}", out.failures);
    assert!(out.failures.iter().any(|f| f.provider == "p.magnet" && f.code == "policy_violation"), "{:?}", out.failures);
    assert!(out.failures.iter().any(|f| f.provider == "p.torrent" && f.code == "policy_violation"), "{:?}", out.failures);
    assert!(out.failures.iter().any(|f| f.provider == "p.http" && f.code == "policy_violation"), "{:?}", out.failures);
    assert!(hub.metrics().snapshot().policy_rejections >= 5);
}

#[tokio::test]
async fn cache_hits_by_provider_query_page_and_expires() {
    let p = Arc::new(Fake::new("p.c", "archive.org", 10, "https://archive.org/download/x/y.mp4", 480));
    let calls = p.search_calls.clone();
    let hub = Arc::new(Hub::new(vec![p]).with_cache_ttl(Duration::from_secs(15)));
    let r1 = hub.search(SearchQuery::new("Cuckoo"), CancellationToken::new()).await;
    assert!(!r1.cached);
    let r2 = hub.search(SearchQuery::new("  cuckoo "), CancellationToken::new()).await;
    assert!(r2.cached, "same normalized query hits cache");
    assert_eq!(calls.load(Ordering::SeqCst), 1, "provider not called again");
    let _ = hub.search(SearchQuery { page: 2, ..SearchQuery::new("cuckoo") }, CancellationToken::new()).await;
    assert_eq!(calls.load(Ordering::SeqCst), 2, "page is part of key");
    // TTL clamped to 30..=900 s
    let hub_short = Hub::new(vec![]).with_cache_ttl(Duration::from_secs(1));
    assert_eq!(hub_short.cache_ttl_for_test(), Duration::from_secs(30));
    let hub_long = Hub::new(vec![]).with_cache_ttl(Duration::from_secs(3600));
    assert_eq!(hub_long.cache_ttl_for_test(), Duration::from_secs(900));
    let m = hub.metrics().snapshot();
    assert_eq!(m.searches, 3);
    assert_eq!(m.cache_hits, 1);
    assert!(m.candidates >= 2);
    assert!(hub.budget_for_test().search_total_ms == 6000, "{:?}", ids(&hub));
}

#[tokio::test]
async fn empty_query_returns_empty_without_calling_providers() {
    let p = Arc::new(Fake::new("p.e", "archive.org", 10, "https://archive.org/download/x/y.mp4", 480));
    let calls = p.search_calls.clone();
    let hub = Hub::new(vec![p]);
    let out = hub.search(SearchQuery::new("   "), CancellationToken::new()).await;
    assert!(out.candidates.is_empty());
    assert_eq!(out.took_ms, 0);
    assert_eq!(calls.load(Ordering::SeqCst), 0, "no upstream call for empty q");
}

#[tokio::test]
async fn cancelled_token_aborts_search_promptly() {
    let p = Arc::new(Fake::new("p.late", "archive.org", 5000, "https://archive.org/download/x/y.mp4", 480));
    let hub = Arc::new(Hub::new(vec![p]));
    let token = CancellationToken::new();
    let t2 = token.clone();
    let h2 = Arc::clone(&hub);
    let task = tokio::spawn(async move { h2.search(SearchQuery::new("film"), t2).await });
    tokio::time::sleep(Duration::from_millis(80)).await;
    let t = Instant::now();
    token.cancel();
    let out = task.await.unwrap();
    assert!(out.cancelled);
    assert!(out.candidates.is_empty());
    assert!(t.elapsed() < Duration::from_millis(500), "cancelled quickly: {:?}", t.elapsed());
}

#[tokio::test]
async fn resolve_by_plugin_and_item_with_candidate_selection_errors() {
    let p = Arc::new(Fake::new("p.r", "archive.org", 10, "https://archive.org/download/item-1/The%20Film.mp4", 480));
    let hub = Hub::new(vec![p]);
    let pp = hub
        .resolve(Some("p.r"), "item-1", None, CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(pp.play_url, "https://archive.org/download/item-1/The%20Film.mp4");
    assert_eq!(pp.protocol, Protocol::Mp4);
    assert!(!pp.hls_js);
    assert_eq!(pp.candidates.len(), 1);
    assert_eq!(pp.candidate_id, pp.candidates[0].id);
    assert_eq!(pp.provider, "p.r");

    let err = hub.resolve(Some("p.nope"), "item-1", None, CancellationToken::new()).await.unwrap_err();
    let (status, code, _) = err.wire();
    assert_eq!((status, code), (404, "plugin_not_found"));

    let pp2 = hub
        .resolve(Some("p.r"), "item-1", Some(&pp.candidate_id), CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(pp2.candidate_id, pp.candidate_id);
    // A stale id is a hint, not a contract: signed URLs rotate between search
    // and resolve, so the recomputed id differs. The item still resolves to its
    // own candidate instead of failing the request.
    let pp3 = hub
        .resolve(Some("p.r"), "item-1", Some("c_doesnotexist"), CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(pp3.play_url, pp.play_url);
    // An id from another item does not leak this item's stream.
    let err = hub
        .resolve(Some("p.r"), "item-unknown", Some("c_doesnotexist"), CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(err.wire().1, "candidate_not_found");

    let err = hub.resolve(Some("p.r"), "  ", None, CancellationToken::new()).await.unwrap_err();
    assert_eq!(err.wire().0, 400);

    // Bad input (empty itemId) and unknown plugin are rejected before any
    // provider work is measured; a stale candidate id is not an upstream error.
    let m = hub.metrics().snapshot();
    assert_eq!(m.resolves, 4);
    assert_eq!(m.errors, 0, "unknown candidate_id is not an upstream error");
}

#[tokio::test]
async fn resolve_with_host_outside_allowlist_is_policy_violation_422() {
    let p = Arc::new(Fake::new("p.bad", "archive.org", 10, "https://pirate.example/movie.mp4", 1080));
    let hub = Hub::new(vec![p]);
    let err = hub.resolve(Some("p.bad"), "item-1", None, CancellationToken::new()).await.unwrap_err();
    let (status, code, reason) = err.wire();
    assert_eq!((status, code), (422, "policy_violation"));
    assert!(reason.contains("not in the allowed hosts"), "{reason}");
}

#[tokio::test]
async fn resolve_empty_from_provider_is_404_no_candidate() {
    let mut f = Fake::new("p.empty", "archive.org", 10, "https://archive.org/x.mp4", 480);
    f.candidates = vec![];
    let hub = Hub::new(vec![Arc::new(f)]);
    let err = hub.resolve(Some("p.empty"), "item-1", None, CancellationToken::new()).await.unwrap_err();
    assert_eq!(err.wire().0, 404);
    assert_eq!(err.wire().1, "no_candidate");
}

#[tokio::test]
async fn resolve_respects_timeout_and_cancel() {
    let mut f = Fake::new("p.slow", "archive.org", 10, "https://archive.org/x.mp4", 480);
    f.resolve_delay = Duration::from_millis(2000);
    let hub = Hub::new(vec![Arc::new(f)]).with_budget(Budget {
        resolve_ms: 200,
        ..Budget::default()
    });
    let t = Instant::now();
    let err = hub.resolve(Some("p.slow"), "item-1", None, CancellationToken::new()).await.unwrap_err();
    assert_eq!(err.wire().1, "timeout");
    assert!(t.elapsed() < Duration::from_millis(1500));

    let mut f = Fake::new("p.cancel", "archive.org", 10, "https://archive.org/x.mp4", 480);
    f.resolve_delay = Duration::from_millis(3000);
    let hub = Hub::new(vec![Arc::new(f)]);
    let token = CancellationToken::new();
    let t2 = token.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        t2.cancel();
    });
    let t = Instant::now();
    let err = hub.resolve(Some("p.cancel"), "item-1", None, token).await.unwrap_err();
    assert_eq!(err.wire().1, "cancelled");
    assert!(t.elapsed() < Duration::from_millis(1000));
}

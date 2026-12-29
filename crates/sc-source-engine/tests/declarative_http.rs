//! End-to-end adapter/hub tests against a local loopback fixture HTTP server.
//! No external network: the fixture server plays the Archive API (real JSON
//! fixtures) and a v1 HLS provider. The Archive candidate URLs point at the
//! real archive.org host but are never fetched in F0 (search/resolve only).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{Path as AxPath, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use sc_source_engine::*;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Default)]
struct Fixture {
    hits_search: Arc<AtomicUsize>,
    hits_meta: Arc<AtomicUsize>,
    hits_hls: Arc<AtomicUsize>,
    archive_delay_ms: u64,
    hls_delay_ms: u64,
}

fn fixture(name: &str) -> Value {
    let txt = std::fs::read_to_string(format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))).unwrap();
    serde_json::from_str(&txt).unwrap()
}

async fn search_handler(State(fx): State<Fixture>, Query(params): Query<Vec<(String, String)>>) -> impl IntoResponse {
    let n = fx.hits_search.fetch_add(1, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(if n == 0 { fx.archive_delay_ms } else { 0 })).await;
    let q = params.iter().find(|(k, _)| k == "q").map(|(_, v)| v.clone()).unwrap_or_default();
    // The query arrives percent-decoded by axum. Like Archive, an empty
    // title:() group is an error.
    if q.contains("title:()") || q.is_empty() {
        return (StatusCode::OK, Json(json!({"error": "a group is empty"})));
    }
    let lower = q.to_ascii_lowercase();
    // The fixture behaves like a curated Archive row: catalog row (no title
    // filter) returns the curated allowlist docs; the search row restricts by
    // title. An injected term can only change the title text, never the
    // identifier allowlist — unknown title terms match nothing.
    let doc = if !lower.contains("title:(") {
        let page = params.iter().find(|(k, _)| k == "page").map(|(_, v)| v.as_str()).unwrap_or("1");
        if page == "2" {
            fixture("catalog_mixed.json")
        } else {
            fixture("advancedsearch_cuckoo.json")
        }
    } else if lower.contains("cuckoo bird") {
        fixture("advancedsearch_cuckoo.json")
    } else {
        json!({"response": {"numFound": 0, "docs": []}})
    };
    (StatusCode::OK, Json(doc))
}

async fn metadata_handler(State(fx): State<Fixture>, AxPath(id): AxPath<String>) -> impl IntoResponse {
    fx.hits_meta.fetch_add(1, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(fx.archive_delay_ms / 2)).await;
    let doc = match id.as_str() {
        "the-cuckoo-bird-1939" => fixture("metadata_cuckoo.json"),
        "night_of_the_living_dead" => fixture("metadata_multi_mpeg4.json"),
        "audio_only" => fixture("metadata_no_mpeg4.json"),
        "server_error" => return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({"error": "boom"}))),
        _ => return (StatusCode::NOT_FOUND, Json(json!({"error": "not found"}))),
    };
    (StatusCode::OK, Json(doc))
}

async fn hls_search_handler(State(fx): State<Fixture>) -> impl IntoResponse {
    tokio::time::sleep(Duration::from_millis(fx.hls_delay_ms)).await;
    Json(json!({
        "items": [
            {"id": "bipbop", "title": "Apple BipBop HLS sample (fixture)", "subtitle": "Apple", "year": "2010"},
            {"id": "forbidden-host", "title": "Apple forbidden", "subtitle": "Apple", "year": "2010"}
        ]
    }))
}

async fn hls_resolve_handler(State(fx): State<Fixture>, AxPath(id): AxPath<String>) -> impl IntoResponse {
    fx.hits_hls.fetch_add(1, Ordering::SeqCst);
    match id.as_str() {
        "bipbop" => Json(json!({
            "stream": {
                "url": "https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8",
                "height": 1080,
                "audio": ["en"]
            }
        })),
        "forbidden-host" => Json(json!({
            "stream": {"url": "https://unlisted.example/master.m3u8", "height": 2160, "audio": ["en"]}
        })),
        _ => Json(json!({"stream": {}})),
    }
}

async fn spawn_fixture(fx: Fixture) -> String {
    let app = Router::new()
        .route("/advancedsearch.php", get(search_handler))
        .route("/metadata/{id}", get(metadata_handler))
        .route("/search.json", get(hls_search_handler))
        .route("/resolve/{id}", get(hls_resolve_handler))
        .with_state(fx);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

fn archive_provider(base: &str) -> DeclarativeProvider {
    let raw = include_str!("fixtures/archive_v2.kadr.plugin.json");
    DeclarativeProvider::from_json_dev(raw, Some(base)).unwrap().with_policy(Policy::dev())
}

fn hls_provider(base: &str) -> DeclarativeProvider {
    let raw = include_str!("fixtures/hls_v1.kadr.plugin.json");
    DeclarativeProvider::from_json_dev(raw, Some(base)).unwrap().with_policy(Policy::dev())
}

#[test]
fn v1_manifest_from_example_parses_strictly_as_v1() {
    // The shipped Internet Archive v1 example (no v2 fields) still parses and
    // the action is treated as v1 (url_pointer -> array -> no candidates).
    let raw = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/plugins/examples/internet-archive/kadr.plugin.json"
    ))
    .unwrap();
    let m = sc_plugins::parse_manifest(&raw).expect("stock v1 validator accepts the example");
    assert_eq!(m.actions.len(), 1);
    let p = DeclarativeProvider::from_json(&raw, Some("https://archive.org")).unwrap();
    assert_eq!(p.descriptor().id, "org.archive.publicdomain.films");
    assert_eq!(p.descriptor().hosts, vec!["archive.org".to_string()]);
    assert_eq!(p.descriptor().capabilities, vec!["catalog", "search", "stream"]);
    // v2 fields present в†’ also accepted by stock validator (additive).
    let raw2 = include_str!("fixtures/archive_v2.kadr.plugin.json");
    let m2 = sc_plugins::parse_manifest(raw2).expect("v2 additive fields accepted by sc-plugins");
    assert_eq!(m2.id, "org.kadr.archive-public-domain");
    assert!(m2.actions[0].url_select.is_some());
    assert!(m2.actions[0].url_template.is_some());
}

#[test]
fn bad_manifests_are_rejected() {
    let raw = include_str!("fixtures/hls_v1.kadr.plugin.json");
    // unknown executable field
    let bad = raw.replace(r#""schema_version": 1,"#, r#""schema_version": 1, "script": "evil.js","#);
    assert!(DeclarativeProvider::from_json(&bad, None).is_err());
    // wrong schema version
    let bad = raw.replace(r#""schema_version": 1,"#, r#""schema_version": 9,"#);
    assert!(DeclarativeProvider::from_json(&bad, None).is_err());
    // duplicate id / invalid id
    let bad = raw.replace("org.test.openhls.fixture", "BadID");
    assert!(DeclarativeProvider::from_json(&bad, None).is_err());
    // non-https base URL is rejected unless dev loopback
    assert!(DeclarativeProvider::from_json(raw, Some("http://example.com")).is_err());
    assert!(DeclarativeProvider::from_json(raw, Some("ftp://example.org")).is_err());
    // unknown placeholder in url_template
    let raw2 = include_str!("fixtures/archive_v2.kadr.plugin.json").replace("{file}", "{filename}");
    assert!(DeclarativeProvider::from_json(&raw2, Some("https://archive.org")).is_err());
}

#[tokio::test]
async fn archive_v2_search_resolve_direct_mp4_through_fixture_server() {
    let fx = Fixture::default();
    let base = spawn_fixture(fx.clone()).await;
    let hub = Hub::new(vec![Arc::new(archive_provider(&base))]).with_dev_loopback(true);

    let t = Instant::now();
    let out = hub.search(SearchQuery::new("cuckoo bird"), CancellationToken::new()).await;
    let elapsed = t.elapsed();
    assert!(elapsed < Duration::from_millis(2500), "early candidate в‰¤2.5s: {elapsed:?}");
    assert_eq!(out.candidates.len(), 1, "failures: {:?}", out.failures);
    let c = &out.candidates[0];
    assert_eq!(c.provider, "org.kadr.archive-public-domain");
    assert_eq!(c.item_id, "the-cuckoo-bird-1939");
    assert_eq!(c.title, "The Cuckoo Bird (1939)");
    assert_eq!(c.protocol, Protocol::Mp4);
    assert_eq!(c.quality.height, Some(480));
    assert_eq!(c.quality.width, Some(640));
    assert_eq!(c.quality.source_label.as_deref(), Some("MPEG4"));
    assert!(c.playable);
    assert!(c.score > 0.0);
    assert!(c.url.starts_with(&base));
    assert_eq!(fx.hits_search.load(Ordering::SeqCst), 1);
    // item poster is derived from the identifier (v1 cannot prefix)
    assert_eq!(c.poster.as_deref(), Some(format!("{base}/services/img/the-cuckoo-bird-1939").as_str()));
    assert_eq!(c.subtitle.as_deref(), Some("Mannie Davis, Connie Rasinski"));
    assert_eq!(c.year.as_deref(), Some("1939"));
    assert!(c.probe.as_ref().is_some_and(|p| p.ok && p.ttfb_ms == 0));

    // Resolve returns the direct archive.org MP4 URL built by url_select + url_template + {file}.
    let pp = hub
        .resolve(Some("org.kadr.archive-public-domain"), "the-cuckoo-bird-1939", None, CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(pp.protocol, Protocol::Mp4);
    assert_eq!(
        pp.play_url,
        format!("{base}/download/the-cuckoo-bird-1939/The%20Cuckoo%20Bird%20%281939%29.mp4")
    );
    assert!(!pp.hls_js, "F0 direct MP4 uses native <video>, not hls.js");
    assert_eq!(pp.candidates.len(), 1);
    assert_eq!(pp.candidates[0].quality.height, Some(480));
    assert_eq!(pp.candidates[0].quality.width, Some(640));
    // direct URL has no double-encoding and no %2F
    assert!(!pp.play_url.contains("%2520"));
    assert!(!pp.play_url.contains("%2F"));
    // listing again is a cache hit: no new upstream search
    let again = hub.search(SearchQuery::new("cuckoo bird"), CancellationToken::new()).await;
    assert!(again.cached);
    assert_eq!(fx.hits_search.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn archive_url_select_multiple_mpeg4_picks_max_height_and_encodes_segments() {
    let base = spawn_fixture(Fixture::default()).await;
    let hub = Hub::new(vec![Arc::new(archive_provider(&base))]).with_dev_loopback(true);
    let pp = hub
        .resolve(Some("org.kadr.archive-public-domain"), "night_of_the_living_dead", None, CancellationToken::new())
        .await
        .unwrap();
    // take:1 + order_by height desc → exactly the highest MPEG4 derivative
    // (1024, h.264 MPEG4) matches; Ogg/Text/missing-height entries do not win.
    let heights: Vec<Option<u16>> = pp.candidates.iter().map(|c| c.quality.height).collect();
    assert_eq!(heights, vec![Some(1024)]);
    assert_eq!(pp.candidates[0].quality.width, Some(768));
    // `language: ["eng","eng"]` in the real fixture: list is preserved as-is (dedupe is optional).
    assert!(!pp.candidates[0].quality.audio_languages.is_empty());
    assert!(pp.candidates[0].quality.audio_languages.iter().all(|l| l == "eng"));
    let first_id = pp.candidate_id.clone();
    let pp_same = hub
        .resolve(Some("org.kadr.archive-public-domain"), "night_of_the_living_dead", Some(&first_id), CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(pp_same.play_url, pp.play_url);

    // With take:3 the adapter emits all matching MPEG4 entries ordered by
    // height desc (missing height last), percent-encoding each path segment.
    let raw = include_str!("fixtures/archive_v2.kadr.plugin.json").replace(r#""take": 1"#, r#""take": 3"#);
    let p = DeclarativeProvider::from_json_dev(&raw, Some(&base)).unwrap().with_policy(Policy::dev());
    let cx = CallCtx::new(Duration::from_secs(4), CancellationToken::new());
    let item = CatalogItem { item_id: "night_of_the_living_dead".into(), title: String::new(), subtitle: None, year: None, poster: None, kind: None };
    let raw_c = p.resolve(&item, &cx).await.unwrap();
    let heights: Vec<Option<u16>> = raw_c.iter().map(|c| c.quality.height).collect();
    assert_eq!(heights, vec![Some(1024), Some(720), Some(240)], "height desc; missing-height file sorts last");
    assert_eq!(raw_c[1].url, format!("{base}/download/night_of_the_living_dead/clip%20%5Brestored%5D%20%28color%29.mp4"));
    assert_eq!(raw_c[2].url, format!("{base}/download/night_of_the_living_dead/Night%20of%20the%20Living%20Dead%20%281968%29.mp4"));
    // normalize + score keeps height order (higher quality → higher score)
    let hub3 = Hub::new(vec![Arc::new(p)]).with_dev_loopback(true);
    let pp3 = hub3
        .resolve(Some("org.kadr.archive-public-domain"), "night_of_the_living_dead", None, CancellationToken::new())
        .await
        .unwrap();
    let heights: Vec<Option<u16>> = pp3.candidates.iter().map(|c| c.quality.height).collect();
    assert_eq!(heights, vec![Some(1024), Some(720), Some(240)]);
    let second = pp3.candidates[1].id.clone();
    let pp2 = hub3
        .resolve(Some("org.kadr.archive-public-domain"), "night_of_the_living_dead", Some(&second), CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(pp2.candidate_id, second);
    assert_eq!(pp2.play_url, raw_c[1].url);
}

#[tokio::test]
async fn archive_item_without_mpeg4_gives_empty_resolve_404_no_candidate() {
    let base = spawn_fixture(Fixture::default()).await;
    let p = Arc::new(archive_provider(&base));
    let hub = Hub::new(vec![p.clone()]).with_dev_loopback(true);
    let cx = CallCtx::new(Duration::from_secs(4), CancellationToken::new());
    let item = CatalogItem { item_id: "audio_only".into(), title: "Audio only".into(), subtitle: None, year: None, poster: None, kind: None };
    let raw = p.resolve(&item, &cx).await.expect("no MPEG4 is not an error");
    assert!(raw.is_empty());
    let err = hub.resolve(Some("org.kadr.archive-public-domain"), "audio_only", None, CancellationToken::new()).await.unwrap_err();
    assert_eq!(err.wire().0, 404);
    assert_eq!(err.wire().1, "no_candidate");
}

#[tokio::test]
async fn upstream_404_becomes_item_not_found() {
    let base = spawn_fixture(Fixture::default()).await;
    let hub = Hub::new(vec![Arc::new(archive_provider(&base))]).with_dev_loopback(true);
    let err = hub
        .resolve(Some("org.kadr.archive-public-domain"), "does_not_exist", None, CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(err.wire().0, 404);
    assert_eq!(err.wire().1, "item_not_found");
    let err = hub
        .resolve(Some("org.kadr.archive-public-domain"), "server_error", None, CancellationToken::new())
        .await
        .unwrap_err();
    assert_eq!(err.wire().0, 502);
}

#[tokio::test]
async fn resolve_rejects_item_outside_identifier_allowlist_without_upstream_call() {
    let fx = Fixture::default();
    let base = spawn_fixture(fx.clone()).await;
    let p = Arc::new(archive_provider(&base));
    let allowed = p.allowed_item_ids().expect("curated manifest declares identifier:(...) groups");
    let names: Vec<&str> = allowed.iter().map(String::as_str).collect();
    assert_eq!(names, vec!["audio_only", "does_not_exist", "night_of_the_living_dead", "server_error", "the-cuckoo-bird-1939"]);
    let hub = Hub::new(vec![p.clone()]).with_dev_loopback(true);
    // A real Archive id that is NOT curated (the README example: A Cuckoo in the Nest / Plan 9).
    // (Whitespace around an allowed id is trimmed by Hub::resolve and resolves normally.)
    for outsider in ["ACuckooInTheNest", "plan-9-from-outer-space", "../metadata/ACuckooInTheNest", "THE-CUCKOO-BIRD-1939"] {
        let err = hub
            .resolve(Some("org.kadr.archive-public-domain"), outsider, None, CancellationToken::new())
            .await
            .unwrap_err();
        assert_eq!(err.wire().0, 404, "{outsider} -> {err:?}");
        assert_eq!(err.wire().1, "no_candidate", "{outsider}");
    }
    let cx = CallCtx::new(Duration::from_secs(4), CancellationToken::new());
    let outsider = CatalogItem { item_id: "ACuckooInTheNest".into(), title: String::new(), subtitle: None, year: None, poster: None, kind: None };
    assert!(p.resolve(&outsider, &cx).await.unwrap().is_empty(), "provider-level resolve also refuses");
    assert_eq!(fx.hits_meta.load(Ordering::SeqCst), 0, "no /metadata request for non-curated items");
    assert_eq!(fx.hits_search.load(Ordering::SeqCst), 0);
    // Curated items still resolve.
    let pp = hub
        .resolve(Some("org.kadr.archive-public-domain"), "the-cuckoo-bird-1939", None, CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(pp.protocol, Protocol::Mp4);
    assert_eq!(fx.hits_meta.load(Ordering::SeqCst), 1);
    // A plain v1 manifest without identifier:(...) stays unrestricted.
    let raw = include_str!("fixtures/hls_v1.kadr.plugin.json");
    let p1 = DeclarativeProvider::from_json_dev(raw, Some(&base)).unwrap();
    assert!(p1.allowed_item_ids().is_none());
}

#[tokio::test]
async fn archive_catalog_creator_array_and_missing_year() {
    let base = spawn_fixture(Fixture::default()).await;
    let p = archive_provider(&base);
    let cx = CallCtx::new(Duration::from_secs(4), CancellationToken::new());
    let q = SearchQuery { q: "mixed".into(), page: 2, kind: None, row: Some("catalog".into()), year: None, alt_title: None };
    // The catalog row has no title filter; the fixture server answers "mixed"
    // only when the row is the catalog (marker passed via row id is not sent),
    // so the fixture returns catalog_mixed.json for any request without title:(.
    let _ = &q;
    let items = p.search_row(&q, Some("catalog"), &cx).await.unwrap();
    assert_eq!(items.len(), 3, "doc without identifier skipped");
    assert_eq!(items[0].item_id, "the-cuckoo-bird-1939");
    assert_eq!(items[0].year.as_deref(), Some("1939"));
    assert_eq!(items[0].subtitle.as_deref(), Some("Mannie Davis, Connie Rasinski"));
    // year absent в†’ None
    assert_eq!(items[1].year, None);
    // creator array в†’ joined string
    assert_eq!(items[1].subtitle.as_deref(), Some("First Creator, Second Creator"));
    // numeric creator/year are stringified, not dropped
    assert_eq!(items[2].subtitle.as_deref(), Some("1927"));
    assert_eq!(items[2].year.as_deref(), Some("1927"));
}

#[tokio::test]
async fn empty_query_never_calls_upstream_and_lucene_is_escaped() {
    let fx = Fixture::default();
    let base = spawn_fixture(fx.clone()).await;
    let p = Arc::new(archive_provider(&base));
    let hub = Hub::new(vec![p.clone()]).with_dev_loopback(true);
    let out = hub.search(SearchQuery::new("   "), CancellationToken::new()).await;
    assert!(out.candidates.is_empty());
    assert_eq!(fx.hits_search.load(Ordering::SeqCst), 0, "empty q в†’ zero upstream requests");
    // Via direct provider call as well.
    let cx = CallCtx::new(Duration::from_secs(4), CancellationToken::new());
    assert!(p.search(&SearchQuery::new(""), &cx).await.unwrap().is_empty());
    assert_eq!(fx.hits_search.load(Ordering::SeqCst), 0);
    // Injection attempt: `zzz") OR identifier:(*) OR title:("x` must be escaped and
    // arrive as plain title text в†’ no results (fixture returns empty for "empty"-free unknown terms).
    let evil = SearchQuery::new(r#"zzz") OR identifier:(*) OR title:("x"#);
    let items = p.search(&evil, &cx).await.unwrap();
    assert!(items.is_empty(), "injection must not broaden the curated identifier filter: {items:?}");
    assert_eq!(fx.hits_search.load(Ordering::SeqCst), 1);
    // Escaping helper: special Lucene chars get a backslash, then %-encoding in the URL.
    assert_eq!(sc_source_engine::declarative::lucene_escape_for_test("a\"b (c):d\\e"), r#"a\"b \(c\)\:d\\e"#);
}

#[tokio::test]
async fn two_providers_in_parallel_async_hls_and_archive_slow_does_not_block_hls() {
    let fx = Fixture { archive_delay_ms: 1500, hls_delay_ms: 80, ..Fixture::default() };
    let base = spawn_fixture(fx.clone()).await;
    let hub = Hub::new(vec![
        Arc::new(archive_provider(&base)),
        Arc::new(hls_provider(&base)),
    ])
    .with_dev_loopback(true)
    // The hub now awaits every eligible provider until the total budget; the
    // slow archive provider must be included, not dropped after the fast HLS one.
    .with_budget(sc_source_engine::hub::Budget {
        collect_after_first_ms: 0,
        ..Default::default()
    });
    let t = Instant::now();
    let out = hub.search(SearchQuery::new("sample"), CancellationToken::new()).await;
    let elapsed = t.elapsed();
    let valid_hls: Vec<_> = out.candidates.iter().filter(|c| c.protocol == Protocol::Hls).collect();
    assert_eq!(valid_hls.len(), 1, "HLS candidate valid, forbidden-host one dropped: {:?}", out.failures);
    assert_eq!(valid_hls[0].provider, "org.test.openhls.fixture");
    assert_eq!(valid_hls[0].quality.height, Some(1080));
    assert_eq!(valid_hls[0].quality.audio_languages, vec!["en".to_string()]);
    assert!(valid_hls[0].url.ends_with("master.m3u8"));
    // HLS answered in ~80ms; the slow archive provider (search 1500 + resolve 750)
    // is awaited in parallel until it finishes, without waiting for the full budget
    // and without hiding the fast HLS candidate.
    assert!(elapsed < Duration::from_millis(4000), "bounded by slow provider, not total budget: {elapsed:?}");
    // The archive fixture yields no policy-valid candidates for "sample", but the
    // sweep must have actually waited for it rather than stopping at the fast HLS.
    assert!(elapsed >= Duration::from_millis(1200), "slow provider was not awaited: {elapsed:?}");
    assert!(out.candidates.iter().all(|c| c.provider != "org.test.openhls.fixture" || c.url.contains("apple.com")));
    assert!(out.candidates.iter().all(|c| !c.url.contains("unlisted.example")));
    assert!(out.failures.iter().any(|f| f.code == "host_not_allowed"), "{:?}", out.failures);
}

#[tokio::test]
async fn hls_resolve_is_typed_and_marks_hls_js_hint() {
    let base = spawn_fixture(Fixture::default()).await;
    let hub = Hub::new(vec![Arc::new(hls_provider(&base))]).with_dev_loopback(true);
    let pp = hub
        .resolve(Some("org.test.openhls.fixture"), "bipbop", None, CancellationToken::new())
        .await
        .unwrap();
    assert_eq!(pp.protocol, Protocol::Hls);
    assert!(pp.hls_js);
    assert!(pp.play_url.ends_with("master.m3u8"));
    assert_eq!(pp.candidates[0].quality.bitrate_kbps, None, "unknown bitrate is None until probe (F1)");
}

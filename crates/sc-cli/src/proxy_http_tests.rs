//! Integration tests for the local proxy and prober (task-53, F2).
//! A loopback axum fixture server plays an HLS origin (master/media playlist,
//! AES-128 key, init segment, ranged media, SRT subtitles, redirects, cookies).
//! Everything runs through the real sources router with `tower::ServiceExt`.

use super::sources_api::{router, SourcesState};
use async_trait::async_trait;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router as AxRouter};
use http_body_util::BodyExt;
use sc_source_engine::{
    CallCtx, CatalogItem, Protocol, ProviderDescriptor, ProviderError, Quality, SearchQuery,
    SourceProvider, StreamCandidate,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tower::ServiceExt;

#[derive(Clone, Default)]
struct Origin {
    hits_master: Arc<AtomicUsize>,
    hits_media: Arc<AtomicUsize>,
    hits_seg: Arc<AtomicUsize>,
    hits_redir: Arc<AtomicUsize>,
}


const SEG_BYTES: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

const MASTER: &str = "#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aac\",NAME=\"Deutsch\",LANGUAGE=\"de\",URI=\"audio/live\"\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS=\"avc1.4d401e,mp4a.40.2\"\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS=\"avc1.64001f,mp4a.40.2\"\nhigh/index.m3u8\n";

const MEDIA_VOD: &str = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI=\"/media/key.bin\",IV=0x1\n#EXT-X-MAP:URI=\"/media/init.mp4\"\n#EXTINF:4.0,\n/media/seg-0.m4s\n#EXTINF:4.0,\n/media/seg-1.m4s\n#EXT-X-ENDLIST\n";

const MEDIA_LIVE: &str = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:7\n#EXTINF:2.0,\n/media/seg-0.m4s\n";

/// Apple BipBop-style media playlist: `EXT-X-MAP` (and `EXT-X-KEY`) carry a
/// trailing `BYTERANGE="…"` attribute that must survive the rewrite as a
/// separate quoted attribute (regression: it used to be glued to `URI="…"`
/// and leak into the proxy's `p=` query parameter → 403 host_not_allowed).
const MEDIA_MAP_BYTERANGE: &str = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:6\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI=\"/media/key.bin\",IV=0x1,BYTERANGE=\"4@0\"\n#EXT-X-MAP:URI=\"/media/init.mp4\",BYTERANGE=\"4@0\"\n#EXTINF:6.0,\n/media/seg-0.m4s\n#EXT-X-ENDLIST\n";

const MEDIA_DRM: &str = "#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://fairplay-key\"\n#EXTINF:4.0,\n/media/seg-0.m4s\n#EXT-X-ENDLIST\n";

const SRT: &str = "1\r\n00:00:01,000 --> 00:00:03,500\r\nПривет, мир\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,000\r\nSecond\r\n";

async fn origin_master(axum::extract::State(origin): axum::extract::State<Origin>) -> impl IntoResponse {
    origin.hits_master.fetch_add(1, Ordering::SeqCst);
    let mut r = ([("content-type", "application/vnd.apple.mpegurl"), ("set-cookie", "sid=SECRETCOOKIE; HttpOnly"), ("server", "fixture-origin/1.0"), ("x-secret-internal", "leak")], MASTER).into_response();
    r.headers_mut().insert("access-control-allow-origin", "https://upstream.example".parse().unwrap());
    r
}

async fn origin_media(axum::extract::State(origin): axum::extract::State<Origin>, axum::extract::Path(name): axum::extract::Path<String>) -> impl IntoResponse {
    origin.hits_media.fetch_add(1, Ordering::SeqCst);
    match name.as_str() {
        "low" | "high" => (StatusCode::OK, [("content-type", "application/vnd.apple.mpegurl")], MEDIA_VOD),
        "live" => (StatusCode::OK, [("content-type", "application/vnd.apple.mpegurl")], MEDIA_LIVE),
        "drm" => (StatusCode::OK, [("content-type", "application/vnd.apple.mpegurl")], MEDIA_DRM),
        "mapbr" => (StatusCode::OK, [("content-type", "application/vnd.apple.mpegurl")], MEDIA_MAP_BYTERANGE),
        "audio" => (StatusCode::OK, [("content-type", "application/vnd.apple.mpegurl")], MEDIA_LIVE),
        _ => (StatusCode::NOT_FOUND, [("content-type", "text/plain")], "nope"),
    }
}

async fn origin_segment(
    axum::extract::State(origin): axum::extract::State<Origin>,
    axum::extract::Path(name): axum::extract::Path<String>,
    headers: axum::http::HeaderMap,
    method: axum::http::Method,
) -> impl IntoResponse {
    origin.hits_seg.fetch_add(1, Ordering::SeqCst);
    match name.as_str() {
        "key.bin" | "init.mp4" => {
            let mut r = (StatusCode::OK, [("content-type", "application/octet-stream"), ("set-cookie", "k=v; Path=/")], vec![1u8, 2, 3, 4]).into_response();
            r.headers_mut().insert("set-cookie", "tracking=1".parse().unwrap());
            return r;
        }
        "srt" => return (StatusCode::OK, [("content-type", "application/x-subrip")], SRT).into_response(),
        "vtt" => return (StatusCode::OK, [("content-type", "text/vtt; charset=utf-8")], "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n").into_response(),
        "not-a-playlist" => return (StatusCode::OK, [("content-type", "text/html")], "<html>captive portal</html>").into_response(),
        _ => {}
    }
    if name == "not-a-playlist.m3u8" {
        return (StatusCode::OK, [("content-type", "text/html")], "<html>captive portal</html>").into_response();
    }
    // Ranged media: honour Range: bytes=a-b → 206 with Content-Range.
    let total = SEG_BYTES.len();
    let range = headers.get("range").and_then(|v| v.to_str().ok()).and_then(|r| r.strip_prefix("bytes="));
    let mut r = if let Some(spec) = range {
        let (a, b) = spec.split_once('-').unwrap_or(("0", ""));
        let start: usize = a.trim().parse().unwrap_or(0).min(total.saturating_sub(1));
        let end: usize = if b.trim().is_empty() { total - 1 } else { b.trim().parse::<usize>().unwrap_or(total - 1).min(total - 1) };
        let slice = SEG_BYTES[start..=end].to_vec();
        let mut r = (StatusCode::PARTIAL_CONTENT, [("content-type", "video/mp4"), ("accept-ranges", "bytes"), ("etag", "\"seg-etag\""), ("x-hop", "drop-me")], slice).into_response();
        r.headers_mut().insert("content-range", format!("bytes {start}-{end}/{total}").parse().unwrap());
        r.headers_mut().insert("set-cookie", "seg=SECRET; HttpOnly".parse().unwrap());
        r
    } else {
        (StatusCode::OK, [("content-type", "video/mp4"), ("accept-ranges", "bytes")], SEG_BYTES.to_vec()).into_response()
    };
    if method == axum::http::Method::HEAD {
        r = r.into_response();
    }
    r
}

async fn origin_redirect(axum::extract::State(origin): axum::extract::State<Origin>, axum::extract::Path(kind): axum::extract::Path<String>) -> impl IntoResponse {
    origin.hits_redir.fetch_add(1, Ordering::SeqCst);
    let loc = match kind.as_str() {
        "ok" => "/media/seg-0.m4s",
        "evil" => "https://evil.example/steal",
        "loop" => "/redirect/loop",
        "to-http-public" => "http://download.blender.org/x.mp4",
        _ => "/media/seg-0.m4s",
    };
    axum::response::Response::builder()
        .status(StatusCode::FOUND)
        .header("location", loc)
        .header("set-cookie", "redir=1")
        .body(Body::from("redirecting"))
        .unwrap()
}

async fn origin_unavailable() -> impl IntoResponse {
    (StatusCode::SERVICE_UNAVAILABLE, "maintenance")
}

async fn origin_html_error() -> impl IntoResponse {
    (StatusCode::OK, [("content-type", "text/html")], "<html>login wall</html>")
}

fn origin_router(origin: Origin) -> AxRouter {
    AxRouter::new()
        .route("/vod/master.m3u8", get(origin_master))
        .route("/vod/{v}/index.m3u8", get(origin_media))
        .route("/vod/audio/{lang}", get(|axum::extract::State(o): axum::extract::State<Origin>| async move { origin_media(axum::extract::State(o), axum::extract::Path("live".to_string())).await }))
        .route("/media/{name}", get(origin_segment).head(origin_segment))
        .route("/redirect/{kind}", get(origin_redirect))
        .route("/gone", get(origin_unavailable))
        .route("/loginwall.m3u8", get(origin_html_error))
        .with_state(origin)
}

async fn spawn_origin(origin: Origin) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = origin_router(origin);
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

/// Fake provider returning fixed candidates for one item.
struct Fake {
    desc: ProviderDescriptor,
    cands: Vec<StreamCandidate>,
    item: CatalogItem,
}

impl Fake {
    fn new(id: &str, hosts: &[&str], url: &str, height: u16) -> Self {
        Fake {
            desc: ProviderDescriptor {
                id: id.into(),
                name: id.into(),
                version: Some("1.0.0".into()),
                kinds: vec!["source-provider".into()],
                capabilities: vec!["catalog".into(), "search".into(), "stream".into()],
                hosts: hosts.iter().map(|s| s.to_string()).collect(),
            },
            cands: vec![StreamCandidate {
                id: String::new(),
                provider: String::new(),
                item_id: "item-1".into(),
                title: "Fixture item".into(),
                protocol: Protocol::Other,
                url: url.into(),
                headers: BTreeMap::new(),
                quality: Quality { height: Some(height), width: Some(height * 16 / 9), bitrate_kbps: Some(1500), ..Quality::default() },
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
            }],
            item: CatalogItem { item_id: "item-1".into(), title: "Fixture item".into(), subtitle: None, year: None, poster: None, kind: None },
        }
    }
}

#[async_trait]
impl SourceProvider for Fake {
    fn descriptor(&self) -> &ProviderDescriptor {
        &self.desc
    }
    async fn search(&self, _q: &SearchQuery, _cx: &CallCtx) -> Result<Vec<CatalogItem>, ProviderError> {
        Ok(vec![self.item.clone()])
    }
    async fn resolve(&self, _item: &CatalogItem, _cx: &CallCtx) -> Result<Vec<StreamCandidate>, ProviderError> {
        Ok(self.cands.clone())
    }
}

fn app_for(tmp: &std::path::Path, provider: Fake) -> axum::Router {
    router::<()>(SourcesState::with_providers(tmp.to_path_buf(), vec![Arc::new(provider)]).with_dev_loopback(true))
}

async fn send(app: &axum::Router, req: Request<Body>) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
    let resp = app.clone().oneshot(req).await.unwrap();
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, headers, bytes)
}

fn get_req(uri: &str, extra: &[(&str, &str)]) -> Request<Body> {
    let mut b = Request::builder().method("GET").uri(uri).header("host", "127.0.0.1:8787");
    for (k, v) in extra {
        b = b.header(*k, *v);
    }
    b.body(Body::empty()).unwrap()
}

async fn resolve_json(app: &axum::Router, body: Value) -> (StatusCode, Value) {
    let req = Request::builder()
        .method("POST")
        .uri("/api/sources/resolve")
        .header("host", "127.0.0.1:8787")
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let (st, _, bytes) = send(app, req).await;
    (st, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

#[tokio::test]
async fn hls_resolve_returns_proxy_play_url_and_proxy_rewrites_master_and_media() {
    let tmp = tempfile::tempdir().unwrap();
    let origin = Origin::default();
    let base = spawn_origin(origin.clone()).await;
    let provider = Fake::new("p.hls", &["127.0.0.1"], &format!("{base}/vod/master.m3u8"), 720);
    let app = app_for(tmp.path(), provider);

    // resolve → playUrl is the local proxy for HLS; proxyUrl present on candidates.
    let (st, rv) = resolve_json(&app, json!({"pluginId": "p.hls", "itemId": "item-1"})).await;
    assert_eq!(st, StatusCode::OK, "{rv}");
    assert_eq!(rv["protocol"], "hls");
    assert_eq!(rv["direct"], false);
    let play = rv["playUrl"].as_str().unwrap();
    assert!(play.starts_with("/api/proxy?u="), "{play}");
    let sid = rv["sid"].as_str().unwrap().to_string();
    assert!(play.contains(&format!("sid={sid}")));
    assert!(play.contains("p=p.hls"));
    assert_eq!(rv["proxyUrl"], play);
    assert!(rv["candidates"][0]["proxyUrl"].as_str().unwrap().starts_with("/api/proxy?"));
    assert_eq!(rv["candidates"][0]["url"], format!("{base}/vod/master.m3u8"));

    // Fetch the master playlist through the proxy (as hls.js would: with Origin).
    let (st, h, body) = send(&app, get_req(play, &[("origin", "http://127.0.0.1:8787")])).await;
    assert_eq!(st, StatusCode::OK);
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360"));
    // Every variant/rendition URI is rewritten to the local proxy; no origin URL leaks.
    assert!(!text.contains(&base), "origin URL must not leak: {text}");
    let proxied: Vec<&str> = text.lines().filter(|l| l.starts_with("/api/proxy?")).collect();
    assert_eq!(proxied.len(), 2, "2 variant URI lines: {text}");
    // 2 variants + 1 audio rendition URI attribute all go through the proxy.
    assert_eq!(text.matches("/api/proxy?").count(), 3, "{text}");
    for line in &proxied {
        assert!(line.contains(&format!("sid={sid}")), "{line}");
        assert!(line.contains("p=p.hls"));
    }
    assert!(text.contains("sid={sid}") || text.contains(&format!("sid={sid}")));
    assert!(text.contains("#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aac\",NAME=\"Deutsch\",LANGUAGE=\"de\",URI=\"/api/proxy?u="));
    assert_eq!(h["content-type"], "application/vnd.apple.mpegurl");
    assert!(h["cache-control"].to_str().unwrap().contains("private, max-age=30"));
    // CORS reflects the loopback UI origin and exposes Range headers.
    assert_eq!(h["access-control-allow-origin"], "http://127.0.0.1:8787");
    assert!(h["access-control-expose-headers"].to_str().unwrap().contains("Content-Range"));
    assert!(h["vary"].to_str().unwrap().contains("Origin"));
    // Upstream cookies / server / internal headers / CORS are not forwarded.
    assert!(h.get("set-cookie").is_none());
    assert!(h.get("server").is_none());
    assert!(h.get("x-secret-internal").is_none());
    assert_eq!(origin.hits_master.load(Ordering::SeqCst), 1);

    // Second request: served from the proxy cache (upstream not hit again).
    let (st, h2, _) = send(&app, get_req(play, &[])).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(h2["x-kadr-proxy-cache"], "hit");
    assert_eq!(origin.hits_master.load(Ordering::SeqCst), 1);

    // Follow a rewritten child (variant playlist): decode u from the proxied line.
    let child_line = proxied[0];
    let (st, _, child_body) = send(&app, get_req(child_line, &[])).await;
    assert_eq!(st, StatusCode::OK);
    let child = String::from_utf8(child_body).unwrap();
    assert!(child.contains("#EXT-X-KEY:METHOD=AES-128"));
    assert!(child.contains("#EXT-X-MAP:URI=\"/api/proxy?u="));
    assert!(!child.contains(&base), "media playlist must not leak origin URLs: {child}");
    // Segments rewritten; 2 segments + init + key = 4 proxy URIs.
    let child_uris: Vec<&str> = child.lines().filter(|l| l.starts_with("/api/proxy?")).collect();
    assert_eq!(child_uris.len(), 2, "two segment lines: {child}");
    assert!(child.contains("URI=\"/api/proxy?"));
    assert!(origin.hits_media.load(Ordering::SeqCst) >= 1);
    // VOD child is cached too.
    let (_, h3, _) = send(&app, get_req(child_line, &[])).await;
    assert_eq!(h3["x-kadr-proxy-cache"], "hit");

    // Fetch a segment through the rewritten URI → raw bytes streamed.
    let seg_line = child_uris[0];
    let (st, h, seg) = send(&app, get_req(seg_line, &[])).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(seg, SEG_BYTES);
    assert_eq!(h["content-type"], "video/mp4");
    assert!(h.get("set-cookie").is_none(), "upstream Set-Cookie must be stripped");
    assert!(h.get("x-hop").is_none());
}

/// Regression test for the live Apple BipBop `fragLoadError`: the rewritten
/// `#EXT-X-MAP:URI="…",BYTERANGE="…"` must keep the new URI inside quotes and
/// `BYTERANGE` as a separate attribute, so the proxy sees a clean `p=<pluginId>`
/// and serves the init segment (with the client's Range forwarded) instead of
/// answering 403 host_not_allowed.
#[tokio::test]
async fn map_and_key_with_byterange_keep_quotes_and_clean_plugin_param() {
    let tmp = tempfile::tempdir().unwrap();
    let origin = Origin::default();
    let base = spawn_origin(origin.clone()).await;
    let provider = Fake::new("p.mapbr", &["127.0.0.1"], &format!("{base}/vod/master.m3u8"), 720);
    let app = app_for(tmp.path(), provider);
    let (st, rv) = resolve_json(&app, json!({"pluginId": "p.mapbr", "itemId": "item-1"})).await;
    assert_eq!(st, StatusCode::OK, "{rv}");
    let sid = rv["sid"].as_str().unwrap().to_string();
    let enc = super::proxy_api::b64url_encode;
    let media = format!("{base}/vod/mapbr/index.m3u8");
    let uri = format!("/api/proxy?u={}&sid={sid}&p=p.mapbr", enc(media.as_bytes()));
    let (st, _, body) = send(&app, get_req(&uri, &[])).await;
    assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let text = String::from_utf8(body).unwrap();
    let map_line = text.lines().find(|l| l.starts_with("#EXT-X-MAP:")).expect("EXT-X-MAP line");
    let key_line = text.lines().find(|l| l.starts_with("#EXT-X-KEY:")).expect("EXT-X-KEY line");
    // Expected shape: URI="<proxied>",BYTERANGE="4@0" — quoted, separate attr.
    assert!(map_line.starts_with("#EXT-X-MAP:URI=\"/api/proxy?u="), "{map_line}");
    assert!(map_line.ends_with("\",BYTERANGE=\"4@0\""), "BYTERANGE must stay a separate quoted attribute: {map_line}");
    assert_eq!(map_line.matches('"').count(), 4, "two quoted attributes, no stray quote: {map_line}");
    assert!(!map_line.contains("p=p.mapbr,BYTERANGE"), "{}", map_line);
    assert!(key_line.starts_with("#EXT-X-KEY:METHOD=AES-128,URI=\"/api/proxy?u="), "{key_line}");
    assert!(key_line.ends_with("\",IV=0x1,BYTERANGE=\"4@0\""), "{key_line}");
    assert_eq!(key_line.matches('"').count(), 4, "two quoted attrs (URI, BYTERANGE): {key_line}");

    // Take the URI exactly as hls.js would: text between the quotes of URI="…".
    let map_uri = map_line.split("URI=\"").nth(1).unwrap().split('"').next().unwrap();
    assert!(map_uri.starts_with("/api/proxy?u="), "{map_uri}");
    assert!(map_uri.contains(&format!("&sid={sid}&p=p.mapbr")), "plugin param must be clean: {map_uri}");
    assert!(!map_uri.contains("BYTERANGE") && !map_uri.contains('"') && !map_uri.contains(','), "{map_uri}");
    // hls.js requests the map with a Range derived from BYTERANGE="4@0".
    let (st, _, body) = send(&app, get_req(map_uri, &[("range", "bytes=0-3"), ("origin", "http://127.0.0.1:8787")])).await;
    assert_eq!(st, StatusCode::OK, "init segment must be served, not 403: {}", String::from_utf8_lossy(&body));
    assert_eq!(body.len(), 4, "map bytes: {body:?}");
    // Same for the AES-128 key URI with its own BYTERANGE.
    let key_uri = key_line.split("URI=\"").nth(1).unwrap().split('"').next().unwrap();
    assert!(key_uri.contains(&format!("&sid={sid}&p=p.mapbr")), "{key_uri}");
    assert!(!key_uri.contains("BYTERANGE") && !key_uri.contains('"'), "{key_uri}");
    let (st, _, body) = send(&app, get_req(key_uri, &[("range", "bytes=0-3")])).await;
    assert_eq!(st, StatusCode::OK, "key must be served, not 403: {}", String::from_utf8_lossy(&body));
    assert_eq!(body.len(), 4);
}

#[tokio::test]
async fn proxy_streams_range_206_head_and_strips_cookies() {
    let tmp = tempfile::tempdir().unwrap();
    let origin = Origin::default();
    let base = spawn_origin(origin.clone()).await;
    let provider = Fake::new("p.mp4", &["127.0.0.1"], &format!("{base}/media/seg-0.mp4"), 480);
    let app = app_for(tmp.path(), provider);
    let (st, rv) = resolve_json(&app, json!({"pluginId": "p.mp4", "itemId": "item-1"})).await;
    assert_eq!(st, StatusCode::OK, "{rv}");
    // MP4 stays direct by default, with an explicit proxyUrl available.
    assert_eq!(rv["protocol"], "mp4");
    assert_eq!(rv["direct"], true);
    assert_eq!(rv["playUrl"], format!("{base}/media/seg-0.mp4"));
    let proxy = rv["proxyUrl"].as_str().unwrap().to_string();
    assert!(proxy.starts_with("/api/proxy?"));

    // Full GET.
    let (st, h, body) = send(&app, get_req(&proxy, &[])).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, SEG_BYTES);
    assert_eq!(h["accept-ranges"], "bytes");
    assert!(h.get("set-cookie").is_none());

    // Range: bytes=2-5 → 206 + Content-Range forwarded, partial body, headers intact.
    let (st, h, body) = send(&app, get_req(&proxy, &[("range", "bytes=2-5")])).await;
    assert_eq!(st, StatusCode::PARTIAL_CONTENT);
    assert_eq!(body, &SEG_BYTES[2..=5]);
    assert_eq!(h["content-range"], format!("bytes 2-5/{}", SEG_BYTES.len()));
    assert_eq!(h["content-length"], "4");
    assert_eq!(h["accept-ranges"], "bytes");
    assert_eq!(h["etag"], "\"seg-etag\"");
    assert!(h.get("set-cookie").is_none(), "no Set-Cookie leak on ranged responses");
    // Upstream never sends CORS headers; the proxy emits loopback CORS only.
    let (_, h, _) = send(&app, get_req(&proxy, &[("origin", "http://localhost:5173")])).await;
    assert_eq!(h["access-control-allow-origin"], "http://localhost:5173");

    // HEAD: status + headers from upstream, empty body.
    let req = Request::builder().method("HEAD").uri(&proxy).header("host", "127.0.0.1:8787").body(Body::empty()).unwrap();
    let (st, h, body) = send(&app, req).await;
    assert_eq!(st, StatusCode::OK);
    assert!(body.is_empty());
    assert_eq!(h["content-length"].to_str().unwrap(), SEG_BYTES.len().to_string());
    assert_eq!(h["content-type"], "video/mp4");
}

#[tokio::test]
async fn proxy_follows_allowed_redirect_and_refuses_foreign_or_looping_redirect() {
    let tmp = tempfile::tempdir().unwrap();
    let origin = Origin::default();
    let base = spawn_origin(origin.clone()).await;
    // Session for a candidate on the fixture host; arbitrary paths on the same
    // host are then proxied (a session is scoped to the candidate's host policy).
    let provider = Fake::new("p.redir", &["127.0.0.1"], &format!("{base}/media/seg-0.m4s"), 480);
    let app = app_for(tmp.path(), provider);
    let (st, rv) = resolve_json(&app, json!({"pluginId": "p.redir", "itemId": "item-1"})).await;
    assert_eq!(st, StatusCode::OK, "{rv}");
    let sid = rv["sid"].as_str().unwrap();
    let mk = |path: &str| format!("/api/proxy?u={}&sid={sid}&p=p.redir", super::proxy_api::b64url_encode(format!("{base}{path}").as_bytes()));
    // Allowed same-host redirect → followed, final body streamed.
    let (st, h, body) = send(&app, get_req(&mk("/redirect/ok"), &[])).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body, SEG_BYTES);
    assert!(h.get("set-cookie").is_none());
    assert!(origin.hits_redir.load(Ordering::SeqCst) >= 1);
    // Redirect to a host outside the allowlist → refused, upstream not contacted.
    let (st, h, body) = send(&app, get_req(&mk("/redirect/evil"), &[])).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "{}", String::from_utf8_lossy(&body));
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["error"], "host_not_allowed");
    assert_eq!(h["access-control-allow-origin"], "*");
    // Redirect loop → bounded (5 hops) and reported, not hung.
    let (st, _, body) = send(&app, get_req(&mk("/redirect/loop"), &[])).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["error"], "too_many_redirects");
    // Redirect to plain http on a public (global-allowlist) host → policy_violation.
    let (st, _, body) = send(&app, get_req(&mk("/redirect/to-http-public"), &[])).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["error"], "policy_violation");
    // Upstream error status → mapped, no raw upstream body leaked.
    let (st, _, body) = send(&app, get_req(&mk("/gone"), &[])).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert!(!String::from_utf8_lossy(&body).contains("maintenance"));
    assert_eq!(v["error"], "upstream_status");
    // A .m3u8 route returning HTML (captive portal/login wall) → bad_playlist, not cached.
    let (st, _, body) = send(&app, get_req(&mk("/loginwall.m3u8"), &[])).await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["error"], "bad_playlist");
}

#[tokio::test]
async fn proxy_refuses_unknown_session_foreign_plugin_bad_urls_and_drm_playlists() {
    let tmp = tempfile::tempdir().unwrap();
    let origin = Origin::default();
    let base = spawn_origin(origin.clone()).await;
    let provider = Fake::new("p.sec", &["127.0.0.1"], &format!("{base}/vod/master.m3u8"), 720);
    let app = app_for(tmp.path(), provider);
    let (st, rv) = resolve_json(&app, json!({"pluginId": "p.sec", "itemId": "item-1"})).await;
    assert_eq!(st, StatusCode::OK, "{rv}");
    let sid = rv["sid"].as_str().unwrap().to_string();
    let enc = super::proxy_api::b64url_encode;

    // Missing params → 400.
    let (st, _, body) = send(&app, get_req("/api/proxy", &[])).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "no params: {}", String::from_utf8_lossy(&body));
    let (st, _, body) = send(&app, get_req(&format!("/api/proxy?u={}&p=p.sec", enc(b"https://archive.org/x.mp4")), &[])).await;
    assert_eq!(st, StatusCode::BAD_REQUEST, "no sid: {}", String::from_utf8_lossy(&body));
    // Unknown session → 404 unknown_session (never an open proxy).
    let (st, _, body) = send(&app, get_req(&format!("/api/proxy?u={}&sid=c_doesnotexist&p=p.sec", enc(b"https://archive.org/x.mp4")), &[])).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["error"], "unknown_session");
    // Wrong plugin id for the session → 403.
    let u_ok = enc(format!("{base}/media/seg-0.m4s").as_bytes());
    let (st, _, body) = send(&app, get_req(&format!("/api/proxy?u={u_ok}&sid={sid}&p=p.other"), &[])).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["error"], "host_not_allowed");
    // Invalid base64 / non-UTF8 → 400.
    let (st, _, _) = send(&app, get_req(&format!("/api/proxy?u=!!!notb64&sid={sid}&p=p.sec"), &[])).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);
    // Target host outside the session policy → 403 host_not_allowed.
    let (st, _, body) = send(&app, get_req(&format!("/api/proxy?u={}&sid={sid}&p=p.sec", enc(b"https://evil.example/x.mp4")), &[])).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["error"], "host_not_allowed");
    // Another loopback port on the same host is covered by the plugin host
    // entry "127.0.0.1" (host-only allowlist, same as Jellyfin on LAN).
    // Target with DRM / P2P markers → 422 policy_violation (even on allowed host).
    for raw in [
        format!("{base}/media/seg-0.m4s?licenseUrl=https://widevine.example/lic"),
        format!("{base}/media/movie.torrent"),
    ] {
        let (st, _, body) = send(&app, get_req(&format!("/api/proxy?u={}&sid={sid}&p=p.sec", enc(raw.as_bytes())), &[])).await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{}", String::from_utf8_lossy(&body));
        assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["error"], "policy_violation");
    }
    let (st, _, body) = send(&app, get_req(&format!("/api/proxy?u={}&sid={sid}&p=p.sec", enc(b"magnet:?xt=urn:btih:abc")), &[])).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{}", String::from_utf8_lossy(&body));

    // DRM playlist (SAMPLE-AES) inside an allowed host → 422 policy_violation.
    let drm = enc(format!("{base}/vod/drm/index.m3u8").as_bytes());
    let (st, _, body) = send(&app, get_req(&format!("/api/proxy?u={drm}&sid={sid}&p=p.sec"), &[])).await;
    assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY, "{}", String::from_utf8_lossy(&body));
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["error"], "policy_violation");
    assert!(v["reason"].as_str().unwrap().contains("SAMPLE-AES"), "{v}");

    // Non-loopback Origin is rejected by the router guard; OPTIONS preflight for loopback.
    let (st, _, _) = send(&app, get_req("/api/sources/providers", &[("origin", "https://evil.example")])).await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    let req = Request::builder()
        .method("OPTIONS")
        .uri("/api/proxy")
        .header("host", "127.0.0.1:8787")
        .header("origin", "http://127.0.0.1:8787")
        .header("access-control-request-method", "GET")
        .header("access-control-request-headers", "range")
        .body(Body::empty())
        .unwrap();
    let (st, h, _) = send(&app, req).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert_eq!(h["access-control-allow-origin"], "http://127.0.0.1:8787");
    assert!(h["access-control-allow-methods"].to_str().unwrap().contains("GET"));
    assert!(h["access-control-allow-headers"].to_str().unwrap().to_ascii_lowercase().contains("range"));
}

#[tokio::test]
async fn proxy_converts_srt_to_vtt_caches_it_and_detects_live_playlist() {
    let tmp = tempfile::tempdir().unwrap();
    let origin = Origin::default();
    let base = spawn_origin(origin.clone()).await;
    let provider = Fake::new("p.sub", &["127.0.0.1"], &format!("{base}/media/x.mp4"), 480);
    let app = app_for(tmp.path(), provider);
    let (st, rv) = resolve_json(&app, json!({"pluginId": "p.sub", "itemId": "item-1"})).await;
    assert_eq!(st, StatusCode::OK, "{rv}");
    let sid = rv["sid"].as_str().unwrap().to_string();
    let enc = super::proxy_api::b64url_encode;

    let srt = enc(format!("{base}/media/srt").as_bytes());
    let (st, h, body) = send(&app, get_req(&format!("/api/proxy?u={srt}&sid={sid}&p=p.sub"), &[])).await;
    assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let text = String::from_utf8(body).unwrap();
    assert!(text.starts_with("WEBVTT\n\n"), "{text}");
    assert!(text.contains("00:00:01.000 --> 00:00:03.500\nПривет, мир\n"), "{text}");
    assert!(!text.contains(",500"));
    assert_eq!(h["content-type"], "text/vtt; charset=utf-8");
    assert!(h["cache-control"].to_str().unwrap().contains("max-age=1200"));
    let hits_after_first = origin.hits_seg.load(Ordering::SeqCst);
    // Cached (SRT converted once): upstream not called again.
    let (st, h, body2) = send(&app, get_req(&format!("/api/proxy?u={srt}&sid={sid}&p=p.sub"), &[])).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(h["x-kadr-proxy-cache"], "hit");
    assert_eq!(body2, text.as_bytes());
    assert_eq!(origin.hits_seg.load(Ordering::SeqCst), hits_after_first);

    // VTT passthrough.
    let vtt = enc(format!("{base}/media/vtt").as_bytes());
    let (st, _, body) = send(&app, get_req(&format!("/api/proxy?u={vtt}&sid={sid}&p=p.sub"), &[])).await;
    assert_eq!(st, StatusCode::OK);
    let text = String::from_utf8(body).unwrap();
    assert!(text.starts_with("WEBVTT"));
    assert!(text.contains("Hi"));

    // Live media playlist (no ENDLIST) → max-age=1 and not treated as VOD cache.
    let live = enc(format!("{base}/vod/live/index.m3u8").as_bytes());
    let uri = format!("/api/proxy?u={live}&sid={sid}&p=p.sub");
    let (st, h, body) = send(&app, get_req(&uri, &[])).await;
    assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert!(h["cache-control"].to_str().unwrap().contains("max-age=1"), "{:?}", h["cache-control"]);
    let text = String::from_utf8(body).unwrap();
    assert!(text.contains("#EXT-X-MEDIA-SEQUENCE:7"));
    assert!(text.lines().any(|l| l.starts_with("/api/proxy?u=")), "{text}");
    assert!(!text.contains(&base));
}

#[tokio::test]
async fn probe_endpoint_reports_hls_variants_and_mp4_range_throughput() {
    let tmp = tempfile::tempdir().unwrap();
    let origin = Origin::default();
    let base = spawn_origin(origin.clone()).await;
    // Provider with two candidates: HLS master and an MP4.
    let mut hls = Fake::new("p.probe", &["127.0.0.1"], &format!("{base}/vod/master.m3u8"), 720);
    let mp4 = StreamCandidate {
        id: String::new(),
        provider: String::new(),
        item_id: "item-1".into(),
        title: "MP4".into(),
        protocol: Protocol::Mp4,
        url: format!("{base}/media/seg-0.m4s"),
        headers: BTreeMap::new(),
        quality: Quality::default(),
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
    };
    hls.cands.push(mp4);
    let app = app_for(tmp.path(), hls);

    let post = |uri: &str, body: Value| {
        Request::builder()
            .method("POST")
            .uri(uri)
            .header("host", "127.0.0.1:8787")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    };
    // Probe before resolve → 404 unknown_session.
    let (st, _, body) = send(&app, post("/api/sources/probe", json!({"candidate_id": "c_nope"}))).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(serde_json::from_slice::<Value>(&body).unwrap()["error"], "unknown_session");
    let (st, _, _) = send(&app, post("/api/sources/probe", json!({}))).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, rv) = resolve_json(&app, json!({"pluginId": "p.probe", "itemId": "item-1"})).await;
    assert_eq!(st, StatusCode::OK, "{rv}");
    let cands = rv["candidates"].as_array().unwrap();
    let hls_c = cands.iter().find(|c| c["protocol"] == "hls").expect("hls candidate");
    let mp4_c = cands.iter().find(|c| c["protocol"] == "mp4").expect("mp4 candidate");
    let hls_id = hls_c["id"].as_str().unwrap();

    // HLS master probe → TTFR and variants parsed from EXT-X-STREAM-INF.
    let (st, _, body) = send(&app, post("/api/sources/probe", json!({"candidate_id": hls_id}))).await;
    assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let p: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(p["ok"], true, "{p}");
    assert_eq!(p["protocol"], "hls");
    assert_eq!(p["cached"], false);
    assert_eq!(p["height"], 720);
    assert_eq!(p["width"], 1280);
    assert_eq!(p["bitrate_kbps"], 3000);
    let variants = p["variants"].as_array().unwrap();
    assert_eq!(variants.len(), 2);
    assert_eq!(variants[0]["height"], 360);
    assert_eq!(variants[1]["bandwidth"], 3000000);
    assert!(p["throughput_kbps"].as_u64().unwrap() > 0, "playlist throughput measured: {p}");
    // Cached on second probe.
    let (st, _, body) = send(&app, post("/api/sources/probe", json!({"candidate_id": hls_id}))).await;
    assert_eq!(st, StatusCode::OK);
    let p2: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(p2["cached"], true);
    assert_eq!(p2["height"], 720);

    // MP4 probe: Range sample → TTFB + throughput, no full download.
    let mp4_id = mp4_c["id"].as_str().unwrap();
    let seg_hits_before = origin.hits_seg.load(Ordering::SeqCst);
    let (st, _, body) = send(&app, post("/api/sources/probe", json!({"candidate_id": mp4_id}))).await;
    assert_eq!(st, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let p: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(p["ok"], true, "{p}");
    assert_eq!(p["protocol"], "mp4");
    assert!(p["ttfb_ms"].is_u64());
    // Fixture file is only 36 bytes, so throughput may legitimately stay 0
    // (below the minimum sample) — but a successful measurement is also fine.
    assert!(p["throughput_kbps"].is_u64());
    assert_eq!(origin.hits_seg.load(Ordering::SeqCst), seg_hits_before + 1, "single ranged request");
}

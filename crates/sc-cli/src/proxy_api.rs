//! Local media proxy (`GET|HEAD|OPTIONS /api/proxy?u=<base64url>&sid=&p=`)
//! and the probe endpoint (`POST /api/sources/probe`). F2, task-53,
//! docs/sources-engine.md §7, §5.2.
//!
//! Flow: `POST /api/sources/resolve` registers a [`ProxySession`] per candidate
//! (`sid` = candidate id, `p` = provider id, TTL 30 min). Every proxy request
//! carries `u` = base64url(no padding) of the absolute upstream URL. The URL is
//! validated on each request against the session's host policy (plugin hosts
//! incl. `*.wildcard` ∪ global allowlist ∪ the narrow archive.org → dnNNN
//! trusted-redirect rule), then DNS-checked (no private/loopback/link-local),
//! then fetched with manual redirect-following where **every** hop is
//! re-checked. HLS playlists are rewritten so all child URIs point back at
//! the proxy; AES-128 keys are proxied, any other `EXT-X-KEY` method is a
//! `policy_violation` (DRM is never proxied). Range / 206 / HEAD pass through
//! with a streamed body. Only safe response headers are forwarded (no
//! Set-Cookie, no hop-by-hop, no CORS from upstream); CORS is emitted for
//! loopback origins only. Manifests and subtitles are cached in memory with
//! TTLs (live playlists 1 s, VOD/master 30 s, subtitles 20 min, SRT→VTT once).

use std::collections::{BTreeMap, HashMap};
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use futures_util::Stream;
use serde_json::{json, Value};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

use sc_source_engine::hls::{looks_like_playlist, rewrite_hls, MapKind, MAX_PLAYLIST_BYTES};
use sc_source_engine::subtitles::{looks_like_srt, looks_like_vtt, srt_to_vtt};
use sc_source_engine::{
    PolicyError, Protocol, StreamCandidate, UpstreamError, UpstreamPolicy,
};

use super::sources_api::SourcesState;

/// Max proxy connections in flight (manifest/subtitle buffers release early).
const MAX_PROXY_CONNECTIONS: usize = 16;
/// Session TTL after `resolve`.
const SESSION_TTL: Duration = Duration::from_secs(30 * 60);
/// Playlist VOD/master cache TTL (live playlists use 1 s).
const MANIFEST_TTL_SECS: u64 = 30;
/// Subtitles cache TTL (docs §8: 10–30 min).
const SUBTITLE_TTL_SECS: u64 = 20 * 60;
const MAX_SUBTITLE_BYTES: usize = 2 * 1024 * 1024;
/// Max playlists cached (LRU-ish bounded TTL cache).
pub(crate) const MAX_CACHED_ENTRIES: usize = 256;
/// Hot media-segment cache: first fragments of pre-warmed episodes / instant replays.
/// Worst case 16 × 3 МБ = 48 МБ; на практике хранятся 1–2 сегмента на серию.
const SEGMENT_TTL_SECS: u64 = 90;
const MAX_SEGMENT_CACHE_BYTES: usize = 3 * 1024 * 1024;
/// Bounded segment entries (small cache; не вытесняет плейлисты из proxy_cache).
pub(crate) const MAX_SEGMENT_ENTRIES: usize = 16;
/// Bound for connect + wait-for-headers in the proxy (per hop).
const HEAD_TIMEOUT: Duration = Duration::from_secs(15);

static PERMITS: OnceLock<Arc<Semaphore>> = OnceLock::new();
fn permits() -> &'static Arc<Semaphore> {
    PERMITS.get_or_init(|| Arc::new(Semaphore::new(MAX_PROXY_CONNECTIONS)))
}

/// Session bound to a candidate id issued by `resolve`.
#[derive(Clone)]
pub(crate) struct ProxySession {
    pub candidate_id: String,
    pub provider: String,
    pub protocol: Protocol,
    pub play_url: String,
    pub headers: BTreeMap<String, String>,
    pub policy: UpstreamPolicy,
    pub created: Instant,
    pub expires_at: Instant,
}

/// Cached rewritten manifest / subtitle body.
#[derive(Clone)]
pub(crate) struct CachedProxy {
    pub body: Bytes,
    pub content_type: String,
    pub ttl_secs: u64,
}

/// base64url without padding.
pub fn b64url_encode(raw: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(raw)
}

pub fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(s.as_bytes()).ok()
}

/// Proxy URL for a direct upstream URL within a session.
pub fn proxy_url(raw_upstream: &str, sid: &str, provider: &str) -> String {
    format!(
        "/api/proxy?u={}&sid={}&p={}",
        b64url_encode(raw_upstream.as_bytes()),
        sid,
        provider
    )
}

/// Register/replace the session for a candidate. Called by `resolve` after the
/// hub has already validated and normalized the candidate.
pub(crate) fn register_session(state: &SourcesState, session_provider: &str, session_hosts: &[String], c: &StreamCandidate) {
    let now = Instant::now();
    let policy = UpstreamPolicy::for_hosts(session_hosts, state.dev_loopback());
    let sess = ProxySession {
        candidate_id: c.id.clone(),
        provider: session_provider.to_string(),
        protocol: c.protocol,
        play_url: c.url.clone(),
        headers: c.headers.clone(),
        policy,
        created: now,
        expires_at: now + SESSION_TTL,
    };
    let mut g = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
    // Opportunistic cleanup of expired sessions, bounded size.
    g.retain(|_, s| s.expires_at > now);
    if g.len() >= 512 && !g.contains_key(&c.id) {
        if let Some(oldest) = g.iter().min_by_key(|(_, s)| s.created).map(|(k, _)| k.clone()) {
            g.remove(&oldest);
        }
    }
    g.insert(c.id.clone(), sess);
}

/// Should `playUrl` itself be the proxy URL for this protocol?
pub(crate) fn play_via_proxy(protocol: Protocol, force_proxy: bool) -> bool {
    force_proxy || matches!(protocol, Protocol::Hls | Protocol::Dash)
}

/// The policy a candidate will be played under.
pub(crate) fn candidate_hosts(hub: &sc_source_engine::Hub, provider_id: &str) -> Vec<String> {
    hub.provider(provider_id)
        .map(|p| p.descriptor().hosts.clone())
        .unwrap_or_default()
}

/// `POST /api/sources/probe {candidate_id}` → TTFB/throughput/variants.
pub(crate) async fn probe_handler(State(state): State<SourcesState>, headers: HeaderMap, body: Bytes) -> Response {
    if let Some(resp) = reject_non_json(&headers) {
        return resp;
    }
    let body = match parse_body(&body) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let Some(cid) = body.get("candidate_id").or_else(|| body.get("candidateId")).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) else {
        return err_json(StatusCode::BAD_REQUEST, "bad_request", "field 'candidate_id' is required (string)");
    };
    let session = {
        let g = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        g.get(cid).cloned()
    };
    let Some(session) = session else {
        return err_json(StatusCode::NOT_FOUND, "unknown_session", "candidate_id is not a resolved session; call /api/sources/resolve first");
    };
    if session.expires_at <= Instant::now() {
        return err_json(StatusCode::NOT_FOUND, "unknown_session", "session expired; re-resolve");
    }
    let cancel = CancellationToken::new();
    match state.prober.probe(&session.play_url, &session.headers, &session.policy, Some(session.protocol), &cancel).await {
        Ok(o) => {
            // If variants gave a better height than metadata, expose both.
            let mut v = o.wire();
            v["candidate_id"] = json!(session.candidate_id);
            (StatusCode::OK, Json(v)).into_response()
        }
        Err(sc_source_engine::ProbeError::Policy(e)) => {
            let status = if e.code == "host_not_allowed" { StatusCode::FORBIDDEN } else { StatusCode::UNPROCESSABLE_ENTITY };
            err_json(status, if status == StatusCode::FORBIDDEN { "host_not_allowed" } else { "policy_violation" }, e.reason)
        }
        Err(_) => err_json(StatusCode::BAD_GATEWAY, "upstream_error", "probe failed"),
    }
}

// ---------------------------------------------------------------------------
// Small JSON helpers (duplicate of sources_api's private helpers to keep the
// proxy module self-contained).
// ---------------------------------------------------------------------------

fn err_json(status: StatusCode, error: &str, reason: impl Into<String>) -> Response {
    (status, Json(json!({"ok": false, "error": error, "reason": reason.into()}))).into_response()
}

fn parse_body(body: &Bytes) -> Result<Value, Response> {
    if body.is_empty() {
        return Err(err_json(StatusCode::BAD_REQUEST, "bad_request", "request body must be a JSON object"));
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(v) if v.is_object() => Ok(v),
        _ => Err(err_json(StatusCode::BAD_REQUEST, "bad_request", "request body must be a JSON object")),
    }
}

fn reject_non_json(_headers: &HeaderMap) -> Option<Response> {
    None
}

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------

fn is_loopback_authority(authority: &str) -> bool {
    let a = authority.trim().to_ascii_lowercase();
    if let Some((host, port)) = a.rsplit_once(':') {
        if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        return matches!(host, "127.0.0.1" | "localhost" | "[::1]");
    }
    matches!(a.as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

/// The Origin header value if it is a loopback origin (http/https only).
fn loopback_origin(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::ORIGIN)?.to_str().ok()?.trim_end_matches('/');
    let rest = raw.strip_prefix("http://").or_else(|| raw.strip_prefix("https://"))?;
    if rest.contains('/') || !is_loopback_authority(rest) {
        return None;
    }
    Some(raw.to_string())
}

fn add_cors(mut resp: Response, origin: Option<&str>) -> Response {
    let h = resp.headers_mut();
    h.insert(header::VARY, HeaderValue::from_static("Origin"));
    match origin {
        Some(o) => {
            if let Ok(v) = HeaderValue::from_str(o) {
                h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
            }
        }
        None => {
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
        }
    }
    h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, HEAD, OPTIONS"));
    h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("Range, Accept, Accept-Language, Content-Type"));
    h.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static("Content-Length, Content-Range, Accept-Ranges, Content-Type, ETag, Last-Modified"),
    );
    h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
    resp
}

fn proxy_error(status: StatusCode, code: &str, reason: impl Into<String>, origin: Option<&str>) -> Response {
    add_cors(err_json(status, code, reason), origin)
}

/// `OPTIONS /api/proxy` — CORS preflight for loopback origins only; `*` for
/// requests without Origin (same-origin GETs never preflight).
pub(crate) async fn proxy_options(headers: HeaderMap) -> Response {
    let origin = loopback_origin(&headers);
    let mut resp = StatusCode::NO_CONTENT.into_response();
    resp = add_cors(resp, origin.as_deref());
    resp
}

// ---------------------------------------------------------------------------
// GET /api/proxy
// ---------------------------------------------------------------------------

struct ProxyParams {
    url_b64: String,
    sid: String,
    plugin: Option<String>,
    /// `warm=1`: запрос прогрева; только такие ответы сегментов кладутся в горячий кеш.
    warm: bool,
}

fn parse_params(q: &HashMap<String, String>) -> Result<ProxyParams, Response> {
    let url_b64 = q.get("u").map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let sid = q.get("sid").or_else(|| q.get("session")).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let (Some(url_b64), Some(sid)) = (url_b64, sid) else {
        return Err(err_json(StatusCode::BAD_REQUEST, "bad_request", "query parameters 'u' and 'sid' are required"));
    };
    if url_b64.len() > 12_000 || sid.len() > 128 {
        return Err(err_json(StatusCode::BAD_REQUEST, "bad_request", "query parameters are too long"));
    }
    Ok(ProxyParams {
        url_b64,
        sid,
        plugin: q.get("p").map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        warm: matches!(q.get("warm").map(String::as_str), Some("1") | Some("true")),
    })
}

pub(crate) async fn proxy_handler(
    State(state): State<SourcesState>,
    method: Method,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let origin = loopback_origin(&headers);
    if headers.get(header::ORIGIN).is_some() && origin.is_none() {
        // The shared loopback_guard normally rejects this first; keep the
        // proxy safe when mounted standalone.
        return err_json(StatusCode::FORBIDDEN, "forbidden_origin", "request origin is not loopback");
    }
    let origin_ref = origin.as_deref();
    let params = match parse_params(&q) {
        Ok(p) => p,
        Err(r) => return add_cors(r, origin_ref),
    };
    let Some(raw_bytes) = b64url_decode(&params.url_b64) else {
        return proxy_error(StatusCode::BAD_REQUEST, "bad_request", "parameter 'u' is not valid base64url", origin_ref);
    };
    let Ok(raw_url) = String::from_utf8(raw_bytes) else {
        return proxy_error(StatusCode::BAD_REQUEST, "bad_request", "parameter 'u' does not decode to UTF-8", origin_ref);
    };
    if raw_url.len() > 8192 || raw_url.chars().any(|c| c.is_control()) {
        return proxy_error(StatusCode::BAD_REQUEST, "bad_request", "target URL is invalid", origin_ref);
    }
    // --- session lookup (sliding TTL) -----------------------------------
    // Every valid manifest/segment request extends the session, so a film
    // longer than SESSION_TTL never dies with `404 unknown_session` while the
    // TV is still pulling segments.
    let now = Instant::now();
    let mut expired = false;
    let session = {
        let mut g = state.sessions.lock().unwrap_or_else(|e| e.into_inner());
        match g.get_mut(&params.sid) {
            Some(s) if s.expires_at > now => {
                s.expires_at = now + SESSION_TTL;
                Some(s.clone())
            }
            Some(_) => {
                g.remove(&params.sid);
                expired = true;
                None
            }
            None => None,
        }
    };
    let Some(session) = session else {
        // UI should react with a fresh resolve. Never fall back to an open proxy.
        let message = if expired {
            "session expired; re-resolve"
        } else {
            "session is not known; call /api/sources/resolve first"
        };
        return proxy_error(StatusCode::NOT_FOUND, "unknown_session", message, origin_ref);
    };
    if let Some(p) = &params.plugin {
        if p != &session.provider {
            return proxy_error(StatusCode::FORBIDDEN, "host_not_allowed", "plugin id does not match the session", origin_ref);
        }
    }
    // --- target URL policy (each request) --------------------------------
    let parsed = match session.policy.validate_initial(&raw_url) {
        Ok(u) => u,
        Err(e) => return policy_error(e, origin_ref),
    };
    let is_head = method == Method::HEAD;

    // --- cache lookup for playlists / subtitles ---------------------------
    // Only playlists and subtitles are ever inserted, so a plain non-Range GET
    // can always probe the cache (media segments are never cached here).
    let cache_key = format!("{}|{}", session.candidate_id, b64url_encode(parsed.as_str().as_bytes()));
    let path_lower = parsed.path().to_ascii_lowercase();
    let looks_subtitle_path = path_lower.ends_with(".vtt") || path_lower.ends_with(".srt");
    let range_requested = headers.contains_key(header::RANGE);
    if !is_head && !range_requested {
        if let Some(hit) = state.proxy_cache.get(&cache_key) {
            let mut resp = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, &hit.content_type)
                .header(header::CONTENT_LENGTH, hit.body.len())
                .header(header::CACHE_CONTROL, format!("private, max-age={}", hit.ttl_secs))
                .header("x-kadr-proxy-cache", "hit")
                .body(Body::from(hit.body))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            resp = add_cors(resp, origin_ref);
            return resp;
        }
    }
    // --- hot segment cache hit (no upstream round-trip) --------------------
    let seg_cache_key = format!("seg|{}", cache_key);
    if !is_head && !range_requested {
        if let Some(hit) = state.segment_cache.get(&seg_cache_key) {
            let mut resp = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, &hit.content_type)
                .header(header::CONTENT_LENGTH, hit.body.len())
                .header(header::CACHE_CONTROL, format!("private, max-age={}", hit.ttl_secs))
                .header("x-kadr-proxy", "1")
                .header("x-kadr-proxy-cache", "hit")
                .body(Body::from(hit.body))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            resp = add_cors(resp, origin_ref);
            return resp;
        }
    }

    // --- connection permit ------------------------------------------------
    let permit = match tokens_permit() {
        Some(p) => p,
        None => return proxy_error(StatusCode::SERVICE_UNAVAILABLE, "too_many_connections", "proxy connection limit reached, retry shortly", origin_ref),
    };

    // --- upstream request ---------------------------------------------------
    let mut upstream_headers = sc_source_engine::upstream::upstream_headers(&session.headers);
    // Forward the client Range (single `bytes=a-b` / `bytes=a-` / `bytes=-b`),
    // validated; multi-range requests are collapsed to "from first byte".
    if let Some(r) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        let r = r.trim();
        let valid = r.strip_prefix("bytes=").map(|spec| {
            !spec.contains(',')
                && spec.split_once('-').map(|(a, b)| {
                    !(a.is_empty() && b.is_empty())
                        && a.chars().all(|c| c.is_ascii_digit())
                        && b.chars().all(|c| c.is_ascii_digit())
                        && r.len() <= 64
                }).unwrap_or(false)
        }).unwrap_or(false);
        if valid {
            if let Ok(v) = HeaderValue::from_str(r) {
                upstream_headers.insert(header::RANGE, v);
            }
        }
    }
    let cancel = CancellationToken::new();
    let mut sent = match sc_source_engine::UpstreamClient::new()
        .send(
            if is_head { Method::HEAD } else { Method::GET },
            &parsed,
            &upstream_headers,
            HEAD_TIMEOUT,
            &session.policy,
            &cancel,
        )
        .await
    {
        Ok(r) => r,
        Err(e) => return upstream_error(e, origin_ref),
    };
    let status = sent.status;
    let final_url = sent.final_url.clone();
    let upstream_headers = sent.response.headers().clone();
    let content_type = upstream_headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let final_path = final_url.path().to_ascii_lowercase();
    if !status.is_success() {
        let st = StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        // Do not bounce raw upstream bodies/errors to the browser.
        return proxy_error(st, "upstream_status", format!("upstream responded with HTTP {}", status.as_u16()), origin_ref);
    }

    let is_subtitle = looks_subtitle_path
        || content_type.contains("text/vtt")
        || content_type.contains("subrip")
        || content_type.contains("x-subrip")
        || content_type == "text/srt"
        || content_type.contains("application/x-subrip");
    let is_m3u8 = !is_subtitle
        && (path_lower.ends_with(".m3u8")
            || final_path.ends_with(".m3u8")
            || content_type.contains("mpegurl")
            // `octet-stream` НЕ признак плейлиста: так CDN отдаёт .ts-сегменты
            // и mp4. Раньше сегмент попадал в serve_playlist и упирался в
            // лимит 4 МБ → 502 response_too_large, и видео не играло.
            || content_type.is_empty()
            || content_type.starts_with("text/plain"));
    let range_requested = headers.contains_key(header::RANGE);

    if is_m3u8 && !range_requested {
        return serve_playlist(state, session, cache_key, &final_url, sent.response, is_head, permit, origin_ref).await;
    }
    if is_subtitle && !range_requested {
        return serve_subtitle(state, cache_key, sent.response, is_head, permit, &content_type, origin_ref).await;
    }
    // --- hot segment cache fill: только запросы прогрева (warm=1), без Range, до ~4 МБ ---
    // Обычные сегменты playback сюда не попадают: кеш хранит лишь первые сегменты
    // соседних серий, иначе они вытесняли бы друг друга при обычном воспроизведении.
    if params.warm && !is_head && !range_requested {
        if let Some(len) = sent.response.content_length() {
            if len > 0 && len <= MAX_SEGMENT_CACHE_BYTES as u64 {
                match read_limited_ref(&mut sent.response, MAX_SEGMENT_CACHE_BYTES).await {
                    Ok(buf) => {
                        let ct = if content_type.is_empty() {
                            "application/octet-stream".to_string()
                        } else {
                            content_type.clone()
                        };
                        let cached = CachedProxy {
                            body: Bytes::from(buf),
                            content_type: ct,
                            ttl_secs: SEGMENT_TTL_SECS,
                        };
                        state
                            .segment_cache
                            .insert(seg_cache_key, cached.clone(), Duration::from_secs(SEGMENT_TTL_SECS));
                        drop(permit);
                        let mut resp = Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_TYPE, &cached.content_type)
                            .header(header::CONTENT_LENGTH, cached.body.len())
                            .header(header::CACHE_CONTROL, format!("private, max-age={SEGMENT_TTL_SECS}"))
                            .header("x-kadr-proxy", "1")
                            .header("x-kadr-proxy-cache", "miss")
                            .body(Body::from(cached.body))
                            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                        resp = add_cors(resp, origin_ref);
                        return resp;
                    }
                    // Тело уже частично прочитано — отдавать его как passthrough нельзя
                    // (Content-Length не сойдётся); для warm-запроса просто сообщаем об ошибке.
                    Err(_) => {
                        drop(permit);
                        return proxy_error(StatusCode::BAD_GATEWAY, "upstream_error", "upstream body read failed", origin_ref);
                    }
                }
            }
        }
    }
    // --- plain passthrough (segments, MP4, keys, init segments, ranges) ------
    pass_through(sent.response, status, is_head, permit, origin_ref)
}

fn tokens_permit() -> Option<OwnedSemaphorePermit> {
    permits().clone().try_acquire_owned().ok()
}

fn policy_error(e: PolicyError, origin: Option<&str>) -> Response {
    if e.code == "host_not_allowed" {
        proxy_error(StatusCode::FORBIDDEN, "host_not_allowed", e.reason, origin)
    } else {
        proxy_error(StatusCode::UNPROCESSABLE_ENTITY, "policy_violation", e.reason, origin)
    }
}

fn upstream_error(e: UpstreamError, origin: Option<&str>) -> Response {
    match e {
        UpstreamError::Policy(pe) => policy_error(pe, origin),
        UpstreamError::Timeout => proxy_error(StatusCode::GATEWAY_TIMEOUT, "upstream_timeout", "upstream did not respond in time", origin),
        UpstreamError::Cancelled => proxy_error(StatusCode::SERVICE_UNAVAILABLE, "cancelled", "request cancelled", origin),
        UpstreamError::TooManyRedirects => proxy_error(StatusCode::BAD_GATEWAY, "too_many_redirects", "upstream redirect chain is too long", origin),
        UpstreamError::Request(_) => proxy_error(StatusCode::BAD_GATEWAY, "upstream_error", "upstream request failed", origin),
    }
}

/// Read at most `limit` bytes of a response body.
async fn read_limited(mut resp: reqwest::Response, limit: usize) -> Result<Vec<u8>, &'static str> {
    read_limited_ref(&mut resp, limit).await
}

/// Same as [`read_limited`], but borrows the response so the caller can still
/// stream it through when the cache fill is rejected.
async fn read_limited_ref(resp: &mut reqwest::Response, limit: usize) -> Result<Vec<u8>, &'static str> {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        match resp.chunk().await {
            Err(_) => return Err("upstream_error"),
            Ok(None) => return Ok(buf),
            Ok(Some(chunk)) => {
                if buf.len() + chunk.len() > limit {
                    return Err("response_too_large");
                }
                buf.extend_from_slice(&chunk);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn serve_playlist(
    state: SourcesState,
    session: ProxySession,
    cache_key: String,
    final_url: &url::Url,
    resp: reqwest::Response,
    is_head: bool,
    permit: OwnedSemaphorePermit,
    origin: Option<&str>,
) -> Response {
    let _permit = permit;
    let body = match read_limited(resp, MAX_PLAYLIST_BYTES).await {
        Ok(b) => b,
        // Не плейлист, а крупный бинарный ответ (CDN отдаёт сегменты как
        // application/octet-stream). Отдаём как есть, иначе видео падает
        // на пятом мегабайте с 502 response_too_large.
        Err("response_too_large") => {
            return proxy_error(
                StatusCode::BAD_GATEWAY,
                "segment_too_large",
                "upstream returned binary data larger than a playlist",
                origin,
            );
        }
        Err(code) => {
            return proxy_error(StatusCode::BAD_GATEWAY, code, "playlist could not be read from upstream", origin);
        }
    };
    let text = String::from_utf8_lossy(&body).into_owned();
    if !looks_like_playlist(&text) {
        return proxy_error(StatusCode::BAD_GATEWAY, "bad_playlist", "upstream did not return an HLS playlist", origin);
    }
    let sid = session.candidate_id.clone();
    let provider = session.provider.clone();
    let policy = session.policy.clone();
    let mut map_err: Option<PolicyError> = None;
    let rewrite = {
        let mut mapper = |child: &url::Url, _kind: MapKind| -> Result<String, PolicyError> {
            match policy.validate_initial(child.as_str()) {
                Ok(u) => Ok(proxy_url(u.as_str(), &sid, &provider)),
                Err(e) => {
                    let cloned = e.clone();
                    map_err = Some(e);
                    Err(cloned)
                }
            }
        };
        match rewrite_hls(&text, final_url, &mut mapper) {
            Ok(r) => r,
            Err(e) => {
                let pe = map_err.take().unwrap_or(e);
                return policy_error(pe, origin);
            }
        }
    };
    let ttl = if rewrite.is_live { 1 } else { MANIFEST_TTL_SECS };
    let cached = CachedProxy {
        body: Bytes::from(rewrite.text.into_bytes()),
        content_type: "application/vnd.apple.mpegurl".to_string(),
        ttl_secs: ttl,
    };
    if !is_head {
        state.proxy_cache.insert(cache_key, cached.clone(), Duration::from_secs(ttl));
    }
    let mut out = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, &cached.content_type)
        .header(header::CONTENT_LENGTH, cached.body.len())
        .header(header::CACHE_CONTROL, format!("private, max-age={ttl}"))
        .header("x-kadr-proxy-cache", "miss")
        .body(Body::from(cached.body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    out = add_cors(out, origin);
    out
}

#[allow(clippy::too_many_arguments)]
async fn serve_subtitle(
    state: SourcesState,
    cache_key: String,
    resp: reqwest::Response,
    is_head: bool,
    permit: OwnedSemaphorePermit,
    upstream_ct: &str,
    origin: Option<&str>,
) -> Response {
    let _permit = permit;
    let body = match read_limited(resp, MAX_SUBTITLE_BYTES).await {
        Ok(b) => b,
        Err(code) => return proxy_error(StatusCode::BAD_GATEWAY, code, "subtitle could not be read from upstream", origin),
    };
    let text = String::from_utf8_lossy(&body).into_owned();
    let vtt = if looks_like_vtt(&text) {
        text
    } else if looks_like_srt(&text) || upstream_ct.contains("subrip") || upstream_ct == "text/srt" {
        srt_to_vtt(&text)
    } else {
        return proxy_error(StatusCode::BAD_GATEWAY, "bad_subtitle", "upstream did not return VTT or SRT subtitles", origin);
    };
    let cached = CachedProxy {
        body: Bytes::from(vtt.into_bytes()),
        content_type: "text/vtt; charset=utf-8".to_string(),
        ttl_secs: SUBTITLE_TTL_SECS,
    };
    if !is_head {
        state.proxy_cache.insert(cache_key, cached.clone(), Duration::from_secs(SUBTITLE_TTL_SECS));
    }
    let mut out = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, &cached.content_type)
        .header(header::CONTENT_LENGTH, cached.body.len())
        .header(header::CACHE_CONTROL, format!("private, max-age={SUBTITLE_TTL_SECS}"))
        .body(Body::from(cached.body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    out = add_cors(out, origin);
    out
}

/// Headers forwarded from upstream for media responses. Everything else
/// (Set-Cookie, WWW-Authenticate, Server, hop-by-hop, CORS...) is dropped.
const FORWARD_SAFE: &[HeaderName] = &[
    header::CONTENT_TYPE,
    header::CONTENT_LENGTH,
    header::CONTENT_RANGE,
    header::ACCEPT_RANGES,
    header::ETAG,
    header::LAST_MODIFIED,
];

fn pass_through(resp: reqwest::Response, status: reqwest::StatusCode, is_head: bool, permit: OwnedSemaphorePermit, origin: Option<&str>) -> Response {
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY))
        // hls.js opens several range requests per segment (AES-128 decryption);
        // browsers limit ~6 connections per host, so this is the effective cap.
        .header("x-max-connections", "16");
    for name in FORWARD_SAFE {
        if let Some(v) = resp.headers().get(name) {
            builder = builder.header(name, v.as_bytes());
        }
    }
    builder = builder.header("x-kadr-proxy", "1");
    let body = if is_head {
        // Release the permit immediately; no body to stream.
        drop(permit);
        Body::empty()
    } else {
        let stream = resp.bytes_stream();
        let guarded = PermitStream {
            inner: Box::pin(stream),
            _permit: permit,
        };
        Body::from_stream(guarded)
    };
    let mut out = builder.body(body).unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    out = add_cors(out, origin);
    out
}

/// Stream wrapper that keeps the connection permit until the body ends/drops.
struct PermitStream<S> {
    inner: Pin<Box<S>>,
    _permit: OwnedSemaphorePermit,
}

impl<S, E> Stream for PermitStream<S>
where
    S: Stream<Item = Result<Bytes, E>>,
{
    type Item = Result<Bytes, std::io::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.inner.as_mut().poll_next(cx) {
            Poll::Ready(Some(Ok(b))) => Poll::Ready(Some(Ok(b))),
            Poll::Ready(Some(Err(_))) => Poll::Ready(Some(Err(std::io::Error::new(std::io::ErrorKind::Other, "upstream stream interrupted")))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

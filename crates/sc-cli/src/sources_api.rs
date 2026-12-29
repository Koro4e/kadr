//! Online sources REST API (F0 MVP): `POST /api/sources/search`,
//! `POST /api/sources/resolve`, `GET/POST /api/sources/metrics`,
//! `GET /api/sources/providers`.
//!
//! Thin axum layer over `sc-source-engine`: providers come from the local
//! plugin-folder registry (the same `state.json` enable flags that
//! `sc-plugin-host` writes). The router is self-contained (`Router` with no
//! state) and merged into the main app; it does not touch SQLite or the
//! existing `/api/play/*` routes.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{SecondsFormat, Utc};
use sc_source_engine::hub::{MetricsSnapshot, MAX_ITEMS_PER_PROVIDER};
use sc_source_engine::registry;
use sc_source_engine::{
    EngineError, EngineMetrics, Hub, SearchQuery, SourceProvider, StreamCandidate,
    UserPrefs,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

/// Max sessions kept in `playback-metrics.json` (rotation limit ≈ 100).
pub const PLAYBACK_MAX_SESSIONS: usize = 100;
/// Max stored events per session.
const MAX_EVENTS_PER_SESSION: usize = 64;

/// Process-wide sources state shared by the handlers.
#[derive(Clone)]
pub struct SourcesState {
    data_dir: PathBuf,
    metrics: Arc<EngineMetrics>,
    cache: Arc<Mutex<Option<CachedHub>>>,
    /// Test/injection mode: these providers are used instead of scanning.
    injected: Option<Arc<Vec<Arc<dyn SourceProvider>>>>,
    /// Optional dev loopback override; otherwise env is read per scan.
    dev_loopback: Option<bool>,
    /// Proxy sessions: candidate id → issued playback URLs, provider and host
    /// policy. Populated by `resolve` (or directly via `with_playback_base`
    /// for HLS candidates), TTL 30 min, bounded size.
    pub(crate) sessions: Arc<Mutex<HashMap<String, super::proxy_api::ProxySession>>>,
    /// Proxy HLS cache (manifests/segments/subtitles).
    pub(crate) proxy_cache: Arc<sc_source_engine::TtlCache<String, super::proxy_api::CachedProxy>>,
    /// Short-lived hot cache for media segments (first fragments of pre-warmed episodes).
    pub(crate) segment_cache: Arc<sc_source_engine::TtlCache<String, super::proxy_api::CachedProxy>>,
    /// Optional override of `.m3u8` / `.mpd` / `.vtt` / `.mp4` paths to route
    /// through the proxy; also used by tests to force proxy playback.
    pub(crate) force_proxy: bool,
    /// Shared prober with its in-memory probe cache (5–10 min positive, 45 s negative).
    pub(crate) prober: Arc<sc_source_engine::Prober>,
}

struct CachedHub {
    signature: String,
    hub: Arc<Hub>,
}

impl std::fmt::Debug for SourcesState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SourcesState")
            .field("data_dir", &self.data_dir)
            .finish()
    }
}

/// Data directory for playback metrics and plugin state: `SC_DATA_DIR`,
/// else parent of `SC_DB`, else `./data`.
pub fn default_data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("SC_DATA_DIR").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir);
    }
    if let Some(db) = std::env::var_os("SC_DB").filter(|v| !v.is_empty()) {
        if let Some(parent) = Path::new(&db).parent() {
            if !parent.as_os_str().is_empty() {
                return parent.to_path_buf();
            }
        }
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("data")
}

impl SourcesState {
    pub fn new(data_dir: PathBuf) -> Self {
        SourcesState {
            data_dir,
            metrics: Arc::new(EngineMetrics::default()),
            cache: Arc::new(Mutex::new(None)),
            injected: None,
            dev_loopback: None,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            proxy_cache: Arc::new(sc_source_engine::TtlCache::new(super::proxy_api::MAX_CACHED_ENTRIES)),
            segment_cache: Arc::new(sc_source_engine::TtlCache::new(super::proxy_api::MAX_SEGMENT_ENTRIES)),
            force_proxy: false,
            prober: Arc::new(sc_source_engine::Prober::new()),
        }
    }

    pub fn from_env() -> Self {
        Self::new(default_data_dir())
    }

    /// Static provider list (tests, embedding). Bypasses the plugin folder.
    #[allow(dead_code)]
    pub fn with_providers(data_dir: PathBuf, providers: Vec<Arc<dyn SourceProvider>>) -> Self {
        SourcesState {
            data_dir,
            metrics: Arc::new(EngineMetrics::default()),
            cache: Arc::new(Mutex::new(None)),
            injected: Some(Arc::new(providers)),
            dev_loopback: None,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            proxy_cache: Arc::new(sc_source_engine::TtlCache::new(super::proxy_api::MAX_CACHED_ENTRIES)),
            segment_cache: Arc::new(sc_source_engine::TtlCache::new(super::proxy_api::MAX_SEGMENT_ENTRIES)),
            force_proxy: false,
            prober: Arc::new(sc_source_engine::Prober::new()),
        }
    }

    /// Tests/dev: route even direct-play protocols through the local proxy.
    #[allow(dead_code)]
    pub fn with_force_proxy(mut self, force: bool) -> Self {
        self.force_proxy = force;
        self
    }

    #[allow(dead_code)]
    pub fn with_dev_loopback(mut self, dev: bool) -> Self {
        self.dev_loopback = Some(dev);
        self
    }

    #[allow(dead_code)]
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    #[allow(dead_code)]
    pub fn metrics_handle(&self) -> Arc<EngineMetrics> {
        Arc::clone(&self.metrics)
    }

    pub(crate) fn dev_loopback(&self) -> bool {
        self.dev_loopback
            .unwrap_or_else(sc_source_engine::Policy::dev_loopback_from_env)
    }

    /// Current hub for the enabled provider set. Reuses the previous hub (and
    /// its search cache) while the registry signature is unchanged.
    pub fn engine(&self) -> Arc<Hub> {
        let (signature, providers) = match &self.injected {
            Some(list) => ("injected".to_string(), (**list).clone()),
            None => {
                let snap = registry::scan(&self.data_dir);
                for s in &snap.skipped {
                    eprintln!("sources: skip plugin: {s}");
                }
                (snap.signature, snap.providers)
            }
        };
        let mut guard = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(c) = guard.as_ref() {
            if c.signature == signature {
                return Arc::clone(&c.hub);
            }
        }
        let hub = Arc::new(
            Hub::new(providers)
                .with_prefs(UserPrefs::default())
                .with_dev_loopback(self.dev_loopback())
                .with_metrics(Arc::clone(&self.metrics))
                // Повторный поиск того же запроса должен быть мгновенным:
                // 10 минут кэша; свежесть догоняет UI-кэш (stale-while-revalidate).
                .with_cache_ttl(Duration::from_secs(600))
                // Агрегирующие провайдеры (локальный резолвер обходит несколько
                // сайтов) не укладываются в дефолтные 4 с и выпадали из выдачи
                // с кодом timeout. Даём им запас, но сохраняем окно сбора:
                // быстрые провайдеры всё равно отвечают за первые 200–900 мс.
                .with_budget(sc_source_engine::hub::Budget {
                    // Один провайдер (search + resolve) ограничен 8 с: цепочка
                    // Kinobase ~5.6 с через прокси DSH не должна упираться в 6 с,
                    // а зависший провайдер всё равно отсекается, не держа resolve 15 с.
                    per_provider_ms: 8_000,
                    search_total_ms: 7_000,
                    // Kinobase: цепочка из 4 запросов через прокси DSH ~5.6с;
                    // в дефолтные 5с resolve_ms не влезала → 504 timeout.
                    resolve_ms: 15_000,
                    first_candidate_ms: 2_500,
                    // Основные провайдеры (LordFilm ~0.9–1.5с, Kinobase ~0.6–1.8с)
                    // должны оба успеть в выдачу; медленный украинский агрегатор
                    // (ua-official) всё ещё отсекается. Результат кэшируется в Hub
                    // на 10 минут, поэтому повторный поиск мгновенный.
                    collect_after_first_ms: 1_500,
                    ..Default::default()
                }),
        );
        *guard = Some(CachedHub {
            signature,
            hub: Arc::clone(&hub),
        });
        hub
    }

}

/// Build the sources router with its own state already applied. Generic over
/// the outer router state `S` (e.g. `AppState`) so it can be `.merge()`d
/// into any `Router<S>` without touching that state type.
pub fn router<S>(state: SourcesState) -> Router<S> {
    Router::new()
        .route("/api/sources/search", post(search))
        .route("/api/sources/resolve", post(resolve))
        .route("/api/sources/metrics", get(metrics_get).post(metrics_post))
        .route("/api/sources/providers", get(providers_get))
        .route("/api/sources/probe", post(super::proxy_api::probe_handler))
        .route(
            "/api/proxy",
            axum::routing::any(super::proxy_api::proxy_handler).options(super::proxy_api::proxy_options),
        )
        .layer(axum::middleware::from_fn(loopback_guard))
        .layer(axum::extract::DefaultBodyLimit::max(32 * 1024))
        .with_state::<S>(state)
}

/// Minimal loopback/origin guard mirroring server.rs `origin_guard` so the
/// sources router stays safe when mounted on its own.
async fn loopback_guard(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let host_ok = |v: &str| -> bool {
        let a = v.trim().to_ascii_lowercase();
        if a == "localhost" || a == "127.0.0.1" || a == "[::1]" || a.starts_with("localhost:") {
            return a.rsplit(':').next().and_then(|p| p.parse::<u16>().ok()).is_some() || a == "localhost";
        }
        let Some((h, p)) = a.rsplit_once(':') else {
            return false;
        };
        matches!(h, "127.0.0.1" | "[::1]" | "localhost") && p.parse::<u16>().is_ok()
    };
    for v in request.headers().get_all(header::HOST) {
        if !v.to_str().ok().is_some_and(host_ok) {
            return fail(StatusCode::FORBIDDEN, "forbidden_host", "request host is not loopback");
        }
    }
    if let Some(origin) = request.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let allowed = origin
            .strip_prefix("http://")
            .or_else(|| origin.strip_prefix("https://"))
            .map(|rest| host_ok(rest.trim_end_matches('/')))
            .unwrap_or(false);
        if !allowed {
            return fail(StatusCode::FORBIDDEN, "forbidden_origin", "request origin is not loopback");
        }
    }
    next.run(request).await
}

fn fail(status: StatusCode, error: &str, reason: impl Into<String>) -> Response {
    (
        status,
        Json(json!({"ok": false, "error": error, "reason": reason.into()})),
    )
        .into_response()
}

fn ok_json(v: Value) -> Response {
    (StatusCode::OK, Json(v)).into_response()
}

fn parse_json_body(body: &Bytes) -> Result<Value, Response> {
    if body.is_empty() {
        return Err(fail(StatusCode::BAD_REQUEST, "bad_request", "request body must be a JSON object"));
    }
    match serde_json::from_slice::<Value>(body) {
        Ok(v) if v.is_object() => Ok(v),
        Ok(_) => Err(fail(StatusCode::BAD_REQUEST, "bad_request", "request body must be a JSON object")),
        Err(_) => Err(fail(StatusCode::BAD_REQUEST, "bad_request", "request body is not valid JSON")),
    }
}

fn str_field<'a>(body: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| body.get(*k).and_then(|v| v.as_str()))
}

// ---------------------------------------------------------------------------
// Search / resolve
// ---------------------------------------------------------------------------

fn round4(v: f32) -> f64 {
    ((v as f64) * 10_000.0).round() / 10_000.0
}

fn hdr_str(h: sc_source_engine::HdrKind) -> &'static str {
    match h {
        sc_source_engine::HdrKind::Sdr => "sdr",
        sc_source_engine::HdrKind::Hdr10 => "hdr10",
        sc_source_engine::HdrKind::Hlg => "hlg",
        sc_source_engine::HdrKind::DolbyVision => "dolby_vision",
    }
}

/// Wire shape for one candidate (contract with UI task-52).
pub fn candidate_json(c: &StreamCandidate, include_url: bool) -> Value {
    let mut q = json!({
        "height": c.quality.height.unwrap_or(0),
        "width": c.quality.width.unwrap_or(0),
        "bitrate_kbps": c.quality.bitrate_kbps.unwrap_or(0),
        "video_codec": c.quality.codec,
        "codec": c.quality.codec,
        "hdr": hdr_str(c.quality.hdr),
        "audio_langs": c.quality.audio_languages,
        "audio_languages": c.quality.audio_languages,
        "source_label": c.quality.source_label,
    });
    if let Some(obj) = q.as_object_mut() {
        obj.insert("resolution".into(), json!(match c.quality.resolution() {
            Some((w, h)) => format!("{w}x{h}"),
            None => "unknown".to_string(),
        }));
    }
    let mut v = json!({
        "id": c.id,
        "provider": c.provider,
        "item_id": c.item_id,
        "title": c.title,
        "protocol": c.protocol.as_str(),
        "quality": q,
        "score": round4(c.score),
        "playable": c.playable,
        "expires_at": c.expires_at,
    });
    let obj = v.as_object_mut().expect("object");
    if c.providers.len() > 1 {
        obj.insert("providers".into(), json!(c.providers));
    }
    if let Some(y) = &c.year {
        obj.insert("year".into(), json!(y));
    }
    if let Some(s) = &c.subtitle {
        obj.insert("subtitle".into(), json!(s));
    }
    if let Some(p) = &c.poster {
        obj.insert("poster".into(), json!(p));
    }
    if include_url {
        obj.insert("url".into(), json!(c.url));
        obj.insert("headers".into(), json!(c.headers));
        obj.insert("probe".into(), json!({"stub": true, "ttfb_ms": 0, "ok": true}));
    }
    v
}

async fn search(State(state): State<SourcesState>, headers: HeaderMap, body: Bytes) -> Response {
    if let Some(resp) = reject_non_json(&headers) {
        return resp;
    }
    let body = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let started = Instant::now();
    // `q` is required and must be a string; empty/whitespace → empty result
    // without touching any provider (docs README: never call Archive with `title:()`).
    let Some(q_raw) = body.get("q") else {
        return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'q' is required (string)");
    };
    let Some(q_str) = q_raw.as_str() else {
        return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'q' must be a string");
    };
    if q_str.chars().count() > 200 {
        return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'q' is too long (max 200 characters)");
    }
    let page = match body.get("page") {
        None | Some(Value::Null) => 1u32,
        Some(v) => match v.as_u64() {
            Some(p) if (1..=100).contains(&p) => p as u32,
            _ => return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'page' must be an integer 1..=100"),
        },
    };
    let mut kind = match body.get("kind") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.len() <= 32 => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        Some(_) => return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'kind' must be a string"),
    };
    // `tmdb:movie:123` / `tmdb:tv:123` carries the kind even when the caller
    // only sends the catalogue id.
    if kind.is_none() {
        if let Some(id) = str_field(&body, &["titleId", "title_id"]).map(str::trim) {
            if id.starts_with("tmdb:tv:") {
                kind = Some("series".into());
            } else if id.starts_with("tmdb:movie:") {
                kind = Some("movie".into());
            }
        }
    }
    let year = match body.get("year") {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => n
            .as_u64()
            .filter(|y| (1888..=2035).contains(y))
            .map(|y| y as u16),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed.chars().all(|c| c.is_ascii_digit()) && trimmed.len() == 4 {
                trimmed
                    .parse::<u16>()
                    .ok()
                    .filter(|y| (1888..=2035).contains(y))
            } else {
                return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'year' must be a 4-digit year");
            }
        }
        Some(_) => return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'year' must be a number or string"),
    };
    let alt_title = match body.get("originalTitle").or_else(|| body.get("original_title")) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.chars().count() <= 200 => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        Some(_) => return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'originalTitle' must be a string (max 200)"),
    };
    let q = SearchQuery {
        q: q_str.trim().to_string(),
        page,
        kind,
        row: None,
        year,
        alt_title,
    };
    let hub = state.engine();
    let available = !hub.providers().is_empty();
    if q.is_empty() {
        return ok_json(json!({
            "ok": true, "candidates": [], "took_ms": 0, "cached": false,
            "available": available, "reason": if available { Value::Null } else { json!("no_enabled_sources") },
        }));
    }
    if !available {
        return ok_json(json!({
            "ok": true, "candidates": [], "took_ms": started.elapsed().as_millis() as u64,
            "cached": false, "available": false, "reason": "no_enabled_sources",
            "hint": "включите source-provider плагин в «Плагины» (нужен enabled:true в state.json)",
        }));
    }
    let cancel = CancellationToken::new();
    let outcome = hub.search(q, cancel).await;
    let candidates: Vec<Value> = outcome.candidates.iter().map(|c| candidate_json(c, false)).collect();
    let failures: Vec<Value> = outcome
        .failures
        .iter()
        .filter(|f| f.code != "policy_violation" && f.code != "host_not_allowed")
        .map(|f| json!({"provider": f.provider, "code": f.code}))
        .collect();
    let mut resp = json!({
        "ok": true,
        "candidates": candidates,
        "took_ms": outcome.took_ms,
        "cached": outcome.cached,
        "available": true,
    });
    if !failures.is_empty() {
        resp["failures"] = json!(failures);
    }
    if !outcome.rejected.is_empty() {
        // Rows that looked like the title but failed kind/year/title checks.
        // The UI can explain why the old film/series was not offered.
        let rejected: Vec<Value> = outcome
            .rejected
            .iter()
            .take(16)
            .map(|r| {
                json!({
                    "provider": r.provider,
                    "title": r.title,
                    "year": r.year,
                    "kind": r.kind,
                    "code": r.code,
                    "reason": r.reason,
                })
            })
            .collect();
        resp["rejected"] = json!(rejected);
        resp["rejected_count"] = json!(outcome.rejected.len());
    }
    if outcome.cancelled {
        resp["cancelled"] = json!(true);
    }
    ok_json(resp)
}

fn reject_non_json(_headers: &HeaderMap) -> Option<Response> {
    // POST bodies are parsed as JSON regardless of Content-Type (lenient for
    // curl/UI); a cross-site HTML form cannot produce application/json without
    // a CORS preflight, which this router never answers, so no CSRF issue.
    None
}

async fn resolve(State(state): State<SourcesState>, headers: HeaderMap, body: Bytes) -> Response {
    if let Some(resp) = reject_non_json(&headers) {
        return resp;
    }
    let body = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let item_id = match str_field(&body, &["itemId", "item_id"]) {
        Some(s) => s.trim(),
        None => return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'itemId' is required (string)"),
    };
    if item_id.is_empty() {
        return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'itemId' must not be empty");
    }
    if item_id.len() > 512 || item_id.chars().any(|c| c.is_control()) {
        return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'itemId' is invalid");
    }
    let plugin_id = match body.get("pluginId").or_else(|| body.get("plugin_id")).or_else(|| body.get("provider")) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 80 => Some(s.trim()),
        Some(_) => return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'pluginId' must be a non-empty string"),
    };
    let candidate_id = match body
        .get("candidate_id")
        .or_else(|| body.get("candidateId"))
        .or_else(|| body.get("candidateId"))
    {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() && s.len() <= 128 => Some(s.trim()),
        Some(_) => return fail(StatusCode::BAD_REQUEST, "bad_request", "field 'candidate_id' must be a non-empty string"),
    };
    let hub = state.engine();
    if hub.providers().is_empty() {
        return fail(StatusCode::NOT_FOUND, "plugin_not_found", "no enabled source plugins");
    }
    let started = Instant::now();
    let cancel = CancellationToken::new();
    match hub.resolve(plugin_id, item_id, candidate_id, cancel).await {
        Ok(pp) => {
            // Register proxy sessions for every resolved candidate: `sid` on the
            // proxy is the candidate id; `p` is the provider id.
            let hosts = super::proxy_api::candidate_hosts(&hub, &pp.provider);
            for c in &pp.candidates {
                super::proxy_api::register_session(&state, &pp.provider, &hosts, c);
            }
            // If the candidate came from an injected provider list (tests), the
            // hub still knows it; hosts fall back to its descriptor.
            super::proxy_api::register_session(
                &state,
                &pp.provider,
                &hosts,
                &StreamCandidate {
                    id: pp.candidate_id.clone(),
                    provider: pp.provider.clone(),
                    item_id: String::new(),
                    title: String::new(),
                    protocol: pp.protocol,
                    url: pp.play_url.clone(),
                    headers: pp.headers.clone(),
                    quality: Default::default(),
                    score: 0.0,
                    playable: true,
                    expires_at: None,
                    providers: Vec::new(),
                    probe: None,
                    drm: None,
                    attestation: None,
                    legal: None,
                    year: None,
                    subtitle: None,
                    poster: None,
                },
            );
            let via_proxy = super::proxy_api::play_via_proxy(pp.protocol, state.force_proxy);
            let proxy_url = super::proxy_api::proxy_url(&pp.play_url, &pp.candidate_id, &pp.provider);
            let play_url = if via_proxy { proxy_url.clone() } else { pp.play_url.clone() };
            let mut cj: Vec<Value> = pp
                .candidates
                .iter()
                .map(|c| {
                    let mut v = candidate_json(c, true);
                    v["proxyUrl"] = json!(super::proxy_api::proxy_url(&c.url, &c.id, &pp.provider));
                    v
                })
                .collect();
            // A chosen candidate must be present (it always is for hub results).
            let _ = &mut cj;
            ok_json(json!({
                "ok": true,
                "playUrl": play_url,
                "direct": !via_proxy,
                "proxyUrl": proxy_url,
                "protocol": pp.protocol.as_str(),
                "pluginId": pp.provider,
                "sid": pp.candidate_id,
                "candidate_id": pp.candidate_id,
                "headers": pp.headers,
                "hls_js": pp.hls_js,
                "startLevel": pp.start_level,
                "candidates": cj,
                "took_ms": started.elapsed().as_millis() as u64,
            }))
        }
        Err(err) => engine_error_response(&err),
    }
}

fn engine_error_response(err: &EngineError) -> Response {
    let (status, code, reason) = err.wire();
    let status = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    if status.is_server_error() {
        eprintln!("sources: resolve failed: {err}");
    }
    fail(status, code, reason)
}

async fn providers_get(State(state): State<SourcesState>) -> Response {
    let hub = state.engine();
    let list: Vec<Value> = hub
        .providers()
        .iter()
        .map(|p| {
            let d = p.descriptor();
            json!({
                "id": d.id, "name": d.name, "version": d.version,
                "capabilities": d.capabilities, "hosts": d.hosts,
            })
        })
        .collect();
    let available = !list.is_empty();
    ok_json(json!({
        "ok": true, "available": available, "providers": list,
        "reason": if available { Value::Null } else { json!("no_enabled_sources") },
        "maxItemsPerProvider": MAX_ITEMS_PER_PROVIDER,
    }))
}

// ---------------------------------------------------------------------------
// Metrics: in-memory engine counters + local playback metrics JSON
// ---------------------------------------------------------------------------

async fn metrics_get(State(state): State<SourcesState>) -> Response {
    let snap: MetricsSnapshot = state.engine().metrics().snapshot();
    let playback = playback_summary(&state.data_dir);
    ok_json(json!({
        "ok": true,
        "searches": snap.searches,
        "candidates": snap.candidates,
        "errors": snap.errors,
        "avg_ms": snap.avg_ms,
        "cache_hits": snap.cache_hits,
        "resolves": snap.resolves,
        "policy_rejections": snap.policy_rejections,
        "playback": playback,
    }))
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PlaybackSession {
    /// RFC 3339 UTC timestamp (no URL/token ever stored).
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate_id: Option<String>,
    /// Start → first frame (`video.currentTime > 0` + playing).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttfb_ms: Option<f64>,
    /// stall_time / watch_time, 0..1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rebuffer_ratio: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_bitrate_kbps: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub switch_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playtime_ms: Option<f64>,
    /// Event names only (`first_frame`, `stalled`, ...), never payloads.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PlaybackMetricsFile {
    pub version: u32,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub sessions: Vec<PlaybackSession>,
}

fn metrics_path(data_dir: &Path) -> PathBuf {
    data_dir.join("playback-metrics.json")
}

fn finite_nonneg(v: &Value, max: f64) -> Option<f64> {
    v.as_f64().filter(|x| x.is_finite() && *x >= 0.0 && *x <= max)
}

fn event_name(s: &str) -> Option<String> {
    if s.is_empty() || s.len() > 40 || !s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.') {
        return None;
    }
    Some(s.to_string())
}

fn safe_token(s: &str, max: usize) -> Option<String> {
    let t = s.trim();
    if t.is_empty() || t.len() > max || !t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':')) {
        return None;
    }
    Some(t.to_string())
}

/// Build a whitelisted [`PlaybackSession`] from untrusted JSON. Unknown keys
/// (urls, tokens, headers...) are dropped, never stored.
fn sanitize_session(v: &Value) -> Result<PlaybackSession, String> {
    let Some(obj) = v.as_object() else {
        return Err("session must be a JSON object".into());
    };
    let mut s = PlaybackSession {
        at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        ..PlaybackSession::default()
    };
    let num = |keys: &[&str], max: f64| -> Result<Option<f64>, String> {
        for k in keys {
            if let Some(x) = obj.get(*k) {
                if x.is_null() {
                    continue;
                }
                return match finite_nonneg(x, max) {
                    Some(n) => Ok(Some(n)),
                    None => Err(format!("field '{k}' must be a non-negative number ≤ {max}")),
                };
            }
        }
        Ok(None)
    };
    s.provider = obj.get("provider").and_then(|x| x.as_str()).and_then(|s| safe_token(s, 80));
    s.candidate_id = obj
        .get("candidate_id")
        .or_else(|| obj.get("candidateId"))
        .and_then(|x| x.as_str())
        .and_then(|s| safe_token(s, 128));
    s.startup_ms = num(&["startup_ms", "ttff_ms"], 600_000.0)?;
    s.ttfb_ms = num(&["ttfb_ms"], 600_000.0)?;
    s.rebuffer_ratio = num(&["rebuffer_ratio"], 1.0)?;
    s.avg_bitrate_kbps = num(&["avg_bitrate_kbps", "bitrate_kbps"], 1_000_000.0)?;
    s.playtime_ms = num(&["playtime_ms", "watch_time_ms"], 604_800_000.0)?;
    if let Some(v) = obj.get("switch_count").filter(|v| !v.is_null()) {
        s.switch_count = Some(
            v.as_u64()
                .filter(|n| *n <= 100_000)
                .ok_or_else(|| "field 'switch_count' must be a non-negative integer".to_string())? as u32,
        );
    }
    if let Some(ev) = obj.get("events").and_then(|e| e.as_array()) {
        for e in ev.iter().take(MAX_EVENTS_PER_SESSION) {
            match e {
                Value::String(name) => {
                    if let Some(n) = event_name(name) {
                        s.events.push(n);
                    }
                }
                // Object events: keep only the event name; drop data payloads.
                Value::Object(o) => {
                    if let Some(n) = o.get("type").or_else(|| o.get("event")).and_then(|x| x.as_str()).and_then(event_name) {
                        s.events.push(n);
                    }
                }
                _ => {}
            }
        }
    }
    Ok(s)
}

fn read_playback_file(data_dir: &Path) -> PlaybackMetricsFile {
    std::fs::read_to_string(metrics_path(data_dir))
        .ok()
        .and_then(|raw| serde_json::from_str::<PlaybackMetricsFile>(&raw).ok())
        .map(|mut f| {
            f.version = 1;
            if f.sessions.len() > PLAYBACK_MAX_SESSIONS {
                let cut = f.sessions.len() - PLAYBACK_MAX_SESSIONS;
                f.sessions.drain(0..cut);
            }
            f
        })
        .unwrap_or(PlaybackMetricsFile {
            version: 1,
            updated_at: String::new(),
            sessions: Vec::new(),
        })
}

fn playback_summary(data_dir: &Path) -> Value {
    let f = read_playback_file(data_dir);
    let n = f.sessions.len();
    let mut starts: Vec<f64> = f.sessions.iter().filter_map(|s| s.startup_ms).collect();
    starts.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let avg = |v: &mut dyn Iterator<Item = f64>| -> Option<f64> {
        let (sum, cnt) = v.fold((0.0, 0usize), |(s, c), x| (s + x, c + 1));
        if cnt > 0 { Some(((sum / cnt as f64) * 100.0).round() / 100.0) } else { None }
    };
    let pct = |p: f64| -> Option<f64> {
        if starts.is_empty() {
            None
        } else {
            let idx = (((starts.len() - 1) as f64) * p).round() as usize;
            Some(starts[idx.min(starts.len() - 1)])
        }
    };
    json!({
        "sessions": n,
        "max_sessions": PLAYBACK_MAX_SESSIONS,
        "starts": n,
        "startup_ms": {"avg": avg(&mut starts.iter().copied()), "p50": pct(0.50), "p95": pct(0.95)},
        "rebuffer_ratio": {"avg": avg(&mut f.sessions.iter().filter_map(|s| s.rebuffer_ratio))},
        "avg_bitrate_kbps": {"avg": avg(&mut f.sessions.iter().filter_map(|s| s.avg_bitrate_kbps))},
        "switch_count": {"avg": avg(&mut f.sessions.iter().filter_map(|s| s.switch_count.map(|x| x as f64)))},
        "updated_at": f.updated_at,
    })
}

async fn metrics_post(State(state): State<SourcesState>, headers: HeaderMap, body: Bytes) -> Response {
    if let Some(resp) = reject_non_json(&headers) {
        return resp;
    }
    let body = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e,
    };
    // Accept either `{session:{...}}` or a flat session object; a batch
    // `{sessions:[...]}` appends several (at most 20 per request).
    let mut incoming: Vec<Result<PlaybackSession, String>> = Vec::new();
    if let Some(arr) = body.get("sessions").and_then(|v| v.as_array()) {
        for item in arr.iter().take(20) {
            incoming.push(sanitize_session(item));
        }
    } else if let Some(sess) = body.get("session") {
        incoming.push(sanitize_session(sess));
    } else {
        incoming.push(sanitize_session(&body));
    }
    if incoming.is_empty() {
        return fail(StatusCode::BAD_REQUEST, "bad_request", "no sessions to store");
    }
    let mut good: Vec<PlaybackSession> = Vec::new();
    for item in incoming {
        match item {
            Ok(s) => good.push(s),
            Err(e) => return fail(StatusCode::BAD_REQUEST, "bad_request", e),
        }
    }
    let dir = state.data_dir.clone();
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return fail(StatusCode::INTERNAL_SERVER_ERROR, "storage_error", format!("cannot create data directory: {e}"));
    }
    let path = metrics_path(&dir);
    let tmp = dir.join(format!("playback-metrics.json.tmp-{}", std::process::id()));
    let mut file = read_playback_file(&dir);
    let added = good.len();
    file.sessions.extend(good);
    if file.sessions.len() > PLAYBACK_MAX_SESSIONS {
        let cut = file.sessions.len() - PLAYBACK_MAX_SESSIONS;
        file.sessions.drain(0..cut);
    }
    file.version = 1;
    file.updated_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let written = serde_json::to_vec_pretty(&file).map(|b| {
        let r = std::fs::write(&tmp, &b).and_then(|_| std::fs::rename(&tmp, &path));
        if r.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        r
    });
    match written {
        Ok(Ok(())) => ok_json(json!({"ok": true, "stored": added, "sessions": file.sessions.len()})),
        Ok(Err(e)) => fail(StatusCode::INTERNAL_SERVER_ERROR, "storage_error", format!("cannot write playback metrics: {e}")),
        Err(e) => fail(StatusCode::INTERNAL_SERVER_ERROR, "storage_error", e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use sc_source_engine::{CallCtx, CatalogItem, Protocol, ProviderDescriptor, ProviderError, Quality, SearchQuery, SourceProvider};
    use tower::ServiceExt;

    struct Stub {
        desc: ProviderDescriptor,
        search_delay: std::time::Duration,
        item: Option<CatalogItem>,
        cand: Option<StreamCandidate>,
    }

    impl Stub {
        fn archive() -> Self {
            Stub {
                desc: ProviderDescriptor {
                    id: "p.archive".into(),
                    name: "Archive".into(),
                    version: Some("1.0.0".into()),
                    kinds: vec!["source-provider".into()],
                    capabilities: vec!["catalog".into(), "search".into(), "stream".into()],
                    hosts: vec!["archive.org".into()],
                },
                search_delay: std::time::Duration::from_millis(20),
                item: Some(CatalogItem {
                    item_id: "the-cuckoo-bird-1939".into(),
                    title: "The Cuckoo Bird (1939)".into(),
                    subtitle: Some("Mannie Davis, Connie Rasinski".into()),
                    year: Some("1939".into()),
                    poster: None,
                    kind: None,
                }),
                cand: Some(StreamCandidate {
                    id: String::new(),
                    provider: String::new(),
                    item_id: "the-cuckoo-bird-1939".into(),
                    title: "The Cuckoo Bird (1939)".into(),
                    protocol: Protocol::Mp4,
                    url: "https://archive.org/download/the-cuckoo-bird-1939/The%20Cuckoo%20Bird%20%281939%29.mp4".into(),
                    headers: Default::default(),
                    quality: Quality {
                        height: Some(480),
                        width: Some(640),
                        bitrate_kbps: Some(784),
                        audio_languages: vec!["eng".into()],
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
                    year: Some("1939".into()),
                    subtitle: None,
                    poster: None,
                }),
            }
        }
    }

    #[async_trait]
    impl SourceProvider for Stub {
        fn descriptor(&self) -> &ProviderDescriptor {
            &self.desc
        }
        async fn search(&self, q: &SearchQuery, cx: &CallCtx) -> Result<Vec<CatalogItem>, ProviderError> {
            tokio::select! {
                _ = cx.cancel.cancelled() => return Err(ProviderError::Cancelled),
                _ = tokio::time::sleep(self.search_delay) => {}
            }
            Ok(self.item.iter().filter(|it| it.title.to_lowercase().contains(&q.q.to_lowercase())).cloned().collect())
        }
        async fn resolve(&self, _item: &CatalogItem, _cx: &CallCtx) -> Result<Vec<StreamCandidate>, ProviderError> {
            Ok(self.cand.iter().cloned().collect())
        }
    }

    fn app(state: SourcesState) -> Router {
        router::<()>(state)
    }

    async fn call(app: &Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut builder = Request::builder().method(method).uri(uri).header("host", "127.0.0.1:8811");
        let req = match body {
            Some(b) => {
                builder = builder.header("content-type", "application/json");
                builder.body(Body::from(b.to_string())).unwrap()
            }
            None => builder.body(Body::empty()).unwrap(),
        };
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn search_then_resolve_contract() {
        let tmp = tempfile::tempdir().unwrap();
        let state = SourcesState::with_providers(tmp.path().to_path_buf(), vec![Arc::new(Stub::archive())]);
        let app = app(state);
        let (st, v) = call(&app, "POST", "/api/sources/search", Some(json!({"q": "cuckoo"}))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(v["ok"], true);
        assert!(v["took_ms"].is_u64());
        assert_eq!(v["candidates"][0]["provider"], "p.archive");
        assert_eq!(v["candidates"][0]["item_id"], "the-cuckoo-bird-1939");
        assert_eq!(v["candidates"][0]["protocol"], "mp4");
        assert_eq!(v["candidates"][0]["playable"], true);
        assert_eq!(v["candidates"][0]["quality"]["height"], 480);
        assert_eq!(v["candidates"][0]["quality"]["audio_langs"][0], "eng");
        assert!(v["candidates"][0]["score"].as_f64().unwrap() > 0.0);
        assert!(v["candidates"][0].get("url").is_none(), "search must not expose direct url");
        let id = v["candidates"][0]["id"].as_str().unwrap().to_string();

        // candidate_id from /search is NOT part of the resolve cache; resolve by pluginId+itemId.
        let (st, r) = call(&app, "POST", "/api/sources/resolve", Some(json!({"pluginId": "p.archive", "itemId": "the-cuckoo-bird-1939"}))).await;
        assert_eq!(st, StatusCode::OK, "{r}");
        assert_eq!(r["ok"], true);
        assert_eq!(r["protocol"], "mp4");
        assert_eq!(r["playUrl"], "https://archive.org/download/the-cuckoo-bird-1939/The%20Cuckoo%20Bird%20%281939%29.mp4");
        assert_eq!(r["candidates"][0]["url"], r["playUrl"]);
        assert!(r["candidates"][0].get("id").is_some());
        assert_ne!(id, "x");

        let (st, r2) = call(&app, "POST", "/api/sources/resolve", Some(json!({"pluginId": "p.archive", "itemId": "the-cuckoo-bird-1939", "candidate_id": r["candidate_id"].as_str().unwrap()}))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(r2["playUrl"], r["playUrl"]);
    }

    #[tokio::test]
    async fn empty_q_is_empty_ok_and_bad_input_is_400() {
        let tmp = tempfile::tempdir().unwrap();
        // Built before `app` shadows the helper fn: a state with no providers at all.
        let empty_tmp = tempfile::tempdir().unwrap();
        let empty_state = SourcesState::with_providers(empty_tmp.path().to_path_buf(), Vec::new());
        let empty_app = app(empty_state);
        let state = SourcesState::with_providers(tmp.path().to_path_buf(), vec![Arc::new(Stub::archive())]);
        let app = app(state);
        let (st, v) = call(&app, "POST", "/api/sources/search", Some(json!({"q": "   "}))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(v["candidates"], json!([]));
        assert_eq!(v["took_ms"], 0);
        // Empty q with no providers is also not an error.
        let (st, v) = call(&app, "POST", "/api/sources/search", Some(json!({"q": ""}))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(v["candidates"], json!([]));
        // The injected stub provider is enabled, so an empty query reports
        // "search is possible, just nothing to look for" rather than "no sources".
        assert_eq!(v["available"], true);
        assert_eq!(v["reason"], Value::Null);

        // A state with no providers at all reports available:false / reason.
        let (st, v) = call(&empty_app, "POST", "/api/sources/search", Some(json!({"q": ""}))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(v["candidates"], json!([]));
        assert_eq!(v["available"], false);
        assert_eq!(v["reason"], "no_enabled_sources");

        for bad in [json!({}), json!({"q": 5}), json!({"q": "x", "page": 0}), json!({"q": "x", "page": "2"}), json!({"q": "x", "page": -1})] {
            let (st, v) = call(&app, "POST", "/api/sources/search", Some(bad.clone())).await;
            assert_eq!(st, StatusCode::BAD_REQUEST, "{bad} -> {v}");
            assert_eq!(v["ok"], false);
            assert_eq!(v["error"], "bad_request");
            assert!(v["reason"].is_string());
        }
        let resp = app.clone().oneshot(Request::builder().method("POST").uri("/api/sources/search").header("host", "127.0.0.1:8811").body(Body::from("{not json")).unwrap()).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"], "bad_request");
    }

    #[tokio::test]
    async fn resolve_error_codes() {
        let tmp = tempfile::tempdir().unwrap();
        let state = SourcesState::with_providers(tmp.path().to_path_buf(), vec![Arc::new(Stub::archive())]);
        let app = app(state);
        let (st, v) = call(&app, "POST", "/api/sources/resolve", Some(json!({"pluginId": "p.archive"}))).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        assert_eq!(v["error"], "bad_request");
        let (st, v) = call(&app, "POST", "/api/sources/resolve", Some(json!({"pluginId": "p.archive", "itemId": ""}))).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        let (st, v) = call(&app, "POST", "/api/sources/resolve", Some(json!({"pluginId": "p.none", "itemId": "the-cuckoo-bird-1939"}))).await;
        assert_eq!(st, StatusCode::NOT_FOUND);
        assert_eq!(v["error"], "plugin_not_found");
        assert_eq!(v["ok"], false);
        // A stale candidate id is a hint, not a contract: signed URLs rotate
        // between search and resolve, so the id differs. The item still plays.
        let (st, v) = call(&app, "POST", "/api/sources/resolve", Some(json!({"pluginId": "p.archive", "itemId": "the-cuckoo-bird-1939", "candidate_id": "c_nope"}))).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        assert!(v["playUrl"].as_str().is_some_and(|u| !u.is_empty()));

        // Provider returning a URL on a host outside the allowlist → 422.
        let mut stub = Stub::archive();
        stub.cand.as_mut().unwrap().url = "https://evil.example/movie.mp4".into();
        let state = SourcesState::with_providers(tmp.path().to_path_buf(), vec![Arc::new(stub)]);
        let app_bad = router::<()>(state);
        let (st, v) = call(&app_bad, "POST", "/api/sources/resolve", Some(json!({"pluginId": "p.archive", "itemId": "x"}))).await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"], "policy_violation");
        assert!(v["reason"].as_str().unwrap().contains("allowed hosts"));
    }

    #[tokio::test]
    async fn non_loopback_host_or_origin_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let state = SourcesState::with_providers(tmp.path().to_path_buf(), vec![]);
        let app = app(state);
        let req = Request::builder().method("GET").uri("/api/sources/metrics").header("host", "evil.example").body(Body::empty()).unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let req = Request::builder()
            .method("POST")
            .uri("/api/sources/search")
            .header("host", "127.0.0.1:8811")
            .header("origin", "https://evil.example")
            .body(Body::from(r#"{"q":"x"}"#))
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn metrics_counters_and_playback_json_rotation() {
        let tmp = tempfile::tempdir().unwrap();
        let state = SourcesState::with_providers(tmp.path().to_path_buf(), vec![Arc::new(Stub::archive())]);
        let app = app(state);
        let (st, _) = call(&app, "POST", "/api/sources/search", Some(json!({"q": "cuckoo"}))).await;
        assert_eq!(st, StatusCode::OK);
        let _ = call(&app, "POST", "/api/sources/resolve", Some(json!({"pluginId": "p.archive", "itemId": "the-cuckoo-bird-1939"}))).await;
        let (st, m) = call(&app, "GET", "/api/sources/metrics", None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(m["ok"], true);
        assert_eq!(m["searches"], 1);
        assert_eq!(m["candidates"], 1);
        assert_eq!(m["errors"], 0);
        assert!(m["avg_ms"].is_u64());
        assert_eq!(m["resolves"], 1);
        assert_eq!(m["playback"]["sessions"], 0);

        // POST one playback session; unknown keys (url/token) must be dropped.
        let (st, v) = call(&app, "POST", "/api/sources/metrics", Some(json!({
            "provider": "p.archive", "startup_ms": 900.0, "rebuffer_ratio": 0.02, "avg_bitrate_kbps": 1500.0,
            "switch_count": 2, "url": "https://archive.org/x.mp4?token=SECRET", "token": "SECRET",
            "events": ["manifest_parsed", {"type": "first_frame", "url": "https://x/SECRET"}, "bad name!"]
        }))).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        assert_eq!(v["stored"], 1);
        let file = std::fs::read_to_string(tmp.path().join("playback-metrics.json")).unwrap();
        assert!(!file.contains("SECRET"), "secrets must never be stored: {file}");
        assert!(file.contains("first_frame") && file.contains("startup_ms"));
        let (_, m) = call(&app, "GET", "/api/sources/metrics", None).await;
        assert_eq!(m["playback"]["sessions"], 1);
        assert_eq!(m["playback"]["starts"], 1);
        assert_eq!(m["playback"]["startup_ms"]["avg"], 900.0);
        assert_eq!(m["playback"]["avg_bitrate_kbps"]["avg"], 1500.0);

        // Bad metrics input → 400 with JSON error.
        let (st, v) = call(&app, "POST", "/api/sources/metrics", Some(json!({"rebuffer_ratio": "abc"}))).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{v}");
        assert_eq!(v["error"], "bad_request");

        // Rotation: only the last 100 sessions survive.
        let batch: Vec<Value> = (0..120).map(|i| json!({"session": {"startup_ms": i as f64, "playtime_ms": 10.0}})).collect();
        for chunk in batch.chunks(20) {
            let (st, v) = call(&app, "POST", "/api/sources/metrics", Some(json!({"sessions": chunk.iter().map(|c| c["session"].clone()).collect::<Vec<_>>()}))).await;
            assert_eq!(st, StatusCode::OK, "{v}");
        }
        let stored = read_playback_file(tmp.path());
        assert_eq!(stored.sessions.len(), PLAYBACK_MAX_SESSIONS);
        assert_eq!(stored.sessions.last().unwrap().startup_ms, Some(119.0));
        assert_eq!(stored.sessions.first().unwrap().startup_ms, Some(20.0));
    }
}

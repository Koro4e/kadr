//! Temporary loopback HTTP bridge for the browser UI spike.
//!
//! The final product renders its own native UI; this module only exists so the
//! imported React prototype can be measured against real store data. It binds
//! to `127.0.0.1`, serves no CORS headers and never exposes file paths, stream
//! URLs or provider secrets.

use axum::body::{Body, Bytes};
use axum::extract::rejection::{BytesRejection, JsonRejection, QueryRejection};
use axum::extract::{DefaultBodyLimit, Path as UrlPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use chrono::Utc;
use sc_core::{
    compare_title_names, stable_hash, AppSettings, Artwork, CatalogQuery, CatalogSort,
    ExternalIds, Genre, Language, LocalizedText, MediaKind, Person, Rating, SettingsPatch, Title,
    WatchProgress,
};
#[cfg(test)]
use sc_core::{PlaybackSpeed, SubtitleBackground};
use sc_metadata::{
    CandidateQuery, DiscoverSection, EpisodeQuery, MatchCandidate, MetadataError,
    MetadataProvider, TmdbClient,
};
use sc_services::{
    manual_match_title, CatalogService, EnrichmentReport, EnrichmentStatus, ManualMatch,
    MatchFailure, ServiceError, TitleEnrichment,
};
use sc_sources::{describe_local_file, LocalLibrarySource};
use sc_store::{LibraryFile, Store, StoreError};
use sc_subtitles::{
    find_sidecars, parse_sidecar, parse_subtitle_bytes, to_vtt, NewCachedSubtitle,
    OpenSubtitlesClient, SubtitleCache, SubtitleFormat, SubtitleSearchQuery,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::error::Error;
use std::io::SeekFrom;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

#[path = "collections_api.rs"]
mod collections_api;
#[path = "mood_api.rs"]
mod mood_api;
// F3 (task-62): trailers, stills and person filmography endpoints.
#[path = "trailers_api.rs"]
mod trailers_api;
// F1 (task-60): «Смотреть позже» + личные «Смотрел / Оценка 1–10».
#[path = "watchlist_api.rs"]
mod watchlist_api;
#[path = "sources_api.rs"]
mod sources_api;
#[path = "proxy_api.rs"]
mod proxy_api;
// task-69: поиск по репликам дорожки (серверное зеркало клиентского поиска).
#[path = "subtitles_api.rs"]
mod subtitles_api;
// task-70: timeline (chapters, intro/recap/credits segments) + trickplay sprite previews.
#[path = "timeline_api.rs"]
mod timeline_api;
// task-71 (R14): закладки времени в плеере.
#[path = "bookmarks_api.rs"]
mod bookmarks_api;
// task-50: реестр плагинов и жизненный цикл (`/api/plugins/*`).
#[path = "plugins_api.rs"]
pub(crate) mod plugins_api;

#[derive(Clone)]
pub(crate) struct AppState {
    pub(crate) store: Arc<Store>,
    demo: bool,
    pub(crate) metadata: Option<Arc<dyn MetadataProvider>>,
    pub(crate) metadata_reason: Option<&'static str>,
    discovery: Arc<DiscoveryCache>,
    /// Process-wide counter bumped whenever titles/episodes may have changed
    /// (scan, metadata enrichment, refresh); keys the parsed-titles cache.
    titles_epoch: Arc<AtomicU64>,
    /// Parsed catalog titles + search haystacks, reused by `/api/catalog`.
    titles_cache: Arc<TitlesCache>,
    /// Parsed sidecar subtitle tracks keyed by track id (+ mtime/len guard).
    subtitle_cache: Arc<Mutex<HashMap<String, SubtitleCacheEntry>>>,
    /// Optional OpenSubtitles client: `Some` only when `SC_OPENSUBTITLES_KEY`
    /// is set (and valid) at startup. `None` keeps the offline default.
    subtitles_remote: Option<Arc<OpenSubtitlesClient>>,
    /// Directory for downloaded subtitle files (next to the database by default).
    subtitle_cache_dir: PathBuf,
    /// task-70: cached WebP trickplay sheets (`SC_TIMELINE_CACHE_DIR` or `<db folder>/trickplay`).
    timeline_cache_dir: PathBuf,
    /// Optional LAN remote: pairings, command queue and player state. Disabled
    /// by default; the LAN listener lives in its own module/port.
    remote: Arc<super::remote::RemoteHub>,
    index: Option<Bytes>,
    /// Pre-compressed gzip copy of the UI bundle (sibling `<ui_path>.gz`), if built.
    index_gz: Option<Bytes>,
    index_etag: Option<String>,
    ui_path: PathBuf,
    started: Instant,
    /// task-50: менеджер плагинов (папки `plugins/`, state.json, логи).
    pub(crate) plugins: Arc<sc_plugin_host::PluginManager>,
}

impl AppState {
    pub(crate) fn catalog_service(&self) -> CatalogService {
        CatalogService::new(Arc::clone(&self.store), self.metadata.clone())
    }

    /// Marks the in-memory catalog index stale after titles/episodes changed.
    pub(crate) fn titles_changed(&self) {
        self.titles_epoch.fetch_add(1, Ordering::SeqCst);
        self.titles_cache.invalidate();
    }

    pub(crate) fn enrichment_language(&self) -> Language {
        self.store
            .load_settings()
            .map(|settings| settings.language)
            .unwrap_or_default()
    }

    fn metadata_status(&self) -> Value {
        match &self.metadata {
            Some(provider) => json!({
                "available": true,
                "provider": provider.id(),
                "reason": Value::Null,
            }),
            None => json!({
                "available": false,
                "provider": Value::Null,
                "reason": self.metadata_reason.unwrap_or("missing_credential"),
            }),
        }
    }
}

const DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(300);
/// Candidate lists for the "refine metadata" dialog change rarely; 5 minutes
/// keeps typing in the dialog from hammering TMDB (which has a rate limit).
const CANDIDATES_CACHE_TTL: Duration = Duration::from_secs(300);
const CANDIDATES_DEFAULT_LIMIT: usize = 12;
const CANDIDATES_MAX_LIMIT: usize = 25;
const DISCOVERY_CACHE_MAX_ENTRIES: usize = 128;

/// Cache key for one TMDB shelf or recommendation list: the upstream request
/// depends on every field, so each distinct tuple is stored separately.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum DiscoveryCacheKey {
    Section {
        section: DiscoverSection,
        language: Language,
        limit: usize,
    },
    Recommendations {
        item_id: String,
        language: Language,
        limit: usize,
    },
    WatchProviders {
        item_id: String,
        region: String,
        language: Language,
    },
    /// Manual-match candidate lookup: TMDB `search/movie|tv` answer kept as
    /// ready JSON for [`CANDIDATES_CACHE_TTL`].
    MatchCandidates {
        query: String,
        kind: Option<MediaKind>,
        year: Option<u16>,
        language: Language,
    },
    /// TMDB videos/images for a title detail (task-62): ready JSON, 10 min TTL.
    TitleMedia {
        item_id: String,
        language: Language,
    },
    /// TMDB person + combined credits (task-62): parsed, re-rendered per hit.
    Person {
        person_id: u32,
        language: Language,
    },
}

/// Cached TMDB answers. Shelves/recommendations are stored as parsed titles
/// (5 min TTL); watch-provider answers are stored as ready JSON (24 h TTL, the
/// data changes rarely).
enum CachedValue {
    Titles(Vec<Title>),
    Json(Value),
    Person(sc_metadata::PersonDetails),
}

struct DiscoveryCacheEntry {
    stored_at: Instant,
    ttl: Duration,
    value: CachedValue,
}

#[derive(Default)]
struct DiscoveryCache {
    entries: Mutex<HashMap<DiscoveryCacheKey, DiscoveryCacheEntry>>,
}

const WATCH_PROVIDERS_CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);

impl DiscoveryCache {
    fn get(&self, key: &DiscoveryCacheKey) -> Option<Vec<Title>> {
        match self.live_entry(key) {
            Some(CachedValue::Titles(items)) => Some(items),
            _ => None,
        }
    }

    fn get_raw(&self, key: &DiscoveryCacheKey) -> Option<Value> {
        match self.live_entry(key) {
            Some(CachedValue::Json(value)) => Some(value),
            _ => None,
        }
    }

    fn get_person(&self, key: &DiscoveryCacheKey) -> Option<sc_metadata::PersonDetails> {
        match self.live_entry(key) {
            Some(CachedValue::Person(person)) => Some(person),
            _ => None,
        }
    }

    fn live_entry(&self, key: &DiscoveryCacheKey) -> Option<CachedValue> {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let expired = entries
            .get(key)
            .is_some_and(|entry| entry.stored_at.elapsed() >= entry.ttl);
        if expired {
            entries.remove(key);
            return None;
        }
        entries.get(key).map(|entry| match &entry.value {
            CachedValue::Titles(items) => CachedValue::Titles(items.clone()),
            CachedValue::Json(value) => CachedValue::Json(value.clone()),
            CachedValue::Person(person) => CachedValue::Person(person.clone()),
        })
    }

    fn put(&self, key: DiscoveryCacheKey, items: Vec<Title>) {
        self.insert(key, CachedValue::Titles(items), DISCOVERY_CACHE_TTL);
    }

    fn put_raw(&self, key: DiscoveryCacheKey, value: Value) {
        self.insert(key, CachedValue::Json(value), WATCH_PROVIDERS_CACHE_TTL);
    }

    fn put_candidates(&self, key: DiscoveryCacheKey, value: Value) {
        self.insert(key, CachedValue::Json(value), CANDIDATES_CACHE_TTL);
    }

    /// Stores ready JSON with a caller-chosen TTL (title media: 10 min).
    fn put_ttl(&self, key: DiscoveryCacheKey, value: Value, ttl: Duration) {
        self.insert(key, CachedValue::Json(value), ttl);
    }

    fn put_person(&self, key: DiscoveryCacheKey, person: sc_metadata::PersonDetails, ttl: Duration) {
        self.insert(key, CachedValue::Person(person), ttl);
    }

    /// Drops every cached TMDB answer (after a title was re-matched, its old
    /// recommendations and watch-providers must not be served again).
    fn clear(&self) {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clear();
    }

    fn insert(&self, key: DiscoveryCacheKey, value: CachedValue, ttl: Duration) {
        let mut entries = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if entries.len() >= DISCOVERY_CACHE_MAX_ENTRIES {
            entries.retain(|_, entry| entry.stored_at.elapsed() < entry.ttl);
            if entries.len() >= DISCOVERY_CACHE_MAX_ENTRIES {
                entries.clear();
            }
        }
        entries.insert(
            key,
            DiscoveryCacheEntry {
                stored_at: Instant::now(),
                ttl,
                value,
            },
        );
    }
}

fn clamp_discovery_limit(limit: Option<usize>, default: usize) -> usize {
    limit.unwrap_or(default).clamp(1, 50)
}

fn provider_failure_reason(error: &MetadataError) -> &'static str {
    match error {
        MetadataError::Unauthorized => "invalid_credential",
        _ => "provider_error",
    }
}

fn metadata_provider_from_env() -> Result<Arc<dyn MetadataProvider>, &'static str> {
    let Some(auth) = super::tmdb_auth_from_env() else {
        return Err("missing_credential");
    };
    TmdbClient::new(auth)
        .map(|client| Arc::new(client) as Arc<dyn MetadataProvider>)
        .map_err(|error| {
            eprintln!(
                "metadata provider unavailable: invalid TMDB credential configuration ({error})"
            );
            "invalid_credential"
        })
}

/// Optional OpenSubtitles client. Offline by default: without
/// `SC_OPENSUBTITLES_KEY` nothing is constructed and the HTTP API reports
/// `available:false`. Optional `SC_OPENSUBTITLES_USER` / `SC_OPENSUBTITLES_PASSWORD`
/// enable login (needed by OpenSubtitles for downloads above the free quota).
fn opensubtitles_from_env(
) -> Result<Option<Arc<OpenSubtitlesClient>>, &'static str> {
    let key = match std::env::var("SC_OPENSUBTITLES_KEY") {
        Ok(value) if !value.trim().is_empty() => value.trim().to_owned(),
        _ => return Ok(None),
    };
    let user_agent = std::env::var("SC_OPENSUBTITLES_USER_AGENT")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| format!("KADR/{}", env!("CARGO_PKG_VERSION")));
    let mut client = OpenSubtitlesClient::new(key, user_agent)
        .map_err(|_| "invalid OpenSubtitles configuration (key or user agent)")?;
    if let (Ok(user), Ok(password)) = (
        std::env::var("SC_OPENSUBTITLES_USER"),
        std::env::var("SC_OPENSUBTITLES_PASSWORD"),
    ) {
        if !user.trim().is_empty() && !password.is_empty() {
            client = client.with_credentials(user, password);
        }
    }
    Ok(Some(Arc::new(client)))
}

/// Directory for downloaded subtitle files: `$SC_SUBTITLE_CACHE_DIR`, else
/// `<database folder>/subtitles-cache`, else the process temp folder.
fn subtitle_cache_dir(db: &Option<PathBuf>) -> PathBuf {
    if let Some(dir) = std::env::var_os("SC_SUBTITLE_CACHE_DIR").filter(|value| !value.is_empty()) {
        return PathBuf::from(dir);
    }
    if let Some(parent) = db.as_ref().and_then(|path| path.parent()) {
        if !parent.as_os_str().is_empty() {
            return parent.join("subtitles-cache");
        }
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    match super::store_path(&None).parent() {
        Some(data_dir) => data_dir.join("subtitles-cache"),
        None => cwd.join("subtitles-cache"),
    }
}

pub async fn serve(
    db: Option<PathBuf>,
    port: u16,
    ui_path: PathBuf,
    demo: bool,
) -> Result<(), Box<dyn Error>> {
    // Android host (libsc.so launched by the app's LocalServer): die with the
    // app process that spawned us, so a crash/force-stop never leaves an
    // orphaned server holding the DB and ports. PR_SET_PDEATHSIG fires when the
    // spawning thread exits; LocalServer keeps that thread alive for the whole
    // server lifetime.
    #[cfg(target_os = "android")]
    {
        unsafe extern "C" {
            fn prctl(option: i32, ...) -> i32;
            fn getppid() -> i32;
        }
        const PR_SET_PDEATHSIG: i32 = 1;
        const SIGKILL: u64 = 9;
        unsafe {
            let parent_before = getppid();
            let rc = prctl(PR_SET_PDEATHSIG, SIGKILL, 0u64, 0u64, 0u64);
            let parent_after = getppid();
            // Close the fork/prctl race: if the spawning app process died before
            // the signal was armed (or prctl failed), exit instead of orphaning.
            if rc != 0 || parent_before <= 1 || parent_after != parent_before {
                eprintln!("android host: parent process is gone; exiting");
                std::process::exit(1);
            }
        }
    }
    let store = if demo {
        Arc::new(demo_store()?)
    } else {
        let store = super::open_store(&db)?;
        // One-time repair at startup: older builds used a fixed 5-minute
        // credits tail, which marked every clip shorter than 5 minutes as
        // watched from its first tick and hid it from "Continue watching".
        // Re-evaluate stored flags (positions are preserved). Idempotent and
        // cheap: it only rewrites rows whose flag actually changes.
        match store.repair_watched_flags() {
            Ok((checked, fixed)) if fixed > 0 => {
                println!("progress: repaired watched flag on {fixed} of {checked} entries");
            }
            Ok(_) => {}
            Err(error) => eprintln!("progress: could not re-evaluate watched flags: {error}"),
        }
        store
    };
    let index_raw = std::fs::read(&ui_path).ok();
    let index_gz = std::fs::read(format!("{}.gz", ui_path.display()))
        .ok()
        .map(Bytes::from);
    let index_etag = index_raw.as_deref().map(|bytes| {
        // FNV-1a over the bundle: cheap at startup, strong enough to key 304s.
        let mut hash = 0xcbf29ce484222325u64;
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        format!("\"{:x}-{:x}\"", bytes.len(), hash)
    });
    let index = index_raw.map(Bytes::from);
    if index.is_none() {
        eprintln!(
            "warning: UI bundle not found at {}; run npm run build in ui/",
            ui_path.display()
        );
    }
    let (metadata, metadata_reason) = if demo {
        (None, Some("demo_mode"))
    } else {
        match metadata_provider_from_env() {
            Ok(provider) => (Some(provider), None),
            Err(reason) => (None, Some(reason)),
        }
    };
    let subtitle_cache_dir = subtitle_cache_dir(&db);
    let timeline_cache_dir = std::env::var_os("SC_TIMELINE_CACHE_DIR")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| plugin_data_dir(&db).join("trickplay"));
    let subtitles_remote = if demo {
        None
    } else {
        match opensubtitles_from_env() {
            Ok(client) => client,
            Err(reason) => {
                eprintln!("OpenSubtitles integration disabled: {reason}");
                None
            }
        }
    };
    // LAN remote (opt-in, task-37): off unless SC_REMOTE_ENABLED=1. When on,
    // a separate small listener is bound; the main server stays on 127.0.0.1.
    let remote_config = super::remote::config_from_env();
    let remote = if remote_config.enabled {
        match super::remote::start_with_gateway(
            remote_config,
            Some(super::remote::GatewayConfig { upstream_port: port }),
        )
        .await
        {
            Ok((hub, _bound, _listener_task)) => {
                println!("remote: LAN remote listening on {} (pairing endpoint /api/remote/pairing/start)", hub.pair_url);
                hub
            }
            Err(error) => {
                eprintln!("remote: disabled: {error}");
                super::remote::RemoteHub::disabled()
            }
        }
    } else {
        super::remote::RemoteHub::disabled()
    };
    // 1.6.4 briefly auto-imported Internet Archive browse rows into the local
    // catalogue. Remove those legacy rows on upgrade; discovery now comes from
    // the TMDB-powered shelves instead.
    remove_legacy_archive_catalog(&store);
    let state = AppState {
        store,
        demo,
        metadata,
        metadata_reason,
        discovery: Arc::new(DiscoveryCache::default()),
        titles_epoch: Arc::new(AtomicU64::new(1)),
        titles_cache: Arc::new(TitlesCache::default()),
        subtitle_cache: Arc::new(Mutex::new(HashMap::new())),
        subtitles_remote,
        subtitle_cache_dir,
        timeline_cache_dir,
        remote,
        index,
        index_gz,
        index_etag,
        ui_path,
        started: Instant::now(),
        plugins: Arc::new(sc_plugin_host::PluginManager::from_env(&plugin_data_dir(&db))),
    };
    let app = build_app(state);

    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let listener = tokio::net::TcpListener::bind(address).await?;
    println!("KADR prototype  http://127.0.0.1:{port}");
    println!("API health      http://127.0.0.1:{port}/api/health");
    if demo {
        println!("DEMO catalog is in memory; the real database was not opened");
    }
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    Ok(())
}


/// The complete loopback HTTP surface. Extracted from `serve` so tests can
/// exercise the real route table over a throwaway loopback listener.
/// Каталог данных плагинов (где лежат `state.json` и `logs/`): папка рядом с
/// БД (по умолчанию `data/`), либо `./` для in-memory/demo. Сами пакеты
/// сканируются из `<data_dir>/plugins` и `./plugins` (или `SC_PLUGINS_DIR`).
pub(crate) fn plugin_data_dir(db: &Option<PathBuf>) -> PathBuf {
    if let Some(parent) = db.as_ref().and_then(|path| path.parent()) {
        if !parent.as_os_str().is_empty() {
            return parent.to_path_buf();
        }
    }
    super::store_path(&None)
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn remove_legacy_archive_catalog(store: &Store) {
    let Ok(titles) = store.list_all_titles() else {
        return;
    };
    let mut removed = 0usize;
    for title in titles {
        if title.id.starts_with("online:org.kadr.archive-public-domain:")
            && matches!(store.delete_title(&title.id), Ok(true))
        {
            removed += 1;
        }
    }
    if removed > 0 {
        println!("catalog: removed {removed} legacy Internet Archive entries");
    }
}

fn build_app(state: AppState) -> Router {
    let sources_state = sources_api::SourcesState::from_env();
    Router::new()
    .route("/api/health", get(health))
    .route("/api/bootstrap", get(bootstrap))
    .route("/api/catalog", get(catalog))
    .route(
        "/api/search/history",
        get(search_history).delete(search_history_clear),
    )
    .route("/api/discover", get(discover))
    .route("/api/recommendations/for-you", get(personal_recommendations))
    .route("/api/titles/{id}", get(title_detail))
    .route("/api/titles/{id}/related", get(title_related))
    .route("/api/titles/{id}/media", get(trailers_api::title_media))
    .route("/api/people/{person_id}", get(trailers_api::person_detail))
    .route(
        "/api/titles/{id}/recommendations",
        get(title_recommendations),
    )
    .route("/api/titles/{id}/metadata", post(title_metadata_refresh))
    .route(
        "/api/titles/{id}/match",
        post(title_manual_match).patch(title_manual_match),
    )
    .route("/api/discover/search", get(discover_match_candidates))
    .route("/api/titles/{id}/sources", get(title_sources))
    .route("/api/progress/continue", get(continue_watching))
    .route("/api/home/rails", get(crate::rails_api::home_rails))
    .route(
        "/api/progress",
        get(progress_list).delete(progress_clear_all),
    )
    .route(
        "/api/progress/{item_id}",
        get(progress_get)
            .put(progress_put)
            .post(progress_post)
            .patch(progress_put)
            .delete(progress_delete),
    )
    .route(
        "/api/settings",
        get(settings_get).put(settings_put).patch(settings_put),
    )
    .route("/api/history", delete(watch_history_clear))
    .route("/api/remote/status", get(remote_status))
    .route("/api/remote/pairing/start", post(remote_pairing_start))
    .route("/api/remote/devices/revoke-all", post(remote_revoke_all))
    .route("/api/remote/devices/{id}/revoke", post(remote_revoke_device))
    .route("/api/remote/commands", get(remote_commands))
    .route("/api/remote/state", post(remote_state_put))
    .route("/api/remote/state/clear", post(remote_state_clear))
    .route("/api/cast", axum::routing::any(cast_api))
    .route("/api/cast/{*rest}", axum::routing::any(cast_api))
    .route("/api/data/reset", post(data_reset))
        .merge(collections_api::routes())
        .merge(mood_api::routes())
        .route("/api/export", get(data_export))
    .route(
        "/api/import",
        post(data_import).layer(DefaultBodyLimit::max(BACKUP_BODY_LIMIT_BYTES)),
    )
    .route("/api/favorites", get(favorites_list))
    .route(
        "/api/favorites/{title_id}",
        put(favorite_put).delete(favorite_delete),
    )
    .route("/api/titles/{id}/watch-providers", get(title_watch_providers))
    .route("/api/library/scan", post(library_scan))
    .route("/api/library/metadata", post(library_metadata_refresh))
    .route("/api/play/{source_id}", get(play_media))
    .route("/api/play/{source_id}/subtitles", get(play_subtitles))
    .route(
        "/api/play/{source_id}/subtitles/{track_id}",
        get(play_subtitle_track),
    )
    .route(
        "/api/play/{source_id}/subtitles/search",
        get(subtitles_search),
    )
    .route(
        "/api/play/{source_id}/subtitles/download",
        post(subtitles_download),
    )
    .route(
        "/api/play/{source_id}/subtitles/{track_id}/search",
        get(subtitles_api::search_subtitle_track),
    )
    .merge(timeline_api::routes())
    .merge(crate::calendar_api::routes())
    .merge(watchlist_api::routes())
    .merge(sources_api::router(sources_state))
    .merge(bookmarks_api::routes())
    .merge(plugins_api::router())
    .fallback(get(static_index))
    .layer(middleware::from_fn(origin_guard))
    .layer(DefaultBodyLimit::max(64 * 1024))
    .with_state(state)
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

async fn origin_guard(request: axum::extract::Request, next: Next) -> Response {
    let path = request.uri().path();
    if path == "/api" || path.starts_with("/api/") {
        let mut saw_authority = false;
        for value in request.headers().get_all(header::HOST) {
            saw_authority = true;
            if !value.to_str().ok().is_some_and(is_loopback_authority) {
                return ApiError::forbidden("request host is not loopback").into_response();
            }
        }
        if let Some(authority) = request.uri().authority() {
            saw_authority = true;
            if !is_loopback_authority(authority.as_str()) {
                return ApiError::forbidden("request host is not loopback").into_response();
            }
        }
        if !saw_authority {
            return ApiError::forbidden("request host is missing").into_response();
        }
    }
    let mutating = matches!(
        *request.method(),
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    );
    if mutating {
        let mut origins = request.headers().get_all(header::ORIGIN).iter();
        if let Some(origin) = origins.next() {
            let valid =
                origins.next().is_none() && origin.to_str().ok().is_some_and(is_loopback_origin);
            if !valid {
                return ApiError::forbidden("cross-origin request rejected").into_response();
            }
        }
    }
    next.run(request).await
}

fn is_loopback_origin(origin: &str) -> bool {
    let Some((scheme, authority)) = origin.split_once("://") else {
        return false;
    };
    (scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https"))
        && is_loopback_authority(authority)
}

fn is_loopback_authority(authority: &str) -> bool {
    if authority.is_empty()
        || authority
            .chars()
            .any(|ch| ch.is_ascii_whitespace() || matches!(ch, '/' | '?' | '#' | '@'))
    {
        return false;
    }
    let (host, port) = if let Some(rest) = authority.strip_prefix('[') {
        let Some((inside, suffix)) = rest.split_once(']') else {
            return false;
        };
        if inside != "::1" {
            return false;
        }
        if suffix.is_empty() {
            ("", None)
        } else if let Some(port) = suffix.strip_prefix(':') {
            ("", Some(port))
        } else {
            return false;
        }
    } else if let Some((host, port)) = authority.rsplit_once(':') {
        if host.contains(':') {
            return false;
        }
        (host, Some(port))
    } else {
        (authority, None)
    };
    if let Some(port) = port {
        if port.is_empty()
            || port.len() > 5
            || !port.bytes().all(|byte| byte.is_ascii_digit())
            || port.parse::<u16>().is_err()
        {
            return false;
        }
    }
    host.is_empty()
        || host.eq_ignore_ascii_case("127.0.0.1")
        || host.eq_ignore_ascii_case("localhost")
}

async fn static_index(
    State(state): State<AppState>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if uri.path() == "/api" || uri.path().starts_with("/api/") {
        return ApiError::not_found("unknown API endpoint").into_response();
    }
    if uri.path() == "/favicon.ico" {
        return StatusCode::NO_CONTENT.into_response();
    }
    let Some(index) = state.index.clone() else {
        let hint = format!(
            "<!doctype html><meta charset=utf-8><title>KADR</title>\
             <body style=\"background:#0d0e0c;color:#e8e6df;font:16px sans-serif;padding:48px\">\
             <h1>UI bundle is missing</h1><p>Build it first:</p>\
             <pre>cd ui
npm install
npm run build</pre>\
             <p>Expected file: <code>{}</code></p></body>",
            state.ui_path.display()
        );
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            hint,
        )
            .into_response();
    };
    // Revalidate cheaply: the bundle is static between builds and carries a strong
    // ETag, so repeat loads answer 304 (and after a rebuild the new ETag loads).
    let etag = state.index_etag.as_deref();
    if let (Some(tag), Some(inm)) = (
        etag,
        headers
            .get(header::IF_NONE_MATCH)
            .and_then(|value| value.to_str().ok()),
    ) {
        if inm.split(',').any(|candidate| {
            let candidate = candidate.trim();
            candidate == tag || candidate == "*" || candidate == format!("W/{tag}")
        }) {
            return Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(header::ETAG, tag)
                .header(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"))
                .header(header::VARY, HeaderValue::from_static("Accept-Encoding"))
                .body(Body::empty())
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
        }
    }
    let gzip_ok = headers
        .get(header::ACCEPT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .map(|value| {
            value
                .to_ascii_lowercase()
                .split(',')
                .any(|part| part.trim().starts_with("gzip"))
        })
        .unwrap_or(false);
    let gz = if gzip_ok { state.index_gz.clone() } else { None };
    let (body, encoding) = match gz {
        Some(gz) => (gz, Some("gzip")),
        None => (index, None),
    };
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        )
        // no-cache = store but revalidate (304) — never a blind no-store re-download.
        .header(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"))
        .header(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    if let Some(tag) = etag {
        builder = builder.header(header::ETAG, tag);
    }
    if let Some(enc) = encoding {
        builder = builder.header(header::CONTENT_ENCODING, HeaderValue::from_static(enc));
    }
    builder
        .body(Body::from(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Android host marker passed by the launcher (`SC_HOST_PLATFORM=android`);
/// the UI uses it to skip desktop folder prompts and rely on the phone video
/// search instead.
fn host_platform() -> Option<String> {
    std::env::var("SC_HOST_PLATFORM")
        .ok()
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value.len() <= 32)
}

async fn health(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let page = state
        .store
        .list_titles(&CatalogQuery::default(), 1)
        .map_err(internal)?;
    let library_files = state.store.library_file_count().map_err(internal)?;
    Ok(Json(json!({
        "ok": true,
        "demo": state.demo,
        "host_platform": host_platform(),
        "catalog_titles": page.total,
        "library_files": library_files,
        "uptime_secs": state.started.elapsed().as_secs(),
        "metadata": state.metadata_status(),
        "remote": {
            "enabled": state.remote.enabled(),
            "port": if state.remote.enabled() { Some(state.remote.config().port) } else { None },
            "devices": state.remote.status()["devices"].as_array().map(Vec::len).unwrap_or(0),
        },
    })))
}

async fn bootstrap(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let started = Instant::now();
    let page = state
        .store
        .list_titles(
            &CatalogQuery {
                sort: CatalogSort::RatingDesc,
                ..CatalogQuery::default()
            },
            40,
        )
        .map_err(internal)?;
    let current: Vec<_> = state
        .store
        .continue_watching(12)
        .map_err(internal)?
        .into_iter()
        .filter(|item| item.title.is_some())
        .collect();
    let favorites = state.store.favorites().map_err(internal)?;
    let settings = state.store.load_settings().map_err(internal)?;
    let library_count = state.store.library_file_count().map_err(internal)?;
    let recent_searches = state.store.recent_searches(8).map_err(internal)?;
    // F1 (task-60): «Смотреть позже» + личные оценки. Both lists are small
    // (one row per title the user cared about) and are always complete, so the
    // UI never needs a second round-trip on boot; an older UI simply ignores
    // the extra keys.
    let watchlist = state.store.watchlist().map_err(internal)?;
    let personal_ratings = state.store.personal_ratings().map_err(internal)?;
    Ok(Json(json!({
        "demo": state.demo,
        "host_platform": host_platform(),
        "catalog": page.items,
        "continue": current,
        "favorites": favorites.iter().map(|title| &title.id).collect::<Vec<_>>(),
        "settings": settings,
        "library_count": library_count,
        "catalog_total": page.total,
        "recent_searches": recent_searches,
        "watchlist": watchlist,
        "personal_ratings": personal_ratings,
        "api_ms": started.elapsed().as_secs_f64() * 1000.0,
    })))
}

async fn favorites_list(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let favorites = state.store.favorites().map_err(internal)?;
    let ids: Vec<&str> = favorites.iter().map(|title| title.id.as_str()).collect();
    Ok(Json(json!({ "items": favorites, "ids": ids, "total": favorites.len() })))
}

#[derive(Debug, Deserialize)]
struct CatalogParams {
    q: Option<String>,
    kind: Option<MediaKind>,
    limit: Option<usize>,
    genre: Option<String>,
    year_from: Option<u16>,
    year_to: Option<u16>,
    min_rating: Option<f32>,
    sort: Option<String>,
    /// v3 (task-63): optional tag filter (normalized trim/lower before lookup).
    tag: Option<String>,
}

/// One parsed catalog row plus everything the in-memory search needs.
struct IndexedTitle {
    title: Title,
    /// `title.validate()` outcome at index time; invalid legacy rows are never
    /// returned by the in-process filter path.
    valid: bool,
    rating: Option<f32>,
    /// Already-lowercased, space-joined names, genres, cast and directors from
    /// `Store::list_titles`' search_text + the full JSON title.
    haystack: String,
    genres: Vec<String>,
    added_at: String,
}

#[derive(Default)]
struct TitlesSnapshot {
    epoch: u64,
    built_at: Option<Instant>,
    titles: Vec<IndexedTitle>,
    available: bool,
}

#[derive(Default)]
struct TitlesCache {
    snapshot: Mutex<TitlesSnapshot>,
}

impl TitlesCache {
    /// Returns a cheap view of the index for `epoch`, rebuilding it when the
    /// catalog changed or the snapshot is older than `ttl`. On any store error
    /// the caller falls back to the SQL path (returns None).
    fn snapshot(&self, store: &Store, epoch: u64, ttl: Duration) -> Option<Vec<IndexedTitle>> {
        let mut guard = self.snapshot.lock().ok()?;
        let fresh = guard.built_at.is_some_and(|at| at.elapsed() < ttl);
        if guard.available && guard.epoch == epoch && fresh {
            return Some(clone_index(&guard.titles));
        }
        let titles = store.list_all_titles().ok()?;
        let indexed: Vec<IndexedTitle> = titles.into_iter().map(index_title).collect();
        guard.titles = indexed;
        guard.epoch = epoch;
        guard.built_at = Some(Instant::now());
        guard.available = true;
        Some(clone_index(&guard.titles))
    }

    fn invalidate(&self) {
        if let Ok(mut guard) = self.snapshot.lock() {
            guard.built_at = None;
        }
    }
}

fn clone_index(titles: &[IndexedTitle]) -> Vec<IndexedTitle> {
    titles
        .iter()
        .map(|entry| IndexedTitle {
            title: entry.title.clone(),
            valid: entry.valid,
            rating: entry.rating,
            haystack: entry.haystack.clone(),
            genres: entry.genres.clone(),
            added_at: entry.added_at.clone(),
        })
        .collect()
}

fn index_title(title: Title) -> IndexedTitle {
    let valid = title.validate().is_ok();
    let rating = title.rating.map(|r| r.value());
    let mut parts: Vec<String> = Vec::new();
    for value in [
        title.title.ru.as_deref(),
        title.title.en.as_deref(),
        title.original_title.as_deref(),
    ] {
        if let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) {
            parts.push(value.to_lowercase());
        }
    }
    let mut genres = Vec::new();
    for genre in &title.genres {
        for value in [genre.name.ru.as_deref(), genre.name.en.as_deref()] {
            if let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) {
                let lower = value.to_lowercase();
                parts.push(lower.clone());
                genres.push(lower);
            }
        }
    }
    for person in title.cast.iter().chain(title.directors.iter()) {
        let value = person.name.trim();
        if !value.is_empty() {
            parts.push(value.to_lowercase());
        }
    }
    IndexedTitle {
        title,
        valid,
        rating,
        haystack: parts.join(" "),
        genres,
        added_at: String::new(),
    }
}

fn matches_catalog_filters(entry: &IndexedTitle, query: &CatalogQuery) -> bool {
    if !entry.valid {
        return false;
    }
    let title = &entry.title;
    if let Some(kind) = query.kind {
        if title.kind != kind {
            return false;
        }
    }
    if let Some(text) = &query.text {
        // Every whitespace-separated token must occur somewhere in the names,
        // genres, cast or directors (case-insensitive substring).
        if !text.split_whitespace().all(|token| entry.haystack.contains(token)) {
            return false;
        }
    }
    if let Some(genre) = &query.genre {
        if !entry.genres.iter().any(|value| value == genre) {
            return false;
        }
    }
    if let Some(from) = query.year_from {
        if !title.year.is_some_and(|year| year >= from) {
            return false;
        }
    }
    if let Some(to) = query.year_to {
        if !title.year.is_some_and(|year| year <= to) {
            return false;
        }
    }
    if let Some(min_rating) = query.min_rating {
        if !entry.rating.is_some_and(|rating| rating >= min_rating) {
            return false;
        }
    }
    true
}

fn sort_catalog_entries(entries: &mut [IndexedTitle], sort: CatalogSort) {
    let by_rating = |a: &IndexedTitle, b: &IndexedTitle| {
        b.rating
            .unwrap_or(f32::NEG_INFINITY)
            .total_cmp(&a.rating.unwrap_or(f32::NEG_INFINITY))
    };
    match sort {
        CatalogSort::RatingDesc => entries.sort_by(|a, b| {
            by_rating(a, b)
                .then_with(|| compare_title_names(&display_name(&a.title), &display_name(&b.title)))
                .then_with(|| a.title.id.cmp(&b.title.id))
        }),
        CatalogSort::YearDesc => entries.sort_by(|a, b| {
            b.title
                .year
                .cmp(&a.title.year)
                .then_with(|| by_rating(a, b))
                .then_with(|| a.title.id.cmp(&b.title.id))
        }),
        CatalogSort::YearAsc => entries.sort_by(|a, b| {
            a.title
                .year
                .cmp(&b.title.year)
                .then_with(|| by_rating(a, b))
                .then_with(|| a.title.id.cmp(&b.title.id))
        }),
        CatalogSort::TitleAsc => entries.sort_by(|a, b| {
            compare_title_names(&display_name(&a.title), &display_name(&b.title))
                .then_with(|| a.title.year.cmp(&b.title.year))
                .then_with(|| a.title.id.cmp(&b.title.id))
        }),
        CatalogSort::AddedDesc => entries.sort_by(|a, b| {
            b.added_at
                .cmp(&a.added_at)
                .then_with(|| by_rating(a, b))
                .then_with(|| a.title.id.cmp(&b.title.id))
        }),
    }
}

/// Title name used for alphabetical order (same rule as `sc_store::display_name`).
fn display_name(title: &Title) -> String {
    [
        title.title.ru.as_deref(),
        title.title.en.as_deref(),
        title.original_title.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::trim)
    .find(|name| !name.is_empty())
    .unwrap_or(&title.id)
    .to_owned()
}

const CATALOG_CACHE_TTL: Duration = Duration::from_secs(60);

/// Identity of a title for de-duplication: same TMDB id + same kind = one title,
/// even when the store holds both a local library row and a `tmdb:*` stub.
fn title_dedupe_key(title: &Title) -> String {
    match title.external_ids.tmdb {
        Some(tmdb) => format!(
            "{}:{tmdb}",
            match title.kind {
                MediaKind::Movie => "movie",
                MediaKind::Series => "series",
            }
        ),
        None => format!("id:{}", title.id),
    }
}

/// Which duplicate row to keep: a real library row beats a `tmdb:*` stub,
/// then richer metadata wins.
fn title_keep_rank(title: &Title) -> (u8, u8, u8, u8) {
    (
        u8::from(!title.id.starts_with("tmdb:")),
        u8::from(title.rating.is_some()),
        u8::from(title.artwork.poster.is_some()),
        u8::from(!title.genres.is_empty() || !title.cast.is_empty()),
    )
}

/// Collapse duplicates in place-order: the first position is kept, and a later
/// duplicate replaces it only when its [`title_keep_rank`] is strictly higher.
fn dedupe_titles<T>(
    items: Vec<T>,
    key: impl Fn(&T) -> String,
    rank: impl Fn(&T) -> (u8, u8, u8, u8),
) -> Vec<T> {
    let mut positions: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<T> = Vec::with_capacity(items.len());
    for item in items {
        let k = key(&item);
        if let Some(&at) = positions.get(&k) {
            if rank(&item) > rank(&out[at]) {
                out[at] = item;
            }
        } else {
            positions.insert(k, out.len());
            out.push(item);
        }
    }
    out
}

fn dedupe_title_rows(titles: Vec<Title>) -> Vec<Title> {
    dedupe_titles(titles, title_dedupe_key, title_keep_rank)
}

async fn catalog(
    State(state): State<AppState>,
    params: Result<Query<CatalogParams>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let params = query_payload(params)?;
    let started = Instant::now();
    let sort = match params.sort.as_deref() {
        None => CatalogSort::TitleAsc,
        Some(raw) => CatalogSort::parse(raw).ok_or_else(|| {
            ApiError::bad_request(format!(
                "unknown sort '{raw}'; expected one of rating_desc, year_desc, year_asc, title_asc, added_desc"
            ))
        })?,
    };
    let raw_text = params.q.unwrap_or_default();
    let limit = params.limit.unwrap_or(40).clamp(1, 500);
    let query = CatalogQuery {
        text: Some(raw_text.clone()),
        kind: params.kind,
        genre: params.genre.clone(),
        year_from: params.year_from,
        year_to: params.year_to,
        min_rating: params.min_rating,
        sort,
    }
    .normalized();

    // The index snapshot only lives in memory (no DB writes); reading it is
    // synchronized and cheap, so the mutex is never held across an await.
    let epoch = state.titles_epoch.load(Ordering::SeqCst);
    let indexed = state
        .titles_cache
        .snapshot(&state.store, epoch, CATALOG_CACHE_TTL);

    // `added_at` lives in a DB column, not inside `Title`. One cheap query serves
    // both the recently-added ordering and the `added_at` JSON field below
    // (best-effort: a failure only leaves the field null, never breaks catalog).
    let added_at_by_id: HashMap<String, String> = state
        .store
        .title_added_at()
        .unwrap_or_default()
        .into_iter()
        .collect();

    let (items, total): (Vec<Title>, usize) = match indexed {
        Some(entries) => {
            let mut matched: Vec<IndexedTitle> = dedupe_titles(
                entries
                    .into_iter()
                    .filter(|entry| matches_catalog_filters(entry, &query))
                    .collect(),
                |entry| title_dedupe_key(&entry.title),
                |entry| title_keep_rank(&entry.title),
            );
            if sort == CatalogSort::AddedDesc {
                for entry in &mut matched {
                    entry.added_at = added_at_by_id.get(&entry.title.id).cloned().unwrap_or_default();
                }
            }
            let total = matched.len();
            sort_catalog_entries(&mut matched, sort);
            matched.truncate(limit);
            (matched.into_iter().map(|entry| entry.title).collect(), total)
        }
        None => {
            let page = state.store.list_titles(&query, limit).map_err(internal)?;
            let deduped = dedupe_title_rows(page.items);
            let total = deduped.len();
            (deduped, total)
        }
    };
    // Additive field: every catalog item carries its "added to library" time
    // (RFC 3339 UTC, from `titles.added_at`) so shelves like «Новое в
    // библиотеке» can group/show it. `null` only if the row has no timestamp.
    let items: Vec<Value> = items
        .into_iter()
        .map(|title| {
            let added_at = added_at_by_id.get(&title.id).cloned();
            let mut value = serde_json::to_value(&title).unwrap_or_else(|_| json!({}));
            if let Some(object) = value.as_object_mut() {
                object.insert("added_at".to_owned(), json!(added_at));
            }
            value
        })
        .collect();
    // v3 (task-63): optional `?tag=` filter. Applied after the core query so
    // both the cached-index path and the DB fallback behave identically.
    let (items, total): (Vec<Value>, usize) = match params.tag.as_deref().map(str::trim) {
        Some(tag) if !tag.is_empty() => {
            let allowed: std::collections::HashSet<String> = state
                .store
                .title_ids_by_tag(tag)
                .map_err(internal)?
                .into_iter()
                .collect();
            let filtered: Vec<Value> = items
                .into_iter()
                .filter(|item| {
                    item.get("id")
                        .and_then(Value::as_str)
                        .map(|id| allowed.contains(id))
                        .unwrap_or(false)
                })
                .collect();
            let filtered_total = filtered.len();
            (filtered, filtered_total)
        }
        _ => {
            let total_now = total;
            (items, total_now)
        }
    };

    // Record non-empty search text only once per query burst: the UI sends a
    // request per debounce pause, and the history table keeps one row per
    // distinct query anyway (UPSERT on query).
    let trimmed = raw_text.trim();
    if !trimmed.is_empty() && query.text.is_some() {
        let recorded = state
            .store
            .record_search(trimmed, total, Utc::now());
        if let Err(error) = recorded {
            eprintln!("search history could not be recorded: {error}");
        }
    }
    Ok(Json(json!({
        "items": items,
        "total": total,
        "api_ms": started.elapsed().as_secs_f64() * 1000.0,
        "sort": sort.as_str(),
        "tag": params.tag,
    })))
}

#[derive(Debug, Deserialize)]
struct SearchHistoryParams {
    limit: Option<usize>,
}

async fn search_history(
    State(state): State<AppState>,
    params: Result<Query<SearchHistoryParams>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let params = query_payload(params)?;
    let limit = params.limit.unwrap_or(8).clamp(1, 50);
    let items = state.store.recent_searches(limit).map_err(internal)?;
    Ok(Json(json!({ "items": items })))
}

async fn search_history_clear(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    state.store.clear_search_history().map_err(internal)?;
    Ok(Json(json!({ "ok": true })))
}

/// Remote catalog ids look like `tmdb:movie:259695` / `tmdb:tv:224377` (the
/// same shape the discovery endpoints hand to the UI). TMDB's provider expects
/// `movie:259695` / `tv:224377`.
fn tmdb_provider_item_id(id: &str) -> Option<String> {
    let rest = id.strip_prefix("tmdb:")?;
    let (kind, number) = rest.split_once(':')?;
    if !matches!(kind, "movie" | "tv") {
        return None;
    }
    if number.is_empty() || !number.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(format!("{kind}:{number}"))
}

/// Favorites, watchlist and personal ratings may point at a TMDB catalog-only
/// title (`tmdb:movie:…` / `tmdb:tv:…`) that is not in the local library yet.
/// Fetch it once and cache it in the store so the personal row has a real
/// title to join with (so the «Моё» shelves do not show an empty list after a
/// successful add). Unknown ids and non-TMDB ids stay 404, exactly as before.
pub(crate) async fn ensure_personal_title(state: &AppState, title_id: &str) -> Result<(), ApiError> {
    if state.store.get_title(title_id).map_err(internal)?.is_some() {
        return Ok(());
    }
    let Some(provider_item_id) = tmdb_provider_item_id(title_id) else {
        return Err(ApiError::not_found("title not found"));
    };
    if state.demo {
        return Err(ApiError::not_found("title not found"));
    }
    let Some(provider) = state.metadata.clone() else {
        return Err(ApiError::not_found("title not found"));
    };
    let language = state.enrichment_language();
    let title = match provider.fetch_title(&provider_item_id, language).await {
        Ok(title) => title,
        Err(MetadataError::NotFound) => return Err(ApiError::not_found("title not found")),
        Err(error) => {
            return Err(ApiError {
                status: StatusCode::BAD_GATEWAY,
                message: format!("metadata provider is unavailable: {error}"),
            })
        }
    };
    if title.id != title_id {
        return Err(ApiError::not_found("title not found"));
    }
    state.store.upsert_title(&title).map_err(internal)?;
    state.titles_changed();
    Ok(())
}

async fn title_detail(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    // A title that only exists in the TMDB catalogue (discovery, search, home
    // trends) still opens the full detail page: everything comes live from the
    // provider in the same shape as a local library title.
    if let Some(provider_item_id) = tmdb_provider_item_id(&id) {
        let Some(provider) = state.metadata.clone() else {
            return Err(ApiError::not_found("title not found"));
        };
        let language = state.enrichment_language();
        let title = provider
            .fetch_title(&provider_item_id, language)
            .await
            .map_err(internal)?;
        let mut episodes = Vec::new();
        if title.kind == MediaKind::Series {
            if let Ok(list) = provider
                .fetch_episodes(
                    &EpisodeQuery {
                        provider_item_id: provider_item_id.clone(),
                        season: 1,
                    },
                    language,
                )
                .await
            {
                episodes = list;
            }
        }
        return Ok(Json(json!({
            "title": title,
            "episodes": episodes,
            "progress": null,
            "catalog_only": true,
        })));
    }
    let title = state
        .store
        .get_title(&id)
        .map_err(internal)?
        .ok_or_else(|| ApiError::not_found("title not found"))?;
    let episodes = state.store.list_episodes(&id).map_err(internal)?;
    let progress = state.store.series_progress(&id).map_err(internal)?;
    Ok(Json(json!({
        "title": title,
        "episodes": episodes,
        "progress": progress,
    })))
}

#[derive(Debug, Deserialize)]
struct RelatedParams {
    limit: Option<usize>,
}

async fn title_related(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
    params: Result<Query<RelatedParams>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let params = query_payload(params)?;
    let limit = params.limit.unwrap_or(12).clamp(1, 40);
    // Catalogue-only titles (not in the local library) get the same "more like
    // this" shelf straight from the provider recommendations.
    if let Some(provider_item_id) = tmdb_provider_item_id(&id) {
        let Some(provider) = state.metadata.clone() else {
            return Ok(Json(json!({ "items": [] })));
        };
        if state.demo {
            return Ok(Json(json!({ "items": [] })));
        }
        let items = provider
            .recommendation_titles(&provider_item_id, state.enrichment_language(), limit)
            .await
            .unwrap_or_default();
        return Ok(Json(json!({ "items": items })));
    }
    let items = state
        .catalog_service()
        .related_titles(&id, params.limit.unwrap_or(12))
        .map_err(|error| match error {
            ServiceError::NotFound(_) => ApiError::not_found("title not found"),
            other => internal(other),
        })?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Debug, Deserialize)]
struct DiscoverParams {
    section: Option<String>,
    limit: Option<usize>,
}

async fn discover(
    State(state): State<AppState>,
    params: Result<Query<DiscoverParams>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let params = query_payload(params)?;
    let raw_section = params.section.as_deref().unwrap_or("trending");
    let section = DiscoverSection::parse(raw_section)
        .ok_or_else(|| ApiError::bad_request(format!("unknown section '{raw_section}'")))?;
    let limit = clamp_discovery_limit(params.limit, 20);
    let mut payload = json!({
        "section": section.as_str(),
        "available": false,
        "provider": Value::Null,
        "reason": Value::Null,
        "items": [],
    });
    if state.demo {
        payload["reason"] = json!("demo_mode");
        return Ok(Json(payload));
    }
    let Some(provider) = state.metadata.clone() else {
        payload["reason"] = json!(state.metadata_reason.unwrap_or("missing_credential"));
        return Ok(Json(payload));
    };
    let language = state.enrichment_language();
    let key = DiscoveryCacheKey::Section {
        section,
        language,
        limit,
    };
    let mut items = match state.discovery.get(&key) {
        Some(items) => items,
        None => match provider.discover_titles(section, language, limit).await {
            Ok(mut items) => {
                items.truncate(limit);
                state.discovery.put(key, items.clone());
                items
            }
            Err(error) => {
                payload["reason"] = json!(provider_failure_reason(&error));
                return Ok(Json(payload));
            }
        },
    };
    // «Ещё в каталоге TMDB» must never repeat what is already in the library
    // (same TMDB id + kind), otherwise the catalog shows the same film twice.
    let library_keys: std::collections::HashSet<String> = state
        .store
        .list_all_titles()
        .map(|titles| titles.iter().map(title_dedupe_key).collect())
        .unwrap_or_default();
    items.retain(|title| !library_keys.contains(&title_dedupe_key(title)));
    items = dedupe_title_rows(items);
    items.truncate(limit);
    if items.is_empty() {
        payload["available"] = json!(true);
        payload["provider"] = json!(provider.id());
        payload["items"] = json!([]);
        return Ok(Json(payload));
    }
    payload["available"] = json!(true);
    payload["provider"] = json!(provider.id());
    payload["items"] = json!(items);
    Ok(Json(payload))
}

async fn title_recommendations(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
    params: Result<Query<RelatedParams>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let params = query_payload(params)?;
    let limit = clamp_discovery_limit(params.limit, 12);
    let remote_item = tmdb_provider_item_id(&id);
    let local_title = if remote_item.is_some() {
        None
    } else {
        Some(
            state
                .store
                .get_title(&id)
                .map_err(internal)?
                .ok_or_else(|| ApiError::not_found("title not found"))?,
        )
    };
    let mut payload = json!({
        "available": true,
        "provider": Value::Null,
        "reason": Value::Null,
        "items": [],
    });
    if state.demo {
        payload["available"] = json!(false);
        payload["reason"] = json!("demo_mode");
        return Ok(Json(payload));
    }
    let Some(provider) = state.metadata.clone() else {
        payload["available"] = json!(false);
        payload["reason"] = json!(state.metadata_reason.unwrap_or("missing_credential"));
        return Ok(Json(payload));
    };
    payload["provider"] = json!(provider.id());
    // A local title that was never matched to TMDB has nothing to ask for.
    // Saying so explicitly (`available` stays true: the provider works) lets
    // the UI offer "enrich metadata" instead of "no recommendations".
    let provider_item_id = match remote_item {
        Some(item_id) => item_id,
        None => {
            let title = local_title.expect("local title was loaded above");
            let Some(tmdb_id) = title.external_ids.tmdb else {
                payload["reason"] = json!("not_matched");
                return Ok(Json(payload));
            };
            format!(
                "{}:{tmdb_id}",
                match title.kind {
                    MediaKind::Movie => "movie",
                    MediaKind::Series => "tv",
                }
            )
        }
    };
    let self_remote_id = format!("tmdb:{provider_item_id}");
    let language = state.enrichment_language();
    let key = DiscoveryCacheKey::Recommendations {
        item_id: provider_item_id.clone(),
        language,
        limit,
    };
    let items = match state.discovery.get(&key) {
        Some(items) => items,
        None => match provider
            .recommendation_titles(&provider_item_id, language, limit)
            .await
        {
            Ok(mut items) => {
                items.retain(|item| item.id != self_remote_id);
                items.truncate(limit);
                state.discovery.put(key, items.clone());
                items
            }
            Err(error) => {
                payload["available"] = json!(false);
                payload["provider"] = Value::Null;
                payload["reason"] = json!(provider_failure_reason(&error));
                return Ok(Json(payload));
            }
        },
    };
    payload["items"] = json!(items);
    Ok(Json(payload))
}

/// `GET /api/recommendations/for-you?limit=20`
///
/// A personal shelf built from what the viewer actually did: personal ratings,
/// favourites, the watchlist and watch progress point at strong local titles;
/// their TMDB "recommendations" are blended (anchors that matter more and
/// titles endorsed by several anchors rank first). Titles already in the local
/// library are skipped so the shelf shows something new.
async fn personal_recommendations(
    State(state): State<AppState>,
    params: Result<Query<RelatedParams>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let params = query_payload(params)?;
    let limit = clamp_discovery_limit(params.limit, 20);
    let mut payload = json!({
        "available": true,
        "provider": Value::Null,
        "reason": Value::Null,
        "items": [],
        "based_on": [],
        "queries": [],
        "genres": [],
    });
    if state.demo {
        payload["available"] = json!(false);
        payload["reason"] = json!("demo_mode");
        return Ok(Json(payload));
    }
    let Some(provider) = state.metadata.clone() else {
        payload["available"] = json!(false);
        payload["reason"] = json!(state.metadata_reason.unwrap_or("missing_credential"));
        return Ok(Json(payload));
    };
    payload["provider"] = json!(provider.id());

    let titles = dedupe_title_rows(state.store.list_all_titles().map_err(internal)?);
    let by_id: HashMap<&str, &Title> = titles.iter().map(|title| (title.id.as_str(), title)).collect();

    // ── 1. Explicit signals: ratings, favourites, watchlist, progress ──────
    let mut weights: HashMap<String, f64> = HashMap::new();
    let mut disliked: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut used_queries: Vec<String> = Vec::new();
    {
        let mut bump = |id: &str, delta: f64| {
            if by_id.contains_key(id) {
                *weights.entry(id.to_string()).or_insert(0.0) += delta;
            }
        };
        for row in state.store.personal_ratings().map_err(internal)? {
            if let Some(rating) = row.rating {
                if rating >= 6 {
                    bump(&row.title_id, 2.0 + f64::from(rating - 5) * 1.4);
                } else if rating <= 4 {
                    bump(&row.title_id, -2.0);
                    disliked.insert(row.title_id.clone());
                } else {
                    bump(&row.title_id, 1.0);
                }
            }
            if row.watched && !disliked.contains(&row.title_id) {
                bump(&row.title_id, 2.0);
            }
        }
        for title in state.store.favorites().map_err(internal)? {
            bump(&title.id, 4.0);
        }
        for entry in state.store.watchlist().map_err(internal)? {
            bump(&entry.title_id, 3.0);
        }
        for progress in state.store.all_progress().map_err(internal)? {
            if progress.position_secs > 0.0 && !disliked.contains(&progress.title_id) {
                bump(&progress.title_id, if progress.watched { 1.2 } else { 3.2 });
            }
        }

        // ── 2. Search history → soft taste signals ─────────────────────────
        // What the viewer searched for is the freshest statement of intent:
        // titles matching a recent query become lighter anchors, and the query
        // itself is surfaced back to the UI ("вы искали …").
        let normalize = |text: &str| text.to_lowercase().replace('ё', "е");
        let history = state.store.recent_searches(12).unwrap_or_default();
        for (index, raw) in history.iter().enumerate() {
            let query = raw.trim();
            if query.chars().count() < 2 {
                continue;
            }
            let needle = normalize(query);
            let recency = (1.0 - 0.08 * index.min(8) as f64).max(0.35);
            let mut hits: Vec<(&Title, f64)> = Vec::new();
            for title in &titles {
                if disliked.contains(&title.id) {
                    continue;
                }
                let title_text = normalize(&format!(
                    "{} {} {}",
                    title.title.ru.clone().unwrap_or_default(),
                    title.title.en.clone().unwrap_or_default(),
                    title.original_title.clone().unwrap_or_default()
                ));
                let title_hit = title_text.contains(&needle);
                let mut hay = title_text;
                for g in &title.genres {
                    if let Some(v) = &g.name.ru {
                        hay.push(' ');
                        hay.push_str(&normalize(v));
                    }
                    if let Some(v) = &g.name.en {
                        hay.push(' ');
                        hay.push_str(&normalize(v));
                    }
                }
                for person in title.directors.iter().chain(title.cast.iter()) {
                    hay.push(' ');
                    hay.push_str(&normalize(&person.name));
                }
                if !hay.contains(&needle) {
                    continue;
                }
                let strength = if title_hit { 1.0 } else { 0.55 };
                let quality = title.rating.map(|r| f64::from(r.value())).unwrap_or(6.0);
                hits.push((title, strength * (0.7 + quality / 20.0)));
            }
            hits.sort_by(|a, b| {
                b.1.partial_cmp(&a.1)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.0.id.cmp(&b.0.id))
            });
            hits.truncate(6);
            if hits.is_empty() {
                continue;
            }
            if used_queries.len() < 4 {
                used_queries.push(query.to_string());
            }
            for (title, strength) in hits {
                bump(&title.id, 1.5 * recency * strength);
            }
        }
    }

    // ── 3. Taste profile: genres and people from positive signals ──────────
    let mut genre_profile: HashMap<String, (f64, String, String)> = HashMap::new();
    let mut people_profile: HashMap<String, f64> = HashMap::new();
    for (id, weight) in &weights {
        if *weight <= 0.0 {
            continue;
        }
        let Some(title) = by_id.get(id.as_str()) else { continue };
        for g in &title.genres {
            let ru = g.name.ru.clone().unwrap_or_default();
            let en = g.name.en.clone().unwrap_or_else(|| ru.clone());
            let key = if !en.trim().is_empty() {
                en.trim().to_lowercase()
            } else {
                ru.trim().to_lowercase()
            };
            if key.is_empty() {
                continue;
            }
            let entry = genre_profile
                .entry(key)
                .or_insert((0.0, ru.clone(), en.clone()));
            entry.0 += *weight;
        }
        for person in title.directors.iter().chain(title.cast.iter()) {
            let name = person.name.trim().to_lowercase();
            if name.chars().count() >= 3 {
                *people_profile.entry(name).or_insert(0.0) += *weight;
            }
        }
    }
    let mut disliked_genres: HashMap<String, f64> = HashMap::new();
    for id in &disliked {
        let Some(title) = by_id.get(id.as_str()) else { continue };
        for g in &title.genres {
            let key = g
                .name
                .en
                .clone()
                .or_else(|| g.name.ru.clone())
                .unwrap_or_default()
                .trim()
                .to_lowercase();
            if !key.is_empty() {
                *disliked_genres.entry(key).or_insert(0.0) += 1.0;
            }
        }
    }
    let mut max_genre_weight = genre_profile
        .values()
        .map(|(weight, _, _)| *weight)
        .fold(0.0_f64, f64::max)
        .max(1.0);
    let mut top_genres: Vec<(f64, String, String)> = genre_profile
        .values()
        .filter(|(weight, _, _)| *weight > 0.0)
        .map(|(weight, ru, en)| (*weight, en.clone(), ru.clone()))
        .collect();
    top_genres.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.cmp(&b.1))
    });
    let genres_payload: Vec<Value> = top_genres
        .iter()
        .take(4)
        .map(|(_, en, ru)| json!({ "en": en, "ru": ru }))
        .collect();
    let search_queries: Vec<String> = used_queries
        .iter()
        .map(|q| q.trim().chars().take(48).collect::<String>())
        .collect();
    payload["queries"] = json!(search_queries);
    payload["genres"] = json!(genres_payload);

    let language = state.enrichment_language();
    let mut anchors: Vec<(f64, Title)> = weights
        .iter()
        .filter(|(_, weight)| **weight > 0.5)
        .filter_map(|(id, weight)| {
            by_id
                .get(id.as_str())
                .filter(|title| title.external_ids.tmdb.is_some())
                .map(|title| (*weight, (*title).clone()))
        })
        .collect();
    anchors.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.id.cmp(&b.1.id))
    });
    anchors.truncate(6);

    // ── 4. Recent searches that did not match the local library ───────────
    // A query for a title outside the library (e.g. a new series) is still a
    // clear intent signal: ask TMDB for that title and use it as a soft anchor.
    // Its genres/people feed the same taste profile as ratings and favourites.
    let extra_queries: Vec<(String, f64)> = state
        .store
        .recent_searches(12)
        .unwrap_or_default()
        .iter()
        .enumerate()
        .filter_map(|(index, raw)| {
            let query = raw.trim();
            if query.chars().count() < 2
                || used_queries
                    .iter()
                    .any(|used| used.eq_ignore_ascii_case(query))
            {
                return None;
            }
            let recency = (1.0 - 0.08 * index.min(8) as f64).max(0.35);
            Some((query.to_string(), recency))
        })
        .take(3)
        .collect();
    if !extra_queries.is_empty() {
        let searches = extra_queries.iter().map(|(query, _)| {
            let provider = provider.clone();
            let query = query.clone();
            async move { provider.search_titles(&query, language).await }
        });
        let search_results = futures_util::future::join_all(searches).await;
        let mut wanted: Vec<(f64, String)> = Vec::new();
        for ((_, recency), result) in extra_queries.iter().zip(search_results) {
            let Ok(hits) = result else { continue };
            if let Some(hit) = hits.into_iter().find(|hit| !hit.provider_item_id.is_empty()) {
                wanted.push((2.4 * recency, hit.provider_item_id));
            }
        }
        let fetches = wanted.iter().map(|(_, item_id)| {
            let provider = provider.clone();
            let item_id = item_id.clone();
            async move { provider.fetch_title(&item_id, language).await }
        });
        let fetched = futures_util::future::join_all(fetches).await;
        let mut added_remote = false;
        for ((weight, _), result) in wanted.into_iter().zip(fetched) {
            let Ok(title) = result else { continue };
            if title.external_ids.tmdb.is_none() {
                continue;
            }
            let profile_weight = weight * 0.8;
            for g in &title.genres {
                let ru = g.name.ru.clone().unwrap_or_default();
                let en = g.name.en.clone().unwrap_or_else(|| ru.clone());
                let key = if !en.trim().is_empty() {
                    en.trim().to_lowercase()
                } else {
                    ru.trim().to_lowercase()
                };
                if !key.is_empty() {
                    genre_profile
                        .entry(key)
                        .or_insert((0.0, ru, en))
                        .0 += profile_weight;
                }
            }
            for person in title.directors.iter().chain(title.cast.iter()) {
                let name = person.name.trim().to_lowercase();
                if name.chars().count() >= 3 {
                    *people_profile.entry(name).or_insert(0.0) += profile_weight;
                }
            }
            added_remote = true;
            anchors.push((weight, title));
        }
        if added_remote {
            max_genre_weight = genre_profile
                .values()
                .map(|(weight, _, _)| *weight)
                .fold(0.0_f64, f64::max)
                .max(1.0);
            let mut refreshed: Vec<(f64, String, String)> = genre_profile
                .values()
                .filter(|(weight, _, _)| *weight > 0.0)
                .map(|(weight, ru, en)| (*weight, en.clone(), ru.clone()))
                .collect();
            refreshed.sort_by(|a, b| {
                b.0.partial_cmp(&a.0)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.1.cmp(&b.1))
            });
            payload["genres"] = json!(refreshed
                .iter()
                .take(4)
                .map(|(_, en, ru)| json!({ "en": en, "ru": ru }))
                .collect::<Vec<_>>());
            if payload["queries"].as_array().map(|q| q.is_empty()).unwrap_or(true) {
                payload["queries"] = json!(extra_queries
                    .iter()
                    .take(4)
                    .map(|(q, _)| q.chars().take(48).collect::<String>())
                    .collect::<Vec<_>>());
            }
        }
    }
    anchors.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.id.cmp(&b.1.id))
    });
    anchors.truncate(8);
    if anchors.is_empty() {
        payload["reason"] = json!("no_signals");
        return Ok(Json(payload));
    }

    let in_library: std::collections::HashSet<String> =
        titles.iter().map(title_dedupe_key).collect();
    // Warm every uncached anchor request concurrently: the TMDB calls are independent,
    // so a cold personal shelf costs one round-trip instead of up to six in sequence.
    let missing: Vec<(DiscoveryCacheKey, String)> = anchors
        .iter()
        .filter_map(|(_, anchor)| {
            let tmdb_id = anchor.external_ids.tmdb?;
            let prefix = match anchor.kind {
                MediaKind::Movie => "movie",
                MediaKind::Series => "tv",
            };
            let provider_item_id = format!("{prefix}:{tmdb_id}");
            let key = DiscoveryCacheKey::Recommendations {
                item_id: provider_item_id.clone(),
                language,
                limit: 12,
            };
            state
                .discovery
                .get(&key)
                .is_none()
                .then_some((key, provider_item_id))
        })
        .collect();
    if !missing.is_empty() {
        let fetches = missing.iter().map(|(_, item_id)| {
            let provider = provider.clone();
            let item_id = item_id.clone();
            async move { provider.recommendation_titles(&item_id, language, 12).await }
        });
        let results = futures_util::future::join_all(fetches).await;
        for ((key, _), result) in missing.into_iter().zip(results) {
            if let Ok(mut items) = result {
                items.truncate(12);
                state.discovery.put(key, items);
            }
        }
    }
    let mut scored: HashMap<String, (f64, Title)> = HashMap::new();
    let mut based_on: Vec<Value> = Vec::new();
    for (rank, (weight, anchor)) in anchors.iter().enumerate() {
        let Some(tmdb_id) = anchor.external_ids.tmdb else { continue };
        let prefix = match anchor.kind {
            MediaKind::Movie => "movie",
            MediaKind::Series => "tv",
        };
        let provider_item_id = format!("{prefix}:{tmdb_id}");
        let anchor_score = weight * (1.0 - 0.1 * rank as f64);
        let key = DiscoveryCacheKey::Recommendations {
            item_id: provider_item_id.clone(),
            language,
            limit: 12,
        };
        let list = match state.discovery.get(&key) {
            Some(items) => items,
            None => match provider.recommendation_titles(&provider_item_id, language, 12).await {
                Ok(mut items) => {
                    items.truncate(12);
                    state.discovery.put(key, items.clone());
                    items
                }
                Err(_) => Vec::new(),
            },
        };
        if list.is_empty() {
            continue;
        }
        if based_on.len() < 3 {
            based_on.push(json!({
                "id": anchor.id,
                "title": anchor.title.ru.clone().or_else(|| anchor.title.en.clone()).unwrap_or_default(),
            }));
        }
        for item in list {
            let item_key = title_dedupe_key(&item);
            if in_library.contains(&item_key) || item.id == format!("tmdb:{provider_item_id}") {
                continue;
            }
            // Genre affinity: how much of the viewer's taste this title covers.
            let mut affinity = 0.0_f64;
            let mut dislike = 0.0_f64;
            for g in &item.genres {
                let genre_key = g
                    .name
                    .en
                    .clone()
                    .or_else(|| g.name.ru.clone())
                    .unwrap_or_default()
                    .trim()
                    .to_lowercase();
                if let Some((genre_weight, _, _)) = genre_profile.get(&genre_key) {
                    affinity += *genre_weight / max_genre_weight;
                }
                if let Some(hits) = disliked_genres.get(&genre_key) {
                    dislike += *hits;
                }
            }
            // People affinity: favourite actors / directors carry over.
            let mut people_score = 0.0_f64;
            for person in item.directors.iter().chain(item.cast.iter()) {
                let name = person.name.trim().to_lowercase();
                if let Some(person_weight) = people_profile.get(&name) {
                    people_score += (*person_weight).min(6.0);
                }
            }
            let mut multiplier =
                0.72 + 0.5 * affinity.min(1.2) + 0.38 * (people_score / 8.0).min(1.0);
            if dislike > 0.0 && affinity <= 0.02 {
                multiplier *= 0.5;
            }
            let add = anchor_score * multiplier.max(0.2);
            scored
                .entry(item_key)
                .and_modify(|(score, _)| *score += add)
                .or_insert((add, item));
        }
    }
    let mut ranked: Vec<(f64, Title)> = scored
        .into_values()
        .map(|(score, title)| {
            let quality = title.rating.map(|rating| f64::from(rating.value())).unwrap_or(6.0);
            (score * (0.7 + quality / 20.0), title)
        })
        .collect();
    ranked.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.id.cmp(&b.1.id))
    });
    // Diversity: no more than 3 titles of one primary genre in the main pass,
    // then backfill from the overflow so the shelf stays full.
    let mut picked: Vec<(f64, Title)> = Vec::new();
    let mut overflow: Vec<(f64, Title)> = Vec::new();
    let mut primary_counts: HashMap<String, usize> = HashMap::new();
    for (score, title) in ranked {
        let primary = title
            .genres
            .first()
            .and_then(|g| g.name.en.clone().or_else(|| g.name.ru.clone()))
            .map(|name| name.trim().to_lowercase())
            .filter(|name| !name.is_empty());
        let capped = primary
            .as_ref()
            .map(|key| primary_counts.get(key).copied().unwrap_or(0) >= 3)
            .unwrap_or(false);
        if picked.len() >= limit || capped {
            overflow.push((score, title));
            continue;
        }
        if let Some(key) = &primary {
            *primary_counts.entry(key.clone()).or_insert(0) += 1;
        }
        picked.push((score, title));
    }
    for item in overflow {
        if picked.len() >= limit {
            break;
        }
        picked.push(item);
    }
    let items: Vec<Title> = picked.into_iter().take(limit).map(|(_, title)| title).collect();
    payload["items"] = json!(items);
    payload["based_on"] = json!(based_on);
    if payload["items"].as_array().map(|list| list.is_empty()).unwrap_or(true) {
        payload["reason"] = json!("no_candidates");
    }
    Ok(Json(payload))
}

/// Where a title is legally available, according to TMDB watch/providers
/// data (sourced from JustWatch). The response always carries the required
/// attribution and the JustWatch link for the requested region.
///
/// Cache: successful answers are reused for 24 hours per (kind, tmdb id,
/// region, language); failures are never cached. Provider problems never
/// surface as 500 — they become `available:false` with a machine reason.
async fn title_watch_providers(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
    params: Result<Query<WatchProvidersParams>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let params = query_payload(params)?;
    let region = normalize_watch_region(params.region.as_deref().unwrap_or("RU"))?;
    let remote_item = tmdb_provider_item_id(&id);
    let local_title = if remote_item.is_some() {
        None
    } else {
        Some(
            state
                .store
                .get_title(&id)
                .map_err(internal)?
                .ok_or_else(|| ApiError::not_found("title not found"))?,
        )
    };
    let mut payload = json!({
        "available": false,
        "provider": Value::Null,
        "reason": Value::Null,
        "region": region,
        "link": Value::Null,
        "groups": {
            "flatrate": [],
            "free": [],
            "ads": [],
            "rent": [],
            "buy": [],
        },
        "attribution": "JustWatch",
        "attribution_text": "Watch provider data provided by JustWatch (via TMDB). Not endorsed or certified by TMDB or JustWatch.",
        "terms": "https://www.themoviedb.org/documentation/api/terms-of-use",
    });
    if state.demo {
        payload["reason"] = json!("demo_mode");
        return Ok(Json(payload));
    }
    let Some(provider) = state.metadata.clone() else {
        payload["reason"] = json!(state.metadata_reason.unwrap_or("missing_credential"));
        return Ok(Json(payload));
    };
    payload["provider"] = json!(provider.id());
    let provider_item_id = match remote_item {
        Some(item_id) => item_id,
        None => {
            let title = local_title.expect("local title was loaded above");
            let Some(tmdb_id) = title.external_ids.tmdb else {
                payload["reason"] = json!("not_matched");
                return Ok(Json(payload));
            };
            format!(
                "{}:{tmdb_id}",
                match title.kind {
                    MediaKind::Movie => "movie",
                    MediaKind::Series => "tv",
                }
            )
        }
    };
    let language = state.enrichment_language();
    let key = DiscoveryCacheKey::WatchProviders {
        item_id: provider_item_id.clone(),
        region: region.clone(),
        language,
    };
    let answer = match state.discovery.get_raw(&key) {
        Some(answer) => answer,
        None => match provider.watch_providers(&provider_item_id, &region, language).await {
            Ok(answer) => {
                let value = watch_providers_json(&answer, &region);
                state.discovery.put_raw(key, value.clone());
                value
            }
            Err(error) => {
                payload["reason"] = json!(provider_failure_reason(&error));
                return Ok(Json(payload));
            }
        },
    };
    Ok(Json(answer))
}

#[derive(Debug, Deserialize, Default)]
struct CandidateSearchParams {
    /// What the user typed: title, original title, alternative name. Required,
    /// 1..=100 characters after trimming; control characters are rejected.
    q: Option<String>,
    /// Restrict to one namespace: `movie` | `tv` (aliases: `film`, `series`,
    /// `show`, `multi`/empty = both).
    kind: Option<String>,
    /// Optional release/first-air year (1888..=2100) to narrow the list.
    year: Option<String>,
    /// 1..=25, default 12.
    limit: Option<usize>,
    /// Result language: `ru` (default, ru-RU) or `en` (en-US).
    language: Option<String>,
}

fn parse_candidate_kind(raw: Option<&str>) -> ApiResult<Option<MediaKind>> {
    let Some(token) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    match token.to_ascii_lowercase().as_str() {
        "movie" | "film" | "movies" => Ok(Some(MediaKind::Movie)),
        "tv" | "series" | "show" | "shows" => Ok(Some(MediaKind::Series)),
        "multi" | "all" | "any" => Ok(None),
        _ => Err(ApiError::bad_request(
            "kind must be 'movie' or 'tv' (omit it to search both)",
        )),
    }
}

fn parse_candidate_year(raw: Option<&str>) -> ApiResult<Option<u16>> {
    let Some(token) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    match token.parse::<u16>() {
        Ok(year) if (1888..=2100).contains(&year) => Ok(Some(year)),
        _ => Err(ApiError::bad_request(
            "year must be a four-digit year between 1888 and 2100",
        )),
    }
}

fn candidate_json(candidate: &MatchCandidate) -> Value {
    let namespace = match candidate.kind {
        MediaKind::Movie => "movie",
        MediaKind::Series => "tv",
    };
    json!({
        "tmdb_id": candidate.tmdb_id,
        // Namespace for `POST /api/titles/{id}/match`: `movie` for films,
        // `tv` for series (the same tokens TMDB uses).
        "kind": namespace,
        "title": candidate.title,
        "original_title": candidate.original_title,
        "year": candidate.year,
        "poster": candidate.poster,
        "overview": candidate.overview,
    })
}

fn candidate_payload(
    available: bool,
    provider: Option<&str>,
    reason: Option<&str>,
    items: Vec<Value>,
) -> Value {
    json!({
        "available": available,
        "provider": provider,
        "reason": reason,
        "items": items,
        "total": items.len(),
        "truncated": false,
        "attribution": "Metadata by TMDB (themoviedb.org)",
    })
}

/// `GET /api/discover/search?q=матрица&kind=movie|tv&year=1999&limit=12&language=ru`
/// — TMDB candidates for the manual "refine metadata" dialog. Returns numeric
/// ids in the right namespace so the UI never has to guess `movie:` vs `tv:`.
/// Degrades like watch-providers: always 200 with `available:false` and a
/// machine `reason` (`demo_mode`, `missing_credential`, `invalid_credential`,
/// `provider_error`); a blank query is just an empty list (`available:true`).
/// Successful answers are cached for 5 minutes per (q, kind, year, language);
/// failures are never cached.
async fn discover_match_candidates(
    State(state): State<AppState>,
    params: Result<Query<CandidateSearchParams>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let params = query_payload(params)?;
    let query = params.q.as_deref().map(str::trim).unwrap_or("");
    if query.chars().any(char::is_control) {
        return Err(ApiError::bad_request(
            "q must not contain control characters",
        ));
    }
    if query.chars().count() > 100 {
        return Err(ApiError::bad_request(
            "q must be at most 100 characters",
        ));
    }
    let kind = parse_candidate_kind(params.kind.as_deref())?;
    let year = parse_candidate_year(params.year.as_deref())?;
    let limit = params
        .limit
        .unwrap_or(CANDIDATES_DEFAULT_LIMIT)
        .clamp(1, CANDIDATES_MAX_LIMIT);
    let language = match params.language.as_deref().map(str::trim) {
        None | Some("") => state.enrichment_language(),
        Some(raw) if raw.eq_ignore_ascii_case("ru") || raw.eq_ignore_ascii_case("ru-ru") || raw.eq_ignore_ascii_case("ru_ru") => Language::Ru,
        Some(raw) if raw.eq_ignore_ascii_case("en") || raw.eq_ignore_ascii_case("en-us") || raw.eq_ignore_ascii_case("en_us") => Language::En,
        Some(_) => {
            return Err(ApiError::bad_request(
                "language must be 'ru' or 'en' (TMDB is queried as ru-RU / en-US)",
            ))
        }
    };
    if query.is_empty() {
        // Nothing typed yet: no provider call, no error, just an empty list.
        let provider_id = state.metadata.as_ref().map(|provider| provider.id().to_owned());
        return Ok(Json(candidate_payload(
            true,
            provider_id.as_deref(),
            None,
            Vec::new(),
        )));
    }
    if state.demo {
        return Ok(Json(candidate_payload(false, None, Some("demo_mode"), Vec::new())));
    }
    let Some(provider) = state.metadata.clone() else {
        return Ok(Json(candidate_payload(
            false,
            None,
            Some(state.metadata_reason.unwrap_or("missing_credential")),
            Vec::new(),
        )));
    };
    let provider_id = provider.id().to_owned();
    let key = DiscoveryCacheKey::MatchCandidates {
        query: query.to_lowercase(),
        kind,
        year,
        language,
    };
    match state.discovery.get_raw(&key) {
        Some(cached) => {
            // The cache stores up to 20 candidates; a smaller `limit` in the
            // request is applied to the same cached answer.
            let mut visible = cached;
            let found = visible.get("items").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
            if let Some(items) = visible.get_mut("items").and_then(Value::as_array_mut) {
                items.truncate(limit);
            }
            visible["total"] = json!(visible.get("items").and_then(Value::as_array).map(Vec::len).unwrap_or(0));
            visible["truncated"] = json!(found > limit);
            Ok(Json(visible))
        }
        None => {
            let candidates = match provider
                .search_candidates(
                    &CandidateQuery {
                        query: query.to_owned(),
                        kind,
                        year,
                    },
                    language,
                )
                .await
            {
                Ok(candidates) => candidates,
                Err(error) => {
                    return Ok(Json(candidate_payload(
                        false,
                        Some(&provider_id),
                        Some(provider_failure_reason(&error)),
                        Vec::new(),
                    )))
                }
            };
            let all: Vec<Value> = candidates.iter().map(candidate_json).collect();
            let mut value = candidate_payload(true, Some(&provider_id), None, all);
            value["truncated"] = json!(candidates.len() > limit);
            state.discovery.put_candidates(key, value.clone());
            let mut visible = value;
            if let Some(items) = visible.get_mut("items").and_then(Value::as_array_mut) {
                items.truncate(limit);
                visible["total"] = json!(items.len());
            }
            Ok(Json(visible))
        }
    }
}

#[derive(Debug, Deserialize)]
struct WatchProvidersParams {
    region: Option<String>,
}

/// ISO 3166-1 alpha-2 region code, uppercase (`ru` -> `RU`).
fn normalize_watch_region(raw: &str) -> ApiResult<String> {
    let region = raw.trim().to_ascii_uppercase();
    if region.len() != 2 || !region.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(ApiError::bad_request(
            "region must be a two-letter country code like RU or US",
        ));
    }
    Ok(region)
}

fn watch_providers_json(answer: &sc_metadata::WatchProviders, region: &str) -> Value {
    let link = answer.link.clone();
    let to_rows = |entries: &[sc_metadata::WatchProviderOffer]| -> Vec<Value> {
        entries
            .iter()
            .map(|offer| {
                let logo = offer
                    .logo_path
                    .as_deref()
                    .filter(|path| path.starts_with('/'))
                    .map(|path| format!("https://image.tmdb.org/t/p/w92{path}"));
                let mut row = json!({
                    "provider_id": offer.provider_id,
                    "name": offer.name,
                    "logo": logo,
                    "display_priority": offer.display_priority,
                });
                if let Some(url) = &offer.link {
                    row["link"] = json!(url);
                }
                row
            })
            .collect()
    };
    let flatrate = to_rows(&answer.flatrate);
    let free = to_rows(&answer.free);
    let ads = to_rows(&answer.ads);
    let rent = to_rows(&answer.rent);
    let buy = to_rows(&answer.buy);
    let total = flatrate.len() + free.len() + ads.len() + rent.len() + buy.len();
    json!({
        "available": true,
        "provider": "tmdb",
        "reason": Value::Null,
        "region": region,
        "link": link,
        "groups": {
            "flatrate": flatrate,
            "free": free,
            "ads": ads,
            "rent": rent,
            "buy": buy,
        },
        "total": total,
        "attribution": "JustWatch",
        "attribution_text": "Watch provider data provided by JustWatch (via TMDB). Not endorsed or certified by TMDB or JustWatch.",
        "terms": "https://www.themoviedb.org/documentation/api/terms-of-use",
    })
}

fn enrichment_entry_json(entry: &TitleEnrichment) -> Value {
    json!({
        "title_id": entry.title_id,
        "status": entry.status.as_str(),
        "tmdb_id": entry.tmdb_id,
        "episodes_imported": entry.episodes_imported,
        "error": entry.error,
    })
}

fn metadata_report_json(state: &AppState, report: &EnrichmentReport) -> Value {
    let available = state.metadata.is_some();
    let provider = state.metadata.as_ref().map(|provider| provider.id());
    let reason = if available {
        Value::Null
    } else {
        Value::String(
            state
                .metadata_reason
                .unwrap_or("missing_credential")
                .to_owned(),
        )
    };
    let status = if !available {
        "unavailable"
    } else if report.failed() > 0 {
        "partial"
    } else {
        "ok"
    };
    json!({
        "available": available,
        "provider": provider,
        "reason": reason,
        "status": status,
        "matched": report.count(EnrichmentStatus::Matched),
        "unmatched": report.count(EnrichmentStatus::NoMatch),
        "skipped": report.count(EnrichmentStatus::Skipped),
        "failed": report.failed(),
        "episodes_imported": report.episodes_imported,
        "titles": report.results.iter().map(enrichment_entry_json).collect::<Vec<_>>(),
    })
}

async fn title_metadata_refresh(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    if state.demo {
        return Err(ApiError::bad_request(
            "demo mode is in-memory only; metadata refresh is unavailable in demo mode",
        ));
    }
    let language = state.enrichment_language();
    let entry = state
        .catalog_service()
        .refresh_title_metadata(&id, language)
        .await
        .map_err(|error| match error {
            ServiceError::NotFound(_) => ApiError::not_found("title not found"),
            other => internal(other),
        })?;
    let title = state
        .store
        .get_title(&id)
        .map_err(internal)?
        .ok_or_else(|| ApiError::not_found("title not found"))?;
    if entry.mutated {
        state.titles_changed();
    }
    let result = enrichment_entry_json(&entry);
    let metadata = state.metadata_status();
    Ok(Json(json!({
        "ok": true,
        "title": title,
        "result": result,
        "metadata": metadata,
    })))
}

#[derive(Debug, Deserialize)]
struct MatchInput {
    /// TMDB numeric id of the item this local title actually is. Accepts a
    /// JSON number (`238`), a decimal string (`"238"`) or a typed notation
    /// (`"movie:238"` / `"tv:1396"`, same as `provider_item_id`).
    tmdb_id: Option<Value>,
    /// Optional provider item notation (`movie:603`, `tv:1396`) as an alternative.
    provider_item_id: Option<String>,
    /// Optional expected TMDB namespace of `tmdb_id`: `movie` or `tv`.
    /// When the local title's kind disagrees -> 422 `kind_mismatch` without a
    /// provider request. Without `kind`, the namespace is derived from the
    /// local kind (a series is always looked up as `tv:<id>`).
    kind: Option<String>,
    /// Optional ISO 639-1 language for fetched titles/episodes (`ru` by default).
    language: Option<String>,
}

/// Explicit user-driven match: the local title is declared to be a concrete
/// TMDB item. The provider is always asked; nothing is guessed by name/year.
/// Local id, kind, episodes' ids and playback progress never change.
async fn title_manual_match(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
    payload: Result<Json<MatchInput>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let input = json_payload(payload)?;
    if state.demo {
        return Err(ApiError::bad_request(
            "demo mode is in-memory only; manual match is unavailable in demo mode",
        ));
    }
    let Some(local) = state.store.get_title(&id).map_err(internal)? else {
        return Err(ApiError::not_found("title not found"));
    };
    let (tmdb_id, requested_kind) = parse_match_target(&input)?;
    if let Some(expected) = requested_kind {
        if expected != local.kind {
            let local_name = match local.kind {
                MediaKind::Movie => "movie",
                MediaKind::Series => "series",
            };
            let wanted_name = match expected {
                MediaKind::Movie => "movie",
                MediaKind::Series => "series",
            };
            return Ok((
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({
                    "ok": false,
                    "title_id": id,
                    "tmdb_id": tmdb_id,
                    "kind": local.kind.as_str(),
                    "changed": false,
                    "already_matched": false,
                    "previous_tmdb_id": local.external_ids.tmdb,
                    "reason": "kind_mismatch",
                    "error": format!(
                        "TMDB id {tmdb_id} was given as a {wanted_name}, but the local title is a {local_name} (kind '{local_name}'); pick a {local_name} id or change the title kind"
                    ),
                    "episodes": { "total": 0, "renamed": 0, "created": 0, "failed": 0 },
                    "warning": Value::Null,
                    "title": local,
                })),
            ));
        }
    }
    let language = match input.language.as_deref().map(str::trim) {
        None | Some("") => state.enrichment_language(),
        Some(raw) if raw.eq_ignore_ascii_case("ru") || raw.eq_ignore_ascii_case("rus") => Language::Ru,
        Some(raw) if raw.eq_ignore_ascii_case("en") || raw.eq_ignore_ascii_case("eng") => Language::En,
        Some(_) => {
            return Err(ApiError::bad_request(
                "language must be 'ru' or 'en'",
            ))
        }
    };
    let outcome = manual_match_title(&state.catalog_service(), &id, tmdb_id, language)
        .await
        .map_err(|error| match error {
            ServiceError::NotFound(_) => ApiError::not_found("title not found"),
            ServiceError::Invalid(message) => ApiError::bad_request(message),
            other => internal(other),
        })?;
    if outcome.changed {
        state.titles_changed();
        state.discovery.clear();
    }
    let title = state.store.get_title(&id).map_err(internal)?;
    let episodes = if outcome.kind == MediaKind::Series {
        state.store.list_episodes(&id).map_err(internal)?
    } else {
        Vec::new()
    };
    let api_status = match &outcome.failure {
        None => StatusCode::OK,
        Some(MatchFailure::NoProvider) => StatusCode::SERVICE_UNAVAILABLE,
        Some(MatchFailure::ProviderFailed) | Some(MatchFailure::Busy) => StatusCode::BAD_GATEWAY,
        Some(MatchFailure::ProviderNotFound) | Some(MatchFailure::KindMismatch) => {
            StatusCode::UNPROCESSABLE_ENTITY
        }
    };
    let mut body = manual_match_json(&outcome);
    body["title"] = json!(title);
    body["episodes_count"] = json!(episodes.len());
    Ok((api_status, Json(body)))
}

fn kind_from_token(token: &str) -> Option<MediaKind> {
    match token.trim().to_ascii_lowercase().as_str() {
        "movie" | "film" => Some(MediaKind::Movie),
        "tv" | "series" | "show" => Some(MediaKind::Series),
        _ => None,
    }
}

fn positive_tmdb_id(value: &str) -> Option<u32> {
    let raw = value.trim();
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse::<u32>().ok().filter(|id| (1..1_000_000_000).contains(id))
}

/// Parses the flexible target notation. Returns the numeric TMDB id plus an
/// optional namespace the caller expects (`kind` or a typed `movie:`/`tv:`
/// prefix); contradictions and junk are 400s. Accepted forms:
/// `{"tmdb_id": 1396}`, `{"tmdb_id": "1396"}`, `{"tmdb_id": "tv:1396"}`,
/// `{"provider_item_id": "tv:1396"}`, optionally with `"kind": "tv"`.
fn parse_match_target(input: &MatchInput) -> ApiResult<(u32, Option<MediaKind>)> {
    let mut direct: Option<u32> = None;
    let mut typed_kind: Option<MediaKind> = None;
    match &input.tmdb_id {
        None | Some(Value::Null) => {}
        Some(Value::Number(number)) => {
            let id = number.as_u64().and_then(|id| u32::try_from(id).ok());
            match id {
                Some(0) => return Err(ApiError::bad_request("tmdb_id must be a positive integer")),
                Some(id) if id >= 1_000_000_000 => {
                    return Err(ApiError::bad_request("tmdb_id is out of range"))
                }
                Some(id) => direct = Some(id),
                None => {
                    return Err(ApiError::bad_request(
                        "tmdb_id must be a positive integer number like 1396",
                    ))
                }
            }
        }
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if let Some((prefix, number)) = trimmed.split_once(':') {
                let kind = kind_from_token(prefix).ok_or_else(|| {
                    ApiError::bad_request("tmdb_id prefix must be 'movie:' or 'tv:'")
                })?;
                typed_kind = Some(kind);
                direct = Some(positive_tmdb_id(number).ok_or_else(|| {
                    ApiError::bad_request("tmdb_id must contain a positive numeric TMDB id")
                })?);
            } else {
                direct = Some(positive_tmdb_id(trimmed).ok_or_else(|| {
                    ApiError::bad_request("tmdb_id must be a positive integer like 1396")
                })?);
            }
        }
        Some(_) => {
            return Err(ApiError::bad_request(
                "tmdb_id must be a positive integer or a string like 'tv:1396'",
            ))
        }
    }
    let from_item = match input.provider_item_id.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(raw) => {
            let (prefix, number) = raw.split_once(':').ok_or_else(|| {
                ApiError::bad_request("provider_item_id must look like 'movie:603' or 'tv:1396'")
            })?;
            let kind = kind_from_token(prefix).ok_or_else(|| {
                ApiError::bad_request("provider_item_id must look like 'movie:603' or 'tv:1396'")
            })?;
            let id = positive_tmdb_id(number).ok_or_else(|| {
                ApiError::bad_request("provider_item_id must contain a positive numeric TMDB id")
            })?;
            Some((kind, id))
        }
    };
    if let Some((item_kind, item_id)) = from_item {
        if let Some(already) = direct {
            if already != item_id {
                return Err(ApiError::bad_request(
                    "tmdb_id and provider_item_id disagree",
                ));
            }
        }
        match typed_kind.or(kind_from_token(input.kind.as_deref().unwrap_or(""))) {
            Some(existing) if existing != item_kind => {
                return Err(ApiError::bad_request(
                    "provider_item_id kind disagrees with tmdb_id/kind",
                ))
            }
            _ => {}
        }
        typed_kind = Some(item_kind);
        direct = Some(item_id);
    }
    if let Some(raw_kind) = input.kind.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        let kind = kind_from_token(raw_kind).ok_or_else(|| {
            ApiError::bad_request("kind must be 'movie' or 'tv'")
        })?;
        if let Some(existing) = typed_kind {
            if existing != kind {
                return Err(ApiError::bad_request(
                    "kind disagrees with the typed tmdb_id/provider_item_id",
                ));
            }
        }
        typed_kind = Some(kind);
    }
    let _ = &mut typed_kind;
    match direct {
        None => Err(ApiError::bad_request(
            "tmdb_id is required (for example {\"tmdb_id\": 1396})",
        )),
        Some(id) => Ok((id, typed_kind)),
    }
}

fn manual_match_json(outcome: &ManualMatch) -> Value {
    json!({
        "ok": outcome.ok(),
        "title_id": outcome.title_id,
        "tmdb_id": outcome.tmdb_id,
        "kind": outcome.kind.as_str(),
        "changed": outcome.changed,
        "already_matched": outcome.already_matched,
        "previous_tmdb_id": outcome.previous_tmdb_id,
        "episodes": {
            "total": outcome.episodes_total,
            "renamed": outcome.episodes_renamed,
            "created": outcome.episodes_created,
            "failed": outcome.episodes_failed,
        },
        "warning": outcome.warning,
        "reason": outcome.failure.map(MatchFailure::as_str),
        "error": outcome.error,
    })
}

#[derive(serde::Serialize)]
struct SourceRow {
    id: String,
    label: &'static str,
    detail: String,
    quality: String,
    protocol: &'static str,
    playable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    season: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    episode: Option<u16>,
}

async fn title_sources(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let title = state
        .store
        .get_title(&id)
        .map_err(internal)?
        .ok_or_else(|| ApiError::not_found("title not found"))?;
    // Linked rows come straight from SQLite for this title. Unlinked files
    // are matched by file name only when the library is small enough that a
    // scan is cheap, or when nothing is linked yet (the legacy "sc scan then
    // play by name" workflow); a large linked library never pays for it.
    let linked_files = state
        .store
        .library_files_for_title(&title.id)
        .map_err(internal)?;
    let needles = title_needles(&title);
    let mut files = linked_files;
    let named_scan_limit = 5_000usize;
    if files.is_empty()
        || state.store.library_file_count().map_err(internal)? <= named_scan_limit
    {
        let linked_paths: std::collections::HashSet<String> =
            files.iter().map(|file| file.path.clone()).collect();
        let all = state.store.list_library_files().map_err(internal)?;
        for file in all {
            if file.title_id.as_deref() == Some(id.as_str()) || linked_paths.contains(&file.path)
            {
                continue;
            }
            if file_matches_title(&file.path, &needles) {
                files.push(file);
            }
        }
    }
    let mut rows = Vec::new();
    for file in files {
        let name = Path::new(&file.path)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(&file.path);
        let source_id = format!("local:{}", stable_hash(&file.path));
        let playable =
            Path::new(&file.path).is_file() && video_content_type(Path::new(&file.path)).is_some();
        let described = describe_local_file(Path::new(&file.path), file.size_bytes);
        rows.push(SourceRow {
            id: source_id,
            label: "Local file",
            detail: format!("{} · {}", name, format_size(file.size_bytes)),
            quality: quality_label(name),
            protocol: "local",
            playable,
            season: described.as_ref().and_then(|file| file.season),
            episode: described.as_ref().and_then(|file| file.episode),
        });
    }
    let total = rows.len();
    let playable_count = rows.iter().filter(|row| row.playable).count();
    // Machine-readable companion to `hint`: clients must not parse English prose.
    // `library_empty` means no folder was scanned at all, `no_matching_files`
    // means the library has files but none of them belongs to this title, and
    // `files_missing` means linked rows exist yet their files are gone/unreadable.
    let code = if state.demo {
        "demo"
    } else if rows.is_empty() {
        if state.store.library_file_count().map_err(internal)? == 0 {
            "library_empty"
        } else {
            "no_matching_files"
        }
    } else if playable_count == 0 {
        "files_missing"
    } else {
        "ok"
    };
    let hint = if state.demo && !rows.is_empty() {
        "Demo entries are fictional and have no video files."
    } else if rows.is_empty() && code == "library_empty" {
        "No local candidates are linked to this title yet. Import metadata or run scan."
    } else if rows.is_empty() {
        "The library has no file that matches this title yet. Scan the folder with this video or check the file name."
    } else if playable_count == 0 {
        "Linked files are no longer available on disk. Reconnect the drive and run scan again."
    } else {
        ""
    };
    Ok(Json(json!({
        "items": rows,
        "hint": hint,
        "code": code,
        "total": total,
        "playable_count": playable_count,
    })))
}

#[derive(Debug, Deserialize)]
struct ScanInput {
    #[serde(default)]
    path: String,
    #[serde(default)]
    name: Option<String>,
    /// Explicit video files to import without walking folders (Android MediaStore).
    #[serde(default)]
    files: Vec<String>,
}

struct ScanCounts {
    scanned_files: usize,
    imported_titles: usize,
    imported_episodes: usize,
    existing_episodes: usize,
    linked_files: usize,
    added_files: usize,
    removed_files: usize,
    catalog_total: usize,
    title_ids: Vec<String>,
}

async fn library_scan(
    State(state): State<AppState>,
    payload: Result<Json<ScanInput>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let input = json_payload(payload)?;
    if state.demo {
        return Err(ApiError::bad_request(
            "demo mode is in-memory only; restart without --demo to scan real folders",
        ));
    }
    if !input.files.is_empty() {
        return import_explicit_files(&state, input).await;
    }
    let raw = input.path.trim();
    if raw.is_empty() || raw.len() > 4096 || raw.contains('\0') {
        return Err(ApiError::bad_request("folder path is empty or too long"));
    }
    // "D:" is drive-relative on Windows and would silently resolve to the
    // process working directory; refuse it (and bare roots) before canonicalizing.
    if is_bare_drive_or_root(raw) {
        return Err(ApiError::bad_request(
            "this folder is protected and cannot be scanned through the API (a whole drive cannot be a library root)",
        ));
    }
    let root = PathBuf::from(raw);
    let canonical = tokio::fs::canonicalize(&root).await.map_err(|error| {
        eprintln!("library scan: cannot resolve {}: {error}", root.display());
        ApiError::bad_request("folder is not readable")
    })?;
    let metadata = tokio::fs::metadata(&canonical).await.map_err(|error| {
        eprintln!(
            "library scan: cannot read metadata for {}: {error}",
            canonical.display()
        );
        ApiError::bad_request("folder is not readable")
    })?;
    if !metadata.is_dir() {
        return Err(ApiError::bad_request("path is not a folder"));
    }
    reject_protected_scan_root(&canonical)?;
    let _ = tokio::fs::read_dir(&canonical).await.map_err(|error| {
        eprintln!(
            "library scan: cannot open folder {}: {error}",
            canonical.display()
        );
        ApiError::bad_request("folder is not readable")
    })?;
    let name = input
        .name
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Local library".into());
    if name.len() > 120 {
        return Err(ApiError::bad_request("source name is too long"));
    }
    let store = Arc::clone(&state.store);
    let scan_root = canonical.clone();
    let counts = tokio::task::spawn_blocking(move || -> Result<ScanCounts, String> {
        let source = LocalLibrarySource::new("local-scan", name, vec![canonical])
            .map_err(|error| error.to_string())?;
        let files = source.scan().map_err(|error| error.to_string())?;
        let now = Utc::now();
        let mut counts =
            import_scanned_files(&store, &files, now).map_err(|error| error.to_string())?;
        counts.removed_files =
            prune_missing_files(&store, &scan_root).map_err(|error| error.to_string())?;
        Ok(counts)
    })
    .await
    .map_err(internal)?
    .map_err(internal)?;
    finish_library_scan(&state, counts).await
}

/// Imports explicit video files without opening any folder. The Android app
/// finds videos through MediaStore and sends their paths here: scoped storage
/// may refuse directory listing while still allowing media files to be read
/// with the permission granted to the app.
async fn import_explicit_files(state: &AppState, input: ScanInput) -> ApiResult<Json<Value>> {
    const MAX_FILES: usize = 20_000;
    if input.files.len() > MAX_FILES {
        return Err(ApiError::bad_request("too many files in one scan"));
    }
    let store = Arc::clone(&state.store);
    let counts = tokio::task::spawn_blocking(move || -> Result<ScanCounts, String> {
        let mut files = Vec::new();
        for raw in input.files {
            let raw = raw.trim();
            if raw.is_empty() || raw.len() > 4096 || raw.contains('\0') {
                continue;
            }
            let path = PathBuf::from(raw);
            let Ok(metadata) = std::fs::metadata(&path) else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            if let Some(file) = describe_local_file(&path, metadata.len()) {
                files.push(file);
            }
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        files.dedup_by(|a, b| a.path == b.path);
        let now = Utc::now();
        import_scanned_files(&store, &files, now).map_err(|error| error.to_string())
    })
    .await
    .map_err(internal)?
    .map_err(internal)?;
    finish_library_scan(state, counts).await
}

async fn finish_library_scan(state: &AppState, counts: ScanCounts) -> ApiResult<Json<Value>> {
    let language = state.enrichment_language();
    let service = state.catalog_service();
    let report = service
        .enrich_scanned_titles(&counts.title_ids, language)
        .await;
    // Any newly imported/removed file changes the catalog listing even when
    // metadata enrichment did not mutate anything; drop the in-memory catalog
    // cache immediately so the next /api/catalog|bootstrap request sees it.
    if report.any_mutated()
        || counts.imported_titles > 0
        || counts.added_files > 0
        || counts.removed_files > 0
    {
        state.titles_changed();
    }
    let metadata = metadata_report_json(state, &report);
    Ok(Json(json!({
        "ok": true,
        "scanned_files": counts.scanned_files,
        "imported_titles": counts.imported_titles,
        "imported_episodes": counts.imported_episodes,
        "existing_episodes": counts.existing_episodes,
        "linked_files": counts.linked_files,
        "added_files": counts.added_files,
        "removed_files": counts.removed_files,
        "catalog_total": counts.catalog_total,
        "metadata": metadata,
    })))
}

/// Enriches every stored title that has no provider ids yet (strict matching:
/// normalized title + year ±1 + kind, local values always win). Already
/// matched titles are reported as `skipped` and never overwritten; a re-run is
/// therefore idempotent. Works without a provider: returns `available:false`.
async fn library_metadata_refresh(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    if state.demo {
        return Err(ApiError::bad_request(
            "demo mode is in-memory only; metadata refresh is unavailable in demo mode",
        ));
    }
    let titles = state.store.list_all_titles().map_err(internal)?;
    let title_ids: Vec<String> = titles.into_iter().map(|title| title.id).collect();
    let language = state.enrichment_language();
    let report = state
        .catalog_service()
        .enrich_scanned_titles(&title_ids, language)
        .await;
    if report.any_mutated() {
        state.titles_changed();
    }
    let metadata = metadata_report_json(&state, &report);
    Ok(Json(json!({ "ok": true, "metadata": metadata })))
}

/// `C:`, `C:\`, `C:/` style roots that name a whole drive rather than a folder
/// inside it. On Windows `canonicalize("C:")` would otherwise resolve to the
/// process's current directory on that drive.
fn is_bare_drive_or_root(raw: &str) -> bool {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    let drive_only = bytes.len() == 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':';
    let drive_root = bytes.len() == 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    drive_only || drive_root
}

/// Folders the HTTP scan endpoint must never index, even on explicit request:
/// OS/system trees and application data hold foreign media (sample clips,
/// camera rolls, app assets) that would leak into the private cinema catalog.
/// The check is purely lexical on the canonical path and case-insensitive so it
/// also holds for differently-cased input; the desktop UI / CLI remains free to
/// scan any user folder deliberately.
fn reject_protected_scan_root(canonical: &Path) -> ApiResult<()> {
    let protected = protected_scan_reason(canonical);
    if let Some(reason) = protected {
        return Err(ApiError::bad_request(format!(
            "this folder is protected and cannot be scanned through the API ({reason})"
        )));
    }
    Ok(())
}

fn protected_scan_reason(canonical: &Path) -> Option<&'static str> {
    let lowered = canonical.to_string_lossy().replace('/', "\\").to_lowercase();
    let trimmed = lowered.trim_end_matches('\\');
    let stripped = trimmed
        .strip_prefix("\\\\?\\")
        .or_else(|| trimmed.strip_prefix("\\\\.\\"))
        .unwrap_or(trimmed);
    if stripped.starts_with("\\\\") {
        return Some("network locations are not scanned through the API");
    }
    let (_drive, rest) = stripped.split_once(':')?;
    let parts: Vec<&str> = rest
        .split('\\')
        .filter(|segment| !segment.is_empty())
        .collect();
    if parts.is_empty() {
        return Some("a whole drive cannot be a library root");
    }
    // System and application trees are protected wherever they appear
    // (nested junctions/symlinks included), not only at the drive root.
    let anywhere = [
        "windows",
        "system volume information",
        "$recycle.bin",
        "recovery",
        "perflogs",
        "boot",
        "config.msi",
        "msocache",
        "program files",
        "program files (x86)",
        "programdata",
        "appdata",
        "application data",
        "node_modules",
        "$windows.~bt",
        "$windows.~ws",
        "windows.old",
    ];
    if let Some(hit) = parts.iter().copied().find(|part| anywhere.contains(part)) {
        return Some(match hit {
            "windows" | "program files" | "program files (x86)" | "programdata" | "perflogs"
            | "recovery" | "system volume information" | "$recycle.bin" | "boot"
            | "config.msi" | "msocache" | "$windows.~bt" | "$windows.~ws" | "windows.old" => {
                "operating-system folders are protected"
            }
            _ => "application data is protected",
        });
    }
    // A user profile itself ("c:\users\alice") would pull in AppData and
    // hidden caches; media subfolders such as Videos or Downloads stay allowed.
    if parts.len() == 2 && parts[0] == "users" {
        return Some("a whole user profile cannot be a library root");
    }
    None
}

fn library_title_id(file: &sc_sources::LocalMediaFile) -> String {
    let normalized = file
        .title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    let year = file
        .year
        .filter(|year| (1888..=2200).contains(year))
        .map(|year| year.to_string())
        .unwrap_or_default();
    format!(
        "local-title:{}",
        stable_hash(&format!("{}|{normalized}|{year}", file.kind.as_str()))
    )
}

fn import_scanned_files(
    store: &Store,
    files: &[sc_sources::LocalMediaFile],
    now: chrono::DateTime<Utc>,
) -> Result<ScanCounts, sc_store::StoreError> {
    use std::collections::BTreeMap;

    struct Group {
        title: Title,
        episodes: BTreeMap<(u16, u16), sc_core::Episode>,
        max_season: u16,
    }

    let mut groups: BTreeMap<String, Group> = BTreeMap::new();
    for file in files {
        let title_id = library_title_id(file);
        let valid_year = file.year.filter(|year| (1888..=2200).contains(year));
        let group = groups.entry(title_id.clone()).or_insert_with(|| Group {
            title: Title {
                id: title_id.clone(),
                kind: file.kind,
                // Keep the filename in the slot matching its script so the
                // other language stays open for provider enrichment.
                title: sc_metadata::nfo::localized(file.title.clone()),
                original_title: None,
                year: valid_year,
                end_year: None,
                rating: None,
                genres: Vec::new(),
                runtime_minutes: None,
                seasons_count: (file.kind == MediaKind::Series).then_some(1),
                synopsis: None,
                directors: Vec::new(),
                cast: Vec::new(),
                artwork: Artwork::default(),
                external_ids: ExternalIds::default(),
            },
            episodes: BTreeMap::new(),
            max_season: 1,
        });
        if file.kind == MediaKind::Series {
            if let (Some(season), Some(episode)) = (file.season, file.episode) {
                if season > 0 && episode > 0 {
                    let episode_id = format!("{title_id}:s{season:02}e{episode:02}");
                    group.max_season = group.max_season.max(season);
                    group.episodes.insert(
                        (season, episode),
                        sc_core::Episode {
                            id: episode_id,
                            title_id: title_id.clone(),
                            season,
                            episode,
                            title: LocalizedText::both(
                                format!("Серия {episode:02}"),
                                format!("Episode {episode:02}"),
                            ),
                            synopsis: None,
                            runtime_minutes: None,
                            air_date: None,
                            still: None,
                        },
                    );
                }
            }
        }
    }

    // Counters describe what this scan actually changed. A re-scan of the same
    // folder reports new_titles/new_episodes = 0 instead of pretending every
    // group and episode was imported again; `skipped_existing_*` keeps the
    // totals visible for diagnostics.
    let mut imported_titles = 0usize;
    let mut imported_episodes = 0usize;
    let mut existing_episodes = 0usize;
    let mut title_ids = Vec::with_capacity(groups.len());
    for group in groups.values_mut() {
        if group.title.kind == MediaKind::Series {
            group.title.seasons_count = Some(group.max_season.max(1));
        }
        group.title.validate()?;
        // A re-scan must never wipe enrichment (poster, synopsis, genres,
        // external ids) or replace a real episode title with the placeholder.
        let title = match store.get_title(&group.title.id)? {
            Some(existing) => merge_scanned_title(&existing, &group.title),
            None => {
                imported_titles += 1;
                group.title.clone()
            }
        };
        title.validate()?;
        store.upsert_title(&title)?;
        title_ids.push(title.id);
        for episode in group.episodes.values() {
            episode.validate()?;
            if store.get_episode(&episode.id)?.is_none() {
                store.upsert_episode(episode)?;
                imported_episodes += 1;
            } else {
                existing_episodes += 1;
            }
        }
    }

    let mut added_files = 0usize;
    let mut linked_files = 0usize;
    for file in files {
        let path = file.path.to_string_lossy().into_owned();
        if store.upsert_library_file(&LibraryFile {
            path,
            title_id: Some(library_title_id(file)),
            kind: file.kind,
            size_bytes: file.size_bytes,
            added_at: now,
            checked_at: now,
        })? {
            added_files += 1;
        }
        linked_files += 1;
    }

    let catalog_total = store.list_titles(&CatalogQuery::default(), 1)?.total;
    Ok(ScanCounts {
        scanned_files: files.len(),
        imported_titles,
        imported_episodes,
        existing_episodes,
        linked_files,
        added_files,
        removed_files: 0,
        catalog_total,
        title_ids,
    })
}

/// Drops index rows for files that disappeared from a scanned root, so a
/// moved/renamed/deleted video stops being offered as an (unplayable) source.
/// Only rows strictly inside `root` are touched; other libraries stay intact.
/// Returns the number of removed rows.
fn prune_missing_files(store: &Store, root: &Path) -> Result<usize, sc_store::StoreError> {
    let canonical_root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let canonical_key = canonical_root.to_string_lossy().to_lowercase();
    let mut removed = 0usize;
    for file in store.list_library_files()? {
        let path = Path::new(&file.path);
        let parent = path.parent().unwrap_or_else(|| Path::new(""));
        let canonical_parent = std::fs::canonicalize(parent)
            .map(|dir| dir.to_string_lossy().to_lowercase())
            .unwrap_or_else(|_| parent.to_string_lossy().to_lowercase());
        let inside = canonical_parent == canonical_key
            || canonical_parent.starts_with(&format!("{canonical_key}\\"));
        if inside && !path.is_file() && store.remove_library_file(&file.path)? {
            removed += 1;
        }
    }
    Ok(removed)
}

fn keep_nonblank(existing: Option<&str>, incoming: Option<&str>) -> Option<String> {
    existing
        .filter(|value| !value.trim().is_empty())
        .or_else(|| incoming.filter(|value| !value.trim().is_empty()))
        .map(str::to_owned)
}

/// Merge freshly scanned local facts into an existing stored title. Every
/// existing non-empty value wins; local scan data only fills blanks and grows
/// the observed season count.
fn merge_scanned_title(existing: &Title, scanned: &Title) -> Title {
    let mut merged = existing.clone();
    merged.title.ru = keep_nonblank(existing.title.ru.as_deref(), scanned.title.ru.as_deref());
    merged.title.en = keep_nonblank(existing.title.en.as_deref(), scanned.title.en.as_deref());
    merged.original_title = keep_nonblank(
        existing.original_title.as_deref(),
        scanned.original_title.as_deref(),
    );
    merged.year = existing.year.or(scanned.year);
    merged.end_year = existing.end_year.or(scanned.end_year);
    if existing.genres.is_empty() {
        merged.genres = scanned.genres.clone();
    }
    if existing
        .synopsis
        .as_ref()
        .map_or(true, LocalizedText::is_empty)
    {
        merged.synopsis = scanned.synopsis.clone().filter(|text| !text.is_empty());
    }
    merged.runtime_minutes = existing.runtime_minutes.or(scanned.runtime_minutes);
    if merged.kind == MediaKind::Series {
        merged.seasons_count = Some(
            existing
                .seasons_count
                .unwrap_or(0)
                .max(scanned.seasons_count.unwrap_or(0))
                .max(1),
        );
    }
    merged
}

async fn play_media(
    State(state): State<AppState>,
    UrlPath(source_id): UrlPath<String>,
    headers: HeaderMap,
) -> Response {
    let path = match resolve_source_path(&state, &source_id) {
        Ok(path) => path,
        Err(error) => return error.into_response(),
    };
    let Some(content_type) = video_content_type(&path) else {
        return ApiError::bad_request("file type is not a supported video").into_response();
    };
    let metadata = match tokio::fs::metadata(&path).await {
        Ok(metadata) if metadata.is_file() => metadata,
        _ => return ApiError::not_found("video file is no longer available").into_response(),
    };
    let total = metadata.len();
    let range = headers
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(|value| parse_range(value, total))
        .unwrap_or(RangeRequest::Full);
    let (status, start, end) = match range {
        RangeRequest::Full => (StatusCode::OK, 0, total.saturating_sub(1)),
        RangeRequest::Partial(start, end) => (StatusCode::PARTIAL_CONTENT, start, end),
        RangeRequest::Unsatisfiable => {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_LENGTH, "0")
                .body(Body::empty())
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
        }
    };
    let length = if total == 0 { 0 } else { end - start + 1 };
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::CACHE_CONTROL, "private, max-age=0");
    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{end}/{total}"),
        );
    }
    if length == 0 {
        return builder
            .body(Body::empty())
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
    }
    let mut file = match tokio::fs::File::open(&path).await {
        Ok(file) => file,
        Err(_) => return ApiError::not_found("video file is no longer available").into_response(),
    };
    if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return internal("could not seek video file").into_response();
    }
    let stream = ReaderStream::new(file.take(length));
    builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub(crate) fn resolve_source_path(state: &AppState, source_id: &str) -> Result<PathBuf, ApiError> {
    if state.demo {
        return Err(ApiError::not_found("demo entries have no video files"));
    }
    // SQL resolves the opaque id to at most one row; the whole library index
    // is never loaded just to start or seek a video.
    let Some(file) = state
        .store
        .find_library_file_by_source_id(source_id)
        .map_err(internal)?
    else {
        return Err(ApiError::not_found("media source not found"));
    };
    Ok(PathBuf::from(file.path))
}

/// Result of reading one sidecar track from disk.
enum TrackRead {
    /// Converted WebVTT, ready for `<track>`.
    Vtt {
        vtt: Arc<String>,
        cues: usize,
        format: &'static str,
        /// True when served from the in-process parse cache.
        cached: bool,
    },
    /// The sidecar exists but cannot be used (malformed, too large, unreadable).
    Broken { reason: String },
    /// No sidecar with the requested id belongs to the video.
    Missing,
}

/// Process-wide cache of parsed sidecar tracks keyed by track id. Every lookup
/// compares the cached (mtime, length) with the file on disk, so an edited or
/// replaced subtitle is re-read on the next request while seeks/refreshes keep
/// hitting memory instead of re-reading and re-parsing the same SRT/ASS.
struct SubtitleCacheEntry {
    mtime_nanos: u128,
    len: u64,
    read: CachedTrack,
}

enum CachedTrack {
    Vtt { vtt: Arc<String>, cues: usize, format: &'static str },
    Broken { reason: String },
}

/// Cheap fingerprint of a sidecar: (stored path, modified time, byte length).
fn sidecar_stamp(path: &Path) -> Option<(u128, u64)> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let mtime = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    Some((mtime, metadata.len()))
}

fn read_sidecar_cached(
    cache: &Mutex<HashMap<String, SubtitleCacheEntry>>,
    sidecar: &sc_subtitles::SubtitleSidecar,
    track_id: &str,
) -> TrackRead {
    let Some((mtime_nanos, len)) = sidecar_stamp(&sidecar.path) else {
        return TrackRead::Broken {
            reason: "subtitle file is no longer readable".into(),
        };
    };
    if let Ok(guard) = cache.lock() {
        if let Some(entry) = guard.get(track_id) {
            if entry.mtime_nanos == mtime_nanos && entry.len == len {
                let cached = match &entry.read {
                    CachedTrack::Vtt { vtt, cues, format } => TrackRead::Vtt {
                        vtt: Arc::clone(vtt),
                        cues: *cues,
                        format,
                        cached: true,
                    },
                    CachedTrack::Broken { reason } => TrackRead::Broken {
                        reason: reason.clone(),
                    },
                };
                return cached;
            }
        }
    }
    if len > sc_subtitles::parser::MAX_SUBTITLE_FILE_BYTES {
        let reason = format!("subtitle file is too large ({len} bytes)");
        remember_track(cache, track_id, mtime_nanos, len, CachedTrack::Broken { reason: reason.clone() });
        return TrackRead::Broken { reason };
    }
    match parse_sidecar(sidecar) {
        Ok(document) => {
            let format = document.format.as_str();
            let cues = document.cues.len();
            let vtt = Arc::new(to_vtt(&document.cues));
            remember_track(
                cache,
                track_id,
                mtime_nanos,
                len,
                CachedTrack::Vtt { vtt: Arc::clone(&vtt), cues, format },
            );
            TrackRead::Vtt { vtt, cues, format, cached: false }
        }
        Err(error) => {
            let reason = error.to_string();
            remember_track(cache, track_id, mtime_nanos, len, CachedTrack::Broken { reason: reason.clone() });
            TrackRead::Broken { reason }
        }
    }
}

fn remember_track(
    cache: &Mutex<HashMap<String, SubtitleCacheEntry>>,
    track_id: &str,
    mtime_nanos: u128,
    len: u64,
    read: CachedTrack,
) {
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 256 {
            guard.clear();
        }
        guard.insert(
            track_id.to_owned(),
            SubtitleCacheEntry { mtime_nanos, len, read },
        );
    }
}

/// Lists sidecar tracks next to the video. Each sidecar is validated once
/// (cheaply: size + parse, cached by mtime/len) so a broken or oversized file
/// cannot break the playable ones: it is listed with `ok:false` and a readable
/// `error`, while valid tracks keep `ok:true` and their cue count.
async fn play_subtitles(
    State(state): State<AppState>,
    UrlPath(source_id): UrlPath<String>,
    headers: HeaderMap,
) -> ApiResult<Json<Value>> {
    let path = resolve_source_path(&state, &source_id)?;
    let cache = state.subtitle_cache.clone();
    let include_broken = !headers
        .get("x-kadr-skip-broken-subtitles")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value == "1");
    // For a file linked to a catalog title, subtitle downloads cached earlier
    // (OpenSubtitles or any other provider through SubtitleCache) are listed
    // too, so they stay available offline after the first download.
    let cached_rows: Vec<sc_store::CachedSubtitle> = if state.demo {
        Vec::new()
    } else {
        state
            .store
            .find_library_file_by_source_id(&source_id)
            .map_err(internal)?
            .and_then(|file| file.title_id)
            .map(|title_id| state.store.subtitles_for_title(&title_id).map_err(internal))
            .transpose()?
            .unwrap_or_default()
    };
    let outcome = tokio::task::spawn_blocking(move || -> Result<(Vec<Value>, usize, Vec<Value>), String> {
        let sidecars = find_sidecars(&path).map_err(|error| error.to_string())?;
        let mut items = Vec::new();
        let mut skipped = Vec::new();
        for cached in cached_rows {
            // Never trust the index blindly: a vanished or edited cache file is skipped.
            let Ok(bytes) = std::fs::read(&cached.path) else {
                continue;
            };
            let format = SubtitleFormat::from_extension(&cached.format);
            let Ok(document) = parse_subtitle_bytes(&bytes, format) else {
                skipped.push(json!({
                    "id": format!("cached:{}", cached.content_hash),
                    "language": cached.language,
                    "reason": "cached subtitle file can no longer be parsed",
                }));
                continue;
            };
            let track_id = format!("cached:{}", cached.content_hash);
            let cached_sdh = cached.provider.to_ascii_lowercase().contains("sdh");
            let mut cached_label = format!("{} · {}", cached.language.to_ascii_uppercase(), cached.provider);
            if cached_sdh && !cached_label.to_ascii_uppercase().contains("SDH") {
                cached_label.push_str(" · SDH");
            }
            let cached_type = subtitles_api::cached_track_type(&cached_label);
            items.push(json!({
                "id": track_id,
                "language": cached.language,
                "label": cached_label,
                "format": document.format.as_str(),
                "forced": false,
                "sdh": cached_sdh,
                "type": cached_type.as_str(),
                "ok": true,
                "cues": document.cues.len(),
                "cached": true,
                "source": "cache",
                "provider": cached.provider,
            }));
        }
        for sidecar in sidecars {
            let track_id = format!("local-sub:{}", stable_hash(&sidecar.path.to_string_lossy()));
            let language = sidecar.language.clone();
            let mut label = language
                .as_deref()
                .map(|code| code.to_ascii_uppercase())
                .unwrap_or_else(|| "Unknown".into());
            if sidecar.forced {
                label.push_str(" · forced");
            }
            // task-69: semantic track type (subtitles / captions=SDH·CC / descriptions=AD).
            // The label keeps its historical format; the UI renders the badge from `type`.
            if sidecar.sdh && sidecar.r#type == sc_subtitles::SubtitleType::Captions {
                label.push_str(" · SDH");
            } else if let Some(badge) = sidecar.r#type.badge(false) {
                if badge != "SDH" {
                    label.push_str(&format!(" · {badge}"));
                }
            }
            let mut item = json!({
                "id": track_id,
                "language": language,
                "label": label,
                "format": sidecar.format.as_str(),
                "forced": sidecar.forced,
                "sdh": sidecar.sdh,
                "type": sidecar.r#type.as_str(),
            });
            match read_sidecar_cached(&cache, &sidecar, &track_id) {
                TrackRead::Vtt { cues, format, cached, .. } => {
                    item["ok"] = json!(true);
                    item["cues"] = json!(cues);
                    item["format"] = json!(format);
                    item["cached"] = json!(cached);
                    items.push(item);
                }
                TrackRead::Broken { reason } => {
                    skipped.push(json!({ "id": track_id, "language": language, "reason": reason }));
                    if include_broken {
                        item["ok"] = json!(false);
                        item["error"] = json!(reason);
                        items.push(item);
                    }
                }
                TrackRead::Missing => {}
            }
        }
        let playable = items.iter().filter(|item| item["ok"] == json!(true)).count();
        Ok((items, playable, skipped))
    })
    .await
    .map_err(internal)?
    .map_err(ApiError::bad_request)?;
    let (items, playable, skipped) = outcome;
    Ok(Json(json!({
        "items": items,
        "playable_count": playable,
        "skipped": skipped,
        "source_id": source_id,
    })))
}

async fn play_subtitle_track(
    State(state): State<AppState>,
    UrlPath((source_id, track_id)): UrlPath<(String, String)>,
) -> Response {
    if let Some(hash) = track_id.strip_prefix("cached:") {
        return cached_subtitle_track_response(&state, &source_id, hash).await;
    }
    let path = match resolve_source_path(&state, &source_id) {
        Ok(path) => path,
        Err(error) => return error.into_response(),
    };
    let cache = state.subtitle_cache.clone();
    let lookup_id = track_id.clone();
    let outcome = tokio::task::spawn_blocking(move || -> Result<TrackRead, ApiError> {
        let sidecars = find_sidecars(&path).map_err(internal)?;
        let Some(sidecar) = sidecars.into_iter().find(|sidecar| {
            format!("local-sub:{}", stable_hash(&sidecar.path.to_string_lossy())) == lookup_id
        }) else {
            return Ok(TrackRead::Missing);
        };
        Ok(read_sidecar_cached(&cache, &sidecar, &lookup_id))
    })
    .await;
    let read = match outcome {
        Ok(Ok(read)) => read,
        Ok(Err(error)) => return error.into_response(),
        Err(error) => return internal(error).into_response(),
    };
    match read {
        TrackRead::Vtt { vtt, cached, .. } => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/vtt; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .header(
                "x-kadr-subtitle-cache",
                if cached { "hit" } else { "miss" },
            )
            .body(Body::from(vtt.as_str().to_owned()))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        TrackRead::Missing => ApiError::not_found("subtitle track not found").into_response(),
        TrackRead::Broken { reason } => ApiError {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            message: format!("subtitle track is broken: {reason}"),
        }
        .into_response(),
    }
}

/// Serves a previously downloaded subtitle from the on-disk cache as WebVTT.
/// Only tracks that belong to the same catalog title as the requested source
/// are reachable through a given `source_id` (no arbitrary cache hash access).
async fn cached_subtitle_track_response(state: &AppState, source_id: &str, hash: &str) -> Response {
    if state.demo {
        return ApiError::not_found("cached subtitle not found").into_response();
    }
    if hash.len() < 8 || !hash.chars().all(|c| c.is_ascii_alphanumeric()) {
        return ApiError::not_found("cached subtitle not found").into_response();
    }
    let associated_title = state
        .store
        .find_library_file_by_source_id(source_id)
        .ok()
        .flatten()
        .and_then(|file| file.title_id);
    let looks_like_cache_key = hash.len() == 32 && hash.chars().all(|c| c.is_ascii_hexdigit());
    if !looks_like_cache_key {
        return ApiError::not_found("cached subtitle not found").into_response();
    }
    let Some(title_id) = associated_title else {
        return ApiError::not_found("cached subtitle not found").into_response();
    };
    let rows = match state.store.subtitles_for_title(&title_id) {
        Ok(rows) => rows,
        Err(error) => return internal(error).into_response(),
    };
    let Some(row) = rows.into_iter().find(|row| row.content_hash == hash) else {
        return ApiError::not_found("cached subtitle not found").into_response();
    };
    let result = tokio::task::spawn_blocking(move || -> Result<Option<(String, &'static str)>, String> {
        let bytes = match std::fs::read(&row.path) {
            Ok(bytes) => bytes,
            Err(_) => return Ok(None),
        };
        let format = SubtitleFormat::from_extension(&row.format);
        match parse_subtitle_bytes(&bytes, format) {
            Ok(document) => Ok(Some((to_vtt(&document.cues), document.format.as_str()))),
            Err(error) => Err(error.to_string()),
        }
    })
    .await;
    match result {
        Ok(Ok(Some((vtt, format)))) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/vtt; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-store")
            .header("x-kadr-subtitle-source", format)
            .header("x-kadr-subtitle-cache", "hit")
            .body(Body::from(vtt))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        Ok(Ok(None)) => ApiError::not_found("cached subtitle file is no longer on disk").into_response(),
        Ok(Err(reason)) => ApiError {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            message: format!("cached subtitle is broken: {reason}"),
        }
        .into_response(),
        Err(error) => internal(error).into_response(),
    }
}

fn subtitle_provider_reason(error: &sc_subtitles::SubtitleError) -> &'static str {
    use sc_subtitles::SubtitleError as E;
    match error {
        E::Unauthorized => "invalid_credential",
        E::RateLimited => "rate_limited",
        E::Network(_) => "provider_unreachable",
        E::NotFound => "not_found",
        E::Malformed(_) | E::UnsupportedFormat(_) | E::Policy(_) | E::Provider(_) => "provider_error",
        E::Config(_) => "invalid_credential",
        E::Io(_) | E::Store(_) => "internal_error",
    }
}

#[derive(Debug, Deserialize, Default)]
struct SubtitleSearchParams {
    /// Language list, comma separated: `ru,en`. Empty = `ru` (UI default).
    lang: Option<String>,
    /// Optional custom query (e.g. the original English title) instead of the local title.
    query: Option<String>,
    /// Optional episode selector for series: 1-based season/episode numbers.
    season: Option<u16>,
    episode: Option<u16>,
    /// 1..=50, default 15.
    limit: Option<usize>,
}

fn parse_subtitle_languages(raw: Option<&str>) -> Result<Vec<String>, ApiError> {
    let raw = raw.map(str::trim).filter(|value| !value.is_empty());
    let mut languages: Vec<String> = Vec::new();
    for token in raw.unwrap_or("ru").split(',').map(str::trim) {
        if token.is_empty() {
            continue;
        }
        let lower = token.to_ascii_lowercase();
        if lower.len() > 8
            || !lower
                .chars()
                .all(|c| c.is_ascii_alphabetic() || c == '-' || c == '_')
        {
            return Err(ApiError::bad_request(format!(
                "invalid subtitle language '{token}' (use ISO codes like ru,en)"
            )));
        }
        if !languages.contains(&lower) {
            languages.push(lower);
        }
    }
    if languages.is_empty() || languages.len() > 6 {
        return Err(ApiError::bad_request(
            "provide between 1 and 6 comma-separated subtitle languages",
        ));
    }
    Ok(languages)
}

/// Builds the provider query for the source's catalog title/episode. Returns
/// the query plus the local title id (for cache attribution).
fn subtitle_search_query(
    state: &AppState,
    file: &LibraryFile,
    params: &SubtitleSearchParams,
) -> Result<(SubtitleSearchQuery, Option<String>), ApiError> {
    let languages = parse_subtitle_languages(params.lang.as_deref())?;
    let path = Path::new(&file.path);
    let described = describe_local_file(path, file.size_bytes);
    let title = file
        .title_id
        .as_deref()
        .and_then(|id| state.store.get_title(id).ok().flatten());
    let query_text = match params.query.as_deref().map(str::trim).filter(|q| !q.is_empty()) {
        Some(custom) if custom.chars().count() <= 200 && !custom.chars().any(char::is_control) => {
            custom.to_owned()
        }
        Some(_) => {
            return Err(ApiError::bad_request(
                "query must be up to 200 characters without control characters",
            ))
        }
        None => title
            .as_ref()
            .and_then(|title| {
                title
                    .title
                    .en
                    .as_deref()
                    .or(title.original_title.as_deref())
                    .or(title.title.ru.as_deref())
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned)
            })
            .or_else(|| described.as_ref().map(|info| info.title.clone()))
            .unwrap_or_else(|| {
                path.file_stem()
                    .and_then(|stem| stem.to_str())
                    .unwrap_or("movie")
                    .to_owned()
            }),
    };
    let mut query = SubtitleSearchQuery::new(query_text);
    query.languages = languages;
    query.year = title.as_ref().and_then(|title| title.year).or_else(|| described.as_ref().and_then(|info| info.year));
    query.imdb_id = title
        .as_ref()
        .and_then(|title| title.external_ids.imdb.clone())
        .filter(|imdb| !imdb.trim().is_empty());
    let kind_series = title
        .as_ref()
        .map(|title| title.kind == MediaKind::Series)
        .unwrap_or_else(|| described.as_ref().is_some_and(|info| info.kind == MediaKind::Series));
    if let (Some(season), Some(episode)) = (params.season, params.episode) {
        if !kind_series {
            return Err(ApiError::bad_request(
                "season/episode are only valid for a series file",
            ));
        }
        if season == 0 || episode == 0 || episode > 999 {
            return Err(ApiError::bad_request(
                "season and episode must be positive numbers",
            ));
        }
        query.season = Some(season);
        query.episode = Some(episode);
    } else if let (Some(season), Some(episode)) = (
        described.as_ref().and_then(|info| info.season),
        described.as_ref().and_then(|info| info.episode),
    ) {
        query.season = Some(season);
        query.episode = Some(episode);
    }
    Ok((query, file.title_id.clone()))
}

fn subtitle_provider_unavailable(state: &AppState, provider_id: &str) -> Value {
    json!({
        "available": false,
        "provider": provider_id,
        "reason": if state.demo { "demo_mode" } else { "missing_credential" },
        "hint": "OpenSubtitles is optional: set SC_OPENSUBTITLES_KEY (and optionally SC_OPENSUBTITLES_USER / SC_OPENSUBTITLES_PASSWORD) before starting the server",
        "items": [],
    })
}

/// Searches OpenSubtitles for subtitles matching the video's catalog title.
/// Offline by default: without `SC_OPENSUBTITLES_KEY` it answers 200 with
/// `available:false, reason:"missing_credential"` and touches nothing.
async fn subtitles_search(
    State(state): State<AppState>,
    UrlPath(source_id): UrlPath<String>,
    params: Result<Query<SubtitleSearchParams>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let params = query_payload(params)?;
    let file = state
        .store
        .find_library_file_by_source_id(&source_id)
        .map_err(internal)?
        .ok_or_else(|| ApiError::not_found("media source not found"))?;
    let Some(client) = state.subtitles_remote.clone() else {
        return Ok(Json(subtitle_provider_unavailable(&state, "opensubtitles")));
    };
    let limit = params.limit.unwrap_or(15).clamp(1, 50);
    let (query, _title_id) = subtitle_search_query(&state, &file, &params)?;
    match client.search(&query).await {
        Ok(mut hits) => {
            hits.truncate(limit);
            let items: Vec<Value> = hits
                .iter()
                .map(|hit| {
                    json!({
                        "file_id": hit.file_id,
                        "file_name": hit.file_name,
                        "language": hit.language,
                        "release": hit.release,
                        "download_count": hit.download_count,
                        "hearing_impaired": hit.hearing_impaired,
                        "ai_translated": hit.ai_translated,
                        "machine_translated": hit.machine_translated,
                        "moviehash_match": hit.moviehash_match,
                    })
                })
                .collect();
            Ok(Json(json!({
                "available": true,
                "provider": "opensubtitles",
                "reason": Value::Null,
                "query": {
                    "q": query.query,
                    "languages": query.languages,
                    "year": query.year,
                    "imdb_id": query.imdb_id,
                    "season": query.season,
                    "episode": query.episode,
                },
                "items": items,
                "attribution": "Subtitles by OpenSubtitles (opensubtitles.com); per-file license/attribution is shown after download.",
            })))
        }
        Err(error) => Ok(Json(json!({
            "available": false,
            "provider": "opensubtitles",
            "reason": subtitle_provider_reason(&error),
            "message": error.to_string(),
            "items": [],
        }))),
    }
}

#[derive(Debug, Deserialize)]
struct SubtitleDownloadInput {
    file_id: u64,
    /// Expected language of the file (opensubtitles language code, e.g. `ru`); default `ru`.
    language: Option<String>,
    /// Season/episode the downloaded subtitle belongs to (for series); used only for the index row.
    season: Option<u16>,
    episode: Option<u16>,
    /// Optional: OpenSubtitles `hearing_impaired` flag of the chosen search hit
    /// (task-69). When true the cache row is stored with provider `opensubtitles-sdh`
    /// and listed as `type:"captions", sdh:true` (`RU · openSubtitles · SDH`).
    #[serde(default)]
    hearing_impaired: Option<bool>,
}

/// Downloads one OpenSubtitles file chosen by the user, validates it as a
/// real subtitle, stores it in the local `SubtitleCache` (file + index row
/// with provider attribution) and returns a playable track id. Requires
/// `SC_OPENSUBTITLES_KEY`; without it answers 503 JSON with a reason.
async fn subtitles_download(
    State(state): State<AppState>,
    UrlPath(source_id): UrlPath<String>,
    payload: Result<Json<SubtitleDownloadInput>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let input = json_payload(payload)?;
    let file = state
        .store
        .find_library_file_by_source_id(&source_id)
        .map_err(internal)?
        .ok_or_else(|| ApiError::not_found("media source not found"))?;
    let Some(client) = state.subtitles_remote.clone() else {
        return Err(ApiError {
            status: StatusCode::SERVICE_UNAVAILABLE,
            message: "OpenSubtitles is not configured: set SC_OPENSUBTITLES_KEY before starting the server".into(),
        });
    };
    if input.file_id == 0 {
        return Err(ApiError::bad_request("file_id must be a positive OpenSubtitles file id"));
    }
    let language = input
        .language
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("ru")
        .to_ascii_lowercase();
    if language.len() > 8
        || !language
            .chars()
            .all(|c| c.is_ascii_alphabetic() || c == '-' || c == '_')
    {
        return Err(ApiError::bad_request("invalid subtitle language code"));
    }
    let downloaded = match client.download(input.file_id).await {
        Ok(downloaded) => downloaded,
        Err(error) => {
            let reason = subtitle_provider_reason(&error);
            let status = match &error {
                sc_subtitles::SubtitleError::Unauthorized => StatusCode::FORBIDDEN,
                sc_subtitles::SubtitleError::RateLimited => StatusCode::TOO_MANY_REQUESTS,
                sc_subtitles::SubtitleError::NotFound => StatusCode::NOT_FOUND,
                sc_subtitles::SubtitleError::Network(_) => StatusCode::BAD_GATEWAY,
                sc_subtitles::SubtitleError::Provider(_) | sc_subtitles::SubtitleError::Policy(_) => {
                    StatusCode::UNPROCESSABLE_ENTITY
                }
                _ => StatusCode::BAD_GATEWAY,
            };
            return Err(ApiError {
                status,
                message: format!("openSubtitles download failed ({reason}): {error}"),
            });
        }
    };
    if downloaded.bytes.is_empty() {
        return Err(ApiError::bad_request("OpenSubtitles returned an empty subtitle file"));
    }
    // Validate before caching: a downloaded file that is not a usable subtitle
    // (HTML error page, unsupported binary, broken timings) is rejected with 422
    // and nothing is written to the cache.
    let hinted_format = downloaded
        .file_name
        .as_deref()
        .and_then(|name| Path::new(name).extension())
        .and_then(|ext| ext.to_str())
        .and_then(SubtitleFormat::from_extension);
    // The provider's file name extension is only a hint: some servers omit or
    // mislabel it. Try the hinted format first, then auto-detection; a file
    // that parses as neither is rejected with 422 and never cached.
    let document = match parse_subtitle_bytes(&downloaded.bytes, hinted_format) {
        Ok(document) => document,
        Err(first_error) => match parse_subtitle_bytes(&downloaded.bytes, None) {
            Ok(document) => document,
            Err(_) => {
                return Err(ApiError {
                    status: StatusCode::UNPROCESSABLE_ENTITY,
                    message: format!("OpenSubtitles returned a file that is not a valid subtitle: {first_error}"),
                });
            }
        },
    };
    // Cache the raw bytes with their real parsed format (the reader decodes and
    // converts to WebVTT), plus an index row with provider attribution.
    let cache = SubtitleCache::new(&state.subtitle_cache_dir);
    let cache_format = document.format;
    let cues = document.cues.len();
    let bytes = downloaded.bytes.clone();
    let title_id_owned = file.title_id.clone();
    let language_owned = language.clone();
    let store = Arc::clone(&state.store);
    // task-69: SDH/CC flag from the OpenSubtitles search hit, folded into the
    // provider column so the listing can classify cached tracks without a schema change.
    let provider = if input.hearing_impaired == Some(true) { "opensubtitles-sdh" } else { "opensubtitles" };
    let saved = match tokio::task::spawn_blocking(move || {
        cache.save(
            &store,
            NewCachedSubtitle {
                title_id: title_id_owned.as_deref(),
                language: &language_owned,
                format: cache_format,
                provider,
                license: None,
                attribution: Some("OpenSubtitles (opensubtitles.com)"),
                content: &bytes,
            },
            Utc::now(),
        )
    })
    .await
    {
        Ok(Ok(saved)) => saved,
        Ok(Err(error)) => return Err(internal(error)),
        Err(error) => return Err(internal(error)),
    };
    Ok(Json(json!({
        "ok": true,
        "provider": provider,
        "attribution": "Subtitles by OpenSubtitles (opensubtitles.com)",
        "content_hash": saved.content_hash,
        "language": saved.language,
        "format": saved.format,
        "cues": cues,
        "size_bytes": saved.size_bytes,
        "track_id": format!("cached:{}", saved.content_hash),
        "source_id": source_id,
        "file_name": downloaded.file_name,
        "season": input.season,
        "episode": input.episode,
    })))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RangeRequest {
    Full,
    Partial(u64, u64),
    Unsatisfiable,
}

fn parse_range(value: &str, total: u64) -> RangeRequest {
    let Some(spec) = value.trim().strip_prefix("bytes=") else {
        return RangeRequest::Full;
    };
    if spec.contains(',') {
        return RangeRequest::Full;
    }
    let Some((left, right)) = spec.split_once('-') else {
        return RangeRequest::Unsatisfiable;
    };
    if left.is_empty() {
        let Ok(suffix) = right.parse::<u64>() else {
            return RangeRequest::Unsatisfiable;
        };
        if suffix == 0 || total == 0 {
            return RangeRequest::Unsatisfiable;
        }
        return RangeRequest::Partial(total.saturating_sub(suffix), total - 1);
    }
    let Ok(start) = left.parse::<u64>() else {
        return RangeRequest::Unsatisfiable;
    };
    if start >= total {
        return RangeRequest::Unsatisfiable;
    }
    let end = if right.is_empty() {
        total - 1
    } else {
        match right.parse::<u64>() {
            Ok(end) => end.min(total - 1),
            Err(_) => return RangeRequest::Unsatisfiable,
        }
    };
    if end < start {
        return RangeRequest::Unsatisfiable;
    }
    RangeRequest::Partial(start, end)
}

fn video_content_type(path: &Path) -> Option<&'static str> {
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())?
        .to_ascii_lowercase();
    Some(match extension.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "ts" | "m2ts" => "video/mp2t",
        "ogv" => "video/ogg",
        "flv" => "video/x-flv",
        "wmv" => "video/x-ms-wmv",
        "mpg" | "mpeg" => "video/mpeg",
        "3gp" => "video/3gpp",
        _ => return None,
    })
}

async fn continue_watching(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let items: Vec<_> = state
        .store
        .continue_watching(20)
        .map_err(internal)?
        .into_iter()
        .filter(|item| item.title.is_some())
        .collect();
    Ok(Json(json!({ "items": items })))
}

#[derive(Debug, Deserialize)]
struct ProgressInput {
    title_id: String,
    /// Only used when restoring a backup (`POST /api/import`); the PUT path
    /// takes the item id from the URL and rejects a mismatching body value.
    #[serde(default)]
    item_id: Option<String>,
    #[serde(default)]
    episode_id: Option<String>,
    #[serde(default)]
    season: Option<u16>,
    #[serde(default)]
    episode: Option<u16>,
    position_secs: f64,
    duration_secs: f64,
    #[serde(default)]
    speed: Option<f32>,
    #[serde(default)]
    audio_track: Option<String>,
    #[serde(default)]
    subtitle_track: Option<String>,
    #[serde(default)]
    subtitle_offset_ms: Option<i32>,
}

async fn progress_put(
    State(state): State<AppState>,
    UrlPath(item_id): UrlPath<String>,
    payload: Result<Json<ProgressInput>, JsonRejection>,
) -> ApiResult<Json<WatchProgress>> {
    let input = json_payload(payload)?;
    apply_progress_input(&state, item_id, input).map(Json)
}

/// `POST /api/progress/{item_id}` — alias of PUT/PATCH. `navigator.sendBeacon`
/// can only send POST and labels a string body `text/plain;charset=UTF-8`, so
/// the JSON payload is parsed from the raw bytes regardless of the declared
/// content type. Same validation and response (`WatchProgress`) as PUT/PATCH.
async fn progress_post(
    State(state): State<AppState>,
    UrlPath(item_id): UrlPath<String>,
    body: Result<Bytes, BytesRejection>,
) -> ApiResult<Json<WatchProgress>> {
    let bytes = body.map_err(|rejection| ApiError {
        status: rejection.status(),
        message: rejection.body_text(),
    })?;
    let input: ProgressInput = serde_json::from_slice(&bytes).map_err(|error| {
        ApiError::bad_request(format!("invalid progress payload: {error}"))
    })?;
    apply_progress_input(&state, item_id, input).map(Json)
}

/// Shared by PUT, PATCH and POST: the URL is the target, an `item_id` in the
/// body (if present) must agree with it.
fn apply_progress_input(
    state: &AppState,
    item_id: String,
    input: ProgressInput,
) -> ApiResult<WatchProgress> {
    if let Some(body_item) = &input.item_id {
        if body_item != &item_id {
            return Err(ApiError::bad_request(
                "item_id in the body must equal the item_id in the URL",
            ));
        }
    }
    save_progress_input(state, item_id, input)
}

/// Validates and stores one progress record; shared by `PUT /api/progress/{id}`
/// and by `POST /api/import` (which restores a backup entry by entry).
fn save_progress_input(
    state: &AppState,
    item_id: String,
    input: ProgressInput,
) -> ApiResult<WatchProgress> {
    let title = state
        .store
        .get_title(&input.title_id)
        .map_err(internal)?
        .ok_or_else(|| ApiError::not_found("title not found"))?;
    let episodes = if title.kind == MediaKind::Series {
        state.store.list_episodes(&title.id).map_err(internal)?
    } else {
        Vec::new()
    };
    let audio_track = clean_optional_track(input.audio_track.clone(), "audio_track")?;
    let subtitle_track = clean_optional_track(input.subtitle_track.clone(), "subtitle_track")?;
    let subtitle_offset_ms = input.subtitle_offset_ms.unwrap_or(0);
    if !(-3_600_000..=3_600_000).contains(&subtitle_offset_ms) {
        return Err(ApiError::bad_request(
            "subtitle_offset_ms must be within -3600000..=3600000",
        ));
    }
    let mut progress = build_progress(item_id, input, Utc::now())?;
    validate_progress_target(&title, &episodes, &progress)?;
    progress.audio_track = audio_track;
    progress.subtitle_track = subtitle_track;
    progress.subtitle_offset_ms = subtitle_offset_ms;
    state.store.save_progress(&progress).map_err(store_error)?;
    Ok(progress)
}

fn clean_optional_track(value: Option<String>, field: &str) -> ApiResult<Option<String>> {
    match value {
        None => Ok(None),
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.len() > 120 || trimmed.chars().any(char::is_control) {
                return Err(ApiError::bad_request(format!(
                    "{field} must be at most 120 characters without control characters"
                )));
            }
            Ok((!trimmed.is_empty()).then(|| trimmed.to_owned()))
        }
    }
}

/// Rejects progress that does not point at something the catalog really has:
/// movies use their own title id, series only accept an existing episode with
/// a matching season and episode number. Accepting arbitrary ids (or invented
/// episode numbers) would poison "Continue watching" and per-episode progress.
fn validate_progress_target(
    title: &Title,
    episodes: &[sc_core::Episode],
    progress: &WatchProgress,
) -> ApiResult<()> {
    match (&progress.episode_id, progress.season, progress.episode) {
        (Some(episode_id), Some(season), Some(episode)) => {
            if title.kind != MediaKind::Series {
                return Err(ApiError::bad_request(
                    "episode progress is only valid for series titles",
                ));
            }
            let found = episodes.iter().any(|candidate| {
                &candidate.id == episode_id
                    && candidate.title_id == title.id
                    && candidate.season == season
                    && candidate.episode == episode
            });
            if !found {
                return Err(ApiError::bad_request(
                    "episode does not belong to this title",
                ));
            }
            Ok(())
        }
        (None, None, None) => {
            if title.kind != MediaKind::Movie {
                return Err(ApiError::bad_request(
                    "series progress requires an episode; provide episode_id, season and episode",
                ));
            }
            if progress.item_id != title.id {
                return Err(ApiError::bad_request(
                    "item_id must equal the title id for movie progress",
                ));
            }
            Ok(())
        }
        _ => Err(ApiError::bad_request(
            "episode_id, season and episode must be provided together",
        )),
    }
}

fn build_progress(
    item_id: String,
    input: ProgressInput,
    now: chrono::DateTime<Utc>,
) -> ApiResult<WatchProgress> {
    let mut progress = match (&input.episode_id, input.season, input.episode) {
        (Some(episode_id), Some(season), Some(episode)) => {
            if episode_id.trim().is_empty() || season == 0 || episode == 0 {
                return Err(ApiError::bad_request(
                    "episode_id, season and episode must be positive",
                ));
            }
            if episode_id != &item_id {
                return Err(ApiError::bad_request(
                    "item_id must equal episode_id for episode progress",
                ));
            }
            WatchProgress::for_episode(episode_id.clone(), input.title_id.clone(), season, episode)
        }
        (None, None, None) => WatchProgress::new(item_id.clone(), input.title_id.clone()),
        _ => {
            return Err(ApiError::bad_request(
                "episode_id, season and episode must be provided together",
            ));
        }
    };
    progress.item_id = item_id;
    if let Some(speed) = input.speed {
        if speed.is_finite() && speed > 0.0 {
            progress.speed = speed.clamp(0.25, 4.0);
        }
    }
    progress
        .record(input.position_secs, input.duration_secs, now)
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    progress
        .validate()
        .map_err(|error| ApiError::bad_request(error.to_string()))?;
    Ok(progress)
}

async fn progress_get(
    State(state): State<AppState>,
    UrlPath(item_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let progress = state.store.get_progress(&item_id).map_err(internal)?;
    Ok(Json(json!({ "progress": progress })))
}

async fn progress_delete(
    State(state): State<AppState>,
    UrlPath(item_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let cleared = state.store.clear_progress(&item_id).map_err(internal)?;
    Ok(Json(json!({ "cleared": cleared })))
}

async fn settings_get(State(state): State<AppState>) -> ApiResult<Json<AppSettings>> {
    Ok(Json(state.store.load_settings().map_err(internal)?))
}

async fn settings_put(
    State(state): State<AppState>,
    payload: Result<Json<SettingsPatch>, JsonRejection>,
) -> ApiResult<Json<AppSettings>> {
    let patch = json_payload(payload)?;
    let settings = state.store.patch_settings(patch).map_err(store_error)?;
    Ok(Json(settings))
}

/// `GET /api/progress` — every stored position (newest first), including rows
/// below the resume threshold and watched ones. The "Data" panel lists and
/// exports these; `/api/progress/continue` remains the curated Continue list.
async fn progress_list(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let items = state.store.all_progress().map_err(internal)?;
    Ok(Json(json!({ "items": items, "total": items.len() })))
}

/// `DELETE /api/progress` — forget every saved position (reset watch history).
/// Favorites, search history and settings are not touched.
async fn progress_clear_all(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let removed = state.store.clear_all_progress().map_err(internal)?;
    Ok(Json(json!({ "ok": true, "removed": removed })))
}

/// `DELETE /api/history` — alias of `DELETE /api/search/history`: clears the
/// stored search queries (what the user typed), not watch positions.
async fn watch_history_clear(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let cleared = state.store.recent_searches(50).map_err(internal)?.len();
    state.store.clear_search_history().map_err(internal)?;
    Ok(Json(json!({ "ok": true, "removed": cleared })))
}

#[derive(Debug, Deserialize, Default)]
struct DataResetInput {
    #[serde(default)]
    progress: bool,
    #[serde(default)]
    history: bool,
}

/// `POST /api/data/reset` with `{"progress": true, "history": true}` (both
/// default to false, so an empty body changes nothing). `progress` clears
/// watch positions, `history` clears the search history. Favorites and
/// settings are intentionally out of scope here (they have their own
/// endpoints: DELETE /api/favorites/{id}, PUT /api/settings).
async fn data_reset(
    State(state): State<AppState>,
    payload: Result<Json<DataResetInput>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let input = json_payload(payload)?;
    let mut removed_progress = 0usize;
    let mut removed_history = 0usize;
    if input.progress {
        removed_progress = state.store.clear_all_progress().map_err(internal)?;
    }
    if input.history {
        removed_history = state.store.recent_searches(50).map_err(internal)?.len();
        state.store.clear_search_history().map_err(internal)?;
    }
    Ok(Json(json!({
        "ok": true,
        "removed": { "progress": removed_progress, "history": removed_history },
    })))
}

/// Current backup format. v2 (task-60) adds `watchlist` and
/// `personal_ratings`; it is a strict superset of v1, and `POST /api/import`
/// still accepts v1 files that lack the new keys.
const EXPORT_SCHEMA: &str = "kadr.backup.v2";
/// Backup schemas accepted by `POST /api/import`.
const SUPPORTED_IMPORT_SCHEMAS: [&str; 2] = ["kadr.backup.v1", "kadr.backup.v2"];
/// Backups with thousands of progress rows are larger than the 64 KiB default
/// request limit; only `/api/import` accepts up to 2 MiB.
const BACKUP_BODY_LIMIT_BYTES: usize = 2 * 1024 * 1024;

fn backup_export_json(
    store: &Store,
    exported_at: chrono::DateTime<Utc>,
) -> Result<Value, ApiError> {
    let favorites: Vec<String> = store
        .favorites()
        .map_err(internal)?
        .into_iter()
        .map(|title| title.id)
        .collect();
    let progress = store.all_progress().map_err(internal)?;
    let settings = store.load_settings().map_err(internal)?;
    let history = store.recent_searches(50).map_err(internal)?;
    let watchlist = store.watchlist().map_err(internal)?;
    let personal_ratings = store.personal_ratings().map_err(internal)?;
    // v3 (task-63): collections + tags. Additive keys: older backups without
    // them still import; older readers simply ignore them.
    let collections = collections_api::export_fields(store)?;
    Ok(json!({
        "schema": EXPORT_SCHEMA,
        "app": "KADR",
        "exported_at": exported_at.to_rfc3339(),
        "favorites": favorites,
        "progress": progress,
        "settings": settings,
        "search_history": history,
        "watchlist": watchlist,
        "personal_ratings": personal_ratings,
        "collections": collections["collections"],
        "tags": collections["tags"],
        "title_tags": collections["title_tags"],
    }))
}

/// `GET /api/export` — portable JSON backup of the user's own data: favorite
/// title ids (in the order they were added), every progress row (position,
/// duration, watched, tracks, offset, speed), settings and search history.
/// No file paths, credentials or library index are included.
async fn data_export(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let exported = backup_export_json(&state.store, Utc::now())?;
    Ok(Json(json!({ "ok": true, "backup": exported })))
}

#[derive(Debug, Deserialize)]
struct ImportProgressEntry {
    title_id: String,
    #[serde(default)]
    episode_id: Option<String>,
    #[serde(default)]
    season: Option<u16>,
    #[serde(default)]
    episode: Option<u16>,
    position_secs: f64,
    duration_secs: f64,
    #[serde(default)]
    speed: Option<f32>,
    #[serde(default)]
    audio_track: Option<String>,
    #[serde(default)]
    subtitle_track: Option<String>,
    #[serde(default)]
    subtitle_offset_ms: Option<i32>,
    /// Original timestamp from the backup; restored so "Continue watching"
    /// keeps its most-recently-watched order. Missing/invalid -> import time.
    #[serde(default)]
    updated_at: Option<chrono::DateTime<Utc>>,
}

impl ImportProgressEntry {
    /// Item id is not trusted from the backup: it is derived from the target
    /// (an episode's own id for series episodes, the title id for movies).
    fn progress_input(&self) -> ProgressInput {
        let item_id = match (&self.episode_id, self.season, self.episode) {
            (Some(episode_id), Some(_), Some(_)) => episode_id.clone(),
            _ => self.title_id.clone(),
        };
        ProgressInput {
            title_id: self.title_id.clone(),
            episode_id: self.episode_id.clone(),
            season: self.season,
            episode: self.episode,
            position_secs: self.position_secs,
            duration_secs: self.duration_secs,
            speed: self.speed,
            audio_track: self.audio_track.clone(),
            subtitle_track: self.subtitle_track.clone(),
            subtitle_offset_ms: self.subtitle_offset_ms,
            item_id: Some(item_id),
        }
    }
}

#[derive(Debug, Deserialize, Default)]
struct ImportInput {
    #[serde(default)]
    favorites: Option<Vec<String>>,
    #[serde(default)]
    progress: Option<Vec<ImportProgressEntry>>,
    /// Partial settings update (or the full settings object from an export);
    /// unknown or invalid values reject the import. Kept as raw JSON so the
    /// read-only fields a full export carries can be ignored explicitly.
    #[serde(default)]
    settings: Option<Value>,
    #[serde(default)]
    search_history: Option<Vec<String>>,
    /// `true` (default): replace favorites/progress with the backup lists.
    /// `false`: merge — keep existing entries, overwrite only the same ids.
    #[serde(default)]
    replace: Option<bool>,
}

/// Builds the progress record from an import entry without writing anything.
fn import_progress_entry(
    store: &Store,
    entry: &ImportProgressEntry,
) -> Result<WatchProgress, String> {
    let title = store
        .get_title(&entry.title_id)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| format!("unknown title '{}'", entry.title_id))?;
    let episodes = if title.kind == MediaKind::Series {
        store.list_episodes(&title.id).map_err(|error| error.to_string())?
    } else {
        Vec::new()
    };
    let input = entry.progress_input();
    let audio_track = match &input.audio_track {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.len() > 120 || trimmed.chars().any(char::is_control) {
                return Err(format!("audio_track is invalid for '{}'", entry.title_id));
            }
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        }
    };
    let subtitle_track = match &input.subtitle_track {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.len() > 120 || trimmed.chars().any(char::is_control) {
                return Err(format!("subtitle_track is invalid for '{}'", entry.title_id));
            }
            (!trimmed.is_empty()).then(|| trimmed.to_owned())
        }
    };
    let subtitle_offset_ms = input.subtitle_offset_ms.unwrap_or(0);
    if !(-3_600_000..=3_600_000).contains(&subtitle_offset_ms) {
        return Err(format!("subtitle_offset_ms is out of range for '{}'", entry.title_id));
    }
    let item_id = input.item_id.clone().unwrap_or_else(|| entry.title_id.clone());
    let mut progress = match build_progress(item_id, input, Utc::now()) {
        Ok(progress) => progress,
        Err(error) => return Err(format!("{}: {}", entry.title_id, error.message)),
    };
    validate_progress_target(&title, &episodes, &progress).map_err(|error| {
        format!("{}: {}", entry.title_id, error.message)
    })?;
    progress.audio_track = audio_track;
    progress.subtitle_track = subtitle_track;
    progress.subtitle_offset_ms = subtitle_offset_ms;
    if let Some(updated_at) = entry.updated_at {
        progress.updated_at = updated_at;
    }
    Ok(progress)
}

/// `POST /api/import` — restores a backup produced by `GET /api/export` (the
/// inner `backup` object, or the whole envelope). Everything is validated
/// first and applied in one transaction: either the whole import succeeds or
/// nothing changes. Unknown favorite/progress ids are reported, never invented.
async fn data_import(
    State(state): State<AppState>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let body = json_payload(payload)?;
    // Accept both `{backup: {...}}` and the bare backup object.
    let source = body.get("backup").cloned().unwrap_or(body);
    if let Some(schema) = source.get("schema").and_then(Value::as_str) {
        if !SUPPORTED_IMPORT_SCHEMAS.contains(&schema) {
            return Err(ApiError::bad_request(format!(
                "unsupported backup schema '{schema}'; expected {} or {}",
                SUPPORTED_IMPORT_SCHEMAS[0], SUPPORTED_IMPORT_SCHEMAS[1]
            )));
        }
    }
    // v2 keys (task-60). A v1 backup does not carry them: they stay untouched.
    let has_personal = watchlist_api::has_personal_keys(&source);
    // v3 keys (task-63): collections/title_tags are optional and additive.
    let has_collections = source.get("collections").is_some() || source.get("title_tags").is_some();
    let input: ImportInput = serde_json::from_value(source.clone())
        .map_err(|error| ApiError::bad_request(format!("invalid backup: {error}")))?;
    if input.favorites.is_none()
        && input.progress.is_none()
        && input.settings.is_none()
        && input.search_history.is_none()
        && !has_personal
        && !has_collections
    {
        return Err(ApiError::bad_request(
            "backup contains nothing to import (favorites, progress, settings, search_history, watchlist or personal_ratings)",
        ));
    }
    let progress_total = input.progress.as_ref().map(Vec::len).unwrap_or(0);
    let favorites_total = input.favorites.as_ref().map(Vec::len).unwrap_or(0);
    if progress_total > 5_000 || favorites_total > 5_000 {
        return Err(ApiError::bad_request(
            "backup is too large (at most 5000 favorite and 5000 progress entries)",
        ));
    }
    let replace = input.replace.unwrap_or(true);

    // ---- validation phase: collect everything, write nothing yet.
    let mut favorite_ids: Vec<String> = Vec::new();
    let mut skipped_favorites: Vec<String> = Vec::new();
    if let Some(favorites) = &input.favorites {
        let mut seen = std::collections::HashSet::new();
        for id in favorites {
            if id.len() > 200 || id.trim().is_empty() || id.chars().any(char::is_control) {
                return Err(ApiError::bad_request("favorites contain an invalid title id"));
            }
            if !seen.insert(id.clone()) {
                continue;
            }
            if state.store.get_title(id).map_err(internal)?.is_some() {
                favorite_ids.push(id.clone());
            } else {
                skipped_favorites.push(id.clone());
            }
        }
    }
    let mut progress_rows: Vec<WatchProgress> = Vec::new();
    if let Some(progress) = &input.progress {
        let mut seen = std::collections::HashSet::new();
        for entry in progress {
            let row = import_progress_entry(&state.store, entry)
                .map_err(|message| ApiError::bad_request(format!("invalid progress entry: {message}")))?;
            if !seen.insert(row.item_id.clone()) {
                return Err(ApiError::bad_request(format!(
                    "duplicate progress entry for '{}'",
                    row.item_id
                )));
            }
            progress_rows.push(row);
        }
    }
    let mut settings_to_save: Option<AppSettings> = None;
    if let Some(raw_settings) = input.settings.clone() {
        // A backup exported by GET /api/export carries the whole AppSettings:
        // `schema_version`, `plugin_lan_access` (plugins the user enabled) and
        // `last_source_by_title` (internal resume hint). Those are not user
        // preferences the import may overwrite, so they are ignored; every
        // real preference must be known and valid, otherwise the import fails.
        let Some(mut object) = raw_settings.as_object().cloned() else {
            return Err(ApiError::bad_request("invalid backup: settings must be an object"));
        };
        for ignored in ["schema_version", "plugin_lan_access", "last_source_by_title"] {
            object.remove(ignored);
        }
        let patch: SettingsPatch = serde_json::from_value(Value::Object(object))
            .map_err(|error| ApiError::bad_request(format!("invalid backup settings: {error}")))?;
        let mut current = state.store.load_settings().map_err(internal)?;
        current
            .apply(patch)
            .map_err(|error| ApiError::bad_request(error.to_string()))?;
        current
            .validate()
            .map_err(|error| ApiError::bad_request(error.to_string()))?;
        settings_to_save = Some(current);
    }
    let mut history: Vec<String> = Vec::new();
    if let Some(entries) = &input.search_history {
        for entry in entries.iter().take(50) {
            let trimmed = entry.trim().to_lowercase();
            if !trimmed.is_empty() && trimmed.len() <= 120 && !trimmed.chars().any(char::is_control) {
                history.push(trimmed);
            }
        }
    }
    // «Смотреть позже» and personal ratings (v2): validated here, written
    // below; an invalid entry rejects the whole backup before any write.
    let personal = watchlist_api::prepare_personal_import(&state, &source)
        .map_err(|message| ApiError::bad_request(format!("invalid backup: {message}")))?;
    // Collections + tags (v3): parse/validate before any write. Missing keys
    // (old backups) leave existing collections and tags untouched.
    let backup_collections = match source.get("collections") {
        Some(raw) if !raw.is_null() => Some(collections_api::parse_backup_collections(raw)?),
        _ => None,
    };
    let backup_title_tags = match source.get("title_tags") {
        Some(raw) if !raw.is_null() => Some(collections_api::parse_backup_title_tags(raw)?),
        _ => None,
    };

    // ---- apply phase (validated data only).
    let now = Utc::now();
    let mut favorites_removed = 0usize;
    if input.favorites.is_some() && replace {
        let wanted: std::collections::HashSet<&str> = favorite_ids.iter().map(String::as_str).collect();
        for title in state.store.favorites().map_err(internal)? {
            if !wanted.contains(title.id.as_str()) {
                state.store.set_favorite(&title.id, false, now).map_err(store_error)?;
                favorites_removed += 1;
            }
        }
    }
    let mut favorites_added = 0usize;
    for id in &favorite_ids {
        state.store.set_favorite(id, true, now).map_err(store_error)?;
        favorites_added += 1;
    }
    let mut progress_removed = 0usize;
    if input.progress.is_some() && replace {
        progress_removed = state.store.clear_all_progress().map_err(internal)?;
    }
    let mut progress_restored = 0usize;
    let mut skipped_progress = 0usize;
    for row in &progress_rows {
        // Merge semantics: an existing position is replaced by the backup's one
        // for the same item; that is the point of restoring a backup.
        if state.store.save_progress(row).map_err(store_error).is_ok() {
            progress_restored += 1;
        } else {
            skipped_progress += 1;
        }
    }
    if let Some(settings) = &settings_to_save {
        state.store.save_settings(settings).map_err(store_error)?;
    }
    if !history.is_empty() {
        for query in history.iter().rev() {
            state.store.record_search(query, 0, now).map_err(internal)?;
        }
    }
    // Personal lists: only the keys present in the backup are applied (v1
    // files leave them untouched). `replace` follows the same flag as
    // favorites/progress: true → the backup list wins, false → merge/upsert.
    let mut watchlist_removed = 0usize;
    let mut watchlist_restored = 0usize;
    if let Some(entries) = &personal.watchlist {
        if replace {
            let wanted: std::collections::HashSet<&str> =
                entries.iter().map(|entry| entry.title_id.as_str()).collect();
            watchlist_removed = state
                .store
                .watchlist()
                .map_err(internal)?
                .iter()
                .filter(|entry| !wanted.contains(entry.title_id.as_str()))
                .count();
        }
        watchlist_restored = state
            .store
            .restore_watchlist(entries, replace)
            .map_err(store_error)?;
    }
    let mut ratings_removed = 0usize;
    let mut ratings_restored = 0usize;
    if let Some(entries) = &personal.ratings {
        if replace {
            let wanted: std::collections::HashSet<&str> =
                entries.iter().map(|entry| entry.title_id.as_str()).collect();
            ratings_removed = state
                .store
                .personal_ratings()
                .map_err(internal)?
                .iter()
                .filter(|entry| !wanted.contains(entry.title_id.as_str()))
                .count();
        }
        ratings_restored = state
            .store
            .restore_personal_ratings(entries, replace)
            .map_err(store_error)?;
    }
    // Collections/tags: only keys present in the backup are applied; replace
    // follows the same flag as favorites/progress.
    let mut collections_restored = 0usize;
    let mut collection_items_restored = 0usize;
    if let Some(incoming) = &backup_collections {
        let (created, items) = state
            .store
            .collections_restore(incoming, replace, now)
            .map_err(collections_api::map_store)?;
        collections_restored = created;
        collection_items_restored = items;
    }
    let mut title_tags_restored = 0usize;
    if let Some(rows) = &backup_title_tags {
        title_tags_restored = state
            .store
            .title_tags_restore(rows, replace)
            .map_err(collections_api::map_store)?;
    }
    Ok(Json(json!({
        "ok": true,
        "replace": replace,
        "favorites": { "imported": favorites_added, "removed": favorites_removed, "skipped_unknown": skipped_favorites },
        "progress": { "imported": progress_restored, "removed": progress_removed, "failed": skipped_progress },
        "settings": { "applied": settings_to_save.is_some() },
        "search_history": { "imported": history.len() },
        "watchlist": { "imported": watchlist_restored, "removed": watchlist_removed, "skipped_unknown": personal.skipped_watchlist },
        "personal_ratings": { "imported": ratings_restored, "removed": ratings_removed, "skipped_unknown": personal.skipped_ratings },
        "collections": { "imported": collections_restored, "items": collection_items_restored },
        "title_tags": { "imported": title_tags_restored },
    })))
}

/// Cast hub API (Android/TV direction) on the loopback server. The host UI is
/// the implicit controller device `host`; the LAN gateway authorizes phones
/// with their paired device id and reuses the same dispatcher.
async fn cast_api(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    body: Bytes,
) -> Response {
    let path = uri.path().to_owned();
    if !state.remote.enabled() {
        let read = method == Method::GET || method == Method::HEAD;
        if read && (path == "/api/cast/status" || path == "/api/cast/receivers") {
            return Json(json!({
                "ok": true, "enabled": false, "gateway": false, "receivers": [],
                "device": { "id": "host", "name": "Этот ПК" },
            }))
            .into_response();
        }
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "remote is disabled: set SC_REMOTE_ENABLED=1 and restart the server" })),
        )
            .into_response();
    }
    let cast = state.remote.cast_hub();
    let (code, mut value) = crate::cast::handle_api(&cast, "host", "Этот ПК", method.as_str(), &path, &body)
        .unwrap_or((404, json!({ "error": "unknown cast endpoint" })));
    if let Some(obj) = value.as_object_mut() {
        obj.insert("gateway".into(), json!(false));
        obj.entry("enabled").or_insert(json!(true));
    }
    let status = StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(value)).into_response()
}

// ---- LAN remote: loopback side (task-37) --------------------------------

fn remote_disabled_error(state: &AppState) -> ApiError {
    let _ = state;
    ApiError {
        status: StatusCode::SERVICE_UNAVAILABLE,
        message: "remote is disabled: set SC_REMOTE_ENABLED=1 and restart the server".into(),
    }
}

async fn remote_status(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    Ok(Json(state.remote.status()))
}

async fn remote_pairing_start(State(state): State<AppState>) -> Result<Json<Value>, ApiError> {
    if !state.remote.enabled() {
        return Err(remote_disabled_error(&state));
    }
    match state.remote.begin_pairing() {
        Ok(info) => Ok(Json(serde_json::to_value(&info).unwrap_or(Value::Null))),
        Err(error) if error.contains("device limit") => Err(ApiError {
            status: StatusCode::CONFLICT,
            message: error,
        }),
        Err(error) => Err(ApiError {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            message: format!("cannot create a pairing code: {error}"),
        }),
    }
}

async fn remote_revoke_device(
    State(state): State<AppState>,
    UrlPath(device_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let revoked = state.remote.revoke_device(&device_id);
    if !revoked {
        return Err(ApiError::not_found("remote device not found"));
    }
    Ok(Json(json!({ "ok": true, "revoked": device_id })))
}

async fn remote_revoke_all(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let revoked = state.remote.revoke_all();
    Ok(Json(json!({ "ok": true, "revoked": revoked })))
}

#[derive(Debug, Deserialize, Default)]
struct RemoteCommandsParams {
    after: Option<u64>,
    wait: Option<String>,
    timeout_ms: Option<u64>,
}

/// Host player long-polls for queued remote commands. `after` is the last
/// seq already handled; the response also carries `latest_seq` so a fresh
/// player can start from the current head (`after=<latest_seq>`).
async fn remote_commands(
    State(state): State<AppState>,
    params: Result<Query<RemoteCommandsParams>, QueryRejection>,
) -> ApiResult<Json<Value>> {
    let params = query_payload(params)?;
    let after = params.after.unwrap_or(0);
    let wait = match params.wait.as_deref().map(str::trim) {
        None | Some("") => true,
        Some(value) if value.eq_ignore_ascii_case("true") || value == "1" => true,
        Some(value) if value.eq_ignore_ascii_case("false") || value == "0" => false,
        Some(_) => return Err(ApiError::bad_request("wait must be 'true' or 'false'")),
    };
    let timeout = Duration::from_millis(params.timeout_ms.unwrap_or(25_000).min(30_000));
    let (items, latest) = if wait {
        state.remote.wait_commands(after, true, timeout).await
    } else {
        state.remote.wait_commands(after, false, Duration::ZERO).await
    };
    Ok(Json(json!({
        "items": items,
        "total": items.len(),
        "latest_seq": latest,
        "server_time": Utc::now().to_rfc3339(),
    })))
}

/// Host player publishes its playback state; the LAN sockets receive it as a
/// `state` frame. At most 4 accepted updates per second (429 otherwise).
async fn remote_state_put(
    State(state): State<AppState>,
    payload: Result<Json<super::remote::PlayerState>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    if !state.remote.enabled() {
        return Err(remote_disabled_error(&state));
    }
    // Contract: any malformed state body is a 400. Axum reports both syntax
    // errors (400) and type/missing-field errors (422); fold 422 into 400 so
    // callers only have to handle one "invalid state" status.
    let input = match payload {
        Ok(Json(value)) => value,
        Err(rejection) => {
            let status = if rejection.status() == StatusCode::UNPROCESSABLE_ENTITY {
                StatusCode::BAD_REQUEST
            } else {
                rejection.status()
            };
            return Err(ApiError {
                status,
                message: rejection.body_text(),
            });
        }
    };
    match state.remote.set_state(input, Utc::now()) {
        Ok(stored) => Ok(Json(json!({ "ok": true, "state": stored }))),
        Err(error) if error.contains("4 per second") => Err(ApiError {
            status: StatusCode::TOO_MANY_REQUESTS,
            message: error,
        }),
        Err(error) => Err(ApiError::bad_request(error)),
    }
}

async fn remote_state_clear(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    if !state.remote.enabled() {
        return Err(remote_disabled_error(&state));
    }
    let cleared = state.remote.clear_state();
    Ok(Json(json!({ "ok": true, "cleared": cleared })))
}

async fn favorite_put(
    State(state): State<AppState>,
    UrlPath(title_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    set_favorite(state, title_id, true).await
}

async fn favorite_delete(
    State(state): State<AppState>,
    UrlPath(title_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    set_favorite(state, title_id, false).await
}

async fn set_favorite(state: AppState, title_id: String, favorite: bool) -> ApiResult<Json<Value>> {
    if favorite {
        ensure_personal_title(&state, &title_id).await?;
    } else if state
        .store
        .get_title(&title_id)
        .map_err(internal)?
        .is_none()
    {
        // Removing from «Избранное» is idempotent and must still work when
        // the title was only known from TMDB and the provider is offline.
        state
            .store
            .set_favorite(&title_id, false, Utc::now())
            .map_err(internal)?;
        return Ok(Json(json!({ "title_id": title_id, "favorite": false })));
    }
    state
        .store
        .set_favorite(&title_id, favorite, Utc::now())
        .map_err(internal)?;
    Ok(Json(json!({ "title_id": title_id, "favorite": favorite })))
}

fn title_needles(title: &Title) -> Vec<String> {
    [
        title.title.en.as_deref(),
        title.title.ru.as_deref(),
        title.original_title.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(|name| name.trim().to_ascii_lowercase())
    .filter(|name| name.len() >= 3)
    .collect()
}

fn file_matches_title(path: &str, needles: &[String]) -> bool {
    let name = Path::new(path)
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or(path)
        .to_ascii_lowercase()
        .replace(['.', '_', '-'], " ");
    needles.iter().any(|needle| name.contains(needle))
}

fn quality_label(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    ["2160p", "1440p", "1080p", "720p", "576p", "480p"]
        .into_iter()
        .find(|height| lower.contains(height))
        .unwrap_or("unknown")
        .into()
}

fn format_size(bytes: u64) -> String {
    const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
    const MIB: f64 = 1024.0 * 1024.0;
    if bytes as f64 >= GIB {
        format!("{:.1} GB", bytes as f64 / GIB)
    } else {
        format!("{:.0} MB", bytes as f64 / MIB)
    }
}

#[derive(Debug)]
pub(crate) struct ApiError {
    pub(crate) status: StatusCode,
    pub(crate) message: String,
}

impl ApiError {
    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            message: message.into(),
        }
    }

    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: message.into(),
        }
    }

    fn forbidden(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            message: message.into(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

pub(crate) fn internal(error: impl std::fmt::Display) -> ApiError {
    eprintln!("api error: {error}");
    ApiError {
        status: StatusCode::INTERNAL_SERVER_ERROR,
        message: "internal error".into(),
    }
}

fn store_error(error: StoreError) -> ApiError {
    if matches!(&error, StoreError::Core(_)) {
        ApiError::bad_request(error.to_string())
    } else {
        internal(error)
    }
}

fn json_payload<T>(payload: Result<Json<T>, JsonRejection>) -> ApiResult<T> {
    payload
        .map(|Json(value)| value)
        .map_err(|rejection| ApiError {
            status: rejection.status(),
            message: rejection.body_text(),
        })
}

fn query_payload<T>(payload: Result<Query<T>, QueryRejection>) -> ApiResult<T> {
    payload
        .map(|Query(value)| value)
        .map_err(|rejection| ApiError {
            status: rejection.status(),
            message: rejection.body_text(),
        })
}

pub(crate) type ApiResult<T> = Result<T, ApiError>;

fn demo_store() -> Result<Store, Box<dyn Error>> {
    let store = Store::open_in_memory()?;
    let titles = demo_titles();
    for title in &titles {
        store.upsert_title(title)?;
    }
    let now = Utc::now();
    let files = [
        (
            "demo:shogun",
            "Shogun.2024.S01E01.2160p.HDR.mkv",
            10_400_000_000,
        ),
        (
            "demo:dune",
            "Dune.Part.Two.2024.2160p.HDR10.mkv",
            18_700_000_000,
        ),
        (
            "demo:last-of-us",
            "The.Last.of.Us.2023.S01E05.1080p.mkv",
            4_900_000_000,
        ),
        ("demo:batman", "The.Batman.2022.1080p.mkv", 8_200_000_000),
        (
            "demo:severance",
            "Severance.2022.S01E07.1080p.mkv",
            3_600_000_000,
        ),
    ];
    for (title_id, name, size_bytes) in files {
        store.upsert_library_file(&LibraryFile {
            path: format!(r"D:\Demo\{name}"),
            title_id: Some(title_id.into()),
            kind: if title_id == "demo:shogun"
                || title_id == "demo:last-of-us"
                || title_id == "demo:severance"
            {
                MediaKind::Series
            } else {
                MediaKind::Movie
            },
            size_bytes,
            added_at: now,
            checked_at: now,
        })?;
    }
    let mut shogun = WatchProgress::for_episode("demo:shogun:s1e1", "demo:shogun", 1, 1);
    shogun.record(1_260.0, 4_200.0, now)?;
    store.save_progress(&shogun)?;
    let mut dune = WatchProgress::new("demo:dune", "demo:dune");
    dune.record(5_400.0, 9_960.0, now)?;
    store.save_progress(&dune)?;
    let mut us = WatchProgress::for_episode("demo:last-of-us:s1e5", "demo:last-of-us", 1, 5);
    us.record(2_090.0, 3_540.0, now)?;
    store.save_progress(&us)?;
    let mut severance = WatchProgress::for_episode("demo:severance:s1e7", "demo:severance", 1, 7);
    severance.record(1_700.0, 3_000.0, now)?;
    store.save_progress(&severance)?;
    store.set_favorite("demo:dune", true, now)?;
    store.set_favorite("demo:severance", true, now)?;
    store.save_settings(&AppSettings::default())?;
    Ok(store)
}

fn demo_titles() -> Vec<Title> {
    vec![
        demo_title(
            "demo:shogun",
            MediaKind::Series,
            "Сёгун",
            "Shōgun",
            2024,
            8.6,
            Some(70),
            Some(1),
            [("Драма", "Drama"), ("История", "History")],
            (
                "Япония, 1600 год. Лорд Торанага борется за жизнь, пока его враги объединяются в Совете регентов.",
                "In 1600 Japan, Lord Toranaga fights for his life as his enemies unite against him on the Council of Regents.",
            ),
            "Jonathan van Tulleken",
            "Hiroyuki Sanada, Anna Sawai",
        ),
        demo_title(
            "demo:dune",
            MediaKind::Movie,
            "Дюна: Часть вторая",
            "Dune: Part Two",
            2024,
            8.5,
            Some(166),
            None,
            [("Фантастика", "Sci-Fi"), ("Приключения", "Adventure")],
            (
                "Пол Атрейдес объединяется с Чани и фременами, чтобы отомстить за свою семью.",
                "Paul Atreides unites with Chani and the Fremen on a path of revenge against those who destroyed his family.",
            ),
            "Denis Villeneuve",
            "Timothée Chalamet, Zendaya",
        ),
        demo_title(
            "demo:last-of-us",
            MediaKind::Series,
            "Одни из нас",
            "The Last of Us",
            2023,
            8.7,
            Some(59),
            Some(1),
            [("Драма", "Drama"), ("Триллер", "Thriller")],
            (
                "Бывалый контрабандист должен провести девочку через разрушенные города Америки.",
                "A hardened survivor must escort a teenage girl across the ruins of the United States.",
            ),
            "Jeremy Webb",
            "Pedro Pascal, Bella Ramsey",
        ),
        demo_title(
            "demo:batman",
            MediaKind::Movie,
            "Бэтмен",
            "The Batman",
            2022,
            7.8,
            Some(176),
            None,
            [("Криминал", "Crime"), ("Детектив", "Mystery")],
            (
                "Загадочные улики ведут Бэтмена в преступный мир Готэма.",
                "A trail of cryptic clues leads Batman into the underworld of Gotham City.",
            ),
            "Matt Reeves",
            "Robert Pattinson, ZoГ« Kravitz",
        ),
        demo_title(
            "demo:severance",
            MediaKind::Series,
            "Разделение",
            "Severance",
            2022,
            8.7,
            Some(50),
            Some(1),
            [("Драма", "Drama"), ("Фантастика", "Sci-Fi")],
            (
                "Марк руководит командой, чьи воспоминания разделены на рабочие и личные.",
                "Mark leads a team of office workers whose memories have been divided between work and home.",
            ),
            "Ben Stiller",
            "Adam Scott, Britt Lower",
        ),
    ]
}

#[allow(clippy::too_many_arguments)]
fn demo_title(
    id: &str,
    kind: MediaKind,
    title_ru: &str,
    title_en: &str,
    year: u16,
    rating: f32,
    runtime_minutes: Option<u32>,
    seasons_count: Option<u16>,
    genres: [(&str, &str); 2],
    synopsis: (&str, &str),
    director: &str,
    cast: &str,
) -> Title {
    Title {
        id: id.into(),
        kind,
        title: LocalizedText::both(title_ru, title_en),
        original_title: Some(title_en.into()),
        year: Some(year),
        end_year: None,
        rating: Rating::new(rating).ok(),
        genres: genres
            .into_iter()
            .map(|(ru, en)| Genre::both(ru, en))
            .collect(),
        runtime_minutes,
        seasons_count,
        synopsis: Some(LocalizedText::both(synopsis.0, synopsis.1)),
        directors: vec![Person {
            name: director.into(),
        }],
        cast: cast
            .split(", ")
            .map(|name| Person { name: name.into() })
            .collect(),
        artwork: Artwork::default(),
        external_ids: ExternalIds::default(),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use axum::extract::OriginalUri;

    #[test]
    fn loopback_origins_are_strict() {
        assert!(is_loopback_origin("http://127.0.0.1:8787"));
        assert!(is_loopback_origin("HTTP://LOCALHOST:5173"));
        assert!(is_loopback_origin("http://localhost:3080"));
        assert!(is_loopback_origin("https://[::1]:8787"));
        assert!(!is_loopback_authority("host.test:1234"));
        assert!(is_loopback_authority("[::1]"));
        assert!(is_loopback_authority("LOCALHOST:65535"));
        assert!(!is_loopback_authority("127.0.0.1.evil.test:8787"));
        assert!(!is_loopback_authority("localhost@evil.test"));
        assert!(!is_loopback_authority("127.0.0.1:"));
        assert!(!is_loopback_authority("127.0.0.1:70000"));
        assert!(!is_loopback_authority("127.0.0.1:12x"));
        assert!(!is_loopback_authority("localhost:5173/path"));
        assert!(!is_loopback_authority("[::1]:8787.evil"));
        assert!(!is_loopback_authority("[::2]:8787"));
        assert!(!is_loopback_origin("http://127.0.0.1:8787/path"));
        assert!(!is_loopback_origin("http://127.0.0.1:8787?x=1"));
        assert!(!is_loopback_origin("http://127.0.0.1:8787#frag"));
        assert!(!is_loopback_origin("http://user@localhost"));
        assert!(!is_loopback_origin("http://127.0.0.1.evil.test"));
        assert!(!is_loopback_origin("https://example.com"));
        assert!(!is_loopback_origin("null"));
    }

    fn progress_input(
        title_id: &str,
        episode_id: Option<&str>,
        season: Option<u16>,
        episode: Option<u16>,
    ) -> ProgressInput {
        ProgressInput {
            title_id: title_id.into(),
            item_id: None,
            episode_id: episode_id.map(Into::into),
            season,
            episode,
            position_secs: 70.0,
            duration_secs: 1000.0,
            speed: None,
            audio_track: None,
            subtitle_track: None,
            subtitle_offset_ms: None,
        }
    }

    #[test]
    fn progress_input_requires_a_complete_matching_episode_tuple() {
        let now = Utc::now();
        let movie = build_progress(
            "movie".into(),
            progress_input("movie", None, None, None),
            now,
        )
        .unwrap();
        assert_eq!(movie.item_id, "movie");

        for input in [
            progress_input("series", Some("series:s01e01"), None, Some(1)),
            progress_input("series", None, Some(1), Some(1)),
            progress_input("series", Some("  "), Some(1), Some(1)),
            progress_input("series", Some("series:s01e01"), Some(0), Some(1)),
            progress_input("series", Some("series:s01e01"), Some(1), Some(0)),
        ] {
            let error = build_progress("series:s01e01".into(), input, now).unwrap_err();
            assert_eq!(error.status, StatusCode::BAD_REQUEST);
        }

        let mismatch = build_progress(
            "series:s01e02".into(),
            progress_input("series", Some("series:s01e01"), Some(1), Some(1)),
            now,
        )
        .unwrap_err();
        assert_eq!(mismatch.status, StatusCode::BAD_REQUEST);

        let episode = build_progress(
            "series:s01e01".into(),
            progress_input("series", Some("series:s01e01"), Some(1), Some(1)),
            now,
        )
        .unwrap();
        assert_eq!(episode.episode_id.as_deref(), Some("series:s01e01"));
        assert_eq!(episode.season, Some(1));

        let whitespace =
            build_progress(" ".into(), progress_input("movie", None, None, None), now).unwrap_err();
        assert_eq!(whitespace.status, StatusCode::BAD_REQUEST);
    }

    #[test]
    fn demo_catalog_is_valid_and_linked() {
        let titles = demo_titles();
        assert_eq!(titles.len(), 5);
        for title in &titles {
            title.validate().unwrap();
        }
        let store = demo_store().unwrap();
        let page = store.list_titles(&CatalogQuery::default(), 10).unwrap();
        assert_eq!(page.total, 5);
        let files = store.list_library_files().unwrap();
        assert_eq!(files.len(), 5);
        assert!(files.iter().all(|file| file.title_id.is_some()));
    }

    #[test]
    fn filenames_map_to_quality_labels() {
        assert_eq!(quality_label("Dune.Part.Two.2024.2160p.HDR10.mkv"), "2160p");
        assert_eq!(quality_label("The.Batman.2022.1080p.mkv"), "1080p");
        assert_eq!(quality_label("clip.mkv"), "unknown");
    }

    #[test]
    fn byte_ranges_are_bounded() {
        assert_eq!(
            parse_range("bytes=0-99", 1000),
            RangeRequest::Partial(0, 99)
        );
        assert_eq!(
            parse_range("bytes=100-", 1000),
            RangeRequest::Partial(100, 999)
        );
        assert_eq!(
            parse_range("bytes=-100", 1000),
            RangeRequest::Partial(900, 999)
        );
        assert_eq!(
            parse_range("bytes=900-5000", 1000),
            RangeRequest::Partial(900, 999)
        );
        assert_eq!(
            parse_range("bytes=1000-", 1000),
            RangeRequest::Unsatisfiable
        );
        assert_eq!(parse_range("bytes=-0", 1000), RangeRequest::Unsatisfiable);
        assert_eq!(parse_range("bytes=0-9,20-29", 1000), RangeRequest::Full);
        assert_eq!(parse_range("items=0-9", 1000), RangeRequest::Full);
    }

    #[test]
    fn scan_import_groups_series_and_links_files() {
        fn local(
            name: &str,
            kind: MediaKind,
            season: Option<u16>,
            episode: Option<u16>,
        ) -> sc_sources::LocalMediaFile {
            sc_sources::LocalMediaFile {
                id: String::new(),
                path: PathBuf::from(format!(r"D:\Media\{name}")),
                title: "Sample Show".into(),
                year: Some(2024),
                kind,
                season,
                episode,
                size_bytes: 1024,
            }
        }
        let store = Store::open_in_memory().unwrap();
        let files = vec![
            local(
                "Sample.Show.S01E01.mp4",
                MediaKind::Series,
                Some(1),
                Some(1),
            ),
            local(
                "Sample.Show.S01E02.mp4",
                MediaKind::Series,
                Some(1),
                Some(2),
            ),
            local("Another.Film.2020.mp4", MediaKind::Movie, None, None),
        ];
        let counts = import_scanned_files(&store, &files, Utc::now()).unwrap();
        assert_eq!(counts.imported_titles, 2);
        assert_eq!(counts.imported_episodes, 2);
        assert_eq!(counts.linked_files, 3);
        let titles = store.list_titles(&CatalogQuery::default(), 10).unwrap();
        assert_eq!(titles.total, 2);
        let episodes = store.list_episodes(&library_title_id(&files[0])).unwrap();
        assert_eq!(episodes.len(), 2);
        let linked = store.list_library_files().unwrap();
        assert!(linked.iter().all(|file| file.title_id.is_some()));
        let again = import_scanned_files(&store, &files, Utc::now()).unwrap();
        assert_eq!(again.imported_titles, 0, "re-scan must not report titles as new");
        assert_eq!(again.imported_episodes, 0);
        assert_eq!(again.existing_episodes, 2);
        assert_eq!(again.linked_files, 3);
        assert_eq!(again.added_files, 0);
        assert_eq!(counts.added_files, 3);
        assert_eq!(counts.existing_episodes, 0);
        let titles = store.list_titles(&CatalogQuery::default(), 10).unwrap();
        assert_eq!(titles.total, 2);
    }

    use sc_core::AssetRef;
    use sc_metadata::TmdbAuth;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Clone)]
    struct MockTmdb {
        calls: Arc<Mutex<Vec<String>>>,
        fail_details: bool,
        fail_search: bool,
        fail_lists: bool,
    }

    struct MockServer {
        base_url: String,
        calls: Arc<Mutex<Vec<String>>>,
        handle: tokio::task::JoinHandle<()>,
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    fn mock_auth_ok(params: &HashMap<String, String>) -> bool {
        params.get("api_key").map(String::as_str) == Some("test-key")
    }

    fn mock_unauthorized() -> Response {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({"status_message": "Invalid API key"})),
        )
            .into_response()
    }

    fn mock_failure(message: &'static str) -> Response {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"status_message": message})),
        )
            .into_response()
    }

    async fn mock_movie_search(
        State(mock): State<MockTmdb>,
        Query(params): Query<HashMap<String, String>>,
    ) -> Response {
        if !mock_auth_ok(&params) {
            return mock_unauthorized();
        }
        let query = params.get("query").cloned().unwrap_or_default();
        let language = params.get("language").cloned().unwrap_or_default();
        mock.calls
            .lock()
            .unwrap()
            .push(format!("movie_search:{query}:{language}"));
        if let Some(year) = params.get("year") {
            mock.calls.lock().unwrap().push(format!("movie_search_year:{query}:{year}"));
        }
        if mock.fail_search {
            return mock_failure("search down");
        }
        let lowered = query.to_lowercase();
        let title = match (lowered.as_str(), language.as_str()) {
            ("the matrix", "ru-RU") => Some("Матрица"),
            ("the matrix", "en-US") => Some("The Matrix"),
            _ => None,
        };
        let results = match title {
            Some(title) => json!([{
                "id": 603, "title": title, "release_date": "1999-03-31",
                "original_title": "The Matrix", "overview": "Хакер узнаёт правду.",
                "poster_path": "/matrix-poster.jpg", "popularity": 88.0
            }]),
            None => json!([]),
        };
        // Extra fixtures for the manual-match candidate lookup (ignored by the
        // autocomplete, which only knows "the matrix").
        let extra = match (lowered.as_str(), language.as_str()) {
            ("matrix", "ru-RU") => json!([
                {"id": 604, "title": "Матрица: Перезагрузка", "original_title": "The Matrix Reloaded", "release_date": "2003-05-15", "overview": "Продолжение.", "poster_path": "/reloaded.jpg", "popularity": 42.5},
                {"id": 603, "title": "Матрица", "original_title": "The Matrix", "release_date": "1999-03-31", "overview": "Хакер узнаёт правду.", "poster_path": "/matrix-poster.jpg", "popularity": 88.0},
                {"id": 0, "title": "Broken zero id", "release_date": "2000-01-01"}
            ]),
            ("matrix", "en-US") => json!([
                {"id": 603, "title": "The Matrix", "original_title": "The Matrix", "release_date": "1999-03-31", "overview": "A hacker learns the truth.", "poster_path": "/matrix-poster.jpg", "popularity": 88.0}
            ]),
            ("matrix forever", "ru-RU") => json!([
                {"id": 603, "title": "Матрица", "original_title": "The Matrix", "release_date": "1999-03-31", "poster_path": "/m.jpg", "popularity": 1.0},
                {"id": 605, "title": "Матрица 2", "release_date": "2003-05-15", "poster_path": "/m2.jpg", "popularity": 2.0},
                {"id": 606, "title": "Матрица 3", "release_date": "2003-11-05", "poster_path": "/m3.jpg", "popularity": 3.0}
            ]),
            _ => json!([]),
        };
        let mut results = results.as_array().cloned().unwrap_or_default();
        results.extend(extra.as_array().cloned().unwrap_or_default());
        Json(json!({ "results": results })).into_response()
    }

    async fn mock_tv_search(
        State(mock): State<MockTmdb>,
        Query(params): Query<HashMap<String, String>>,
    ) -> Response {
        if !mock_auth_ok(&params) {
            return mock_unauthorized();
        }
        let query = params.get("query").cloned().unwrap_or_default();
        let language = params.get("language").cloned().unwrap_or_default();
        mock.calls
            .lock()
            .unwrap()
            .push(format!("tv_search:{query}:{language}"));
        if let Some(year) = params.get("first_air_date_year") {
            mock.calls.lock().unwrap().push(format!("tv_search_year:{query}:{year}"));
        }
        if mock.fail_search {
            return mock_failure("search down");
        }
        let lowered = query.to_lowercase();
        let name = match (lowered.as_str(), language.as_str()) {
            ("sample show", "ru-RU") => Some("Образцовое шоу"),
            ("sample show", "en-US") => Some("Sample Show"),
            _ => None,
        };
        let results = match name {
            Some(name) => json!([{
                "id": 1396, "name": name, "first_air_date": "2024-01-15",
                "original_name": "Sample Show", "overview": "Сериал про образцовое шоу.",
                "poster_path": "/show-poster.jpg", "popularity": 70.0
            }]),
            None => json!([]),
        };
        let extra = match (lowered.as_str(), language.as_str()) {
            ("matrix", "ru-RU") => json!([
                {"id": 1396, "name": "Образцовое шоу", "original_name": "Sample Show", "first_air_date": "2024-01-15", "poster_path": "/show-poster.jpg", "overview": "Сериал.", "popularity": 70.0},
                {"id": 1397, "name": "Матрица: Сериал", "original_name": "Matrix Show", "first_air_date": "2005-06-01", "overview": "Шоу.", "popularity": 70.0},
                {"id": 1398, "name": "", "first_air_date": "2001-01-01"}
            ]),
            ("matrix", "en-US") => json!([
                {"id": 1396, "name": "Sample Show", "original_name": "Sample Show", "first_air_date": "2024-01-15", "poster_path": "/show-poster.jpg", "overview": "A show.", "popularity": 70.0}
            ]),
            ("matrix forever", "ru-RU") => json!([]),
            _ => json!([]),
        };
        let mut results = results.as_array().cloned().unwrap_or_default();
        results.extend(extra.as_array().cloned().unwrap_or_default());
        Json(json!({ "results": results })).into_response()
    }

    async fn mock_movie_details(
        State(mock): State<MockTmdb>,
        UrlPath(id): UrlPath<String>,
        Query(params): Query<HashMap<String, String>>,
    ) -> Response {
        if !mock_auth_ok(&params) {
            return mock_unauthorized();
        }
        mock.calls
            .lock()
            .unwrap()
            .push(format!("movie_details:{id}"));
        if mock.fail_details {
            return mock_failure("details down");
        }
        if id != "603" {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({"status_message": "not found"})),
            )
                .into_response();
        }
        Json(json!({
            "id": 603,
            "title": "Матрица",
            "original_title": "The Matrix",
            "overview": "Хакер Нео узнаёт правду.",
            "release_date": "1999-03-31",
            "vote_average": 8.2,
            "vote_count": 24000,
            "runtime": 136,
            "genres": [{"name": "Фантастика"}, {"name": "Боевик"}],
            "poster_path": "/matrix-poster.jpg",
            "backdrop_path": "/matrix-backdrop.jpg",
            "credits": {
                "cast": [{"id": 6384, "name": "Киану Ривз", "character": "Neo"}],
                "crew": [{"name": "Лана Вачовски", "job": "Director"}]
            },
            "external_ids": {"imdb_id": "tt0133093", "tvdb_id": null}
        }))
        .into_response()
    }

    async fn mock_tv_details(
        State(mock): State<MockTmdb>,
        UrlPath(id): UrlPath<String>,
        Query(params): Query<HashMap<String, String>>,
    ) -> Response {
        if !mock_auth_ok(&params) {
            return mock_unauthorized();
        }
        mock.calls.lock().unwrap().push(format!("tv_details:{id}"));
        if mock.fail_details {
            return mock_failure("details down");
        }
        if id != "1396" {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({"status_message": "not found"})),
            )
                .into_response();
        }
        Json(json!({
            "id": 1396,
            "name": "Образцовое шоу",
            "original_name": "Sample Show",
            "overview": "Сериал про образцовое шоу.",
            "first_air_date": "2024-01-15",
            "vote_average": 8.0,
            "vote_count": 100,
            "episode_run_time": [45],
            "number_of_seasons": 2,
            "genres": [{"name": "Драма"}],
            "poster_path": "/show-poster.jpg",
            "backdrop_path": "/show-backdrop.jpg",
            "credits": {
                "cast": [{"id": 777, "name": "Актёр", "character": "Главный"}],
                "crew": [{"name": "Режиссёр", "job": "Director"}]
            },
            "external_ids": {"imdb_id": "tt1234567", "tvdb_id": 456}
        }))
        .into_response()
    }

    async fn mock_person(
        State(mock): State<MockTmdb>,
        UrlPath(id): UrlPath<String>,
        Query(params): Query<HashMap<String, String>>,
    ) -> Response {
        if !mock_auth_ok(&params) {
            return mock_unauthorized();
        }
        mock.calls.lock().unwrap().push(format!("person:{id}:{}", params.get("append_to_response").cloned().unwrap_or_default()));
        if mock.fail_details {
            return mock_failure("person down");
        }
        if id != "6384" {
            return (StatusCode::NOT_FOUND, Json(json!({"status_message": "not found"}))).into_response();
        }
        Json(json!({
            "id": 6384,
            "name": "Киану Ривз",
            "biography": "Канадский актёр.",
            "profile_path": "/keanu.jpg",
            "combined_credits": {"cast": [
                {"id": 603, "media_type": "movie", "title": "Матрица", "character": "Neo", "release_date": "1999-03-31", "poster_path": "/matrix.jpg", "vote_average": 8.2, "vote_count": 20000, "popularity": 80.0},
                {"id": 335984, "media_type": "movie", "title": "Бегущий по лезвию 2049", "character": "K", "release_date": "2017-10-04", "poster_path": "/br2049.jpg", "vote_average": 7.6, "vote_count": 12000, "popularity": 60.0},
                {"id": 1396, "media_type": "tv", "name": "Во все тяжкие", "character": "Cameo", "first_air_date": "2008-01-20", "poster_path": null, "vote_average": 0.0, "vote_count": 0, "popularity": 1.0}
            ]}
        }))
        .into_response()
    }

    async fn mock_tv_season(
        State(mock): State<MockTmdb>,
        UrlPath((id, season)): UrlPath<(String, String)>,
        Query(params): Query<HashMap<String, String>>,
    ) -> Response {
        if !mock_auth_ok(&params) {
            return mock_unauthorized();
        }
        mock.calls
            .lock()
            .unwrap()
            .push(format!("tv_season:{id}:{season}"));
        if mock.fail_details {
            return mock_failure("season down");
        }
        if id != "1396" {
            return (
                StatusCode::NOT_FOUND,
                Json(json!({"status_message": "not found"})),
            )
                .into_response();
        }
        let episodes = if season == "1" {
            json!([
                {
                    "episode_number": 1,
                    "season_number": 1,
                    "name": "Пилот",
                    "overview": "Первая серия",
                    "air_date": "2024-01-15",
                    "runtime": 48,
                    "still_path": "/still-1.jpg"
                },
                {
                    "episode_number": 2,
                    "season_number": 1,
                    "name": "Второй",
                    "overview": "Вторая серия",
                    "air_date": "2024-01-22",
                    "runtime": 45,
                    "still_path": null
                }
            ])
        } else {
            json!([])
        };
        Json(json!({ "episodes": episodes })).into_response()
    }

    async fn mock_discover(
        State(mock): State<MockTmdb>,
        OriginalUri(uri): OriginalUri,
        Query(params): Query<HashMap<String, String>>,
    ) -> Response {
        if !mock_auth_ok(&params) {
            return mock_unauthorized();
        }
        let path = uri.path().trim_start_matches("/3/").to_owned();
        let language = params.get("language").cloned().unwrap_or_default();
        let page = params.get("page").cloned().unwrap_or_default();
        mock.calls
            .lock()
            .unwrap()
            .push(format!("list:{path}:{language}:{page}"));
        if mock.fail_lists {
            return mock_failure("list down");
        }
        let results = match path.as_str() {
            "trending/all/week" => json!([
                {"id":603,"media_type":"movie","title":"Матрица","original_title":"The Matrix",
                 "overview":"Хакер Нео узнаёт правду.","release_date":"1999-03-31",
                 "vote_average":8.2,"vote_count":24000,
                 "poster_path":"/matrix-poster.jpg","backdrop_path":"/matrix-backdrop.jpg"},
                {"id":1396,"media_type":"tv","name":"Образцовое шоу","original_name":"Sample Show",
                 "overview":"Сериал про образцовое шоу.","first_air_date":"2024-01-15",
                 "vote_average":8.0,"vote_count":100,
                 "poster_path":"/show-poster.jpg","backdrop_path":"/show-backdrop.jpg"},
                {"id":77,"media_type":"person","name":"Актёр"},
                {"id":0,"media_type":"movie","title":"Broken"},
                {"id":88,"media_type":"tv","name":"   "}
            ]),
            "movie/popular" => json!([
                {"id":550,"title":"Бойцовский клуб","release_date":"1999-10-15",
                 "vote_average":8.4,"vote_count":1000,"poster_path":"/fight.jpg"},
                {"id":551,"title":"Без года"}
            ]),
            "tv/popular" => json!([
                {"id":1399,"name":"Игра престолов","first_air_date":"2011-04-17",
                 "vote_average":8.4,"vote_count":800,"poster_path":"/got.jpg"}
            ]),
            "movie/top_rated" => json!([
                {"id":238,"title":"Побег из Шоушенка","release_date":"1994-09-23",
                 "vote_average":8.7,"vote_count":900,"poster_path":"/shaw.jpg",
                 "backdrop_path":"/shaw-backdrop.jpg"}
            ]),
            "tv/top_rated" => json!([
                {"id":1396,"name":"Образцовое шоу","first_air_date":"2024-01-15",
                 "vote_average":8.0,"vote_count":100}
            ]),
            _ => return mock_failure("unknown list"),
        };
        Json(json!({"page": 1, "total_pages": 1, "results": results})).into_response()
    }

    async fn mock_watch_providers(
        State(mock): State<MockTmdb>,
        OriginalUri(uri): OriginalUri,
        Query(params): Query<HashMap<String, String>>,
    ) -> Response {
        if !mock_auth_ok(&params) {
            return mock_unauthorized();
        }
        let path = uri.path().trim_start_matches("/3/").to_owned();
        mock.calls.lock().unwrap().push(format!("watch:{path}"));
        if mock.fail_lists {
            return mock_failure("watch providers down");
        }
        let results = match path.as_str() {
            "tv/1396/watch/providers" => json!({
                "RU": {
                    "link": "https://www.themoviedb.org/tv/1396/watch?locale=RU",
                    "flatrate": [
                        {"provider_id": 9, "provider_name": "Amazon Prime Video", "logo_path": "/prime.jpg", "display_priority": 2},
                        {"provider_id": 0, "provider_name": "Broken", "logo_path": "/x.jpg", "display_priority": 1}
                    ],
                    "buy": [{"provider_id": 12, "provider_name": "Apple TV", "logo_path": "/apple.jpg", "display_priority": 1}]
                },
                "US": {
                    "link": "https://www.themoviedb.org/tv/1396/watch?locale=US",
                    "flatrate": [{"provider_id": 8, "provider_name": "Netflix", "logo_path": "/netflix.jpg", "display_priority": 1}]
                }
            }),
            _ => json!({}),
        };
        (StatusCode::OK, Json(json!({"id": 1396, "results": results}))).into_response()
    }

    async fn mock_recommendations(
        State(mock): State<MockTmdb>,
        OriginalUri(uri): OriginalUri,
        Query(params): Query<HashMap<String, String>>,
    ) -> Response {
        if !mock_auth_ok(&params) {
            return mock_unauthorized();
        }
        let path = uri.path().trim_start_matches("/3/").to_owned();
        let language = params.get("language").cloned().unwrap_or_default();
        mock.calls
            .lock()
            .unwrap()
            .push(format!("recommendations:{path}:{language}"));
        if mock.fail_lists {
            return mock_failure("recommendations down");
        }
        let results = match path.as_str() {
            "movie/603/recommendations" => json!([
                {"id":603,"title":"Матрица","release_date":"1999-03-31"},
                {"id":604,"title":"Матрица: Перезагрузка","original_title":"The Matrix Reloaded",
                 "overview":"Продолжение.","release_date":"2003-05-15","vote_average":7.2,
                 "vote_count":900,"poster_path":"/reloaded.jpg","backdrop_path":"/reloaded-b.jpg"},
                {"id":0,"title":"Broken"},
                {"id":605,"title":""},
                {"id":606,"name":"Wrong shape for movie"}
            ]),
            "tv/1396/recommendations" => json!([
                {"id":1396,"name":"Образцовое шоу"},
                {"id":1400,"name":"Другой сериал","original_name":"Other Show",
                 "first_air_date":"2020-02-02","vote_average":7.5,"vote_count":40,
                 "poster_path":"/other.jpg"}
            ]),
            _ => return mock_failure("unknown recommendations"),
        };
        Json(json!({"page": 1, "total_pages": 1, "results": results})).into_response()
    }

    async fn spawn_mock_tmdb_with_lists(
        fail_details: bool,
        fail_search: bool,
        fail_lists: bool,
    ) -> MockServer {
        let mock = MockTmdb {
            calls: Arc::new(Mutex::new(Vec::new())),
            fail_details,
            fail_search,
            fail_lists,
        };
        let app = Router::new()
            .route("/3/search/movie", get(mock_movie_search))
            .route("/3/search/tv", get(mock_tv_search))
            .route("/3/trending/all/week", get(mock_discover))
            .route("/3/movie/popular", get(mock_discover))
            .route("/3/tv/popular", get(mock_discover))
            .route("/3/movie/top_rated", get(mock_discover))
            .route("/3/tv/top_rated", get(mock_discover))
            .route("/3/movie/{id}/recommendations", get(mock_recommendations))
            .route("/3/tv/{id}/recommendations", get(mock_recommendations))
            .route("/3/movie/{id}/watch/providers", get(mock_watch_providers))
            .route("/3/tv/{id}/watch/providers", get(mock_watch_providers))
            .route("/3/movie/{id}", get(mock_movie_details))
            .route("/3/tv/{id}", get(mock_tv_details))
            .route("/3/tv/{id}/season/{season}", get(mock_tv_season))
            .route("/3/person/{id}", get(mock_person))
            .with_state(mock.clone());
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        MockServer {
            base_url: format!("http://{address}/3"),
            calls: mock.calls,
            handle,
        }
    }

    async fn spawn_mock_tmdb(fail_details: bool, fail_search: bool) -> MockServer {
        spawn_mock_tmdb_with_lists(fail_details, fail_search, false).await
    }

    fn provider_for(mock: &MockServer) -> Arc<dyn MetadataProvider> {
        Arc::new(
            TmdbClient::with_base_url(TmdbAuth::ApiKey("test-key".into()), &mock.base_url).unwrap(),
        )
    }

    fn state_with_provider(store: Arc<Store>, mock: &MockServer) -> AppState {
        AppState {
            store,
            demo: false,
            metadata: Some(provider_for(mock)),
            metadata_reason: None,
            discovery: Arc::new(DiscoveryCache::default()),
            titles_epoch: Arc::new(AtomicU64::new(1)),
            titles_cache: Arc::new(TitlesCache::default()),
            subtitle_cache: Arc::new(Mutex::new(HashMap::new())),
            subtitles_remote: None,
            subtitle_cache_dir: std::env::temp_dir().join("kadr-test-subtitle-cache"),
            timeline_cache_dir: std::env::temp_dir().join("kadr-test-trickplay-cache"),
            remote: crate::remote::RemoteHub::disabled(),
            index: None,
            index_gz: None,
            index_etag: None,
            ui_path: PathBuf::from("ui/dist/index.html"),
            started: Instant::now(),
            plugins: Arc::new(sc_plugin_host::PluginManager::for_tests(&std::env::temp_dir(), &std::env::temp_dir().join("kadr-test-no-plugins"))),
        }
    }

    pub(crate) fn state_without_provider(store: Arc<Store>, demo: bool, reason: &'static str) -> AppState {
        AppState {
            store,
            demo,
            metadata: None,
            metadata_reason: Some(reason),
            discovery: Arc::new(DiscoveryCache::default()),
            titles_epoch: Arc::new(AtomicU64::new(1)),
            titles_cache: Arc::new(TitlesCache::default()),
            subtitle_cache: Arc::new(Mutex::new(HashMap::new())),
            subtitles_remote: None,
            subtitle_cache_dir: std::env::temp_dir().join("kadr-test-subtitle-cache"),
            timeline_cache_dir: std::env::temp_dir().join("kadr-test-trickplay-cache"),
            remote: crate::remote::RemoteHub::disabled(),
            index: None,
            index_gz: None,
            index_etag: None,
            ui_path: PathBuf::from("ui/dist/index.html"),
            started: Instant::now(),
            plugins: Arc::new(sc_plugin_host::PluginManager::for_tests(&std::env::temp_dir(), &std::env::temp_dir().join("kadr-test-no-plugins"))),
        }
    }

    struct Library {
        _directory: tempfile::TempDir,
        media_dir: PathBuf,
        db_path: PathBuf,
    }

    /// Test media must live outside the user profile: the API scan refuses
    /// AppData/Windows trees, and `tempfile::tempdir()` defaults to
    /// `%LOCALAPPDATA%\Temp` on Windows.
    fn test_media_tempdir() -> tempfile::TempDir {
        let repo_target = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("target")
            .join("backend-test-tmp");
        std::fs::create_dir_all(&repo_target).unwrap();
        tempfile::Builder::new()
            .prefix("kadr-test-")
            .tempdir_in(&repo_target)
            .unwrap()
    }

    fn library() -> Library {
        let directory = test_media_tempdir();
        let media_dir = directory.path().join("media");
        std::fs::create_dir_all(&media_dir).unwrap();
        for name in [
            "The Matrix (1999).mkv",
            "Sample Show S01E01.mkv",
            "Sample Show S01E02.mkv",
            "No Metadata Film (2021).mkv",
        ] {
            std::fs::write(media_dir.join(name), b"video bytes").unwrap();
        }
        let db_path = directory.path().join("library.db");
        Library {
            _directory: directory,
            media_dir,
            db_path,
        }
    }

    async fn scan(state: &AppState, path: &str) -> Value {
        library_scan(
            State(state.clone()),
            Ok(Json(ScanInput {
                path: path.to_owned(),
                name: None,
                files: Vec::new(),
            })),
        )
        .await
        .unwrap()
        .0
    }

    async fn refresh(state: &AppState, id: &str) -> Result<Value, ApiError> {
        title_metadata_refresh(State(state.clone()), UrlPath(id.to_owned()))
            .await
            .map(|Json(value)| value)
    }

    async fn related(state: &AppState, id: &str, limit: Option<usize>) -> Result<Value, ApiError> {
        title_related(
            State(state.clone()),
            UrlPath(id.to_owned()),
            Ok(Query(RelatedParams { limit })),
        )
        .await
        .map(|Json(value)| value)
    }

    fn title_with_genre(id: &str, name: &str, year: u16, rating: f32, genre: &str) -> Title {
        Title {
            id: id.into(),
            kind: MediaKind::Movie,
            title: LocalizedText::both(name, name),
            original_title: None,
            year: Some(year),
            end_year: None,
            rating: Some(Rating::new(rating).unwrap()),
            genres: vec![Genre {
                name: LocalizedText::ru_only(genre),
            }],
            runtime_minutes: None,
            seasons_count: None,
            synopsis: None,
            directors: Vec::new(),
            cast: Vec::new(),
            artwork: Artwork::default(),
            external_ids: ExternalIds::default(),
        }
    }

    #[tokio::test]
    async fn scan_slots_filename_by_script_and_provider_fills_missing_language() {
        let library = library();
        std::fs::write(library.media_dir.join("Начало (2010).mkv"), b"video bytes").unwrap();
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open(&library.db_path).unwrap());
        let state = state_with_provider(Arc::clone(&store), &mock);
        let media_path = library.media_dir.to_string_lossy().into_owned();

        let first = scan(&state, &media_path).await;
        assert_eq!(first["metadata"]["status"], "ok");
        assert_eq!(first["metadata"]["matched"], 2);
        assert_eq!(first["metadata"]["unmatched"], 2);
        let entries = first["metadata"]["titles"].as_array().unwrap();
        let movie_id = entries
            .iter()
            .find(|entry| entry["tmdb_id"] == 603)
            .unwrap()["title_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let series_id = entries
            .iter()
            .find(|entry| entry["tmdb_id"] == 1396)
            .unwrap()["title_id"]
            .as_str()
            .unwrap()
            .to_owned();
        // Latin filename starts in the en slot only, so the Russian provider
        // name fills ru while the local filename remains the en title.
        let movie = store.get_title(&movie_id).unwrap().unwrap();
        assert_eq!(movie.title, LocalizedText::both("Матрица", "The Matrix"));
        assert_eq!(movie.title.ru.as_deref(), Some("Матрица"));
        assert_eq!(movie.title.en.as_deref(), Some("The Matrix"));
        let series = store.get_title(&series_id).unwrap().unwrap();
        assert_eq!(
            series.title,
            LocalizedText::both("Образцовое шоу", "Sample Show")
        );

        // An unmatched Latin name occupies only en; ru stays open.
        let unmatched = store
            .list_all_titles()
            .unwrap()
            .into_iter()
            .find(|title| title.title.en.as_deref() == Some("No Metadata Film"))
            .unwrap();
        assert_eq!(unmatched.title, LocalizedText::en_only("No Metadata Film"));
        assert_eq!(unmatched.title.ru, None);
        assert_eq!(unmatched.title.en.as_deref(), Some("No Metadata Film"));

        // A Cyrillic filename lands in ru only and leaves en empty.
        let cyrillic = store
            .list_all_titles()
            .unwrap()
            .into_iter()
            .find(|title| title.title.ru.as_deref() == Some("Начало"))
            .unwrap();
        assert_eq!(cyrillic.title, LocalizedText::ru_only("Начало"));
        assert_eq!(cyrillic.title.en, None);
        assert_eq!(cyrillic.external_ids, ExternalIds::default());

        // Re-scanning never reverts provider-localized names to the filename.
        let second = scan(&state, &media_path).await;
        assert_eq!(second["metadata"]["status"], "ok");
        assert_eq!(second["metadata"]["skipped"], 2);
        assert_eq!(store.get_title(&movie_id).unwrap().unwrap(), movie);
        assert_eq!(store.get_title(&series_id).unwrap().unwrap(), series);
        let rescanned_movie = store.get_title(&movie_id).unwrap().unwrap();
        assert_eq!(rescanned_movie.title.ru.as_deref(), Some("Матрица"));
        assert_eq!(rescanned_movie.title.en.as_deref(), Some("The Matrix"));
    }

    #[tokio::test]
    async fn scan_enriches_locally_and_persists_metadata_with_local_ids() {
        let library = library();
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open(&library.db_path).unwrap());
        let state = state_with_provider(Arc::clone(&store), &mock);
        let media_path = library.media_dir.to_string_lossy().into_owned();

        let response = scan(&state, &media_path).await;
        assert_eq!(response["ok"], true);
        assert_eq!(response["scanned_files"], 4);
        assert_eq!(response["imported_titles"], 3);
        assert_eq!(response["imported_episodes"], 2);
        assert_eq!(response["linked_files"], 4);
        assert_eq!(response["catalog_total"], 3);
        let metadata = &response["metadata"];
        assert_eq!(metadata["available"], true);
        assert_eq!(metadata["provider"], "tmdb");
        assert_eq!(metadata["reason"], Value::Null);
        assert_eq!(metadata["status"], "ok");
        assert_eq!(metadata["matched"], 2);
        assert_eq!(metadata["unmatched"], 1);
        assert_eq!(metadata["skipped"], 0);
        assert_eq!(metadata["failed"], 0);
        assert_eq!(metadata["episodes_imported"], 2);
        let entries = metadata["titles"].as_array().unwrap();
        assert_eq!(entries.len(), 3);
        let movie_entry = entries
            .iter()
            .find(|entry| entry["tmdb_id"] == 603)
            .unwrap();
        let series_entry = entries
            .iter()
            .find(|entry| entry["tmdb_id"] == 1396)
            .unwrap();
        let unmatched_entry = entries
            .iter()
            .find(|entry| {
                entry["title_id"] != movie_entry["title_id"]
                    && entry["title_id"] != series_entry["title_id"]
            })
            .unwrap();
        assert_eq!(movie_entry["status"], "matched");
        assert_eq!(movie_entry["episodes_imported"], 0);
        assert_eq!(movie_entry["error"], Value::Null);
        assert_eq!(series_entry["status"], "matched");
        assert_eq!(series_entry["episodes_imported"], 2);
        assert_eq!(series_entry["error"], Value::Null);
        assert_eq!(unmatched_entry["status"], "no_match");
        assert_eq!(unmatched_entry["tmdb_id"], Value::Null);
        assert_eq!(unmatched_entry["episodes_imported"], 0);
        assert_eq!(unmatched_entry["error"], Value::Null);

        // Movie: local identity is kept while gaps are filled from the provider.
        let movie_id = movie_entry["title_id"].as_str().unwrap().to_string();
        assert!(movie_id.starts_with("local-title:"));
        let movie = store.get_title(&movie_id).unwrap().unwrap();
        assert_eq!(movie.id, movie_id);
        assert_eq!(movie.kind, MediaKind::Movie);
        assert_eq!(movie.title, LocalizedText::both("Матрица", "The Matrix"));
        assert_eq!(movie.original_title.as_deref(), Some("The Matrix"));
        assert_eq!(movie.year, Some(1999));
        assert_eq!(movie.external_ids.tmdb, Some(603));
        assert_eq!(movie.external_ids.imdb.as_deref(), Some("tt0133093"));
        assert_eq!(
            movie.artwork.poster,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w500/matrix-poster.jpg".into()
            ))
        );
        assert_eq!(
            movie.artwork.backdrop,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w1280/matrix-backdrop.jpg".into()
            ))
        );
        assert_eq!(
            movie.synopsis.as_ref().unwrap().get(Language::Ru),
            Some("Хакер Нео узнаёт правду.")
        );
        assert_eq!(movie.genres.len(), 2);
        assert_eq!(movie.rating.map(|rating| rating.value()), Some(8.2));
        assert_eq!(movie.runtime_minutes, Some(136));
        assert_eq!(movie.directors.len(), 1);
        assert_eq!(movie.directors[0].name, "Лана Вачовски");
        assert_eq!(movie.cast.len(), 1);
        assert_eq!(movie.cast[0].name, "Киану Ривз");
        assert_eq!(store.list_episodes(&movie_id).unwrap().len(), 0);

        // Unmatched movie: nothing was merged and no external id was invented.
        let unmatched_id = unmatched_entry["title_id"].as_str().unwrap().to_string();
        let unmatched = store.get_title(&unmatched_id).unwrap().unwrap();
        assert_eq!(unmatched.kind, MediaKind::Movie);
        assert_eq!(unmatched.title, LocalizedText::en_only("No Metadata Film"));
        assert_eq!(unmatched.year, Some(2021));
        assert_eq!(unmatched.external_ids, ExternalIds::default());
        assert_eq!(unmatched.artwork, Artwork::default());
        assert_eq!(unmatched.synopsis, None);
        assert_eq!(unmatched.genres, Vec::new());
        assert_eq!(unmatched.rating, None);
        assert_eq!(unmatched.runtime_minutes, None);
        assert!(unmatched.directors.is_empty());
        assert!(unmatched.cast.is_empty());

        // Series: real provider metadata is merged under the local id and only
        // locally known seasons are fetched under local episode ids.
        let series_id = series_entry["title_id"].as_str().unwrap().to_string();
        assert!(series_id.starts_with("local-title:"));
        let series = store.get_title(&series_id).unwrap().unwrap();
        assert_eq!(series.id, series_id);
        assert_eq!(series.kind, MediaKind::Series);
        assert_eq!(
            series.title,
            LocalizedText::both("Образцовое шоу", "Sample Show")
        );
        assert_eq!(series.original_title.as_deref(), Some("Sample Show"));
        assert_eq!(series.year, Some(2024));
        assert_eq!(series.seasons_count, Some(2));
        assert_eq!(series.external_ids.tmdb, Some(1396));
        assert_eq!(series.external_ids.imdb.as_deref(), Some("tt1234567"));
        assert_eq!(series.external_ids.tvdb, Some(456));
        assert_eq!(
            series.artwork.poster,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w500/show-poster.jpg".into()
            ))
        );
        assert_eq!(
            series.artwork.backdrop,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w1280/show-backdrop.jpg".into()
            ))
        );
        assert_eq!(
            series.synopsis.as_ref().unwrap().get(Language::Ru),
            Some("Сериал про образцовое шоу.")
        );
        assert_eq!(series.genres.len(), 1);
        assert_eq!(series.rating.map(|rating| rating.value()), Some(8.0));
        assert_eq!(series.runtime_minutes, Some(45));

        let episodes = store.list_episodes(&series_id).unwrap();
        assert_eq!(episodes.len(), 2);
        for episode in &episodes {
            episode.validate().unwrap();
            assert_eq!(episode.title_id, series_id);
            assert!(episode.id.starts_with(&format!("{series_id}:s01e")));
            assert!(!episode.id.starts_with("tmdb:"));
            assert!(!episode.title_id.starts_with("tmdb:"));
        }
        assert_eq!(episodes[0].id, format!("{series_id}:s01e01"));
        assert_eq!(episodes[0].season, 1);
        assert_eq!(episodes[0].episode, 1);
        assert_eq!(episodes[0].title.get(Language::Ru), Some("Пилот"));
        assert_eq!(
            episodes[0].synopsis.as_ref().unwrap().get(Language::Ru),
            Some("Первая серия")
        );
        assert_eq!(episodes[0].runtime_minutes, Some(48));
        assert_eq!(episodes[0].air_date.as_deref(), Some("2024-01-15"));
        assert_eq!(
            episodes[0].still,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w500/still-1.jpg".into()
            ))
        );
        assert_eq!(episodes[1].id, format!("{series_id}:s01e02"));
        assert_eq!(episodes[1].season, 1);
        assert_eq!(episodes[1].episode, 2);
        assert_eq!(episodes[1].title.get(Language::Ru), Some("Второй"));
        assert_eq!(
            episodes[1].synopsis.as_ref().unwrap().get(Language::Ru),
            Some("Вторая серия")
        );
        assert_eq!(episodes[1].runtime_minutes, Some(45));
        assert_eq!(episodes[1].air_date.as_deref(), Some("2024-01-22"));
        assert_eq!(episodes[1].still, None);

        // No remote title/episode row or local disk path leaked into the catalog.
        let all_titles = store.list_all_titles().unwrap();
        assert_eq!(all_titles.len(), 3);
        assert!(all_titles
            .iter()
            .all(|title| title.id.starts_with("local-title:")));
        assert!(all_titles.iter().all(|title| !title
            .artwork
            .poster
            .as_ref()
            .is_some_and(|asset| matches!(asset, AssetRef::Local(_)))));
        let linked = store.list_library_files().unwrap();
        assert_eq!(linked.len(), 4);
        assert!(linked.iter().all(|file| file
            .title_id
            .as_deref()
            .is_some_and(|id| store.get_title(id).unwrap().is_some())));

        // The mock only ever saw the API key and expected endpoints; season 2
        // (not present locally) was never requested.
        let calls = mock.calls.lock().unwrap().clone();
        assert!(calls.iter().any(|call| call == "movie_details:603"));
        assert!(calls.iter().any(|call| call == "tv_details:1396"));
        assert!(calls.iter().any(|call| call == "tv_season:1396:1"));
        assert!(!calls.iter().any(|call| call == "tv_season:1396:2"));
        assert!(!calls.iter().any(|call| call.contains("test-key")));

        // Everything survives closing and reopening the on-disk store.
        drop(state);
        let reopened = Store::open(&library.db_path).unwrap();
        let persisted_movie = reopened.get_title(&movie_id).unwrap().unwrap();
        assert_eq!(persisted_movie.external_ids.tmdb, Some(603));
        assert_eq!(
            persisted_movie.artwork.poster,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w500/matrix-poster.jpg".into()
            ))
        );
        assert_eq!(persisted_movie.genres.len(), 2);
        assert!(persisted_movie.synopsis.is_some());
        let persisted_series = reopened.get_title(&series_id).unwrap().unwrap();
        assert_eq!(persisted_series.seasons_count, Some(2));
        let persisted_episodes = reopened.list_episodes(&series_id).unwrap();
        assert_eq!(persisted_episodes.len(), 2);
        assert_eq!(persisted_episodes[0].id, format!("{series_id}:s01e01"));
        assert_eq!(persisted_episodes[0].title.get(Language::Ru), Some("Пилот"));
        assert_eq!(persisted_episodes[1].still, None);
        let persisted_unmatched = reopened.get_title(&unmatched_id).unwrap().unwrap();
        assert_eq!(persisted_unmatched.external_ids, ExternalIds::default());
    }

    #[tokio::test]
    async fn rescan_skips_enriched_titles_and_keeps_enrichment_and_episode_ids() {
        let library = library();
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open(&library.db_path).unwrap());
        let state = state_with_provider(Arc::clone(&store), &mock);
        let media_path = library.media_dir.to_string_lossy().into_owned();
        let first = scan(&state, &media_path).await;
        assert_eq!(first["metadata"]["status"], "ok");
        let entries = first["metadata"]["titles"].as_array().unwrap().clone();
        let movie_id = entries
            .iter()
            .find(|entry| entry["tmdb_id"] == 603)
            .unwrap()["title_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let series_id = entries
            .iter()
            .find(|entry| entry["tmdb_id"] == 1396)
            .unwrap()["title_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let before_movie = store.get_title(&movie_id).unwrap().unwrap();
        let before_series = store.get_title(&series_id).unwrap().unwrap();
        let before_episodes = store.list_episodes(&series_id).unwrap();

        let second = scan(&state, &media_path).await;
        assert_eq!(second["ok"], true);
        assert_eq!(second["scanned_files"], 4);
        assert_eq!(second["imported_titles"], 0, "re-scan reports only newly created titles");
        assert_eq!(second["imported_episodes"], 0);
        assert_eq!(second["existing_episodes"], 2);
        assert_eq!(second["linked_files"], 4);
        assert_eq!(second["added_files"], 0);
        assert_eq!(second["catalog_total"], 3);
        let metadata = &second["metadata"];
        assert_eq!(metadata["available"], true);
        assert_eq!(metadata["provider"], "tmdb");
        assert_eq!(metadata["reason"], Value::Null);
        assert_eq!(metadata["status"], "ok");
        assert_eq!(metadata["matched"], 0);
        assert_eq!(metadata["unmatched"], 1);
        assert_eq!(metadata["skipped"], 2);
        assert_eq!(metadata["failed"], 0);
        assert_eq!(metadata["episodes_imported"], 0);
        let second_entries = metadata["titles"].as_array().unwrap();
        assert_eq!(second_entries.len(), 3);
        for entry in second_entries {
            if entry["title_id"] == movie_id.as_str() {
                assert_eq!(entry["status"], "skipped");
                assert_eq!(entry["tmdb_id"], 603);
            } else if entry["title_id"] == series_id.as_str() {
                assert_eq!(entry["status"], "skipped");
                assert_eq!(entry["tmdb_id"], 1396);
            } else {
                assert_eq!(entry["status"], "no_match");
                assert_eq!(entry["tmdb_id"], Value::Null);
            }
            assert_eq!(entry["episodes_imported"], 0);
            assert_eq!(entry["error"], Value::Null);
        }
        assert_eq!(store.get_title(&movie_id).unwrap().unwrap(), before_movie);
        assert_eq!(store.get_title(&series_id).unwrap().unwrap(), before_series);
        assert_eq!(store.list_episodes(&series_id).unwrap(), before_episodes);
        assert!(before_movie.artwork.poster.is_some());
        assert!(!before_movie.genres.is_empty());
        assert!(before_movie.synopsis.is_some());
        assert_eq!(before_episodes[0].title.get(Language::Ru), Some("Пилот"));
        assert_eq!(before_episodes[1].title.get(Language::Ru), Some("Второй"));
    }

    #[tokio::test]
    async fn manual_refresh_related_and_health_follow_the_contract() {
        let library = library();
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open(&library.db_path).unwrap());
        let state = state_with_provider(Arc::clone(&store), &mock);
        let media_path = library.media_dir.to_string_lossy().into_owned();
        let response = scan(&state, &media_path).await;
        let entries = response["metadata"]["titles"].as_array().unwrap().clone();
        let movie_id = entries
            .iter()
            .find(|entry| entry["tmdb_id"] == 603)
            .unwrap()["title_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let series_id = entries
            .iter()
            .find(|entry| entry["tmdb_id"] == 1396)
            .unwrap()["title_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let unmatched_id = entries
            .iter()
            .find(|entry| entry["status"] == "no_match")
            .unwrap()["title_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let before_movie = store.get_title(&movie_id).unwrap().unwrap();
        let before_unmatched = store.get_title(&unmatched_id).unwrap().unwrap();

        let refreshed = refresh(&state, &movie_id).await.unwrap();
        assert_eq!(refreshed["ok"], true);
        assert_eq!(
            refreshed["result"],
            json!({
                "title_id": movie_id,
                "status": "matched",
                "tmdb_id": 603,
                "episodes_imported": 0,
                "error": null
            })
        );
        assert_eq!(
            refreshed["metadata"],
            json!({"available": true, "provider": "tmdb", "reason": null})
        );
        assert_eq!(refreshed["title"]["id"], movie_id);
        // Refresh fills gaps but never overwrites already enriched values.
        assert_eq!(store.get_title(&movie_id).unwrap().unwrap(), before_movie);

        let refreshed_unmatched = refresh(&state, &unmatched_id).await.unwrap();
        assert_eq!(refreshed_unmatched["ok"], true);
        assert_eq!(refreshed_unmatched["result"]["status"], "no_match");
        assert_eq!(refreshed_unmatched["result"]["tmdb_id"], Value::Null);
        assert_eq!(refreshed_unmatched["result"]["episodes_imported"], 0);
        assert_eq!(refreshed_unmatched["result"]["error"], Value::Null);
        assert_eq!(
            store.get_title(&unmatched_id).unwrap().unwrap(),
            before_unmatched
        );

        let missing = refresh(&state, "local-title:absent").await.unwrap_err();
        assert_eq!(missing.status, StatusCode::NOT_FOUND);
        assert_eq!(missing.message, "title not found");

        // Related titles are computed from the local store only and share at
        // least one normalized genre; the remote-provider copy never appears.
        store
            .upsert_title(&title_with_genre(
                "local-title:other",
                "Other Film",
                2001,
                9.0,
                "Фантастика",
            ))
            .unwrap();
        store
            .upsert_title(&title_with_genre(
                "local-title:other2",
                "Other Film 2",
                1999,
                7.0,
                "Боевик",
            ))
            .unwrap();
        store
            .upsert_title(&title_with_genre(
                "local-title:drama",
                "Drama Film",
                2015,
                6.0,
                "Драма",
            ))
            .unwrap();
        let movie_related = related(&state, &movie_id, None).await.unwrap();
        let items = movie_related["items"].as_array().unwrap();
        let ids: Vec<&str> = items
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["local-title:other2", "local-title:other"]);
        assert!(items
            .iter()
            .all(|item| !item["id"].as_str().unwrap().starts_with("tmdb:")));
        assert!(items[0].get("artwork").is_some());
        assert!(items[0].get("external_ids").is_some());
        let limited = related(&state, &movie_id, Some(1)).await.unwrap();
        assert_eq!(limited["items"].as_array().unwrap().len(), 1);
        assert_eq!(limited["items"][0]["id"], "local-title:other2");
        let clamped = related(&state, &movie_id, Some(0)).await.unwrap();
        assert_eq!(clamped["items"].as_array().unwrap().len(), 1);
        let too_many = related(&state, &movie_id, Some(500)).await.unwrap();
        assert_eq!(too_many["items"].as_array().unwrap().len(), 2);
        let series_related = related(&state, &series_id, None).await.unwrap();
        let series_ids: Vec<&str> = series_related["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect();
        assert_eq!(series_ids, vec!["local-title:drama"]);
        let related_missing = related(&state, "local-title:absent", None)
            .await
            .unwrap_err();
        assert_eq!(related_missing.status, StatusCode::NOT_FOUND);
        assert_eq!(related_missing.message, "title not found");

        let health = health(State(state.clone())).await.unwrap().0;
        assert_eq!(health["ok"], true);
        assert_eq!(health["catalog_titles"], 6);
        assert_eq!(
            health["metadata"],
            json!({"available": true, "provider": "tmdb", "reason": null})
        );
    }

    #[tokio::test]
    async fn missing_credential_scan_succeeds_and_reports_unavailable_without_changes() {
        let library = library();
        let store = Arc::new(Store::open(&library.db_path).unwrap());
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let media_path = library.media_dir.to_string_lossy().into_owned();

        let response = scan(&state, &media_path).await;
        assert_eq!(response["ok"], true);
        assert_eq!(response["scanned_files"], 4);
        assert_eq!(response["imported_titles"], 3);
        assert_eq!(response["imported_episodes"], 2);
        assert_eq!(response["linked_files"], 4);
        assert_eq!(response["catalog_total"], 3);
        assert_eq!(
            response["metadata"],
            json!({
                "available": false,
                "provider": null,
                "reason": "missing_credential",
                "status": "unavailable",
                "matched": 0,
                "unmatched": 0,
                "skipped": 0,
                "failed": 0,
                "episodes_imported": 0,
                "titles": []
            })
        );
        let health = health(State(state.clone())).await.unwrap().0;
        assert_eq!(
            health["metadata"],
            json!({"available": false, "provider": null, "reason": "missing_credential"})
        );
        assert_eq!(health["catalog_titles"], 3);

        // Scan-only stubs stay plain: no remote fields, ids or artwork.
        let all = store.list_all_titles().unwrap();
        assert_eq!(all.len(), 3);
        let movie = all
            .iter()
            .find(|title| {
                title.kind == MediaKind::Movie && title.title.en.as_deref() == Some("The Matrix")
            })
            .unwrap();
        let series = all
            .iter()
            .find(|title| title.kind == MediaKind::Series)
            .unwrap();
        for title in [movie, series] {
            assert!(title.id.starts_with("local-title:"));
            assert_eq!(title.external_ids, ExternalIds::default());
            assert_eq!(title.artwork, Artwork::default());
            assert_eq!(title.synopsis, None);
            assert!(title.genres.is_empty());
            assert_eq!(title.rating, None);
            assert_eq!(title.runtime_minutes, None);
            assert_eq!(title.original_title, None);
            assert!(title.directors.is_empty());
            assert!(title.cast.is_empty());
        }
        assert_eq!(series.seasons_count, Some(1));
        let episodes = store.list_episodes(&series.id).unwrap();
        assert_eq!(episodes.len(), 2);
        for episode in &episodes {
            assert_eq!(
                episode
                    .title
                    .get(Language::Ru)
                    .map(|title| title.starts_with("Серия ")),
                Some(true)
            );
            assert_eq!(episode.synopsis, None);
            assert_eq!(episode.runtime_minutes, None);
            assert_eq!(episode.air_date, None);
            assert_eq!(episode.still, None);
        }

        let movie_before = movie.clone();
        let refreshed = refresh(&state, &movie.id).await.unwrap();
        assert_eq!(refreshed["ok"], true);
        assert_eq!(
            refreshed["result"],
            json!({
                "title_id": movie.id,
                "status": "unavailable",
                "tmdb_id": null,
                "episodes_imported": 0,
                "error": null
            })
        );
        assert_eq!(
            refreshed["metadata"],
            json!({"available": false, "provider": null, "reason": "missing_credential"})
        );
        assert_eq!(store.get_title(&movie.id).unwrap().unwrap(), movie_before);
        let refreshed_series = refresh(&state, &series.id).await.unwrap();
        assert_eq!(refreshed_series["result"]["status"], "unavailable");
        assert_eq!(refreshed_series["result"]["episodes_imported"], 0);
        let related = related(&state, &movie.id, None).await.unwrap();
        assert_eq!(related["items"], json!([]));
    }

    #[tokio::test]
    async fn enrichment_failures_are_reported_as_partial_and_never_fail_the_scan() {
        let first_library = library();
        let mock = spawn_mock_tmdb(true, false).await;
        let store = Arc::new(Store::open(&first_library.db_path).unwrap());
        let state = state_with_provider(Arc::clone(&store), &mock);
        let media_path = first_library.media_dir.to_string_lossy().into_owned();

        let response = scan(&state, &media_path).await;
        assert_eq!(response["ok"], true);
        assert_eq!(response["imported_titles"], 3);
        assert_eq!(response["catalog_total"], 3);
        let metadata = &response["metadata"];
        assert_eq!(metadata["available"], true);
        assert_eq!(metadata["provider"], "tmdb");
        assert_eq!(metadata["reason"], Value::Null);
        assert_eq!(metadata["status"], "partial");
        assert_eq!(metadata["matched"], 0);
        assert_eq!(metadata["unmatched"], 1);
        assert_eq!(metadata["skipped"], 0);
        assert_eq!(metadata["failed"], 2);
        assert_eq!(metadata["episodes_imported"], 0);
        let entries = metadata["titles"].as_array().unwrap();
        assert_eq!(entries.len(), 3);
        let failed: Vec<&Value> = entries
            .iter()
            .filter(|entry| entry["status"] == "failed")
            .collect();
        assert_eq!(failed.len(), 2);
        for entry in &failed {
            assert_eq!(entry["tmdb_id"], Value::Null);
            assert_eq!(entry["episodes_imported"], 0);
            assert!(entry["error"]
                .as_str()
                .is_some_and(|error| !error.is_empty()));
            assert!(!entry["error"].as_str().unwrap().contains("test-key"));
        }
        let no_match = entries
            .iter()
            .find(|entry| entry["status"] == "no_match")
            .unwrap();
        assert_eq!(no_match["error"], Value::Null);
        let failed_movie = entries
            .iter()
            .find(|entry| {
                entry["status"] == "failed"
                    && store
                        .get_title(entry["title_id"].as_str().unwrap())
                        .unwrap()
                        .is_some_and(|title| title.kind == MediaKind::Movie)
            })
            .unwrap();
        let failed_movie_id = failed_movie["title_id"].as_str().unwrap().to_owned();

        // Nothing was overwritten or enriched for failing titles.
        let all = store.list_all_titles().unwrap();
        assert_eq!(all.len(), 3);
        for title in &all {
            assert_eq!(title.external_ids, ExternalIds::default());
            assert_eq!(title.artwork, Artwork::default());
            assert_eq!(title.synopsis, None);
            assert!(title.genres.is_empty());
        }
        let series = all
            .iter()
            .find(|title| title.kind == MediaKind::Series)
            .unwrap();
        for episode in store.list_episodes(&series.id).unwrap() {
            assert!(episode
                .title
                .get(Language::Ru)
                .unwrap()
                .starts_with("Серия "));
            assert_eq!(episode.still, None);
        }

        // Manual refresh reports the failure honestly and leaves the title as is.
        let before = store.get_title(&failed_movie_id).unwrap().unwrap();
        let refreshed = refresh(&state, &failed_movie_id).await.unwrap();
        assert_eq!(refreshed["ok"], true);
        assert_eq!(refreshed["result"]["title_id"], failed_movie_id.as_str());
        assert_eq!(refreshed["result"]["status"], "failed");
        assert_eq!(refreshed["result"]["tmdb_id"], Value::Null);
        assert_eq!(refreshed["result"]["episodes_imported"], 0);
        assert!(refreshed["result"]["error"]
            .as_str()
            .is_some_and(|error| !error.is_empty()));
        assert_eq!(refreshed["title"]["id"], failed_movie_id.as_str());
        assert_eq!(
            refreshed["metadata"],
            json!({"available": true, "provider": "tmdb", "reason": null})
        );
        assert_eq!(store.get_title(&failed_movie_id).unwrap().unwrap(), before);

        // A provider that fails search entirely still yields a 200 scan.
        let second_library = library();
        let search_down = spawn_mock_tmdb(false, true).await;
        let store = Arc::new(Store::open(&second_library.db_path).unwrap());
        let state = state_with_provider(Arc::clone(&store), &search_down);
        let media_path = second_library.media_dir.to_string_lossy().into_owned();
        let response = scan(&state, &media_path).await;
        assert_eq!(response["ok"], true);
        assert_eq!(response["imported_titles"], 3);
        assert_eq!(response["metadata"]["status"], "partial");
        assert_eq!(response["metadata"]["failed"], 3);
        assert_eq!(response["metadata"]["matched"], 0);
        assert_eq!(response["metadata"]["unmatched"], 0);
        assert_eq!(response["metadata"]["titles"].as_array().unwrap().len(), 3);
        for title in store.list_all_titles().unwrap() {
            assert_eq!(title.external_ids, ExternalIds::default());
            assert_eq!(title.artwork, Artwork::default());
        }
    }

    #[tokio::test]
    async fn demo_mode_rejects_manual_refresh_but_serves_related_from_memory() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .upsert_title(&title_with_genre(
                "local-title:a",
                "Alpha",
                2001,
                7.0,
                "Drama",
            ))
            .unwrap();
        store
            .upsert_title(&title_with_genre(
                "local-title:b",
                "Beta",
                2002,
                6.0,
                "drama",
            ))
            .unwrap();
        store
            .upsert_title(&title_with_genre(
                "local-title:c",
                "Gamma",
                2003,
                5.0,
                "Comedy",
            ))
            .unwrap();
        let state = state_without_provider(Arc::clone(&store), true, "demo_mode");

        let error = refresh(&state, "local-title:a").await.unwrap_err();
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert!(error.message.contains("demo"));
        assert_eq!(
            store.get_title("local-title:a").unwrap().unwrap(),
            title_with_genre("local-title:a", "Alpha", 2001, 7.0, "Drama")
        );
        let health = health(State(state.clone())).await.unwrap().0;
        assert_eq!(health["demo"], true);
        assert_eq!(
            health["metadata"],
            json!({"available": false, "provider": null, "reason": "demo_mode"})
        );
        let related = related(&state, "local-title:a", None).await.unwrap();
        let ids: Vec<&str> = related["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["local-title:b"]);
    }

    fn title_with_tmdb_id(id: &str, kind: MediaKind, tmdb: Option<u32>) -> Title {
        let mut title = title_with_genre(id, "Matrix Source", 1999, 8.0, "Drama");
        title.kind = kind;
        title.external_ids.tmdb = tmdb;
        title
    }

    async fn discover_call(
        state: &AppState,
        section: Option<&str>,
        limit: Option<usize>,
    ) -> Result<Value, ApiError> {
        discover(
            State(state.clone()),
            Ok(Query(DiscoverParams {
                section: section.map(str::to_owned),
                limit,
            })),
        )
        .await
        .map(|Json(value)| value)
    }

    async fn recommendations(
        state: &AppState,
        id: &str,
        limit: Option<usize>,
    ) -> Result<Value, ApiError> {
        title_recommendations(
            State(state.clone()),
            UrlPath(id.to_owned()),
            Ok(Query(RelatedParams { limit })),
        )
        .await
        .map(|Json(value)| value)
    }

    #[test]
    fn discovery_limits_use_defaults_and_clamp_to_range() {
        assert_eq!(clamp_discovery_limit(None, 20), 20);
        assert_eq!(clamp_discovery_limit(None, 12), 12);
        assert_eq!(clamp_discovery_limit(Some(0), 20), 1);
        assert_eq!(clamp_discovery_limit(Some(1), 20), 1);
        assert_eq!(clamp_discovery_limit(Some(37), 20), 37);
        assert_eq!(clamp_discovery_limit(Some(50), 20), 50);
        assert_eq!(clamp_discovery_limit(Some(51), 20), 50);
        assert_eq!(clamp_discovery_limit(Some(500), 12), 50);
    }

    #[tokio::test]
    async fn discover_serves_tmdb_shelves_with_catalog_title_shape() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = state_with_provider(Arc::clone(&store), &mock);

        let trending = discover_call(&state, None, None).await.unwrap();
        assert_eq!(trending["section"], "trending");
        assert_eq!(trending["available"], true);
        assert_eq!(trending["provider"], "tmdb");
        assert_eq!(trending["reason"], Value::Null);
        let items = trending["items"].as_array().unwrap();
        // Person entries, id 0 and blank titles are skipped safely.
        assert_eq!(items.len(), 2);
        assert_eq!(
            items[0],
            json!({
                "id": "tmdb:movie:603",
                "kind": "movie",
                "title": {"ru": "Матрица", "en": "The Matrix"},
                "original_title": "The Matrix",
                "year": 1999,
                "rating": 8.2_f32,
                "synopsis": {"ru": "Хакер Нео узнаёт правду."},
                "artwork": {
                    "poster": {"remote": "https://image.tmdb.org/t/p/w500/matrix-poster.jpg"},
                    "backdrop": {"remote": "https://image.tmdb.org/t/p/w1280/matrix-backdrop.jpg"}
                },
                "external_ids": {"tmdb": 603}
            })
        );
        assert_eq!(items[1]["id"], "tmdb:tv:1396");
        assert_eq!(items[1]["kind"], "series");
        assert_eq!(items[1]["title"]["ru"], "Образцовое шоу");
        assert_eq!(items[1]["title"]["en"], "Sample Show");
        assert_eq!(items[1]["year"], 2024);
        assert_eq!(
            items[1]["artwork"]["poster"]["remote"],
            "https://image.tmdb.org/t/p/w500/show-poster.jpg"
        );

        // The app's current language reaches TMDB as ru-RU.
        let calls = mock.calls.lock().unwrap().clone();
        assert_eq!(calls, vec!["list:trending/all/week:ru-RU:1"]);

        let movies = discover_call(&state, Some("movies"), Some(1))
            .await
            .unwrap();
        assert_eq!(movies["section"], "movies");
        assert_eq!(movies["items"].as_array().unwrap().len(), 1);
        assert_eq!(movies["items"][0]["id"], "tmdb:movie:550");

        let zero = discover_call(&state, Some("top_rated_movies"), Some(0))
            .await
            .unwrap();
        assert_eq!(zero["items"].as_array().unwrap().len(), 1);
        assert_eq!(zero["items"][0]["id"], "tmdb:movie:238");
        assert_eq!(
            zero["items"][0]["artwork"]["backdrop"]["remote"],
            "https://image.tmdb.org/t/p/w1280/shaw-backdrop.jpg"
        );

        let top_series = discover_call(&state, Some("top_rated_series"), Some(500))
            .await
            .unwrap();
        assert_eq!(top_series["items"][0]["id"], "tmdb:tv:1396");

        let series = discover_call(&state, Some("series"), None).await.unwrap();
        assert_eq!(series["items"][0]["id"], "tmdb:tv:1399");

        let calls = mock.calls.lock().unwrap().clone();
        assert!(calls.contains(&"list:movie/popular:ru-RU:1".to_owned()));
        assert!(calls.contains(&"list:tv/popular:ru-RU:1".to_owned()));
        assert!(calls.contains(&"list:movie/top_rated:ru-RU:1".to_owned()));
        assert!(calls.contains(&"list:tv/top_rated:ru-RU:1".to_owned()));
    }

    #[tokio::test]
    async fn discover_rejects_unknown_sections_with_json_400() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = state_with_provider(store, &mock);
        let error = discover_call(&state, Some("new_releases"), None)
            .await
            .unwrap_err();
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert!(error.message.contains("unknown section"));
        assert_eq!(error.into_response().status(), StatusCode::BAD_REQUEST);
        let error = discover_call(&state, Some(""), None).await.unwrap_err();
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert!(mock.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn discover_and_recommendations_degrade_without_500() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let demo = state_without_provider(Arc::clone(&store), true, "demo_mode");
        assert_eq!(
            discover_call(&demo, Some("movies"), None).await.unwrap(),
            json!({
                "section": "movies", "available": false, "provider": null,
                "reason": "demo_mode", "items": []
            })
        );
        let missing = state_without_provider(Arc::clone(&store), false, "missing_credential");
        assert_eq!(
            discover_call(&missing, None, None).await.unwrap(),
            json!({
                "section": "trending", "available": false, "provider": null,
                "reason": "missing_credential", "items": []
            })
        );

        // Upstream failure degrades to provider_error with HTTP 200.
        let failing = spawn_mock_tmdb_with_lists(false, false, true).await;
        let state = state_with_provider(Arc::clone(&store), &failing);
        assert_eq!(
            discover_call(&state, Some("series"), None).await.unwrap(),
            json!({
                "section": "series", "available": false, "provider": null,
                "reason": "provider_error", "items": []
            })
        );

        // A rejected credential is reported as invalid_credential.
        let mock = spawn_mock_tmdb(false, false).await;
        let bad_client =
            TmdbClient::with_base_url(TmdbAuth::ApiKey("wrong-key".into()), &mock.base_url)
                .unwrap();
        let bad_state = AppState {
            store: Arc::clone(&store),
            demo: false,
            metadata: Some(Arc::new(bad_client)),
            metadata_reason: None,
            discovery: Arc::new(DiscoveryCache::default()),
            titles_epoch: Arc::new(AtomicU64::new(1)),
            titles_cache: Arc::new(TitlesCache::default()),
            subtitle_cache: Arc::new(Mutex::new(HashMap::new())),
            subtitles_remote: None,
            subtitle_cache_dir: std::env::temp_dir().join("kadr-test-subtitle-cache"),
            timeline_cache_dir: std::env::temp_dir().join("kadr-test-trickplay-cache"),
            remote: crate::remote::RemoteHub::disabled(),
            index: None,
            index_gz: None,
            index_etag: None,
            ui_path: PathBuf::from("ui/dist/index.html"),
            started: Instant::now(),
            plugins: Arc::new(sc_plugin_host::PluginManager::for_tests(&std::env::temp_dir(), &std::env::temp_dir().join("kadr-test-no-plugins"))),
        };
        assert_eq!(
            discover_call(&bad_state, None, None).await.unwrap(),
            json!({
                "section": "trending", "available": false, "provider": null,
                "reason": "invalid_credential", "items": []
            })
        );
        store
            .upsert_title(&title_with_tmdb_id(
                "local:bad-cred",
                MediaKind::Movie,
                Some(603),
            ))
            .unwrap();
        assert_eq!(
            recommendations(&bad_state, "local:bad-cred", None)
                .await
                .unwrap(),
            json!({
                "available": false, "provider": null,
                "reason": "invalid_credential", "items": []
            })
        );
    }

    #[tokio::test]
    async fn discover_cache_reuses_tmdb_responses_for_five_minutes() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = state_with_provider(store, &mock);

        let first = discover_call(&state, Some("movies"), Some(10))
            .await
            .unwrap();
        let second = discover_call(&state, Some("movies"), Some(10))
            .await
            .unwrap();
        assert_eq!(first, second);
        assert_eq!(mock.calls.lock().unwrap().len(), 1);

        // A different limit is a different cache key.
        discover_call(&state, Some("movies"), Some(1))
            .await
            .unwrap();
        assert_eq!(mock.calls.lock().unwrap().len(), 2);
        // A different section is a different cache key.
        discover_call(&state, Some("series"), Some(10))
            .await
            .unwrap();
        assert_eq!(mock.calls.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn recommendations_follow_local_tmdb_ids_and_skip_invalid_entries() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .upsert_title(&title_with_tmdb_id(
                "local:matrix-movie",
                MediaKind::Movie,
                Some(603),
            ))
            .unwrap();
        store
            .upsert_title(&title_with_tmdb_id(
                "local:sample-series",
                MediaKind::Series,
                Some(1396),
            ))
            .unwrap();
        store
            .upsert_title(&title_with_tmdb_id("local:no-tmdb", MediaKind::Movie, None))
            .unwrap();
        let state = state_with_provider(store, &mock);

        let movie = recommendations(&state, "local:matrix-movie", None)
            .await
            .unwrap();
        assert_eq!(
            movie,
            json!({
                "available": true,
                "provider": "tmdb",
                "reason": null,
                "items": [{
                    "id": "tmdb:movie:604",
                    "kind": "movie",
                    "title": {"ru": "Матрица: Перезагрузка", "en": "The Matrix Reloaded"},
                    "original_title": "The Matrix Reloaded",
                    "year": 2003,
                    "rating": 7.2_f32,
                    "synopsis": {"ru": "Продолжение."},
                    "artwork": {
                        "poster": {"remote": "https://image.tmdb.org/t/p/w500/reloaded.jpg"},
                        "backdrop": {"remote": "https://image.tmdb.org/t/p/w1280/reloaded-b.jpg"}
                    },
                    "external_ids": {"tmdb": 604}
                }]
            })
        );

        let series = recommendations(&state, "local:sample-series", Some(1))
            .await
            .unwrap();
        assert_eq!(series["available"], true);
        assert_eq!(series["provider"], "tmdb");
        assert_eq!(series["items"].as_array().unwrap().len(), 1);
        assert_eq!(series["items"][0]["id"], "tmdb:tv:1400");
        assert_eq!(series["items"][0]["kind"], "series");

        let no_tmdb = recommendations(&state, "local:no-tmdb", None)
            .await
            .unwrap();
        assert_eq!(
            no_tmdb,
            json!({
                "available": true, "provider": "tmdb", "reason": "not_matched",
                "items": []
            })
        );

        let calls = mock.calls.lock().unwrap().clone();
        assert!(calls.contains(&"recommendations:movie/603/recommendations:ru-RU".to_owned()));
        assert!(calls.contains(&"recommendations:tv/1396/recommendations:ru-RU".to_owned()));

        // Repeat call is served from the cache.
        recommendations(&state, "local:matrix-movie", None)
            .await
            .unwrap();
        assert_eq!(mock.calls.lock().unwrap().len(), 2);

        let missing = recommendations(&state, "local-title:absent", None)
            .await
            .unwrap_err();
        assert_eq!(missing.status, StatusCode::NOT_FOUND);
        assert_eq!(missing.message, "title not found");
    }

    #[tokio::test]
    async fn recommendations_without_provider_report_unavailable_or_empty() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .upsert_title(&title_with_tmdb_id(
                "local:matrix-movie",
                MediaKind::Movie,
                Some(603),
            ))
            .unwrap();
        let demo = state_without_provider(Arc::clone(&store), true, "demo_mode");
        assert_eq!(
            recommendations(&demo, "local:matrix-movie", None)
                .await
                .unwrap(),
            json!({
                "available": false, "provider": null,
                "reason": "demo_mode", "items": []
            })
        );
        let missing = state_without_provider(Arc::clone(&store), false, "missing_credential");
        assert_eq!(
            recommendations(&missing, "local:matrix-movie", None)
                .await
                .unwrap(),
            json!({
                "available": false, "provider": null,
                "reason": "missing_credential", "items": []
            })
        );
        // Unknown ids still 404 even in demo mode.
        let error = recommendations(&demo, "local-title:absent", None)
            .await
            .unwrap_err();
        assert_eq!(error.status, StatusCode::NOT_FOUND);
    }

    fn progress_put_call(
        state: &AppState,
        item_id: &str,
        body: Value,
    ) -> impl std::future::Future<Output = Result<Json<WatchProgress>, ApiError>> {
        let state = state.clone();
        let item = item_id.to_owned();
        async move {
            let payload: Result<Json<ProgressInput>, JsonRejection> =
                Ok(Json(serde_json::from_value(body).unwrap()));
            progress_put(State(state), UrlPath(item), payload).await
        }
    }

    #[tokio::test]
    async fn progress_put_accepts_only_existing_catalog_targets() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut movie = title_with_genre("local:movie", "Movie", 2020, 7.0, "Drama");
        movie.kind = MediaKind::Movie;
        store.upsert_title(&movie).unwrap();
        let mut series = title_with_genre("local:series", "Series", 2021, 8.0, "Drama");
        series.kind = MediaKind::Series;
        series.seasons_count = Some(1);
        store.upsert_title(&series).unwrap();
        let episode = sc_core::Episode {
            id: "local:series:s01e01".into(),
            title_id: "local:series".into(),
            season: 1,
            episode: 1,
            title: LocalizedText::both("Серия 1", "Episode 1"),
            synopsis: None,
            runtime_minutes: Some(45),
            air_date: None,
            still: None,
        };
        store.upsert_episode(&episode).unwrap();
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");

        // Movie progress works only under its own id.
        let ok = progress_put_call(
            &state,
            "local:movie",
            json!({"title_id": "local:movie", "position_secs": 30.0, "duration_secs": 1000.0}),
        )
        .await
        .unwrap();
        assert_eq!(ok.0.item_id, "local:movie");
        let wrong_movie_id = progress_put_call(
            &state,
            "arbitrary-id",
            json!({"title_id": "local:movie", "position_secs": 30.0, "duration_secs": 1000.0}),
        )
        .await
        .unwrap_err();
        assert_eq!(wrong_movie_id.status, StatusCode::BAD_REQUEST);

        // A series cannot carry movie-style progress, and episode progress
        // must name an existing episode of that title.
        let series_as_movie = progress_put_call(
            &state,
            "local:series",
            json!({"title_id": "local:series", "position_secs": 30.0, "duration_secs": 1000.0}),
        )
        .await
        .unwrap_err();
        assert_eq!(series_as_movie.status, StatusCode::BAD_REQUEST);
        let invented_episode = progress_put_call(
            &state,
            "local:series:s03e09",
            json!({"title_id": "local:series", "episode_id": "local:series:s03e09",
                   "season": 3, "episode": 9, "position_secs": 30.0, "duration_secs": 1000.0}),
        )
        .await
        .unwrap_err();
        assert_eq!(invented_episode.status, StatusCode::BAD_REQUEST);
        let wrong_numbers = progress_put_call(
            &state,
            "local:series:s01e01",
            json!({"title_id": "local:series", "episode_id": "local:series:s01e01",
                   "season": 1, "episode": 2, "position_secs": 30.0, "duration_secs": 1000.0}),
        )
        .await
        .unwrap_err();
        assert_eq!(wrong_numbers.status, StatusCode::BAD_REQUEST);
        let movie_episode = progress_put_call(
            &state,
            "local:series:s01e01",
            json!({"title_id": "local:movie", "episode_id": "local:series:s01e01",
                   "season": 1, "episode": 1, "position_secs": 30.0, "duration_secs": 1000.0}),
        )
        .await
        .unwrap_err();
        assert_eq!(movie_episode.status, StatusCode::BAD_REQUEST);
        // Unknown title still 404.
        let unknown_title = progress_put_call(
            &state,
            "local:missing",
            json!({"title_id": "local:missing", "position_secs": 30.0, "duration_secs": 1000.0}),
        )
        .await
        .unwrap_err();
        assert_eq!(unknown_title.status, StatusCode::NOT_FOUND);

        // Valid episode progress also stores optional track metadata.
        let episode_progress = progress_put_call(
            &state,
            "local:series:s01e01",
            json!({"title_id": "local:series", "episode_id": "local:series:s01e01",
                   "season": 1, "episode": 1, "position_secs": 30.0, "duration_secs": 1000.0,
                   "audio_track": "rus", "subtitle_track": "local-sub:abc",
                   "subtitle_offset_ms": -250}),
        )
        .await
        .unwrap();
        assert_eq!(episode_progress.0.audio_track.as_deref(), Some("rus"));
        assert_eq!(episode_progress.0.subtitle_track.as_deref(), Some("local-sub:abc"));
        assert_eq!(episode_progress.0.subtitle_offset_ms, -250);
        assert!(store.get_progress("arbitrary-id").unwrap().is_none());
        assert!(store.get_progress("local:series:s03e09").unwrap().is_none());
        let bad_offset = progress_put_call(
            &state,
            "local:movie",
            json!({"title_id": "local:movie", "position_secs": 30.0, "duration_secs": 1000.0,
                   "subtitle_offset_ms": 9_999_999}),
        )
        .await
        .unwrap_err();
        assert_eq!(bad_offset.status, StatusCode::BAD_REQUEST);
    }

    /// Raw HTTP/1.1 request against a real loopback listener built by `build_app`.
    async fn raw_http(address: SocketAddr, method: &str, path: &str, content_type: Option<&str>, body: &str) -> (u16, Value) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
        let mut request = format!("{method} {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n");
        if let Some(content_type) = content_type {
            request.push_str(&format!("Content-Type: {content_type}\r\n"));
        }
        request.push_str(&format!("Content-Length: {}\r\n\r\n{body}", body.len()));
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        let text = String::from_utf8_lossy(&response).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").unwrap_or((text.as_str(), ""));
        let status: u16 = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        (status, serde_json::from_str(body).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn progress_post_is_an_alias_of_put_and_accepts_sendbeacon_text_plain() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut movie = title_with_genre("local:beacon-film", "Beacon Film", 2020, 7.5, "Drama");
        movie.kind = MediaKind::Movie;
        store.upsert_title(&movie).unwrap();
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let app = build_app(state);
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let path = "/api/progress/local:beacon-film";

        // navigator.sendBeacon(String) sends POST with text/plain;charset=UTF-8 and a JSON string.
        let payload = json!({"title_id": "local:beacon-film", "episode_id": null, "season": null, "episode": null,
                             "position_secs": 754.25, "duration_secs": 7200.0, "speed": 1.0, "watched": false}).to_string();
        let (status, body) = raw_http(address, "POST", path, Some("text/plain;charset=UTF-8"), &payload).await;
        assert_eq!(status, 200, "POST must not be 405 any more: {body}");
        assert_eq!(body["item_id"], "local:beacon-film");
        assert_eq!(body["title_id"], "local:beacon-film");
        assert_eq!(body["position_secs"], 754.25);
        assert_eq!(body["duration_secs"], 7200.0);
        assert_eq!(body["watched"], false);
        let stored = store.get_progress("local:beacon-film").unwrap().unwrap();
        assert_eq!(stored.position_secs, 754.25);

        // No Content-Type at all is accepted too (same bytes-based parsing).
        let (status, body) = raw_http(address, "POST", path, None, &payload).await;
        assert_eq!(status, 200, "{body}");
        // Non-watched save; progress below 90% stays unwatched; now save past 90% -> watched flips.
        let late = json!({"title_id": "local:beacon-film", "position_secs": 7000.0, "duration_secs": 7200.0}).to_string();
        let (status, body) = raw_http(address, "POST", path, Some("text/plain;charset=UTF-8"), &late).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["watched"], true);

        // Same semantics as PUT/PATCH: body item_id must match the URL, validation errors are 400, unknown title 404.
        let mismatch = json!({"title_id": "local:beacon-film", "item_id": "local:other", "position_secs": 1.0, "duration_secs": 10.0}).to_string();
        let (status, body) = raw_http(address, "POST", path, Some("text/plain;charset=UTF-8"), &mismatch).await;
        assert_eq!(status, 400, "{body}");
        assert!(body["error"].as_str().unwrap().contains("must equal"), "{body}");
        let (status, body) = raw_http(address, "POST", path, Some("text/plain;charset=UTF-8"), "{not json").await;
        assert_eq!(status, 400, "{body}");
        let (status, body) = raw_http(address, "POST", path, Some("application/json"), "{}").await;
        assert_eq!(status, 400, "missing required fields are rejected like PUT: {body}");
        let (status, _) = raw_http(address, "POST", "/api/progress/local:ghost-film", Some("text/plain;charset=UTF-8"), &json!({"title_id": "local:ghost-film", "position_secs": 1.0, "duration_secs": 10.0}).to_string()).await;
        assert_eq!(status, 404);
        // The existing verbs and GET keep working unchanged.
        let put_payload = json!({"title_id": "local:beacon-film", "position_secs": 123.0, "duration_secs": 7200.0}).to_string();
        let (status, body) = raw_http(address, "PUT", path, Some("application/json"), &put_payload).await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["position_secs"], 123.0);
        assert_eq!(body["watched"], false);
        let (status, body) = raw_http(address, "PATCH", path, Some("application/json"), &put_payload).await;
        assert_eq!(status, 200, "{body}");
        let (status, body) = raw_http(address, "GET", path, None, "").await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["progress"]["position_secs"], 123.0);
        // Cross-origin POST (sendBeacon from a foreign page) is still rejected by the origin guard.
        {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
            let request = format!("POST {path} HTTP/1.1\r\nHost: {address}\r\nOrigin: http://evil.example\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{put_payload}", put_payload.len());
            stream.write_all(request.as_bytes()).await.unwrap();
            let mut response = Vec::new();
            stream.read_to_end(&mut response).await.unwrap();
            let text = String::from_utf8_lossy(&response);
            assert!(text.starts_with("HTTP/1.1 403"), "{text}");
        }
        server.abort();
    }

    #[tokio::test]
    async fn remote_state_wrong_types_are_400_not_422_over_http() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = state_with_remote(Arc::clone(&store));
        let app = build_app(state);
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let path = "/api/remote/state";
        // Wrong JSON types used to surface as 422 (axum Json rejection); the contract says 400.
        for body in [
            json!({"title": "x", "playing": "yes", "position": 5, "duration": 100}).to_string(),
            json!({"title": "x", "playing": true, "position": "5", "duration": 100}).to_string(),
            json!({"title": 42, "playing": true, "position": 5, "duration": 100}).to_string(),
            json!({"title": "x", "playing": true, "position": 5}).to_string(),
            json!({"title": "x", "playing": true, "position": 5, "duration": 100, "extra": "ignored"}).to_string(),
        ] {
            let (status, parsed) = raw_http(address, "POST", path, Some("application/json"), &body).await;
            if body.contains("extra") {
                // Unknown fields are ignored (serde default) -> a valid state.
                assert_eq!(status, 200, "{body}: {parsed}");
                assert_eq!(parsed["state"]["title"], "x");
                tokio::time::sleep(Duration::from_millis(270)).await;
                continue;
            }
            assert_eq!(status, 400, "{body}: {parsed}");
            assert!(parsed["error"].as_str().is_some_and(|text| !text.is_empty()), "{parsed}");
        }
        let (status, parsed) = raw_http(address, "POST", path, Some("application/json"), "{broken").await;
        assert_eq!(status, 400, "{parsed}");
        // Semantic errors and nondisabled-but-bad input stay 400 as well.
        tokio::time::sleep(Duration::from_millis(270)).await;
        let (status, parsed) = raw_http(address, "POST", path, Some("application/json"), &json!({"title": "x", "playing": true, "position": 500, "duration": 10}).to_string()).await;
        assert_eq!(status, 400, "{parsed}");
        // A valid state after all those bad ones still works.
        tokio::time::sleep(Duration::from_millis(270)).await;
        let (status, parsed) = raw_http(address, "POST", path, Some("application/json"), &json!({"title": "ok", "playing": true, "position": 5, "duration": 100}).to_string()).await;
        assert_eq!(status, 200, "{parsed}");
        assert_eq!(parsed["state"]["title"], "ok");
        server.abort();
    }

    #[test]
    fn protected_scan_roots_are_rejected_lexically() {
        for blocked in [
            "C:\\Windows",
            "C:\\WINDOWS\\System32",
            "c:/windows/Media",
            "C:\\Program Files",
            "C:\\Program Files (x86)\\Common Files",
            "C:\\ProgramData\\Vendor",
            "C:\\Users\\alice\\AppData\\Roaming",
            "C:\\Users\\alice",
            "D:\\Games\\node_modules\\pkg",
            "E:\\System Volume Information",
            "F:\\$RECYCLE.BIN",
            "C:\\",
            "D:",
            "\\\\?\\C:\\Windows\\System32",
            "\\\\server\\share\\Movies",
        ] {
            assert!(
                protected_scan_reason(Path::new(blocked)).is_some(),
                "{blocked} must be protected"
            );
        }
        for raw in ["D:", "D:\\", "c:/", "E:"] {
            assert!(is_bare_drive_or_root(raw), "{raw} must be rejected before resolving");
        }
        for raw in ["D:\\Media", "D:\\Media\\", "C:\\Users\\alice\\Videos"] {
            assert!(!is_bare_drive_or_root(raw), "{raw} is a folder path, not a drive");
        }
        for allowed in [
            "D:\\Media\\Movies",
            "D:\\Movies",
            "C:\\Users\\alice\\Videos",
            "C:\\Users\\alice\\Downloads\\Films 2024",
            "E:\\private cinema\\Кино",
            "D:\\Demo\\library",
        ] {
            assert!(
                protected_scan_reason(Path::new(allowed)).is_none(),
                "{allowed} must stay scannable"
            );
        }
    }

    #[tokio::test]
    async fn scan_explicit_files_imports_without_folder_listing() {
        let library = library();
        let store = Arc::new(Store::open(&library.db_path).unwrap());
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let files = vec![
            library
                .media_dir
                .join("The Matrix (1999).mkv")
                .to_string_lossy()
                .into_owned(),
            library
                .media_dir
                .join("No Metadata Film (2021).mkv")
                .to_string_lossy()
                .into_owned(),
            library
                .media_dir
                .join("missing.mp4")
                .to_string_lossy()
                .into_owned(),
            library
                .media_dir
                .join("notes.txt")
                .to_string_lossy()
                .into_owned(),
        ];
        let result = library_scan(
            State(state.clone()),
            Ok(Json(ScanInput {
                path: String::new(),
                name: None,
                files,
            })),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(result["ok"], true);
        assert_eq!(result["scanned_files"], 2);
        assert_eq!(result["linked_files"], 2);
        assert_eq!(result["added_files"], 2);
        assert_eq!(result["imported_titles"], 2);
        assert_eq!(result["removed_files"], 0);
        assert_eq!(result["catalog_total"], 2);
        let linked = store.list_library_files().unwrap();
        assert_eq!(linked.len(), 2);
        assert!(linked
            .iter()
            .all(|file| !file.path.ends_with("missing.mp4") && !file.path.ends_with("notes.txt")));
    }

    #[tokio::test]
    async fn scan_reports_only_real_imports_and_prunes_vanished_files() {
        let library = library();
        let store = Arc::new(Store::open(&library.db_path).unwrap());
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let media_path = library.media_dir.to_string_lossy().into_owned();

        let first = scan(&state, &media_path).await;
        assert_eq!(first["imported_titles"], 3);
        assert_eq!(first["imported_episodes"], 2);
        assert_eq!(first["existing_episodes"], 0);
        assert_eq!(first["linked_files"], 4);
        assert_eq!(first["added_files"], 4);
        assert_eq!(first["removed_files"], 0);

        let second = scan(&state, &media_path).await;
        assert_eq!(second["imported_titles"], 0);
        assert_eq!(second["imported_episodes"], 0);
        assert_eq!(second["existing_episodes"], 2);
        assert_eq!(second["added_files"], 0);
        assert_eq!(second["removed_files"], 0);
        assert_eq!(second["catalog_total"], 3);

        // A deleted video disappears from the index on the next scan; the
        // title and its other files stay.
        std::fs::remove_file(library.media_dir.join("The Matrix (1999).mkv")).unwrap();
        let third = scan(&state, &media_path).await;
        assert_eq!(third["scanned_files"], 3);
        assert_eq!(third["removed_files"], 1);
        assert_eq!(third["linked_files"], 3);
        assert_eq!(third["imported_titles"], 0);
        let remaining = store.list_library_files().unwrap();
        assert_eq!(remaining.len(), 3);
        assert!(!remaining
            .iter()
            .any(|file| file.path.ends_with("The Matrix (1999).mkv")));
    }

    #[tokio::test]
    async fn subtitle_track_endpoint_emits_escaped_webvtt() {
        let library = library();
        let store = Arc::new(Store::open(&library.db_path).unwrap());
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let media_path = library.media_dir.to_string_lossy().into_owned();
        scan(&state, &media_path).await;
        std::fs::write(
            library.media_dir.join("The Matrix (1999).ru.srt"),
            "1\r\n00:00:01,000 --> 00:00:03,000\r\nFish & Chips <i>today</i> --> next\r\n",
        )
        .unwrap();
        let subject = store.get_title(&library_title_id(&sc_sources::LocalMediaFile {
            id: String::new(),
            path: library.media_dir.join("The Matrix (1999).mkv"),
            title: "The Matrix".into(),
            year: Some(1999),
            kind: MediaKind::Movie,
            season: None,
            episode: None,
            size_bytes: 0,
        }));
        assert!(subject.unwrap().is_some());
        let file = store
            .list_library_files()
            .unwrap()
            .into_iter()
            .find(|file| file.path.ends_with("The Matrix (1999).mkv"))
            .unwrap();
        let source_id = format!("local:{}", stable_hash(&file.path));
        let tracks = play_subtitles(State(state.clone()), UrlPath(source_id.clone()), HeaderMap::new())
            .await
            .unwrap()
            .0;
        let items = tracks["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["language"], "ru");
        let track_id = items[0]["id"].as_str().unwrap().to_owned();
        let response = play_subtitle_track(State(state), UrlPath((source_id, track_id))).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.starts_with("WEBVTT\n\n"));
        assert!(text.contains("Fish &amp; Chips today --&gt; next"), "{text}");
        assert_eq!(text.matches("\n\n").count(), 2);
    }

    #[tokio::test]
    async fn sources_payload_explains_empty_and_missing_states() {
        let directory = test_media_tempdir();
        let media_dir = directory.path().join("media");
        std::fs::create_dir_all(&media_dir).unwrap();
        let db_path = directory.path().join("sources-states.db");
        let store = Arc::new(Store::open(&db_path).unwrap());
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let title = title_with_genre("local:matrix", "The Matrix", 1999, 8.0, "Sci-Fi");
        store.upsert_title(&title).unwrap();
        let media_path = media_dir.to_string_lossy().into_owned();

        // Nothing scanned yet: library_empty.
        let empty = title_sources(State(state.clone()), UrlPath("local:matrix".into()))
            .await
            .unwrap()
            .0;
        assert_eq!(empty["items"].as_array().unwrap().len(), 0);
        assert_eq!(empty["code"], "library_empty");
        assert_eq!(empty["total"], 0);
        assert_eq!(empty["playable_count"], 0);
        assert!(!empty["hint"].as_str().unwrap().is_empty());

        // Files exist but none matches this title: no_matching_files.
        std::fs::write(media_dir.join("Other Film (2001).mkv"), b"x").unwrap();
        scan(&state, &media_path).await;
        let unrelated = title_sources(State(state.clone()), UrlPath("local:matrix".into()))
            .await
            .unwrap()
            .0;
        assert_eq!(unrelated["items"].as_array().unwrap().len(), 0);
        assert_eq!(unrelated["code"], "no_matching_files");
        assert_eq!(unrelated["total"], 0);
        assert_eq!(unrelated["playable_count"], 0);
        assert_ne!(unrelated["hint"], empty["hint"]);

        // A matching file exists and plays.
        std::fs::write(media_dir.join("The Matrix (1999).mkv"), b"x").unwrap();
        let report = scan(&state, &media_path).await;
        assert_eq!(report["added_files"], 1);
        assert_eq!(report["removed_files"], 0);
        let ok = title_sources(State(state.clone()), UrlPath("local:matrix".into()))
            .await
            .unwrap()
            .0;
        assert_eq!(ok["code"], "ok");
        assert_eq!(ok["hint"], "");
        assert_eq!(ok["total"], 1);
        assert_eq!(ok["playable_count"], 1);
        assert_eq!(ok["items"][0]["playable"], true);

        // The file vanished after linking: files_missing.
        std::fs::remove_file(media_dir.join("The Matrix (1999).mkv")).unwrap();
        let missing = title_sources(State(state), UrlPath("local:matrix".into()))
            .await
            .unwrap()
            .0;
        assert_eq!(missing["code"], "files_missing");
        assert_eq!(missing["total"], 1);
        assert_eq!(missing["playable_count"], 0);
        assert_eq!(missing["items"][0]["playable"], false);
        assert!(!missing["hint"].as_str().unwrap().is_empty());
    }

    #[tokio::test]
    async fn bulk_metadata_refresh_enriches_unmatched_titles_and_skips_the_rest() {
        let library = library();
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open(&library.db_path).unwrap());
        let state = state_with_provider(Arc::clone(&store), &mock);

        // A catalog title without TMDB ids gets matched through strict search.
        let mut matrix = title_with_genre("local:matrix", "The Matrix", 1999, 7.0, "Sci-Fi");
        matrix.title = LocalizedText::en_only("The Matrix");
        matrix.external_ids.tmdb = None;
        store.upsert_title(&matrix).unwrap();
        let mut unrelated = title_with_genre("local:no-match", "Completely Different", 2011, 6.0, "Drama");
        unrelated.external_ids.tmdb = None;
        store.upsert_title(&unrelated).unwrap();
        assert_eq!(
            recommendations(&state, "local:matrix", None).await.unwrap()["reason"],
            "not_matched"
        );

        let report = library_metadata_refresh(State(state.clone())).await.unwrap().0;
        assert_eq!(report["ok"], true);
        assert_eq!(report["metadata"]["available"], true);
        assert_eq!(report["metadata"]["status"], "ok");
        assert_eq!(report["metadata"]["matched"], 1);
        assert_eq!(report["metadata"]["unmatched"], 1);
        assert_eq!(report["metadata"]["failed"], 0);
        let stored = store.get_title("local:matrix").unwrap().unwrap();
        assert_eq!(stored.external_ids.tmdb, Some(603), "local id is preserved");
        assert_eq!(stored.id, "local:matrix");
        assert_eq!(stored.title.get(Language::Ru), Some("Матрица"));
        // Recommendations now work for the matched title.
        let recs = recommendations(&state, "local:matrix", None).await.unwrap();
        assert_eq!(recs["reason"], Value::Null);
        assert_eq!(recs["items"][0]["id"], "tmdb:movie:604");

        // Second run is idempotent: the matched title is skipped, no overwrite.
        let before = mock.calls.lock().unwrap().len();
        let again = library_metadata_refresh(State(state.clone())).await.unwrap().0;
        assert_eq!(again["metadata"]["skipped"], 1);
        assert_eq!(again["metadata"]["matched"], 0);
        assert_eq!(store.get_title("local:matrix").unwrap().unwrap(), stored);
        assert!(mock.calls.lock().unwrap().len() > before, "unmatched title is retried");
    }

    #[tokio::test]
    async fn bulk_metadata_refresh_without_provider_touches_nothing() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let matrix = title_with_tmdb_id("local:matrix", MediaKind::Movie, None);
        store.upsert_title(&matrix).unwrap();
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let report = library_metadata_refresh(State(state.clone())).await.unwrap().0;
        assert_eq!(report["metadata"]["available"], false);
        assert_eq!(report["metadata"]["reason"], "missing_credential");
        assert_eq!(report["metadata"]["matched"], 0);
        assert_eq!(store.get_title("local:matrix").unwrap().unwrap(), matrix);

        let demo = state_without_provider(Arc::clone(&store), true, "demo_mode");
        let error = library_metadata_refresh(State(demo)).await.unwrap_err();
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
    }

    fn title_named(id: &str, ru: &str, en: &str, year: u16, rating: f32, genres: &[&str]) -> Title {
        let mut title = title_with_genre(id, ru, year, rating, genres.first().copied().unwrap_or("Drama"));
        title.title = LocalizedText::both(ru, en);
        title.original_title = Some(en.to_owned());
        title.genres = genres
            .iter()
            .map(|genre| Genre {
                name: LocalizedText::both(genre.to_lowercase(), genre.to_lowercase()),
            })
            .collect();
        title
    }

    async fn catalog_call(state: &AppState, params: CatalogParams) -> Result<Value, ApiError> {
        catalog(State(state.clone()), Ok(Query(params)))
            .await
            .map(|Json(value)| value)
    }

    fn plain_catalog_params(q: Option<&str>) -> CatalogParams {
        CatalogParams {
            q: q.map(str::to_owned),
            kind: None,
            limit: None,
            genre: None,
            year_from: None,
            year_to: None,
            min_rating: None,
            sort: None,
            tag: None,
        }
    }

    fn ids_of(value: &Value) -> Vec<String> {
        value["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap().to_owned())
            .collect()
    }

    #[tokio::test]
    async fn catalog_endpoint_exposes_filters_sort_and_total() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        for title in [
            title_named("local:a", "Яблоко", "Apple", 2001, 7.0, &["Драма"]),
            title_named("local:b", "Арбуз", "Watermelon", 2010, 8.5, &["Драма", "Комедия"]),
            title_named("local:c", "Ёлка", "Fir", 1999, 6.0, &["Мелодрама"]),
            title_named("local:d", "Ель", "Spruce", 1999, 9.0, &["Драма"]),
            title_named("local:e", "Жук", "Beetle", 2020, 5.0, &["Драмеди"]),
        ] {
            store.upsert_title(&title).unwrap();
        }
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");

        // Default (no params) keeps TitleAsc with Cyrillic alphabetical order.
        let all = catalog_call(&state, plain_catalog_params(None)).await.unwrap();
        assert_eq!(ids_of(&all), vec!["local:b", "local:d", "local:c", "local:e", "local:a"]);
        assert_eq!(all["total"], 5);
        assert_eq!(all["sort"], "title_asc");

        // Genre filter matches whole tokens: "драма" must not select "мелодрама"/"драмеди".
        let drama = catalog_call(&state, CatalogParams { genre: Some("Драма".into()), ..plain_catalog_params(None) }).await.unwrap();
        // Default order is TitleAsc: Арбуз, Ель, Яблоко.
        assert_eq!(ids_of(&drama), vec!["local:b", "local:d", "local:a"]);
        assert_eq!(drama["total"], 3);
        let melodrama = catalog_call(&state, CatalogParams { genre: Some("мелодрама".into()), ..plain_catalog_params(None) }).await.unwrap();
        assert_eq!(ids_of(&melodrama), vec!["local:c"]);
        let none = catalog_call(&state, CatalogParams { genre: Some("дра".into()), ..plain_catalog_params(None) }).await.unwrap();
        assert_eq!(ids_of(&none), Vec::<String>::new());
        assert_eq!(none["total"], 0);

        // Numeric filters work, reversed year bounds are swapped by normalization.
        let filtered = catalog_call(&state, CatalogParams {
            year_from: Some(2010), year_to: Some(1999), min_rating: Some(6.0),
            sort: Some("rating_desc".into()), ..plain_catalog_params(None)
        }).await.unwrap();
        assert_eq!(ids_of(&filtered), vec!["local:d", "local:b", "local:a", "local:c"]);
        assert_eq!(filtered["total"], 4);

        // Sorting options.
        let by_year = catalog_call(&state, CatalogParams { sort: Some("year_desc".into()), ..plain_catalog_params(None) }).await.unwrap();
        assert_eq!(ids_of(&by_year), vec!["local:e", "local:b", "local:a", "local:d", "local:c"]);
        let year_asc = catalog_call(&state, CatalogParams { sort: Some("year_asc".into()), ..plain_catalog_params(None) }).await.unwrap();
        assert_eq!(ids_of(&year_asc), vec!["local:d", "local:c", "local:a", "local:b", "local:e"]);
        let rating = catalog_call(&state, CatalogParams { sort: Some("rating_desc".into()), ..plain_catalog_params(None) }).await.unwrap();
        assert_eq!(ids_of(&rating), vec!["local:d", "local:b", "local:a", "local:c", "local:e"]);

        // Kind + limit.
        let mut kind_params = plain_catalog_params(None);
        kind_params.kind = Some(MediaKind::Series);
        let series = catalog_call(&state, kind_params).await.unwrap();
        assert_eq!(ids_of(&series), Vec::<String>::new());

        // Unknown sort is a JSON 400, not a silent fallback.
        let bad = catalog_call(&state, CatalogParams { sort: Some("random".into()), ..plain_catalog_params(None) }).await.unwrap_err();
        assert_eq!(bad.status, StatusCode::BAD_REQUEST);
        assert!(bad.message.contains("unknown sort"));
    }

    #[tokio::test]
    async fn catalog_search_covers_cast_directors_and_records_history() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut matrix = title_named("local:matrix", "Матрица", "The Matrix", 1999, 8.2, &["Фантастика"]);
        matrix.cast = vec![Person { name: "Киану Ривз".into() }];
        matrix.directors = vec![Person { name: "Lana Wachowski".into() }];
        store.upsert_title(&matrix).unwrap();
        let other = title_named("local:other", "Другой фильм", "Another", 2010, 6.0, &["Драма"]);
        store.upsert_title(&other).unwrap();
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");

        // Search by actor, by director, by multi-token text and Cyrillic case.
        let actor = catalog_call(&state, plain_catalog_params(Some("киану"))).await.unwrap();
        assert_eq!(ids_of(&actor), vec!["local:matrix"]);
        let director = catalog_call(&state, plain_catalog_params(Some("WACHOWSKI"))).await.unwrap();
        assert_eq!(ids_of(&director), vec!["local:matrix"]);
        let tokens = catalog_call(&state, plain_catalog_params(Some("матрица фантастика"))).await.unwrap();
        assert_eq!(ids_of(&tokens), vec!["local:matrix"]);
        let nothing = catalog_call(&state, plain_catalog_params(Some("матрица комедия"))).await.unwrap();
        assert_eq!(ids_of(&nothing), Vec::<String>::new());
        // SQL wildcard characters are treated literally.
        let wildcard = catalog_call(&state, plain_catalog_params(Some("%"))).await.unwrap();
        assert_eq!(ids_of(&wildcard), Vec::<String>::new());

        // Non-empty queries were recorded; empty ones were not.
        let history = search_history(State(state.clone()), Ok(Query(SearchHistoryParams { limit: Some(10) }))).await.unwrap().0;
        let items: Vec<String> = history["items"].as_array().unwrap().iter().map(|v| v["item"].as_str().unwrap_or("").to_owned()).collect();
        let raw_items = history["items"].as_array().unwrap().clone();
        let names: Vec<String> = raw_items.iter().map(|v| v.as_str().unwrap().to_owned()).collect();
        assert!(names.contains(&"киану".to_string()), "{items:?}");
        assert!(names.contains(&"wachowski".to_string()));
        assert!(names.contains(&"матрица фантастика".to_string()));
        assert!(names.contains(&"%".to_string()));
        assert!(!names.contains(&"".to_string()));
        // Five non-empty queries were issued (киану, WACHOWSKI, two token queries, %).
        assert_eq!(names.len(), 5, "{names:?}");
        // Bootstrap exposes the same recent searches.
        let boot = bootstrap(State(state.clone())).await.unwrap().0;
        assert_eq!(boot["recent_searches"].as_array().unwrap().len(), 5);
        // Clearing history works and is idempotent.
        let cleared = search_history_clear(State(state.clone())).await.unwrap().0;
        assert_eq!(cleared["ok"], true);
        let after = store.recent_searches(10).unwrap();
        assert!(after.is_empty());
    }

    #[tokio::test]
    async fn catalog_added_desc_uses_real_added_at_order_and_cache_invalidates() {
        let directory = test_media_tempdir();
        let db_path = directory.path().join("catalog-added.db");
        let store = Arc::new(Store::open(&db_path).unwrap());
        for (id, rating, added) in [
            ("local:first", 9.0_f32, "2026-01-01T00:00:00Z"),
            ("local:second", 5.0, "2026-03-01T00:00:00Z"),
            ("local:third", 7.0, "2026-02-01T00:00:00Z"),
        ] {
            let title = title_named(id, &format!("Фильм {id}"), id, 2020, rating, &["Драма"]);
            store.upsert_title(&title).unwrap();
            // Make added_at distinct and controllable.
            let stamp = chrono::DateTime::parse_from_rfc3339(added).unwrap().with_timezone(&Utc);
            assert!(store.set_title_added_at(id, stamp).unwrap());
        }
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let params = CatalogParams { sort: Some("added_desc".into()), ..plain_catalog_params(None) };
        let added = catalog_call(&state, params).await.unwrap();
        assert_eq!(ids_of(&added), vec!["local:second", "local:third", "local:first"]);
        assert_eq!(added["total"], 3);
        assert_eq!(added["sort"], "added_desc");
        // Every item carries its own `added_at` (additive field, RFC 3339 UTC),
        // so shelves can show/group by the real "added to library" date.
        let stamps: Vec<&str> = added["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["added_at"].as_str().expect("added_at is a string"))
            .collect();
        assert_eq!(stamps.len(), 3);
        assert!(stamps[0].starts_with("2026-03-01T00:00:00"), "{}", stamps[0]);
        assert!(stamps[1].starts_with("2026-02-01T00:00:00"), "{}", stamps[1]);
        assert!(stamps[2].starts_with("2026-01-01T00:00:00"), "{}", stamps[2]);
        // Other sorts expose the same field (not only added_desc).
        let by_rating = catalog_call(&state, CatalogParams { sort: Some("rating_desc".into()), ..plain_catalog_params(None) }).await.unwrap();
        let first = &by_rating["items"][0];
        assert_eq!(first["id"], "local:first");
        assert!(first["added_at"].as_str().unwrap().starts_with("2026-01-01T00:00:00"), "{first}");
        assert_eq!(first["year"], 2020, "existing fields are untouched");
        assert_eq!(first["title"]["ru"], "Фильм local:first");

        // Warm the snapshot, then add a title directly in the store: the old
        // warm cache would hide it until invalidated.
        let warm = catalog_call(&state, plain_catalog_params(None)).await.unwrap();
        assert_eq!(warm["total"], 3);
        store.upsert_title(&title_named("local:aaa-new", "Ааа Новый", "New", 2024, 6.0, &["Драма"])).unwrap();
        let before = catalog_call(&state, plain_catalog_params(None)).await.unwrap();
        assert_eq!(before["total"], 3, "cache is only invalidated by the server's write paths");
        state.titles_changed();
        let after = catalog_call(&state, plain_catalog_params(None)).await.unwrap();
        assert_eq!(after["total"], 4);
        assert_eq!(ids_of(&after).last().map(String::as_str), Some("local:third"));
    }

    #[tokio::test]
    async fn favorites_list_returns_full_titles_and_ids() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store.upsert_title(&title_named("local:fav", "Избранное", "Fav", 2020, 8.0, &["Драма"])).unwrap();
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let empty = favorites_list(State(state.clone())).await.unwrap().0;
        assert_eq!(empty["items"].as_array().unwrap().len(), 0);
        assert_eq!(empty["total"], 0);
        let _ = favorite_put(State(state.clone()), UrlPath("local:fav".into())).await.unwrap();
        let listed = favorites_list(State(state)).await.unwrap().0;
        assert_eq!(listed["total"], 1);
        assert_eq!(listed["ids"][0], "local:fav");
        assert_eq!(listed["items"][0]["title"]["ru"], "Избранное");
    }

    async fn call_router(app: axum::Router, method: &str, uri: &str, body: Option<&str>) -> (StatusCode, String) {
        use axum::http::Request;
        use tower::ServiceExt;
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header("host", "127.0.0.1:8788");
        if body.is_some() {
            builder = builder.header("content-type", "application/json");
        }
        let request = builder
            .body(match body {
                Some(text) => axum::body::Body::from(text.to_owned()),
                None => axum::body::Body::empty(),
            })
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, String::from_utf8_lossy(&bytes).into_owned())
    }

    #[tokio::test]
    async fn personal_lists_accept_catalog_only_tmdb_titles_and_cache_them() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = state_with_provider(Arc::clone(&store), &mock);
        let app = build_app(state.clone());

        // A TMDB catalog-only title (discovery/search) is not in the local
        // library yet. Adding it to a personal list must work and materialise
        // the title so the lists can render it afterwards.
        let (status, body) = call_router(
            app.clone(),
            "PUT",
            "/api/favorites/tmdb:movie:603",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = call_router(app.clone(), "GET", "/api/favorites", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let favorites: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(favorites["total"], 1, "{favorites}");
        assert_eq!(favorites["ids"][0], "tmdb:movie:603");
        assert_eq!(favorites["items"][0]["title"]["ru"], "Матрица");

        let (status, body) = call_router(
            app.clone(),
            "PUT",
            "/api/watchlist/tmdb:tv:1396",
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = call_router(app.clone(), "GET", "/api/watchlist", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let watchlist: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(watchlist["total"], 1, "{watchlist}");
        assert_eq!(watchlist["items"][0]["title_id"], "tmdb:tv:1396");
        assert_eq!(watchlist["items"][0]["title"]["id"], "tmdb:tv:1396");
        assert_eq!(watchlist["items"][0]["title"]["title"]["ru"], "Образцовое шоу");

        let (status, body) = call_router(
            app.clone(),
            "PUT",
            "/api/ratings/tmdb:movie:603",
            Some(r#"{"rating":9,"watched":true}"#),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, body) = call_router(app.clone(), "GET", "/api/ratings", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let ratings: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(ratings["total"], 1, "{ratings}");
        assert_eq!(ratings["items"][0]["title_id"], "tmdb:movie:603");
        assert_eq!(ratings["items"][0]["rating"], 9);

        // Unknown ids keep returning 404 for both local and TMDB namespaces.
        for path in ["/api/favorites/local:nope", "/api/watchlist/local:nope"] {
            let (status, _) = call_router(app.clone(), "PUT", path, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
        }
        let (status, _) = call_router(
            app.clone(),
            "PUT",
            "/api/ratings/local:nope",
            Some(r#"{"rating":7}"#),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = call_router(app.clone(), "PUT", "/api/watchlist/tmdb:movie:999999", None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        // Removing an unknown id stays idempotent.
        let (status, _) = call_router(app.clone(), "DELETE", "/api/favorites/local:nope", None).await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn removing_catalog_only_favorite_does_not_need_the_provider() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut stub = title_with_tmdb_id("tmdb:movie:603", MediaKind::Movie, Some(603));
        stub.title = sc_core::LocalizedText::both("Матрица", "The Matrix");
        store.upsert_title(&stub).unwrap();
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        store
            .set_favorite("tmdb:movie:603", true, Utc::now())
            .unwrap();
        let app = build_app(state);
        let (status, body) = call_router(app.clone(), "DELETE", "/api/favorites/tmdb:movie:603", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert!(!store.is_favorite("tmdb:movie:603").unwrap());
    }

    #[tokio::test]
    async fn subtitle_listing_skips_broken_sidecar_and_caches_tracks() {
        let directory = test_media_tempdir();
        let media_dir = directory.path().join("media");
        std::fs::create_dir_all(&media_dir).unwrap();
        for name in ["Film (2020).mkv", "Film (2020).ru.srt", "Film (2020).en.srt", "Film (2020).de.ass"] {
            let content: &[u8] = match name {
                "Film (2020).mkv" => b"video",
                "Film (2020).ru.srt" => "1\r\n00:00:01,000 --> 00:00:02,000\r\nПривет & мир\r\n".as_bytes(),
                "Film (2020).en.srt" => b"this is not a subtitle at all",
                _ => b"[Script Info]\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Hallo {\\an8}Welt\n",
            };
            std::fs::write(media_dir.join(name), content).unwrap();
        }
        let store = Arc::new(Store::open(directory.path().join("subs.db")).unwrap());
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let report = scan(&state, &media_dir.to_string_lossy()).await;
        assert_eq!(report["scanned_files"], 1);
        let file = store.list_library_files().unwrap().into_iter().next().unwrap();
        let source_id = format!("local:{}", stable_hash(&file.path));

        let listed = play_subtitles(State(state.clone()), UrlPath(source_id.clone()), HeaderMap::new()).await.unwrap().0;
        let items = listed["items"].as_array().unwrap();
        assert_eq!(listed["playable_count"], 2, "{listed}");
        assert_eq!(listed["skipped"].as_array().unwrap().len(), 1);
        assert_eq!(listed["skipped"][0]["language"], "en");
        let ok_items: Vec<_> = items.iter().filter(|item| item["ok"] == true).collect();
        assert_eq!(ok_items.len(), 2);
        assert!(ok_items.iter().all(|item| item["cues"] == 1));
        let broken = items.iter().find(|item| item["ok"] == false).unwrap();
        assert_eq!(broken["language"], "en");
        assert!(broken["error"].as_str().unwrap().contains("malformed"));
        let ru = ok_items.iter().find(|item| item["language"] == "ru").unwrap();
        let de = ok_items.iter().find(|item| item["language"] == "de").unwrap();
        assert_eq!(ru["format"], "srt");
        assert_eq!(de["format"], "ass");
        let ru_id = ru["id"].as_str().unwrap().to_owned();
        let en_id = broken["id"].as_str().unwrap().to_owned();

        // Folders can be requested without broken rows (opt-in header), and
        // JSON keys never include raw paths.
        let mut skip_headers = HeaderMap::new();
        skip_headers.insert("x-kadr-skip-broken-subtitles", "1".parse().unwrap());
        let clean = play_subtitles(State(state.clone()), UrlPath(source_id.clone()), skip_headers).await.unwrap().0;
        assert_eq!(clean["items"].as_array().unwrap().len(), 2);
        assert_eq!(clean["skipped"].as_array().unwrap().len(), 1);

        // Valid track -> WebVTT with escaping.
        let response = play_subtitle_track(State(state.clone()), UrlPath((source_id.clone(), ru_id.clone()))).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers().get(header::CONTENT_TYPE).unwrap(), "text/vtt; charset=utf-8");
        // The listing above already validated and cached this sidecar, so the
        // first track read is served from memory.
        assert_eq!(response.headers().get("x-kadr-subtitle-cache").unwrap(), "hit");
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.contains("Привет &amp; мир"), "{text}");
        // Cached second read returns the same bytes and is marked as a hit.
        let cached = play_subtitle_track(State(state.clone()), UrlPath((source_id.clone(), ru_id.clone()))).await;
        assert_eq!(cached.status(), StatusCode::OK);
        assert_eq!(cached.headers().get("x-kadr-subtitle-cache").unwrap(), "hit");
        let body = axum::body::to_bytes(cached.into_body(), usize::MAX).await.unwrap();
        assert_eq!(String::from_utf8(body.to_vec()).unwrap(), text);

        // Editing the sidecar invalidates the cached parse (mtime/length guard).
        std::fs::write(media_dir.join("Film (2020).ru.srt"), "1\n00:00:01,000 --> 00:00:02,000\nНовый текст!\n").unwrap();
        let changed = play_subtitle_track(State(state.clone()), UrlPath((source_id.clone(), ru_id.clone()))).await;
        assert_eq!(changed.headers().get("x-kadr-subtitle-cache").unwrap(), "miss");
        let body = axum::body::to_bytes(changed.into_body(), usize::MAX)
            .await
            .unwrap();
        let updated = String::from_utf8(body.to_vec()).unwrap();
        assert!(updated.contains("Новый текст!"), "{updated}");
        assert!(!updated.contains("Привет"));

        // Broken track: 422 with an explanation, never a 500.
        let broken_response = play_subtitle_track(State(state.clone()), UrlPath((source_id.clone(), en_id))).await;
        assert_eq!(broken_response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let body = axum::body::to_bytes(broken_response.into_body(), usize::MAX).await.unwrap();
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.contains("subtitle track is broken"), "{text}");

        // Unknown track id still 404.
        let unknown = play_subtitle_track(State(state), UrlPath((source_id, "local-sub:0000000000000000".into()))).await;
        assert_eq!(unknown.status(), StatusCode::NOT_FOUND);
    }

    /// task-69: track `type` in the listing (sidecar) + cue search route.
    #[tokio::test]
    async fn subtitle_tracks_expose_type_and_cue_search_folds_case_and_yo() {
        use tower::ServiceExt;
        let directory = test_media_tempdir();
        let media_dir = directory.path().join("media");
        std::fs::create_dir_all(&media_dir).unwrap();
        std::fs::write(media_dir.join("Typed (2024).mkv"), b"video").unwrap();
        std::fs::write(
            media_dir.join("Typed (2024).ru.srt"),
            "1\n00:00:01,000 --> 00:00:03,000\nПривет, Ёжик!\n\n2\n00:00:07,000 --> 00:00:09,000\nЕжик вернулся\n\n3\n00:00:12,000 --> 00:00:14,000\nТишина\n",
        )
        .unwrap();
        std::fs::write(
            media_dir.join("Typed (2024).ru.sdh.srt"),
            "1\n00:00:02,000 --> 00:00:04,000\n[Смех] Привет!\n",
        )
        .unwrap();
        std::fs::write(
            media_dir.join("Typed (2024).en.audio-description.srt"),
            "1\n00:00:05,000 --> 00:00:06,000\nHe walks across the room.\n",
        )
        .unwrap();
        std::fs::write(media_dir.join("Typed (2024).en.cc.vtt"), "WEBVTT\n\n00:00:08.000 --> 00:00:09.500\nHello, WORLD\n").unwrap();
        let store = Arc::new(Store::open(directory.path().join("typed.db")).unwrap());
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let report = scan(&state, &media_dir.to_string_lossy()).await;
        assert_eq!(report["scanned_files"], 1);
        let file = store.list_library_files().unwrap().into_iter().next().unwrap();
        let source_id = format!("local:{}", stable_hash(&file.path));

        let listed = play_subtitles(State(state.clone()), UrlPath(source_id.clone()), HeaderMap::new()).await.unwrap().0;
        let items = listed["items"].as_array().unwrap();
        assert_eq!(listed["playable_count"], 4, "{listed}");
        let plain = items.iter().find(|i| i["language"] == "ru" && i["sdh"] == false).unwrap();
        assert_eq!(plain["type"], "subtitles", "{listed}");
        assert_eq!(plain["label"], "RU");
        let sdh = items.iter().find(|i| i["sdh"] == true).unwrap();
        assert_eq!(sdh["type"], "captions", "{listed}");
        assert_eq!(sdh["label"], "RU · SDH");
        let cc = items.iter().find(|i| i["format"] == "vtt").unwrap();
        assert_eq!(cc["type"], "captions", "{listed}");
        assert_eq!(cc["label"], "EN · CC");
        let ad = items.iter().find(|i| i["language"] == "en" && i["format"] == "srt").unwrap();
        assert_eq!(ad["type"], "descriptions", "{listed}");
        assert_eq!(ad["label"], "EN · AD");
        let ru_id = plain["id"].as_str().unwrap().to_owned();
        let ad_id = ad["id"].as_str().unwrap().to_owned();

        // Search is case-insensitive and folds ё → е: "ежик" finds both "Ёжик" and "Ежик".
        let found = subtitles_api::search_subtitle_track(
            State(state.clone()),
            UrlPath((source_id.clone(), ru_id.clone())),
            Query(subtitles_api::SubtitleCueSearchParams { q: Some("ЕЖИК".into()), limit: None }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(found["total"], 2, "{found}");
        let hits = found["items"].as_array().unwrap();
        assert_eq!(hits[0]["start_ms"], 1000);
        assert_eq!(hits[0]["end_ms"], 3000);
        assert_eq!(hits[0]["text"], "Привет, Ёжик!");
        assert_eq!(hits[1]["start_ms"], 7000);
        // The query with "ё" behaves the same as with "е"; limit caps the returned items.
        let with_yo = subtitles_api::search_subtitle_track(
            State(state.clone()),
            UrlPath((source_id.clone(), ru_id.clone())),
            Query(subtitles_api::SubtitleCueSearchParams { q: Some("ёжик".into()), limit: Some(1) }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(with_yo["total"], 2);
        assert_eq!(with_yo["items"].as_array().unwrap().len(), 1);
        // No match / empty query -> 200 with an empty list.
        let none = subtitles_api::search_subtitle_track(
            State(state.clone()),
            UrlPath((source_id.clone(), ru_id.clone())),
            Query(subtitles_api::SubtitleCueSearchParams { q: Some("  ".into()), limit: None }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(none["total"], 0);
        assert_eq!(none["items"].as_array().unwrap().len(), 0);
        // ASCII case folding + the AD track is searchable as well.
        let ad_hit = subtitles_api::search_subtitle_track(
            State(state.clone()),
            UrlPath((source_id.clone(), ad_id)),
            Query(subtitles_api::SubtitleCueSearchParams { q: Some("WALKS across".into()), limit: None }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(ad_hit["total"], 1);
        assert_eq!(ad_hit["items"][0]["start_ms"], 5000);
        // Validation and error paths.
        let long = "я".repeat(subtitles_api::MAX_SEARCH_QUERY_CHARS + 1);
        let bad = subtitles_api::search_subtitle_track(
            State(state.clone()),
            UrlPath((source_id.clone(), ru_id.clone())),
            Query(subtitles_api::SubtitleCueSearchParams { q: Some(long), limit: None }),
        )
        .await
        .unwrap_err();
        assert_eq!(bad.status, StatusCode::BAD_REQUEST);
        let missing_track = subtitles_api::search_subtitle_track(
            State(state.clone()),
            UrlPath((source_id.clone(), "local-sub:0000000000000000".into())),
            Query(subtitles_api::SubtitleCueSearchParams { q: Some("ежик".into()), limit: None }),
        )
        .await
        .unwrap_err();
        assert_eq!(missing_track.status, StatusCode::NOT_FOUND);
        let missing_source = subtitles_api::search_subtitle_track(
            State(state.clone()),
            UrlPath(("local:0000000000000000".into(), ru_id.clone())),
            Query(subtitles_api::SubtitleCueSearchParams { q: Some("ежик".into()), limit: None }),
        )
        .await
        .unwrap_err();
        assert_eq!(missing_source.status, StatusCode::NOT_FOUND);

        // HTTP level: the real router serves the route next to /subtitles/{track_id}.
        let app = build_app(state.clone());
        let call = |uri: String| {
            let app = app.clone();
            async move {
                let request = axum::http::Request::builder()
                    .uri(uri)
                    .header("host", "127.0.0.1:8788")
                    .body(axum::body::Body::empty())
                    .unwrap();
                let response = app.oneshot(request).await.unwrap();
                let status = response.status();
                let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
                (status, String::from_utf8_lossy(&bytes).into_owned())
            }
        };
        let base = format!("/api/play/{source_id}/subtitles/{ru_id}/search");
        let (status, body) = call(format!("{base}?q=%D1%91%D0%B6%D0%B8%D0%BA")).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let json: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(json["total"], 2, "{json}");
        assert_eq!(json["items"][0]["text"], "Привет, Ёжик!");
        assert_eq!(json["items"][1]["start_ms"], 7000);
        let (status404, _) = call(format!("/api/play/{source_id}/subtitles/nope/search?q=x")).await;
        assert_eq!(status404, StatusCode::NOT_FOUND);
        let (status400, _) = call(format!("{base}?q={}", "x".repeat(400))).await;
        assert_eq!(status400, StatusCode::BAD_REQUEST);
        let (status_limit, _) = call(format!("{base}?q=x&limit=0")).await;
        assert_eq!(status_limit, StatusCode::BAD_REQUEST);
        // The track itself still returns WebVTT next to the new sub-route.
        let (status_vtt, vtt) = call(format!("/api/play/{source_id}/subtitles/{ru_id}")).await;
        assert_eq!(status_vtt, StatusCode::OK);
        assert!(vtt.starts_with("WEBVTT"), "{vtt}");
    }

    /// task-69: cached tracks report `type` from their stored label (incl. SDH flag from OpenSubtitles).
    #[test]
    fn cached_track_type_is_derived_from_label() {
        use sc_subtitles::SubtitleType;
        assert_eq!(subtitles_api::cached_track_type("RU · opensubtitles"), SubtitleType::Subtitles);
        assert_eq!(subtitles_api::cached_track_type("EN · открытые субтитры · SDH"), SubtitleType::Captions);
        assert_eq!(subtitles_api::cached_track_type("RU · тифлокомментарий"), SubtitleType::Descriptions);
    }

    #[tokio::test]
    async fn source_and_playback_ids_resolve_through_sql_lookup() {
        let directory = test_media_tempdir();
        let media_dir = directory.path().join("media");
        std::fs::create_dir_all(&media_dir).unwrap();
        std::fs::write(media_dir.join("Lookup Film (2021).mkv"), b"0123456789").unwrap();
        let store = Arc::new(Store::open(directory.path().join("lookup.db")).unwrap());
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let report = scan(&state, &media_dir.to_string_lossy()).await;
        assert_eq!(report["imported_titles"], 1);
        let title_id = store.list_titles(&CatalogQuery::default(), 5).unwrap().items[0].id.clone();
        let linked = store.library_files_for_title(&title_id).unwrap();
        assert_eq!(linked.len(), 1);
        let source_id = format!("local:{}", stable_hash(&linked[0].path));
        // resolve_source_path returns exactly the stored file for the id ...
        let resolved = resolve_source_path(&state, &source_id).unwrap();
        assert_eq!(resolved, PathBuf::from(&linked[0].path));
        // ... and nothing for a bad or tampered id.
        assert!(resolve_source_path(&state, "local:0000000000000000").is_err());
        assert!(resolve_source_path(&state, &source_id.to_uppercase()).is_err());
        assert!(resolve_source_path(&state, "D:\\anything").is_err());
        let response = play_media(State(state.clone()), UrlPath(source_id.clone()), HeaderMap::new()).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert_eq!(&body[..], b"0123456789");
    }

    #[tokio::test]
    async fn watch_providers_endpoint_reports_region_offers_attribution_and_degrades() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        store.upsert_title(&title_with_tmdb_id("local:breaking", MediaKind::Series, Some(1396))).unwrap();
        store.upsert_title(&title_with_tmdb_id("local:unmatched", MediaKind::Movie, None)).unwrap();
        let state = state_with_provider(Arc::clone(&store), &mock);
        async fn call(state: AppState, id: &str, region: Option<&str>) -> Result<Value, ApiError> {
            title_watch_providers(
                State(state),
                UrlPath(id.to_owned()),
                Ok(Query(WatchProvidersParams {
                    region: region.map(str::to_owned),
                })),
            )
            .await
            .map(|Json(value)| value)
        }

        let ru = call(state.clone(), "local:breaking", Some("ru")).await.unwrap();
        assert_eq!(ru["available"], true);
        assert_eq!(ru["provider"], "tmdb");
        assert_eq!(ru["region"], "RU");
        assert_eq!(ru["reason"], Value::Null);
        assert_eq!(ru["attribution"], "JustWatch");
        assert!(ru["attribution_text"].as_str().unwrap().contains("JustWatch"));
        assert_eq!(ru["link"], "https://www.themoviedb.org/tv/1396/watch?locale=RU");
        assert_eq!(ru["groups"]["flatrate"].as_array().unwrap().len(), 1);
        assert_eq!(ru["groups"]["flatrate"][0]["name"], "Amazon Prime Video");
        assert_eq!(ru["groups"]["flatrate"][0]["logo"], "https://image.tmdb.org/t/p/w92/prime.jpg");
        assert_eq!(ru["groups"]["buy"][0]["name"], "Apple TV");
        assert_eq!(ru["total"], 2);

        // Default region is RU; explicit US gives the US shelf.
        let default_region = call(state.clone(), "local:breaking", None).await.unwrap();
        assert_eq!(default_region["region"], "RU");
        let us = call(state.clone(), "local:breaking", Some("US")).await.unwrap();
        assert_eq!(us["groups"]["flatrate"][0]["name"], "Netflix");
        assert_eq!(us["total"], 1);
        // Region without offers: available, empty groups, no link.
        let de = call(state.clone(), "local:breaking", Some("DE")).await.unwrap();
        assert_eq!(de["available"], true);
        assert_eq!(de["total"], 0);
        assert_eq!(de["link"], Value::Null);

        // Caching: second RU call must not hit the provider again.
        let calls_before = mock.calls.lock().unwrap().len();
        let again = call(state.clone(), "local:breaking", Some("RU")).await.unwrap();
        assert_eq!(again, ru);
        assert_eq!(mock.calls.lock().unwrap().len(), calls_before, "watch providers are cached");

        // Validation and honest degradation.
        let bad_region = call(state.clone(), "local:breaking", Some("RUS")).await.unwrap_err();
        assert_eq!(bad_region.status, StatusCode::BAD_REQUEST);
        let unknown = call(state.clone(), "local:absent", None).await.unwrap_err();
        assert_eq!(unknown.status, StatusCode::NOT_FOUND);
        let unmatched = call(state.clone(), "local:unmatched", None).await.unwrap();
        assert_eq!(unmatched["available"], false);
        assert_eq!(unmatched["reason"], "not_matched");

        let no_provider = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let missing = call(no_provider.clone(), "local:breaking", None).await.unwrap();
        assert_eq!(missing["available"], false);
        assert_eq!(missing["reason"], "missing_credential");
        assert_eq!(missing["groups"]["flatrate"].as_array().unwrap().len(), 0);
        let demo = state_without_provider(Arc::clone(&store), true, "demo_mode");
        assert_eq!(call(demo, "local:breaking", None).await.unwrap()["reason"], "demo_mode");

        // Provider failure -> 200 with available:false and a machine reason (no cache of failures).
        let failing = spawn_mock_tmdb(false, false).await;
        // Force list failure through the shared helper used by spawn_mock_tmdb_with_lists.
        let failing = {
            drop(failing);
            let mock_fail = spawn_mock_tmdb_with_lists(false, false, true).await;
            let store_fail = Arc::new(Store::open_in_memory().unwrap());
            store_fail.upsert_title(&title_with_tmdb_id("local:breaking", MediaKind::Series, Some(1396))).unwrap();
            state_with_provider(store_fail, &mock_fail)
        };
        let failed = call(failing, "local:breaking", None).await.unwrap();
        assert_eq!(failed["available"], false);
        assert_eq!(failed["reason"], "provider_error");
        assert!(failed["groups"]["flatrate"].as_array().unwrap().is_empty());
    }

    // ---- manual match -----------------------------------------------------

    async fn match_call(state: &AppState, id: &str, body: Value) -> Result<(StatusCode, Value), ApiError> {
        // Mirrors the JSON extractor: malformed bodies are rejected with 400
        // before the handler runs.
        let input = serde_json::from_value::<MatchInput>(body)
            .map_err(|error| ApiError::bad_request(format!("invalid match request: {error}")))?;
        title_manual_match(State(state.clone()), UrlPath(id.to_owned()), Ok(Json(input)))
            .await
            .map(|(status, Json(value))| (status, value))
    }

    #[tokio::test]
    async fn manual_match_endpoint_rematches_series_and_returns_full_title() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut series = title_with_tmdb_id("local-title:show", MediaKind::Series, None);
        series.title = LocalizedText::both("Образцовое шоу", "Sample Show");
        series.year = Some(2024);
        series.seasons_count = Some(1);
        series.external_ids.imdb = Some("tt9999999".into());
        store.upsert_title(&series).unwrap();
        // The scan stub already knows one local season/episode with an opaque
        // placeholder title (as produced by library scan); manual match fills
        // real episode titles while keeping the episode id stable.
        let stub = sc_core::Episode {
            id: "local-title:show:s01e01".into(),
            title_id: "local-title:show".into(),
            season: 1,
            episode: 1,
            title: LocalizedText::ru_only("Серия 01"),
            synopsis: None,
            runtime_minutes: None,
            air_date: None,
            still: None,
        };
        store.upsert_episode(&stub).unwrap();
        let placeholder_id = stub.id.clone();
        let state = state_with_provider(Arc::clone(&store), &mock);

        // Validation errors never reach the provider.
        let calls_before = mock.calls.lock().unwrap().len();
        for body in [json!({}), json!({"tmdb_id": 0}), json!({"tmdb_id": "abc"}), json!({"tmdb_id": 1396, "provider_item_id": "movie:603"}), json!({"provider_item_id": "book:1"}), json!({"tmdb_id": 1396, "language": "de"})] {
            let error = match_call(&state, "local-title:show", body.clone()).await.unwrap_err();
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "{body}: {error:?}");
        }
        assert_eq!(mock.calls.lock().unwrap().len(), calls_before, "invalid input never calls TMDB");
        assert_eq!(match_call(&state, "local-title:absent", json!({"tmdb_id": 1396})).await.unwrap_err().status, StatusCode::NOT_FOUND);

        // TMDB ids are namespace-scoped: 603 is a film, so there is no series
        // 603. The provider is always asked (tv/603); the answer is 422 with a
        // machine reason and nothing is changed.
        let (status, missing) = match_call(&state, "local-title:show", json!({"tmdb_id": 603})).await.unwrap();
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{missing}");
        assert_eq!(missing["ok"], false);
        assert_eq!(missing["reason"], "not_found");
        assert_eq!(missing["changed"], false);
        assert_eq!(missing["tmdb_id"], 603);
        assert_eq!(missing["previous_tmdb_id"], Value::Null);
        assert!(missing["error"].as_str().unwrap().contains("no series with id 603"), "{missing}");
        assert!(mock.calls.lock().unwrap().iter().any(|call| call == "tv_details:603"), "asked as a series, not guessed");
        assert_eq!(store.get_title("local-title:show").unwrap().unwrap(), series, "rejected match changes nothing");

        // Unknown TMDB id -> 422 not_found, same shape.
        let (status, missing) = match_call(&state, "local-title:show", json!({"tmdb_id": 42})).await.unwrap();
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(missing["reason"], "not_found");
        assert!(missing["error"].as_str().unwrap().contains("no series with id 42"), "{missing}");
        assert_eq!(store.get_title("local-title:show").unwrap().unwrap(), series);

        // Successful explicit match, using the provider_item_id notation.
        let (status, ok) = match_call(&state, "local-title:show", json!({"provider_item_id": "tv:1396", "language": "ru"})).await.unwrap();
        assert_eq!(status, StatusCode::OK, "{ok}");
        assert_eq!(ok["ok"], true);
        assert_eq!(ok["title_id"], "local-title:show");
        assert_eq!(ok["tmdb_id"], 1396);
        assert_eq!(ok["kind"], "series");
        assert_eq!(ok["changed"], true);
        assert_eq!(ok["already_matched"], false);
        assert_eq!(ok["previous_tmdb_id"], Value::Null);
        assert_eq!(ok["reason"], Value::Null);
        assert_eq!(ok["error"], Value::Null);
        assert!(ok["episodes"]["total"].as_u64().unwrap() >= 1, "{ok}");
        assert_eq!(ok["episodes"]["failed"], 0);
        assert_eq!(ok["title"]["id"], "local-title:show", "local id is preserved");
        assert_eq!(ok["title"]["external_ids"]["tmdb"], 1396);
        assert_eq!(ok["title"]["external_ids"]["imdb"], "tt1234567");
        assert_eq!(ok["title"]["original_title"], "Sample Show");
        assert_eq!(ok["title"]["rating"], 8.0);
        assert_eq!(ok["episodes"]["total"], 2, "two episodes come from the mock season 1");
        assert_eq!(ok["episodes"]["renamed"], 1, "the local placeholder s01e01 is renamed to its real title");
        assert_eq!(ok["episodes"]["created"], 1, "s01e02 is added to the already existing local season");
        assert_eq!(ok["episodes"]["failed"], 0);
        assert!(ok["warning"].is_null());
        let episodes = store.list_episodes("local-title:show").unwrap();
        assert_eq!(episodes.len() as u64, ok["episodes_count"].as_u64().unwrap());
        assert_eq!(episodes.len(), 2);
        let pilot = episodes.iter().find(|episode| episode.id == placeholder_id).expect("episode id is stable");
        assert_eq!(pilot.title.get(Language::Ru), Some("Пилот"));
        assert_eq!(pilot.synopsis.as_ref().unwrap().get(Language::Ru), Some("Первая серия"));
        let second = episodes.iter().find(|episode| episode.episode == 2).unwrap();
        assert_eq!(second.id, "local-title:show:s01e02");
        assert_eq!(second.title_id, "local-title:show");
        assert_eq!(second.title.get(Language::Ru), Some("Второй"));
        let stored = store.get_title("local-title:show").unwrap().unwrap();
        assert_eq!(stored.seasons_count, Some(2));

        // Recommendations follow the NEW TMDB id immediately (no stale cache).
        let recs = title_recommendations(State(state.clone()), UrlPath("local-title:show".into()), Ok(Query(RelatedParams { limit: Some(12) }))).await.unwrap().0;
        assert_eq!(recs["available"], true);
        assert_eq!(recs["reason"], Value::Null);
        let rec_ids: Vec<&str> = recs["items"].as_array().unwrap().iter().map(|item| item["id"].as_str().unwrap()).collect();
        assert_eq!(rec_ids, vec!["tmdb:tv:1400"], "self is removed, other recommendation delivered");

        // Repeating the same match: 200, already_matched, nothing changed.
        let calls_before = mock.calls.lock().unwrap().len();
        let (status, again) = match_call(&state, "local-title:show", json!({"tmdb_id": 1396})).await.unwrap();
        assert_eq!(status, StatusCode::OK);
        assert_eq!(again["ok"], true);
        assert_eq!(again["changed"], false, "{again}");
        assert_eq!(again["already_matched"], true);
        assert_eq!(again["episodes"]["renamed"], 0);
        assert_eq!(again["episodes"]["created"], 0);
        assert_eq!(again["episodes"]["total"], 2);
        assert!(mock.calls.lock().unwrap().len() > calls_before, "provider is always re-queried for an explicit match");
        assert_eq!(store.get_title("local-title:show").unwrap().unwrap(), stored);
    }

    #[tokio::test]
    async fn manual_match_endpoint_degrades_without_provider_and_in_demo() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let title = title_with_tmdb_id("local:fav", MediaKind::Movie, None);
        store.upsert_title(&title).unwrap();
        let offline = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let (status, body) = match_call(&offline, "local:fav", json!({"tmdb_id": 603})).await.unwrap();
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["ok"], false);
        assert_eq!(body["reason"], "missing_credential");
        assert_eq!(body["changed"], false);
        assert!(body["error"].as_str().unwrap().contains("not configured"), "{body}");
        assert_eq!(body["title"]["id"], "local:fav");
        assert_eq!(store.get_title("local:fav").unwrap().unwrap(), title);
        let demo = state_without_provider(Arc::clone(&store), true, "demo_mode");
        let error = match_call(&demo, "local:fav", json!({"tmdb_id": 603})).await.unwrap_err();
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert!(error.message.contains("demo mode"));
    }

    #[tokio::test]
    async fn manual_match_refuses_explicit_kind_mismatch_and_accepts_typed_and_string_ids() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut series = title_with_tmdb_id("local-title:show", MediaKind::Series, None);
        series.title = LocalizedText::both("Образцовое шоу", "Sample Show");
        store.upsert_title(&series).unwrap();
        let mut film = title_with_tmdb_id("local-title:film", MediaKind::Movie, None);
        film.title = LocalizedText::both("Матрица", "The Matrix");
        store.upsert_title(&film).unwrap();
        let state = state_with_provider(Arc::clone(&store), &mock);
        let calls_before = mock.calls.lock().unwrap().len();

        // A film TMDB id offered for a local series is refused before any provider call.
        for body in [
            json!({"tmdb_id": 603, "kind": "movie"}),
            json!({"tmdb_id": "movie:603"}),
            json!({"provider_item_id": "movie:603"}),
            json!({"provider_item_id": "film:603", "kind": "movie"}),
        ] {
            let (status, outcome) = match_call(&state, "local-title:show", body.clone()).await.unwrap();
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}: {outcome}");
            assert_eq!(outcome["ok"], false);
            assert_eq!(outcome["reason"], "kind_mismatch", "{body}");
            assert_eq!(outcome["changed"], false);
            assert!(outcome["error"].as_str().unwrap().contains("local title is a series"), "{outcome}");
            assert_eq!(outcome["title"]["id"], "local-title:show");
            assert_eq!(outcome["episodes"]["total"], 0);
        }
        // A series id offered for a local film, and type words on the wrong side.
        for body in [json!({"tmdb_id": 1396, "kind": "tv"}), json!({"tmdb_id": "tv:1396"}), json!({"provider_item_id": "series:603"})] {
            let (status, outcome) = match_call(&state, "local-title:film", body.clone()).await.unwrap();
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}: {outcome}");
            assert_eq!(outcome["reason"], "kind_mismatch", "{body}");
        }
        assert_eq!(mock.calls.lock().unwrap().len(), calls_before, "kind mismatches never reach TMDB");
        assert_eq!(store.get_title("local-title:show").unwrap().unwrap(), series);
        assert_eq!(store.get_title("local-title:film").unwrap().unwrap(), film);

        // Malformed targets are 400 before any provider call.
        for body in [
            json!({"tmdb_id": -5}),
            json!({"tmdb_id": 238.5}),
            json!({"tmdb_id": "abc"}),
            json!({"tmdb_id": 1_000_000_000u32}),
            json!({"tmdb_id": "book:238"}),
            json!({"tmdb_id": "movie:0"}),
            json!({"tmdb_id": 238, "kind": "book"}),
            json!({"tmdb_id": "movie:238", "kind": "tv"}),
            json!({"tmdb_id": 238, "provider_item_id": "movie:238", "kind": "tv"}),
        ] {
            let error = match_call(&state, "local-title:film", body.clone()).await.unwrap_err();
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "{body}: {error:?}");
        }
        assert_eq!(mock.calls.lock().unwrap().len(), calls_before, "malformed targets never reach TMDB");

        // A decimal string id works: "603" for a film.
        let (status, ok) = match_call(&state, "local-title:film", json!({"tmdb_id": "603"})).await.unwrap();
        assert_eq!(status, StatusCode::OK, "{ok}");
        assert_eq!(ok["tmdb_id"], 603);
        assert_eq!(ok["changed"], true);
        assert_eq!(ok["title"]["id"], "local-title:film");
        assert_eq!(ok["title"]["external_ids"]["tmdb"], 603);
        assert_eq!(store.get_title("local-title:film").unwrap().unwrap().external_ids.tmdb, Some(603));

        // A typed television id works for the series; the matching `kind` alone is implied.
        let (status, ok) = match_call(&state, "local-title:show", json!({"tmdb_id": "tv:1396"})).await.unwrap();
        assert_eq!(status, StatusCode::OK, "{ok}");
        assert_eq!(ok["tmdb_id"], 1396);
        assert_eq!(ok["kind"], "series");
        assert!(mock.calls.lock().unwrap().iter().any(|call| call == "tv_details:1396"));
        // Repeating with `kind: "tv"` plus a numeric id is accepted as the same target.
        let (status, again) = match_call(&state, "local-title:show", json!({"tmdb_id": 1396, "kind": "tv"})).await.unwrap();
        assert_eq!(status, StatusCode::OK);
        assert_eq!(again["changed"], false);
        assert_eq!(again["already_matched"], true);
    }

    #[tokio::test]
    async fn manual_match_supersedes_a_wrong_automatic_match() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        // Local film previously (wrongly) matched to another TMDB id and carrying bad metadata.
        let mut film = title_with_tmdb_id("local-title:film", MediaKind::Movie, Some(999));
        film.title = LocalizedText::both("Матрица", "The Matrix");
        film.year = Some(1999);
        film.genres = vec![Genre { name: LocalizedText::both("Драма", "Drama") }];
        film.artwork.poster = Some(sc_core::AssetRef::Remote("https://old.example/wrong.jpg".into()));
        film.rating = Some(Rating::new(5.0).unwrap());
        store.upsert_title(&film).unwrap();
        let state = state_with_provider(Arc::clone(&store), &mock);
        let (status, ok) = match_call(&state, "local-title:film", json!({"tmdb_id": 603})).await.unwrap();
        assert_eq!(status, StatusCode::OK, "{ok}");
        assert_eq!(ok["previous_tmdb_id"], 999);
        assert_eq!(ok["tmdb_id"], 603);
        assert_eq!(ok["changed"], true);
        assert_eq!(ok["episodes"]["total"], 0, "movies have no episodes");
        let stored = store.get_title("local-title:film").unwrap().unwrap();
        assert_eq!(stored.external_ids.tmdb, Some(603));
        assert_eq!(stored.external_ids.imdb.as_deref(), Some("tt0133093"));
        assert_eq!(stored.artwork.poster, Some(sc_core::AssetRef::Remote("https://image.tmdb.org/t/p/w500/matrix-poster.jpg".into())));
        assert_eq!(stored.rating, Some(Rating::new(8.2).unwrap()));
        assert!(stored.genres.iter().any(|genre| genre.name.ru.as_deref() == Some("Фантастика")), "genres come from the chosen item");
        assert_eq!(stored.title.ru.as_deref(), Some("Матрица"));
        // Catalog cache sees the new metadata immediately.
        let listed = catalog(State(state.clone()), Ok(Query(plain_catalog_params(Some("Киану"))))).await.unwrap().0;
        assert_eq!(ids_of(&listed), vec!["local-title:film"]);
    }

    // ---- OpenSubtitles: mock provider and full pipeline -------------------

    #[derive(Clone, Default)]
    struct MockSubtitleProvider {
        calls: Arc<Mutex<Vec<String>>>,
        payload_bytes: Arc<Mutex<Vec<u8>>>,
        fail_status: Arc<Mutex<u16>>,
        link: Arc<Mutex<String>>,
    }

    async fn spawn_mock_opensubtitles() -> (MockSubtitleProvider, String, tokio::task::JoinHandle<()>) {
        let state = MockSubtitleProvider::default();
        let app = Router::new()
            .route("/api/v1/subtitles", get({
                let state = state.clone();
                move |Query(params): Query<HashMap<String, String>>| {
                    let state = state.clone();
                    async move {
                        state.calls.lock().unwrap().push(format!(
                            "search:{}:{}:{}:{}",
                            params.get("languages").cloned().unwrap_or_default(),
                            params.get("query").cloned().unwrap_or_default(),
                            params.get("season_number").cloned().unwrap_or_default(),
                            params.get("imdb_id").cloned().unwrap_or_default()
                        ));
                        let fail = *state.fail_status.lock().unwrap();
                        if fail != 0 {
                            return (StatusCode::from_u16(fail).unwrap(), Json(json!({"message": "nope"}))).into_response();
                        }
                        if params.contains_key("episode_number") {
                            return (StatusCode::OK, Json(json!({"data": [{"attributes": {"language": "ru", "download_count": 7, "hearing_impaired": false, "files": [{"file_id": 9001, "file_name": "Show.S01E01.ru.srt"}]}}]}))).into_response();
                        }
                        (StatusCode::OK, Json(json!({"data": [{"attributes": {"language": "ru", "download_count": 4242, "hearing_impaired": false, "ai_translated": false, "machine_translated": false, "moviehash_match": true, "release": "Sample.2024.WEB-DL", "files": [{"file_id": 777, "file_name": "sample.ru.srt"}]}}]}))).into_response()
                    }
                }
            }))
            .route("/api/v1/download", post({
                let state = state.clone();
                move |Json(body): Json<Value>| {
                    let state = state.clone();
                    async move {
                        let file_id = body["file_id"].as_u64().unwrap_or(0);
                        state.calls.lock().unwrap().push(format!("download:{file_id}"));
                        let fail = *state.fail_status.lock().unwrap();
                        if fail != 0 {
                            return (StatusCode::from_u16(fail).unwrap(), Json(json!({"message": "nope"}))).into_response();
                        }
                        if file_id == 555 {
                            // Non-http(s) download link: rejected by the URL policy without any network call.
                            return (StatusCode::OK, Json(json!({"link": "ftp://evil.example/fake.srt"}))).into_response();
                        }
                        let link = state.link.lock().unwrap().clone();
                        let file_name = if file_id == 9001 { "Show.S01E01.ru.srt" } else { "sample.ru.srt" };
                        (StatusCode::OK, Json(json!({"link": link, "file_name": file_name, "remaining": 100}))).into_response()
                    }
                }
            }))
            .route("/files/{name}", get({
                let state = state.clone();
                move |UrlPath(name): UrlPath<String>| {
                    let state = state.clone();
                    async move {
                        state.calls.lock().unwrap().push(format!("get:{name}"));
                        let bytes = state.payload_bytes.lock().unwrap().clone();
                        (StatusCode::OK, bytes).into_response()
                    }
                }
            }))
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        let base = format!("http://{address}");
        *state.link.lock().unwrap() = format!("{base}/files/sample.ru.srt");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (state, base, handle)
    }


    #[tokio::test]
    async fn opensubtitles_search_download_cache_pipeline_with_mock_provider() {
        let media = test_media_tempdir();
        let media_dir = media.path().join("media");
        std::fs::create_dir_all(&media_dir).unwrap();
        std::fs::write(media_dir.join("Sample Show S01E01.mkv"), b"episode bytes").unwrap();
        std::fs::write(media_dir.join("Other Film (2020).mkv"), b"film bytes").unwrap();
        let store = Arc::new(Store::open(media.path().join("subs-remote.db")).unwrap());
        let mut state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        state.subtitle_cache_dir = media.path().join("subtitle-cache");
        let report = scan(&state, &media_dir.to_string_lossy()).await;
        assert_eq!(report["scanned_files"], 2);
        let files = store.list_library_files().unwrap();
        let episode_file = files.iter().find(|file| file.path.contains("Sample Show")).unwrap();
        let episode_source = format!("local:{}", stable_hash(&episode_file.path));
        let other_file = files.iter().find(|file| file.path.contains("Other Film")).unwrap();
        let other_source = format!("local:{}", stable_hash(&other_file.path));
        assert!(episode_file.title_id.is_some(), "scanned series file is linked to a local title");
        let episode_title_id = episode_file.title_id.clone().unwrap();

        let search_params = |lang: Option<&str>, query: Option<&str>, season: Option<u16>, episode: Option<u16>| -> Result<Query<SubtitleSearchParams>, QueryRejection> {
            Ok(Query(SubtitleSearchParams {
                lang: lang.map(str::to_owned),
                query: query.map(str::to_owned),
                season,
                episode,
                limit: None,
            }))
        };

        // ---- default build: no key -> honest unavailable payloads, nothing cached
        let offline = subtitles_search(State(state.clone()), UrlPath(episode_source.clone()), search_params(None, None, None, None)).await.unwrap().0;
        assert_eq!(offline["available"], false);
        assert_eq!(offline["reason"], "missing_credential");
        assert_eq!(offline["items"].as_array().unwrap().len(), 0);
        let err = subtitles_download(State(state.clone()), UrlPath(episode_source.clone()), Ok(Json(SubtitleDownloadInput { file_id: 9001, language: None, season: None, episode: None, hearing_impaired: None }))).await.unwrap_err();
        assert_eq!(err.status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(err.message.contains("SC_OPENSUBTITLES_KEY"));
        assert!(store.subtitles_for_title(&episode_title_id).unwrap().is_empty());

        // ---- enable the optional provider (loopback mock; in production the real API)
        let (mock, base, _handle) = spawn_mock_opensubtitles().await;
        let good_srt = "1\r\n00:00:01,000 --> 00:00:03,000\r\nПривет из OpenSubtitles & <b>мир</b>\r\n\r\n2\r\n00:00:04,000 --> 00:00:05,000\r\nВторая строка\r\n".as_bytes().to_vec();
        *mock.payload_bytes.lock().unwrap() = good_srt.clone();
        let client = OpenSubtitlesClient::with_base_url("test-api-key", "KADR-test/0.1", &base).unwrap();
        state.subtitles_remote = Some(Arc::new(client));
        let unknown_source = subtitles_search(State(state.clone()), UrlPath("local:0000000000000000".into()), search_params(None, None, None, None)).await;
        assert_eq!(unknown_source.unwrap_err().status, StatusCode::NOT_FOUND);

        // ---- search on the film file (no episode selector): default language ru,
        // explicit custom query, year from the file name; file 777 returned.
        let found = subtitles_search(State(state.clone()), UrlPath(other_source.clone()), search_params(None, Some("Inception"), None, None)).await.unwrap().0;
        assert_eq!(found["available"], true, "{found}");
        assert_eq!(found["provider"], "opensubtitles");
        assert_eq!(found["reason"], Value::Null);
        assert_eq!(found["query"]["q"], "Inception");
        assert_eq!(found["query"]["languages"], json!(["ru"]));
        assert_eq!(found["query"]["year"], 2020, "year comes from the scanned title or file name");
        assert_eq!(found["query"]["imdb_id"], Value::Null);
        assert!(found["attribution"].as_str().unwrap().contains("OpenSubtitles"));
        let items = found["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["file_id"], 777);
        assert_eq!(items[0]["language"], "ru");
        assert_eq!(items[0]["file_name"], "sample.ru.srt");
        assert_eq!(items[0]["release"], "Sample.2024.WEB-DL");
        assert_eq!(items[0]["download_count"], 4242);
        assert_eq!(items[0]["moviehash_match"], true);
        assert!(items[0].get("links").is_none() && items[0].get("url").is_none(), "no result hands out a direct download URL");

        // Explicit season/episode for a series file; auto-detected from the file name too.
        let by_episode = subtitles_search(State(state.clone()), UrlPath(episode_source.clone()), search_params(Some("ru,en"), None, Some(1), Some(1))).await.unwrap().0;
        assert_eq!(by_episode["items"][0]["file_id"], 9001);
        assert_eq!(by_episode["query"]["season"], 1);
        assert_eq!(by_episode["query"]["episode"], 1);
        assert_eq!(by_episode["query"]["languages"], json!(["ru", "en"]));
        let auto = subtitles_search(State(state.clone()), UrlPath(episode_source.clone()), search_params(None, None, None, None)).await.unwrap().0;
        assert_eq!(auto["available"], true);
        assert_eq!(auto["query"]["season"], 1, "season/episode are derived from the scanned file name");
        assert_eq!(auto["query"]["episode"], 1);
        let calls = mock.calls.lock().unwrap().clone();
        assert!(calls.iter().any(|call| call.contains("search:ru,en:") && call.contains(":1:")), "{calls:?}");
        // Validation.
        let bad_lang = subtitles_search(State(state.clone()), UrlPath(episode_source.clone()), search_params(Some("ru,xx!!"), None, None, None)).await.unwrap_err();
        assert_eq!(bad_lang.status, StatusCode::BAD_REQUEST);
        let movie_episode = subtitles_search(State(state.clone()), UrlPath(other_source.clone()), search_params(None, Some("Other Film"), Some(1), Some(1))).await.unwrap_err();
        assert_eq!(movie_episode.status, StatusCode::BAD_REQUEST);
        let zero_episode = subtitles_search(State(state.clone()), UrlPath(episode_source.clone()), search_params(None, None, Some(1), Some(0))).await.unwrap_err();
        assert_eq!(zero_episode.status, StatusCode::BAD_REQUEST);
        let absurd_query = subtitles_search(State(state.clone()), UrlPath(episode_source.clone()), search_params(None, Some(&"x".repeat(201)), None, None)).await.unwrap_err();
        assert_eq!(absurd_query.status, StatusCode::BAD_REQUEST);

        // ---- download: invalid payloads are rejected before calling the provider
        let zero = subtitles_download(State(state.clone()), UrlPath(episode_source.clone()), Ok(Json(SubtitleDownloadInput { file_id: 0, language: None, season: None, episode: None, hearing_impaired: None }))).await.unwrap_err();
        assert_eq!(zero.status, StatusCode::BAD_REQUEST);
        let bad_language = subtitles_download(State(state.clone()), UrlPath(episode_source.clone()), Ok(Json(SubtitleDownloadInput { file_id: 9001, language: Some("ru!!".into()), season: None, episode: None, hearing_impaired: None }))).await.unwrap_err();
        assert_eq!(bad_language.status, StatusCode::BAD_REQUEST);

        // ---- happy path: download 777 -> validated -> cached -> listed -> served as VTT
        let downloaded = subtitles_download(State(state.clone()), UrlPath(episode_source.clone()), Ok(Json(SubtitleDownloadInput { file_id: 9001, language: Some("ru".into()), season: None, episode: None, hearing_impaired: None }))).await.unwrap().0;
        assert_eq!(downloaded["ok"], true, "{downloaded}");
        assert_eq!(downloaded["provider"], "opensubtitles");
        assert_eq!(downloaded["language"], "ru");
        assert_eq!(downloaded["format"], "srt");
        assert_eq!(downloaded["cues"], 2);
        assert_eq!(downloaded["size_bytes"], good_srt.len() as u64);
        let track_id = downloaded["track_id"].as_str().unwrap().to_owned();
        assert!(track_id.starts_with("cached:"), "{track_id}");
        let hash = downloaded["content_hash"].as_str().unwrap().to_owned();
        assert_eq!(hash.len(), 32);
        let rows = store.subtitles_for_title(&episode_title_id).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].provider, "opensubtitles");
        assert_eq!(rows[0].language, "ru");
        assert_eq!(rows[0].format, "srt");
        assert_eq!(rows[0].attribution.as_deref(), Some("OpenSubtitles (opensubtitles.com)"));
        assert!(Path::new(&rows[0].path).starts_with(media.path().join("subtitle-cache")));
        assert_eq!(std::fs::read(&rows[0].path).unwrap(), good_srt, "cache stores the original provider bytes");

        // Listing of the source now contains the cached track next to sidecars.
        let listed = play_subtitles(State(state.clone()), UrlPath(episode_source.clone()), HeaderMap::new()).await.unwrap().0;
        let items = listed["items"].as_array().unwrap();
        let cached_item = items.iter().find(|item| item["source"] == "cache").expect("cached track is listed");
        assert_eq!(cached_item["id"], json!(track_id.as_str()));
        assert_eq!(cached_item["ok"], true);
        assert_eq!(cached_item["cues"], 2);
        assert_eq!(cached_item["provider"], "opensubtitles");
        assert_eq!(cached_item["language"], "ru");
        assert_eq!(listed["playable_count"], 1);
        // A movie source without cache does not see the series' cached track.
        let other_listing = play_subtitles(State(state.clone()), UrlPath(other_source.clone()), HeaderMap::new()).await.unwrap().0;
        assert_eq!(other_listing["items"].as_array().unwrap().len(), 0);
        let foreign = play_subtitle_track(State(state.clone()), UrlPath((other_source.clone(), track_id.clone()))).await;
        assert_eq!(foreign.status(), StatusCode::NOT_FOUND, "a cached track is only reachable through its own title's source");

        // Serving the cached track as WebVTT: escaped, Cyrillic intact.
        let response = play_subtitle_track(State(state.clone()), UrlPath((episode_source.clone(), track_id.clone()))).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers().get(header::CONTENT_TYPE).unwrap(), "text/vtt; charset=utf-8");
        assert_eq!(response.headers().get("x-kadr-subtitle-cache").unwrap(), "hit");
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let vtt = String::from_utf8(body.to_vec()).unwrap();
        assert!(vtt.starts_with("WEBVTT"), "{vtt}");
        assert!(vtt.contains("Привет из OpenSubtitles &amp; мир"), "{vtt}");
        assert!(vtt.contains("Вторая строка"), "{vtt}");
        assert!(vtt.contains("00:00:01.000 --> 00:00:03.000"), "{vtt}");

        // Downloading the same file again is idempotent: same hash, one cache row.
        let again = subtitles_download(State(state.clone()), UrlPath(episode_source.clone()), Ok(Json(SubtitleDownloadInput { file_id: 9001, language: None, season: None, episode: None, hearing_impaired: None }))).await.unwrap().0;
        assert_eq!(again["content_hash"], json!(hash.as_str()));
        assert_eq!(again["language"], "ru", "language defaults to ru");
        assert_eq!(store.subtitles_for_title(&episode_title_id).unwrap().len(), 1);

        // Invalid cached file: index row stays, track listed as skipped, direct read -> 404? No: 200 only for valid; here row exists but file is gone -> 404.
        let cache_path = rows[0].path.clone();
        std::fs::write(&cache_path, b"garbage now").unwrap();
        let broken_listing = play_subtitles(State(state.clone()), UrlPath(episode_source.clone()), HeaderMap::new()).await.unwrap().0;
        assert_eq!(broken_listing["playable_count"], 0);
        assert_eq!(broken_listing["skipped"].as_array().unwrap().len(), 1);
        assert!(broken_listing["items"].as_array().unwrap().iter().all(|item| item["source"] != "cache"));
        let broken_track = play_subtitle_track(State(state.clone()), UrlPath((episode_source.clone(), track_id.clone()))).await;
        assert_eq!(broken_track.status(), StatusCode::UNPROCESSABLE_ENTITY);
        std::fs::remove_file(&cache_path).unwrap();
        let missing_track = play_subtitle_track(State(state.clone()), UrlPath((episode_source.clone(), track_id.clone()))).await;
        assert_eq!(missing_track.status(), StatusCode::NOT_FOUND);
        let missing_listing = play_subtitles(State(state.clone()), UrlPath(episode_source.clone()), HeaderMap::new()).await.unwrap().0;
        assert_eq!(missing_listing["skipped"].as_array().unwrap().len(), 0, "a vanished cache file is silently a miss");
        // Clean up the stale row so following assertions see a clean cache state.
        store.prune_subtitles_before(Utc::now() + chrono::Duration::hours(1)).unwrap();
        assert!(store.subtitles_for_title(&episode_title_id).unwrap().is_empty());

        // Wrong Content-Type payload: provider answers with HTML instead of subtitles -> 422, nothing cached.
        *mock.payload_bytes.lock().unwrap() = b"<html><body>Not a subtitle</body></html>".to_vec();
        let html = subtitles_download(State(state.clone()), UrlPath(episode_source.clone()), Ok(Json(SubtitleDownloadInput { file_id: 9001, language: None, season: None, episode: None, hearing_impaired: None }))).await.unwrap_err();
        assert_eq!(html.status, StatusCode::UNPROCESSABLE_ENTITY, "{}", html.message);
        assert!(html.message.contains("not a valid subtitle"), "{}", html.message);
        assert!(store.subtitles_for_title(&episode_title_id).unwrap().is_empty());
        // A provider-suggested download link with a non-http(s) scheme is rejected by the URL policy before any fetch.
        *mock.payload_bytes.lock().unwrap() = good_srt.clone();
        let foreign_link = subtitles_download(State(state.clone()), UrlPath(episode_source.clone()), Ok(Json(SubtitleDownloadInput { file_id: 555, language: None, season: None, episode: None, hearing_impaired: None }))).await.unwrap_err();
        assert_eq!(foreign_link.status, StatusCode::UNPROCESSABLE_ENTITY, "{}", foreign_link.message);
        assert!(foreign_link.message.contains("provider_error"), "{}", foreign_link.message);

        // Provider outages never surface as 500 on search: available:false + reason.
        for (status, reason) in [(500u16, "provider_error"), (429, "rate_limited"), (401, "invalid_credential")] {
            *mock.fail_status.lock().unwrap() = status;
            let answer = subtitles_search(State(state.clone()), UrlPath(episode_source.clone()), search_params(None, None, None, None)).await.unwrap().0;
            assert_eq!(answer["available"], false, "{status}: {answer}");
            assert_eq!(answer["reason"], json!(reason), "{status}: {answer}");
            assert_eq!(answer["items"].as_array().unwrap().len(), 0);
        }
        *mock.fail_status.lock().unwrap() = 429;
        let limited = subtitles_download(State(state.clone()), UrlPath(episode_source.clone()), Ok(Json(SubtitleDownloadInput { file_id: 9001, language: None, season: None, episode: None, hearing_impaired: None }))).await.unwrap_err();
        assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
        *mock.fail_status.lock().unwrap() = 401;
        let denied = subtitles_download(State(state.clone()), UrlPath(episode_source.clone()), Ok(Json(SubtitleDownloadInput { file_id: 9001, language: None, season: None, episode: None, hearing_impaired: None }))).await.unwrap_err();
        assert_eq!(denied.status, StatusCode::FORBIDDEN);
        *mock.fail_status.lock().unwrap() = 0;
        assert!(store.subtitles_for_title(&episode_title_id).unwrap().is_empty(), "failed attempts write nothing to the cache");
    }

    // ---- settings (playback fields) and data endpoints --------------------

    async fn settings_patch_call(state: &AppState, body: Value) -> Result<AppSettings, ApiError> {
        let patch: SettingsPatch = serde_json::from_value(body)
            .map_err(|error| ApiError::bad_request(format!("invalid settings: {error}")))?;
        settings_put(State(state.clone()), Ok(Json(patch)))
            .await
            .map(|Json(settings)| settings)
    }

    #[tokio::test]
    async fn settings_put_and_patch_store_new_playback_fields_and_reject_bad_values() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let initial = settings_get(State(state.clone())).await.unwrap().0;
        assert_eq!(initial.playback_speed, PlaybackSpeed::Normal);
        assert_eq!(initial.subtitle_background, SubtitleBackground::Translucent);
        assert!(!initial.skip_intro);
        assert!(initial.autoplay_next);
        assert!(!initial.reduced_motion);

        let updated = settings_patch_call(&state, json!({"playback_speed": 1.25, "skip_intro": true, "subtitle_background": "solid", "reduced_motion": true, "subtitle_size": "large", "autoplay_next": false})).await.unwrap();
        assert_eq!(updated.playback_speed, PlaybackSpeed::Fast125);
        assert_eq!(updated.playback_speed.value(), 1.25);
        assert_eq!(updated.subtitle_background, SubtitleBackground::Solid);
        assert!(updated.skip_intro);
        assert!(updated.reduced_motion);
        assert!(!updated.autoplay_next);
        assert_eq!(updated.subtitle_size, sc_core::SubtitleSize::Large);
        // Persisted and visible through GET.
        let fetched = settings_get(State(state.clone())).await.unwrap().0;
        assert_eq!(fetched, updated);
        // Partial update leaves everything else alone.
        let partial = settings_patch_call(&state, json!({"skip_intro": false})).await.unwrap();
        assert!(!partial.skip_intro);
        assert_eq!(partial.playback_speed, PlaybackSpeed::Fast125);
        assert_eq!(partial.subtitle_background, SubtitleBackground::Solid);
        assert!(!partial.autoplay_next);
        // Invalid values are rejected and change nothing.
        for bad in [json!({"playback_speed": 2.0}), json!({"playback_speed": "fast"}), json!({"subtitle_background": "opaque"}), json!({"skip_intro": "yes"}), json!({"unknown_field": true})] {
            assert!(settings_patch_call(&state, bad.clone()).await.is_err(), "{bad} must be rejected");
        }
        let after_bad = settings_get(State(state.clone())).await.unwrap().0;
        assert_eq!(after_bad, partial);
        // JSON wire form uses a plain number and snake_case strings.
        let raw = serde_json::to_value(&after_bad).unwrap();
        assert_eq!(raw["playback_speed"], 1.25);
        assert_eq!(raw["subtitle_background"], "solid");
        assert_eq!(raw["skip_intro"], false);
    }

    #[tokio::test]
    async fn data_export_reset_and_import_round_trip() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store.upsert_title(&title_with_tmdb_id("local:a", MediaKind::Movie, None)).unwrap();
        let mut series = title_with_tmdb_id("local:show", MediaKind::Series, Some(1396));
        series.title = LocalizedText::both("Шоу", "Show");
        store.upsert_title(&series).unwrap();
        let mut ep = sc_core::Episode {
            id: "local:show:s01e01".into(),
            title_id: "local:show".into(),
            season: 1,
            episode: 1,
            title: LocalizedText::ru_only("Пилот"),
            synopsis: None,
            runtime_minutes: None,
            air_date: None,
            still: None,
        };
        store.upsert_episode(&ep).unwrap();
        ep.season = 1;
        ep.episode = 2;
        ep.id = "local:show:s01e02".into();
        store.upsert_episode(&ep).unwrap();
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");

        // Prepare user data: settings, favorite, two progress rows, one search.
        settings_patch_call(&state, json!({"playback_speed": 1.5, "skip_intro": true})).await.unwrap();
        store.set_favorite("local:a", true, Utc::now()).unwrap();
        save_progress_input(&state, "local:a".into(), ProgressInput { title_id: "local:a".into(), item_id: None, episode_id: None, season: None, episode: None, position_secs: 1234.5, duration_secs: 7200.0, speed: Some(1.25), audio_track: Some("rus".into()), subtitle_track: Some("local-sub:abc".into()), subtitle_offset_ms: Some(250) }).unwrap();
        save_progress_input(&state, "local:show:s01e01".into(), ProgressInput { title_id: "local:show".into(), item_id: None, episode_id: Some("local:show:s01e01".into()), season: Some(1), episode: Some(1), position_secs: 300.0, duration_secs: 2820.0, speed: None, audio_track: None, subtitle_track: None, subtitle_offset_ms: None }).unwrap();
        let _ = catalog(State(state.clone()), Ok(Query(plain_catalog_params(Some("Шоу"))))).await.unwrap();
        assert_eq!(store.recent_searches(5).unwrap().len(), 1);

        let listed = progress_list(State(state.clone())).await.unwrap().0;
        assert_eq!(listed["total"], 2);
        let items = listed["items"].as_array().unwrap();
        assert!(items.iter().any(|row| row["item_id"] == "local:a" && row["position_secs"] == 1234.5 && row["audio_track"] == "rus" && row["subtitle_offset_ms"] == 250 && row["speed"] == 1.25), "{items:?}");
        assert!(items.iter().any(|row| row["item_id"] == "local:show:s01e01" && row["watched"] == false));

        // Export.
        let export = data_export(State(state.clone())).await.unwrap().0;
        assert_eq!(export["ok"], true);
        let backup = export["backup"].clone();
        assert_eq!(backup["schema"], "kadr.backup.v2");
        // v2 carries the personal lists; nothing was stored → empty arrays.
        assert_eq!(backup["watchlist"], json!([]));
        assert_eq!(backup["personal_ratings"], json!([]));
        assert_eq!(backup["favorites"], json!(["local:a"]));
        assert_eq!(backup["progress"].as_array().unwrap().len(), 2);
        assert_eq!(backup["settings"]["playback_speed"], 1.5);
        assert_eq!(backup["settings"]["skip_intro"], true);
        assert_eq!(backup["search_history"], json!(["шоу"]));
        assert!(backup.get("exported_at").and_then(Value::as_str).is_some());
        // No filesystem paths or credentials leak into the backup.
        let text = backup.to_string();
        assert!(!text.contains("library_files") && !text.contains("media_dir") && !text.contains("api_key"));
        // JSON round-trip through a string, as a real client would.
        let backup: Value = serde_json::from_str(&text).unwrap();

        // Reset progress + history; favorites and settings survive.
        let reset = data_reset(State(state.clone()), Ok(Json(DataResetInput { progress: true, history: true }))).await.unwrap().0;
        assert_eq!(reset["ok"], true);
        assert_eq!(reset["removed"]["progress"], 2);
        assert_eq!(reset["removed"]["history"], 1);
        assert!(store.all_progress().unwrap().is_empty());
        assert!(store.recent_searches(5).unwrap().is_empty());
        assert_eq!(store.favorites().unwrap().len(), 1);
        assert_eq!(store.load_settings().unwrap().playback_speed, PlaybackSpeed::Fast150);
        // Empty reset changes nothing and is not an error.
        let noop = data_reset(State(state.clone()), Ok(Json(DataResetInput::default()))).await.unwrap().0;
        assert_eq!(noop["removed"]["progress"], 0);
        assert_eq!(noop["removed"]["history"], 0);
        // Reset with only history does not touch progress.
        save_progress_input(&state, "local:a".into(), ProgressInput { title_id: "local:a".into(), item_id: None, episode_id: None, season: None, episode: None, position_secs: 50.0, duration_secs: 100.0, speed: None, audio_track: None, subtitle_track: None, subtitle_offset_ms: None }).unwrap();
        let _ = data_reset(State(state.clone()), Ok(Json(DataResetInput { progress: false, history: true }))).await.unwrap();
        assert_eq!(store.all_progress().unwrap().len(), 1);

        // Change local state so the restore is observable.
        let _ = settings_patch_call(&state, json!({"playback_speed": 1.0, "skip_intro": false})).await.unwrap();
        store.set_favorite("local:a", false, Utc::now()).unwrap();
        store.clear_all_progress().unwrap();

        // Import the bare backup object (as saved above).
        let imported = data_import(State(state.clone()), Ok(Json(backup.clone()))).await.unwrap().0;
        assert_eq!(imported["ok"], true, "{imported}");
        assert_eq!(imported["replace"], true);
        assert_eq!(imported["favorites"]["imported"], 1);
        assert_eq!(imported["favorites"]["skipped_unknown"].as_array().unwrap().len(), 0);
        assert_eq!(imported["progress"]["imported"], 2);
        assert_eq!(imported["progress"]["failed"], 0);
        assert_eq!(imported["settings"]["applied"], true);
        assert!(store.is_favorite("local:a").unwrap());
        let restored = store.all_progress().unwrap();
        assert_eq!(restored.len(), 2);
        let movie = restored.iter().find(|row| row.item_id == "local:a").unwrap();
        assert_eq!(movie.position_secs, 1234.5);
        assert_eq!(movie.duration_secs, 7200.0);
        assert_eq!(movie.audio_track.as_deref(), Some("rus"));
        assert_eq!(movie.subtitle_track.as_deref(), Some("local-sub:abc"));
        assert_eq!(movie.subtitle_offset_ms, 250);
        assert!(!movie.watched);
        let restored_settings = store.load_settings().unwrap();
        assert_eq!(restored_settings.playback_speed, PlaybackSpeed::Fast150);
        assert!(restored_settings.skip_intro);
        assert_eq!(store.recent_searches(5).unwrap(), vec!["шоу".to_string()]);
        // Export again: same data (order of keys/timestamps aside).
        let again = data_export(State(state.clone())).await.unwrap().0["backup"].clone();
        assert_eq!(again["favorites"], backup["favorites"]);
        assert_eq!(again["progress"].as_array().unwrap().len(), 2);
        assert_eq!(again["settings"]["playback_speed"], 1.5);

        // Envelope form `{backup: {...}}` and merged import (replace:false) also work.
        let mut second = backup.clone();
        second["replace"] = json!(false);
        second["search_history"] = json!([]);
        let merged = data_import(State(state.clone()), Ok(Json(json!({"backup": second})))).await.unwrap().0;
        assert_eq!(merged["ok"], true);
        assert_eq!(merged["replace"], false);
        assert_eq!(merged["favorites"]["imported"], 1);
        assert_eq!(merged["favorites"]["removed"], 0);
        assert_eq!(merged["progress"]["imported"], 2);
        assert_eq!(merged["progress"]["removed"], 0, "merge keeps existing rows");
        assert_eq!(store.all_progress().unwrap().len(), 2);

        // Unknown favorite ids are skipped, not invented.
        let mut with_unknown = backup.clone();
        with_unknown["favorites"] = json!(["local:a", "local:ghost", "local:ghost"]);
        let result = data_import(State(state.clone()), Ok(Json(with_unknown))).await.unwrap().0;
        assert_eq!(result["favorites"]["imported"], 1);
        assert_eq!(result["favorites"]["skipped_unknown"], json!(["local:ghost"]));
        assert!(store.get_title("local:ghost").unwrap().is_none());

        // Replace semantics: favorites/progress not present in the backup are removed.
        let snapshot = data_export(State(state.clone())).await.unwrap().0["backup"].clone();
        let mut one = snapshot.clone();
        one["progress"] = json!([snapshot["progress"][0].clone()]);
        one["favorites"] = json!([]);
        let replaced = data_import(State(state.clone()), Ok(Json(one))).await.unwrap().0;
        assert_eq!(replaced["replace"], true);
        assert_eq!(replaced["progress"]["imported"], 1);
        assert_eq!(replaced["progress"]["removed"], 2);
        assert_eq!(store.all_progress().unwrap().len(), 1);
        assert_eq!(replaced["favorites"]["removed"], 1);
        assert!(store.favorites().unwrap().is_empty());
    }

    #[tokio::test]
    async fn data_import_validates_everything_before_writing() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store.upsert_title(&title_with_tmdb_id("local:a", MediaKind::Movie, None)).unwrap();
        let mut series = title_with_tmdb_id("local:show", MediaKind::Series, Some(1396));
        series.title = LocalizedText::both("Шоу", "Show");
        store.upsert_title(&series).unwrap();
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        store.set_favorite("local:a", true, Utc::now()).unwrap();
        save_progress_input(&state, "local:a".into(), ProgressInput { title_id: "local:a".into(), item_id: None, episode_id: None, season: None, episode: None, position_secs: 77.0, duration_secs: 100.0, speed: None, audio_track: None, subtitle_track: None, subtitle_offset_ms: None }).unwrap();
        let good_progress = serde_json::to_value(store.all_progress().unwrap()[0].clone()).unwrap();
        let before_progress = store.all_progress().unwrap();
        let before_settings = store.load_settings().unwrap();

        let bad_backups = [
            // unknown title in progress
            json!({"favorites": [], "progress": [{"title_id": "local:ghost", "position_secs": 10.0, "duration_secs": 100.0}], "settings": {"skip_intro": true}}),
            // invented episode of a series
            json!({"favorites": [], "progress": [{"title_id": "local:show", "episode_id": "local:show:s03e09", "season": 3, "episode": 9, "position_secs": 10.0, "duration_secs": 100.0}], "settings": {"skip_intro": true}}),
            // movie-style progress on a series
            json!({"favorites": [], "progress": [{"title_id": "local:show", "position_secs": 10.0, "duration_secs": 100.0}], "settings": {"skip_intro": true}}),
            // negative position
            json!({"favorites": [], "progress": [{"title_id": "local:a", "position_secs": -5.0, "duration_secs": 100.0}], "settings": {"skip_intro": true}}),
            // zero duration
            json!({"favorites": [], "progress": [{"title_id": "local:a", "position_secs": 5.0, "duration_secs": 0.0}], "settings": {"skip_intro": true}}),
            // second entry invalid after a valid first one
            json!({"favorites": [], "progress": [good_progress.clone(), {"title_id": "local:ghost", "position_secs": 1.0, "duration_secs": 10.0}], "settings": {"skip_intro": true}}),
            // duplicate item ids
            json!({"favorites": [], "progress": [good_progress.clone(), {"title_id": "local:a", "position_secs": 12.0, "duration_secs": 100.0}], "settings": {"skip_intro": true}}),
            // unknown settings field / invalid value
            json!({"favorites": [], "progress": [good_progress.clone()], "settings": {"telemetry": true}}),
            json!({"favorites": [], "progress": [good_progress.clone()], "settings": {"playback_speed": 3.0}}),
            // wrong schema
            json!({"schema": "something.else", "favorites": [], "progress": [good_progress.clone()], "settings": {"skip_intro": true}}),
            // empty backup
            json!({"schema": "kadr.backup.v1"}),
            // subtitle offset out of range
            json!({"favorites": [], "progress": [{"title_id": "local:a", "position_secs": 1.0, "duration_secs": 100.0, "subtitle_offset_ms": 9_999_999}], "settings": {"skip_intro": true}}),
        ];
        for (index, bad) in bad_backups.iter().enumerate() {
            let error = data_import(State(state.clone()), Ok(Json(bad.clone()))).await.unwrap_err();
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "#{index} {bad}: {error:?}");
            assert_eq!(store.all_progress().unwrap(), before_progress, "#{index}: progress must be untouched");
            assert_eq!(store.load_settings().unwrap(), before_settings, "#{index}: settings must be untouched");
            assert!(store.is_favorite("local:a").unwrap(), "#{index}: favorites must be untouched");
        }
        // A valid import still works after all the rejected ones.
        let ok = data_import(State(state.clone()), Ok(Json(json!({"favorites": ["local:a"], "progress": [good_progress], "settings": {"skip_intro": true}})))).await.unwrap().0;
        assert_eq!(ok["ok"], true);
        assert!(store.load_settings().unwrap().skip_intro);
    }

    #[tokio::test]
    async fn delete_history_and_progress_endpoints_report_counts() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store.upsert_title(&title_with_tmdb_id("local:a", MediaKind::Movie, None)).unwrap();
        store.upsert_title(&title_with_tmdb_id("local:b", MediaKind::Movie, None)).unwrap();
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        save_progress_input(&state, "local:a".into(), ProgressInput { title_id: "local:a".into(), item_id: None, episode_id: None, season: None, episode: None, position_secs: 30.0, duration_secs: 100.0, speed: None, audio_track: None, subtitle_track: None, subtitle_offset_ms: None }).unwrap();
        save_progress_input(&state, "local:b".into(), ProgressInput { title_id: "local:b".into(), item_id: None, episode_id: None, season: None, episode: None, position_secs: 50.0, duration_secs: 100.0, speed: None, audio_track: None, subtitle_track: None, subtitle_offset_ms: None }).unwrap();
        store.record_search("матрица", 1, Utc::now()).unwrap();
        store.record_search("шоу", 0, Utc::now()).unwrap();

        // DELETE /api/history clears only search history.
        let cleared = watch_history_clear(State(state.clone())).await.unwrap().0;
        assert_eq!(cleared["ok"], true);
        assert_eq!(cleared["removed"], 2);
        assert!(store.recent_searches(10).unwrap().is_empty());
        assert_eq!(store.all_progress().unwrap().len(), 2, "watch progress is not search history");
        let again = watch_history_clear(State(state.clone())).await.unwrap().0;
        assert_eq!(again["removed"], 0, "idempotent");

        // DELETE /api/progress clears all positions, nothing else.
        store.set_favorite("local:a", true, Utc::now()).unwrap();
        let cleared = progress_clear_all(State(state.clone())).await.unwrap().0;
        assert_eq!(cleared["ok"], true);
        assert_eq!(cleared["removed"], 2);
        assert!(store.all_progress().unwrap().is_empty());
        assert!(store.continue_watching(10).unwrap().is_empty());
        assert_eq!(store.favorites().unwrap().len(), 1);
        let listed = progress_list(State(state.clone())).await.unwrap().0;
        assert_eq!(listed["total"], 0);
        assert_eq!(listed["items"], json!([]));
        let again = progress_clear_all(State(state.clone())).await.unwrap().0;
        assert_eq!(again["removed"], 0);
    }

    // ---- TMDB candidate lookup for the manual-match dialog -----------------
    // Mock search answers (see mock_movie_search / mock_tv_search) are shaped
    // like TMDB: they include titles of other years even when `year` is sent
    // (TMDB only ranks by year), so year tests also prove the hard filter.


    async fn candidates_call(state: &AppState, params: Value) -> Result<Value, ApiError> {
        // HTTP query strings are always text: coerce numeric `year`/`limit`
        // the same way `?year=2005&limit=2` reaches the handler.
        let mut params = params;
        if let Some(object) = params.as_object_mut() {
            if let Some(value) = object.get("year").and_then(Value::as_u64) {
                object.insert("year".to_owned(), json!(value.to_string()));
            }
        }
        let parsed: CandidateSearchParams =
            serde_json::from_value(params).map_err(|error| ApiError::bad_request(error.to_string()))?;
        discover_match_candidates(State(state.clone()), Ok(Query(parsed)))
            .await
            .map(|Json(value)| value)
    }

    #[tokio::test]
    async fn discover_search_returns_namespaced_candidates_with_filters_and_language() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = state_with_provider(Arc::clone(&store), &mock);

        // Mixed lookup (no kind): both endpoints, merged by popularity descending.
        let mixed = candidates_call(&state, json!({"q": "matrix"})).await.unwrap();
        assert_eq!(mixed["available"], true, "{mixed}");
        assert_eq!(mixed["provider"], "tmdb");
        assert_eq!(mixed["reason"], Value::Null);
        assert_eq!(mixed["total"], 4, "{mixed}");
        assert_eq!(mixed["truncated"], false);
        assert!(mixed["attribution"].as_str().unwrap().contains("TMDB"));
        let items = mixed["items"].as_array().unwrap();
        let ids: Vec<(u64, &str)> = items.iter().map(|c| (c["tmdb_id"].as_u64().unwrap(), c["kind"].as_str().unwrap())).collect();
        assert_eq!(ids, vec![(603, "movie"), (1396, "tv"), (1397, "tv"), (604, "movie")], "popularity order, broken entries skipped, tv ids never reported as movie");
        let matrix = &items[0];
        assert_eq!(matrix["title"], "Матрица");
        assert_eq!(matrix["original_title"], "The Matrix");
        assert_eq!(matrix["year"], 1999);
        assert_eq!(matrix["poster"], "https://image.tmdb.org/t/p/w342/matrix-poster.jpg");
        assert_eq!(matrix["overview"], "Хакер узнаёт правду.");
        assert_eq!(matrix["tmdb_id"], 603);
        let calls = mock.calls.lock().unwrap().clone();
        assert!(calls.iter().any(|c| c == "movie_search:matrix:ru-RU"), "{calls:?}");
        assert!(calls.iter().any(|c| c == "tv_search:matrix:ru-RU"), "{calls:?}");

        // kind=movie: only the movie endpoint is consulted; only movie items returned.
        mock.calls.lock().unwrap().clear();
        let movies = candidates_call(&state, json!({"q": "matrix", "kind": "movie"})).await.unwrap();
        assert_eq!(movies["available"], true);
        let movie_items = movies["items"].as_array().unwrap();
        let movie_ids: Vec<u64> = movie_items.iter().map(|c| c["tmdb_id"].as_u64().unwrap()).collect();
        assert_eq!(movie_ids, vec![604, 603], "upstream order kept for a single kind");
        assert!(movie_items.iter().all(|c| c["kind"] == "movie"), "{movie_items:?}");
        let reloaded = movie_items.iter().find(|c| c["tmdb_id"] == 604).unwrap();
        assert_eq!(reloaded["title"], "Матрица: Перезагрузка");
        assert_eq!(reloaded["original_title"], "The Matrix Reloaded");
        assert_eq!(reloaded["year"], 2003);
        assert_eq!(reloaded["poster"], "https://image.tmdb.org/t/p/w342/reloaded.jpg");
        let calls = mock.calls.lock().unwrap().clone();
        assert!(calls.iter().any(|c| c == "movie_search:matrix:ru-RU"), "{calls:?}");
        assert!(!calls.iter().any(|c| c.starts_with("tv_search")), "kind=movie never calls search/tv: {calls:?}");

        // kind=movie + year: the year is forwarded to TMDB (`year=`) AND applied as a
        // hard filter: TMDB still returns the 2003 sequel for year=1999, but only
        // candidates actually released in 1999 are returned.
        mock.calls.lock().unwrap().clear();
        let movies_1999 = candidates_call(&state, json!({"q": "matrix", "kind": "movie", "year": "1999"})).await.unwrap();
        let ids_1999: Vec<u64> = movies_1999["items"].as_array().unwrap().iter().map(|c| c["tmdb_id"].as_u64().unwrap()).collect();
        assert_eq!(ids_1999, vec![603], "only the 1999 film, not the 2003 sequel: {movies_1999}");
        assert_eq!(movies_1999["items"][0]["year"], 1999);
        let calls = mock.calls.lock().unwrap().clone();
        assert!(calls.contains(&"movie_search_year:matrix:1999".to_string()), "year is forwarded as TMDB `year`: {calls:?}");
        let movies_2003 = candidates_call(&state, json!({"q": "matrix", "kind": "movie", "year": "2003"})).await.unwrap();
        let ids_2003: Vec<u64> = movies_2003["items"].as_array().unwrap().iter().map(|c| c["tmdb_id"].as_u64().unwrap()).collect();
        assert_eq!(ids_2003, vec![604], "only the 2003 sequel: {movies_2003}");
        let movies_1980 = candidates_call(&state, json!({"q": "matrix", "kind": "movie", "year": "1980"})).await.unwrap();
        assert_eq!(movies_1980["total"], 0, "a year nobody matches is an empty success");
        assert_eq!(movies_1980["available"], true);

        // kind=tv (series, show): only the TV endpoint, TV year parameter and hard filter.
        mock.calls.lock().unwrap().clear();
        let shows = candidates_call(&state, json!({"q": "matrix", "kind": "tv"})).await.unwrap();
        let show_items = shows["items"].as_array().unwrap();
        let show_ids: Vec<u64> = show_items.iter().map(|c| c["tmdb_id"].as_u64().unwrap()).collect();
        assert_eq!(show_ids, vec![1396, 1397]);
        assert!(show_items.iter().all(|c| c["kind"] == "tv"), "{show_items:?}");
        assert_eq!(show_items[0]["title"], "Образцовое шоу");
        assert_eq!(show_items[0]["original_title"], "Sample Show");
        assert_eq!(show_items[0]["year"], 2024);
        assert_eq!(show_items[1]["title"], "Матрица: Сериал");
        assert_eq!(show_items[1]["year"], 2005);
        assert_eq!(show_items[1]["poster"], Value::Null, "missing poster stays null, not a broken URL");
        let calls = mock.calls.lock().unwrap().clone();
        assert!(calls.iter().any(|c| c == "tv_search:matrix:ru-RU"), "{calls:?}");
        assert!(!calls.iter().any(|c| c.starts_with("movie_search")), "{calls:?}");
        mock.calls.lock().unwrap().clear();
        let shows_2005 = candidates_call(&state, json!({"q": "matrix", "kind": "tv", "year": 2005})).await.unwrap();
        let show_ids_2005: Vec<u64> = shows_2005["items"].as_array().unwrap().iter().map(|c| c["tmdb_id"].as_u64().unwrap()).collect();
        assert_eq!(show_ids_2005, vec![1397], "year is a hard filter for series too: {shows_2005}");
        let calls = mock.calls.lock().unwrap().clone();
        assert!(calls.contains(&"tv_search_year:matrix:2005".to_string()), "TV year goes to first_air_date_year: {calls:?}");

        // language=en: TMDB answers in English, cache is per language.
        mock.calls.lock().unwrap().clear();
        let english = candidates_call(&state, json!({"q": "matrix", "kind": "movie", "language": "en"})).await.unwrap();
        let english_items = english["items"].as_array().unwrap();
        assert_eq!(english_items.len(), 1);
        assert_eq!(english_items[0]["title"], "The Matrix");
        assert_eq!(english_items[0]["overview"], "A hacker learns the truth.");
        assert!(mock.calls.lock().unwrap().iter().any(|c| c == "movie_search:matrix:en-US"), "{:?}", mock.calls.lock().unwrap());

        // Alias "series" behaves like "tv"; unknown kind is rejected.
        let alias = candidates_call(&state, json!({"q": "matrix", "kind": "series"})).await.unwrap();
        assert_eq!(alias["total"], 2);
        let error = candidates_call(&state, json!({"q": "matrix", "kind": "book"})).await.unwrap_err();
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert!(error.message.contains("kind must be"), "{}", error.message);
        let multi = candidates_call(&state, json!({"q": "matrix", "kind": "multi"})).await.unwrap();
        assert_eq!(multi["total"], 4);
    }

    #[tokio::test]
    async fn discover_search_caches_answers_limits_and_validates_input() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = state_with_provider(Arc::clone(&store), &mock);
        let first = candidates_call(&state, json!({"q": "matrix"})).await.unwrap();
        assert_eq!(first["total"], 4);
        mock.calls.lock().unwrap().clear();

        // Same query (case/whitespace-insensitive) -> cached, no provider call.
        let cached = candidates_call(&state, json!({"q": "  MATRIX "})).await.unwrap();
        assert_eq!(cached["items"], first["items"]);
        assert!(mock.calls.lock().unwrap().is_empty(), "second lookup is served from the 5-minute cache: {:?}", mock.calls.lock().unwrap());

        // Smaller limit is applied to the cached answer without refetching.
        let limited = candidates_call(&state, json!({"q": "matrix", "limit": 2})).await.unwrap();
        assert_eq!(limited["items"].as_array().unwrap().len(), 2);
        assert_eq!(limited["total"], 2);
        assert_eq!(limited["truncated"], true);
        assert_eq!(limited["items"][0]["tmdb_id"], 603);
        assert!(mock.calls.lock().unwrap().is_empty());
        // A different kind is a different cache entry -> provider called once for the movie endpoint.
        mock.calls.lock().unwrap().clear();
        let filtered = candidates_call(&state, json!({"q": "matrix", "kind": "movie"})).await.unwrap();
        assert_eq!(filtered["total"], 2);
        assert!(mock.calls.lock().unwrap().iter().any(|c| c == "movie_search:matrix:ru-RU"));
        // Repeating the filtered query is cached too.
        mock.calls.lock().unwrap().clear();
        let again = candidates_call(&state, json!({"q": "matrix", "kind": "movie", "limit": 1})).await.unwrap();
        assert_eq!(again["items"].as_array().unwrap().len(), 1);
        assert_eq!(again["truncated"], true);
        assert!(mock.calls.lock().unwrap().is_empty());

        // Explicit zero limit clamps to 1.
        let one = candidates_call(&state, json!({"q": "matrix", "limit": 0})).await.unwrap();
        assert_eq!(one["items"].as_array().unwrap().len(), 1);

        // Truncation flag when more than `limit` items came back.
        let many = candidates_call(&state, json!({"q": "matrix forever", "kind": "movie", "limit": 2})).await.unwrap();
        assert_eq!(many["items"].as_array().unwrap().len(), 2);
        assert_eq!(many["truncated"], true);
        let full = candidates_call(&state, json!({"q": "matrix forever", "kind": "movie"})).await.unwrap();
        assert_eq!(full["items"].as_array().unwrap().len(), 3);
        assert_eq!(full["truncated"], false);

        // Blank/missing query: empty list, provider not called, never an error.
        mock.calls.lock().unwrap().clear();
        for params in [json!({"q": ""}), json!({"q": "   "}), json!({})] {
            let empty = candidates_call(&state, params.clone()).await.unwrap();
            assert_eq!(empty["available"], true, "{params}: {empty}");
            assert_eq!(empty["items"], json!([]));
            assert_eq!(empty["total"], 0);
            assert_eq!(empty["truncated"], false);
        }
        assert!(mock.calls.lock().unwrap().is_empty());

        // Validation errors: 400 JSON, provider not called.
        for bad in [
            json!({"q": "matrix", "kind": "book"}),
            json!({"q": "matrix", "year": "abc"}),
            json!({"q": "matrix", "year": "1800"}),
            json!({"q": "matrix", "year": "2110"}),
            json!({"q": "matrix", "language": "de"}),
            json!({"q": "x".repeat(101)}),
            json!({"q": "matrix\nDROP"}),
        ] {
            let error = candidates_call(&state, bad.clone()).await.unwrap_err();
            assert_eq!(error.status, StatusCode::BAD_REQUEST, "{bad}");
        }
        assert!(mock.calls.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn discover_search_degrades_like_watch_providers_and_never_caches_failures() {
        // Upstream 500: 200 with available:false + provider_error, retried next time.
        let failing = spawn_mock_tmdb(false, true).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        let failing_state = state_with_provider(Arc::clone(&store), &failing);
        let broken = candidates_call(&failing_state, json!({"q": "the matrix", "kind": "movie"})).await.unwrap();
        assert_eq!(broken["available"], false, "{broken}");
        assert_eq!(broken["reason"], "provider_error");
        assert_eq!(broken["items"], json!([]));
        assert_eq!(broken["total"], 0);
        let after_first = failing.calls.lock().unwrap().len();
        let retried = candidates_call(&failing_state, json!({"q": "the matrix", "kind": "movie"})).await.unwrap();
        assert_eq!(retried["available"], false);
        assert!(failing.calls.lock().unwrap().len() > after_first, "failures are not cached");

        // No provider / demo / invalid credential all degrade to the same shape with distinct reasons.
        for (demo, reason) in [(false, "missing_credential"), (false, "invalid_credential"), (true, "demo_mode")] {
            let offline = state_without_provider(Arc::clone(&store), demo, reason);
            let answer = candidates_call(&offline, json!({"q": "matrix"})).await.unwrap();
            assert_eq!(answer["available"], false, "{reason}: {answer}");
            assert_eq!(answer["reason"], reason);
            assert_eq!(answer["items"], json!([]));
            assert_eq!(answer["total"], 0);
        }
    }

    // ---- LAN remote: loopback endpoints (task-37) --------------------------

    fn state_with_remote(store: Arc<Store>) -> AppState {
        let mut state = state_without_provider(store, false, "missing_credential");
        let config = crate::remote::RemoteConfig {
            enabled: true,
            port: 8799,
            bind: Ipv4Addr::LOCALHOST,
            token_ttl_secs: 3600,
            pairing_ttl_secs: 120,
            max_devices: 3,
        };
        state.remote = Arc::new(crate::remote::RemoteHub::new(config));
        state
    }

    #[tokio::test]
    async fn remote_endpoints_are_disabled_by_default_and_refuse_to_leak_secrets() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        // Default state: flag off -> status says disabled, pairing/state are 503.
        let status = remote_status(State(state.clone())).await.unwrap().0;
        assert_eq!(status["enabled"], false);
        assert_eq!(status["port"], Value::Null);
        assert_eq!(status["pair_url"], Value::Null);
        assert_eq!(status["devices"], json!([]));
        let health = health(State(state.clone())).await.unwrap().0;
        assert_eq!(health["remote"]["enabled"], false);
        assert_eq!(health["remote"]["port"], Value::Null);
        assert_eq!(health["remote"]["devices"], 0);
        assert_eq!(remote_pairing_start(State(state.clone())).await.unwrap_err().status, StatusCode::SERVICE_UNAVAILABLE);
        let error = remote_state_put(State(state.clone()), Ok(Json(crate::remote::PlayerState { title: Some("x".into()), subtitle: None, playing: true, position: 1.0, duration: 100.0, updated_at: None }))).await.unwrap_err();
        assert_eq!(error.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(remote_state_clear(State(state.clone())).await.unwrap_err().status, StatusCode::SERVICE_UNAVAILABLE);
        // Polling when nothing was ever enabled still answers with an empty queue (harmless for a player that always polls).
        let polled = remote_commands(State(state.clone()), Ok(Query(RemoteCommandsParams { after: Some(0), wait: Some("false".into()), timeout_ms: None }))).await.unwrap().0;
        assert_eq!(polled["items"], json!([]));
        assert_eq!(polled["total"], 0);
        assert_eq!(polled["latest_seq"], 0);
    }

    #[tokio::test]
    async fn remote_loopback_pairing_commands_state_and_revoke_flow() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = state_with_remote(Arc::clone(&store));
        let health = health(State(state.clone())).await.unwrap().0;
        assert_eq!(health["remote"]["enabled"], true);
        assert_eq!(health["remote"]["port"], 8799);
        assert_eq!(health["remote"]["devices"], 0);

        // Pairing code for the host screen: 6 digits, pair_url and remaining slots; no token in status.
        let info = remote_pairing_start(State(state.clone())).await.unwrap().0;
        assert_eq!(info["code"].as_str().unwrap().len(), 6);
        assert_eq!(info["expires_in"], 120);
        assert!(info["pair_url"].as_str().unwrap().ends_with(":8799/remote"), "{info}");
        assert_eq!(info["remaining_slots"], 3);
        let code = info["code"].as_str().unwrap().to_owned();
        let status = remote_status(State(state.clone())).await.unwrap().0;
        assert_eq!(status["pairing"]["active"], true);
        assert!(!status.to_string().contains(&code), "the pairing code is not repeated in status/health");
        assert!(!status.to_string().contains("token"));

        // The phone pairs through the hub (LAN listener tested separately) -> devices listed without tokens.
        let grant = state.remote.pair(&code, "Pixel 8", "192.168.1.50".parse().unwrap(), Utc::now()).unwrap();
        let status = remote_status(State(state.clone())).await.unwrap().0;
        let devices = status["devices"].as_array().unwrap();
        assert_eq!(devices.len(), 1);
        assert_eq!(devices[0]["id"], grant.device_id);
        assert_eq!(devices[0]["name"], "Pixel 8");
        assert!(devices[0].get("token").is_none() && devices[0].get("token_hash").is_none());
        assert!(!status.to_string().contains(&grant.token));
        // A second start issues a new code (status never shows codes, only activity/TTL).
        let info2 = remote_pairing_start(State(state.clone())).await.unwrap().0;
        assert_eq!(info2["remaining_slots"], 2);

        // Host state post -> stored, broadcastable; immediate second post -> 429 (max 4/s).
        let first = remote_state_put(State(state.clone()), Ok(Json(crate::remote::PlayerState { title: Some("Во все тяжкие".into()), subtitle: Some("S01E01 · Пилот".into()), playing: true, position: 42.0, duration: 2820.0, updated_at: None }))).await.unwrap().0;
        assert_eq!(first["ok"], true);
        assert_eq!(first["state"]["title"], "Во все тяжкие");
        assert_eq!(first["state"]["type"], "state");
        let limited = remote_state_put(State(state.clone()), Ok(Json(crate::remote::PlayerState { playing: false, position: 43.0, duration: 2820.0, title: None, subtitle: None, updated_at: None }))).await.unwrap_err();
        assert_eq!(limited.status, StatusCode::TOO_MANY_REQUESTS);
        assert!(limited.message.contains("4 per second"));
        // Invalid state -> 400.
        let bad = remote_state_put(State(state.clone()), Ok(Json(crate::remote::PlayerState { playing: true, position: 99999.0, duration: 10.0, title: None, subtitle: None, updated_at: None }))).await.unwrap_err();
        assert_eq!(bad.status, StatusCode::BAD_REQUEST);

        // Commands queue: push one as the LAN socket would and long-poll as the host player does.
        let device = state.remote.authenticate(&grant.token, Utc::now()).unwrap();
        let record = state.remote.build_command(&device, "seek_by", None, Some(-10.0), Utc::now()).unwrap();
        let seq = state.remote.push_command(record).unwrap();
        assert_eq!(seq, 1);
        let polled = remote_commands(State(state.clone()), Ok(Query(RemoteCommandsParams { after: Some(0), wait: Some("true".into()), timeout_ms: Some(500) }))).await.unwrap().0;
        assert_eq!(polled["total"], 1);
        assert_eq!(polled["latest_seq"], 1);
        let item = &polled["items"][0];
        assert_eq!(item["seq"], 1);
        assert_eq!(item["action"], "seek_by");
        assert_eq!(item["delta"], -10.0);
        assert_eq!(item["device_id"], grant.device_id);
        assert_eq!(item["device_name"], "Pixel 8");
        assert!(item["position"].is_null() || item.get("position").is_none());
        assert!(item.get("received_at").and_then(Value::as_str).is_some());
        // after=1 is up to date: waits briefly and returns an empty list.
        let started = Instant::now();
        let polled = remote_commands(State(state.clone()), Ok(Query(RemoteCommandsParams { after: Some(1), wait: Some("true".into()), timeout_ms: Some(80) }))).await.unwrap().0;
        assert_eq!(polled["items"], json!([]));
        assert_eq!(polled["latest_seq"], 1);
        assert!(started.elapsed() >= Duration::from_millis(60), "long-poll waited for the timeout");
        // wait=false returns immediately even if the queue is empty.
        let started = Instant::now();
        let polled = remote_commands(State(state.clone()), Ok(Query(RemoteCommandsParams { after: Some(1), wait: Some("false".into()), timeout_ms: Some(5000) }))).await.unwrap().0;
        assert_eq!(polled["items"], json!([]));
        assert!(started.elapsed() < Duration::from_millis(500));
        let bad = remote_commands(State(state.clone()), Ok(Query(RemoteCommandsParams { after: Some(0), wait: Some("sometimes".into()), timeout_ms: None }))).await.unwrap_err();
        assert_eq!(bad.status, StatusCode::BAD_REQUEST);

        // State clear -> idle; then a normal update works again after the rate window.
        let cleared = remote_state_clear(State(state.clone())).await.unwrap().0;
        assert_eq!(cleared, json!({"ok": true, "cleared": true}));
        let cleared_again = remote_state_clear(State(state.clone())).await.unwrap().0;
        assert_eq!(cleared_again["cleared"], false);
        assert_eq!(remote_status(State(state.clone())).await.unwrap().0["has_state"], false);
        tokio::time::sleep(Duration::from_millis(270)).await;
        let second = remote_state_put(State(state.clone()), Ok(Json(crate::remote::PlayerState { title: None, subtitle: None, playing: false, position: 0.0, duration: 0.0, updated_at: None }))).await.unwrap().0;
        assert_eq!(second["ok"], true);
        assert_eq!(second["state"]["playing"], false);

        // Device revocation: unknown id -> 404; real id -> revoked, token no longer authenticates, revoke-all works.
        assert_eq!(remote_revoke_device(State(state.clone()), UrlPath("d_nope".into())).await.unwrap_err().status, StatusCode::NOT_FOUND);
        let revoked = remote_revoke_device(State(state.clone()), UrlPath(grant.device_id.clone())).await.unwrap().0;
        assert_eq!(revoked["ok"], true);
        assert!(state.remote.authenticate(&grant.token, Utc::now()).is_none());
        assert_eq!(remote_status(State(state.clone())).await.unwrap().0["devices"], json!([]));
        let another_code = remote_pairing_start(State(state.clone())).await.unwrap().0["code"].as_str().unwrap().to_owned();
        let another = state.remote.pair(&another_code, "Tablet", "192.168.1.51".parse().unwrap(), Utc::now()).unwrap();
        assert!(state.remote.authenticate(&another.token, Utc::now()).is_some());
        let all = remote_revoke_all(State(state.clone())).await.unwrap().0;
        assert_eq!(all, json!({"ok": true, "revoked": 1}));
        assert!(state.remote.authenticate(&another.token, Utc::now()).is_none());
        // The remote hub never touched the catalog/store.
        assert_eq!(store.list_all_titles().unwrap().len(), 0);
    }

    // ---- F3 task-62: trailers / stills / filmography ----------------------
    async fn get_json(state: &AppState, path: &str) -> (StatusCode, Value) {
        let app = build_app(state.clone());
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { let _ = axum::serve(listener, app).await; });
        let client = reqwest::Client::new();
        let resp = client.get(format!("http://{addr}{path}")).send().await.unwrap();
        let status = resp.status();
        let body: Value = serde_json::from_str(&resp.text().await.unwrap()).unwrap_or(Value::Null);
        server.abort();
        (status, body)
    }

    #[tokio::test]
    async fn title_media_endpoint_degrades_and_caches() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        store.upsert_title(&title_with_tmdb_id("local:matrix", MediaKind::Movie, Some(603))).unwrap();
        store.upsert_title(&title_with_tmdb_id("local:unmatched", MediaKind::Movie, None)).unwrap();
        let state = state_with_provider(Arc::clone(&store), &mock);

        // Upstream fixture without videos/images → available, empty lists, never an error.
        let (status, body) = get_json(&state, "/api/titles/local:matrix/media").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        assert_eq!(body["available"], true);
        assert_eq!(body["reason"], Value::Null);
        assert_eq!(body["videos"], json!([]));
        assert_eq!(body["trailer"], Value::Null);
        assert_eq!(body["images"]["backdrops"], json!([]));
        // Cached: the second call does not reach the provider again.
        let before = mock.calls.lock().unwrap().len();
        let (_, again) = get_json(&state, "/api/titles/local:matrix/media").await;
        assert_eq!(again, body);
        assert_eq!(mock.calls.lock().unwrap().len(), before);
        // The enriched cast carries TMDB person ids.
        assert_eq!(body["cast"][0]["tmdb_id"], 6384);

        // Unmatched local title, unknown title, missing credential, demo, provider failure.
        let (_, unmatched) = get_json(&state, "/api/titles/local:unmatched/media").await;
        assert_eq!(unmatched["available"], false);
        assert_eq!(unmatched["reason"], "not_matched");
        assert_eq!(unmatched["videos"], json!([]));
        let (st, _) = get_json(&state, "/api/titles/local:absent/media").await;
        assert_eq!(st, StatusCode::NOT_FOUND);
        let missing_state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let (st, missing) = get_json(&missing_state, "/api/titles/local:matrix/media").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(missing["available"], false);
        assert_eq!(missing["reason"], "missing_credential");
        let demo_state = state_without_provider(Arc::clone(&store), true, "demo_mode");
        let (_, demo) = get_json(&demo_state, "/api/titles/local:matrix/media").await;
        assert_eq!(demo["reason"], "demo_mode");
        // Failing provider (details endpoint 500s).
        let failing = spawn_mock_tmdb(true, false).await;
        let fail_state = state_with_provider(Arc::clone(&store), &failing);
        let (st, failed) = get_json(&fail_state, "/api/titles/local:matrix/media").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(failed["available"], false);
        assert_eq!(failed["reason"], "provider_error");
        assert_eq!(failed["videos"], json!([]));
    }

    #[test]
    fn trailer_is_picked_only_when_official_youtube() {
        use sc_metadata::{TitleMedia, VideoItem};
        let v = |key: &str, kind: &str, official: bool, lang: Option<&str>| VideoItem {
            key: key.into(), site: "YouTube".into(), kind: kind.into(), name: key.into(),
            official, language: lang.map(str::to_owned), published_at: None,
        };
        let media = |videos: Vec<VideoItem>| TitleMedia { videos, images: Default::default(), cast: vec![] };
        // Ranked list: ru official trailer first -> ru for ru UI, en for en UI.
        let m = media(vec![v("ruOfficial1", "Trailer", true, Some("ru")), v("enOfficial2", "Trailer", true, Some("en")), v("fanClip0003", "Clip", false, Some("en"))]);
        assert_eq!(trailers_api::pick_trailer(&m, Language::Ru).unwrap().key, "ruOfficial1");
        assert_eq!(trailers_api::pick_trailer(&m, Language::En).unwrap().key, "enOfficial2");
        // Official beats unofficial even in the other language.
        let m = media(vec![v("enOfficial2", "Trailer", true, Some("en")), v("fanRu000001", "Trailer", false, Some("ru"))]);
        assert_eq!(trailers_api::pick_trailer(&m, Language::Ru).unwrap().key, "enOfficial2");
        // No official trailer in TMDB at all (like "Breaking Bad"): the best
        // unofficial ru/en Trailer is used and stays flagged official:false.
        let fan_ru = trailers_api::pick_trailer(&media(vec![v("fanEn000001", "Trailer", false, Some("en")), v("fanRu000001", "Trailer", false, Some("ru"))]), Language::Ru).unwrap();
        assert_eq!(fan_ru.key, "fanRu000001");
        assert!(!fan_ru.official, "unofficial flag must reach the UI");
        // Official teasers alone: no "Trailer" type -> no trailer button; an
        // unofficial clip/teaser is never promoted to a trailer, and an
        // unofficial trailer in a foreign language is ignored.
        assert!(trailers_api::pick_trailer(&media(vec![v("teaser12345", "Teaser", true, Some("en"))]), Language::Ru).is_none());
        assert!(trailers_api::pick_trailer(&media(vec![v("fanClip0001", "Clip", false, Some("ru"))]), Language::Ru).is_none());
        assert!(trailers_api::pick_trailer(&media(vec![v("fanDe000001", "Trailer", false, Some("de"))]), Language::Ru).is_none());
        assert!(trailers_api::pick_trailer(&media(vec![]), Language::Ru).is_none());
    }

    #[tokio::test]
    async fn person_endpoint_returns_filmography_library_and_degrades() {
        let mock = spawn_mock_tmdb(false, false).await;
        let store = Arc::new(Store::open_in_memory().unwrap());
        store.upsert_title(&title_with_tmdb_id("local:matrix", MediaKind::Movie, Some(603))).unwrap();
        let state = state_with_provider(Arc::clone(&store), &mock);

        let (status, body) = get_json(&state, "/api/people/6384").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        assert_eq!(body["available"], true);
        assert_eq!(body["name"], "Киану Ривз");
        assert_eq!(body["biography"], "Канадский актёр.");
        assert_eq!(body["profile"], "https://image.tmdb.org/t/p/w185/keanu.jpg");
        assert_eq!(body["filmography"].as_array().unwrap().len(), 3);
        // Library matches come first (newest first), then the rest.
        assert_eq!(body["filmography"][0]["tmdb_id"], 603);
        assert_eq!(body["filmography"][0]["library_title_id"], "local:matrix");
        let first_work = &body["filmography"][0];
        assert_eq!(first_work["kind"], "movie");
        assert_eq!(first_work["year"], 1999);
        let br = body["filmography"].as_array().unwrap().iter().find(|w| w["tmdb_id"] == 335984).unwrap();
        assert_eq!(br["year"], 2017);
        assert_eq!(br["character"], "K");
        assert_eq!(br["poster"], "https://image.tmdb.org/t/p/w500/br2049.jpg");
        assert_eq!(br["rating"], 7.6);
        assert_eq!(br["library_title_id"], Value::Null);
        let tv = body["filmography"].as_array().unwrap().iter().find(|w| w["kind"] == "tv").unwrap();
        assert_eq!(tv["rating"], Value::Null, "zero votes → no rating");
        assert_eq!(body["in_library"], json!(["local:matrix"]));

        // Cached: second call must not reach TMDB.
        let before = mock.calls.lock().unwrap().len();
        let (_, again) = get_json(&state, "/api/people/6384").await;
        assert_eq!(again, body);
        assert_eq!(mock.calls.lock().unwrap().len(), before);

        // Unknown person → 200 available:false not_found; malformed id → 400.
        let (st, unknown) = get_json(&state, "/api/people/999").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(unknown["available"], false);
        assert_eq!(unknown["reason"], "not_found");
        assert_eq!(unknown["filmography"], json!([]));
        let (st, _) = get_json(&state, "/api/people/0").await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        let (st, _) = get_json(&state, "/api/people/abc").await;
        assert_eq!(st, StatusCode::BAD_REQUEST);

        // No credential / demo / provider failure.
        let missing_state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let (st, missing) = get_json(&missing_state, "/api/people/6384").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(missing["available"], false);
        assert_eq!(missing["reason"], "missing_credential");
        let failing = spawn_mock_tmdb(true, false).await;
        let fail_state = state_with_provider(Arc::clone(&store), &failing);
        let (st, failed) = get_json(&fail_state, "/api/people/6384").await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(failed["available"], false);
        assert_eq!(failed["reason"], "provider_error");
    }
    // F1 (task-60): watchlist / personal ratings HTTP tests (declared inside server::tests so they can reuse its helpers).
    #[path = "watchlist_http_tests.rs"]
    mod watchlist_http_tests;

    // task-71 (R14): time bookmarks HTTP API, exercised through the real router table.
    #[tokio::test]
    async fn bookmarks_api_crud_survives_restart_and_rejects_bad_input() {
        use axum::http::Request;
        use tower::ServiceExt;
        let directory = test_media_tempdir();
        let db_path = directory.path().join("bookmarks.db");
        let store = Arc::new(Store::open(&db_path).unwrap());
        store
            .upsert_title(&title_with_tmdb_id("local:alpha", MediaKind::Movie, None))
            .unwrap();
        let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
        let app = build_app(state);
        async fn call(app: axum::Router, method: &str, uri: &str, body: Option<&str>) -> (StatusCode, String) {
            let mut builder = Request::builder().method(method).uri(uri).header("host", "127.0.0.1:8788");
            if body.is_some() {
                builder = builder.header("content-type", "application/json");
            }
            let request = builder
                .body(match body {
                    Some(text) => axum::body::Body::from(text.to_owned()),
                    None => axum::body::Body::empty(),
                })
                .unwrap();
            let response = app.oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await.unwrap();
            (status, String::from_utf8_lossy(&bytes).into_owned())
        }
        let base = "/api/titles/local:alpha/bookmarks";

        // Empty list for a known title.
        let (status, body) = call(app.clone(), "GET", base, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let json: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(json["total"], 0, "{json}");
        assert_eq!(json["title_id"], "local:alpha");
        assert_eq!(json["items"].as_array().unwrap().len(), 0);

        // POST two bookmarks (one with a note + source, one minimal); later time first to prove ordering.
        let (status, body) = call(
            app.clone(),
            "POST",
            base,
            Some(r#"{"time_ms":65000,"source_id":"local:abcd","note":"  Развязка  "}"#),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let late: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(late["ok"], true);
        let late_id = late["bookmark"]["id"].as_i64().unwrap();
        assert_eq!(late["bookmark"]["time_ms"], 65000);
        assert_eq!(late["bookmark"]["note"], "Развязка", "note is trimmed");
        assert_eq!(late["bookmark"]["source_id"], "local:abcd");
        assert_eq!(late["bookmark"]["title_id"], "local:alpha");
        assert!(late["bookmark"]["created_at"].as_str().is_some_and(|s| s.contains('T')));
        let (status, body) = call(app.clone(), "POST", base, Some(r#"{"time_ms":5000}"#)).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let early: Value = serde_json::from_str(&body).unwrap();
        let early_id = early["bookmark"]["id"].as_i64().unwrap();
        assert!(early["bookmark"].get("note").is_none(), "absent optional fields are omitted: {body}");
        assert!(early_id != late_id);

        // GET returns both, sorted by time.
        let (status, body) = call(app.clone(), "GET", base, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let listed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(listed["total"], 2, "{listed}");
        let items = listed["items"].as_array().unwrap();
        assert_eq!(items[0]["id"], early_id);
        assert_eq!(items[0]["time_ms"], 5000);
        assert_eq!(items[1]["id"], late_id);
        assert_eq!(items[1]["note"], "Развязка");

        // Validation: unknown title → 404 for GET/POST/DELETE; bad JSON → 400; bad values → 422.
        let (status, _) = call(app.clone(), "GET", "/api/titles/local:nope/bookmarks", None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = call(app.clone(), "POST", "/api/titles/local:nope/bookmarks", Some(r#"{"time_ms":1000}"#)).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = call(app.clone(), "POST", base, Some("not json")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = call(app.clone(), "POST", base, Some(r#"{"time_ms":"soon"}"#)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = call(app.clone(), "POST", base, Some(r#"{"time_ms":-5}"#)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        let (status, _) = call(app.clone(), "POST", base, Some(r#"{"time_ms":1000,"note":"строка\nс переводом"}"#)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        let too_long = format!(r#"{{"time_ms":1000,"note":"{}"}}"#, "ж".repeat(sc_store::MAX_BOOKMARK_NOTE_CHARS + 1));
        let (status, _) = call(app.clone(), "POST", base, Some(&too_long)).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        // Nothing invalid was stored.
        let (_, body) = call(app.clone(), "GET", base, None).await;
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["total"], 2);

        // DELETE removes the early one; repeating is idempotent; a foreign/non-numeric id is not removed.
        let one = format!("{base}/{early_id}");
        let (status, body) = call(app.clone(), "DELETE", &one, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let json: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(json["removed"], true, "{json}");
        assert_eq!(json["id"], early_id);
        let (status, body) = call(app.clone(), "DELETE", &one, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(serde_json::from_str::<Value>(&body).unwrap()["removed"], false);
        let (status, _) = call(app.clone(), "DELETE", &format!("{base}/abc"), None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (_, body) = call(app.clone(), "GET", base, None).await;
        let left: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(left["total"], 1);
        assert_eq!(left["items"][0]["id"], late_id);
        // Wrong method on the collection is refused by the router.
        let (status, _) = call(app.clone(), "PUT", base, Some(r#"{"time_ms":1}"#)).await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);

        // Persistence: the bookmark survives a full store reopen (new process would do the same).
        drop(app);
        drop(store);
        let reopened = Arc::new(Store::open(&db_path).unwrap());
        assert!(reopened.schema_version().unwrap() >= 4);
        let persisted = reopened.bookmarks_for_title("local:alpha").unwrap();
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].time_ms, 65000);
        assert_eq!(persisted[0].note.as_deref(), Some("Развязка"));
        assert_eq!(persisted[0].source_id.as_deref(), Some("local:abcd"));
    }

}
#[cfg(test)]
#[path = "proxy_http_tests.rs"]
mod proxy_http_tests;

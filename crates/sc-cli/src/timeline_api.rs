//! task-70 · timeline API for one playable source.
//!
//! * `GET /api/play/{source_id}/timeline` → `{source_id, chapters, segments, trickplay, warnings}`.
//!   * `chapters`: `[{start_ms, title, end_ms?}]` — manual JSON sidecar / NFO / embedded ffprobe chapters.
//!   * `segments`: `[{kind, start_ms, end_ms, source, title?}]`, `kind` ∈
//!     `intro|recap|credits|preview|commercial`, `source` ∈ `manual|nfo|chapters|file|detected` (`detected`
//!     is reserved for a future audio detector).
//!   * `trickplay`: `{status: "ready"|"pending"|"unavailable", vtt_url, sheets, tiles:[{sheet,start_ms,end_ms,x,y,w,h}], ...}`.
//!     The first request for an uncached file starts a lazy background ffmpeg run (WebP 160×90 tiles,
//!     5×5 per sheet, one tile per 10 s) and answers `pending`; poll again until `ready`.
//! * `GET /api/play/{source_id}/timeline/trickplay.vtt` → WebVTT with `sprite-N.webp#xywh=x,y,w,h` payloads.
//! * `GET /api/play/{source_id}/timeline/trickplay/sprite-{N}.webp` → the cached sprite sheet (404 while
//!   not generated).
//!
//! Cache layout: `<timeline_dir>/<key>/sprite-N.webp` + `meta.json` (written last), where `key` derives
//! from path + mtime + size, so a replaced/edited file regenerates previews. `<timeline_dir>` is
//! `SC_TIMELINE_CACHE_DIR`, else `<database folder>/trickplay`. Demo mode → empty lists, 404 for sprites.
//! Missing ffprobe/ffmpeg degrades to empty chapters and `trickplay.status = "unavailable"` with a reason.

use axum::extract::{Path as UrlPath, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{json, Value};
use std::time::Duration;

use crate::server::{internal, resolve_source_path, AppState};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/play/{source_id}/timeline", get(timeline_get))
        .route(
            "/api/play/{source_id}/timeline/trickplay.vtt",
            get(trickplay_vtt),
        )
        .route(
            "/api/play/{source_id}/timeline/trickplay/{file}",
            get(trickplay_sprite),
        )
}

fn base_url(source_id: &str) -> String {
    format!("/api/play/{}/timeline", urlencoding(source_id))
}

/// Minimal percent-encoding for one path segment (source ids contain `:` and may contain spaces).
fn urlencoding(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    for byte in raw.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(*byte, b'-' | b'_' | b'.' | b'~' | b':') {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn is_safe_cache_key(key: &str) -> bool {
    !key.is_empty() && key.len() <= 64 && key.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn is_safe_sheet_file(name: &str) -> bool {
    // sprite-<digits>.webp only
    name.strip_prefix("sprite-")
        .and_then(|rest| rest.strip_suffix(".webp"))
        .is_some_and(|n| !n.is_empty() && n.len() <= 4 && n.bytes().all(|b| b.is_ascii_digit()))
}

/// `GET /api/play/{source_id}/timeline`.
async fn timeline_get(
    State(state): State<AppState>,
    UrlPath(source_id): UrlPath<String>,
) -> Response {
    let path = match resolve_source_path(&state, &source_id) {
        Ok(path) => path,
        Err(error) => return error.into_response(),
    };
    let base = base_url(&source_id);
    let cache_dir = state.timeline_cache_dir.clone();
    let id_for_url = source_id.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        // Authoritative duration: ffprobe of the actual file (cheap: metadata only). Missing → None.
        let duration_ms = sc_services::timeline::ffprobe_duration_ms(&path);
        let (data, warnings) = sc_services::timeline::collect_timeline(&path, duration_ms);
        let trickplay = match sc_services::timeline::video_cache_key(&path) {
            None => sc_services::timeline::trickplay_descriptor("unavailable", &base, None, duration_ms, None),
            Some((key, _)) => {
                // Clips shorter than 10 s never get previews: report `unavailable` / `too_short` and do not
                // start ffmpeg or touch the cache. `ready_trickplay` also purges any stale entry (old stub).
                let too_short = duration_ms.is_some_and(|ms| ms < sc_services::timeline::TRICKPLAY_MIN_MS);
                if too_short {
                    // Drop anything an older build may have cached for this key (stub or real sprite).
                    sc_services::timeline::purge_trickplay(&cache_dir, &key);
                    let mut t = sc_services::timeline::trickplay_descriptor("unavailable", &base, Some(&key), None, None);
                    t.reason = Some("too_short".into());
                    t
                } else if let Some(probe) = sc_services::timeline::ready_trickplay(&cache_dir, &key) {
                    sc_services::timeline::trickplay_descriptor("ready", &base, Some(&key), Some(probe.duration_ms), Some(&key))
                } else if let Some(reason) = failed_reason(&cache_dir, &key) {
                    let mut t = sc_services::timeline::trickplay_descriptor("unavailable", &base, Some(&key), duration_ms, Some(&key));
                    t.reason = Some(reason);
                    t
                } else if let Some(ms) = duration_ms {
                    // Lazy generation: kick off once per cache key; later requests just poll.
                    if !sc_services::timeline::is_generating(&key) {
                        let key2 = key.clone();
                        let dir = cache_dir.clone();
                        let video = path.clone();
                        let ffmpeg = sc_services::timeline::ffmpeg_exe_default();
                        let _ = std::thread::Builder::new()
                            .name("kadr-trickplay".into())
                            .spawn(move || {
                                let _ = sc_services::timeline::generate_trickplay(&key2, &dir, &video, ms, Some(&ffmpeg));
                            });
                    }
                    sc_services::timeline::trickplay_descriptor("pending", &base, Some(&key), Some(ms), Some(&key))
                } else {
                    let mut t = sc_services::timeline::trickplay_descriptor("unavailable", &base, Some(&key), None, None);
                    t.reason = Some("could not determine video duration (ffprobe unavailable)".into());
                    t
                }
            }
        };
        let _ = id_for_url;
        Ok(json!({
            "source_id": source_id,
            "chapters": data.chapters,
            "segments": data.segments,
            "trickplay": trickplay,
            "sources_used": data.sources_used,
            "duration_ms": duration_ms,
            "warnings": warnings,
        }))
    })
    .await
    .unwrap_or_else(|error| Err(format!("timeline task failed: {error}")));
    match result {
        Ok(value) => Json(value).into_response(),
        Err(error) => internal(&error).into_response(),
    }
}

fn failed_reason(cache_dir: &std::path::Path, key: &str) -> Option<String> {
    let text = std::fs::read_to_string(cache_dir.join(key).join("failed")).ok()?;
    let trimmed = text.trim();
    // A failed marker older than 10 minutes is stale: a later request retries generation.
    if let Ok(meta) = std::fs::metadata(cache_dir.join(key).join("failed")) {
        if let Ok(modified) = meta.modified() {
            if modified.elapsed().map(|age| age > Duration::from_secs(600)).unwrap_or(false) {
                let _ = std::fs::remove_file(cache_dir.join(key).join("failed"));
                return None;
            }
        }
    }
    Some(if trimmed.is_empty() { "previews are unavailable for this file".into() } else { trimmed.to_string() })
}

/// `GET /api/play/{source_id}/timeline/trickplay.vtt` — WebVTT cue list for the sprite sheets.
async fn trickplay_vtt(
    State(state): State<AppState>,
    UrlPath(source_id): UrlPath<String>,
    headers: HeaderMap,
) -> Response {
    let path = match resolve_source_path(&state, &source_id) {
        Ok(path) => path,
        Err(error) => return error.into_response(),
    };
    let Some((key, _)) = sc_services::timeline::video_cache_key(&path) else {
        return (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/plain; charset=utf-8")], "no previews for this file".to_string()).into_response();
    };
    let base = base_url(&source_id);
    let cache_dir = state.timeline_cache_dir.clone();
    let etag = format!("\"tvtt-{key}\"");
    if headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(etag.as_str()) {
        return StatusCode::NOT_MODIFIED.into_response();
    }
    let vtt = tokio::task::spawn_blocking(move || -> Option<String> {
        let probe = sc_services::timeline::ready_trickplay(&cache_dir, &key)?;
        let tiles = sc_core::Trickplay::layout(probe.duration_ms);
        let base = format!("{base}/trickplay");
        Some(sc_core::Trickplay::to_vtt(&tiles, &|sheet| format!("{base}/sprite-{sheet}.webp")))
    })
    .await
    .ok()
    .flatten();
    match vtt {
        Some(text) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/vtt; charset=utf-8")
            .header(header::CACHE_CONTROL, "private, max-age=300")
            .header(header::ETAG, etag)
            .body(axum::body::Body::from(text))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        None => (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "text/plain; charset=utf-8")], "previews are not ready yet".to_string()).into_response(),
    }
}

/// `GET /api/play/{source_id}/timeline/trickplay/sprite-{sheet}.webp`.
async fn trickplay_sprite(
    State(state): State<AppState>,
    UrlPath((source_id, file)): UrlPath<(String, String)>,
) -> Response {
    if !is_safe_sheet_file(&file) {
        return (StatusCode::BAD_REQUEST, "bad sprite name").into_response();
    }
    let path = match resolve_source_path(&state, &source_id) {
        Ok(path) => path,
        Err(error) => return error.into_response(),
    };
    let Some((key, _)) = sc_services::timeline::video_cache_key(&path) else {
        return (StatusCode::NOT_FOUND, "no previews for this file").into_response();
    };
    if !is_safe_cache_key(&key) {
        return (StatusCode::INTERNAL_SERVER_ERROR, "bad cache key").into_response();
    }
    let cache_dir = state.timeline_cache_dir.clone();
    let key_for_probe = key.clone();
    let file_for_probe = file.clone();
    // Only sheets of a *usable* cache entry are served: the manifest must exist, the clip must be at least
    // 10 s (clips under TRICKPLAY_MIN_MS never get trickplay), and the requested file must be one of the
    // entry's sheets whose bytes pass the RIFF….WEBP + size check. Stale/garbage entries are purged by
    // `ready_trickplay`; an 8-byte libwebp stub or an unknown sheet name is answered with 404.
    let payload = tokio::task::spawn_blocking(move || -> Option<Vec<u8>> {
        let probe = sc_services::timeline::ready_trickplay(&cache_dir, &key_for_probe)?;
        let wanted = probe
            .sheets
            .iter()
            .find(|path| std::path::Path::new(path).file_name().and_then(|n| n.to_str()) == Some(file_for_probe.as_str()))?;
        let bytes = std::fs::read(wanted).ok()?;
        sc_services::timeline::is_valid_webp_bytes(&bytes).then_some(bytes)
    })
    .await
    .ok()
    .flatten();
    match payload {
        Some(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "image/webp")
            .header(header::CACHE_CONTROL, "private, max-age=86400, immutable")
            .header("x-content-type-options", "nosniff")
            .body(axum::body::Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()),
        None => (StatusCode::NOT_FOUND, "preview sheet is not available").into_response(),
    }
}

//! Subtitle search API: `GET /api/play/{source_id}/subtitles/{track_id}/search?q=...`
//!
//! The player already receives the full WebVTT for a track, so the transcript panel
//! filters locally for instant feedback. This route mirrors the same matching
//! rules on the server (case-insensitive, `ё`/`е` folded, whitespace runs
//! collapsed) for automation, remote clients and future virtualized clients:
//! it returns the matching cues as `{ start_ms, end_ms, text }`.
//!
//! Declared inside `server` as a child module (`#[path = "subtitles_api.rs"]
//! mod subtitles_api;`) so it can reuse the process-wide `AppState`, the
//! subtitle cache population and source resolution without widening visibility.
//!
//! Response 200:
//! ```json
//! { "source_id": "...", "track_id": "...", "q": "ежик", "total": 2, "items": [
//!     { "start_ms": 1000, "end_ms": 3000, "text": "Привет, Ёжик!" } ] }
//! ```
//! Errors: 404 unknown source / track, 422 broken or unreadable track,
//! 400 `q` longer than 200 chars.

use super::*;
use sc_subtitles::{search_cues, SubtitleCue, SubtitleType};

/// Maximum accepted query length (characters, after trimming).
pub(crate) const MAX_SEARCH_QUERY_CHARS: usize = 200;
/// Default number of cues returned by `search` when `limit` is omitted.
const DEFAULT_SEARCH_LIMIT: usize = 100;
/// Hard upper bound for `limit`.
const MAX_SEARCH_LIMIT: usize = 500;

#[derive(Debug, Deserialize, Default)]
pub(crate) struct SubtitleCueSearchParams {
    pub(crate) q: Option<String>,
    pub(crate) limit: Option<usize>,
}

/// Semantic type of a downloaded/cached track. Cached rows have no SDH flag of
/// their own, so the type is derived from the stored label (which may carry
/// `SDH`, `CC`, `AD`, `для слабослышащих`, `тифлокомментарий`, …).
pub(crate) fn cached_track_type(label: &str) -> SubtitleType {
    sc_subtitles::classify_subtitle_type(label)
}

async fn search_cues_for_track(
    state: &AppState,
    source_id: &str,
    track_id: &str,
) -> Result<Vec<SubtitleCue>, ApiError> {
    let path = resolve_source_path(state, source_id)?;
    let cache = state.subtitle_cache.clone();
    let track = track_id.to_owned();
    let cached_rows = if let Some(hash) = track_id.strip_prefix("cached:") {
        if state.demo || hash.len() != 32 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(ApiError::not_found("subtitle track not found"));
        }
        let title_id = state
            .store
            .find_library_file_by_source_id(source_id)
            .map_err(internal)?
            .and_then(|file| file.title_id)
            .ok_or_else(|| ApiError::not_found("subtitle track not found"))?;
        let rows = state.store.subtitles_for_title(&title_id).map_err(internal)?;
        let hash_owned = hash.to_owned();
        let row = rows
            .into_iter()
            .find(|row| row.content_hash == hash_owned)
            .ok_or_else(|| ApiError::not_found("subtitle track not found"))?;
        Some((row.path, row.format))
    } else {
        None
    };
    let outcome = tokio::task::spawn_blocking(move || -> Result<Option<Vec<SubtitleCue>>, ApiError> {
        if let Some((file_path, format)) = cached_rows {
            let bytes = std::fs::read(&file_path)
                .map_err(|_| ApiError::not_found("cached subtitle file is no longer on disk"))?;
            let parsed = parse_subtitle_bytes(&bytes, SubtitleFormat::from_extension(&format))
                .map_err(|error| ApiError {
                    status: StatusCode::UNPROCESSABLE_ENTITY,
                    message: format!("cached subtitle is broken: {error}"),
                })?;
            return Ok(Some(parsed.cues));
        }
        let sidecars = find_sidecars(&path).map_err(internal)?;
        let Some(sidecar) = sidecars.into_iter().find(|sidecar| {
            format!("local-sub:{}", stable_hash(&sidecar.path.to_string_lossy())) == track
        }) else {
            return Ok(None);
        };
        // Reuse the shared parse cache (populates/validates it by mtime+len),
        // then parse the normalized WebVTT back into cues for searching.
        match read_sidecar_cached(&cache, &sidecar, &track) {
            TrackRead::Vtt { vtt, .. } => sc_subtitles::parse_vtt(vtt.as_str())
                .map(Some)
                .map_err(|error| ApiError {
                    status: StatusCode::UNPROCESSABLE_ENTITY,
                    message: format!("subtitle track is broken: {error}"),
                }),
            TrackRead::Broken { reason } => Err(ApiError {
                status: StatusCode::UNPROCESSABLE_ENTITY,
                message: format!("subtitle track is broken: {reason}"),
            }),
            TrackRead::Missing => Ok(None),
        }
    })
    .await
    .map_err(internal)??;
    outcome.ok_or_else(|| ApiError::not_found("subtitle track not found"))
}

pub(crate) async fn search_subtitle_track(
    State(state): State<AppState>,
    UrlPath((source_id, track_id)): UrlPath<(String, String)>,
    Query(params): Query<SubtitleCueSearchParams>,
) -> ApiResult<Json<Value>> {
    let q = params.q.unwrap_or_default();
    if q.chars().count() > MAX_SEARCH_QUERY_CHARS {
        return Err(ApiError::bad_request(format!(
            "q must be at most {MAX_SEARCH_QUERY_CHARS} characters"
        )));
    }
    let limit = params.limit.unwrap_or(DEFAULT_SEARCH_LIMIT);
    if limit == 0 || limit > MAX_SEARCH_LIMIT {
        return Err(ApiError::bad_request(format!(
            "limit must be within 1..={MAX_SEARCH_LIMIT}"
        )));
    }
    let cues = search_cues_for_track(&state, &source_id, &track_id).await?;
    let matches = search_cues(&cues, &q);
    let total = matches.len();
    let items: Vec<Value> = matches
        .into_iter()
        .take(limit)
        .map(|cue| {
            json!({
                "start_ms": cue.start_ms,
                "end_ms": cue.end_ms,
                "text": cue.text,
            })
        })
        .collect();
    Ok(Json(json!({
        "source_id": source_id,
        "track_id": track_id,
        "q": q,
        "total": total,
        "items": items,
    })))
}

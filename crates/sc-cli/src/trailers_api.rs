//! Trailers, stills/backdrops and person filmography (task-62, F3).
//!
//! Nothing here is persisted: the detail endpoint enriches on demand from TMDB
//! (`videos,images` appended to the title lookup, `combined_credits` for a
//! person) and keeps answers in the in-memory [`super::DiscoveryCache`].
//! Every provider problem degrades to `available:false` + machine `reason`
//! with HTTP 200, exactly like `/api/titles/{id}/watch-providers`.

use super::{
    provider_failure_reason, ApiError, ApiResult, AppState, DiscoveryCacheKey, MediaKind, Value,
};
use axum::extract::{Path, State};
use axum::Json;
use sc_metadata::{PersonDetails, TitleMedia};
use std::time::Duration;

/// Videos and backdrops change rarely; ten minutes keeps repeated detail
/// openings (and React strict-mode double effects) off TMDB's rate limit.
const TITLE_MEDIA_TTL: Duration = Duration::from_secs(10 * 60);
/// Filmographies barely change; the board's TTL for `combined_credits`.
const PERSON_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Acting works returned to the UI (library matches are always kept, even if
/// they are older than the cut-off).
const FILMOGRAPHY_LIMIT: usize = 50;

fn unavailable(state: &AppState) -> Option<(&'static str, Value)> {
    if state.demo {
        return Some(("demo_mode", Value::Null));
    }
    if state.metadata.is_none() {
        return Some((
            state.metadata_reason.unwrap_or("missing_credential"),
            Value::Null,
        ));
    }
    None
}

fn title_item_id(title: &sc_core::Title) -> Option<String> {
    let tmdb_id = title.external_ids.tmdb?;
    let kind = match title.kind {
        MediaKind::Movie => "movie",
        MediaKind::Series => "tv",
    };
    Some(format!("{kind}:{tmdb_id}"))
}

/// The single best player for the click-to-play button: an official YouTube
/// Trailer (preferred UI language ru/en → other of ru/en → untagged →
/// any language). When TMDB has no official trailer at all, the best
/// unofficial ru/en Trailer is returned instead and is flagged `official:false`
/// so the UI can label it as unofficial. `None` when nothing suitable exists.
pub fn pick_trailer(media: &TitleMedia, language: sc_core::Language) -> Option<sc_metadata::VideoItem> {
    let preferred = match language {
        sc_core::Language::Ru => "ru",
        sc_core::Language::En => "en",
    };
    let mut candidates: Vec<&sc_metadata::VideoItem> = media
        .videos
        .iter()
        .filter(|v| v.site == "YouTube" && v.kind == "Trailer")
        .collect();
    candidates.sort_by_key(|v| {
        let official_rank = if v.official { 0u8 } else { 1 };
        let lang_rank = match v.language.as_deref() {
            Some(l) if l == preferred => 0u8,
            Some("ru") | Some("en") => 1,
            None | Some("") => 2,
            Some(_) => 3,
        };
        // Unofficial videos in languages other than ru/en/untagged are noise.
        let foreign_unofficial = if !v.official && lang_rank == 3 { 1u8 } else { 0 };
        (official_rank, foreign_unofficial, lang_rank)
    });
    // Keep only the eligible language band (official: any language; unofficial:
    // ru/en/untagged), preserving the provider's ranking inside it.
    let best_rank = candidates.first().map(|v| {
        let official_rank = if v.official { 0u8 } else { 1 };
        let lang_rank = match v.language.as_deref() {
            Some(l) if l == preferred => 0u8,
            Some("ru") | Some("en") => 1,
            None | Some("") => 2,
            Some(_) => 3,
        };
        (official_rank, lang_rank)
    });
    let pick = candidates.into_iter().find(|v| {
        let official_rank = if v.official { 0u8 } else { 1 };
        let lang_rank = match v.language.as_deref() {
            Some(l) if l == preferred => 0u8,
            Some("ru") | Some("en") => 1,
            None | Some("") => 2,
            Some(_) => 3,
        };
        if v.official {
            // Official: preferred language, then the other of ru/en, then untagged, then any.
            Some((official_rank, lang_rank)) == best_rank
        } else {
            // Unofficial: only ru/en/untagged are eligible, in the provider's order.
            lang_rank < 3
        }
    });
    pick.cloned()
}

/// TMDB data merged into the title payload. Videos are trimmed to the chosen
/// trailer first so the UI never needs to re-implement the ranking.
fn media_json(media: &TitleMedia, language: sc_core::Language) -> Value {
    let best = pick_trailer(media, language);
    // Official videos plus the unofficial ru/en/untagged trailers/teasers (the
    // latter are only ever picked by pick_trailer when nothing official exists).
    let mut videos: Vec<Value> = media
        .videos
        .iter()
        .filter(|v| {
            v.official
                || (matches!(v.kind.as_str(), "Trailer" | "Teaser")
                    && matches!(v.language.as_deref(), None | Some("") | Some("ru") | Some("en")))
        })
        .map(|v| {
            serde_json::json!({
                "key": v.key, "site": v.site, "type": v.kind, "name": v.name,
                "official": v.official, "language": v.language,
                "published_at": v.published_at,
            })
        })
        .collect();
    if let Some(v) = &best {
        videos.retain(|item| item["key"] != v.key.as_str());
        videos.insert(0, serde_json::json!({
            "key": v.key, "site": v.site, "type": v.kind, "name": v.name,
            "official": v.official, "language": v.language,
            "published_at": v.published_at,
        }));
    }
    serde_json::json!({
        "trailer": best,
        "videos": videos,
        "images": media.images,
        "cast": media.cast,
    })
}

/// `GET /api/titles/{id}/media` — cached TMDB videos + backdrops/posters.
pub async fn title_media(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    // Catalogue-only titles (`tmdb:movie:259695` / `tmdb:tv:224377`) have no
    // local store row; their trailers and stills come straight from TMDB.
    let remote_item = super::tmdb_provider_item_id(&id);
    let title = if remote_item.is_some() {
        None
    } else {
        Some(
            state
                .store
                .get_title(&id)
                .map_err(super::internal)?
                .ok_or_else(|| ApiError::not_found("title not found"))?,
        )
    };
    let language = state.enrichment_language();
    let mut payload = serde_json::json!({
        "ok": true,
        "available": false,
        "provider": Value::Null,
        "reason": Value::Null,
        "trailer": Value::Null,
        "videos": [],
        "images": { "backdrops": [], "posters": [] },
        "cast": [],
    });
    if let Some((reason, _)) = unavailable(&state) {
        payload["reason"] = serde_json::json!(reason);
        return Ok(Json(payload));
    }
    if let Some(provider) = &state.metadata {
        payload["provider"] = serde_json::json!(provider.id());
    }
    let Some(item_id) = remote_item.or_else(|| title.as_ref().and_then(title_item_id)) else {
        payload["reason"] = serde_json::json!("not_matched");
        return Ok(Json(payload));
    };
    let key = DiscoveryCacheKey::TitleMedia {
        item_id: item_id.clone(),
        language,
    };
    let cached = state.discovery.get_raw(&key);
    let media_value = match cached {
        Some(value) => value,
        None => {
            let Some(provider) = state.metadata.clone() else {
                return Ok(Json(payload));
            };
            match provider.title_media(&item_id, language).await {
                Ok(media) => {
                    let value = media_json(&media, language);
                    state.discovery.put_ttl(key, value.clone(), TITLE_MEDIA_TTL);
                    value
                }
                Err(error) => {
                    payload["reason"] = serde_json::json!(provider_failure_reason(&error));
                    return Ok(Json(payload));
                }
            }
        }
    };
    payload["available"] = serde_json::json!(true);
    payload["trailer"] = media_value["trailer"].clone();
    payload["videos"] = media_value["videos"].clone();
    payload["images"] = media_value["images"].clone();
    payload["cast"] = media_value["cast"].clone();
    Ok(Json(payload))
}

/// Which local titles play in a person's filmography: same TMDB id and
/// namespace. Local titles without a TMDB id are matched by exact cast name.
/// Returns `(work key "movie:603" | "tv:1396", local title id)`.
fn library_matches(state: &AppState, person: &PersonDetails) -> Vec<(String, String)> {
    let titles = match state.store.list_all_titles() {
        Ok(titles) => titles,
        Err(_) => return Vec::new(),
    };
    let mut out: Vec<(String, String)> = Vec::new();
    for work in &person.filmography {
        for title in &titles {
            let by_id = title.external_ids.tmdb == Some(work.tmdb_id)
                && match (title.kind, work.kind.as_str()) {
                    (MediaKind::Movie, "movie") | (MediaKind::Series, "tv") => true,
                    _ => false,
                };
            let by_name = title.external_ids.tmdb.is_none()
                && title.cast.iter().any(|p| p.name.trim() == person.name.trim());
            if by_id || by_name {
                out.push((format!("{}:{}", work.kind, work.tmdb_id), title.id.clone()));
            }
        }
    }
    out
}

fn person_json(person: &PersonDetails, library: &[(String, String)]) -> Value {
    // Library matches first (so they are never cut off), then the newest
    // remaining works up to the limit.
    let key_of = |w: &sc_metadata::PersonWork| format!("{}:{}", w.kind, w.tmdb_id);
    let in_lib = |w: &sc_metadata::PersonWork| library.iter().any(|(k, _)| k == &key_of(w));
    let mut selected: Vec<&sc_metadata::PersonWork> =
        person.filmography.iter().filter(|w| in_lib(w)).collect();
    for work in person.filmography.iter().filter(|w| !in_lib(w)) {
        if selected.len() >= FILMOGRAPHY_LIMIT {
            break;
        }
        selected.push(work);
    }
    let filmography: Vec<Value> = selected
        .into_iter()
        .map(|work| {
            let key = format!("{}:{}", work.kind, work.tmdb_id);
            let local = library
                .iter()
                .find(|(k, _)| k == &key)
                .map(|(_, id)| id.clone());
            let mut value = serde_json::to_value(work).unwrap_or(Value::Null);
            value["library_title_id"] = match local {
                Some(id) => serde_json::json!(id),
                None => Value::Null,
            };
            value
        })
        .collect();
    let mut in_library: Vec<String> = Vec::new();
    for (_, id) in library {
        if !in_library.contains(id) {
            in_library.push(id.clone());
        }
    }
    serde_json::json!({
        "ok": true,
        "available": true,
        "provider": "tmdb",
        "reason": Value::Null,
        "tmdb_id": person.tmdb_id,
        "name": person.name,
        "biography": person.biography,
        "profile": person.profile,
        "filmography": filmography,
        "in_library": in_library,
        "attribution": "Person data from TMDB (themoviedb.org)",
    })
}

/// `GET /api/people/{tmdb_id}` — biography + combined acting credits.
/// Unknown people, missing credential and upstream failures all return 200
/// with `available:false` and a `reason`; only a malformed id is a 400.
pub async fn person_detail(
    State(state): State<AppState>,
    Path(raw_id): Path<String>,
) -> ApiResult<Json<Value>> {
    let person_id: u32 = match raw_id.trim().parse::<u32>() {
        Ok(id) if id > 0 && raw_id.len() <= 10 => id,
        _ => return Err(ApiError::bad_request("person id must be a positive integer")),
    };
    let mut payload = serde_json::json!({
        "ok": true,
        "available": false,
        "provider": Value::Null,
        "reason": Value::Null,
        "tmdb_id": person_id,
        "name": Value::Null,
        "biography": Value::Null,
        "profile": Value::Null,
        "filmography": [],
        "in_library": [],
    });
    if let Some((reason, _)) = unavailable(&state) {
        payload["reason"] = serde_json::json!(reason);
        return Ok(Json(payload));
    }
    let Some(provider) = state.metadata.clone() else {
        payload["reason"] = serde_json::json!("missing_credential");
        return Ok(Json(payload));
    };
    payload["provider"] = serde_json::json!(provider.id());
    let language = state.enrichment_language();
    let key = DiscoveryCacheKey::Person {
        person_id,
        language,
    };
    if let Some(person) = state.discovery.get_person(&key) {
        // Library membership is recomputed on each hit: the catalog may have
        // changed since the TMDB answer was cached.
        let library = library_matches(&state, &person);
        return Ok(Json(person_json(&person, &library)));
    }
    match provider.person_details(person_id, language).await {
        Ok(person) => {
            let library = library_matches(&state, &person);
            let value = person_json(&person, &library);
            state.discovery.put_person(key, person, PERSON_TTL);
            Ok(Json(value))
        }
        Err(sc_metadata::MetadataError::NotFound) => {
            payload["reason"] = serde_json::json!("not_found");
            Ok(Json(payload))
        }
        Err(error) => {
            payload["reason"] = serde_json::json!(provider_failure_reason(&error));
            Ok(Json(payload))
        }
    }
}

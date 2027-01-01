//! Watchlist «Смотреть позже» + личные «Смотрел / Оценка 1–10» (task-60, F1).
//!
//! Kept in its own module so `server.rs` only wires one `.merge(...)` and
//! shares [`crate::server::AppState`] / the existing loopback `origin_guard`.
//!
//! Routes (all loopback, JSON):
//! * `GET    /api/watchlist`        → `{items:[{title_id, added_at, title?, rating, watched}], total}`
//! * `PUT    /api/watchlist/{id}`   → 200 `{ok, entry}`; idempotent; 404 unknown title
//! * `DELETE /api/watchlist/{id}`   → 200 `{ok, removed}`; idempotent
//! * `GET    /api/ratings`          → `{items:[{title_id, rating, watched, updated_at}], total}`
//! * `GET    /api/ratings/{id}`     → `{title_id, rating, watched, updated_at}` (nulls when unset)
//! * `PUT    /api/ratings/{id}`     → partial `{rating?: 1..10|null, watched?: bool}`; 422 bad rating,
//!                                    404 unknown title; idempotent
//! * `DELETE /api/ratings/{id}`     → 200 `{ok, removed}`; idempotent
//!
//! Backup (v2) helpers [`prepare_personal_import`] / [`has_personal_keys`] are
//! called from `server.rs` (export reads the lists straight from the store, so
//! timestamps keep their stored fixed-width form); validation happens in the
//! import validation phase, so an invalid personal entry rejects the whole
//! backup before any write. Old `kadr.backup.v1` files without the new keys
//! are accepted unchanged.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path as UrlPath, State};
use axum::http::StatusCode;
use axum::routing::{get, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

use crate::server::AppState;
use sc_core::Title;
use sc_store::{RatingPatch, StoreError, WatchlistEntry};

/// Maximum number of entries accepted in each personal list of a backup.
const PERSONAL_IMPORT_LIMIT: usize = 5_000;

/// Response/error type of this module (same JSON shape as `server::ApiError`).
#[derive(Debug)]
pub(crate) struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl ApiError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    /// 404 — the catalog has no such title.
    pub(crate) fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, message)
    }


    /// 422 — syntactically valid JSON whose value is outside the domain.
    fn unprocessable(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNPROCESSABLE_ENTITY, message)
    }

    pub(crate) fn from_store(error: StoreError) -> Self {
        match error {
            StoreError::NotFound(message) => Self::not_found(message),
            StoreError::InvalidInput(message) => Self::unprocessable(message),
            other => {
                eprintln!("api error: {other}");
                Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal error")
            }
        }
    }
}

impl axum::response::IntoResponse for ApiError {
    fn into_response(self) -> axum::response::Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

pub(crate) type ApiResult<T> = Result<T, ApiError>;

/// The route table merged into `build_app` (inside the origin-guard layer).
pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/watchlist", get(watchlist_list))
        .route(
            "/api/watchlist/{title_id}",
            put(watchlist_put).delete(watchlist_delete),
        )
        .route("/api/ratings", get(ratings_list))
        .route(
            "/api/ratings/{title_id}",
            get(rating_get)
                .put(rating_put)
                .delete(rating_delete),
        )
}

// ---- DTOs -----------------------------------------------------------------

/// One watchlist item as returned by `GET /api/watchlist` and used by the
/// «Мое → Смотреть позже» shelf. Keeps the stored columns at the top level
/// and adds the catalog card + current personal state when the title still
/// exists (soft-orphaned rows are returned with `title: null` so the client
/// can offer removal instead of silently hiding data).
/// `2026-01-02T03:04:05.000Z` — the same fixed-width form stored in SQLite,
/// so the client can compare/sort `added_at` and `updated_at` as strings.
fn serialize_millis<S: serde::Serializer>(value: &DateTime<Utc>, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&value.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct WatchlistItem {
    pub title_id: String,
    #[serde(serialize_with = "serialize_millis")]
    pub added_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<Title>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rating: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watched: Option<bool>,
}

fn watchlist_items(state: &AppState) -> Result<Vec<WatchlistItem>, StoreError> {
    let entries = state.store.watchlist()?;
    let ratings = state.store.personal_ratings()?;
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let title = state.store.get_title(&entry.title_id)?;
        let personal = ratings.iter().find(|row| row.title_id == entry.title_id);
        out.push(WatchlistItem {
            added_at: entry.added_at,
            rating: personal.and_then(|row| row.rating),
            watched: personal.map(|row| row.watched),
            title_id: entry.title_id,
            title,
        });
    }
    Ok(out)
}

// ---- watchlist handlers ---------------------------------------------------

/// `GET /api/watchlist` — newest added first (`added_at DESC`).
async fn watchlist_list(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let items = watchlist_items(&state).map_err(ApiError::from_store)?;
    let ids: Vec<&str> = items.iter().map(|item| item.title_id.as_str()).collect();
    Ok(Json(json!({
        "items": items,
        "ids": ids,
        "total": items.len(),
    })))
}

/// `PUT /api/watchlist/{title_id}` — idempotent add. A repeated PUT keeps
/// the original `added_at`; unknown title → 404.
async fn watchlist_put(
    State(state): State<AppState>,
    UrlPath(title_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    crate::server::ensure_personal_title(&state, &title_id)
        .await
        .map_err(|error| ApiError::new(error.status, error.message))?;
    let entry: WatchlistEntry = state
        .store
        .add_to_watchlist(&title_id, Utc::now())
        .map_err(ApiError::from_store)?;
    Ok(Json(json!({
        "ok": true,
        "entry": entry,
        "title_id": title_id,
        "added_at": entry.added_at,
        "in_watchlist": true,
    })))
}

/// `DELETE /api/watchlist/{title_id}` — idempotent remove, does not touch
/// favorites, ratings or playback progress.
async fn watchlist_delete(
    State(state): State<AppState>,
    UrlPath(title_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let removed = state
        .store
        .remove_from_watchlist(&title_id)
        .map_err(ApiError::from_store)?;
    Ok(Json(json!({
        "ok": true,
        "removed": removed,
        "title_id": title_id,
        "in_watchlist": false,
    })))
}

// ---- ratings handlers -----------------------------------------------------

/// `GET /api/ratings` — personal rating rows (most recently updated first).
async fn ratings_list(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let items = state.store.personal_ratings().map_err(ApiError::from_store)?;
    Ok(Json(json!({ "items": items, "total": items.len() })))
}

/// `GET /api/ratings/{title_id}` — one title's state; `{rating:null,
/// watched:false}` when it was never rated or marked.
async fn rating_get(
    State(state): State<AppState>,
    UrlPath(title_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    match state
        .store
        .personal_rating(&title_id)
        .map_err(ApiError::from_store)?
    {
        Some(row) => Ok(Json(json!({
            "title_id": row.title_id,
            "rating": row.rating,
            "watched": row.watched,
            "updated_at": row.updated_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "exists": true,
        }))),
        None => Ok(Json(json!({
            "title_id": title_id,
            "rating": Value::Null,
            "watched": false,
            "updated_at": Value::Null,
            "exists": false,
        }))),
    }
}

/// Parses the `rating` field of a request: absent → `None` (unchanged),
/// `null` → `Some(None)` (clear), `1..=10` → `Some(Some(n))`. Anything else
/// (0, 11, 7.5, "7", true, arrays) yields an error that the HTTP layer maps
/// to 422.
fn parse_rating_value(value: &Value) -> Result<Option<u8>, String> {
    match value {
        Value::Null => Ok(None),
        Value::Number(number) => {
            // Integers only: 7.5, "7", true and NaN are not ratings.
            let Some(raw) = number.as_i64() else {
                return Err(format!(
                    "rating must be an integer from 1 to 10, got {number}"
                ));
            };
            if !(1..=10).contains(&raw) {
                return Err(format!(
                    "rating must be between 1 and 10, got {raw}"
                ));
            }
            Ok(Some(raw as u8))
        }
        other => Err(format!(
            "rating must be an integer from 1 to 10 or null, got {other}"
        )),
    }
}

/// Validates a rating body. Shared by `PUT /api/ratings/{id}` and backup
/// import so both enforce identical rules.
fn parse_rating_body(body: &Value) -> Result<RatingPatch, ApiError> {
    let Some(object) = body.as_object() else {
        return Err(ApiError::unprocessable("request body must be a JSON object"));
    };
    for key in object.keys() {
        if key != "rating" && key != "watched" {
            return Err(ApiError::unprocessable(format!(
                "unknown field '{key}' (allowed: rating, watched)"
            )));
        }
    }
    let mut patch = RatingPatch::default();
    if let Some(value) = object.get("rating") {
        let rating = parse_rating_value(value).map_err(ApiError::unprocessable)?;
        patch.rating = Some(rating);
    }
    if let Some(value) = object.get("watched") {
        match value {
            Value::Bool(flag) => patch.watched = Some(*flag),
            other => {
                return Err(ApiError::unprocessable(format!(
                    "watched must be a boolean, got {other}"
                )))
            }
        }
    }
    Ok(patch)
}

/// `PUT /api/ratings/{title_id}` — partial upsert. Validation order: body
/// shape (422) → known title (404) → range handled in parsing (422).
async fn rating_put(
    State(state): State<AppState>,
    UrlPath(title_id): UrlPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(body) = payload.map_err(|rejection| {
        // Syntactically invalid JSON stays 400/415 as elsewhere; a well-formed
        // JSON document with a wrong value is a 422 from `parse_rating_body`.
        ApiError::new(rejection.status(), rejection.body_text())
    })?;
    let patch = parse_rating_body(&body)?;
    crate::server::ensure_personal_title(&state, &title_id)
        .await
        .map_err(|error| ApiError::new(error.status, error.message))?;
    let saved = state
        .store
        .set_personal_rating(&title_id, patch, Utc::now())
        .map_err(ApiError::from_store)?;
    Ok(Json(json!({
        "ok": true,
        "title_id": saved.title_id,
        "rating": saved.rating,
        "watched": saved.watched,
        "updated_at": saved.updated_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    })))
}

/// `DELETE /api/ratings/{title_id}` — forgets the personal state of a title
/// (score and manual watched flag); watchlist/favorites untouched.
async fn rating_delete(
    State(state): State<AppState>,
    UrlPath(title_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let removed = state
        .store
        .remove_personal_rating(&title_id)
        .map_err(ApiError::from_store)?;
    Ok(Json(json!({
        "ok": true,
        "removed": removed,
        "title_id": title_id,
        "rating": Value::Null,
        "watched": false,
    })))
}

// ---- backup helpers (called from server.rs export/import) -----------------

/// Validated backup section ready to be applied. `None` for a list means the
/// backup (v1, or a v2 with the key omitted) did not carry it → untouched.
#[derive(Debug, Default)]
pub(crate) struct PreparedPersonalImport {
    pub watchlist: Option<Vec<WatchlistEntry>>,
    pub ratings: Option<Vec<sc_store::PersonalRating>>,
    pub skipped_watchlist: Vec<String>,
    pub skipped_ratings: Vec<String>,
}

fn clean_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 200 || id.trim().is_empty() || id.chars().any(char::is_control) {
        return Err("contains an invalid title id".to_owned());
    }
    Ok(())
}

fn parse_timestamp(raw: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(raw)
        .map(|ts| ts.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now())
}

/// Pure validation (no writes): called by `server.rs::data_import` before its
/// apply phase, so an invalid personal entry rejects the whole backup.
///
/// Accepted shapes (both v1 and v2):
/// * `watchlist`: array of `{title_id, added_at?}` or bare title id strings.
///   Unknown ids are skipped and reported (same policy as favorites).
/// * `personal_ratings`: array of `{title_id, rating?, watched?, updated_at?}`.
///   Unknown ids are skipped and reported; an invalid rating (outside 1..10,
///   non-integer, wrong type) rejects the import with 422-equivalent 400
///   through the returned message.
pub(crate) fn prepare_personal_import(
    state: &AppState,
    source: &Value,
) -> Result<PreparedPersonalImport, String> {
    let mut prepared = PreparedPersonalImport::default();
    let known = |id: &str| -> Result<bool, String> {
        state
            .store
            .get_title(id)
            .map(|title| title.is_some())
            .map_err(|error| error.to_string())
    };

    if let Some(value) = source.get("watchlist") {
        let raw_items = value
            .as_array()
            .ok_or_else(|| "watchlist must be an array".to_owned())?;
        if raw_items.len() > PERSONAL_IMPORT_LIMIT {
            return Err(format!(
                "watchlist is too large (at most {PERSONAL_IMPORT_LIMIT} entries)"
            ));
        }
        let mut seen: HashSet<String> = HashSet::new();
        let mut entries: Vec<WatchlistEntry> = Vec::new();
        let mut skipped: Vec<String> = Vec::new();
        for item in raw_items {
            let (title_id, added_at) = match item {
                Value::String(id) => (id.clone(), None),
                Value::Object(object) => {
                    let Some(id) = object.get("title_id").and_then(Value::as_str) else {
                        return Err("watchlist entry requires a string title_id".to_owned());
                    };
                    let added_at = match object.get("added_at") {
                        None | Some(Value::Null) => None,
                        Some(Value::String(raw)) => Some(raw.clone()),
                        Some(_) => {
                            return Err(format!(
                                "watchlist entry '{id}': added_at must be a string"
                            ))
                        }
                    };
                    (id.to_owned(), added_at)
                }
                _ => return Err("watchlist entries must be objects or title ids".to_owned()),
            };
            clean_id(&title_id).map_err(|message| format!("watchlist {message}"))?;
            if !seen.insert(title_id.clone()) {
                continue;
            }
            if known(&title_id)? {
                entries.push(WatchlistEntry {
                    added_at: added_at
                        .as_deref()
                        .map(parse_timestamp)
                        .unwrap_or_else(Utc::now),
                    title_id,
                });
            } else {
                skipped.push(title_id);
            }
        }
        prepared.watchlist = Some(entries);
        prepared.skipped_watchlist = skipped;
    }

    if let Some(value) = source.get("personal_ratings") {
        let raw_items = value
            .as_array()
            .ok_or_else(|| "personal_ratings must be an array".to_owned())?;
        if raw_items.len() > PERSONAL_IMPORT_LIMIT {
            return Err(format!(
                "personal_ratings is too large (at most {PERSONAL_IMPORT_LIMIT} entries)"
            ));
        }
        let mut seen: HashSet<String> = HashSet::new();
        let mut entries: Vec<sc_store::PersonalRating> = Vec::new();
        let mut skipped: Vec<String> = Vec::new();
        for item in raw_items {
            let object = item
                .as_object()
                .ok_or_else(|| "personal_ratings entries must be objects".to_owned())?;
            let title_id = object
                .get("title_id")
                .and_then(Value::as_str)
                .ok_or_else(|| "personal_ratings entry requires a string title_id".to_owned())?;
            clean_id(title_id).map_err(|message| format!("personal_ratings {message}"))?;
            let rating = match object.get("rating") {
                None | Some(Value::Null) => None,
                Some(value) => parse_rating_value(value)
                    .map_err(|message| format!("personal_ratings '{title_id}': {message}"))?,
            };
            let watched = match object.get("watched") {
                None | Some(Value::Null) => false,
                Some(Value::Bool(flag)) => *flag,
                Some(_) => {
                    return Err(format!(
                        "personal_ratings '{title_id}': watched must be a boolean"
                    ))
                }
            };
            let updated_at = match object.get("updated_at") {
                None | Some(Value::Null) => None,
                Some(Value::String(raw)) => Some(raw.clone()),
                Some(_) => {
                    return Err(format!(
                        "personal_ratings '{title_id}': updated_at must be a string"
                    ))
                }
            };
            if !seen.insert(title_id.to_owned()) {
                return Err(format!("duplicate personal_ratings entry for '{title_id}'"));
            }
            if known(title_id)? {
                entries.push(sc_store::PersonalRating {
                    title_id: title_id.to_owned(),
                    rating,
                    watched,
                    updated_at: updated_at
                        .as_deref()
                        .map(parse_timestamp)
                        .unwrap_or_else(Utc::now),
                });
            } else {
                skipped.push(title_id.to_owned());
            }
        }
        prepared.ratings = Some(entries);
        prepared.skipped_ratings = skipped;
    }
    Ok(prepared)
}

/// Whether a backup source mentions any personal key (to decide "nothing to
/// import" and replace semantics).
pub(crate) fn has_personal_keys(source: &Value) -> bool {
    source.get("watchlist").is_some() || source.get("personal_ratings").is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_rating_value_accepts_only_integers_in_range_or_null() {
        assert_eq!(parse_rating_value(&json!(null)), Ok(None));
        for value in 1..=10u64 {
            assert_eq!(parse_rating_value(&json!(value)), Ok(Some(value as u8)));
        }
        for bad in [json!(0), json!(11), json!(-1), json!(7.5), json!("7"), json!(true), json!([5])] {
            assert!(parse_rating_value(&bad).is_err(), "{bad} must be rejected");
        }
        let huge: Value = serde_json::from_str("99999999999999999999999").unwrap();
        assert!(parse_rating_value(&huge).is_err());
    }

    #[test]
    fn parse_rating_body_merges_partial_fields_and_rejects_unknown_keys() {
        let patch = parse_rating_body(&json!({})).unwrap();
        assert!(patch.is_empty());
        let patch = parse_rating_body(&json!({"rating": null})).unwrap();
        assert_eq!(patch.rating, Some(None));
        assert_eq!(patch.watched, None);
        let patch = parse_rating_body(&json!({"watched": true})).unwrap();
        assert_eq!(patch.rating, None);
        assert_eq!(patch.watched, Some(true));
        let patch = parse_rating_body(&json!({"rating": 8, "watched": false})).unwrap();
        assert_eq!(patch.rating, Some(Some(8)));
        assert_eq!(patch.watched, Some(false));
        for bad in [
            json!([]),
            json!({"rating": 0}),
            json!({"rating": 11}),
            json!({"rating": "8"}),
            json!({"watched": "yes"}),
            json!({"rating": 8, "stars": 5}),
        ] {
            let error = parse_rating_body(&bad).unwrap_err();
            assert_eq!(error.status, StatusCode::UNPROCESSABLE_ENTITY, "{bad}");
        }
    }
}

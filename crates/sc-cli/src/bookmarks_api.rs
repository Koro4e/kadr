//! Time bookmarks API (task-71, R14 «Для гиков»).
//!
//! Own module so `server.rs` only wires `mod bookmarks_api;` + one `.merge(...)`
//! inside the origin-guard layer; shares `AppState` / the SQLite store.
//!
//! Routes (loopback JSON):
//! * `GET    /api/titles/{title_id}/bookmarks` → 200 `{title_id, items:[Bookmark], total}` sorted by time;
//!   404 unknown title.
//! * `POST   /api/titles/{title_id}/bookmarks` body `{time_ms, source_id?, episode_id?, note?}`
//!   → 201 `{ok:true, bookmark:Bookmark, item:Bookmark}`; 400 bad JSON / unknown field types,
//!   404 unknown title, 422 invalid time or note (see `sc_store::bookmarks`).
//! * `DELETE /api/titles/{title_id}/bookmarks/{bookmark_id}` → 200 `{ok:true, removed:bool, id, title_id}`;
//!   idempotent for missing ids, a bookmark of another title is never deleted through this path.
//!
//! `Bookmark = {id, title_id, source_id?, episode_id?, time_ms, note?, created_at}`.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path as UrlPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use chrono::Utc;
use serde_json::{json, Value};

use crate::server::AppState;
use sc_store::{Bookmark, NewBookmark, StoreError};

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn from_store(error: StoreError) -> Self {
        match error {
            StoreError::NotFound(message) => Self::new(StatusCode::NOT_FOUND, format!("title not found: {message}")),
            StoreError::InvalidInput(message) => Self::new(StatusCode::UNPROCESSABLE_ENTITY, message),
            other => {
                eprintln!("api error: {other}");
                Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal error")
            }
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

type ApiResult<T> = Result<T, ApiError>;

/// The bookmark routes merged into `build_app` (inside the origin-guard layer).
pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/titles/{title_id}/bookmarks",
            get(bookmarks_list).post(bookmark_create),
        )
        .route(
            "/api/titles/{title_id}/bookmarks/{bookmark_id}",
            axum::routing::delete(bookmark_delete),
        )
}

fn require_title(state: &AppState, title_id: &str) -> ApiResult<()> {
    let exists = state
        .store
        .get_title(title_id)
        .map_err(ApiError::from_store)?
        .is_some();
    if exists {
        Ok(())
    } else {
        Err(ApiError::new(StatusCode::NOT_FOUND, format!("title not found: {title_id}")))
    }
}

/// `GET /api/titles/{title_id}/bookmarks` — all bookmarks of the title ordered by `time_ms`.
async fn bookmarks_list(
    State(state): State<AppState>,
    UrlPath(title_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    require_title(&state, &title_id)?;
    let items: Vec<Bookmark> = state
        .store
        .bookmarks_for_title(&title_id)
        .map_err(ApiError::from_store)?;
    let total = items.len();
    Ok(Json(json!({
        "title_id": title_id,
        "items": items,
        "total": total,
    })))
}

/// `POST /api/titles/{title_id}/bookmarks` — create a bookmark at `time_ms`.
async fn bookmark_create(
    State(state): State<AppState>,
    UrlPath(title_id): UrlPath<String>,
    payload: Result<Json<NewBookmark>, JsonRejection>,
) -> ApiResult<Response> {
    let Json(new) = payload.map_err(|rejection| {
        ApiError::new(StatusCode::BAD_REQUEST, format!("invalid bookmark payload: {}", rejection.body_text()))
    })?;
    // Validate the title first so an unknown title is always 404 (even with a bad time).
    require_title(&state, &title_id)?;
    let bookmark = state
        .store
        .add_bookmark(&title_id, &new, Utc::now())
        .map_err(ApiError::from_store)?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "ok": true,
            "bookmark": bookmark,
            "item": bookmark,
        })),
    )
        .into_response())
}

/// `DELETE /api/titles/{title_id}/bookmarks/{bookmark_id}` — remove one bookmark.
async fn bookmark_delete(
    State(state): State<AppState>,
    UrlPath((title_id, bookmark_id)): UrlPath<(String, String)>,
) -> ApiResult<Json<Value>> {
    require_title(&state, &title_id)?;
    let id: i64 = bookmark_id
        .trim()
        .parse()
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "bookmark not found"))?;
    let removed = state
        .store
        .remove_bookmark(&title_id, id)
        .map_err(ApiError::from_store)?;
    Ok(Json(json!({
        "ok": true,
        "removed": removed,
        "id": id,
        "title_id": title_id,
    })))
}

//! HTTP API пользовательских коллекций и тегов (task-63, F4).
//!
//! Маршруты подключаются из `server.rs` через `#[path = "collections_api.rs"]
//! mod collections_api;`. Вся логика хранения — в `sc_store::collections`.

use super::{internal, json_payload, store_error, ApiError, ApiResult, AppState};
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path as UrlPath, State};
use axum::http::StatusCode;
use axum::routing::{get, put};
use axum::{Json, Router};
use chrono::Utc;
use sc_store::{collections as store_collections, Collection, CollectionPatch, StoreError, TitleTagRow};
use serde_json::{json, Value};

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/collections", get(collections_list).post(collections_create))
        .route(
            "/api/collections/{id}",
            get(collection_get).patch(collection_patch).delete(collection_delete),
        )
        .route(
            "/api/collections/{id}/items/{title_id}",
            put(collection_item_put).delete(collection_item_delete),
        )
        .route("/api/tags", get(tags_list))
        .route("/api/titles/{id}/tags", get(title_tags_get).put(title_tags_put))
}

pub(crate) fn map_store(error: StoreError) -> ApiError {
    match error {
        StoreError::NotFound(message) => ApiError::not_found(message),
        StoreError::InvalidInput(message) => ApiError {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            message,
        },
        other => store_error(other),
    }
}

/// Locks the store connection; a poisoned mutex becomes a 500, not a panic.
fn lock(state: &AppState) -> ApiResult<sc_store::StoreConn<'_>> {
    state.store.conn().map_err(|error| internal(error.to_string()))
}

fn parse_id(raw: &str) -> ApiResult<i64> {
    raw.trim()
        .parse::<i64>()
        .map_err(|_| ApiError::not_found(format!("collection '{raw}' not found")))
}

/// `GET /api/collections` — список коллекций с count и составом (title_ids).
async fn collections_list(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let items = store_collections::list(&*lock(&state)?).map_err(map_store)?;
    Ok(Json(json!({ "ok": true, "collections": items, "total": items.len() })))
}

/// `POST /api/collections {name, description?}` → 201 `{ok:true, collection}`.
async fn collections_create(
    State(state): State<AppState>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let body = json_payload(payload)?;
    let Some(name) = body.get("name").and_then(Value::as_str) else {
        return Err(ApiError::bad_request("поле name обязательно"));
    };
    let description = match body.get("description") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.as_str()),
        Some(_) => return Err(ApiError::bad_request("description должно быть строкой")),
    };
    let collection = store_collections::create(&*lock(&state)?, name, description, Utc::now())
        .map_err(map_store)?;
    Ok((StatusCode::CREATED, Json(json!({ "ok": true, "collection": collection }))))
}

/// `GET /api/collections/{id}` — коллекция с элементами (полные данные тайтла).
async fn collection_get(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let id = parse_id(&id)?;
    // Read the collection and resolve each title inside one short lock scope
    // (the store mutex is not reentrant).
    let (collection, items, missing) = {
        let conn = lock(&state)?;
        let collection = store_collections::get(&conn, id)
            .map_err(map_store)?
            .ok_or_else(|| ApiError::not_found(format!("collection {id} not found")))?;
        let mut items: Vec<Value> = Vec::new();
        let mut missing: Vec<String> = Vec::new();
        for title_id in &collection.title_ids {
            match sc_store::catalog_title(&conn, title_id).map_err(internal)? {
                Some(title) => items.push(serde_json::to_value(&title).map_err(internal)?),
                None => missing.push(title_id.clone()),
            }
        }
        (collection, items, missing)
    };
    Ok(Json(json!({
        "ok": true,
        "collection": collection,
        "items": items,
        "missing_ids": missing,
    })))
}

/// `PATCH /api/collections/{id} {name?, description?}` — `description: null`
/// очищает описание, отсутствие ключа — оставляет как есть.
async fn collection_patch(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let id = parse_id(&id)?;
    let body = json_payload(payload)?;
    let Some(map) = body.as_object() else {
        return Err(ApiError::bad_request("тело запроса должно быть объектом"));
    };
    let name = match map.get("name") {
        None => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => return Err(ApiError::bad_request("name должно быть строкой")),
    };
    let description = match map.get("description") {
        None => None,
        Some(Value::Null) => Some(None),
        Some(Value::String(text)) => Some(Some(text.clone())),
        Some(_) => return Err(ApiError::bad_request("description должно быть строкой или null")),
    };
    let patch = CollectionPatch { name, description };
    let collection =
        store_collections::update(&*lock(&state)?, id, &patch, Utc::now()).map_err(map_store)?;
    Ok(Json(json!({ "ok": true, "collection": collection })))
}

/// `DELETE /api/collections/{id}` — коллекция и её состав исчезают; тайтлы
/// в библиотеке не затрагиваются.
async fn collection_delete(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let id = parse_id(&id)?;
    let removed = store_collections::delete(&*lock(&state)?, id).map_err(internal)?;
    if !removed {
        return Err(ApiError::not_found(format!("collection {id} not found")));
    }
    Ok(Json(json!({ "ok": true, "deleted": id })))
}

/// `PUT /api/collections/{id}/items/{title_id}` — идемпотентно; 404, если
/// коллекция или тайтл неизвестны.
async fn collection_item_put(
    State(state): State<AppState>,
    UrlPath((id, title_id)): UrlPath<(String, String)>,
) -> ApiResult<Json<Value>> {
    let id = parse_id(&id)?;
    let (collection, added) =
        store_collections::add_item(&*lock(&state)?, id, &title_id, Utc::now()).map_err(map_store)?;
    Ok(Json(json!({ "ok": true, "added": added, "collection": collection })))
}

/// `DELETE /api/collections/{id}/items/{title_id}` — тайтл удаляется из
/// коллекции, сама коллекция остаётся.
async fn collection_item_delete(
    State(state): State<AppState>,
    UrlPath((id, title_id)): UrlPath<(String, String)>,
) -> ApiResult<Json<Value>> {
    let id = parse_id(&id)?;
    let conn = lock(&state)?;
    let existed = store_collections::get(&conn, id).map_err(map_store)?.is_some();
    if !existed {
        return Err(ApiError::not_found(format!("collection {id} not found")));
    }
    let removed = store_collections::remove_item(&conn, id, &title_id).map_err(internal)?;
    let collection = store_collections::get(&conn, id)
        .map_err(map_store)?
        .ok_or_else(|| ApiError::not_found(format!("collection {id} not found")))?;
    Ok(Json(json!({ "ok": true, "removed": removed, "collection": collection })))
}

/// `GET /api/tags` — справочник тегов с количеством тайтлов.
async fn tags_list(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let tags = store_collections::list_tags(&*lock(&state)?).map_err(internal)?;
    Ok(Json(json!({ "ok": true, "tags": tags })))
}

/// `GET /api/titles/{id}/tags` — теги тайтла (404 для неизвестного id).
async fn title_tags_get(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    if state.store.get_title(&id).map_err(internal)?.is_none() {
        return Err(ApiError::not_found(format!("title '{id}' not found")));
    }
    let tags = store_collections::tags_for_title(&*lock(&state)?, &id).map_err(internal)?;
    Ok(Json(json!({ "ok": true, "title_id": id, "tags": tags })))
}

/// `PUT /api/titles/{id}/tags {tags: ["семья", "Новый год"]}` — полная замена
/// тегов тайтла; нормализация trim + lower, новые теги создаются.
async fn title_tags_put(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
    payload: Result<Json<Value>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let body = json_payload(payload)?;
    let Some(list) = body.get("tags").and_then(Value::as_array) else {
        return Err(ApiError::bad_request("поле tags должно быть массивом строк"));
    };
    let mut raw: Vec<String> = Vec::with_capacity(list.len());
    for item in list {
        let Some(text) = item.as_str() else {
            return Err(ApiError::bad_request("поле tags должно быть массивом строк"));
        };
        raw.push(text.to_string());
    }
    let tags = store_collections::set_title_tags(&*lock(&state)?, &id, &raw).map_err(map_store)?;
    Ok(Json(json!({ "ok": true, "title_id": id, "tags": tags })))
}

// ---- export / import (kadr.backup.v1, аддитивные поля) ---------------------

/// Поля бэкапа для коллекций/тегов. Старые бэкапы без них импортируются как
/// раньше; старые читатели новых полей просто не видят.
pub(crate) fn export_fields(store: &sc_store::Store) -> ApiResult<Value> {
    let conn = store.conn().map_err(|error| internal(error.to_string()))?;
    let collections = store_collections::list(&conn).map_err(internal)?;
    let tags = store_collections::list_tags(&conn).map_err(internal)?;
    let title_tags = store_collections::all_title_tags(&conn).map_err(internal)?;
    Ok(json!({
        "collections": collections,
        "tags": tags,
        "title_tags": title_tags,
    }))
}

/// Разбор `collections` из тела бэкапа. Неизвестные/битые поля → 400.
pub(crate) fn parse_backup_collections(raw: &Value) -> ApiResult<Vec<Collection>> {
    let Some(list) = raw.as_array() else {
        return Err(ApiError::bad_request("invalid backup: collections must be an array"));
    };
    if list.len() > 1_000 {
        return Err(ApiError::bad_request("backup is too large (at most 1000 collections)"));
    }
    let mut out = Vec::with_capacity(list.len());
    for entry in list {
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::bad_request("invalid backup: collection without name"))?;
        let description = match entry.get("description") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) => Some(text.clone()),
            Some(_) => return Err(ApiError::bad_request("invalid backup: collection description must be a string")),
        };
        let mut title_ids = Vec::new();
        if let Some(items) = entry.get("title_ids").and_then(Value::as_array) {
            for item in items {
                let Some(id) = item.as_str() else {
                    return Err(ApiError::bad_request("invalid backup: collection title_ids must be strings"));
                };
                title_ids.push(id.to_string());
            }
        }
        // Ограничение размера состава: 5000 на коллекцию — как у прогресса.
        if title_ids.len() > 5_000 {
            return Err(ApiError::bad_request("backup is too large (at most 5000 items per collection)"));
        }
        out.push(Collection {
            id: 0,
            name: name.to_string(),
            description,
            created_at: Utc::now(),
            updated_at: Utc::now(),
            count: 0,
            title_ids,
        });
    }
    Ok(out)
}

/// Разбор `title_tags` из тела бэкапа: массив `{title_id, tags: [...]}`.
pub(crate) fn parse_backup_title_tags(raw: &Value) -> ApiResult<Vec<TitleTagRow>> {
    let Some(list) = raw.as_array() else {
        return Err(ApiError::bad_request("invalid backup: title_tags must be an array"));
    };
    if list.len() > 20_000 {
        return Err(ApiError::bad_request("backup is too large (at most 20000 title_tags rows)"));
    }
    let mut out = Vec::with_capacity(list.len());
    for entry in list {
        let title_id = entry
            .get("title_id")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::bad_request("invalid backup: title_tags entry without title_id"))?;
        if title_id.is_empty() || title_id.len() > 200 || title_id.chars().any(char::is_control) {
            return Err(ApiError::bad_request("invalid backup: title_tags has an invalid title id"));
        }
        let mut tags = Vec::new();
        if let Some(items) = entry.get("tags").and_then(Value::as_array) {
            for item in items {
                let Some(tag) = item.as_str() else {
                    return Err(ApiError::bad_request("invalid backup: tags must be strings"));
                };
                tags.push(tag.to_string());
            }
        }
        out.push(TitleTagRow { title_id: title_id.to_string(), tags });
    }
    Ok(out)
}

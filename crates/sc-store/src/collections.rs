//! Пользовательские коллекции и произвольные теги (task-63, F4).
//!
//! * `collections` — именованные подборки пользователя;
//! * `collection_items` — состав коллекции (упорядочен по `added_at`, `rowid`);
//! * `tags` + `title_tags` — произвольные метки на тайтлах.
//!
//! Все мутации идемпотентны: повторное добавление тайтла в коллекцию не
//! создаёт дубль и не меняет `added_at`; повторная установка тех же тегов не
//! создаёт новых строк. `title_id` в `collection_items`/`title_tags` — мягкая
//! ссылка (см. `migrations::V3`), поэтому здесь нет FK на `titles`.

use crate::{from_rfc3339, to_rfc3339, StoreError};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Пределы защищают от бессмысленно огромных имён.
const MAX_NAME_CHARS: usize = 80;
const MAX_DESCRIPTION_CHARS: usize = 500;
const MAX_TAG_CHARS: usize = 40;
const MAX_TAGS_PER_TITLE: usize = 32;

/// Коллекция в том виде, в каком она хранится и экспортируется.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Collection {
    pub id: i64,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Число тайтлов в коллекции (заполняется в list/get).
    #[serde(default)]
    pub count: usize,
    /// Идентификаторы тайтлов в порядке добавления (для обложек/экспорта).
    #[serde(default)]
    pub title_ids: Vec<String>,
}

/// Частичное обновление коллекции. Внешний `None` = поле не упомянуто.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CollectionPatch {
    pub name: Option<String>,
    /// `Some(None)` — очистить описание, `Some(Some(s))` — установить.
    pub description: Option<Option<String>>,
}

/// Пользовательские теги, сгруппированные по названию.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TagUsage {
    pub name: String,
    pub count: usize,
}

/// Состояние тегов одного тайтла (как хранится и экспортируется).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TitleTagRow {
    pub title_id: String,
    pub tags: Vec<String>,
}

fn validate_name(name: &str) -> Result<String, StoreError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(StoreError::InvalidInput("название коллекции не должно быть пустым".into()));
    }
    if trimmed.chars().count() > MAX_NAME_CHARS {
        return Err(StoreError::InvalidInput(format!(
            "название коллекции длиннее {MAX_NAME_CHARS} символов"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(StoreError::InvalidInput("название коллекции содержит управляющие символы".into()));
    }
    Ok(trimmed.to_string())
}

fn validate_description(description: Option<&str>) -> Result<Option<String>, StoreError> {
    match description {
        None => Ok(None),
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.chars().count() > MAX_DESCRIPTION_CHARS {
                return Err(StoreError::InvalidInput(format!(
                    "описание коллекции длиннее {MAX_DESCRIPTION_CHARS} символов"
                )));
            }
            if trimmed.chars().any(|c| c.is_control() && c != '\n' && c != '\t') {
                return Err(StoreError::InvalidInput("описание коллекции содержит управляющие символы".into()));
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

/// Нормализация тега: trim + lower (Unicode-aware, «Семья» → «семья»).
/// Пустые и слишком длинные теги отбрасываются валидацией вызывающего кода.
pub fn normalize_tag(raw: &str) -> Option<String> {
    let lowered = raw.trim().to_lowercase();
    let collapsed = lowered.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() || collapsed.chars().count() > MAX_TAG_CHARS {
        return None;
    }
    if collapsed.chars().any(char::is_control) {
        return None;
    }
    Some(collapsed)
}

fn title_exists(conn: &Connection, title_id: &str) -> Result<bool, StoreError> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM titles WHERE id = ?1)",
        params![title_id],
        |row| row.get::<_, i64>(0),
    )? != 0)
}

fn item_ids(conn: &Connection, collection_id: i64) -> Result<Vec<String>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT title_id FROM collection_items WHERE collection_id = ?1 ORDER BY added_at ASC, rowid ASC",
    )?;
    let rows = stmt.query_map(params![collection_id], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

fn row_to_collection(conn: &Connection, row: &Row<'_>) -> Result<Collection, StoreError> {
    let id: i64 = row.get(0)?;
    let name: String = row.get(1)?;
    let description: Option<String> = row.get(2)?;
    let created_at: String = row.get(3)?;
    let updated_at: String = row.get(4)?;
    let title_ids = item_ids(conn, id)?;
    let count = title_ids.len();
    Ok(Collection {
        id,
        name,
        description,
        created_at: from_rfc3339(&created_at)?,
        updated_at: from_rfc3339(&updated_at)?,
        count,
        title_ids,
    })
}

fn get_collection(conn: &Connection, id: i64) -> Result<Option<Collection>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, name, description, created_at, updated_at FROM collections WHERE id = ?1",
    )?;
    let mut rows = stmt.query(params![id])?;
    match rows.next()? {
        Some(row) => Ok(Some(row_to_collection(conn, row)?)),
        None => Ok(None),
    }
}

/// Все коллекции, новые сверху, с составом и count.
pub fn list(conn: &Connection) -> Result<Vec<Collection>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT id, name, description, created_at, updated_at FROM collections ORDER BY id DESC",
    )?;
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(row_to_collection(conn, row)?);
    }
    Ok(out)
}

pub fn get(conn: &Connection, id: i64) -> Result<Option<Collection>, StoreError> {
    get_collection(conn, id)
}

pub fn create(
    conn: &Connection,
    name: &str,
    description: Option<&str>,
    now: DateTime<Utc>,
) -> Result<Collection, StoreError> {
    let name = validate_name(name)?;
    let description = validate_description(description)?;
    let stamp = to_rfc3339(now);
    conn.execute(
        "INSERT INTO collections (name, description, created_at, updated_at) VALUES (?1, ?2, ?3, ?4)",
        params![name, description, stamp, stamp],
    )?;
    let id = conn.last_insert_rowid();
    get_collection(conn, id)?.ok_or_else(|| StoreError::NotFound("collection".into()))
}

/// Переименование/смена описания. `patch` с обоими `None` — no-op.
pub fn update(
    conn: &Connection,
    id: i64,
    patch: &CollectionPatch,
    now: DateTime<Utc>,
) -> Result<Collection, StoreError> {
    let Some(current) = get_collection(conn, id)? else {
        return Err(StoreError::NotFound(format!("collection {id}")));
    };
    if patch.name.is_none() && patch.description.is_none() {
        return Ok(current);
    }
    let new_name = match &patch.name {
        Some(name) => validate_name(name)?,
        None => current.name.clone(),
    };
    let new_description = match &patch.description {
        Some(desc) => validate_description(desc.as_deref())?,
        None => current.description.clone(),
    };
    if new_name == current.name && new_description == current.description {
        // Nothing changed: keep updated_at stable (idempotent PATCH).
        return Ok(current);
    }
    conn.execute(
        "UPDATE collections SET name = ?1, description = ?2, updated_at = ?3 WHERE id = ?4",
        params![new_name, new_description, to_rfc3339(now), id],
    )?;
    get_collection(conn, id)?.ok_or_else(|| StoreError::NotFound(format!("collection {id}")))
}

/// Удаление коллекции: сама коллекция и её состав исчезают, тайтлы в
/// библиотеке остаются нетронутыми. `Ok(true)` если что-то удалено.
pub fn delete(conn: &Connection, id: i64) -> Result<bool, StoreError> {
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM collection_items WHERE collection_id = ?1", params![id])?;
    let removed = tx.execute("DELETE FROM collections WHERE id = ?1", params![id])?;
    tx.commit()?;
    Ok(removed > 0)
}

/// Идемпотентно добавляет тайтл в коллекцию. Возвращает `(collection, added)`,
/// где `added == false`, если тайтл уже был в коллекции. Неизвестная коллекция
/// или тайтл → `StoreError::NotFound`.
pub fn add_item(
    conn: &Connection,
    collection_id: i64,
    title_id: &str,
    now: DateTime<Utc>,
) -> Result<(Collection, bool), StoreError> {
    if get_collection(conn, collection_id)?.is_none() {
        return Err(StoreError::NotFound(format!("collection {collection_id}")));
    }
    if !title_exists(conn, title_id)? {
        return Err(StoreError::NotFound(format!("title {title_id}")));
    }
    let changed = conn.execute(
        "INSERT OR IGNORE INTO collection_items (collection_id, title_id, added_at) VALUES (?1, ?2, ?3)",
        params![collection_id, title_id, to_rfc3339(now)],
    )?;
    if changed > 0 {
        conn.execute(
            "UPDATE collections SET updated_at = ?1 WHERE id = ?2",
            params![to_rfc3339(now), collection_id],
        )?;
    }
    let collection = get_collection(conn, collection_id)?
        .ok_or_else(|| StoreError::NotFound(format!("collection {collection_id}")))?;
    Ok((collection, changed > 0))
}

/// Удаляет тайтл из коллекции (коллекция остаётся). `Ok(false)` если его там
/// не было или коллекции нет.
pub fn remove_item(conn: &Connection, collection_id: i64, title_id: &str) -> Result<bool, StoreError> {
    let changed = conn.execute(
        "DELETE FROM collection_items WHERE collection_id = ?1 AND title_id = ?2",
        params![collection_id, title_id],
    )?;
    if changed > 0 {
        conn.execute(
            "UPDATE collections SET updated_at = ?1 WHERE id = ?2",
            params![to_rfc3339(Utc::now()), collection_id],
        )?;
    }
    Ok(changed > 0)
}

/// Заменяет состав коллекции списком title_id в заданном порядке (для импорта).
/// Неизвестные тайтлы пропускаются; дубли схлопываются. Возвращает число
/// фактически добавленных строк.
pub fn replace_items(
    conn: &Connection,
    collection_id: i64,
    title_ids: &[String],
    now: DateTime<Utc>,
) -> Result<usize, StoreError> {
    let tx = conn.unchecked_transaction()?;
    let added = write_items(&tx, collection_id, title_ids, now)?;
    tx.commit()?;
    Ok(added)
}

/// Writes the item list inside an already-open transaction / savepoint (no
/// nested transaction: `restore_all` calls this within its own transaction).
fn write_items(
    conn: &Connection,
    collection_id: i64,
    title_ids: &[String],
    now: DateTime<Utc>,
) -> Result<usize, StoreError> {
    conn.execute("DELETE FROM collection_items WHERE collection_id = ?1", params![collection_id])?;
    let mut seen = HashSet::new();
    let mut added = 0usize;
    for (idx, title_id) in title_ids.iter().enumerate() {
        if !seen.insert(title_id.as_str()) {
            continue;
        }
        if !title_exists(conn, title_id)? {
            continue;
        }
        // added_at с шагом в миллисекунду, чтобы порядок сохранялся.
        let ts = to_rfc3339(now + chrono::Duration::milliseconds(idx as i64));
        conn.execute(
            "INSERT OR IGNORE INTO collection_items (collection_id, title_id, added_at) VALUES (?1, ?2, ?3)",
            params![collection_id, title_id, ts],
        )?;
        added += 1;
    }
    conn.execute(
        "UPDATE collections SET updated_at = ?1 WHERE id = ?2",
        params![to_rfc3339(now), collection_id],
    )?;
    Ok(added)
}

/// Полная замена пользовательских коллекций при импорте (replace/replace=true):
/// все существующие коллекции удаляются, затем создаются из бэкапа с
/// сохранением имён, описаний и состава. Возвращает (создано, добавлено строк).
pub fn restore_all(
    conn: &Connection,
    incoming: &[Collection],
    replace: bool,
    now: DateTime<Utc>,
) -> Result<(usize, usize), StoreError> {
    let tx = conn.unchecked_transaction()?;
    if replace {
        tx.execute("DELETE FROM collection_items", [])?;
        tx.execute("DELETE FROM collections", [])?;
    }
    let mut created = 0usize;
    let mut items = 0usize;
    let stamp = to_rfc3339(now);
    for c in incoming {
        let name = validate_name(&c.name)?;
        let description = validate_description(c.description.as_deref())?;
        // Merge mode: if a collection with the same name already exists, reuse it;
        // otherwise insert. Replace mode always inserts fresh ids.
        let existing: Option<i64> = if replace {
            None
        } else {
            tx.query_row("SELECT id FROM collections WHERE name = ?1", params![name], |r| r.get(0)).optional()?
        };
        let id = match existing {
            Some(id) => id,
            None => {
                tx.execute(
                    "INSERT INTO collections (name, description, created_at, updated_at) VALUES (?1, ?2, ?3, ?4)",
                    params![name, description, stamp, stamp],
                )?;
                created += 1;
                tx.last_insert_rowid()
            }
        };
        let added = write_items(&tx, id, &c.title_ids, now)?;
        items += added;
    }
    tx.commit()?;
    Ok((created, items))
}

// ---- Теги -----------------------------------------------------------------

fn normalize_tag_list(raw: &[String]) -> Result<Vec<String>, StoreError> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in raw {
        let Some(tag) = normalize_tag(item) else {
            // Пустые и невалидные теги молча отбрасываются (как пробелы в
            // строке ввода «семья, новый год»), но слишком длинные — ошибка.
            if item.trim().chars().count() > MAX_TAG_CHARS {
                return Err(StoreError::InvalidInput(format!(
                    "тег длиннее {MAX_TAG_CHARS} символов"
                )));
            }
            continue;
        };
        if seen.insert(tag.clone()) {
            out.push(tag);
        }
    }
    if out.len() > MAX_TAGS_PER_TITLE {
        return Err(StoreError::InvalidInput(format!(
            "не более {MAX_TAGS_PER_TITLE} тегов на тайтл"
        )));
    }
    Ok(out)
}

/// Все теги с количеством тайтлов, по алфавиту.
pub fn list_tags(conn: &Connection) -> Result<Vec<TagUsage>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT t.name, COUNT(tt.title_id) FROM tags t \
         LEFT JOIN title_tags tt ON tt.tag_id = t.id \
         GROUP BY t.id ORDER BY t.name COLLATE NOCASE ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(TagUsage {
            name: row.get(0)?,
            count: row.get::<_, i64>(1)? as usize,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Теги конкретного тайтла, по алфавиту.
pub fn tags_for_title(conn: &Connection, title_id: &str) -> Result<Vec<String>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT t.name FROM tags t JOIN title_tags tt ON tt.tag_id = t.id \
         WHERE tt.title_id = ?1 ORDER BY t.name COLLATE NOCASE ASC",
    )?;
    let rows = stmt.query_map(params![title_id], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Полная замена тегов тайтла: `tags` нормализуются (trim/lower), новые теги
/// создаются, отсутствующие в новом списке — отвязываются от тайтла (сами
/// теги остаются в справочнике, чтобы их можно было снова выбрать).
/// Неизвестный тайтл → `NotFound`. Возвращает актуальный отсортированный список.
pub fn set_title_tags(
    conn: &Connection,
    title_id: &str,
    raw_tags: &[String],
) -> Result<Vec<String>, StoreError> {
    if !title_exists(conn, title_id)? {
        return Err(StoreError::NotFound(format!("title {title_id}")));
    }
    let tags = normalize_tag_list(raw_tags)?;
    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM title_tags WHERE title_id = ?1", params![title_id])?;
    for tag in &tags {
        tx.execute("INSERT OR IGNORE INTO tags (name) VALUES (?1)", params![tag])?;
        let tag_id: i64 = tx.query_row("SELECT id FROM tags WHERE name = ?1", params![tag], |r| r.get(0))?;
        tx.execute(
            "INSERT OR IGNORE INTO title_tags (title_id, tag_id) VALUES (?1, ?2)",
            params![title_id, tag_id],
        )?;
    }
    tx.commit()?;
    tags_for_title(conn, title_id)
}

/// Все связки title → tags (для экспорта).
pub fn all_title_tags(conn: &Connection) -> Result<Vec<TitleTagRow>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT tt.title_id, t.name FROM title_tags tt JOIN tags t ON t.id = tt.tag_id \
         ORDER BY tt.title_id ASC, t.name COLLATE NOCASE ASC",
    )?;
    let mut rows = stmt.query([])?;
    let mut map: Vec<TitleTagRow> = Vec::new();
    while let Some(row) = rows.next()? {
        let title_id: String = row.get(0)?;
        let tag: String = row.get(1)?;
        match map.last_mut() {
            Some(last) if last.title_id == title_id => last.tags.push(tag),
            _ => map.push(TitleTagRow { title_id, tags: vec![tag] }),
        }
    }
    Ok(map)
}

/// Восстановление тегов из бэкапа. В replace-режиме справочник и связки
/// полностью заменяются; в merge-режиме теги объединяются с существующими.
pub fn restore_title_tags(
    conn: &Connection,
    rows: &[TitleTagRow],
    replace: bool,
) -> Result<usize, StoreError> {
    // Validate everything first, write nothing on error.
    let mut normalized: Vec<(String, Vec<String>)> = Vec::with_capacity(rows.len());
    for row in rows {
        let tags = normalize_tag_list(&row.tags)?;
        normalized.push((row.title_id.clone(), tags));
    }
    let tx = conn.unchecked_transaction()?;
    if replace {
        tx.execute("DELETE FROM title_tags", [])?;
        tx.execute("DELETE FROM tags", [])?;
    }
    let mut restored = 0usize;
    for (title_id, tags) in &normalized {
        for tag in tags {
            tx.execute("INSERT OR IGNORE INTO tags (name) VALUES (?1)", params![tag])?;
            let tag_id: i64 = tx.query_row("SELECT id FROM tags WHERE name = ?1", params![tag], |r| r.get(0))?;
            let added = tx.execute(
                "INSERT OR IGNORE INTO title_tags (title_id, tag_id) VALUES (?1, ?2)",
                params![title_id, tag_id],
            )?;
            restored += added;
        }
    }
    tx.commit()?;
    Ok(restored)
}

/// Тайтлы, отмеченные данным тегом (после нормализации). Пустой ответ, если
/// тега нет в справочнике.
pub fn title_ids_by_tag(conn: &Connection, tag: &str) -> Result<Vec<String>, StoreError> {
    let Some(tag) = normalize_tag(tag) else {
        return Ok(Vec::new());
    };
    let mut stmt = conn.prepare(
        "SELECT tt.title_id FROM title_tags tt JOIN tags t ON t.id = tt.tag_id \
         WHERE t.name = ?1 ORDER BY tt.title_id ASC",
    )?;
    let rows = stmt.query_map(params![tag], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

//! Time bookmarks (task-71, R14): named or plain markers inside a title.
//!
//! A bookmark is `{ id, title_id, source_id, episode_id, time_ms, note, created_at }`.
//! `title_id` is validated against the catalog on insert (unknown title → 404);
//! `source_id`/`episode_id` are optional free-form references (a series title can
//! have bookmarks from several episodes; the player filters by its current source).
//! Times are milliseconds from the start of the title/episode and must be finite,
//! non-negative and below [`MAX_BOOKMARK_TIME_MS`] (100 hours).

use crate::{from_rfc3339, to_rfc3339, StoreError};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

/// Upper bound for a bookmark position: 100 hours in milliseconds.
pub const MAX_BOOKMARK_TIME_MS: i64 = 100 * 60 * 60 * 1000;
/// Maximum note length in characters (longer notes are rejected, not truncated).
pub const MAX_BOOKMARK_NOTE_CHARS: usize = 200;
/// Upper bound for `source_id` length.
const MAX_SOURCE_ID_LEN: usize = 160;
/// Maximum bookmarks per title (protects the UI and the DB from runaway scripts).
pub const MAX_BOOKMARKS_PER_TITLE: usize = 500;

/// One saved time bookmark.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bookmark {
    pub id: i64,
    pub title_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episode_id: Option<String>,
    pub time_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Fields needed to create a bookmark (the id is assigned by SQLite).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct NewBookmark {
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub episode_id: Option<String>,
    pub time_ms: i64,
    #[serde(default)]
    pub note: Option<String>,
}

fn clean_optional(value: Option<String>, field: &str, max_chars: usize) -> Result<Option<String>, StoreError> {
    let Some(raw) = value else { return Ok(None) };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > max_chars {
        return Err(StoreError::InvalidInput(format!(
            "{field} must be at most {max_chars} characters"
        )));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(StoreError::InvalidInput(format!(
            "{field} must not contain control characters"
        )));
    }
    Ok(Some(trimmed.to_owned()))
}

fn row_to_bookmark(row: &rusqlite::Row<'_>) -> rusqlite::Result<(i64, String, Option<String>, Option<String>, i64, Option<String>, String)> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
    ))
}

const COLUMNS: &str = "id, title_id, source_id, episode_id, time_ms, note, created_at";

fn build(row: (i64, String, Option<String>, Option<String>, i64, Option<String>, String)) -> Result<Bookmark, StoreError> {
    let (id, title_id, source_id, episode_id, time_ms, note, created_at) = row;
    Ok(Bookmark {
        id,
        title_id,
        source_id,
        episode_id,
        time_ms,
        note,
        created_at: from_rfc3339(&created_at)?,
    })
}

pub(crate) fn add(conn: &Connection, title_id: &str, new: &NewBookmark, now: DateTime<Utc>) -> Result<Bookmark, StoreError> {
    if title_id.trim().is_empty() || title_id.len() > 200 || title_id.chars().any(|c| c.is_control()) {
        return Err(StoreError::InvalidInput("title id is invalid".into()));
    }
    let exists = conn
        .query_row("SELECT 1 FROM titles WHERE id = ?1", params![title_id], |_| Ok(()))
        .optional()?
        .is_some();
    if !exists {
        return Err(StoreError::NotFound(format!("title '{title_id}'")));
    }
    if !(0..MAX_BOOKMARK_TIME_MS).contains(&new.time_ms) {
        return Err(StoreError::InvalidInput(format!(
            "time_ms must be within 0..{MAX_BOOKMARK_TIME_MS}"
        )));
    }
    let source_id = clean_optional(new.source_id.clone(), "source_id", MAX_SOURCE_ID_LEN)?;
    let episode_id = clean_optional(new.episode_id.clone(), "episode_id", MAX_SOURCE_ID_LEN)?;
    let note = clean_optional(new.note.clone(), "note", MAX_BOOKMARK_NOTE_CHARS)?;
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM bookmarks WHERE title_id = ?1",
        params![title_id],
        |row| row.get(0),
    )?;
    if count >= MAX_BOOKMARKS_PER_TITLE as i64 {
        return Err(StoreError::InvalidInput(format!(
            "a title can have at most {MAX_BOOKMARKS_PER_TITLE} bookmarks"
        )));
    }
    conn.execute(
        "INSERT INTO bookmarks (title_id, source_id, episode_id, time_ms, note, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![title_id, source_id, episode_id, new.time_ms, note, to_rfc3339(now)],
    )?;
    let id = conn.last_insert_rowid();
    Ok(Bookmark {
        id,
        title_id: title_id.to_owned(),
        source_id,
        episode_id,
        time_ms: new.time_ms,
        note,
        created_at: now,
    })
}

/// All bookmarks of a title ordered by position on the timeline (then by id).
pub(crate) fn list(conn: &Connection, title_id: &str) -> Result<Vec<Bookmark>, StoreError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLUMNS} FROM bookmarks WHERE title_id = ?1 ORDER BY time_ms ASC, id ASC"
    ))?;
    let rows = stmt.query_map(params![title_id], row_to_bookmark)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(build(row?)?);
    }
    Ok(out)
}

/// Deletes one bookmark of a title. Returns `true` when a row was removed.
/// A bookmark id that belongs to another title is not touched (→ `false`).
pub(crate) fn remove(conn: &Connection, title_id: &str, id: i64) -> Result<bool, StoreError> {
    Ok(conn.execute(
        "DELETE FROM bookmarks WHERE id = ?1 AND title_id = ?2",
        params![id, title_id],
    )? > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests_support::sample_title;
    use crate::Store;

    fn seeded() -> Store {
        let store = Store::open_in_memory().unwrap();
        for id in ["movie:a", "movie:b"] {
            let mut title = sample_title(id);
            title.id = id.into();
            store.upsert_title(&title).unwrap();
        }
        store
    }

    fn new(time_ms: i64, note: Option<&str>) -> NewBookmark {
        NewBookmark {
            source_id: Some("local:aaa".into()),
            episode_id: None,
            time_ms,
            note: note.map(str::to_owned),
        }
    }

    #[test]
    fn add_list_delete_roundtrip_is_sorted_by_time() {
        let store = seeded();
        let now = DateTime::<Utc>::from_timestamp_millis(1_766_420_000_000).unwrap();
        let late = store.add_bookmark("movie:a", &new(90_000, Some("Финал")), now).unwrap();
        let early = store.add_bookmark("movie:a", &new(12_500, Some("  Встреча героя  ")), now).unwrap();
        let plain = store.add_bookmark("movie:a", &new(0, None), now).unwrap();
        assert!(plain.id > early.id && early.id > late.id, "ids are assigned by SQLite in insertion order");
        assert_eq!(early.note.as_deref(), Some("Встреча героя"), "note is trimmed");
        assert_eq!(plain.note, None);
        assert_eq!(plain.time_ms, 0);
        assert_eq!(early.source_id.as_deref(), Some("local:aaa"));
        assert_eq!(early.title_id, "movie:a");

        let listed = store.bookmarks_for_title("movie:a").unwrap();
        assert_eq!(listed.iter().map(|b| b.time_ms).collect::<Vec<_>>(), vec![0, 12_500, 90_000]);
        assert_eq!(listed[1], early);
        // Other title is isolated.
        assert!(store.bookmarks_for_title("movie:b").unwrap().is_empty());
        // Delete only touches the given title's row.
        assert!(!store.remove_bookmark("movie:b", early.id).unwrap(), "foreign title cannot delete it");
        assert!(store.remove_bookmark("movie:a", early.id).unwrap());
        assert!(!store.remove_bookmark("movie:a", early.id).unwrap(), "second delete is a no-op");
        let left = store.bookmarks_for_title("movie:a").unwrap();
        assert_eq!(left.iter().map(|b| b.id).collect::<Vec<_>>(), vec![plain.id, late.id]);
    }

    #[test]
    fn invalid_inputs_are_rejected() {
        let store = seeded();
        let now = Utc::now();
        // Unknown title → NotFound (404 in the API).
        assert!(matches!(store.add_bookmark("movie:missing", &new(1000, None), now), Err(StoreError::NotFound(_))));
        // Negative / too large time → InvalidInput (422).
        assert!(matches!(store.add_bookmark("movie:a", &new(-1, None), now), Err(StoreError::InvalidInput(_))));
        assert!(matches!(store.add_bookmark("movie:a", &new(MAX_BOOKMARK_TIME_MS, None), now), Err(StoreError::InvalidInput(_))));
        // Too long or control-character note.
        let long = "я".repeat(MAX_BOOKMARK_NOTE_CHARS + 1);
        assert!(matches!(store.add_bookmark("movie:a", &new(1000, Some(&long)), now), Err(StoreError::InvalidInput(_))));
        assert!(matches!(store.add_bookmark("movie:a", &new(1000, Some("bad\nnote")), now), Err(StoreError::InvalidInput(_))));
        // Exactly the limits are fine; a whitespace-only note is stored as None.
        let ok = store.add_bookmark("movie:a", &new(MAX_BOOKMARK_TIME_MS - 1, Some(&"я".repeat(MAX_BOOKMARK_NOTE_CHARS))), now).unwrap();
        assert_eq!(ok.note.as_deref().unwrap().chars().count(), MAX_BOOKMARK_NOTE_CHARS);
        let blank = store.add_bookmark("movie:a", &new(5, Some("   ")), now).unwrap();
        assert_eq!(blank.note, None);
        // Nothing invalid was persisted.
        assert_eq!(store.bookmarks_for_title("movie:a").unwrap().len(), 2);
    }

    #[test]
    fn bookmarks_survive_reopen_and_v1_database_upgrades() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("bookmarks.db");
        {
            let store = Store::open(&path).unwrap();
            let mut title = sample_title("movie:a");
            title.id = "movie:a".into();
            store.upsert_title(&title).unwrap();
            store.add_bookmark("movie:a", &new(42_000, Some("persisted")), Utc::now()).unwrap();
            assert!(store.schema_version().unwrap() >= 4);
        }
        let reopened = Store::open(&path).unwrap();
        let listed = reopened.bookmarks_for_title("movie:a").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].time_ms, 42_000);
        assert_eq!(listed[0].note.as_deref(), Some("persisted"));

        // A v1 database (only V1 tables, user_version=1) gets the bookmarks table on open.
        let legacy = directory.path().join("legacy.db");
        {
            let conn = Connection::open(&legacy).unwrap();
            conn.execute_batch(crate::migrations::V1).unwrap();
            conn.pragma_update(None, "user_version", 1).unwrap();
        }
        let upgraded = Store::open(&legacy).unwrap();
        assert!(upgraded.schema_version().unwrap() >= 4);
        assert!(upgraded.bookmarks_for_title("movie:a").unwrap().is_empty());
        // Re-running the migration batch is harmless (idempotent DDL).
        let conn = Connection::open(&legacy).unwrap();
        conn.execute_batch(crate::migrations::V4).unwrap();
        assert!(upgraded.schema_version().unwrap() >= 4);
        drop(conn);

        // v3 -> v4 upgrade keeps existing data and adds the table (plus whatever later versions exist).
        let v3 = directory.path().join("legacy-v3.db");
        {
            let conn = Connection::open(&v3).unwrap();
            conn.execute_batch(crate::migrations::V1).unwrap();
            conn.execute_batch(crate::migrations::V2).unwrap();
            conn.execute_batch(crate::migrations::V3).unwrap();
            conn.pragma_update(None, "user_version", 3).unwrap();
        }
        let from_v3 = Store::open(&v3).unwrap();
        assert!(from_v3.schema_version().unwrap() >= 4);
        let mut title = sample_title("movie:v3");
        title.id = "movie:v3".into();
        from_v3.upsert_title(&title).unwrap();
        let saved = from_v3.add_bookmark("movie:v3", &new(777, Some("из v3")), Utc::now()).unwrap();
        let listed = from_v3.bookmarks_for_title("movie:v3").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!((listed[0].id, listed[0].time_ms), (saved.id, 777));
        assert_eq!(listed[0].note.as_deref(), Some("из v3"));
        assert_eq!(listed[0].created_at.timestamp_millis(), saved.created_at.timestamp_millis());
    }
}

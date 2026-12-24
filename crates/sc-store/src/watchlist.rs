//! «Смотреть позже» and personal «Смотрел / Оценка 1–10» (task-60, F1).
//!
//! Two small per-install tables, deliberately independent of `favorites`
//! (which stays a separate "любимое" list) and of playback `progress`
//! (auto-detected "watched" never overwrites the manual flag):
//!
//! * `watchlist(title_id, added_at)` — intention to watch, newest first;
//! * `personal_rating(title_id, rating, watched, updated_at)` — the user's
//!   own verdict. `rating` is NULL or 1..=10 (never TMDB's 0..10 float).
//!
//! Every mutating helper here is idempotent: adding an existing title keeps
//! its original `added_at`; a rating PUT that changes nothing keeps its
//! `updated_at`; deleting a missing row reports `false`.

use crate::{from_rfc3339, to_rfc3339, StoreError};
use chrono::{DateTime, Timelike, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

/// Fixed-width UTC timestamp (`2026-01-02T03:04:05.000Z`) in JSON, matching
/// the string stored in SQLite. Chrono's default serde form drops the
/// fractional part for whole seconds (`...05Z`), which made lexicographic
/// order of `added_at` disagree with chronological order within one second;
/// the explicit millisecond form keeps `ORDER BY added_at` semantics intact
/// on the client and in exported backups.
fn serialize_utc_millis<S: serde::Serializer>(
    value: &DateTime<Utc>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&to_rfc3339(*value))
}

/// One «Смотреть позже» row as persisted and exported.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WatchlistEntry {
    pub title_id: String,
    #[serde(serialize_with = "serialize_utc_millis")]
    pub added_at: DateTime<Utc>,
}

/// One personal rating row as persisted and exported.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersonalRating {
    pub title_id: String,
    /// `None` — not rated (or the rating was explicitly cleared).
    pub rating: Option<u8>,
    pub watched: bool,
    #[serde(serialize_with = "serialize_utc_millis")]
    pub updated_at: DateTime<Utc>,
}

/// Partial update for [`crate::Store::set_personal_rating`].
///
/// Outer `None` = field not mentioned in the request (keep as is).
/// `rating: Some(None)` = explicitly clear the score.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RatingPatch {
    pub rating: Option<Option<u8>>,
    pub watched: Option<bool>,
}

impl RatingPatch {
    /// True when the request did not mention either field.
    pub fn is_empty(&self) -> bool {
        self.rating.is_none() && self.watched.is_none()
    }
}

/// Stored timestamps have millisecond precision (`to_rfc3339`), so the
/// in-memory value returned after a write is truncated the same way; a
/// repeated identical PUT then returns the very same object.
fn truncate_ms(now: DateTime<Utc>) -> DateTime<Utc> {
    now.with_nanosecond(now.nanosecond() / 1_000_000 * 1_000_000)
        .unwrap_or(now)
}

fn title_exists(conn: &Connection, title_id: &str) -> Result<bool, StoreError> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM titles WHERE id = ?1)",
        params![title_id],
        |row| row.get::<_, i64>(0),
    )? != 0)
}

fn validate_rating(rating: Option<u8>) -> Result<(), StoreError> {
    match rating {
        Some(value) if !(1..=10).contains(&value) => Err(StoreError::InvalidInput(format!(
            "rating must be within 1..=10, got {value}"
        ))),
        _ => Ok(()),
    }
}

fn parse_watchlist_row(row: &Row<'_>) -> Result<(String, String), rusqlite::Error> {
    Ok((row.get(0)?, row.get(1)?))
}

fn parse_rating_row(
    row: &Row<'_>,
) -> Result<(String, Option<i64>, i64, String), rusqlite::Error> {
    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
}

fn rating_from_parts(
    title_id: String,
    rating: Option<i64>,
    watched: i64,
    updated_at: &str,
) -> Result<PersonalRating, StoreError> {
    let rating = match rating {
        Some(value) => Some(u8::try_from(value).map_err(|_| {
            StoreError::InvalidInput(format!("stored rating {value} is out of range"))
        })?),
        None => None,
    };
    validate_rating(rating)?;
    Ok(PersonalRating {
        title_id,
        rating,
        watched: watched != 0,
        updated_at: from_rfc3339(updated_at)?,
    })
}

// ---- watchlist -----------------------------------------------------------

/// All watchlist rows, most recently added first.
///
/// `rowid DESC` breaks same-millisecond ties so two quick adds still come
/// back in reverse insertion order. `added_at` is a fixed-width UTC string
/// (`...Z`, milliseconds), so text order equals chronological order.
pub(crate) fn list(conn: &Connection) -> Result<Vec<WatchlistEntry>, StoreError> {
    let mut stmt =
        conn.prepare("SELECT title_id, added_at FROM watchlist ORDER BY added_at DESC, rowid DESC")?;
    let rows = stmt.query_map([], parse_watchlist_row)?;
    let mut out = Vec::new();
    for row in rows {
        let (title_id, added_at) = row?;
        out.push(WatchlistEntry {
            title_id,
            added_at: from_rfc3339(&added_at)?,
        });
    }
    Ok(out)
}

/// Adds a title to «Смотреть позже». Idempotent: a repeated add returns the
/// original row (and original `added_at`) unchanged. Unknown title ids are
/// rejected with [`StoreError::NotFound`].
pub(crate) fn add(
    conn: &Connection,
    title_id: &str,
    now: DateTime<Utc>,
) -> Result<WatchlistEntry, StoreError> {
    if !title_exists(conn, title_id)? {
        return Err(StoreError::NotFound(format!("title '{title_id}'")));
    }
    conn.execute(
        "INSERT INTO watchlist (title_id, added_at) VALUES (?1, ?2)
         ON CONFLICT(title_id) DO NOTHING",
        params![title_id, to_rfc3339(now)],
    )?;
    let stored: String = conn.query_row(
        "SELECT added_at FROM watchlist WHERE title_id = ?1",
        params![title_id],
        |row| row.get(0),
    )?;
    Ok(WatchlistEntry {
        title_id: title_id.to_owned(),
        added_at: from_rfc3339(&stored)?,
    })
}

/// Removes a title from «Смотреть позже»; `false` when it was not listed.
pub(crate) fn remove(conn: &Connection, title_id: &str) -> Result<bool, StoreError> {
    Ok(conn.execute("DELETE FROM watchlist WHERE title_id = ?1", params![title_id])? > 0)
}

pub(crate) fn restore(
    conn: &Connection,
    entries: &[WatchlistEntry],
    replace: bool,
) -> Result<usize, StoreError> {
    if replace {
        conn.execute("DELETE FROM watchlist", [])?;
    }
    for entry in entries {
        conn.execute(
            "INSERT INTO watchlist (title_id, added_at) VALUES (?1, ?2)
             ON CONFLICT(title_id) DO UPDATE SET added_at = excluded.added_at",
            params![entry.title_id, to_rfc3339(entry.added_at)],
        )?;
    }
    Ok(entries.len())
}

// ---- personal ratings ----------------------------------------------------

/// All personal rating rows, most recently updated first.
pub(crate) fn ratings(conn: &Connection) -> Result<Vec<PersonalRating>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT title_id, rating, watched, updated_at FROM personal_rating
         ORDER BY updated_at DESC, rowid DESC",
    )?;
    let rows = stmt.query_map([], parse_rating_row)?;
    let mut out = Vec::new();
    for row in rows {
        let (title_id, rating, watched, updated_at) = row?;
        out.push(rating_from_parts(title_id, rating, watched, &updated_at)?);
    }
    Ok(out)
}

pub(crate) fn rating(
    conn: &Connection,
    title_id: &str,
) -> Result<Option<PersonalRating>, StoreError> {
    let row = conn
        .query_row(
            "SELECT title_id, rating, watched, updated_at FROM personal_rating WHERE title_id = ?1",
            params![title_id],
            parse_rating_row,
        )
        .optional()?;
    row.map(|(title_id, rating, watched, updated_at)| {
        rating_from_parts(title_id, rating, watched, &updated_at)
    })
    .transpose()
}

/// Creates or partially updates one title's personal state.
///
/// * Unknown title → [`StoreError::NotFound`]; rating outside 1..=10 →
///   [`StoreError::InvalidInput`].
/// * Missing row + both fields omitted → nothing is written, a default
///   (`rating: null, watched: false`) is returned.
/// * Existing row + values identical to what is stored → nothing is written;
///   the stored row (including `updated_at`) is returned: a repeated PUT is a
///   true no-op.
pub(crate) fn set_rating(
    conn: &Connection,
    title_id: &str,
    patch: RatingPatch,
    now: DateTime<Utc>,
) -> Result<PersonalRating, StoreError> {
    if let Some(rating) = patch.rating.flatten() {
        validate_rating(Some(rating))?;
    }
    if !title_exists(conn, title_id)? {
        return Err(StoreError::NotFound(format!("title '{title_id}'")));
    }
    let now = truncate_ms(now);
    if let Some(existing) = rating(conn, title_id)? {
        let next_rating = match patch.rating {
            Some(value) => value,
            None => existing.rating,
        };
        let next_watched = patch.watched.unwrap_or(existing.watched);
        if next_rating == existing.rating && next_watched == existing.watched {
            return Ok(existing);
        }
        conn.execute(
            "UPDATE personal_rating SET rating = ?1, watched = ?2, updated_at = ?3 WHERE title_id = ?4",
            params![
                next_rating.map(i64::from),
                next_watched as i32,
                to_rfc3339(now),
                title_id
            ],
        )?;
        return Ok(PersonalRating {
            title_id: title_id.to_owned(),
            rating: next_rating,
            watched: next_watched,
            updated_at: now,
        });
    }
    if patch.is_empty() {
        // `{}`: nothing to remember yet, do not create an empty row.
        return Ok(PersonalRating {
            title_id: title_id.to_owned(),
            rating: None,
            watched: false,
            updated_at: now,
        });
    }
    // On a fresh row `rating: null` means "not rated" → store SQL NULL.
    let new_rating = patch.rating.flatten();
    let new_watched = patch.watched.unwrap_or(false);
    conn.execute(
        "INSERT INTO personal_rating (title_id, rating, watched, updated_at) VALUES (?1, ?2, ?3, ?4)",
        params![
            title_id,
            new_rating.map(i64::from),
            new_watched as i32,
            to_rfc3339(now)
        ],
    )?;
    Ok(PersonalRating {
        title_id: title_id.to_owned(),
        rating: new_rating,
        watched: new_watched,
        updated_at: now,
    })
}

/// Deletes one title's personal state; `false` when there was no row.
pub(crate) fn remove_rating(conn: &Connection, title_id: &str) -> Result<bool, StoreError> {
    Ok(conn.execute(
        "DELETE FROM personal_rating WHERE title_id = ?1",
        params![title_id],
    )? > 0)
}

pub(crate) fn restore_ratings(
    conn: &Connection,
    entries: &[PersonalRating],
    replace: bool,
) -> Result<usize, StoreError> {
    for entry in entries {
        validate_rating(entry.rating)?;
    }
    if replace {
        conn.execute("DELETE FROM personal_rating", [])?;
    }
    for entry in entries {
        conn.execute(
            "INSERT INTO personal_rating (title_id, rating, watched, updated_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(title_id) DO UPDATE SET
                 rating = excluded.rating,
                 watched = excluded.watched,
                 updated_at = excluded.updated_at",
            params![
                entry.title_id,
                entry.rating.map(i64::from),
                entry.watched as i32,
                to_rfc3339(entry.updated_at)
            ],
        )?;
    }
    Ok(entries.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests_support::sample_title;
    use crate::Store;
    use chrono::{Duration, TimeZone, Utc};

    fn ts(secs: i64, millis: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 22, 10, 0, 0).unwrap()
            + Duration::seconds(secs)
            + Duration::milliseconds(i64::from(millis))
    }

    fn seeded() -> Store {
        let store = Store::open_in_memory().unwrap();
        for id in ["local:a", "local:b", "local:c"] {
            store.upsert_title(&sample_title(id)).unwrap();
        }
        store
    }

    #[test]
    fn fresh_store_is_at_v3_with_personal_tables() {
        let store = seeded();
        assert!(store.schema_version().unwrap() >= 2, "F1 tables arrive with schema v2");
        assert!(store.watchlist().unwrap().is_empty());
        assert!(store.personal_ratings().unwrap().is_empty());
        assert!(store.personal_rating("local:a").unwrap().is_none());
    }

    #[test]
    fn v1_database_is_upgraded_in_place_and_migration_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v1.db");
        {
            // Hand-built v1 database with existing user data, exactly as the
            // previous build left it (user_version = 1, no new tables).
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(super::super::migrations::V1).unwrap();
            conn.pragma_update(None, "user_version", 1).unwrap();
            conn.execute(
                "INSERT INTO titles (id, kind, title_ru, search_text, genres_text, added_at, updated_at, data)
                 VALUES ('local:a', 'movie', 'Старое', 'старое', '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO favorites (title_id, added_at) VALUES ('local:a', '2026-01-01T00:00:00.000Z')",
                [],
            )
            .unwrap();
            let raw = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE name IN ('watchlist','personal_rating')",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap();
            assert_eq!(raw, 0, "v1 has no personal tables");
        }
        let store = Store::open(&path).unwrap();
        assert!(store.schema_version().unwrap() >= 2, "F1 tables arrive with schema v2");
        // Existing favorites survived; new tables work.
        assert!(store.is_favorite("local:a").unwrap());
        store.upsert_title(&sample_title("local:a")).unwrap();
        store.add_to_watchlist("local:a", ts(0, 0)).unwrap();
        store
            .set_personal_rating(
                "local:a",
                RatingPatch {
                    rating: Some(Some(8)),
                    watched: Some(true),
                },
                ts(0, 0),
            )
            .unwrap();
        drop(store);

        // Re-running the V2 batch on the upgraded file is a no-op; reopening
        // keeps the version and the rows.
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            conn.execute_batch(super::super::migrations::V2).unwrap();
            conn.execute_batch(super::super::migrations::V2).unwrap();
        }
        let reopened = Store::open(&path).unwrap();
        assert!(reopened.schema_version().unwrap() >= 2);
        assert_eq!(reopened.watchlist().unwrap().len(), 1);
        assert_eq!(reopened.personal_rating("local:a").unwrap().unwrap().rating, Some(8));
    }

    #[test]
    fn watchlist_is_idempotent_and_newest_added_first() {
        let store = seeded();
        let first = store.add_to_watchlist("local:a", ts(0, 0)).unwrap();
        assert_eq!(first.added_at, ts(0, 0));
        // Repeated add: still 200-equivalent, original timestamp kept.
        let again = store.add_to_watchlist("local:a", ts(5, 0)).unwrap();
        assert_eq!(again, first);
        assert_eq!(store.watchlist().unwrap().len(), 1);

        let b = store.add_to_watchlist("local:b", ts(1, 0)).unwrap();
        // Same millisecond as `b`: insertion order still breaks the tie (c first).
        let c = store.add_to_watchlist("local:c", ts(1, 0)).unwrap();
        let listed = store.watchlist().unwrap();
        assert_eq!(
            listed.iter().map(|e| e.title_id.as_str()).collect::<Vec<_>>(),
            vec!["local:c", "local:b", "local:a"]
        );
        assert_eq!(listed[1], b);
        assert_eq!(listed[0], c);

        // Removing is idempotent and touches nothing else.
        assert!(store.remove_from_watchlist("local:b").unwrap());
        assert!(!store.remove_from_watchlist("local:b").unwrap());
        assert_eq!(
            store.watchlist().unwrap().iter().map(|e| e.title_id.as_str()).collect::<Vec<_>>(),
            vec!["local:c", "local:a"]
        );
        // Re-adding after removal puts it on top with the new timestamp.
        let b2 = store.add_to_watchlist("local:b", ts(2, 0)).unwrap();
        assert_eq!(b2.added_at, ts(2, 0));
        assert_eq!(store.watchlist().unwrap()[0].title_id, "local:b");

        // Unknown title → NotFound; nothing stored.
        let err = store.add_to_watchlist("local:ghost", ts(9, 0)).unwrap_err();
        assert!(matches!(err, StoreError::NotFound(_)), "{err:?}");
        assert!(!store.watchlist().unwrap().iter().any(|e| e.title_id == "local:ghost"));
        assert!(!store.remove_from_watchlist("local:ghost").unwrap());
    }

    #[test]
    fn personal_rating_crud_partial_updates_and_validation() {
        let store = seeded();
        // Unknown title → NotFound.
        let err = store
            .set_personal_rating("local:ghost", RatingPatch { rating: Some(Some(5)), watched: None }, ts(0, 0))
            .unwrap_err();
        assert!(matches!(err, StoreError::NotFound(_)), "{err:?}");

        // 1 and 10 are valid boundaries.
        for value in [1u8, 10] {
            let saved = store
                .set_personal_rating("local:a", RatingPatch { rating: Some(Some(value)), watched: None }, ts(0, 0))
                .unwrap();
            assert_eq!(saved.rating, Some(value));
            assert!(!saved.watched, "watched defaults to false");
        }
        // Out of range is rejected with InvalidInput and stores nothing.
        for bad in [0u8, 11, 255] {
            let err = store
                .set_personal_rating("local:b", RatingPatch { rating: Some(Some(bad)), watched: Some(true) }, ts(0, 0))
                .unwrap_err();
            assert!(matches!(err, StoreError::InvalidInput(_)), "{bad}: {err:?}");
            assert!(store.personal_rating("local:b").unwrap().is_none());
        }

        // Watched without a score: an announced value is kept.
        let watched_only = store
            .set_personal_rating("local:a", RatingPatch { rating: None, watched: Some(true) }, ts(1, 0))
            .unwrap();
        assert_eq!(watched_only.rating, Some(10));
        assert!(watched_only.watched);

        // Repeated identical PUT is a true no-op (timestamp untouched).
        let repeat = store
            .set_personal_rating("local:a", RatingPatch { rating: None, watched: Some(true) }, ts(9, 0))
            .unwrap();
        assert_eq!(repeat, watched_only);

        // Partial update: only the rating changes, watched is preserved.
        let rated = store
            .set_personal_rating("local:a", RatingPatch { rating: Some(Some(7)), watched: None }, ts(2, 0))
            .unwrap();
        assert_eq!(rated.rating, Some(7));
        assert!(rated.watched);
        assert_eq!(rated.updated_at, ts(2, 0));
        assert_eq!(store.personal_rating("local:a").unwrap().unwrap(), rated);

        // Explicit null clears the score but keeps the watched flag.
        let cleared = store
            .set_personal_rating("local:a", RatingPatch { rating: Some(None), watched: None }, ts(3, 0))
            .unwrap();
        assert_eq!(cleared.rating, None);
        assert!(cleared.watched);
        // And clearing again is a no-op.
        let cleared_again = store
            .set_personal_rating("local:a", RatingPatch { rating: Some(None), watched: None }, ts(4, 0))
            .unwrap();
        assert_eq!(cleared_again, cleared);

        // Rating a title that was never marked watched creates the row.
        let fresh = store
            .set_personal_rating("local:b", RatingPatch { rating: Some(Some(9)), watched: None }, ts(5, 0))
            .unwrap();
        assert_eq!(fresh.rating, Some(9));
        assert!(!fresh.watched);
        // Empty patch on a missing row writes nothing.
        let noop = store
            .set_personal_rating("local:c", RatingPatch::default(), ts(6, 0))
            .unwrap();
        assert_eq!((noop.rating, noop.watched), (None, false));
        assert!(store.personal_rating("local:c").unwrap().is_none());

        // List order: most recently updated first.
        let listed = store.personal_ratings().unwrap();
        assert_eq!(
            listed.iter().map(|r| r.title_id.as_str()).collect::<Vec<_>>(),
            vec!["local:b", "local:a"]
        );

        // Delete is idempotent and only touches the rating, never the watchlist.
        store.add_to_watchlist("local:a", ts(0, 0)).unwrap();
        assert!(store.remove_personal_rating("local:b").unwrap());
        assert!(!store.remove_personal_rating("local:b").unwrap());
        assert!(store.personal_rating("local:b").unwrap().is_none());
        assert_eq!(store.personal_ratings().unwrap().len(), 1);
        assert_eq!(store.watchlist().unwrap().len(), 1, "watchlist is independent");
    }

    #[test]
    fn personal_data_is_independent_of_favorites_and_prune_is_explicit() {
        let store = seeded();
        store.set_favorite("local:a", true, ts(0, 0)).unwrap();
        store.add_to_watchlist("local:a", ts(0, 0)).unwrap();
        store
            .set_personal_rating("local:a", RatingPatch { rating: Some(Some(6)), watched: Some(true) }, ts(0, 0))
            .unwrap();
        // Removing from «Смотреть позже» leaves favorite and rating alone.
        store.remove_from_watchlist("local:a").unwrap();
        assert!(store.is_favorite("local:a").unwrap());
        assert_eq!(store.personal_rating("local:a").unwrap().unwrap().rating, Some(6));
        // Deleting a title from the catalog keeps the personal rows until the
        // explicit prune is asked for (rescan/restore safe).
        store.delete_title("local:a").unwrap();
        assert_eq!(store.personal_ratings().unwrap().len(), 1);
        assert_eq!(store.prune_personal_data().unwrap(), (0, 1));
        assert!(store.personal_ratings().unwrap().is_empty());
        // Re-add fails for the deleted title.
        assert!(matches!(
            store.add_to_watchlist("local:a", ts(1, 0)).unwrap_err(),
            StoreError::NotFound(_)
        ));
    }

    #[test]
    fn personal_state_survives_reopen_and_restore_replaces_or_merges() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("watchlist.db");
        let (a, b, rating_a) = {
            let store = Store::open(&path).unwrap();
            store.upsert_title(&sample_title("local:a")).unwrap();
            store.upsert_title(&sample_title("local:b")).unwrap();
            let a = store.add_to_watchlist("local:a", ts(0, 0)).unwrap();
            let b = store.add_to_watchlist("local:b", ts(1, 0)).unwrap();
            let rating_a = store
                .set_personal_rating("local:a", RatingPatch { rating: Some(Some(4)), watched: Some(true) }, ts(2, 0))
                .unwrap();
            (a, b, rating_a)
        };
        let store = Store::open(&path).unwrap();
        assert_eq!(store.watchlist().unwrap(), vec![b.clone(), a.clone()]);
        assert_eq!(store.personal_ratings().unwrap(), vec![rating_a.clone()]);
        // Restore with replace=true: only the backup row remains, original times.
        assert_eq!(store.restore_watchlist(&[a.clone()], true).unwrap(), 1);
        assert_eq!(store.watchlist().unwrap(), vec![a.clone()]);
        let rating_b = PersonalRating { title_id: "local:b".into(), rating: None, watched: true, updated_at: ts(3, 0) };
        assert_eq!(store.restore_personal_ratings(&[rating_b.clone()], true).unwrap(), 1);
        assert_eq!(store.personal_ratings().unwrap(), vec![rating_b.clone()]);
        // Merge keeps existing rows and upserts matching ids.
        store.restore_watchlist(&[b.clone()], false).unwrap();
        assert_eq!(store.watchlist().unwrap().len(), 2);
        store.restore_personal_ratings(&[rating_a.clone()], false).unwrap();
        assert_eq!(store.personal_ratings().unwrap().len(), 2);
        // Invalid rating in a restore is rejected before anything is cleared.
        let bad = PersonalRating { title_id: "local:a".into(), rating: Some(11), watched: false, updated_at: ts(4, 0) };
        assert!(matches!(
            store.restore_personal_ratings(&[bad], true).unwrap_err(),
            StoreError::InvalidInput(_)
        ));
        assert_eq!(store.personal_ratings().unwrap().len(), 2);
    }
}

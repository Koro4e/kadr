use crate::catalog::ContinueWatchingItem;
use crate::{to_rfc3339, StoreError};
use rusqlite::{params, Connection, OptionalExtension};
use sc_core::{WatchProgress, MIN_RESUME_SECS};

fn row_to_progress(row: &rusqlite::Row<'_>) -> rusqlite::Result<(String, String, Option<String>)> {
    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
}

pub(crate) fn save(conn: &Connection, progress: &WatchProgress) -> Result<(), StoreError> {
    progress.validate()?;
    let data = serde_json::to_string(progress)?;
    conn.execute(
        r#"
        INSERT INTO progress (item_id, title_id, episode_id, season, episode,
                              position_secs, duration_secs, watched, updated_at, data)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
        ON CONFLICT(item_id) DO UPDATE SET
            title_id = excluded.title_id,
            episode_id = excluded.episode_id,
            season = excluded.season,
            episode = excluded.episode,
            position_secs = excluded.position_secs,
            duration_secs = excluded.duration_secs,
            watched = excluded.watched,
            updated_at = excluded.updated_at,
            data = excluded.data
        "#,
        params![
            progress.item_id,
            progress.title_id,
            progress.episode_id,
            progress.season,
            progress.episode,
            progress.position_secs,
            progress.duration_secs,
            progress.watched as i32,
            to_rfc3339(progress.updated_at),
            data,
        ],
    )?;
    Ok(())
}

pub(crate) fn get(conn: &Connection, item_id: &str) -> Result<Option<WatchProgress>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT data FROM progress WHERE item_id = ?1",
            params![item_id],
            |row| row.get(0),
        )
        .optional()?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(StoreError::from))
        .transpose()
}

pub(crate) fn clear(conn: &Connection, item_id: &str) -> Result<bool, StoreError> {
    Ok(conn.execute("DELETE FROM progress WHERE item_id = ?1", params![item_id])? > 0)
}

/// Every stored progress row, most recently updated first. Used by the
/// "Data" panel (list/reset/export) so the UI does not need one request per
/// item and sees rows below the resume threshold too.
pub(crate) fn all(conn: &Connection) -> Result<Vec<WatchProgress>, StoreError> {
    let mut stmt = conn.prepare("SELECT data FROM progress ORDER BY updated_at DESC, item_id ASC")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut items = Vec::new();
    for row in rows {
        items.push(serde_json::from_str(&row?)?);
    }
    Ok(items)
}

/// Deletes every progress row (the user's "reset watch history" action).
pub(crate) fn clear_all(conn: &Connection) -> Result<usize, StoreError> {
    Ok(conn.execute("DELETE FROM progress", [])?)
}

pub(crate) fn for_title(
    conn: &Connection,
    title_id: &str,
) -> Result<Vec<WatchProgress>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT data FROM progress WHERE title_id = ?1 ORDER BY season ASC, episode ASC",
    )?;
    let rows = stmt.query_map(params![title_id], |row| row.get::<_, String>(0))?;
    let mut items = Vec::new();
    for row in rows {
        items.push(serde_json::from_str(&row?)?);
    }
    Ok(items)
}

pub(crate) fn continue_watching(
    conn: &Connection,
    limit: usize,
) -> Result<Vec<ContinueWatchingItem>, StoreError> {
    let limit = limit.clamp(1, 50);
    let mut stmt = conn.prepare(&format!(
        "SELECT p.data, p.title_id, p.episode_id FROM progress p
         JOIN titles t ON t.id = p.title_id
         WHERE p.watched = 0 AND p.duration_secs > 0 AND p.position_secs >= ?1
         ORDER BY p.updated_at DESC LIMIT {limit}"
    ))?;
    let rows = stmt.query_map(params![MIN_RESUME_SECS], row_to_progress)?;
    let mut out = Vec::new();
    for row in rows {
        let (data, title_id, episode_id) = row?;
        let progress: WatchProgress = serde_json::from_str(&data)?;
        let title = crate::catalog::get_title(conn, &title_id)?;
        let episode = match episode_id {
            Some(id) => crate::catalog::get_episode(conn, &id)?,
            None => None,
        };
        out.push(ContinueWatchingItem {
            progress,
            title,
            episode,
        });
    }
    Ok(out)
}

/// Re-evaluates the stored `watched` flag of every progress row with the
/// current rules (90% played; the old fixed 5-minute credits tail is gone).
/// Rows written by older builds — e.g. a 52-second trailer flagged watched
/// at 3.6 seconds — are corrected, so they show up again in "Continue
/// watching". Positions, durations and `updated_at` are left untouched; only
/// rows whose flag actually changes are rewritten. Returns `(checked, fixed)`.
pub(crate) fn repair_watched_flags(conn: &Connection) -> Result<(usize, usize), StoreError> {
    let mut stmt = conn.prepare("SELECT data FROM progress")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut raws = Vec::new();
    for row in rows {
        raws.push(row?);
    }
    let mut checked = 0usize;
    let mut fixed = 0usize;
    for raw in raws {
        let Ok(mut progress) = serde_json::from_str::<WatchProgress>(&raw) else {
            continue;
        };
        checked += 1;
        if !progress.refresh_watched() {
            continue;
        }
        // The JSON blob is authoritative for reads (`get`), the columns back
        // the SQL queries (`continue_watching`): update both, atomically.
        let updated = serde_json::to_string(&progress)?;
        conn.execute(
            "UPDATE progress SET watched = ?1, data = ?2 WHERE item_id = ?3",
            params![progress.watched as i32, updated, progress.item_id],
        )?;
        fixed += 1;
    }
    Ok((checked, fixed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests_support::sample_title;
    use crate::Store;
    use chrono::Utc;

    fn progress_at(item: &str, position: f64, duration: f64, watched: bool) -> WatchProgress {
        let mut progress = WatchProgress::new(item, item);
        progress.duration_secs = duration;
        progress.position_secs = position;
        progress.watched = watched;
        progress
    }

    /// Inserts a row exactly like the old (buggy) build stored it: `watched=1`
    /// in the column and in the JSON blob, position 3.611874s, duration 52s.
    fn insert_legacy_row(db_path: &std::path::Path, item: &str, position: f64, duration: f64) {
        let mut progress = progress_at(item, position, duration, false);
        progress.watched = true;
        let conn = rusqlite::Connection::open(db_path).unwrap();
        conn.execute(
            "INSERT INTO progress (item_id, title_id, episode_id, season, episode, position_secs, duration_secs, watched, updated_at, data)
             VALUES (?1, ?2, NULL, NULL, NULL, ?3, ?4, 1, ?5, ?6)",
            params![item, item, position, duration, to_rfc3339(Utc::now()), serde_json::to_string(&progress).unwrap()],
        )
        .unwrap();
    }

    #[test]
    fn short_clip_stays_in_continue_watching() {
        let store = Store::open_in_memory().unwrap();
        store.upsert_title(&sample_title("local:clip")).unwrap();
        let mut fresh = progress_at("local:clip", 20.0, 52.0, false);
        fresh.updated_at = Utc::now();
        store.save_progress(&fresh).unwrap();
        let list = store.continue_watching(10).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].progress.position_secs, 20.0);
        assert!(!list[0].progress.watched);

        // Played 46s of 52s: still in progress (90% = 46.8s), still listed.
        let mut almost = progress_at("local:clip", 46.0, 52.0, false);
        almost.updated_at = Utc::now();
        store.save_progress(&almost).unwrap();
        assert_eq!(store.continue_watching(10).unwrap().len(), 1);

        // At the end it becomes watched and leaves Continue watching.
        let boundary = 52.0 * sc_core::WATCHED_RATIO;
        let mut done = progress_at("local:clip", boundary, 52.0, false);
        done.record(boundary, 52.0, Utc::now()).unwrap();
        assert!(done.watched, "record() flips the flag at 90%");
        store.save_progress(&done).unwrap();
        assert!(store.get_progress("local:clip").unwrap().unwrap().watched, "stored watched flag reflects the 90% rule");
        assert!(store.continue_watching(10).unwrap().is_empty());
    }

    #[test]
    fn legacy_short_rows_are_repaired_and_legit_finished_rows_are_kept() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("progress-repair.db");
        let store = Store::open(&db_path).unwrap();
        for id in ["local:trailer", "local:episode-done", "local:movie-in-progress"] {
            store.upsert_title(&sample_title(id)).unwrap();
        }
        // Legacy wrong row: 3.611874s of 52s flagged watched by the old tail rule.
        insert_legacy_row(&db_path, "local:trailer", 3.611874, 52.0);
        // Legacy row that is legitimately finished: 50s of 52s.
        insert_legacy_row(&db_path, "local:episode-done", 50.0, 52.0);
        // Ordinary in-progress long movie: untouched.
        let mut movie = progress_at("local:movie-in-progress", 3600.0, 7200.0, false);
        movie.updated_at = Utc::now();
        store.save_progress(&movie).unwrap();
        // Before repair the trailer is hidden from Continue watching and says watched=true.
        assert!(store.get_progress("local:trailer").unwrap().unwrap().watched);
        let before: Vec<String> = store.continue_watching(10).unwrap().into_iter().map(|item| item.progress.item_id).collect();
        assert_eq!(before, vec!["local:movie-in-progress"]);

        let (checked, fixed) = store.repair_watched_flags().unwrap();
        assert_eq!((checked, fixed), (3, 1), "only the wrongly flagged trailer is rewritten");

        let trailer = store.get_progress("local:trailer").unwrap().unwrap();
        assert!(!trailer.watched);
        assert_eq!(trailer.position_secs, 3.611874, "position is preserved");
        assert_eq!(trailer.duration_secs, 52.0);
        // 3.6s is below MIN_RESUME_SECS, so it is not yet offered; after a tick at 20s it is.
        let mut after_tick = trailer.clone();
        after_tick.record(20.0, 52.0, Utc::now()).unwrap();
        assert!(!after_tick.watched);
        store.save_progress(&after_tick).unwrap();
        let list = store.continue_watching(10).unwrap();
        let ids: Vec<&str> = list.iter().map(|item| item.progress.item_id.as_str()).collect();
        assert!(ids.contains(&"local:trailer"), "{ids:?}");
        assert!(ids.contains(&"local:movie-in-progress"));
        let listed_trailer = list.iter().find(|item| item.progress.item_id == "local:trailer").unwrap();
        assert_eq!(listed_trailer.progress.position_secs, 20.0);
        assert!(!listed_trailer.progress.watched);
        assert_eq!(listed_trailer.title.as_ref().unwrap().id, "local:trailer");
        // SQL column and JSON agree after the repair.
        assert!(store.continue_watching(10).unwrap().iter().any(|item| item.progress.item_id == "local:trailer"));

        // Legitimately finished short episode stays watched and out of Continue watching.
        let done = store.get_progress("local:episode-done").unwrap().unwrap();
        assert!(done.watched);
        assert!(!store.continue_watching(10).unwrap().iter().any(|item| item.progress.item_id == "local:episode-done"));
        // Long movie untouched.
        let long = store.get_progress("local:movie-in-progress").unwrap().unwrap();
        assert_eq!(long.position_secs, 3600.0);
        assert!(!long.watched);

        // Idempotent: second run checks 3 rows and rewrites none.
        assert_eq!(store.repair_watched_flags().unwrap(), (3, 0));
    }
}

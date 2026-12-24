//! SQLite persistence. One connection behind a mutex, WAL enabled, schema
//! migrations tracked by `PRAGMA user_version`.
//!
//! Nothing here knows about UI or playback. Rows are normalised just enough to
//! query (title/year/rating/continue-watching), with the full domain object
//! stored as JSON so adding a metadata field never needs a migration.

mod airing;
mod bookmarks;
mod catalog;
pub mod collections;
mod health;
mod library;
mod migrations;
mod progress;
mod settings;
mod subtitles;
mod watchlist;

pub use airing::{AiringSchedule, AiringTitleRow};
pub use catalog::{CatalogPage, ContinueWatchingItem};
pub use bookmarks::{Bookmark, NewBookmark, MAX_BOOKMARK_NOTE_CHARS, MAX_BOOKMARK_TIME_MS, MAX_BOOKMARKS_PER_TITLE};
pub use library::LibraryFile;
pub use watchlist::{PersonalRating, RatingPatch, WatchlistEntry};
pub use collections::{Collection, CollectionPatch, TagUsage, TitleTagRow};

#[cfg(test)]
pub(crate) mod tests_support {
    use sc_core::{Artwork, ExternalIds, LocalizedText, MediaKind, Title};

    pub fn sample_title(id: &str) -> Title {
        Title {
            id: id.into(),
            kind: MediaKind::Movie,
            title: LocalizedText::both("Тест", "Test"),
            original_title: None,
            year: Some(2024),
            end_year: None,
            rating: None,
            genres: Vec::new(),
            runtime_minutes: None,
            seasons_count: None,
            synopsis: None,
            directors: Vec::new(),
            cast: Vec::new(),
            artwork: Artwork::default(),
            external_ids: ExternalIds::default(),
        }
    }
}
pub use subtitles::CachedSubtitle;

use chrono::{DateTime, Utc};
use rusqlite::Connection;
use sc_core::{AppSettings, CoreError, SourceHealth, Title, WatchProgress};
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use thiserror::Error;

/// Guard returned by [`Store::conn`]; aliases the rusqlite connection handle so
/// sibling crates (sc-cli) need not depend on rusqlite directly.
pub type StoreConn<'a> = MutexGuard<'a, Connection>;

/// Reads one title using an already-held connection guard (for API modules
/// that need several reads inside one lock scope).
pub fn catalog_title(conn: &Connection, id: &str) -> Result<Option<Title>, StoreError> {
    catalog::get_title(conn, id)
}

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("database error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("stored JSON is corrupt: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid domain value: {0}")]
    Core(#[from] CoreError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid timestamp: {0}")]
    Time(#[from] chrono::ParseError),
    #[error("unsupported database schema version {found}, this build supports {supported}")]
    SchemaTooNew { found: i64, supported: i64 },
    /// A referenced catalog title does not exist (HTTP 404).
    #[error("not found: {0}")]
    NotFound(String),
    /// A domain value is outside its allowed range (HTTP 422).
    #[error("invalid value: {0}")]
    InvalidInput(String),
}

pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, StoreError> {
        let conn = Connection::open(path)?;
        Self::prepare(conn)
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        Self::prepare(conn)
    }

    fn prepare(mut conn: Connection) -> Result<Self, StoreError> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        // WAL is a no-op for :memory:, harmless.
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        // Same FNV-1a hash as `sc_core::stable_hash`, folded to a positive
        // 63-bit integer so `local:<hash>` source ids can be looked up in SQL
        // without loading the whole library index. Not persisted: registering
        // it per connection needs no schema migration.
        conn.create_scalar_function(
            "path_hash",
            1,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8
                | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let path: String = ctx.get(0)?;
                let mut hash = 0xcbf2_9ce4_8422_2325_u64;
                for byte in path.as_bytes() {
                    hash ^= u64::from(*byte);
                    hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
                }
                Ok((hash & 0x7fff_ffff_ffff_ffff) as i64)
            },
        )?;
        migrations::migrate(&mut conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>, StoreError> {
        self.conn
            .lock()
            .map_err(|_| StoreError::Io(std::io::Error::other("database mutex poisoned")))
    }

    pub fn schema_version(&self) -> Result<i64, StoreError> {
        let conn = self.lock()?;
        Ok(conn.pragma_query_value(None, "user_version", |row| row.get(0))?)
    }

    /// Locks the connection for a short read/write helper. Never call back
    /// into `Store` methods while holding the guard (the mutex is not reentrant).
    pub fn conn(&self) -> Result<StoreConn<'_>, StoreError> {
        self.lock()
    }

    pub fn load_settings(&self) -> Result<AppSettings, StoreError> {
        settings::load(&*self.lock()?)
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), StoreError> {
        settings::save(&*self.lock()?, settings)
    }

    // ---- time bookmarks (task-71) ------------------------------------------------

    /// Saves a bookmark for a catalog title. Unknown title → `NotFound`,
    /// invalid time/note → `InvalidInput`.
    pub fn add_bookmark(
        &self,
        title_id: &str,
        new: &NewBookmark,
        now: DateTime<Utc>,
    ) -> Result<Bookmark, StoreError> {
        bookmarks::add(&*self.lock()?, title_id, new, now)
    }

    /// All bookmarks of a title ordered by timeline position (`time_ms ASC, id ASC`).
    pub fn bookmarks_for_title(&self, title_id: &str) -> Result<Vec<Bookmark>, StoreError> {
        bookmarks::list(&*self.lock()?, title_id)
    }

    /// Deletes one bookmark of a title; `false` when it does not exist there.
    pub fn remove_bookmark(&self, title_id: &str, id: i64) -> Result<bool, StoreError> {
        bookmarks::remove(&*self.lock()?, title_id, id)
    }

    /// Loads, applies and saves settings while holding the connection lock, so
    /// two concurrent patches cannot overwrite each other's changes.
    pub fn patch_settings(&self, patch: sc_core::SettingsPatch) -> Result<AppSettings, StoreError> {
        let conn = self.lock()?;
        let mut settings = settings::load(&conn)?;
        settings.apply(patch)?;
        settings::save(&conn, &settings)?;
        Ok(settings)
    }

    pub fn upsert_title(&self, title: &Title) -> Result<(), StoreError> {
        catalog::upsert_title(&*self.lock()?, title)
    }

    pub fn get_title(&self, id: &str) -> Result<Option<Title>, StoreError> {
        catalog::get_title(&*self.lock()?, id)
    }

    pub fn list_titles(
        &self,
        query: &sc_core::CatalogQuery,
        limit: usize,
    ) -> Result<CatalogPage, StoreError> {
        catalog::list_titles(&*self.lock()?, query, limit)
    }

    pub fn list_all_titles(&self) -> Result<Vec<Title>, StoreError> {
        catalog::list_all_titles(&*self.lock()?)
    }

    pub fn delete_title(&self, id: &str) -> Result<bool, StoreError> {
        catalog::delete_title(&*self.lock()?, id)
    }

    pub fn upsert_episode(&self, episode: &sc_core::Episode) -> Result<(), StoreError> {
        catalog::upsert_episode(&*self.lock()?, episode)
    }

    pub fn list_episodes(&self, title_id: &str) -> Result<Vec<sc_core::Episode>, StoreError> {
        catalog::list_episodes(&*self.lock()?, title_id)
    }

    pub fn get_episode(&self, id: &str) -> Result<Option<sc_core::Episode>, StoreError> {
        catalog::get_episode(&*self.lock()?, id)
    }

    /// Returns `true` when the row is new, `false` when an existing row was updated.
    pub fn upsert_library_file(&self, file: &LibraryFile) -> Result<bool, StoreError> {
        library::upsert(&*self.lock()?, file)
    }

    pub fn list_library_files(&self) -> Result<Vec<LibraryFile>, StoreError> {
        library::list(&*self.lock()?)
    }

    /// Cheap `COUNT(*)` for health/bootstrap without loading every row.
    pub fn library_file_count(&self) -> Result<usize, StoreError> {
        library::count(&*self.lock()?)
    }

    /// Files explicitly linked to one title (`title_id = ?`), without loading
    /// the whole library index.
    pub fn library_files_for_title(&self, title_id: &str) -> Result<Vec<LibraryFile>, StoreError> {
        library::list_for_title(&*self.lock()?, title_id)
    }

    /// One library row by its exact stored path.
    pub fn get_library_file(&self, path: &str) -> Result<Option<LibraryFile>, StoreError> {
        library::get_by_path(&*self.lock()?, path)
    }

    /// `(title_id, added_at)` for all rows, in one query (recently-added sort).
    pub fn title_added_at(&self) -> Result<Vec<(String, String)>, StoreError> {
        catalog::title_added_at(&*self.lock()?)
    }

    /// Sets when a title was added (UTC). Used when restoring a catalog from
    /// a backup or seeding a library with known dates, so the "recently
    /// added" order is preserved instead of collapsing to the import moment.
    pub fn set_title_added_at(
        &self,
        title_id: &str,
        added_at: DateTime<Utc>,
    ) -> Result<bool, StoreError> {
        catalog::set_title_added_at(&*self.lock()?, title_id, added_at)
    }

    /// Resolves `local:<stable_hash(path)>` inside SQLite to the single row.
    pub fn find_library_file_by_source_id(
        &self,
        source_id: &str,
    ) -> Result<Option<LibraryFile>, StoreError> {
        library::find_by_source_id(&*self.lock()?, source_id)
    }

    pub fn remove_library_file(&self, path: &str) -> Result<bool, StoreError> {
        library::remove(&*self.lock()?, path)
    }

    pub fn save_progress(&self, progress: &WatchProgress) -> Result<(), StoreError> {
        progress::save(&*self.lock()?, progress)
    }

    pub fn get_progress(&self, item_id: &str) -> Result<Option<WatchProgress>, StoreError> {
        progress::get(&*self.lock()?, item_id)
    }

    pub fn continue_watching(&self, limit: usize) -> Result<Vec<ContinueWatchingItem>, StoreError> {
        progress::continue_watching(&*self.lock()?, limit)
    }

    /// Re-evaluates every stored `watched` flag with the current rules and
    /// repairs rows written by older builds (short videos marked watched from
    /// the first seconds). Returns `(checked, fixed)`; positions are preserved.
    pub fn repair_watched_flags(&self) -> Result<(usize, usize), StoreError> {
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let result = progress::repair_watched_flags(&tx)?;
        tx.commit()?;
        Ok(result)
    }

    /// Every progress row, most recently updated first.
    pub fn all_progress(&self) -> Result<Vec<WatchProgress>, StoreError> {
        progress::all(&*self.lock()?)
    }

    /// Deletes every progress row; returns how many were removed.
    pub fn clear_all_progress(&self) -> Result<usize, StoreError> {
        progress::clear_all(&*self.lock()?)
    }

    /// Removes favorite rows whose title no longer exists in the catalog and
    /// returns the remaining ids. Used after importing a backup whose titles
    /// are gone.
    pub fn prune_favorites(&self) -> Result<Vec<String>, StoreError> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM favorites WHERE title_id NOT IN (SELECT id FROM titles)",
            [],
        )?;
        let mut stmt = conn.prepare(
            "SELECT f.title_id FROM favorites f JOIN titles t ON t.id = f.title_id ORDER BY f.added_at ASC, f.title_id ASC",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// Cheap `COUNT(*)` of progress rows (health diagnostics).
    pub fn progress_count(&self) -> Result<usize, StoreError> {
        let conn = self.lock()?;
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM progress", [], |row| row.get(0))?;
        Ok(count.max(0) as usize)
    }

    pub fn clear_progress(&self, item_id: &str) -> Result<bool, StoreError> {
        progress::clear(&*self.lock()?, item_id)
    }

    pub fn series_progress(&self, title_id: &str) -> Result<Vec<WatchProgress>, StoreError> {
        progress::for_title(&*self.lock()?, title_id)
    }

    pub fn set_favorite(
        &self,
        title_id: &str,
        favorite: bool,
        now: DateTime<Utc>,
    ) -> Result<(), StoreError> {
        catalog::set_favorite(&*self.lock()?, title_id, favorite, now)
    }

    pub fn is_favorite(&self, title_id: &str) -> Result<bool, StoreError> {
        catalog::is_favorite(&*self.lock()?, title_id)
    }

    pub fn favorites(&self) -> Result<Vec<Title>, StoreError> {
        catalog::favorites(&*self.lock()?)
    }

    // ---- «Смотреть позже» и личные оценки (task-60, F1) -------------------

    // ---- Коллекции и теги (task-63, F4) ------------------------------------

    /// Restores collections from a backup (replace or merge by name).
    pub fn collections_restore(
        &self,
        incoming: &[collections::Collection],
        replace: bool,
        now: DateTime<Utc>,
    ) -> Result<(usize, usize), StoreError> {
        collections::restore_all(&*self.lock()?, incoming, replace, now)
    }

    /// Restores per-title tags from a backup (replace or merge).
    pub fn title_tags_restore(
        &self,
        rows: &[collections::TitleTagRow],
        replace: bool,
    ) -> Result<usize, StoreError> {
        collections::restore_title_tags(&*self.lock()?, rows, replace)
    }

    /// Title ids carrying the given tag (normalized before lookup).
    pub fn title_ids_by_tag(&self, tag: &str) -> Result<Vec<String>, StoreError> {
        collections::title_ids_by_tag(&*self.lock()?, tag)
    }

    /// Every watchlist row, most recently added first (`added_at DESC`).
    pub fn watchlist(&self) -> Result<Vec<WatchlistEntry>, StoreError> {
        watchlist::list(&*self.lock()?)
    }

    /// Idempotently adds a title to «Смотреть позже»; unknown titles are
    /// rejected with [`StoreError::NotFound`]. A repeated add keeps the
    /// original `added_at`.
    pub fn add_to_watchlist(
        &self,
        title_id: &str,
        now: DateTime<Utc>,
    ) -> Result<WatchlistEntry, StoreError> {
        watchlist::add(&*self.lock()?, title_id, now)
    }

    /// Removes a title from «Смотреть позже»; `true` when a row was removed.
    pub fn remove_from_watchlist(&self, title_id: &str) -> Result<bool, StoreError> {
        watchlist::remove(&*self.lock()?, title_id)
    }

    /// Restores watchlist rows (backup import). `replace` clears first.
    /// Returns how many rows were written.
    pub fn restore_watchlist(
        &self,
        entries: &[WatchlistEntry],
        replace: bool,
    ) -> Result<usize, StoreError> {
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let count = watchlist::restore(&tx, entries, replace)?;
        tx.commit()?;
        Ok(count)
    }

    /// Every personal rating row, most recently updated first.
    pub fn personal_ratings(&self) -> Result<Vec<PersonalRating>, StoreError> {
        watchlist::ratings(&*self.lock()?)
    }

    /// One title's personal state, `None` when it was never set.
    pub fn personal_rating(&self, title_id: &str) -> Result<Option<PersonalRating>, StoreError> {
        watchlist::rating(&*self.lock()?, title_id)
    }

    /// Creates or partially updates «Смотрел / Оценка» for one title.
    /// Unknown title → [`StoreError::NotFound`]; rating outside 1..=10 →
    /// [`StoreError::InvalidInput`]; identical values are a no-op.
    pub fn set_personal_rating(
        &self,
        title_id: &str,
        patch: RatingPatch,
        now: DateTime<Utc>,
    ) -> Result<PersonalRating, StoreError> {
        watchlist::set_rating(&*self.lock()?, title_id, patch, now)
    }

    /// Forgets one title's personal state; `true` when a row was removed.
    pub fn remove_personal_rating(&self, title_id: &str) -> Result<bool, StoreError> {
        watchlist::remove_rating(&*self.lock()?, title_id)
    }

    /// Restores personal rating rows (backup import) in one transaction.
    pub fn restore_personal_ratings(
        &self,
        entries: &[PersonalRating],
        replace: bool,
    ) -> Result<usize, StoreError> {
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let count = watchlist::restore_ratings(&tx, entries, replace)?;
        tx.commit()?;
        Ok(count)
    }

    /// Drops watchlist/rating rows whose title no longer exists in the
    /// catalog. Explicit maintenance only (never called automatically).
    /// Returns `(watchlist_removed, ratings_removed)`.
    pub fn prune_personal_data(&self) -> Result<(usize, usize), StoreError> {
        let conn = self.lock()?;
        let watchlist = conn.execute(
            "DELETE FROM watchlist WHERE title_id NOT IN (SELECT id FROM titles)",
            [],
        )?;
        let ratings = conn.execute(
            "DELETE FROM personal_rating WHERE title_id NOT IN (SELECT id FROM titles)",
            [],
        )?;
        Ok((watchlist, ratings))
    }

    pub fn record_search(
        &self,
        query: &str,
        hits: usize,
        now: DateTime<Utc>,
    ) -> Result<(), StoreError> {
        catalog::record_search(&*self.lock()?, query, hits, now)
    }

    pub fn recent_searches(&self, limit: usize) -> Result<Vec<String>, StoreError> {
        catalog::recent_searches(&*self.lock()?, limit)
    }

    pub fn clear_search_history(&self) -> Result<(), StoreError> {
        catalog::clear_search_history(&*self.lock()?)
    }

    pub fn save_source_health(&self, health: &SourceHealth) -> Result<(), StoreError> {
        health::save(&*self.lock()?, health)
    }

    pub fn get_source_health(&self, source_id: &str) -> Result<Option<SourceHealth>, StoreError> {
        health::get(&*self.lock()?, source_id)
    }

    pub fn list_source_health(&self) -> Result<Vec<SourceHealth>, StoreError> {
        health::list(&*self.lock()?)
    }

    pub fn put_subtitle(&self, cached: &CachedSubtitle) -> Result<(), StoreError> {
        subtitles::put(&*self.lock()?, cached)
    }

    pub fn get_subtitle(&self, content_hash: &str) -> Result<Option<CachedSubtitle>, StoreError> {
        subtitles::get(&*self.lock()?, content_hash)
    }

    pub fn touch_subtitle(&self, content_hash: &str, now: DateTime<Utc>) -> Result<(), StoreError> {
        subtitles::touch(&*self.lock()?, content_hash, now)
    }

    pub fn subtitles_for_title(&self, title_id: &str) -> Result<Vec<CachedSubtitle>, StoreError> {
        subtitles::for_title(&*self.lock()?, title_id)
    }

    pub fn prune_subtitles_before(&self, cutoff: DateTime<Utc>) -> Result<usize, StoreError> {
        subtitles::prune(&*self.lock()?, cutoff)
    }

    pub fn subtitle_cache_size(&self) -> Result<u64, StoreError> {
        subtitles::cache_size(&*self.lock()?)
    }
}

pub(crate) fn to_rfc3339(ts: DateTime<Utc>) -> String {
    ts.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub(crate) fn from_rfc3339(raw: &str) -> Result<DateTime<Utc>, StoreError> {
    Ok(DateTime::parse_from_rfc3339(raw)?.with_timezone(&Utc))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use sc_core::{
        Artwork, ExternalIds, Language, LocalizedText, MediaKind, SettingsPatch, SubtitleSize,
        Title, WatchProgress,
    };

    fn title(id: &str) -> Title {
        Title {
            id: id.into(),
            kind: MediaKind::Movie,
            title: LocalizedText::both("Тест", "Test"),
            original_title: None,
            year: Some(2024),
            end_year: None,
            rating: None,
            genres: Vec::new(),
            runtime_minutes: None,
            seasons_count: None,
            synopsis: None,
            directors: Vec::new(),
            cast: Vec::new(),
            artwork: Artwork::default(),
            external_ids: ExternalIds::default(),
        }
    }

    #[test]
    fn settings_patch_preserves_unspecified_fields_and_rejects_invalid_values() {
        let store = Store::open_in_memory().unwrap();
        let updated = store
            .patch_settings(SettingsPatch {
                language: Some(Language::En),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(updated.language, Language::En);
        assert_eq!(updated.theme, "premiere");

        let error = store
            .patch_settings(SettingsPatch {
                language: Some(Language::Ru),
                theme: Some("Not A Token".into()),
                ..Default::default()
            })
            .unwrap_err();
        assert!(matches!(error, StoreError::Core(_)));
        assert_eq!(store.load_settings().unwrap(), updated);

        let updated = store
            .patch_settings(SettingsPatch {
                subtitle_size: Some(SubtitleSize::Large),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(updated.language, Language::En);
        assert_eq!(updated.subtitle_size, SubtitleSize::Large);
    }

    #[test]
    fn concurrent_settings_patches_keep_both_changes() {
        let store = std::sync::Arc::new(Store::open_in_memory().unwrap());
        let first = {
            let store = std::sync::Arc::clone(&store);
            std::thread::spawn(move || {
                store.patch_settings(SettingsPatch {
                    language: Some(Language::En),
                    ..Default::default()
                })
            })
        };
        let second = {
            let store = std::sync::Arc::clone(&store);
            std::thread::spawn(move || {
                store.patch_settings(SettingsPatch {
                    subtitles_enabled: Some(true),
                    ..Default::default()
                })
            })
        };
        first.join().unwrap().unwrap();
        second.join().unwrap().unwrap();
        let settings = store.load_settings().unwrap();
        assert_eq!(settings.language, Language::En);
        assert!(settings.subtitles_enabled);
    }

    #[test]
    fn continue_watching_skips_progress_without_a_title_row() {
        let store = Store::open_in_memory().unwrap();
        store.upsert_title(&title("t1")).unwrap();
        let now = Utc::now();
        let mut valid = WatchProgress::new("t1", "t1");
        valid.record(70.0, 1000.0, now).unwrap();
        store.save_progress(&valid).unwrap();
        let mut orphan = WatchProgress::new("gone", "missing");
        orphan
            .record(70.0, 1000.0, now + chrono::Duration::seconds(1))
            .unwrap();
        store.save_progress(&orphan).unwrap();

        let items = store.continue_watching(10).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].progress.item_id, "t1");
        assert_eq!(
            items[0].title.as_ref().map(|title| title.id.as_str()),
            Some("t1")
        );
    }
}

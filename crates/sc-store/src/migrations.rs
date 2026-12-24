use crate::StoreError;
use rusqlite::Connection;

const SUPPORTED_VERSION: i64 = 5;

pub(crate) const V1: &str = r#"
CREATE TABLE settings (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    data        TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE titles (
    id             TEXT PRIMARY KEY,
    kind           TEXT NOT NULL,
    title_ru       TEXT,
    title_en       TEXT,
    original_title TEXT,
    year           INTEGER,
    rating         REAL,
    search_text    TEXT NOT NULL,
    genres_text    TEXT NOT NULL,
    added_at       TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    data           TEXT NOT NULL
);
CREATE INDEX idx_titles_kind ON titles(kind);
CREATE INDEX idx_titles_year ON titles(year);
CREATE INDEX idx_titles_rating ON titles(rating);

CREATE TABLE episodes (
    id          TEXT PRIMARY KEY,
    title_id    TEXT NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
    season      INTEGER NOT NULL CHECK (season >= 0),
    episode     INTEGER NOT NULL CHECK (episode >= 1),
    title_ru    TEXT,
    title_en    TEXT,
    air_date    TEXT,
    data        TEXT NOT NULL,
    UNIQUE (title_id, season, episode)
);
CREATE INDEX idx_episodes_title ON episodes(title_id, season, episode);

CREATE TABLE library_files (
    path        TEXT PRIMARY KEY,
    title_id    TEXT REFERENCES titles(id) ON DELETE SET NULL,
    kind        TEXT NOT NULL,
    size_bytes  INTEGER NOT NULL,
    added_at    TEXT NOT NULL,
    checked_at  TEXT NOT NULL
);

CREATE TABLE favorites (
    title_id   TEXT PRIMARY KEY REFERENCES titles(id) ON DELETE CASCADE,
    added_at   TEXT NOT NULL
);

CREATE TABLE progress (
    item_id            TEXT PRIMARY KEY,
    title_id           TEXT NOT NULL,
    episode_id         TEXT,
    season             INTEGER,
    episode            INTEGER,
    position_secs      REAL NOT NULL,
    duration_secs      REAL NOT NULL,
    watched            INTEGER NOT NULL,
    updated_at         TEXT NOT NULL,
    data               TEXT NOT NULL
);
CREATE INDEX idx_progress_updated ON progress(updated_at DESC);
CREATE INDEX idx_progress_title ON progress(title_id);
CREATE INDEX idx_progress_resume ON progress(watched, position_secs, updated_at DESC);

CREATE TABLE search_history (
    query       TEXT PRIMARY KEY,
    searched_at TEXT NOT NULL,
    hits        INTEGER NOT NULL
);

CREATE TABLE source_health (
    source_id  TEXT PRIMARY KEY,
    data       TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE subtitle_cache (
    content_hash  TEXT PRIMARY KEY,
    title_id      TEXT,
    language      TEXT NOT NULL,
    format        TEXT NOT NULL,
    provider      TEXT NOT NULL,
    license       TEXT,
    attribution   TEXT,
    path          TEXT NOT NULL,
    size_bytes    INTEGER NOT NULL,
    created_at    TEXT NOT NULL,
    last_used_at  TEXT NOT NULL
);
CREATE INDEX idx_subtitle_title ON subtitle_cache(title_id);
CREATE INDEX idx_subtitle_used ON subtitle_cache(last_used_at);
"#;

/// v2 (task-60, F1): «Смотреть позже» + личные «Смотрел / Оценка 1–10».
///
/// Purely additive and idempotent (`IF NOT EXISTS`): v1 databases — including
/// the live library — are upgraded in place without touching existing tables,
/// and running the batch on an already-migrated database is a no-op.
///
/// `title_id` is a soft reference on purpose: post-sync cleanup of dangling
/// rows is explicit (see `Store::prune_personal_data`), so a title that is
/// temporarily missing from the catalog never silently loses the user's own
/// plans and verdicts during a rescan or backup restore.
pub(crate) const V2: &str = r#"
CREATE TABLE IF NOT EXISTS watchlist (
    title_id   TEXT PRIMARY KEY,
    added_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watchlist_added ON watchlist(added_at DESC);

CREATE TABLE IF NOT EXISTS personal_rating (
    title_id    TEXT PRIMARY KEY,
    rating      INTEGER NULL CHECK (rating IS NULL OR rating BETWEEN 1 AND 10),
    watched     INTEGER NOT NULL DEFAULT 0 CHECK (watched IN (0, 1)),
    updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_personal_rating_updated ON personal_rating(updated_at DESC);
"#;

/// v3 (task-63/64, F4/F5): пользовательские коллекции, их состав и произвольные
/// теги. Purely additive and idempotent (`IF NOT EXISTS`): v1/v2 databases are
/// upgraded in place; existing tables are untouched.
///
/// `collection_items.title_id` is a soft reference to `titles.id` (a rescanned
/// catalog must not silently drop a curated list entry), while deleting a
/// collection cascades to its items. Tag names are stored normalized
/// (trim + lowercase) and are unique.
pub(crate) const V3: &str = r#"
CREATE TABLE IF NOT EXISTS collections (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    description TEXT,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collection_items (
    collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    title_id      TEXT NOT NULL,
    added_at      TEXT NOT NULL,
    PRIMARY KEY (collection_id, title_id)
);
CREATE INDEX IF NOT EXISTS idx_collection_items_title ON collection_items(title_id);

CREATE TABLE IF NOT EXISTS tags (
    id    INTEGER PRIMARY KEY AUTOINCREMENT,
    name  TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS title_tags (
    title_id TEXT NOT NULL,
    tag_id   INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (title_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_title_tags_tag ON title_tags(tag_id);
"#;

/// v4 (task-71, R14): закладки времени в плеере (bookmarks).
///
/// Purely additive and idempotent (`IF NOT EXISTS`): v1/v2/v3 databases are
/// upgraded in place without touching existing tables. `title_id` is validated
/// by the store on insert; rows are removed explicitly (DELETE …/{id} or with
/// the title through `ON DELETE CASCADE`), so a rescan never drops them silently.
/// `source_id` and `episode_id` are optional soft references to the file/episode
/// the time position belongs to, `time_ms` is the offset from the start in ms.
pub(crate) const V4: &str = r#"
CREATE TABLE IF NOT EXISTS bookmarks (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    title_id    TEXT NOT NULL REFERENCES titles(id) ON DELETE CASCADE,
    source_id   TEXT,
    episode_id  TEXT,
    time_ms     INTEGER NOT NULL CHECK (time_ms >= 0),
    note        TEXT,
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_title ON bookmarks(title_id, time_ms, id);
"#;

/// v4 → v5 (task-65): release schedule cache for series — TMDB `on_the_air` /
/// `next_episode_to_air` plus the announced future episodes. One row per title,
/// full payload as JSON in `data`; `checked_at` throttles automatic refreshes.
pub(crate) const V5: &str = r#"
CREATE TABLE IF NOT EXISTS airing_schedule (
    title_id    TEXT PRIMARY KEY REFERENCES titles(id) ON DELETE CASCADE,
    status      TEXT,
    on_the_air  INTEGER NOT NULL DEFAULT 0,
    next_air    TEXT,
    updated_at  TEXT NOT NULL,
    checked_at  TEXT NOT NULL,
    data        TEXT NOT NULL
);
"#;

pub fn migrate(conn: &mut Connection) -> Result<(), StoreError> {
    let current: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if current > SUPPORTED_VERSION {
        return Err(StoreError::SchemaTooNew {
            found: current,
            supported: SUPPORTED_VERSION,
        });
    }
    if current < 1 {
        let tx = conn.transaction()?;
        tx.execute_batch(V1)?;
        tx.pragma_update(None, "user_version", 1)?;
        tx.commit()?;
    }
    // v1 → v2. The batch is also safe to re-run; the version bump and the
    // DDL share one transaction, so a crash leaves either the old version
    // with partially created tables (re-created on next start thanks to
    // IF NOT EXISTS) or the new version with all of them.
    if current < 2 {
        let tx = conn.transaction()?;
        tx.execute_batch(V2)?;
        tx.pragma_update(None, "user_version", 2)?;
        tx.commit()?;
    }
    // v2 → v3 (task-63): collections + tags. Same transactional, re-runnable
    // pattern as above.
    if current < 3 {
        let tx = conn.transaction()?;
        tx.execute_batch(V3)?;
        tx.pragma_update(None, "user_version", 3)?;
        tx.commit()?;
    }
    // v3 → v4 (task-71): time bookmarks. Same transactional, re-runnable pattern.
    // Only run when the database is still on an older version; a database that
    // already reports v4 keeps its rows even if a future batch is prepended.
    if current < 4 {
        let tx = conn.transaction()?;
        tx.execute_batch(V4)?;
        tx.pragma_update(None, "user_version", 4)?;
        tx.commit()?;
    }
    // v4 → v5 (task-65): series airing schedule cache. Additive, idempotent.
    if current < 5 {
        let tx = conn.transaction()?;
        tx.execute_batch(V5)?;
        tx.pragma_update(None, "user_version", 5)?;
        tx.commit()?;
    }
    Ok(())
}

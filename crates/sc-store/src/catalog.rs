use crate::{from_rfc3339, to_rfc3339, StoreError};
use chrono::{DateTime, Utc};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use sc_core::{CatalogQuery, CatalogSort, Episode, MediaKind, Title, WatchProgress};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq)]
pub struct CatalogPage {
    pub items: Vec<Title>,
    pub total: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContinueWatchingItem {
    pub progress: WatchProgress,
    pub title: Option<Title>,
    pub episode: Option<Episode>,
}

fn escape_like(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

fn search_text(title: &Title) -> String {
    let mut parts = vec![
        title.title.ru.clone().unwrap_or_default(),
        title.title.en.clone().unwrap_or_default(),
        title.original_title.clone().unwrap_or_default(),
    ];
    parts.extend(
        title
            .genres
            .iter()
            .flat_map(|g| [g.name.ru.clone(), g.name.en.clone()])
            .flatten(),
    );
    parts
        .into_iter()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn genres_text(title: &Title) -> String {
    title
        .genres
        .iter()
        .flat_map(|g| [g.name.ru.clone(), g.name.en.clone()])
        .flatten()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("|")
}

pub(crate) fn upsert_title(conn: &Connection, title: &Title) -> Result<(), StoreError> {
    title.validate()?;
    let now = to_rfc3339(Utc::now());
    let data = serde_json::to_string(title)?;
    let rating = title.rating.map(|r| r.value() as f64);
    conn.execute(
        r#"
        INSERT INTO titles (id, kind, title_ru, title_en, original_title, year, rating,
                            search_text, genres_text, added_at, updated_at, data)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11)
        ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            title_ru = excluded.title_ru,
            title_en = excluded.title_en,
            original_title = excluded.original_title,
            year = excluded.year,
            rating = excluded.rating,
            search_text = excluded.search_text,
            genres_text = excluded.genres_text,
            updated_at = excluded.updated_at,
            data = excluded.data
        "#,
        params![
            title.id,
            title.kind.as_str(),
            title.title.ru,
            title.title.en,
            title.original_title,
            title.year,
            rating,
            search_text(title),
            genres_text(title),
            now,
            data,
        ],
    )?;
    Ok(())
}

pub(crate) fn get_title(conn: &Connection, id: &str) -> Result<Option<Title>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT data FROM titles WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(StoreError::from))
        .transpose()
}

pub(crate) fn list_titles(
    conn: &Connection,
    query: &CatalogQuery,
    limit: usize,
) -> Result<CatalogPage, StoreError> {
    let query = query.clone().normalized();
    let limit = limit.clamp(1, 500);
    let mut clauses: Vec<String> = Vec::new();
    let mut values: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(text) = &query.text {
        clauses.push("(search_text LIKE ? ESCAPE '\\' OR genres_text LIKE ? ESCAPE '\\')".into());
        let pattern = format!("%{}%", escape_like(text));
        values.push(pattern.clone().into());
        values.push(pattern.into());
    }
    if let Some(kind) = query.kind {
        clauses.push("kind = ?".into());
        values.push(kind.as_str().to_string().into());
    }
    if let Some(genre) = &query.genre {
        // `genres_text` is a "|"-joined list of trimmed lowercase names.
        // Matching whole tokens (padded with the separator) keeps "драма"
        // from also selecting "мелодрама" or "драмеди".
        let needle = format!("|{}|", genre.replace('|', ""));
        clauses.push("('|' || genres_text || '|') LIKE ? ESCAPE '\\'".into());
        values.push(format!("%{}%", escape_like(&needle)).into());
    }
    if let Some(year) = query.year_from {
        clauses.push("year >= ?".into());
        values.push((year as i64).into());
    }
    if let Some(year) = query.year_to {
        clauses.push("year <= ?".into());
        values.push((year as i64).into());
    }
    if let Some(rating) = query.min_rating {
        clauses.push("rating >= ?".into());
        values.push((rating as f64).into());
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };

    let total: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM titles{where_sql}"),
        params_from_iter(values.iter()),
        |row| row.get(0),
    )?;

    // SQL orders everything that SQLite can order correctly (ratings, years,
    // recently added). TitleAsc is finished in Rust: SQLite's NOCASE folds
    // only ASCII, so Cyrillic would otherwise come out in code-point order.
    let order = match query.sort {
        CatalogSort::RatingDesc => "rating IS NULL, rating DESC, NULLIF(title_ru, '') COLLATE NOCASE ASC, id ASC",
        CatalogSort::YearDesc => "year IS NULL, year DESC, rating IS NULL, rating DESC, id ASC",
        CatalogSort::YearAsc => "year IS NULL, year ASC, rating IS NULL, rating DESC, id ASC",
        // Deterministic scan order; the real (ё-aware) alphabetical order is
        // applied below in Rust.
        CatalogSort::TitleAsc => "id ASC",
        // RFC3339 UTC timestamps written by to_rfc3339 sort lexicographically.
        CatalogSort::AddedDesc => "added_at DESC, rating IS NULL, rating DESC, id ASC",
    };
    let title_sort = query.sort == CatalogSort::TitleAsc;
    let sql = format!("SELECT data FROM titles{where_sql} ORDER BY {order}");
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(values.iter()), |row| {
        row.get::<_, String>(0)
    })?;
    let mut items = Vec::new();
    for row in rows {
        items.push(serde_json::from_str::<Title>(&row?)?);
    }
    if title_sort {
        items.sort_by(|left, right| {
            sc_core::compare_title_names(&display_name(left), &display_name(right))
                .then_with(|| left.year.cmp(&right.year))
                .then_with(|| left.id.cmp(&right.id))
        });
    }
    items.truncate(limit);
    Ok(CatalogPage {
        items,
        total: total as usize,
    })
}

/// Name shown to the user for alphabetical sorting: Russian title first, then
/// English, then the original title.
pub fn display_name(title: &Title) -> String {
    [
        title.title.ru.as_deref(),
        title.title.en.as_deref(),
        title.original_title.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::trim)
    .find(|name| !name.is_empty())
    .unwrap_or(&title.id)
    .to_owned()
}

pub(crate) fn delete_title(conn: &Connection, id: &str) -> Result<bool, StoreError> {
    Ok(conn.execute("DELETE FROM titles WHERE id = ?1", params![id])? > 0)
}

pub(crate) fn upsert_episode(conn: &Connection, episode: &Episode) -> Result<(), StoreError> {
    episode.validate()?;
    let data = serde_json::to_string(episode)?;
    conn.execute(
        r#"
        INSERT INTO episodes (id, title_id, season, episode, title_ru, title_en, air_date, data)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        ON CONFLICT(id) DO UPDATE SET
            title_id = excluded.title_id,
            season = excluded.season,
            episode = excluded.episode,
            title_ru = excluded.title_ru,
            title_en = excluded.title_en,
            air_date = excluded.air_date,
            data = excluded.data
        "#,
        params![
            episode.id,
            episode.title_id,
            episode.season,
            episode.episode,
            episode.title.ru,
            episode.title.en,
            episode.air_date,
            data,
        ],
    )?;
    Ok(())
}

pub(crate) fn list_episodes(conn: &Connection, title_id: &str) -> Result<Vec<Episode>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT data FROM episodes WHERE title_id = ?1 ORDER BY season ASC, episode ASC",
    )?;
    let rows = stmt.query_map(params![title_id], |row| row.get::<_, String>(0))?;
    let mut items = Vec::new();
    for row in rows {
        items.push(serde_json::from_str(&row?)?);
    }
    Ok(items)
}

pub(crate) fn get_episode(conn: &Connection, id: &str) -> Result<Option<Episode>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT data FROM episodes WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(StoreError::from))
        .transpose()
}

pub(crate) fn set_favorite(
    conn: &Connection,
    title_id: &str,
    favorite: bool,
    now: DateTime<Utc>,
) -> Result<(), StoreError> {
    if favorite {
        conn.execute(
            "INSERT INTO favorites (title_id, added_at) VALUES (?1, ?2)
             ON CONFLICT(title_id) DO NOTHING",
            params![title_id, to_rfc3339(now)],
        )?;
    } else {
        conn.execute(
            "DELETE FROM favorites WHERE title_id = ?1",
            params![title_id],
        )?;
    }
    Ok(())
}

pub(crate) fn is_favorite(conn: &Connection, title_id: &str) -> Result<bool, StoreError> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM favorites WHERE title_id = ?1",
        params![title_id],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

pub(crate) fn favorites(conn: &Connection) -> Result<Vec<Title>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT t.data FROM favorites f JOIN titles t ON t.id = f.title_id
         ORDER BY f.added_at DESC",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut items = Vec::new();
    for row in rows {
        items.push(serde_json::from_str(&row?)?);
    }
    Ok(items)
}

pub(crate) fn record_search(
    conn: &Connection,
    query: &str,
    hits: usize,
    now: DateTime<Utc>,
) -> Result<(), StoreError> {
    let query = query.trim().to_lowercase();
    if query.is_empty() || query.len() > 120 {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO search_history (query, searched_at, hits) VALUES (?1, ?2, ?3)
         ON CONFLICT(query) DO UPDATE SET searched_at = excluded.searched_at, hits = excluded.hits",
        params![query, to_rfc3339(now), hits as i64],
    )?;
    // Keep the list small; the UI only shows six chips.
    conn.execute(
        "DELETE FROM search_history WHERE query NOT IN
         (SELECT query FROM search_history ORDER BY searched_at DESC LIMIT 50)",
        [],
    )?;
    Ok(())
}

pub(crate) fn recent_searches(conn: &Connection, limit: usize) -> Result<Vec<String>, StoreError> {
    let limit = limit.clamp(1, 50);
    let mut stmt = conn.prepare(&format!(
        "SELECT query FROM search_history ORDER BY searched_at DESC LIMIT {limit}"
    ))?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub(crate) fn clear_search_history(conn: &Connection) -> Result<(), StoreError> {
    conn.execute("DELETE FROM search_history", [])?;
    Ok(())
}

/// `(title_id, added_at)` for every row, in one query. Used only by the
/// "recently added" catalog sort, which needs the timestamp that is not part
/// of the `Title` JSON.
pub(crate) fn title_added_at(conn: &Connection) -> Result<Vec<(String, String)>, StoreError> {
    let mut stmt = conn.prepare("SELECT id, added_at FROM titles")?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Rewrites `added_at` of one title; returns whether the row exists.
pub(crate) fn set_title_added_at(
    conn: &Connection,
    title_id: &str,
    added_at: DateTime<Utc>,
) -> Result<bool, StoreError> {
    let changed = conn.execute(
        "UPDATE titles SET added_at = ?1 WHERE id = ?2",
        params![crate::to_rfc3339(added_at), title_id],
    )?;
    Ok(changed > 0)
}

/// Every stored title, independent of any catalog paging. Used by local
/// recommendation scoring, which must never reach for remote providers.
pub(crate) fn list_all_titles(conn: &Connection) -> Result<Vec<Title>, StoreError> {
    let mut stmt = conn.prepare("SELECT data FROM titles ORDER BY id")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut titles = Vec::new();
    for row in rows {
        titles.push(serde_json::from_str(&row?)?);
    }
    Ok(titles)
}

#[allow(dead_code)]
fn _kind_matches(kind: MediaKind) -> &'static str {
    kind.as_str()
}

#[allow(dead_code)]
fn _timestamp(raw: &str) -> Result<DateTime<Utc>, StoreError> {
    from_rfc3339(raw)
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests_support::sample_title;
    use sc_core::{Genre, Rating};

    fn title(id: &str, ru: &str, year: u16, rating: f32, genres: &[&str]) -> Title {
        let mut t = sample_title(id);
        t.title.ru = Some(ru.into());
        t.title.en = Some(id.into());
        t.year = Some(year);
        t.rating = Some(Rating::new(rating).unwrap());
        t.genres = genres
            .iter()
            .map(|g| Genre {
                name: sc_core::LocalizedText::both(g.to_lowercase(), g.to_lowercase()),
            })
            .collect();
        t
    }

    fn seeded(conn: &Connection) {
        for (id, ru, year, rating, genres, added) in [
            ("a", "Яблоко", 2001, 7.0, &["Драма"][..], "2026-01-01T00:00:00.000Z"),
            ("b", "Арбуз", 2010, 8.5, &["Драма", "Комедия"][..], "2026-03-01T00:00:00.000Z"),
            ("c", "Ёлка", 1999, 6.0, &["Мелодрама"][..], "2026-02-01T00:00:00.000Z"),
            ("d", "Ель", 1999, 9.0, &["Драма"][..], "2026-02-01T00:00:00.000Z"),
            ("e", "Жук", 2020, 5.0, &["Драмеди"][..], "2025-12-01T00:00:00.000Z"),
        ] {
            let t = title(id, ru, year, rating, genres);
            conn.execute(
                "INSERT INTO titles (id, kind, title_ru, title_en, original_title, year, rating, search_text, genres_text, added_at, updated_at, data) VALUES (?1,'movie',?2,?1,NULL,?3,?4,?5,?6,?7,?7,?8)",
                params![id, t.title.ru, year, rating as f64, format!("{ru} {id}"), t.genres.iter().map(|g| g.name.en.clone().unwrap()).collect::<Vec<_>>().join("|"), added, serde_json::to_string(&t).unwrap()],
            )
            .unwrap();
        }
    }

    fn ids(conn: &Connection, query: CatalogQuery) -> Vec<String> {
        list_titles(conn, &query, 50).unwrap().items.into_iter().map(|t| t.id).collect()
    }

    #[test]
    fn genre_filter_matches_whole_tokens_only() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::migrations::migrate(&mut conn).unwrap();
        seeded(&conn);
        assert_eq!(ids(&conn, CatalogQuery { genre: Some("драма".into()), ..Default::default() }), vec!["d", "b", "a"]);
        assert_eq!(ids(&conn, CatalogQuery { genre: Some("Мелодрама".into()), ..Default::default() }), vec!["c"]);
        assert_eq!(ids(&conn, CatalogQuery { genre: Some("драмеди".into()), ..Default::default() }), vec!["e"]);
        assert!(ids(&conn, CatalogQuery { genre: Some("дра".into()), ..Default::default() }).is_empty());
        assert_eq!(ids(&conn, CatalogQuery { genre: Some("комедия".into()), ..Default::default() }), vec!["b"]);
    }

    #[test]
    fn year_rating_and_sort_options_apply_together() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::migrations::migrate(&mut conn).unwrap();
        seeded(&conn);
        let query = |sort| CatalogQuery { year_from: Some(1999), year_to: Some(2010), min_rating: Some(6.0), sort, ..Default::default() };
        assert_eq!(ids(&conn, query(CatalogSort::RatingDesc)), vec!["d", "b", "a", "c"]);
        // Equal years fall back to rating, then id.
        assert_eq!(ids(&conn, query(CatalogSort::YearDesc)), vec!["b", "a", "d", "c"]);
        assert_eq!(ids(&conn, query(CatalogSort::YearAsc)), vec!["d", "c", "a", "b"]);
        // AddedDesc: newest first (Арбуз 2026-03, then Ель/Ёлка from 2026-02 ordered by
        // rating — Ель 9.0 before Ёлка 6.0 — then Яблоко 2026-01).
        assert_eq!(ids(&conn, query(CatalogSort::AddedDesc)), vec!["b", "d", "c", "a"]);
        assert_eq!(ids(&conn, query(CatalogSort::TitleAsc)), vec!["b", "d", "c", "a"]);
        // no filter: all five in title order: Арбуз, Ель, Ёлка, Жук, Яблоко
        assert_eq!(ids(&conn, CatalogQuery { sort: CatalogSort::TitleAsc, ..Default::default() }), vec!["b", "d", "c", "e", "a"]);
        let added: std::collections::HashMap<_, _> = title_added_at(&conn).unwrap().into_iter().collect();
        assert_eq!(added.get("b").map(String::as_str), Some("2026-03-01T00:00:00.000Z"));
        assert_eq!(added.len(), 5);
    }
}

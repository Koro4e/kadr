use crate::{to_rfc3339, StoreError};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

/// Index row for a downloaded subtitle. The file itself lives in the user's
/// cache directory; only metadata is stored here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedSubtitle {
    pub content_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_id: Option<String>,
    pub language: String,
    pub format: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attribution: Option<String>,
    pub path: String,
    pub size_bytes: u64,
    pub created_at: DateTime<Utc>,
    pub last_used_at: DateTime<Utc>,
}

pub(crate) fn put(conn: &Connection, cached: &CachedSubtitle) -> Result<(), StoreError> {
    if cached.content_hash.len() < 8 || cached.path.trim().is_empty() {
        return Err(StoreError::Io(std::io::Error::other(
            "subtitle cache row needs a content hash and path",
        )));
    }
    conn.execute(
        r#"
        INSERT INTO subtitle_cache (content_hash, title_id, language, format, provider,
                                   license, attribution, path, size_bytes, created_at, last_used_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
        ON CONFLICT(content_hash) DO UPDATE SET
            title_id = excluded.title_id,
            language = excluded.language,
            format = excluded.format,
            provider = excluded.provider,
            license = excluded.license,
            attribution = excluded.attribution,
            path = excluded.path,
            size_bytes = excluded.size_bytes,
            last_used_at = excluded.last_used_at
        "#,
        params![
            cached.content_hash,
            cached.title_id,
            cached.language,
            cached.format,
            cached.provider,
            cached.license,
            cached.attribution,
            cached.path,
            cached.size_bytes as i64,
            to_rfc3339(cached.created_at),
            to_rfc3339(cached.last_used_at),
        ],
    )?;
    Ok(())
}

type SubtitleRow = (
    String,
    Option<String>,
    String,
    String,
    String,
    Option<String>,
    Option<String>,
    String,
    i64,
    String,
    String,
);

fn map_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SubtitleRow> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        row.get(7)?,
        row.get(8)?,
        row.get(9)?,
        row.get(10)?,
    ))
}

fn from_row(row: SubtitleRow) -> Result<CachedSubtitle, StoreError> {
    Ok(CachedSubtitle {
        content_hash: row.0,
        title_id: row.1,
        language: row.2,
        format: row.3,
        provider: row.4,
        license: row.5,
        attribution: row.6,
        path: row.7,
        size_bytes: row.8.max(0) as u64,
        created_at: crate::from_rfc3339(&row.9)?,
        last_used_at: crate::from_rfc3339(&row.10)?,
    })
}

const COLUMNS: &str = "content_hash, title_id, language, format, provider, license,
     attribution, path, size_bytes, created_at, last_used_at";

pub(crate) fn get(
    conn: &Connection,
    content_hash: &str,
) -> Result<Option<CachedSubtitle>, StoreError> {
    let raw = conn
        .query_row(
            &format!("SELECT {COLUMNS} FROM subtitle_cache WHERE content_hash = ?1"),
            params![content_hash],
            map_row,
        )
        .optional()?;
    raw.map(from_row).transpose()
}

pub(crate) fn touch(
    conn: &Connection,
    content_hash: &str,
    now: DateTime<Utc>,
) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE subtitle_cache SET last_used_at = ?2 WHERE content_hash = ?1",
        params![content_hash, to_rfc3339(now)],
    )?;
    Ok(())
}

pub(crate) fn for_title(
    conn: &Connection,
    title_id: &str,
) -> Result<Vec<CachedSubtitle>, StoreError> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {COLUMNS} FROM subtitle_cache WHERE title_id = ?1 ORDER BY language, provider"
    ))?;
    let rows = stmt.query_map(params![title_id], map_row)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(from_row(row?)?);
    }
    Ok(out)
}

pub(crate) fn prune(conn: &Connection, cutoff: DateTime<Utc>) -> Result<usize, StoreError> {
    Ok(conn.execute(
        "DELETE FROM subtitle_cache WHERE last_used_at < ?1",
        params![to_rfc3339(cutoff)],
    )?)
}

pub(crate) fn cache_size(conn: &Connection) -> Result<u64, StoreError> {
    let total: i64 = conn.query_row(
        "SELECT COALESCE(SUM(size_bytes), 0) FROM subtitle_cache",
        [],
        |row| row.get(0),
    )?;
    Ok(total.max(0) as u64)
}

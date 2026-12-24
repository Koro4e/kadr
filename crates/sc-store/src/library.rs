use crate::{to_rfc3339, StoreError};
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection};
use sc_core::MediaKind;
use serde::{Deserialize, Serialize};

/// One video file discovered on disk. `title_id` is filled after metadata
/// matching; scanning never invents catalog entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LibraryFile {
    pub path: String,
    pub title_id: Option<String>,
    pub kind: MediaKind,
    pub size_bytes: u64,
    pub added_at: DateTime<Utc>,
    pub checked_at: DateTime<Utc>,
}

/// Inserts or refreshes one library row. Returns `true` when a new row was
/// created and `false` when an existing row was only updated.
pub(crate) fn upsert(conn: &Connection, file: &LibraryFile) -> Result<bool, StoreError> {
    if file.path.trim().is_empty() {
        return Err(StoreError::Io(std::io::Error::other("empty library path")));
    }
    // `changes()` counts updates too, so ask whether the row already exists.
    let existed: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM library_files WHERE path = ?1)",
            params![file.path],
            |row| row.get(0),
        )?;
    conn.execute(
        r#"
        INSERT INTO library_files (path, title_id, kind, size_bytes, added_at, checked_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6)
        ON CONFLICT(path) DO UPDATE SET
            title_id = excluded.title_id,
            kind = excluded.kind,
            size_bytes = excluded.size_bytes,
            checked_at = excluded.checked_at
        "#,
        params![
            file.path,
            file.title_id,
            file.kind.as_str(),
            file.size_bytes as i64,
            to_rfc3339(file.added_at),
            to_rfc3339(file.checked_at),
        ],
    )?;
    Ok(!existed)
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<LibraryFile>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT path, title_id, kind, size_bytes, added_at, checked_at
         FROM library_files ORDER BY path ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        let kind: String = row.get(2)?;
        let added: String = row.get(4)?;
        let checked: String = row.get(5)?;
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            kind,
            row.get::<_, i64>(3)?,
            added,
            checked,
        ))
    })?;
    let mut files = Vec::new();
    for row in rows {
        let (path, title_id, kind, size_bytes, added, checked) = row?;
        files.push(LibraryFile {
            path,
            title_id,
            kind: MediaKind::parse(&kind).unwrap_or(MediaKind::Movie),
            size_bytes: size_bytes.max(0) as u64,
            added_at: crate::from_rfc3339(&added)?,
            checked_at: crate::from_rfc3339(&checked)?,
        });
    }
    Ok(files)
}

pub(crate) fn remove(conn: &Connection, path: &str) -> Result<bool, StoreError> {
    Ok(conn.execute("DELETE FROM library_files WHERE path = ?1", params![path])? > 0)
}

pub(crate) fn count(conn: &Connection) -> Result<usize, StoreError> {
    let total: i64 = conn.query_row("SELECT COUNT(*) FROM library_files", [], |row| row.get(0))?;
    Ok(total.max(0) as usize)
}

const COLUMNS: &str = "path, title_id, kind, size_bytes, added_at, checked_at";

fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<LibraryFile> {
    let kind: String = row.get(2)?;
    let added: String = row.get(4)?;
    let checked: String = row.get(5)?;
    let size_bytes: i64 = row.get(3)?;
    let timestamp = |raw: String| {
        DateTime::parse_from_rfc3339(&raw)
            .map(|value| value.with_timezone(&Utc))
            .map_err(|error| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(error),
                )
            })
    };
    Ok(LibraryFile {
        path: row.get(0)?,
        title_id: row.get(1)?,
        kind: MediaKind::parse(&kind).unwrap_or(MediaKind::Movie),
        size_bytes: size_bytes.max(0) as u64,
        added_at: timestamp(added)?,
        checked_at: timestamp(checked)?,
    })
}

/// Files explicitly linked to one title (`title_id = ?`). Uses the primary
/// key's implicit title index, so `/api/titles/{id}/sources` does not have to
/// load the whole library index for every request.
pub(crate) fn list_for_title(conn: &Connection, title_id: &str) -> Result<Vec<LibraryFile>, StoreError> {
    let sql = format!("SELECT {COLUMNS} FROM library_files WHERE title_id = ?1 ORDER BY path ASC");
    let mut stmt = conn.prepare(&sql)?;
    let mut files = Vec::new();
    for row in stmt.query_map(params![title_id], from_row)? {
        files.push(row?);
    }
    Ok(files)
}

/// One file by its exact stored path.
pub(crate) fn get_by_path(conn: &Connection, path: &str) -> Result<Option<LibraryFile>, StoreError> {
    let sql = format!("SELECT {COLUMNS} FROM library_files WHERE path = ?1");
    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query_map(params![path], from_row)?;
    match rows.next() {
        Some(row) => Ok(Some(row?)),
        None => Ok(None),
    }
}

/// Resolves `local:<stable_hash(path)>` without loading unrelated rows.
///
/// The opaque id is FNV-1a of the stored path. SQLite evaluates the same hash
/// (the `path_hash` scalar function registered in [`crate::Store::prepare`])
/// for each index row and returns at most the matching 63-bit candidates;
/// the exact 64-bit hex string is verified here, identically to a full scan.
pub(crate) fn find_by_source_id(
    conn: &Connection,
    source_id: &str,
) -> Result<Option<LibraryFile>, StoreError> {
    let Some(hex) = source_id.strip_prefix("local:") else {
        return Ok(None);
    };
    if hex.len() != 16 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(None);
    }
    let wanted = u64::from_str_radix(hex, 16).map_err(|_| {
        StoreError::Io(std::io::Error::other("invalid source id hash"))
    })?;
    let folded = (wanted & 0x7fff_ffff_ffff_ffff) as i64;
    let sql = format!(
        "SELECT {COLUMNS} FROM library_files WHERE path_hash(path) = ?1"
    );
    let mut stmt = conn.prepare(&sql)?;
    let mut files = Vec::new();
    for row in stmt.query_map(params![folded], from_row)? {
        let file = row?;
        if sc_core::stable_hash(&file.path) == hex.to_ascii_lowercase() {
            files.push(file);
        }
    }
    Ok(files.into_iter().next())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;

    fn file(store: &Store, path: &str, title_id: Option<&str>) {
        let now = Utc::now();
        store
            .upsert_library_file(&LibraryFile {
                path: path.into(),
                title_id: title_id.map(str::to_owned),
                kind: MediaKind::Movie,
                size_bytes: 10,
                added_at: now,
                checked_at: now,
            })
            .unwrap();
    }

    #[test]
    fn lookups_by_title_path_and_source_id_match_the_full_scan() {
        let store = Store::open_in_memory().unwrap();
        for id in ["local-title:a", "local-title:b"] {
            let mut title = crate::tests_support::sample_title(id);
            title.id = id.into();
            store.upsert_title(&title).unwrap();
        }
        for index in 0..200 {
            let title = match index % 3 {
                0 => Some("local-title:a"),
                1 => Some("local-title:b"),
                _ => None,
            };
            file(&store, &format!("D:\\Media\\film {index:03}.mp4"), title);
        }
        let by_title = store.library_files_for_title("local-title:a").unwrap();
        assert_eq!(by_title.len(), 67);
        assert!(by_title.iter().all(|entry| entry.title_id.as_deref() == Some("local-title:a")));
        assert!(store.library_files_for_title("local-title:missing").unwrap().is_empty());

        let exact = store
            .get_library_file("D:\\Media\\film 042.mp4")
            .unwrap()
            .unwrap();
        assert_eq!(exact.title_id.as_deref(), Some("local-title:a"));
        assert!(store.get_library_file("d:\\media\\film 042.mp4").unwrap().is_none());

        for index in (0..200).step_by(17) {
            let path = format!("D:\\Media\\film {index:03}.mp4");
            let id = format!("local:{}", sc_core::stable_hash(&path));
            let found = store.find_library_file_by_source_id(&id).unwrap().unwrap();
            assert_eq!(found.path, path);
        }
        assert!(store.find_library_file_by_source_id("local:0000000000000000").unwrap().is_none());
        assert!(store.find_library_file_by_source_id("bogus").unwrap().is_none());
        assert!(store.find_library_file_by_source_id("local:zzzz").unwrap().is_none());
    }
}

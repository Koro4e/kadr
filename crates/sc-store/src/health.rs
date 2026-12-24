use crate::{to_rfc3339, StoreError};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use sc_core::SourceHealth;

pub(crate) fn save(conn: &Connection, health: &SourceHealth) -> Result<(), StoreError> {
    if health.source_id.trim().is_empty() {
        return Err(StoreError::Io(std::io::Error::other(
            "source health requires a source id",
        )));
    }
    let data = serde_json::to_string(health)?;
    conn.execute(
        "INSERT INTO source_health (source_id, data, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(source_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
        params![health.source_id, data, to_rfc3339(Utc::now())],
    )?;
    Ok(())
}

pub(crate) fn get(conn: &Connection, source_id: &str) -> Result<Option<SourceHealth>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT data FROM source_health WHERE source_id = ?1",
            params![source_id],
            |row| row.get(0),
        )
        .optional()?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(StoreError::from))
        .transpose()
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<SourceHealth>, StoreError> {
    let mut stmt = conn.prepare("SELECT data FROM source_health ORDER BY source_id")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(serde_json::from_str(&row?)?);
    }
    Ok(out)
}

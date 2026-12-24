use crate::{to_rfc3339, StoreError};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use sc_core::AppSettings;

pub(crate) fn load(conn: &Connection) -> Result<AppSettings, StoreError> {
    let raw: Option<String> = conn
        .query_row("SELECT data FROM settings WHERE id = 1", [], |row| {
            row.get(0)
        })
        .optional()?;
    match raw {
        Some(raw) => {
            let settings: AppSettings = serde_json::from_str(&raw)?;
            settings.validate()?;
            Ok(settings)
        }
        None => Ok(AppSettings::default()),
    }
}

pub(crate) fn save(conn: &Connection, settings: &AppSettings) -> Result<(), StoreError> {
    settings.validate()?;
    let data = serde_json::to_string(settings)?;
    conn.execute(
        "INSERT INTO settings (id, data, updated_at) VALUES (1, ?1, ?2)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
        params![data, to_rfc3339(Utc::now())],
    )?;
    Ok(())
}

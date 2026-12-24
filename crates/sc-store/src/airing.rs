//! Release schedule cache (task-65 / F6): `on_the_air`, `next_episode_to_air`
//! and announced future episodes per series title, stored as JSON in
//! `airing_schedule`. The table is additive (migration V5) and keyed by title.

use crate::StoreError;
use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use sc_core::UpcomingEpisode;
use serde::{Deserialize, Serialize};

/// Cached provider knowledge about a series' release schedule.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AiringSchedule {
    pub title_id: String,
    /// TMDB status (`Returning Series`, `Ended`, `In Production`, …); empty when unknown.
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub on_the_air: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_episode: Option<UpcomingEpisode>,
    /// Today-or-later episodes known to the provider, sorted by air_date.
    #[serde(default)]
    pub upcoming: Vec<UpcomingEpisode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub air_timezone: Option<String>,
    /// When the provider was last asked (UTC) — drives the refresh throttle.
    pub checked_at: DateTime<Utc>,
    /// When the data last changed (UTC).
    pub updated_at: DateTime<Utc>,
}

/// Describes one airing row joined with its title, for the calendar view.
#[derive(Debug, Clone, PartialEq)]
pub struct AiringTitleRow {
    pub title_id: String,
    pub title: sc_core::Title,
    pub schedule: AiringSchedule,
}

pub(crate) fn save_schedule(
    conn: &Connection,
    schedule: &AiringSchedule,
) -> Result<(), StoreError> {
    let data = serde_json::to_string(schedule)?;
    let next_air = schedule
        .next_episode
        .as_ref()
        .map(|e| e.air_date.clone())
        .or_else(|| schedule.upcoming.first().map(|e| e.air_date.clone()));
    conn.execute(
        r#"
        INSERT INTO airing_schedule (title_id, status, on_the_air, next_air, updated_at, checked_at, data)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
        ON CONFLICT(title_id) DO UPDATE SET
            status = excluded.status,
            on_the_air = excluded.on_the_air,
            next_air = excluded.next_air,
            updated_at = excluded.updated_at,
            checked_at = excluded.checked_at,
            data = excluded.data
        "#,
        params![
            schedule.title_id,
            schedule.status,
            schedule.on_the_air as i32,
            next_air,
            crate::to_rfc3339(schedule.updated_at),
            crate::to_rfc3339(schedule.checked_at),
            data,
        ],
    )?;
    Ok(())
}

pub(crate) fn get_schedule(
    conn: &Connection,
    title_id: &str,
) -> Result<Option<AiringSchedule>, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT data FROM airing_schedule WHERE title_id = ?1",
            params![title_id],
            |row| row.get(0),
        )
        .optional()?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(StoreError::from))
        .transpose()
}

pub(crate) fn delete_schedule(conn: &Connection, title_id: &str) -> Result<bool, StoreError> {
    Ok(conn.execute(
        "DELETE FROM airing_schedule WHERE title_id = ?1",
        params![title_id],
    )? > 0)
}

/// Every cached schedule with its title (newest next airing first).
pub(crate) fn list_schedules(conn: &Connection) -> Result<Vec<AiringTitleRow>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT a.data, t.data FROM airing_schedule a JOIN titles t ON t.id = a.title_id
         ORDER BY COALESCE(a.next_air, '9999-12-31') ASC, a.title_id ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (schedule_raw, title_raw) = row?;
        let mut schedule: AiringSchedule = serde_json::from_str(&schedule_raw)?;
        let title: sc_core::Title = serde_json::from_str(&title_raw)?;
        schedule.title_id = title.id.clone();
        out.push(AiringTitleRow {
            title_id: title.id.clone(),
            title,
            schedule,
        });
    }
    Ok(out)
}

/// Titles whose schedule was checked before `cutoff` and that are series —
/// candidates for a throttled background refresh.
pub(crate) fn stale_title_ids(
    conn: &Connection,
    cutoff: DateTime<Utc>,
) -> Result<Vec<String>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT title_id FROM airing_schedule WHERE checked_at <= ?1 ORDER BY title_id",
    )?;
    let rows = stmt.query_map(params![crate::to_rfc3339(cutoff)], |row| row.get::<_, String>(0))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

impl crate::Store {
    /// Inserts or replaces the cached schedule of one series.
    pub fn save_airing_schedule(&self, schedule: &AiringSchedule) -> Result<(), StoreError> {
        save_schedule(&*self.lock()?, schedule)
    }

    /// Cached schedule of one title, if it was ever fetched.
    pub fn airing_schedule(&self, title_id: &str) -> Result<Option<AiringSchedule>, StoreError> {
        get_schedule(&*self.lock()?, title_id)
    }

    /// Every cached schedule joined with its catalog title.
    pub fn list_airing_schedules(&self) -> Result<Vec<AiringTitleRow>, StoreError> {
        list_schedules(&*self.lock()?)
    }

    /// Drops the cached schedule (e.g. when a title stops being a series).
    pub fn clear_airing_schedule(&self, title_id: &str) -> Result<bool, StoreError> {
        delete_schedule(&*self.lock()?, title_id)
    }

    /// Title ids whose schedule is older than `cutoff` (refresh candidates).
    pub fn stale_airing_title_ids(
        &self,
        cutoff: DateTime<Utc>,
    ) -> Result<Vec<String>, StoreError> {
        stale_title_ids(&*self.lock()?, cutoff)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn at(text: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc)
    }

    fn ep(season: u16, episode: u16, date: &str) -> UpcomingEpisode {
        UpcomingEpisode {
            season,
            episode,
            name: format!("Episode {episode}"),
            air_date: date.into(),
            air_date_iso: Some(format!("{date}T00:00:00Z")),
            runtime_minutes: Some(45),
            still: None,
            overview: None,
        }
    }

    fn schedule(title_id: &str) -> AiringSchedule {
        AiringSchedule {
            title_id: title_id.into(),
            status: "Returning Series".into(),
            on_the_air: true,
            next_episode: Some(ep(3, 1, "2026-12-25")),
            upcoming: vec![ep(3, 1, "2026-12-25"), ep(3, 2, "2027-01-01")],
            air_timezone: Some("America/New_York".into()),
            checked_at: at("2026-12-22T12:00:00Z"),
            updated_at: at("2026-12-22T12:00:00Z"),
        }
    }

    #[test]
    fn schedule_roundtrips_joins_title_and_throttles_by_checked_at() {
        let store = crate::Store::open_in_memory().unwrap();
        let mut title = crate::tests_support::sample_title("local:series");
        title.kind = sc_core::MediaKind::Series;
        store.upsert_title(&title).unwrap();
        assert!(store.airing_schedule("local:series").unwrap().is_none());
        assert!(store.list_airing_schedules().unwrap().is_empty());

        let s = schedule("local:series");
        store.save_airing_schedule(&s).unwrap();
        let loaded = store.airing_schedule("local:series").unwrap().unwrap();
        assert_eq!(loaded, s);
        let rows = store.list_airing_schedules().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title.id, "local:series");
        assert_eq!(rows[0].schedule.next_episode.as_ref().unwrap().air_date, "2026-12-25");

        // checked_at throttle: fresh row not stale at cutoff before it, stale after it.
        assert!(store.stale_airing_title_ids(at("2026-12-22T11:59:59Z")).unwrap().is_empty());
        assert_eq!(store.stale_airing_title_ids(at("2026-12-22T12:00:00Z")).unwrap(), vec!["local:series".to_string()]);

        // Upsert replaces, delete removes.
        let mut s2 = s.clone();
        s2.next_episode = None;
        s2.upcoming.clear();
        s2.updated_at = Utc.with_ymd_and_hms(2026, 12, 23, 0, 0, 0).unwrap();
        store.save_airing_schedule(&s2).unwrap();
        let again = store.airing_schedule("local:series").unwrap().unwrap();
        assert!(again.next_episode.is_none() && again.upcoming.is_empty());
        assert!(store.clear_airing_schedule("local:series").unwrap());
        assert!(store.list_airing_schedules().unwrap().is_empty());
    }

    #[test]
    fn removing_a_title_or_its_schedule_clears_the_calendar_cache() {
        let store = crate::Store::open_in_memory().unwrap();
        let title = crate::tests_support::sample_title("local:gone");
        store.upsert_title(&title).unwrap();
        store.save_airing_schedule(&schedule("local:gone")).unwrap();
        assert_eq!(store.list_airing_schedules().unwrap().len(), 1);
        assert!(store.clear_airing_schedule("local:gone").unwrap());
        assert!(store.list_airing_schedules().unwrap().is_empty());
        // Deleting the title removes its schedule too (no orphan rows in the calendar).
        store.save_airing_schedule(&schedule("local:gone")).unwrap();
        assert!(store.delete_title("local:gone").unwrap());
        assert!(store.list_airing_schedules().unwrap().is_empty());
    }
}

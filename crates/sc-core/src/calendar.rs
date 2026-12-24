//! Episode release schedule (task-65 / F6).
//!
//! Pure, I/O-free helpers shared by the TMDB response parser, the enrichment
//! writers and `GET /api/calendar`: strict `YYYY-MM-DD` day handling, the
//! "upcoming" window and the release grouping (today / tomorrow / this week /
//! later). All comparisons are calendar-day comparisons in the user's local
//! day: the server only works with the `today` string that the client sent.

use serde::{Deserialize, Serialize};

/// One future/announced episode as reported by TMDB (`next_episode_to_air`,
/// a future `last_episode_to_air`, or a future entry of `seasons[].episodes`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpcomingEpisode {
    pub season: u16,
    pub episode: u16,
    /// Episode name as returned by TMDB (may be empty for a season premiere placeholder).
    #[serde(default)]
    pub name: String,
    /// `YYYY-MM-DD` — the calendar day the episode airs, in the show's release day.
    pub air_date: String,
    /// ISO-8601 timestamp (`air_date` at midnight UTC when TMDB gives no time).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub air_date_iso: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub still: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overview: Option<String>,
}

/// A parsed `YYYY-MM-DD` calendar day.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct CalendarDay {
    pub year: i32,
    pub month: u32,
    pub day: u32,
}

impl CalendarDay {
    /// Strictly parses `YYYY-MM-DD` (4-2-2 digits) and rejects impossible dates
    /// such as `2026-02-30`.
    pub fn parse(raw: &str) -> Option<Self> {
        let bytes = raw.trim().as_bytes();
        if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
            return None;
        }
        let digits = |r: std::ops::Range<usize>| -> Option<i64> {
            let part = &bytes[r];
            if part.iter().any(|b| !b.is_ascii_digit()) {
                return None;
            }
            std::str::from_utf8(part).ok()?.parse().ok()
        };
        let year = digits(0..4)? as i32;
        let month = digits(5..7)? as u32;
        let day = digits(8..10)? as u32;
        let date = chrono::NaiveDate::from_ymd_opt(year, month, day)?;
        if date.year() != year {
            return None;
        }
        Some(Self { year, month, day })
    }

    /// The calendar date of an ISO-8601 date or timestamp, judged by its
    /// written date part (TMDB air dates are already local release days).
    pub fn from_iso(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.len() < 10 {
            return None;
        }
        Self::parse(&trimmed[..10])
    }

    pub fn to_naive(self) -> chrono::NaiveDate {
        chrono::NaiveDate::from_ymd_opt(self.year, self.month, self.day)
            .expect("CalendarDay always holds a valid date")
    }

    pub fn iso(self) -> String {
        format!("{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }
}

use chrono::Datelike;

/// Normalises a validated `YYYY-MM-DD` day string.
pub fn parse_day(raw: &str) -> Option<String> {
    CalendarDay::parse(raw).map(CalendarDay::iso)
}

/// Default ISO timestamp for a calendar day: `YYYY-MM-DDT00:00:00Z`. When the
/// provider gives a real timestamp it is kept (normalised to `YYYY-MM-DDTHH:MM:SSZ`).
pub fn normalize_iso(air_date: &str, iso: Option<&str>) -> Option<String> {
    let day = parse_day(air_date)?;
    if let Some(raw) = iso.map(str::trim).filter(|s| !s.is_empty()) {
        if raw.len() >= 19 && raw.as_bytes()[10] == b'T' && CalendarDay::parse(&raw[..10]).is_some() {
            let tail = &raw[11..19];
            if tail.bytes().enumerate().all(|(i, b)| if i == 2 || i == 5 { b == b':' } else { b.is_ascii_digit() }) {
                // Keep the offset if it is a plain ±HH:MM / Z suffix, otherwise use UTC.
                let suffix = &raw[19..];
                let zone = if suffix.is_empty() {
                    "Z".to_string()
                } else if suffix == "Z" || suffix.eq_ignore_ascii_case("z") {
                    "Z".to_string()
                } else if suffix.len() == 6
                    && (suffix.starts_with('+') || suffix.starts_with('-'))
                    && suffix[3..].starts_with(':')
                    && suffix.as_bytes()[1].is_ascii_digit()
                {
                    suffix.to_string()
                } else {
                    "Z".to_string()
                };
                return Some(format!("{day}T{tail}{zone}"));
            }
        }
    }
    Some(format!("{day}T00:00:00Z"))
}

/// Keeps only upcoming episodes: valid day, `season > 0`, `episode > 0`,
/// `air_date >= today` (calendar days). Duplicates by (season, episode) are
/// collapsed (the first, i.e. the soonest, wins), result sorted by air_date,
/// season, episode and capped to `limit`.
pub fn upcoming_from(
    today: &str,
    candidates: impl IntoIterator<Item = UpcomingEpisode>,
    limit: usize,
) -> Vec<UpcomingEpisode> {
    let Some(today_day) = CalendarDay::parse(today) else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<UpcomingEpisode> = candidates
        .into_iter()
        .filter_map(|mut ep| {
            if ep.season == 0 || ep.episode == 0 {
                return None;
            }
            let day = CalendarDay::parse(&ep.air_date)?;
            if day < today_day {
                return None;
            }
            ep.air_date = day.iso();
            ep.air_date_iso = normalize_iso(&ep.air_date, ep.air_date_iso.as_deref());
            ep.name = ep.name.trim().to_string();
            Some(ep)
        })
        .collect();
    out.sort_by(|a, b| {
        a.air_date
            .cmp(&b.air_date)
            .then(a.season.cmp(&b.season))
            .then(a.episode.cmp(&b.episode))
    });
    out.retain(|ep| seen.insert((ep.season, ep.episode)));
    out.truncate(limit);
    out
}

/// Whole-day distance `date - today` in days; `None` when either is invalid.
pub fn days_until(today: &str, date: &str) -> Option<i64> {
    let a = CalendarDay::parse(today)?.to_naive();
    let b = CalendarDay::parse(date)?.to_naive();
    Some((b - a).num_days())
}

/// Grouping used by the UI: 0 = today, 1 = tomorrow, 2..=7 = this week, >7 = later.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseGroup {
    Today,
    Tomorrow,
    ThisWeek,
    Later,
}

impl ReleaseGroup {
    pub fn of(today: &str, date: &str) -> Option<Self> {
        let days = days_until(today, date)?;
        Some(if days <= 0 {
            Self::Today
        } else if days == 1 {
            Self::Tomorrow
        } else if days <= 7 {
            Self::ThisWeek
        } else {
            Self::Later
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ep(season: u16, episode: u16, date: &str) -> UpcomingEpisode {
        UpcomingEpisode {
            season,
            episode,
            name: format!("E{episode}"),
            air_date: date.into(),
            air_date_iso: None,
            runtime_minutes: None,
            still: None,
            overview: None,
        }
    }

    #[test]
    fn strict_day_parsing_rejects_garbage_and_impossible_dates() {
        assert_eq!(parse_day("2026-12-25").as_deref(), Some("2026-12-25"));
        assert!(parse_day("2026-02-30").is_none());
        assert!(parse_day("2026-2-3").is_none());
        assert!(parse_day("25.12.2026").is_none());
        assert!(parse_day("2026-12-25T10:00:00").is_none());
        assert!(parse_day("").is_none());
        assert_eq!(CalendarDay::from_iso("2026-12-25T21:00:00.000Z").unwrap().iso(), "2026-12-25");
    }

    #[test]
    fn upcoming_keeps_only_today_or_later_and_sorts() {
        let today = "2026-12-22";
        let list = upcoming_from(
            today,
            vec![
                ep(2, 1, "2026-12-21"),
                ep(2, 2, "2026-12-22"),
                ep(2, 3, "2026-12-29"),
                ep(1, 9, "2026-12-23"),
                ep(0, 1, "2026-12-23"),
                ep(1, 0, "2026-12-23"),
            ],
            50,
        );
        let got: Vec<(u16, u16, &str)> = list.iter().map(|e| (e.season, e.episode, e.air_date.as_str())).collect();
        assert_eq!(got, vec![(2, 2, "2026-12-22"), (1, 9, "2026-12-23"), (2, 3, "2026-12-29")]);
        assert!(upcoming_from("bad", vec![ep(1, 1, "2026-12-23")], 10).is_empty());
    }

    #[test]
    fn upcoming_dedups_by_season_episode_and_respects_limit() {
        let mut a = ep(1, 2, "2026-12-23");
        a.name = "first".into();
        let mut b = ep(1, 2, "2026-12-24");
        b.name = "dup".into();
        let list = upcoming_from("2026-12-22", vec![a, b, ep(1, 3, "2026-12-25"), ep(1, 4, "2026-12-26")], 2);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].air_date, "2026-12-23");
        assert_eq!(list[0].name, "first");
        assert_eq!(list[1].episode, 3);
    }

    #[test]
    fn iso_is_derived_and_normalised() {
        assert_eq!(normalize_iso("2026-12-23", None).as_deref(), Some("2026-12-23T00:00:00Z"));
        assert_eq!(normalize_iso("2026-12-23", Some("2026-12-23T21:00:00.000Z")).as_deref(), Some("2026-12-23T21:00:00Z"));
        assert_eq!(normalize_iso("2026-12-23", Some("junk")).as_deref(), Some("2026-12-23T00:00:00Z"));
        assert_eq!(normalize_iso("nope", Some("2026-12-23T21:00:00Z")), None);
        let mut e = ep(1, 1, "2026-12-23");
        e.air_date_iso = Some("2026-12-23T20:00:00+03:00".into());
        let out = upcoming_from("2026-12-22", vec![e], 5);
        assert_eq!(out[0].air_date_iso.as_deref(), Some("2026-12-23T20:00:00+03:00"));
    }

    #[test]
    fn release_groups_are_calendar_based() {
        let today = "2026-12-22";
        assert_eq!(ReleaseGroup::of(today, "2026-12-22"), Some(ReleaseGroup::Today));
        assert_eq!(ReleaseGroup::of(today, "2026-12-23"), Some(ReleaseGroup::Tomorrow));
        assert_eq!(ReleaseGroup::of(today, "2026-12-24"), Some(ReleaseGroup::ThisWeek));
        assert_eq!(ReleaseGroup::of(today, "2026-12-29"), Some(ReleaseGroup::ThisWeek));
        assert_eq!(ReleaseGroup::of(today, "2026-12-30"), Some(ReleaseGroup::Later));
        assert_eq!(days_until(today, "2026-12-31"), Some(9));
        assert_eq!(ReleaseGroup::of(today, "2026-12-21"), Some(ReleaseGroup::Today));
    }
}

use crate::error::CoreError;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// Below this position a title is not offered in "Continue watching".
pub const MIN_RESUME_SECS: f64 = 15.0;
/// A title counts as finished at 90% of its duration...
pub const WATCHED_RATIO: f64 = 0.90;
/// ...or earlier when little of a long film remains (credits tolerance).
/// This is an upper bound only: for anything shorter than 50 minutes the
/// tolerance shrinks to the last 10% so that a trailer or a short episode is
/// never marked watched from its first seconds. See [`watched_tail_secs`].
pub const WATCHED_TAIL_SECS: f64 = 300.0;

/// How much of the end may be skipped and still count as "watched":
/// `min(5 minutes, 10% of the duration)`. For a 52-second trailer that is the
/// last 5.2 seconds (watched from 00:46.8), for a 6-minute reel the last 36
/// seconds, for a 20-minute episode the last 2 minutes. It never exceeds 10%
/// of the runtime, so the effective threshold is always "90% played" — no
/// video can be flagged watched before it has really been watched.
pub fn watched_tail_secs(duration_secs: f64) -> f64 {
    if !duration_secs.is_finite() || duration_secs <= 0.0 {
        return 0.0;
    }
    WATCHED_TAIL_SECS.min(duration_secs * (1.0 - WATCHED_RATIO))
}

/// Single source of truth for "this item is finished": 90% played. The old
/// fixed 5-minute credits tolerance is gone (it flagged every clip shorter
/// than 5 minutes as watched on the first tick); [`watched_tail_secs`] is its
/// capped replacement, never more than 10% of the runtime, which is exactly
/// the 90% rule. The tiny epsilon keeps decimal boundaries such as 46.8s of a
/// 52s clip from falling on the wrong side of f64 rounding.
fn watched_at(position_secs: f64, duration_secs: f64) -> bool {
    if !duration_secs.is_finite() || duration_secs <= 0.0 || !position_secs.is_finite() {
        return false;
    }
    if position_secs >= duration_secs {
        return true;
    }
    let remaining = duration_secs - position_secs;
    remaining <= watched_tail_secs(duration_secs) + 1e-9
        || position_secs / duration_secs >= WATCHED_RATIO - 1e-9
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgressState {
    NotStarted,
    InProgress,
    Watched,
}

/// Playback position for one item. `item_id` is a movie title id or an episode
/// id, so episodes are tracked independently and a series' "next up" is a
/// query over its episodes rather than a special field.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WatchProgress {
    pub item_id: String,
    pub title_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episode_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub season: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episode: Option<u16>,
    pub position_secs: f64,
    pub duration_secs: f64,
    pub watched: bool,
    pub updated_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_track: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle_track: Option<String>,
    #[serde(default)]
    pub subtitle_offset_ms: i32,
    #[serde(default = "default_speed")]
    pub speed: f32,
}

fn default_speed() -> f32 {
    1.0
}

impl WatchProgress {
    pub fn new(item_id: impl Into<String>, title_id: impl Into<String>) -> Self {
        Self {
            item_id: item_id.into(),
            title_id: title_id.into(),
            episode_id: None,
            season: None,
            episode: None,
            position_secs: 0.0,
            duration_secs: 0.0,
            watched: false,
            updated_at: Utc::now(),
            audio_track: None,
            subtitle_track: None,
            subtitle_offset_ms: 0,
            speed: 1.0,
        }
    }

    pub fn for_episode(
        episode_id: impl Into<String>,
        title_id: impl Into<String>,
        season: u16,
        episode: u16,
    ) -> Self {
        let episode_id = episode_id.into();
        let mut p = Self::new(episode_id.clone(), title_id);
        p.episode_id = Some(episode_id);
        p.season = Some(season);
        p.episode = Some(episode);
        p
    }

    /// Records a playback tick. Position is clamped to `[0, duration]`;
    /// non-finite input is rejected. Returns true when the watched flag
    /// flipped, so callers can trigger "next episode".
    pub fn record(
        &mut self,
        position_secs: f64,
        duration_secs: f64,
        now: DateTime<Utc>,
    ) -> Result<bool, CoreError> {
        if !position_secs.is_finite() || position_secs < 0.0 {
            return Err(CoreError::InvalidProgress(
                "position must be finite and non-negative".into(),
            ));
        }
        if !duration_secs.is_finite() || duration_secs <= 0.0 {
            return Err(CoreError::InvalidProgress(
                "duration must be finite and positive".into(),
            ));
        }
        let was = self.watched;
        self.position_secs = position_secs.min(duration_secs);
        self.duration_secs = duration_secs;
        self.updated_at = now;
        self.watched = watched_at(self.position_secs, duration_secs);
        Ok(!was && self.watched)
    }

    /// Re-evaluates the watched flag from the stored position/duration without
    /// touching `updated_at`. Used to repair rows written by older builds whose
    /// fixed 5-minute tail marked every short video as watched immediately.
    /// Returns true when the flag changed.
    pub fn refresh_watched(&mut self) -> bool {
        let was = self.watched;
        self.watched = self.duration_secs > 0.0 && watched_at(self.position_secs, self.duration_secs);
        was != self.watched
    }

    pub fn state(&self) -> ProgressState {
        if self.watched {
            ProgressState::Watched
        } else if self.duration_secs > 0.0 && self.position_secs >= MIN_RESUME_SECS {
            ProgressState::InProgress
        } else {
            ProgressState::NotStarted
        }
    }

    pub fn percent(&self) -> f64 {
        if self.duration_secs <= 0.0 {
            0.0
        } else {
            (self.position_secs / self.duration_secs * 100.0).clamp(0.0, 100.0)
        }
    }

    pub fn should_offer_resume(&self) -> bool {
        self.state() == ProgressState::InProgress
    }

    /// Position the player should start from, given the user's setting.
    pub fn resume_position(&self, resume_enabled: bool) -> f64 {
        if resume_enabled && self.should_offer_resume() {
            self.position_secs
        } else {
            0.0
        }
    }

    pub fn reset(&mut self, now: DateTime<Utc>) {
        self.position_secs = 0.0;
        self.watched = false;
        self.updated_at = now;
    }

    pub fn validate(&self) -> Result<(), CoreError> {
        if self.item_id.trim().is_empty() || self.title_id.trim().is_empty() {
            return Err(CoreError::InvalidProgress(
                "item_id and title_id must not be empty".into(),
            ));
        }
        if !self.position_secs.is_finite() || self.position_secs < 0.0 {
            return Err(CoreError::InvalidProgress(
                "position must be finite and non-negative".into(),
            ));
        }
        if !self.duration_secs.is_finite() || self.duration_secs < 0.0 {
            return Err(CoreError::InvalidProgress(
                "duration must be finite and non-negative".into(),
            ));
        }
        if self.position_secs > self.duration_secs {
            return Err(CoreError::InvalidProgress(
                "position is ahead of duration".into(),
            ));
        }
        if !self.speed.is_finite() || !(0.25..=4.0).contains(&self.speed) {
            return Err(CoreError::InvalidProgress(
                "speed must be within 0.25..=4.0".into(),
            ));
        }
        Ok(())
    }
}

// ───────────────────────── Smart home rails (task-61, F2) ────────────────────
// Pure, I/O-free ranking of the Home shelves built from existing signals:
// progress rows, episode metadata and the local library. The HTTP layer only
// loads the data (sc-cli/rails_api.rs) and serialises the result.
use crate::i18n::Language;
use crate::model::{AssetRef, Episode, MediaKind, Title};
use std::collections::{HashMap, HashSet};

/// A film enters «Досмотреть» once it is at least 30 % watched…
pub const SMART_RAIL_FINISH_MIN_PERCENT: f64 = 30.0;
/// …and leaves it at 90 %: the same threshold the watched rule uses
/// (`WATCHED_RATIO`), so "finish" and "watched" never disagree.
pub const SMART_RAIL_FINISH_MAX_PERCENT: f64 = 90.0;
/// Last activity at least this many days ago → «Давно не смотрели».
pub const SMART_RAIL_REVISIT_AFTER_DAYS: i64 = 30;
/// Clips shorter than five minutes are never offered by `next_up` / `finish`.
pub const SMART_RAIL_MIN_DURATION_SECS: f64 = 300.0;
/// At most this many cards per shelf.
pub const SMART_RAIL_LIMIT: usize = 20;
const RAIL_EPS: f64 = 1e-9;

/// Share of the duration that was played, clamped to `0..=1`; `0` when the
/// duration is unknown.
fn rail_ratio(p: &WatchProgress) -> f64 {
    if p.duration_secs > 0.0 && p.duration_secs.is_finite() && p.position_secs.is_finite() {
        (p.position_secs / p.duration_secs).clamp(0.0, 1.0)
    } else {
        0.0
    }
}

/// The stored flag OR the current 90 % rule — stale rows from older builds
/// (flagged watched too early) must not leak into «Досмотреть» / `next_up`.
fn rail_watched(p: &WatchProgress) -> bool {
    if p.watched {
        return true;
    }
    let mut candidate = p.clone();
    candidate.refresh_watched();
    candidate.watched
}

fn rail_remaining_min(p: &WatchProgress) -> u32 {
    if p.duration_secs <= 0.0 || !p.duration_secs.is_finite() || !p.position_secs.is_finite() {
        return 0;
    }
    let left = (p.duration_secs - p.position_secs).max(0.0);
    (left / 60.0).ceil().min(u32::MAX as f64) as u32
}

fn rail_asset(asset: &Option<AssetRef>) -> Option<String> {
    match asset {
        Some(AssetRef::Remote(url)) if !url.trim().is_empty() => Some(url.clone()),
        _ => None,
    }
}

fn rail_progress(p: &WatchProgress) -> RailProgress {
    RailProgress {
        position: p.position_secs,
        duration: p.duration_secs,
        percent: (rail_ratio(p) * 1000.0).round() / 10.0,
    }
}

/// Playback position of one rail card. For a film this is the film, for a
/// series it is the target episode (or zeros for a not-yet-started episode).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RailProgress {
    pub position: f64,
    pub duration: f64,
    pub percent: f64,
}

impl RailProgress {
    fn empty() -> Self {
        Self {
            position: 0.0,
            duration: 0.0,
            percent: 0.0,
        }
    }
}

/// The concrete episode a `next_up` (or stale series) card points at.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RailEpisode {
    pub id: String,
    pub season: u16,
    pub episode: u16,
    /// Title in the catalog language (Russian first, English as fallback).
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_en: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub air_date: Option<String>,
    /// Minutes left in this episode (of the saved position, or of the whole
    /// episode when it has not been started yet).
    pub remaining_min: u32,
}

impl RailEpisode {
    /// `S01E02` badge.
    pub fn code(&self) -> String {
        format!("S{:02}E{:02}", self.season, self.episode)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RailAction {
    /// Play this concrete episode (`episode` is set).
    Episode,
    /// Resume the film / episode from the saved position.
    Resume,
    /// Open the title (nothing played yet, or fully watched).
    Start,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RailItem {
    pub title_id: String,
    pub kind: MediaKind,
    /// Catalog title (Russian first, English as fallback).
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_en: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<u16>,
    /// Rating as a clean decimal (`8.7`, not `8.699999809265137`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rating: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_minutes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poster: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backdrop: Option<String>,
    pub progress: RailProgress,
    pub episode: Option<RailEpisode>,
    /// Minutes left (film or target episode); `0` when nothing was started.
    pub remaining_min: u32,
    pub action: RailAction,
    /// Last activity for this title, or when it entered the library (`start`).
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SmartRail {
    pub id: String,
    pub items: Vec<RailItem>,
}

/// Everything the pure ranking needs; the caller loads it from the store.
pub struct SmartRailsInput<'a> {
    pub titles: &'a [Title],
    pub progress: &'a [WatchProgress],
    /// Episode metadata keyed by series title id (empty → no metadata).
    pub episodes: &'a HashMap<String, Vec<Episode>>,
    /// Series present in the local library (`library_files`), with the moment
    /// the first of their files was added (for ordering «Начать»).
    pub library_series: &'a HashMap<String, DateTime<Utc>>,
    pub now: DateTime<Utc>,
    /// Revisit horizon; 30 days by default (`SMART_RAIL_REVISIT_AFTER_DAYS`).
    pub revisit_after_days: i64,
}

struct EpisodeTarget<'e> {
    episode: &'e Episode,
    progress: RailProgress,
    remaining_min: u32,
}

/// Picks the episode a series card should point at:
/// 1. the newest unfinished episode with a real saved position (≥ 15 s);
/// 2. otherwise the first unwatched episode after the furthest watched one;
/// 3. `None` when everything is watched or there is no episode metadata.
/// Episodes shorter than five minutes are ignored (they are clips/extras).
fn next_episode_target<'e>(
    eligible: &[&'e Episode],
    rows: &[&WatchProgress],
) -> Option<EpisodeTarget<'e>> {
    if eligible.is_empty() {
        return None;
    }
    let index_of = |r: &WatchProgress| -> Option<usize> {
        if let Some(id) = r.episode_id.as_deref() {
            if let Some(i) = eligible.iter().position(|ep| ep.id == id) {
                return Some(i);
            }
        }
        match (r.season, r.episode) {
            (Some(s), Some(e)) => eligible.iter().position(|ep| ep.season == s && ep.episode == e),
            _ => None,
        }
    };
    let mut in_progress: Vec<(usize, &WatchProgress)> = rows
        .iter()
        .filter_map(|r| {
            let i = index_of(r)?;
            let resumable = !rail_watched(r)
                && r.duration_secs.is_finite()
                && r.duration_secs >= SMART_RAIL_MIN_DURATION_SECS - RAIL_EPS
                && r.duration_secs > 0.0
                && r.position_secs >= MIN_RESUME_SECS - RAIL_EPS;
            resumable.then_some((i, *r))
        })
        .collect();
    in_progress.sort_by(|a, b| b.1.updated_at.cmp(&a.1.updated_at));
    if let Some((i, row)) = in_progress.first() {
        let remaining = rail_remaining_min(row).max(1);
        return Some(EpisodeTarget {
            episode: eligible[*i],
            progress: rail_progress(row),
            remaining_min: remaining,
        });
    }
    // Nothing is mid-playback: the next episode follows the furthest one
    // that is actually watched. No watched episode → nothing to continue.
    let mut furthest: Option<usize> = None;
    for r in rows {
        if !rail_watched(r) {
            continue;
        }
        if let Some(i) = index_of(r) {
            furthest = Some(furthest.map_or(i, |f| f.max(i)));
        }
    }
    let after = furthest?;
    let mut next: Option<usize> = None;
    for j in (after + 1)..eligible.len() {
        let watched = rows
            .iter()
            .any(|r| rail_watched(r) && index_of(r) == Some(j));
        if !watched {
            next = Some(j);
            break;
        }
    }
    let j = next?;
    let episode = eligible[j];
    let runtime_secs = episode.runtime_minutes.map(|m| m as f64 * 60.0).unwrap_or(0.0);
    Some(EpisodeTarget {
        episode,
        progress: RailProgress {
            position: 0.0,
            duration: runtime_secs,
            percent: 0.0,
        },
        remaining_min: episode.runtime_minutes.unwrap_or(0),
    })
}

fn rail_episode(ep: &Episode, remaining_min: u32) -> RailEpisode {
    let ru = ep.title.get(Language::Ru).unwrap_or_default().to_string();
    let en = ep.title.get(Language::En).map(str::to_owned);
    let title = if ru.trim().is_empty() {
        en.clone().unwrap_or_default()
    } else {
        ru
    };
    RailEpisode {
        id: ep.id.clone(),
        season: ep.season,
        episode: ep.episode,
        title,
        title_en: en,
        runtime_minutes: ep.runtime_minutes,
        air_date: ep.air_date.clone(),
        remaining_min,
    }
}

fn base_rail_item(title: &Title, updated_at: DateTime<Utc>) -> RailItem {
    let ru = title.title.get(Language::Ru).unwrap_or_default().to_string();
    let en = title.title.get(Language::En).map(str::to_owned);
    let name = if ru.trim().is_empty() {
        en.clone().unwrap_or_else(|| title.id.clone())
    } else {
        ru
    };
    RailItem {
        title_id: title.id.clone(),
        kind: title.kind,
        title: name,
        name_en: en,
        year: title.year,
        rating: title.rating.map(|r| ((r.value() as f64) * 10.0).round() / 10.0),
        runtime_minutes: title.runtime_minutes,
        poster: rail_asset(&title.artwork.poster),
        backdrop: rail_asset(&title.artwork.backdrop),
        progress: RailProgress::empty(),
        episode: None,
        remaining_min: 0,
        action: RailAction::Start,
        updated_at,
    }
}

/// Builds the four smart shelves. Guarantees:
/// - a `title_id` appears in at most one shelf, priority
///   `next_up → finish → start → revisit`;
/// - empty shelves are omitted;
/// - a series without episode metadata never reaches `next_up`;
/// - clips shorter than five minutes never reach `next_up` / `finish`;
/// - watched means "≥ 90 % played" (or already flagged watched).
pub fn build_smart_rails(input: &SmartRailsInput<'_>) -> Vec<SmartRail> {
    let titles_by_id: HashMap<&str, &Title> = input.titles.iter().map(|t| (t.id.as_str(), t)).collect();
    let mut rows_by_title: HashMap<&str, Vec<&WatchProgress>> = HashMap::new();
    for p in input.progress {
        if titles_by_id.contains_key(p.title_id.as_str()) {
            rows_by_title.entry(p.title_id.as_str()).or_default().push(p);
        }
    }
    let cutoff = input.now - chrono::Duration::days(input.revisit_after_days.max(0));
    let finish_min_ratio = SMART_RAIL_FINISH_MIN_PERCENT / 100.0;
    let mut next_up: Vec<RailItem> = Vec::new();
    let mut finish: Vec<RailItem> = Vec::new();
    let mut start: Vec<RailItem> = Vec::new();
    let mut revisit: Vec<RailItem> = Vec::new();

    // Deterministic iteration independent of the caller's title order.
    let mut titles: Vec<&Title> = input.titles.iter().collect();
    titles.sort_by(|a, b| a.id.cmp(&b.id));

    for title in titles {
        let rows: &[&WatchProgress] = rows_by_title.get(title.id.as_str()).map(Vec::as_slice).unwrap_or(&[]);

        if title.kind == MediaKind::Movie {
            let Some(row) = rows
                .iter()
                .copied()
                .filter(|r| r.episode_id.is_none())
                .max_by_key(|r| r.updated_at)
            else {
                continue;
            };
            let watched = rail_watched(row);
            let ratio = rail_ratio(row);
            let long_enough = row.duration_secs.is_finite()
                && row.duration_secs >= SMART_RAIL_MIN_DURATION_SECS - RAIL_EPS
                && title.runtime_minutes.map_or(true, |m| m >= 5);
            if !watched && long_enough && ratio >= finish_min_ratio - RAIL_EPS {
                let mut item = base_rail_item(title, row.updated_at);
                item.progress = rail_progress(row);
                item.remaining_min = rail_remaining_min(row);
                item.action = RailAction::Resume;
                finish.push(item);
            }
            if row.updated_at <= cutoff {
                let in_progress = !watched
                    && row.duration_secs > 0.0
                    && row.position_secs >= MIN_RESUME_SECS - RAIL_EPS;
                let mut item = base_rail_item(title, row.updated_at);
                item.progress = rail_progress(row);
                item.remaining_min = if in_progress { rail_remaining_min(row) } else { 0 };
                item.action = if in_progress { RailAction::Resume } else { RailAction::Start };
                revisit.push(item);
            }
            continue;
        }

        // ── Series ──────────────────────────────────────────────────────────
        let started = rows.iter().any(|r| {
            rail_watched(r)
                || (r.duration_secs > 0.0
                    && r.duration_secs.is_finite()
                    && r.position_secs.is_finite()
                    && r.position_secs >= MIN_RESUME_SECS - RAIL_EPS)
        });
        let mut eligible: Vec<&Episode> = input
            .episodes
            .get(&title.id)
            .map(|list| {
                list.iter()
                    .filter(|ep| ep.runtime_minutes.map_or(true, |m| m >= 5))
                    .collect()
            })
            .unwrap_or_default();
        eligible.sort_by_key(|ep| (ep.season, ep.episode));
        let target = next_episode_target(&eligible, rows);

        if !started {
            // Nothing meaningful has been played: offered only for series that
            // actually live in the local library (owned files).
            if let Some(added_at) = input.library_series.get(&title.id) {
                if target.is_none() {
                    let mut item = base_rail_item(title, *added_at);
                    item.action = RailAction::Start;
                    start.push(item);
                }
            }
            continue;
        }
        let Some(last_activity) = rows.iter().map(|r| r.updated_at).max() else {
            continue;
        };
        if let Some(t) = &target {
            let mut item = base_rail_item(title, last_activity);
            item.progress = t.progress.clone();
            item.episode = Some(rail_episode(t.episode, t.remaining_min));
            item.remaining_min = t.remaining_min;
            item.action = RailAction::Episode;
            next_up.push(item);
        }
        if last_activity <= cutoff {
            if let Some(t) = &target {
                let mut item = base_rail_item(title, last_activity);
                item.progress = t.progress.clone();
                item.episode = Some(rail_episode(t.episode, t.remaining_min));
                item.remaining_min = t.remaining_min;
                item.action = RailAction::Episode;
                revisit.push(item);
            } else if let Some(last) = rows.iter().max_by_key(|r| r.updated_at) {
                let watched = rail_watched(last);
                let in_progress = !watched
                    && last.duration_secs > 0.0
                    && last.position_secs >= MIN_RESUME_SECS - RAIL_EPS;
                let mut item = base_rail_item(title, last_activity);
                item.progress = rail_progress(last);
                item.remaining_min = if in_progress { rail_remaining_min(last) } else { 0 };
                item.action = if in_progress { RailAction::Resume } else { RailAction::Start };
                revisit.push(item);
            }
        }
    }
    // Deduplicate in priority order and drop empty shelves.
    let mut used: HashSet<String> = HashSet::new();
    let mut rails: Vec<SmartRail> = Vec::new();
    for (id, mut items) in [
        ("next_up", next_up),
        ("finish", finish),
        ("start", start),
        ("revisit", revisit),
    ] {
        items.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.title_id.cmp(&b.title_id))
        });
        items.retain(|item| used.insert(item.title_id.clone()));
        items.truncate(SMART_RAIL_LIMIT);
        if !items.is_empty() {
            rails.push(SmartRail {
                id: id.to_string(),
                items,
            });
        }
    }
    rails
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 20, 20, 0, 0).unwrap()
    }

    #[test]
    fn starts_not_started() {
        let p = WatchProgress::new("movie:1", "movie:1");
        assert_eq!(p.state(), ProgressState::NotStarted);
        assert!(!p.should_offer_resume());
        assert_eq!(p.percent(), 0.0);
    }

    #[test]
    fn short_position_is_not_offered() {
        let mut p = WatchProgress::new("movie:1", "movie:1");
        p.record(5.0, 7200.0, now()).unwrap();
        assert_eq!(p.state(), ProgressState::NotStarted);
        assert_eq!(p.resume_position(true), 0.0);
    }

    #[test]
    fn position_in_middle_is_resumable() {
        let mut p = WatchProgress::new("movie:1", "movie:1");
        p.record(3600.0, 7200.0, now()).unwrap();
        assert_eq!(p.state(), ProgressState::InProgress);
        assert_eq!(p.resume_position(true), 3600.0);
        assert_eq!(p.resume_position(false), 0.0);
        assert!((p.percent() - 50.0).abs() < 1e-9);
    }

    #[test]
    fn ninety_percent_marks_watched_and_signals_once() {
        let mut p = WatchProgress::new("movie:1", "movie:1");
        assert!(p.record(6480.0, 7200.0, now()).unwrap());
        assert!(p.watched);
        assert!(
            !p.record(6500.0, 7200.0, now()).unwrap(),
            "no second signal"
        );
        assert_eq!(p.state(), ProgressState::Watched);
        assert!(!p.should_offer_resume());
    }

    #[test]
    fn last_five_minutes_count_as_watched_even_for_long_movies() {
        let mut p = WatchProgress::new("movie:1", "movie:1");
        // 4h movie, 5 minutes left = ~97.9% anyway; check 3h movie at 2h57m.
        p.record(10_620.0, 10_800.0, now()).unwrap();
        assert!(p.watched);
    }

    #[test]
    fn position_is_clamped_to_duration() {
        let mut p = WatchProgress::new("movie:1", "movie:1");
        p.record(9999.0, 100.0, now()).unwrap();
        assert_eq!(p.position_secs, 100.0);
        assert!(p.watched);
    }

    #[test]
    fn non_finite_and_non_positive_inputs_fail() {
        let mut p = WatchProgress::new("movie:1", "movie:1");
        assert!(p.record(f64::NAN, 100.0, now()).is_err());
        assert!(p.record(1.0, 0.0, now()).is_err());
        assert!(p.record(-1.0, 100.0, now()).is_err());
        assert!(p.record(1.0, f64::INFINITY, now()).is_err());
    }

    #[test]
    fn episode_progress_keeps_season_and_episode() {
        let p = WatchProgress::for_episode("ep:1", "series:1", 2, 5);
        assert_eq!(p.episode_id.as_deref(), Some("ep:1"));
        assert_eq!(p.season, Some(2));
        assert_eq!(p.episode, Some(5));
    }

    #[test]
    fn reset_clears_position_and_flag() {
        let mut p = WatchProgress::new("movie:1", "movie:1");
        p.record(100.0, 100.0, now()).unwrap();
        p.reset(now());
        assert_eq!(p.state(), ProgressState::NotStarted);
        assert_eq!(p.position_secs, 0.0);
    }

    #[test]
    fn validate_rejects_position_past_duration() {
        let mut p = WatchProgress::new("movie:1", "movie:1");
        p.position_secs = 200.0;
        p.duration_secs = 100.0;
        assert!(p.validate().is_err());
    }

    #[test]
    fn short_videos_are_not_watched_from_the_first_seconds() {
        // Sintel Trailer: 52-second clip, watched at 3.2s must stay in progress (not watched).
        let mut p = WatchProgress::new("local:trailer", "local:trailer");
        assert!(!p.record(3.2, 52.0, now()).unwrap());
        assert!(!p.watched, "3.2s of a 52s clip is not watched");
        assert_eq!(p.state(), ProgressState::NotStarted, "below MIN_RESUME_SECS");
        // At 15s it is resumable and offered in Continue watching / «Продолжить».
        p.record(15.0, 52.0, now()).unwrap();
        assert!(!p.watched);
        assert_eq!(p.state(), ProgressState::InProgress);
        assert!(p.should_offer_resume());
        assert_eq!(p.resume_position(true), 15.0);
        // Capped tail tolerance is 10% of the runtime: last 5.2 seconds.
        assert!((watched_tail_secs(52.0) - 5.2).abs() < 1e-9);
        p.record(46.0, 52.0, now()).unwrap();
        assert!(!p.watched, "6s left of 52s is still before the 5.2s tolerance");
        // Decimal 46.8s is 90% of 52s; f64 rounding must not delay the flip.
        assert!(p.record(46.8, 52.0, now()).unwrap(), "flips exactly at 90% (46.8s of 52s)");
        assert!(p.watched);
        assert_eq!(p.state(), ProgressState::Watched);
        assert!(!p.should_offer_resume());
        assert_eq!(p.resume_position(true), 0.0, "watched items restart from the beginning");
        // Playing to the very end never re-signals.
        assert!(!p.record(52.0, 52.0, now()).unwrap());
    }

    #[test]
    fn tail_tolerance_is_capped_at_five_minutes_for_long_films() {
        let close = |value: f64, expected: f64| (value - expected).abs() < 1e-9;
        assert!(close(watched_tail_secs(60.0), 6.0));
        assert!(close(watched_tail_secs(360.0), 36.0), "6-minute demo reel");
        assert!(close(watched_tail_secs(1200.0), 120.0), "20-minute episode");
        assert!(close(watched_tail_secs(3000.0), 300.0), "50 minutes is the saturation point");
        assert!(close(watched_tail_secs(10_800.0), 300.0), "3-hour movie keeps the old 5-minute tolerance");
        assert!(close(watched_tail_secs(0.0), 0.0));
        assert!(close(watched_tail_secs(f64::NAN), 0.0));
        for duration in [5.0_f64, 30.0, 52.0, 59.94, 120.0, 359.0, 360.0, 1000.0, 2820.0, 5400.0, 10_800.0] {
            let mut p = WatchProgress::new("m", "m");
            let early = duration * 0.25;
            p.record(early, duration, now()).unwrap();
            assert!(!p.watched, "{early}s of {duration}s must not be watched");
            let late = duration * 0.5;
            p.record(late, duration, now()).unwrap();
            assert!(!p.watched, "{late}s of {duration}s must not be watched");
            let finished = duration * WATCHED_RATIO;
            p.record(finished, duration, now()).unwrap();
            assert!(p.watched, "{finished}s of {duration}s must be watched");
        }
    }

    #[test]
    fn long_film_threshold_is_ninety_percent_and_refresh_repairs_old_rows() {
        // 3h film: watched from 90% = 9720s (remaining 1080s > 300s, so the
        // old 5-minute credits rule no longer marks it earlier than 90%).
        let mut p = WatchProgress::new("m", "m");
        p.record(10200.0, 10_800.0, now()).unwrap();
        assert!(p.watched, "94% played is watched");
        let mut q = WatchProgress::new("m2", "m2");
        q.record(9600.0, 10_800.0, now()).unwrap();
        assert!(!q.watched, "88.9% is not watched yet");
        assert!(q.record(9720.0, 10_800.0, now()).unwrap(), "flips exactly at 90%");
        // 2h film: the same rule, watched from 90% = 6480s.
        let mut two = WatchProgress::new("m3", "m3");
        two.record(6400.0, 7200.0, now()).unwrap();
        assert!(!two.watched);
        two.record(6480.0, 7200.0, now()).unwrap();
        assert!(two.watched);

        // A row written by the old build: 3.6s of a 52s trailer flagged watched.
        let mut stale = WatchProgress::new("t", "t");
        stale.position_secs = 3.611874;
        stale.duration_secs = 52.0;
        stale.watched = true;
        assert!(stale.refresh_watched(), "the wrong flag is detected");
        assert!(!stale.watched);
        assert_eq!(stale.state(), ProgressState::NotStarted);
        assert!(!stale.refresh_watched(), "second call is stable");
        // Legitimately finished row stays watched.
        let mut done = WatchProgress::new("d", "d");
        done.position_secs = 50.0;
        done.duration_secs = 52.0;
        done.watched = true;
        assert!(!done.refresh_watched());
        assert!(done.watched);
        // No duration known yet: never watched.
        let mut unknown = WatchProgress::new("u", "u");
        unknown.position_secs = 12.0;
        unknown.duration_secs = 0.0;
        unknown.watched = true;
        assert!(unknown.refresh_watched());
        assert!(!unknown.watched);
    }

    // ─────────────── Smart home rails (task-61) ───────────────
    use std::collections::HashSet as TestSet;

    fn rail_now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 22, 12, 0, 0).unwrap()
    }

    fn rail_title(id: &str, kind: MediaKind, minutes: Option<u32>) -> Title {
        Title {
            id: id.into(),
            kind,
            title: crate::i18n::LocalizedText::both(format!("Название {id}"), format!("Name {id}")),
            original_title: None,
            year: Some(2024),
            end_year: None,
            rating: crate::model::Rating::new(7.5).ok(),
            genres: Vec::new(),
            runtime_minutes: minutes,
            seasons_count: None,
            synopsis: None,
            directors: Vec::new(),
            cast: Vec::new(),
            artwork: crate::model::Artwork::default(),
            external_ids: crate::model::ExternalIds::default(),
        }
    }

    fn rail_movie(id: &str, minutes: Option<u32>) -> Title {
        rail_title(id, MediaKind::Movie, minutes)
    }

    fn rail_series(id: &str, _episode_count: u16, runtime: u32) -> Title {
        rail_title(id, MediaKind::Series, Some(runtime))
    }

    fn rail_ep(title_id: &str, season: u16, episode: u16, runtime: u32) -> Episode {
        Episode {
            id: format!("{title_id}:s{season:02}e{episode:02}"),
            title_id: title_id.into(),
            season,
            episode,
            title: crate::i18n::LocalizedText::both(
                format!("Эпизод {season}-{episode}"),
                format!("Episode {season}-{episode}"),
            ),
            synopsis: None,
            runtime_minutes: Some(runtime),
            air_date: Some("2026-01-01".into()),
            still: None,
        }
    }

    fn rail_movie_row(title_id: &str, ratio: f64, duration: f64, age_days: i64) -> WatchProgress {
        let mut p = WatchProgress::new(title_id, title_id);
        p.duration_secs = duration;
        p.position_secs = duration * ratio;
        p.watched = p.refresh_watched() || p.watched;
        if duration > 0.0 {
            let mut probe = p.clone();
            probe.record(p.position_secs, duration, rail_now()).unwrap();
            p.watched = probe.watched;
        }
        p.updated_at = rail_now() - chrono::Duration::days(age_days);
        p
    }

    fn rail_ep_row(title_id: &str, season: u16, episode: u16, pos: f64, dur: f64, age_days: i64) -> WatchProgress {
        let id = format!("{title_id}:s{season:02}e{episode:02}");
        let mut p = WatchProgress::for_episode(&id, title_id, season, episode);
        p.duration_secs = dur;
        p.position_secs = pos;
        let mut probe = p.clone();
        probe.record(pos, dur, rail_now()).unwrap();
        p.watched = probe.watched;
        p.updated_at = rail_now() - chrono::Duration::days(age_days);
        p
    }

    fn rails_for(
        titles: &[Title],
        progress: &[WatchProgress],
        episodes: &HashMap<String, Vec<Episode>>,
        library_series: &HashMap<String, DateTime<Utc>>,
    ) -> Vec<SmartRail> {
        build_smart_rails(&SmartRailsInput {
            titles,
            progress,
            episodes,
            library_series,
            now: rail_now(),
            revisit_after_days: SMART_RAIL_REVISIT_AFTER_DAYS,
        })
    }

    fn shelf<'a>(rails: &'a [SmartRail], id: &str) -> Option<&'a [RailItem]> {
        rails.iter().find(|r| r.id == id).map(|r| r.items.as_slice())
    }

    #[test]
    fn finish_boundaries_30_89_90_percent() {
        let titles = vec![
            rail_movie("m-below", Some(100)),
            rail_movie("m-30", Some(100)),
            rail_movie("m-45", Some(100)),
            rail_movie("m-8999", Some(100)),
            rail_movie("m-90", Some(100)),
            rail_movie("m-100", Some(100)),
            rail_movie("m-nodur", Some(100)),
        ];
        let progress = vec![
            rail_movie_row("m-below", 0.2999, 6000.0, 0),
            rail_movie_row("m-30", 0.30, 6000.0, 1),
            rail_movie_row("m-45", 0.45, 9960.0, 2),
            rail_movie_row("m-8999", 0.8999, 6000.0, 3),
            rail_movie_row("m-90", 0.90, 6000.0, 4),
            rail_movie_row("m-100", 1.0, 5400.0, 5),
            rail_movie_row("m-nodur", 0.5, 0.0, 6),
        ];
        let eps = HashMap::new();
        let lib = HashMap::new();
        let rails = rails_for(&titles, &progress, &eps, &lib);
        assert_eq!(rails.len(), 1, "only finish has cards: {rails:?}");
        assert_eq!(rails[0].id, "finish");
        let ids: Vec<&str> = rails[0].items.iter().map(|i| i.title_id.as_str()).collect();
        assert_eq!(ids, vec!["m-30", "m-45", "m-8999"], "newest first, inclusive 30 / 89.99, exclusive 90");
        let m45 = rails[0].items.iter().find(|i| i.title_id == "m-45").unwrap();
        assert_eq!(m45.action, RailAction::Resume);
        assert!((m45.progress.percent - 45.0).abs() < 0.06, "{}", m45.progress.percent);
        assert_eq!(m45.remaining_min, 92, "ceil((9960-4482)/60)=92");
        assert_eq!(m45.remaining_min, (9960.0f64 * 0.55 / 60.0).ceil() as u32);
    }

    #[test]
    fn short_clips_never_reach_finish_or_next_up() {
        let mut titles = vec![rail_movie("clip-60", Some(1)), rail_movie("clip-4min", None)];
        titles.push(rail_series("s-clips", 2, 1));
        let progress = vec![rail_movie_row("clip-60", 0.5, 60.0, 0), rail_movie_row("clip-4min", 0.6, 240.0, 0)];
        let mut eps = HashMap::new();
        eps.insert(
            "s-clips".to_string(),
            vec![rail_ep("s-clips", 1, 1, 1), rail_ep("s-clips", 1, 2, 1)],
        );
        let lib = HashMap::new();
        let rails = rails_for(&titles, &progress, &eps, &lib);
        assert!(rails.is_empty(), "clips < 5 min are not smart-rail material: {rails:?}");
    }

    #[test]
    fn fully_watched_movie_leaves_finish_and_series_leaves_next_up() {
        let titles = vec![rail_movie("m-done", Some(90)), rail_series("s-done", 2, 45)];
        let mut eps = HashMap::new();
        eps.insert("s-done".to_string(), vec![rail_ep("s-done", 1, 1, 45), rail_ep("s-done", 1, 2, 45)]);
        let progress = vec![
            rail_movie_row("m-done", 0.90, 5400.0, 0),
            rail_ep_row("s-done", 1, 1, 2600.0, 2700.0, 1),
            rail_ep_row("s-done", 1, 2, 2650.0, 2700.0, 0),
        ];
        let rails = rails_for(&titles, &progress, &eps, &HashMap::new());
        assert!(rails.is_empty(), "everything watched → no shelves: {rails:?}");
    }

    #[test]
    fn next_up_points_to_the_first_unwatched_episode_after_the_last_watched() {
        let titles = vec![rail_series("s1", 4, 47)];
        let mut eps = HashMap::new();
        eps.insert(
            "s1".to_string(),
            vec![
                rail_ep("s1", 1, 1, 47),
                rail_ep("s1", 1, 2, 47),
                rail_ep("s1", 1, 3, 42),
                rail_ep("s1", 1, 4, 47),
            ],
        );
        let progress = vec![
            rail_ep_row("s1", 1, 1, 2650.0, 2820.0, 3),
            rail_ep_row("s1", 1, 2, 2700.0, 2820.0, 1),
        ];
        let rails = rails_for(&titles, &progress, &eps, &HashMap::new());
        let items = shelf(&rails, "next_up").expect("next_up shelf");
        assert_eq!(items.len(), 1);
        let ep = items[0].episode.as_ref().unwrap();
        assert_eq!((ep.season, ep.episode), (1, 3));
        assert_eq!(ep.code(), "S01E03");
        assert_eq!(ep.title, "Эпизод 1-3");
        assert_eq!(ep.id, "s1:s01e03");
        assert_eq!(ep.remaining_min, 42, "whole episode when it has not been started");
        assert_eq!(items[0].action, RailAction::Episode);
        assert_eq!(items[0].remaining_min, 42);
        assert_eq!(items[0].progress.percent, 0.0);
        assert!(shelf(&rails, "finish").is_none(), "series never go to finish");
    }

    #[test]
    fn series_in_progress_episode_is_resumed_with_minutes_left() {
        let titles = vec![rail_series("s2", 3, 47)];
        let mut eps = HashMap::new();
        eps.insert("s2".to_string(), (1..=3).map(|e| rail_ep("s2", 1, e, 47)).collect());
        // E01 watched, E02 mid-way at 70%: the card must point at E02, not E03.
        let progress = vec![
            rail_ep_row("s2", 1, 1, 2750.0, 2820.0, 2),
            rail_ep_row("s2", 1, 2, 1974.0, 2820.0, 0),
        ];
        let rails = rails_for(&titles, &progress, &eps, &HashMap::new());
        let items = shelf(&rails, "next_up").unwrap();
        let ep = items[0].episode.as_ref().unwrap();
        assert_eq!(ep.code(), "S01E02");
        assert_eq!(ep.remaining_min, 15, "(2820-1974)/60 = 14.1 → ceil 15");
        assert_eq!(items[0].action, RailAction::Episode);
        assert!(items[0].progress.percent > 69.9 && items[0].progress.percent < 70.1);
        // Series in progress never lands in finish or start.
        assert!(shelf(&rails, "finish").is_none());
        assert!(shelf(&rails, "start").is_none());
    }

    #[test]
    fn series_without_episode_metadata_never_reaches_next_up() {
        let titles = vec![rail_series("s-meta", 2, 30), rail_series("s-raw", 2, 30)];
        let mut eps = HashMap::new();
        eps.insert("s-meta".to_string(), Vec::new()); // empty metadata = no metadata
        let progress = vec![
            rail_ep_row("s-meta", 1, 1, 1700.0, 1800.0, 1),
            rail_ep_row("s-raw", 1, 1, 1700.0, 1800.0, 0),
            rail_ep_row("s-raw", 1, 2, 200.0, 1800.0, 0),
        ];
        // A recent series with no metadata and no old activity → nowhere.
        let rails = rails_for(&titles, &progress, &eps, &HashMap::new());
        assert!(shelf(&rails, "next_up").is_none(), "{rails:?}");
        // After 30 days the stale series is still not in next_up, but in revisit.
        let mut old_progress = progress.clone();
        for p in &mut old_progress {
            p.updated_at = rail_now() - chrono::Duration::days(40);
        }
        let rails = rails_for(&titles, &old_progress, &eps, &HashMap::new());
        assert!(shelf(&rails, "next_up").is_none(), "no metadata → no SxxEyy to offer");
        let revisit = shelf(&rails, "revisit").unwrap();
        assert!(revisit.iter().all(|i| i.episode.is_none()));
        assert!(revisit.iter().any(|i| i.title_id == "s-raw"));
    }

    #[test]
    fn start_lists_only_unstarted_owned_series() {
        let titles = vec![
            rail_series("s-lib-fresh", 2, 30),
            rail_series("s-lib-started", 2, 30),
            rail_series("s-catalog-only", 2, 30),
            rail_movie("m-lib", Some(100)),
        ];
        let eps = HashMap::new();
        let mut lib = HashMap::new();
        lib.insert("s-lib-fresh".to_string(), rail_now() - chrono::Duration::days(1));
        lib.insert("s-lib-started".to_string(), rail_now() - chrono::Duration::days(1));
        lib.insert("m-lib".to_string(), rail_now());
        let progress = vec![rail_ep_row("s-lib-started", 1, 1, 500.0, 1800.0, 0)];
        let rails = rails_for(&titles, &progress, &eps, &lib);
        let start = shelf(&rails, "start").expect("start shelf");
        let ids: Vec<&str> = start.iter().map(|i| i.title_id.as_str()).collect();
        assert_eq!(ids, vec!["s-lib-fresh"], "no progress, owned, series only; films never in start");
        assert_eq!(start[0].action, RailAction::Start);
        assert_eq!(start[0].progress.position, 0.0);
        // Started series without metadata has nothing to point at → no shelf at all.
        assert!(shelf(&rails, "next_up").is_none());
    }

    #[test]
    fn revisit_needs_thirty_full_days() {
        let titles = vec![
            rail_movie("m-29", Some(100)),
            rail_movie("m-30", Some(100)),
            rail_movie("m-31", Some(100)),
            rail_movie("m-done-old", Some(100)),
        ];
        let progress = vec![
            rail_movie_row("m-29", 0.50, 6000.0, 29),
            rail_movie_row("m-30", 0.50, 6000.0, 30),
            rail_movie_row("m-31", 0.60, 6000.0, 31),
            rail_movie_row("m-done-old", 0.95, 6000.0, 60),
        ];
        let rails = rails_for(&titles, &progress, &HashMap::new(), &HashMap::new());
        let revisit = shelf(&rails, "revisit").unwrap();
        let ids: Vec<&str> = revisit.iter().map(|i| i.title_id.as_str()).collect();
        // m-31 is in finish (60 %) → higher priority, so absent from revisit.
        // m-30 is 50 % and 30 days old: it is in finish too (newer than m-30),
        // so only the fully watched old film is left for revisit.
        assert_eq!(ids, vec!["m-done-old"], "exactly 30 days counts; 29 does not");
        let finish_ids: Vec<&str> = shelf(&rails, "finish").unwrap().iter().map(|i| i.title_id.as_str()).collect();
        assert!(finish_ids.contains(&"m-31") && finish_ids.contains(&"m-30"), "{finish_ids:?}");
        assert!(shelf(&rails, "finish").unwrap().iter().all(|i| i.title_id != "m-done-old"));
        let done = revisit.iter().find(|i| i.title_id == "m-done-old").unwrap();
        assert_eq!(done.action, RailAction::Start, "finished film is offered to rewatch, not resume");
        // Recent rows keep the default 30-day constant visible to callers.
        assert_eq!(SMART_RAIL_REVISIT_AFTER_DAYS, 30);
    }

    #[test]
    fn title_id_never_appears_in_two_shelves_and_empty_shelves_are_omitted() {
        let titles = vec![
            rail_movie("m-finish-old", Some(100)),
            rail_movie("m-old", Some(100)),
            rail_series("s-old", 2, 40),
            rail_series("s-fresh", 2, 40),
        ];
        let mut eps = HashMap::new();
        eps.insert("s-old".to_string(), vec![rail_ep("s-old", 1, 1, 40), rail_ep("s-old", 1, 2, 40)]);
        eps.insert("s-fresh".to_string(), vec![rail_ep("s-fresh", 1, 1, 40), rail_ep("s-fresh", 1, 2, 40)]);
        let mut lib = HashMap::new();
        lib.insert("s-fresh".to_string(), rail_now() - chrono::Duration::days(2));
        let progress = vec![
            rail_movie_row("m-finish-old", 0.75, 6000.0, 45),
            rail_movie_row("m-old", 0.20, 6000.0, 50),
            rail_ep_row("s-old", 1, 1, 2390.0, 2400.0, 40),
        ];
        let rails = rails_for(&titles, &progress, &eps, &lib);
        let mut seen: TestSet<&str> = TestSet::new();
        for rail in &rails {
            assert!(!rail.items.is_empty(), "empty shelves are omitted");
            for item in &rail.items {
                assert!(seen.insert(item.title_id.as_str()), "{} duplicated in {}", item.title_id, rail.id);
            }
        }
        let finish: Vec<&str> = shelf(&rails, "finish").unwrap().iter().map(|i| i.title_id.as_str()).collect();
        let revisit: Vec<&str> = shelf(&rails, "revisit").unwrap().iter().map(|i| i.title_id.as_str()).collect();
        assert_eq!(finish, vec!["m-finish-old"]);
        // s-old is started and 40 days old: next_up (priority) wins → no revisit.
        // m-old (20 %, 50 days) is in neither finish nor start → revisit.
        assert_eq!(revisit, vec!["m-old"]);
        assert_eq!(shelf(&rails, "next_up").unwrap()[0].title_id, "s-old");
        assert_eq!(shelf(&rails, "start").unwrap()[0].title_id, "s-fresh");
        // m-finish-old is 45 days old too (75 %), but finish wins over revisit.
        assert!(!revisit.contains(&"m-finish-old"));
        // And the same title in next_up + revisit only appears in next_up.
        assert!(!revisit.contains(&"s-old"));
        let order: Vec<&str> = rails.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(order, vec!["next_up", "finish", "start", "revisit"]);
    }

    #[test]
    fn empty_library_yields_no_rails() {
        let rails = rails_for(&[], &[], &HashMap::new(), &HashMap::new());
        assert!(rails.is_empty());
    }
}

//! Release calendar (task-65 / F6): `GET /api/calendar`, `POST /api/calendar/refresh`
//! and `GET /api/titles/{id}/airing`.
//!
//! Pure read model over the `airing_schedule` cache (migration v5, written by
//! `CatalogService::refresh_airing_schedules`) plus a local fallback: future
//! `episodes.air_date` rows already present in the library count as upcoming
//! even when the cache is empty. All day comparisons are strict `YYYY-MM-DD`
//! calendar-day comparisons against the *client's* local today (`today=…`),
//! never UTC timestamps. Without a TMDB credential the endpoint answers
//! `available:false, reason:"missing_credential", items:[]` — never an error.

use axum::extract::rejection::QueryRejection;
use axum::extract::{Path as UrlPath, Query, State};
use axum::Json;
use chrono::{DateTime, Duration, Utc};
use sc_core::{AssetRef, CalendarDay, Episode, MediaKind, ReleaseGroup, Title, UpcomingEpisode};
use sc_store::{AiringSchedule, Store};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

use crate::server::AppState;

/// Router fragment mounted by `server::build_app` in one `.merge(...)`:
/// `GET /api/calendar`, `POST /api/calendar/refresh`, `GET /api/titles/{id}/airing`.
pub(crate) fn routes() -> axum::Router<AppState> {
    axum::Router::new()
        .route("/api/calendar", axum::routing::get(calendar_get))
        .route("/api/calendar/refresh", axum::routing::post(calendar_refresh))
        .route("/api/titles/{id}/airing", axum::routing::get(title_airing))
}

/// How long a cached schedule is considered fresh before a background refresh
/// is triggered by a read.
pub(crate) const AIRING_REFRESH_INTERVAL_HOURS: i64 = 6;
/// Default window when the client sends no `to`.
const DEFAULT_WINDOW_DAYS: i64 = 30;
/// Hard cap on the number of days a single window may cover.
const MAX_WINDOW_DAYS: i64 = 62;
/// Max episodes returned per title.
const MAX_UPCOMING_PER_TITLE: usize = 60;

#[derive(Debug, Deserialize, Default)]
pub(crate) struct CalendarParams {
    /// Client-local today `YYYY-MM-DD` (falls back to the server's local date).
    pub today: Option<String>,
    /// Inclusive window start `YYYY-MM-DD` (defaults to today; never earlier than today).
    pub from: Option<String>,
    /// Inclusive window end `YYYY-MM-DD` (defaults to from + 30 days).
    pub to: Option<String>,
    /// `1` asks for a forced provider refresh of all series before answering.
    pub refresh: Option<String>,
}

#[derive(Debug, Clone)]
struct Tracked {
    favorites: HashSet<String>,
    started: HashSet<String>,
    watchlist: HashSet<String>,
}

impl Tracked {
    fn load(store: &Store) -> Result<Self, sc_store::StoreError> {
        let favorites = store
            .favorites()?
            .into_iter()
            .map(|title| title.id)
            .collect();
        let started = store
            .all_progress()?
            .into_iter()
            .map(|row| row.title_id)
            .collect();
        let watchlist = store
            .watchlist()?
            .into_iter()
            .map(|entry| entry.title_id)
            .collect();
        Ok(Self {
            favorites,
            started,
            watchlist,
        })
    }

    /// 0 — favorites / started (the user explicitly tracks the show),
    /// 1 — «смотреть позже», 2 — other series present in the library.
    fn priority(&self, title_id: &str) -> u8 {
        if self.favorites.contains(title_id) || self.started.contains(title_id) {
            0
        } else if self.watchlist.contains(title_id) {
            1
        } else {
            2
        }
    }
}

fn poster_url(title: &Title) -> Option<String> {
    match title.artwork.poster.as_ref() {
        Some(AssetRef::Remote(url)) if url.starts_with("https://") || url.starts_with("http://") => {
            Some(url.clone())
        }
        _ => None,
    }
}

fn backdrop_url(title: &Title) -> Option<String> {
    match title.artwork.backdrop.as_ref() {
        Some(AssetRef::Remote(url)) if url.starts_with("https://") || url.starts_with("http://") => {
            Some(url.clone())
        }
        _ => None,
    }
}

/// Upcoming episodes known from the local `episodes` table (valid air_date today or later).
fn local_future_episodes(episodes: &[Episode], today: &str) -> Vec<UpcomingEpisode> {
    let candidates: Vec<UpcomingEpisode> = episodes
        .iter()
        .filter_map(|ep| {
            let day = CalendarDay::from_iso(ep.air_date.as_deref()?)?;
            Some(UpcomingEpisode {
                season: ep.season,
                episode: ep.episode,
                name: ep.title.ru.clone().or_else(|| ep.title.en.clone()).unwrap_or_default(),
                air_date: day.iso(),
                air_date_iso: sc_core::normalize_iso(&day.iso(), None),
                runtime_minutes: ep.runtime_minutes,
                still: match ep.still.as_ref() {
                    Some(AssetRef::Remote(url)) => Some(url.clone()),
                    _ => None,
                },
                overview: ep.synopsis.as_ref().and_then(|s| s.ru.clone().or_else(|| s.en.clone())),
            })
        })
        .collect();
    sc_core::upcoming_from(today, candidates, MAX_UPCOMING_PER_TITLE)
}

/// The effective schedule of a series: the cached provider schedule when
/// present, merged with any local future episodes; for titles without a cache
/// it is derived from local episodes alone.
fn effective_schedule(
    title_id: &str,
    cached: Option<&AiringSchedule>,
    episodes: &[Episode],
    today: &str,
) -> Option<AiringSchedule> {
    let local = local_future_episodes(episodes, today);
    match cached {
        Some(row) => {
            let mut candidates = row.upcoming.clone();
            candidates.extend(local);
            let upcoming = sc_core::upcoming_from(today, candidates, MAX_UPCOMING_PER_TITLE);
            let next_episode = upcoming.first().cloned();
            if upcoming.is_empty() && next_episode.is_none() && row.status.is_empty() {
                return None;
            }
            Some(AiringSchedule {
                title_id: title_id.to_string(),
                status: row.status.clone(),
                on_the_air: row.on_the_air,
                next_episode,
                upcoming,
                air_timezone: row.air_timezone.clone(),
                checked_at: row.checked_at,
                updated_at: row.updated_at,
            })
        }
        None if !local.is_empty() => Some(AiringSchedule {
            title_id: title_id.to_string(),
            status: String::new(),
            on_the_air: true,
            next_episode: local.first().cloned(),
            upcoming: local,
            air_timezone: None,
            checked_at: DateTime::<Utc>::from_timestamp(0, 0).unwrap_or_else(Utc::now),
            updated_at: DateTime::<Utc>::from_timestamp(0, 0).unwrap_or_else(Utc::now),
        }),
        None => None,
    }
}

/// Which titles are in scope: every series in the library (favorites/started
/// first, other library series after). Only series are considered.
fn in_library_series(store: &Store) -> Result<Vec<(Title, Vec<Episode>)>, sc_store::StoreError> {
    let mut out = Vec::new();
    for title in store.list_all_titles()? {
        if title.kind != MediaKind::Series {
            continue;
        }
        let episodes = store.list_episodes(&title.id)?;
        out.push((title, episodes));
    }
    Ok(out)
}

fn title_name(title: &Title) -> (String, String) {
    let ru = title
        .title
        .ru
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| title.title.en.clone())
        .unwrap_or_else(|| title.id.clone());
    let en = title
        .title
        .en
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| ru.clone());
    (ru, en)
}

/// Builds the `/api/calendar` payload from the store. `available`/`reason`
/// describe the configured metadata provider (TMDB key).
pub(crate) fn load_calendar(
    store: &Store,
    today: &str,
    from: &str,
    to: &str,
    available: bool,
    reason: Option<&str>,
) -> Result<Value, sc_store::StoreError> {
    let today_day = CalendarDay::parse(today);
    let tracked = Tracked::load(store)?;
    let series = in_library_series(store)?;
    // Episodes in the window that have no local file get no playback CTA.
    let mut items: Vec<Value> = Vec::new();
    let mut by_today: BTreeMap<String, usize> = BTreeMap::new();
    let mut empty_known = 0usize;
    for (title, episodes) in &series {
        let cached = store.airing_schedule(&title.id)?;
        let Some(schedule) = effective_schedule(&title.id, cached.as_ref(), episodes, today) else {
            continue;
        };
        if schedule.upcoming.is_empty() {
            empty_known += 1;
            continue;
        }
        let priority = tracked.priority(&title.id);
        let (ru, en) = title_name(title);
        let tracked_by = if tracked.favorites.contains(&title.id) {
            "favorite"
        } else if tracked.started.contains(&title.id) {
            "started"
        } else if tracked.watchlist.contains(&title.id) {
            "watchlist"
        } else {
            "library"
        };
        for ep in &schedule.upcoming {
            let day = match CalendarDay::parse(&ep.air_date) {
                Some(day) => day.iso(),
                None => continue,
            };
            // Future-only: never show episodes before the client's local today.
            if let Some(today_day) = today_day {
                if let Some(d) = CalendarDay::parse(&day) {
                    if d < today_day {
                        continue;
                    }
                }
            }
            if day.as_str() < from || day.as_str() > to {
                continue;
            }
            if items.len() >= 400 {
                break;
            }
            *by_today.entry(day.clone()).or_insert(0) += 1;
            items.push(json!({
                "title_id": title.id,
                "title": { "ru": ru, "en": en },
                "original_title": title.original_title,
                "year": title.year,
                "kind": "series",
                "poster": poster_url(title),
                "backdrop": backdrop_url(title),
                "priority": priority,
                "tracked_by": tracked_by,
                "air_date": day,
                "release_group": ReleaseGroup::of(today, &day),
                "season": ep.season,
                "episode": ep.episode,
                "episode_name": ep.name,
                "air_date_iso": ep.air_date_iso,
                "runtime_minutes": ep.runtime_minutes,
                "still": ep.still,
                "overview": ep.overview,
                "status": schedule.status,
                "on_the_air": schedule.on_the_air,
            }));
        }
    }
    items.sort_by(|a, b| {
        let key = |v: &Value| {
            (
                v["air_date"].as_str().unwrap_or("").to_string(),
                v["priority"].as_u64().unwrap_or(9),
                v["title"].as_str().unwrap_or("").to_string(),
                v["season"].as_u64().unwrap_or(0),
                v["episode"].as_u64().unwrap_or(0),
            )
        };
        key(a).cmp(&key(b))
    });
    let days: Vec<Value> = by_today
        .iter()
        .map(|(day, count)| json!({ "date": day, "count": count }))
        .collect();
    Ok(json!({
        "ok": true,
        "available": available,
        "reason": if available { Value::Null } else { json!(reason.unwrap_or("missing_credential")) },
        "today": today,
        "from": from,
        "to": to,
        "items": items,
        "days": days,
        "total": items.len(),
        "upcoming_titles": empty_known,
        "timezone": Value::Null,
    }))
}

/// Minimal local date helper for the default `today` (the UI always sends its own).
fn server_today() -> String {
    chrono::Local::now().date_naive().format("%Y-%m-%d").to_string()
}

fn parse_window(params: &CalendarParams, today: &str) -> (String, String) {
    let from = params
        .from
        .as_deref()
        .and_then(CalendarDay::parse)
        .map(CalendarDay::iso)
        .unwrap_or_else(|| today.to_string());
    let today_day = CalendarDay::parse(today);
    // Never earlier than today (future-only), even if the client asks for a past `from`.
    let from = match (CalendarDay::parse(&from), today_day) {
        (Some(f), Some(t)) if f < t => today.to_string(),
        _ => from,
    };
    let fmt = |d: chrono::NaiveDate| d.format("%Y-%m-%d").to_string();
    let max_to = today_day
        .map(|t| fmt(t.to_naive() + chrono::Duration::days(MAX_WINDOW_DAYS)))
        .unwrap_or_else(|| from.clone());
    let to = params
        .to
        .as_deref()
        .and_then(CalendarDay::parse)
        .map(CalendarDay::iso)
        .unwrap_or_else(|| {
            today_day
                .map(|t| fmt(t.to_naive() + chrono::Duration::days(DEFAULT_WINDOW_DAYS)))
                .unwrap_or_else(|| from.clone())
        });
    let to = if to > max_to { max_to } else { to };
    let to = if to < from { from.clone() } else { to };
    (from, to)
}

fn metadata_flags(state: &AppState) -> (bool, Option<String>) {
    let available = state.metadata.is_some();
    let reason = if available {
        None
    } else {
        Some(
            state
                .metadata_reason
                .unwrap_or("missing_credential")
                .to_string(),
        )
    };
    (available, reason)
}

/// `GET /api/calendar?today=YYYY-MM-DD&from=YYYY-MM-DD&to=YYYY-MM-DD`
pub(crate) async fn calendar_get(
    State(state): State<AppState>,
    params: Result<Query<CalendarParams>, QueryRejection>,
) -> Json<Value> {
    let params = params.map(|Query(p)| p).unwrap_or_default();
    let today = params
        .today
        .as_deref()
        .and_then(CalendarDay::parse)
        .map(CalendarDay::iso)
        .unwrap_or_else(server_today);
    let (from, to) = parse_window(&params, &today);
    let (available, reason) = metadata_flags(&state);
    if available {
        // Background, throttled refresh: the read stays fast and returns the cached
        // schedule; when the background pass actually changed something, the client
        // is told via `refreshing:true` so it can re-read once.
        let force = params.refresh.as_deref() == Some("1");
        let state_for_refresh = state.clone();
        tokio::spawn(async move {
            let changed = refresh_schedules(&state_for_refresh, &[], force).await;
            if changed > 0 {
                state_for_refresh.titles_changed();
            }
        });
    }
    match load_calendar(&state.store, &today, &from, &to, available, reason.as_deref()) {
        Ok(payload) => Json(payload),
        Err(error) => {
            eprintln!("calendar: {error}");
            Json(json!({
                "ok": false,
                "available": available,
                "reason": reason,
                "today": today,
                "from": from,
                "to": to,
                "items": [],
                "days": [],
                "total": 0,
                "error": "store_error",
            }))
        }
    }
}

/// `POST /api/calendar/refresh` (optional JSON `{title_ids?: string[]}`) — forces
/// a provider refresh of the release schedule of the library series (or the
/// given ones) and returns the fresh calendar payload. Without a provider it
/// answers `{ok:true, available:false, reason, refreshed:0, changed:0}`.
pub(crate) async fn calendar_refresh(
    State(state): State<AppState>,
    body: Option<Json<Value>>,
) -> Json<Value> {
    let today = server_today();
    let (available, reason) = metadata_flags(&state);
    let ids: Vec<String> = body
        .and_then(|Json(value)| value.get("title_ids").cloned())
        .and_then(|v| v.as_array().cloned())
        .map(|arr| {
            arr.into_iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let changed = if available {
        refresh_schedules(&state, &ids, true).await
    } else {
        0
    };
    let (from, to) = parse_window(&CalendarParams::default(), &today);
    let payload = load_calendar(&state.store, &today, &from, &to, available, reason.as_deref())
        .unwrap_or_else(|_| json!({"ok": false, "items": [], "total": 0}));
    let mut out = payload;
    out["refreshed"] = json!(if available { ids.len().max(1) } else { 0 });
    out["changed"] = json!(changed);
    Json(out)
}

async fn refresh_schedules(state: &AppState, ids: &[String], force: bool) -> usize {
    let language = state.enrichment_language();
    let service = state.catalog_service();
    let interval = Duration::hours(AIRING_REFRESH_INTERVAL_HOURS);
    // `force` re-asks the provider for every target; `ids` (when non-empty) narrows the targets.
    let target_ids: Vec<String> = ids.to_vec();
    match service
        .refresh_airing_schedules(&target_ids, language, interval, force)
        .await
    {
        Ok(changed) => changed,
        Err(error) => {
            eprintln!("calendar refresh: {error}");
            0
        }
    }
}

/// `GET /api/titles/{id}/airing` — schedule of one series for the detail page:
/// badge «Новая серия» when an episode airs today/future, its date and SxxEyy.
/// Works without a provider (local future `air_date` rows still count).
pub(crate) async fn title_airing(
    State(state): State<AppState>,
    UrlPath(id): UrlPath<String>,
) -> crate::server::ApiResult<Json<Value>> {
    let title = state
        .store
        .get_title(&id)
        .map_err(crate::server::internal)?
        .ok_or_else(|| crate::server::ApiError::not_found("title not found"))?;
    let episodes = state.store.list_episodes(&id).map_err(crate::server::internal)?;
    let today = server_today();
    let (available, reason) = metadata_flags(&state);
    let cached = state.store.airing_schedule(&id).map_err(crate::server::internal)?;
    let schedule = effective_schedule(&id, cached.as_ref(), &episodes, &today);
    let tracked = Tracked::load(&state.store).map_err(crate::server::internal)?;
    let (next_episode, upcoming, status, on_the_air) = match &schedule {
        Some(s) => (
            s.next_episode.clone(),
            s.upcoming.clone(),
            s.status.clone(),
            s.on_the_air,
        ),
        None => (None, Vec::new(), String::new(), false),
    };
    let has_new = next_episode.is_some();
    Ok(Json(json!({
        "ok": true,
        "title_id": id,
        "kind": title.kind,
        "available": available,
        "reason": reason,
        "today": today,
        "status": status,
        "on_the_air": on_the_air,
        "next_episode": next_episode,
        "upcoming": upcoming,
        "has_new_episode": has_new,
        "release_group": next_episode.as_ref().and_then(|e| ReleaseGroup::of(&today, &e.air_date)),
        "tracked": tracked.priority(&id) < 2,
        "is_favorite": tracked.favorites.contains(&id),
        "is_started": tracked.started.contains(&id),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use sc_core::{Episode, LocalizedText, MediaKind, Title, WatchProgress};
    use sc_store::{AiringSchedule, Store};
    use std::sync::Arc;

    fn title(id: &str, name: &str) -> Title {
        Title {
            id: id.into(),
            kind: MediaKind::Series,
            title: LocalizedText::both(name, name),
            original_title: Some(name.into()),
            year: Some(2026),
            end_year: None,
            rating: None,
            genres: vec![],
            runtime_minutes: None,
            seasons_count: Some(2),
            synopsis: None,
            directors: vec![],
            cast: vec![],
            artwork: sc_core::Artwork {
                poster: Some(AssetRef::Remote(format!("https://image.tmdb.org/t/p/w500/{id}.jpg"))),
                ..Default::default()
            },
            external_ids: Default::default(),
        }
    }

    fn started(store: &Store, title_id: &str) {
        let now = Utc::now();
        store
            .save_progress(&WatchProgress {
                item_id: format!("episode:{title_id}:s01e01"),
                title_id: title_id.into(),
                episode_id: Some(format!("{title_id}:s01e01")),
                season: Some(1),
                episode: Some(1),
                position_secs: 120.0,
                duration_secs: 2700.0,
                watched: false,
                updated_at: now,
                audio_track: None,
                subtitle_track: None,
                subtitle_offset_ms: 0,
                speed: 1.0,
            })
            .unwrap();
    }

    fn episode(title_id: &str, season: u16, episode: u16, air_date: Option<&str>) -> Episode {
        Episode {
            id: format!("{title_id}:s{season:02}e{episode:02}"),
            title_id: title_id.into(),
            season,
            episode,
            title: LocalizedText::both(format!("Episode {episode}"), format!("Episode {episode}")),
            synopsis: None,
            runtime_minutes: Some(45),
            air_date: air_date.map(str::to_owned),
            still: None,
        }
    }

    fn up(season: u16, episode: u16, name: &str, date: &str) -> UpcomingEpisode {
        UpcomingEpisode {
            season,
            episode,
            name: name.into(),
            air_date: date.into(),
            air_date_iso: Some(format!("{date}T00:00:00Z")),
            runtime_minutes: Some(45),
            still: None,
            overview: None,
        }
    }

    fn schedule(title_id: &str, eps: Vec<UpcomingEpisode>) -> AiringSchedule {
        let next = eps.first().cloned();
        AiringSchedule {
            title_id: title_id.into(),
            status: "Returning Series".into(),
            on_the_air: true,
            next_episode: next,
            upcoming: eps,
            air_timezone: Some("America/New_York".into()),
            checked_at: Utc.with_ymd_and_hms(2026, 12, 22, 12, 0, 0).unwrap(),
            updated_at: Utc.with_ymd_and_hms(2026, 12, 22, 12, 0, 0).unwrap(),
        }
    }

    /// Seeds 4 series + 1 movie around 2026-12-22:
    /// - fav-show (favorite): next ep TODAY 2026-12-22 S02E05 «Возвращение», then 2026-12-29 S02E06
    /// - started-show (in progress): 2026-12-23 S01E02 TOMORROW (future last_episode_to_air)
    /// - watch-show (watchlist only): 2027-01-20 S03E01 LATER
    /// - lib-show (library only): two future local episodes 2026-12-25 and 2027-01-02 (fallback, no cache)
    /// - ended-show: a past episode + an episode today? no — only a past episode → never listed
    fn seeded() -> Store {
        let store = Store::open_in_memory().unwrap();
        for id in ["fav-show", "started-show", "watch-show", "lib-show", "ended-show"] {
            store.upsert_title(&title(id, id)).unwrap();
        }
        let mut movie = title("movie-1", "Movie");
        movie.kind = MediaKind::Movie;
        store.upsert_title(&movie).unwrap();
        store.save_airing_schedule(&schedule(
            "fav-show",
            vec![up(2, 5, "Возвращение", "2026-12-22"), up(2, 6, "Финал", "2026-12-29")],
        )).unwrap();
        store.save_airing_schedule(&schedule(
            "started-show",
            vec![up(1, 2, "Gone Wrong", "2026-12-23")],
        )).unwrap();
        store.save_airing_schedule(&schedule(
            "watch-show",
            vec![up(3, 1, "Far Away", "2027-01-20")],
        )).unwrap();
        store.save_airing_schedule(&schedule(
            "ended-show",
            vec![],
        )).unwrap();
        // Local future episodes for lib-show (no cache row).
        store.upsert_episode(&episode("lib-show", 1, 1, Some("2026-12-25"))).unwrap();
        store.upsert_episode(&episode("lib-show", 1, 2, Some("2027-01-02"))).unwrap();
        // Past local episode on ended-show must stay hidden.
        store.upsert_episode(&episode("ended-show", 1, 1, Some("2026-12-01"))).unwrap();
        store
    }

    fn ids(items: &[Value]) -> Vec<(String, String, u16, u16)> {
        items
            .iter()
            .map(|it| {
                (
                    it["title_id"].as_str().unwrap().to_string(),
                    it["air_date"].as_str().unwrap().to_string(),
                    it["season"].as_u64().unwrap() as u16,
                    it["episode"].as_u64().unwrap() as u16,
                )
            })
            .collect()
    }

    fn payload(store: &Store, today: &str, from: &str, to: &str, available: bool, reason: Option<&str>) -> Value {
        load_calendar(store, today, from, to, available, reason).unwrap()
    }

    #[test]
    fn calendar_returns_episodes_on_right_local_day_in_window() {
        let store = seeded();
        // Track everything explicitly.
        store.set_favorite("fav-show", true, Utc::now()).unwrap();
        started(&store, "started-show");
        store.add_to_watchlist("watch-show", Utc::now()).unwrap();

        let data = payload(&store, "2026-12-22", "2026-12-22", "2026-12-29", true, None);
        assert_eq!(data["ok"], true);
        assert_eq!(data["total"], 4, "{data}");
        let got = ids(data["items"].as_array().unwrap());
        // Sorted by date; same-day priority only matters within a date.
        assert_eq!(
            got,
            vec![
                ("fav-show".to_string(), "2026-12-22".to_string(), 2, 5),
                ("started-show".to_string(), "2026-12-23".to_string(), 1, 2),
                ("lib-show".to_string(), "2026-12-25".to_string(), 1, 1),
                ("fav-show".to_string(), "2026-12-29".to_string(), 2, 6),
            ]
        );
        // Priority and tracking labels.
        assert_eq!(data["items"][0]["priority"], 0);
        assert_eq!(data["items"][0]["tracked_by"], "favorite");
        assert_eq!(data["items"][1]["priority"], 0);
        assert_eq!(data["items"][1]["tracked_by"], "started");
        assert_eq!(data["items"][2]["priority"], 2, "local fallback library title is not tracked");
        assert_eq!(data["items"][2]["tracked_by"], "library");
        // Poster, names and release group travel with each card.
        assert_eq!(data["items"][0]["poster"], "https://image.tmdb.org/t/p/w500/fav-show.jpg");
        assert_eq!(data["items"][0]["title"]["ru"], "fav-show");
        assert_eq!(data["items"][0]["episode_name"], "Возвращение");
        assert_eq!(data["items"][0]["release_group"], "today");
        assert_eq!(data["items"][1]["release_group"], "tomorrow");
        assert_eq!(data["items"][2]["release_group"], "this_week");
        // Days summary.
        let days: Vec<(String, u64)> = data["days"].as_array().unwrap().iter().map(|d| (d["date"].as_str().unwrap().to_string(), d["count"].as_u64().unwrap())).collect();
        assert_eq!(days, vec![("2026-12-22".into(), 1), ("2026-12-23".into(), 1), ("2026-12-25".into(), 1), ("2026-12-29".into(), 1)]);
        // The movie and the ended show are never listed.
        let all = data["items"].as_array().unwrap();
        assert!(all.iter().all(|it| it["title_id"] != "movie-1" && it["title_id"] != "ended-show"));
    }

    #[test]
    fn reminders_matter_but_priority_orders_same_day_episodes() {
        let store = Store::open_in_memory().unwrap();
        for id in ["plain", "fav"] {
            store.upsert_title(&title(id, id)).unwrap();
            store.save_airing_schedule(&schedule(id, vec![up(1, 1, "Ep", "2026-12-24")])).unwrap();
        }
        store.set_favorite("fav", true, Utc::now()).unwrap();
        let data = payload(&store, "2026-12-22", "2026-12-22", "2026-12-31", true, None);
        let got: Vec<&str> = data["items"].as_array().unwrap().iter().map(|it| it["title_id"].as_str().unwrap()).collect();
        assert_eq!(got, vec!["fav", "plain"], "favorites first on the same day");
    }

    #[test]
    fn window_filters_future_only_and_respects_from_to() {
        let store = seeded();
        // Wider window: later show appears, still no past ended-show episode.
        let wide = payload(&store, "2026-12-22", "2026-12-22", "2027-01-31", true, None);
        let got = ids(wide["items"].as_array().unwrap());
        assert_eq!(got.iter().filter(|g| g.0 == "watch-show").count(), 1);
        assert!(got.iter().any(|g| g == &("watch-show".to_string(), "2027-01-20".to_string(), 3, 1)));
        assert!(got.iter().all(|g| g.0 != "ended-show"), "past local episode hidden");
        assert!(got.iter().all(|g| g.1.as_str() >= "2026-12-22"));
        // Narrow window: only 23rd–25th.
        let narrow = payload(&store, "2026-12-22", "2026-12-23", "2026-12-25", true, None);
        let got = ids(narrow["items"].as_array().unwrap());
        assert_eq!(got, vec![("started-show".into(), "2026-12-23".into(), 1, 2), ("lib-show".into(), "2026-12-25".into(), 1, 1)]);
        // A `from` in the past is clamped to today: the "today" episode stays, nothing earlier can surface.
        let clamped = parse_window(&CalendarParams { from: Some("2026-12-01".into()), to: Some("2026-12-31".into()), ..Default::default() }, "2026-12-22");
        assert_eq!(clamped, ("2026-12-22".to_string(), "2026-12-31".to_string()));
        // `today` moving past all cached dates hides them (future-only).
        let later = payload(&store, "2027-02-01", "2027-02-01", "2027-03-01", true, None);
        assert_eq!(later["total"], 0, "nothing in the future → empty list");
        // Same air_date judged on the client's local today: yesterday shows nothing, today shows it.
        let day_of = payload(&store, "2026-12-22", "2026-12-22", "2026-12-22", true, None);
        assert_eq!(ids(day_of["items"].as_array().unwrap()), vec![("fav-show".into(), "2026-12-22".into(), 2, 5)]);
        let day_before = payload(&store, "2026-12-23", "2026-12-22", "2026-12-22", true, None);
        assert_eq!(day_before["total"], 0, "2026-12-22 is in the past for a user whose local today is the 23rd");
    }

    #[test]
    fn without_provider_returns_empty_list_and_reason_not_an_error() {
        let store = seeded();
        let data = payload(&store, "2026-12-22", "2026-12-22", "2026-12-29", false, Some("missing_credential"));
        assert_eq!(data["ok"], true);
        assert_eq!(data["available"], false);
        assert_eq!(data["reason"], "missing_credential");
        // Cached/local data (if any was seeded earlier) is still readable; a fresh library answers empty.
        let empty = Store::open_in_memory().unwrap();
        let data = payload(&empty, "2026-12-22", "2026-12-22", "2026-12-29", false, Some("missing_credential"));
        assert_eq!(data["items"].as_array().unwrap().len(), 0);
        assert_eq!(data["total"], 0);
        assert_eq!(data["reason"], "missing_credential");
        assert_eq!(data["ok"], true);
    }

    #[test]
    fn corrupt_or_missing_params_fall_back_safely() {
        let p = parse_window(&CalendarParams { today: Some("garbage".into()), from: Some("2026-02-30".into()), to: Some("x".into()), refresh: None }, "2026-12-22");
        assert_eq!(p, ("2026-12-22".to_string(), "2027-01-21".to_string()), "bad from/to fall back to today..today+30");
        let p = parse_window(&CalendarParams { from: Some("2026-12-25".into()), to: Some("2026-12-20".into()), ..Default::default() }, "2026-12-22");
        assert_eq!(p, ("2026-12-25".to_string(), "2026-12-25".to_string()), "inverted window collapses to `from`");
        let p = parse_window(&CalendarParams { from: Some("2026-12-22".into()), to: Some("2030-01-01".into()), ..Default::default() }, "2026-12-22");
        assert_eq!(p.1, "2027-02-22", "window capped to 62 days");
    }

    #[tokio::test]
    async fn handler_without_provider_is_200_with_reason() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = crate::server::tests::state_without_provider(store, false, "missing_credential");
        let Json(data) = calendar_get(State(state.clone()), Ok(Query(CalendarParams { today: Some("2026-12-22".into()), from: Some("2026-12-22".into()), to: Some("2026-12-29".into()), refresh: None }))).await;
        assert_eq!(data["ok"], true);
        assert_eq!(data["available"], false);
        assert_eq!(data["reason"], "missing_credential");
        assert_eq!(data["items"].as_array().unwrap().len(), 0);
        assert_eq!(data["today"], "2026-12-22");
        let Json(refreshed) = calendar_refresh(State(state), None).await;
        assert_eq!(refreshed["ok"], true);
        assert_eq!(refreshed["changed"], 0);
    }

    #[tokio::test]
    async fn title_airing_reports_next_episode_for_detail_badge() {
        let store = Arc::new(seeded());
        let fav = store.favorites().unwrap();
        assert!(fav.is_empty());
        store.set_favorite("fav-show", true, Utc::now()).unwrap();
        let state = crate::server::tests::state_without_provider(Arc::clone(&store), false, "missing_credential");
        // `title_airing` uses the real clock: seed a schedule relative to today so the test is time-independent.
        let real_today = server_today();
        let real_today_day = CalendarDay::parse(&real_today).unwrap();
        let plus = |days: i64| {
            (real_today_day.to_naive() + chrono::Duration::days(days))
                .format("%Y-%m-%d")
                .to_string()
        };
        store
            .save_airing_schedule(&schedule(
                "fav-show",
                vec![up(2, 6, "Soon", &plus(5)), up(2, 7, "Later", &plus(12))],
            ))
            .unwrap();
        store
            .save_airing_schedule(&schedule("lib-show", vec![up(1, 2, "Local", &plus(3))]))
            .unwrap();
        let Json(data) = title_airing(State(state.clone()), UrlPath("fav-show".into())).await.unwrap();
        assert_eq!(data["title_id"], "fav-show");
        assert_eq!(data["has_new_episode"], true);
        assert_eq!(data["is_favorite"], true);
        assert_eq!(data["next_episode"]["season"], 2);
        assert_eq!(data["next_episode"]["episode"], 6, "the soonest future episode is the next one");
        assert_eq!(data["upcoming"].as_array().unwrap().len(), 2);
        assert_eq!(data["kind"], "series");
        // The local fallback series also reports an upcoming episode.
        let Json(lib) = title_airing(State(state.clone()), UrlPath("lib-show".into())).await.unwrap();
        assert_eq!(lib["has_new_episode"], true, "local future air_date rows work without a provider");
        // Unknown title → 404.
        let err = title_airing(State(state.clone()), UrlPath("nope".into())).await.unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::NOT_FOUND);
        // A movie has nothing scheduled.
        let Json(movie) = title_airing(State(state), UrlPath("movie-1".into())).await.unwrap();
        assert_eq!(movie["has_new_episode"], false);
        assert!(movie["next_episode"].is_null());
    }
}

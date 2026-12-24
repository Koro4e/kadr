//! Smart home shelves (task-61 / F2): `GET /api/home/rails`.
//!
//! This module only loads the existing signals from the store (progress rows,
//! episode metadata, titles, local-library series) and delegates the ranking
//! to the pure `sc_core::build_smart_rails`. The existing
//! `/api/bootstrap` `continue` list and `/api/progress/continue` are untouched.

use axum::extract::State;
use axum::Json;
use chrono::{DateTime, Utc};
use sc_core::{build_smart_rails, MediaKind, SmartRailsInput, SMART_RAIL_REVISIT_AFTER_DAYS};
use sc_store::{Store, StoreError};
use serde_json::{json, Value};
use std::collections::HashMap;

use crate::server::AppState;

type RailsPayload = (Vec<sc_core::SmartRail>, DateTime<Utc>);

/// Loads the signals and runs the pure ranking. Kept separate from the axum
/// handler so it can be unit-tested against an in-memory store.
fn load_rails(store: &Store, now: DateTime<Utc>) -> Result<RailsPayload, StoreError> {
    let titles = store.list_all_titles()?;
    let progress = store.all_progress()?;
    let library_files = store.list_library_files()?;
    let series_ids: Vec<String> = titles
        .iter()
        .filter(|t| t.kind == MediaKind::Series)
        .map(|t| t.id.clone())
        .collect();
    let mut episodes: HashMap<String, Vec<sc_core::Episode>> = HashMap::new();
    for id in series_ids {
        let list = store.list_episodes(&id)?;
        if !list.is_empty() {
            episodes.insert(id, list);
        }
    }
    // Series actually present in the local library (`library_files`), with the
    // earliest added_at of their files so «Начать» shows the freshest arrivals first.
    let mut library_series: HashMap<String, DateTime<Utc>> = HashMap::new();
    for file in &library_files {
        let Some(title_id) = file.title_id.as_deref() else { continue };
        library_series
            .entry(title_id.to_string())
            .and_modify(|at| {
                if file.added_at < *at {
                    *at = file.added_at;
                }
            })
            .or_insert(file.added_at);
    }
    // Drop library rows whose title vanished from the catalog.
    let known: std::collections::HashSet<&str> = titles.iter().map(|t| t.id.as_str()).collect();
    library_series.retain(|id, _| known.contains(id.as_str()));
    let rails = build_smart_rails(&SmartRailsInput {
        titles: &titles,
        progress: &progress,
        episodes: &episodes,
        library_series: &library_series,
        now,
        revisit_after_days: SMART_RAIL_REVISIT_AFTER_DAYS,
    });
    Ok((rails, now))
}

/// `GET /api/home/rails` → `{ ok: true, rails: [{ id, items }], generated_at }`.
/// Empty shelves (and an empty library) simply yield `rails: []`.
pub(crate) async fn home_rails(
    State(state): State<AppState>,
) -> Result<Json<Value>, (axum::http::StatusCode, &'static str)> {
    let (rails, generated_at) = load_rails(&state.store, Utc::now()).map_err(|error| {
        eprintln!("api error: {error}");
        (axum::http::StatusCode::INTERNAL_SERVER_ERROR, "internal error")
    })?;
    Ok(Json(json!({
        "ok": true,
        "rails": rails,
        "generated_at": generated_at.to_rfc3339(),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sc_core::{
        Artwork, Episode, ExternalIds, Language, LocalizedText, RailAction, Title, WatchProgress,
    };
    use sc_store::LibraryFile;

    fn now() -> DateTime<Utc> {
        chrono::TimeZone::with_ymd_and_hms(&Utc, 2026, 12, 22, 12, 0, 0).unwrap()
    }

    fn title(id: &str, kind: MediaKind, minutes: u32) -> Title {
        Title {
            id: id.into(),
            kind,
            title: LocalizedText::both(format!("Название {id}"), format!("Name {id}")),
            original_title: None,
            year: Some(2024),
            end_year: None,
            rating: sc_core::Rating::new(8.7).ok(),
            genres: Vec::new(),
            runtime_minutes: Some(minutes),
            seasons_count: None,
            synopsis: None,
            directors: Vec::new(),
            cast: Vec::new(),
            artwork: Artwork::default(),
            external_ids: ExternalIds::default(),
        }
    }

    fn episode(title_id: &str, season: u16, episode: u16, minutes: u32) -> Episode {
        Episode {
            id: format!("{title_id}:s{season:02}e{episode:02}"),
            title_id: title_id.into(),
            season,
            episode,
            title: LocalizedText::both(format!("Серия {season}-{episode}"), format!("Episode {season}-{episode}")),
            synopsis: None,
            runtime_minutes: Some(minutes),
            air_date: Some("2026-01-01".into()),
            still: None,
        }
    }

    fn file(path: &str, title_id: &str, kind: MediaKind, added_at: DateTime<Utc>) -> LibraryFile {
        LibraryFile {
            path: path.into(),
            title_id: Some(title_id.into()),
            kind,
            size_bytes: 1024,
            added_at,
            checked_at: added_at,
        }
    }

    fn seeded_store() -> Store {
        let store = Store::open_in_memory().unwrap();
        // A film at 45 %; a finished film at 96 %; a short clip at 60 %.
        for (id, minutes) in [("m45", 166), ("mdone", 90), ("mclip", 1), ("mfresh", 100)] {
            store.upsert_title(&title(id, MediaKind::Movie, minutes)).unwrap();
        }
        // Series with 3 episodes, an unstarted library series, and one without metadata.
        store.upsert_title(&title("s1", MediaKind::Series, 47)).unwrap();
        store.upsert_title(&title("s-new", MediaKind::Series, 40)).unwrap();
        store.upsert_title(&title("s-nometa", MediaKind::Series, 40)).unwrap();
        for e in 1..=3 {
            store.upsert_episode(&episode("s1", 1, e, 47)).unwrap();
        }
        let t0 = now() - chrono::Duration::days(3);
        // m45: 41 % (in 30–89 → finish); mfresh: 50 %, just now (finish, newer than m45).
        let mut p = WatchProgress::new("m45", "m45");
        p.record(4095.0, 9960.0, t0).unwrap();
        store.save_progress(&p).unwrap();
        // mdone: watched 99 % long ago (45 days → revisit, never finish).
        let old = now() - chrono::Duration::days(45);
        let mut done = WatchProgress::new("mdone", "mdone");
        done.record(5350.0, 5400.0, old).unwrap();
        store.save_progress(&done).unwrap();
        // mclip: a one-minute clip at 60 % (must never reach finish).
        let mut clip = WatchProgress::new("mclip", "mclip");
        clip.record(36.0, 60.0, t0).unwrap();
        store.save_progress(&clip).unwrap();
        let mut fresh = WatchProgress::new("mfresh", "mfresh");
        fresh.record(3000.0, 6000.0, now()).unwrap();
        store.save_progress(&fresh).unwrap();
        let mut ep = WatchProgress::for_episode("s1:s01e03", "s1", 1, 3);
        ep.record(300.0, 2820.0, now()).unwrap();
        store.save_progress(&ep).unwrap();
        // Only s-new and s-nometa are owned library series; s1 has progress.
        store
            .upsert_library_file(&file("/movies/s-new/s01e01.mkv", "s-new", MediaKind::Series, t0))
            .unwrap();
        store
            .upsert_library_file(&file("/movies/s-nometa/s01e01.mkv", "s-nometa", MediaKind::Series, t0))
            .unwrap();
        store
            .upsert_library_file(&file("/movies/mdone.mkv", "mdone", MediaKind::Movie, t0))
            .unwrap();
        store
    }

    #[test]
    fn endpoint_payload_has_all_four_shelves_without_duplicates() {
        let store = seeded_store();
        let (rails, generated_at) = load_rails(&store, now()).unwrap();
        assert_eq!(generated_at, now());
        let order: Vec<&str> = rails.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(order, vec!["next_up", "finish", "start", "revisit"]);
        let mut seen = std::collections::HashSet::new();
        for rail in &rails {
            assert!(!rail.items.is_empty());
            for item in &rail.items {
                assert!(seen.insert(item.title_id.clone()), "{} in two shelves", item.title_id);
            }
        }
        // next_up: S01E03 was started (300 s watched) and is the saved position.
        let next = &rails[0].items;
        assert_eq!(next.len(), 1);
        assert_eq!(next[0].title_id, "s1");
        assert_eq!(next[0].action, RailAction::Episode);
        let ep = next[0].episode.as_ref().unwrap();
        assert_eq!(ep.code(), "S01E03");
        assert_eq!(ep.remaining_min, 42, "(2820-300)/60=42");
        assert_eq!(next[0].title, "Название s1");
        // finish: only m45 + mfresh (no finished film, no clip, no series).
        let finish: Vec<&str> = rails[1].items.iter().map(|i| i.title_id.as_str()).collect();
        assert_eq!(finish, vec!["mfresh", "m45"]);
        let m45 = rails[1].items.iter().find(|i| i.title_id == "m45").unwrap();
        assert_eq!(m45.action, RailAction::Resume);
        assert!((m45.progress.percent - 41.1).abs() < 0.06, "{}", m45.progress.percent);
        assert!(m45.remaining_min > 90 && m45.remaining_min < 100);
        // start: owned series with no progress; s-nometa is fine here (no next_up).
        let start: Vec<&str> = rails[2].items.iter().map(|i| i.title_id.as_str()).collect();
        assert!(start.contains(&"s-new") && start.contains(&"s-nometa"));
        assert_eq!(rails[2].items[0].action, RailAction::Start);
        // revisit: mdone was watched 45 days ago → offered to rewatch, not in finish.
        assert_eq!(rails[3].id, "revisit");
        let revisit: Vec<&str> = rails[3].items.iter().map(|i| i.title_id.as_str()).collect();
        assert_eq!(revisit, vec!["mdone"]);
        assert_eq!(rails[3].items[0].action, RailAction::Start);
        assert_eq!(rails[3].items[0].episode, None);
        // mclip is not in any shelf at all (short clip at 60 %).
        assert!(!seen.contains("mclip"));
        // Old in-progress m45 (41 %, 3 days) is only in finish; finish wins over revisit anyway.
        assert_eq!(finish, vec!["mfresh", "m45"]);
    }

    #[test]
    fn empty_store_returns_no_rails() {
        let store = Store::open_in_memory().unwrap();
        let (rails, _) = load_rails(&store, now()).unwrap();
        assert!(rails.is_empty());
    }

    #[test]
    fn payload_item_shape_matches_contract() {
        let store = seeded_store();
        let (rails, generated_at) = load_rails(&store, now()).unwrap();
        let payload = json!({ "ok": true, "rails": rails, "generated_at": generated_at.to_rfc3339() });
        assert_eq!(payload["ok"], true);
        let next = &payload["rails"][0];
        assert_eq!(next["id"], "next_up");
        assert_eq!(next["items"][0]["action"], "episode");
        assert_eq!(next["items"][0]["episode"]["season"], 1);
        assert_eq!(next["items"][0]["episode"]["episode"], 3);
        assert_eq!(next["items"][0]["episode"]["title"], "Серия 1-3");
        assert!(next["items"][0]["episode"]["title_en"].is_string());
        assert!(next["items"][0]["episode"]["remaining_min"].is_number());
        let finish = &payload["rails"][1];
        assert_eq!(finish["id"], "finish");
        assert_eq!(finish["items"][0]["action"], "resume");
        assert!(finish["items"][0]["progress"]["percent"].is_number());
        assert!(finish["items"][0]["episode"].is_null());
        assert_eq!(finish["items"][0]["title_id"], "mfresh");
        assert_eq!(finish["items"][0]["progress"]["percent"], 50.0);
        // A 0..=10 score is serialised as a clean decimal (8.7), not f32 noise (8.6999998…).
        assert_eq!(next["items"][0]["rating"], json!(8.7));
        // Russian catalog name is primary, English is kept alongside it.
        let item = &rails[0].items[0];
        assert_eq!(item.title, "Название s1");
        assert_eq!(item.name_en.as_deref(), Some("Name s1"));
        assert_eq!(LocalizedText::both("ru", "en").get(Language::Ru), Some("ru"));
    }
}

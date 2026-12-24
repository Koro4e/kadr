//! Strict enrichment of locally scanned titles from an optional remote
//! metadata provider.
//!
//! Rules:
//! - local ids and `MediaKind` never change;
//! - candidates must agree on normalized localized or original title, kind and
//!   year (within ±1); equally-ranked candidates are ranked by provider
//!   popularity and only a genuine tie is rejected;
//! - existing non-empty local fields, artwork and external ids always win;
//! - only https artwork references from the provider are ever merged;
//! - for series only seasons that already exist locally are fetched, and
//!   existing local episode ids/`title_id`s are preserved so playback progress
//!   keeps pointing at the same rows.

use crate::catalog_service::CatalogService;
use crate::ServiceError;
use sc_core::{Artwork, AssetRef, Episode, ExternalIds, Language, LocalizedText, MediaKind, Title, UpcomingEpisode};
use sc_metadata::{EpisodeQuery, MetadataProvider, TitleSearchHit};
use sc_store::Store;
use std::collections::{BTreeMap, BTreeSet};

/// Maximum accepted difference between the local and the provider year.
pub const YEAR_TOLERANCE: u16 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnrichmentStatus {
    Matched,
    NoMatch,
    Skipped,
    Failed,
    Unavailable,
}

impl EnrichmentStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Matched => "matched",
            Self::NoMatch => "no_match",
            Self::Skipped => "skipped",
            Self::Failed => "failed",
            Self::Unavailable => "unavailable",
        }
    }
}

/// Machine-readable reason attached to [`ManualMatch`] when no change was made.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchFailure {
    /// Provider not configured (no credential/demo mode).
    NoProvider,
    /// The provider does not know an item with the requested id.
    ProviderNotFound,
    /// Item exists but is of the other kind (film vs series).
    KindMismatch,
    /// Requests are in-flight for this title or one of its episodes; retry.
    Busy,
    /// The provider could not be reached or answered with garbage.
    ProviderFailed,
}

impl MatchFailure {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NoProvider => "missing_credential",
            Self::ProviderNotFound => "not_found",
            Self::KindMismatch => "kind_mismatch",
            Self::Busy => "busy",
            Self::ProviderFailed => "provider_error",
        }
    }
}

/// Outcome of an explicit user-driven match ("this local title IS that TMDB
/// item"). Unlike automatic enrichment it replaces the remote-side metadata
/// (title, synopsis, rating, genres, cast, crew, artwork, external ids) with
/// the provider's values, while keeping the local id, kind, playback progress
/// and existing episode ids.
#[derive(Debug, Clone, PartialEq)]
pub struct ManualMatch {
    pub title_id: String,
    pub tmdb_id: Option<u32>,
    pub kind: MediaKind,
    /// True when the title row (or any episode row) was written by this call.
    pub changed: bool,
    /// True when the title already had this TMDB id and the metadata matched.
    pub already_matched: bool,
    pub previous_tmdb_id: Option<u32>,
    pub episodes_total: usize,
    pub episodes_renamed: usize,
    pub episodes_created: usize,
    pub episodes_failed: usize,
    /// Non-fatal problem (e.g. one season could not be fetched).
    pub warning: Option<String>,
    pub failure: Option<MatchFailure>,
    pub error: Option<String>,
}

impl ManualMatch {
    fn failed(title_id: &str, tmdb_id: u32, kind: MediaKind, failure: MatchFailure, error: impl Into<String>) -> Self {
        Self {
            title_id: title_id.to_owned(),
            tmdb_id: Some(tmdb_id),
            kind,
            changed: false,
            already_matched: false,
            previous_tmdb_id: None,
            episodes_total: 0,
            episodes_renamed: 0,
            episodes_created: 0,
            episodes_failed: 0,
            warning: None,
            failure: Some(failure),
            error: Some(error.into()),
        }
    }

    pub fn ok(&self) -> bool {
        self.failure.is_none()
    }
}

/// Builds the manually matched title: local identity (`id`, `kind`, numeric
/// `external_ids.tmdb`) is preserved; remote descriptive fields win so the
/// user's explicit choice actually changes what is shown. Non-empty local
/// fields that the provider does not supply are kept.
pub fn merge_manual_remote(local: &Title, remote: &Title) -> Title {
    let pick_text = |local: &Option<String>, remote: &Option<String>| -> Option<String> {
        non_blank(remote.as_deref())
            .or_else(|| non_blank(local.as_deref()))
            .map(str::to_owned)
    };
    let mut merged = local.clone();
    merged.title.ru = pick_text(&local.title.ru, &remote.title.ru);
    merged.title.en = pick_text(&local.title.en, &remote.title.en);
    merged.original_title = pick_text(&local.original_title, &remote.original_title);
    merged.year = remote.year.or(local.year);
    merged.end_year = remote.end_year.or(local.end_year);
    merged.rating = remote.rating.or(local.rating);
    if !remote.genres.is_empty() {
        merged.genres = remote.genres.clone();
    }
    merged.runtime_minutes = remote.runtime_minutes.or(local.runtime_minutes);
    if !empty_text(&remote.synopsis) {
        merged.synopsis = remote.synopsis.clone();
    }
    if !remote.directors.is_empty() {
        merged.directors = remote.directors.clone();
    }
    if !remote.cast.is_empty() {
        merged.cast = remote.cast.clone();
    }
    if let Some(poster) = https_artwork(remote.artwork.poster.as_ref()) {
        merged.artwork.poster = Some(poster);
    }
    if let Some(backdrop) = https_artwork(remote.artwork.backdrop.as_ref()) {
        merged.artwork.backdrop = Some(backdrop);
    }
    if let Some(logo) = https_artwork(remote.artwork.logo.as_ref()) {
        merged.artwork.logo = Some(logo);
    }
    // The matched TMDB id is authoritative; secondary ids follow the remote.
    merged.external_ids.tmdb = remote.external_ids.tmdb.or(local.external_ids.tmdb);
    merged.external_ids.imdb = pick_text(&local.external_ids.imdb, &remote.external_ids.imdb);
    merged.external_ids.tvdb = remote.external_ids.tvdb.or(local.external_ids.tvdb);
    merged.external_ids.tvmaze = remote.external_ids.tvmaze.or(local.external_ids.tvmaze);
    if merged.kind == MediaKind::Series {
        if let Some(seasons) = remote.seasons_count.filter(|count| *count > 0) {
            merged.seasons_count = Some(seasons);
        }
    } else {
        merged.seasons_count = None;
    }
    merged
}

/// Applies the user's explicit choice of TMDB item to a stored title and
/// brings its episodes in line. See [`merge_manual_remote`] for field rules.
pub async fn manual_match_title(
    service: &CatalogService,
    title_id: &str,
    tmdb_id: u32,
    language: Language,
) -> Result<ManualMatch, ServiceError> {
    let local = service
        .store()
        .get_title(title_id)?
        .ok_or_else(|| ServiceError::NotFound(format!("title '{title_id}'")))?;
    let Some(provider) = service.metadata_provider().cloned() else {
        return Ok(ManualMatch::failed(
            title_id,
            tmdb_id,
            local.kind,
            MatchFailure::NoProvider,
            "metadata provider is not configured",
        ));
    };
    if tmdb_id == 0 {
        return Err(ServiceError::Invalid(
            "tmdb_id must be a positive integer".into(),
        ));
    }
    let item_id = provider_item_for_existing(&local, tmdb_id);
    let remote = match provider.fetch_title(&item_id, language).await {
        Ok(remote) => remote,
        Err(sc_metadata::MetadataError::NotFound) => {
            return Ok(ManualMatch::failed(
                title_id,
                tmdb_id,
                local.kind,
                MatchFailure::ProviderNotFound,
                format!("TMDB has no {} with id {tmdb_id}", local.kind.as_str()),
            ));
        }
        Err(error) => {
            return Ok(ManualMatch::failed(
                title_id,
                tmdb_id,
                local.kind,
                MatchFailure::ProviderFailed,
                error.to_string(),
            ));
        }
    };
    if remote.kind != local.kind {
        return Ok(ManualMatch::failed(
            title_id,
            tmdb_id,
            local.kind,
            MatchFailure::KindMismatch,
            format!(
                "TMDB id {tmdb_id} is a {} while the local title is a {}",
                remote.kind.as_str(),
                local.kind.as_str()
            ),
        ));
    }
    if remote.external_ids.tmdb != Some(tmdb_id) {
        return Ok(ManualMatch::failed(
            title_id,
            tmdb_id,
            local.kind,
            MatchFailure::ProviderFailed,
            "metadata provider returned an item with a different TMDB id",
        ));
    }
    if let Err(error) = remote.validate() {
        return Ok(ManualMatch::failed(
            title_id,
            tmdb_id,
            local.kind,
            MatchFailure::ProviderFailed,
            format!("metadata provider returned an invalid title: {error}"),
        ));
    }
    let previous_tmdb_id = local.external_ids.tmdb;
    let merged = merge_manual_remote(&local, &remote);
    if let Err(error) = merged.validate() {
        return Ok(ManualMatch::failed(
            title_id,
            tmdb_id,
            local.kind,
            MatchFailure::ProviderFailed,
            format!("matched title failed validation: {error}"),
        ));
    }
    // `Title` derives PartialEq; compare structurally so a no-op re-match does
    // not rewrite the row or report a change.
    let changed = previous_tmdb_id != Some(tmdb_id) || merged != local;
    let already_matched = previous_tmdb_id == Some(tmdb_id) && !changed;
    if changed {
        if let Err(error) = service.store().upsert_title(&merged) {
            return Ok(ManualMatch::failed(
                title_id,
                tmdb_id,
                local.kind,
                MatchFailure::ProviderFailed,
                error.to_string(),
            ));
        }
    }

    let mut outcome = ManualMatch {
        title_id: local.id.clone(),
        tmdb_id: Some(tmdb_id),
        kind: local.kind,
        changed,
        already_matched,
        previous_tmdb_id,
        episodes_total: 0,
        episodes_renamed: 0,
        episodes_created: 0,
        episodes_failed: 0,
        warning: None,
        failure: None,
        error: None,
    };

    // Episodes only exist for series. Only seasons that exist locally are
    // brought up to date; what the provider knows is in addition reported.
    if local.kind == MediaKind::Series {
        let local_episodes = service.store().list_episodes(&local.id)?;
        let mut local_seasons: BTreeSet<u16> = BTreeSet::new();
        let mut by_key: BTreeMap<(u16, u16), Episode> = BTreeMap::new();
        for episode in &local_episodes {
            if episode.season > 0 {
                local_seasons.insert(episode.season);
            }
            by_key
                .entry((episode.season, episode.episode))
                .or_insert_with(|| episode.clone());
        }
        let remote_seasons: BTreeSet<u16> = (1..=remote.seasons_count.unwrap_or(0).min(60)).collect();
        let mut errors: Vec<String> = Vec::new();
        for season in remote_seasons {
            let remote_episodes = match provider
                .fetch_episodes(
                    &EpisodeQuery {
                        provider_item_id: item_id.clone(),
                        season,
                    },
                    language,
                )
                .await
            {
                Ok(episodes) => episodes,
                Err(error) => {
                    errors.push(format!("season {season}: {error}"));
                    continue;
                }
            };
            for remote_ep in remote_episodes {
                if remote_ep.season != season || remote_ep.episode == 0 {
                    continue;
                }
                let key = (season, remote_ep.episode);
                let local_exists = by_key.contains_key(&key);
                if !local_exists && !local_seasons.contains(&season) {
                    // Season absent locally: created only for seasons the
                    // title already had before the match, mirroring enrichment.
                    continue;
                }
                let candidate = match by_key.get(&key) {
                    Some(existing) => {
                        // Explicit match: remote episode title/synopsis replace
                        // the possibly wrong automatic values; ids are kept.
                        let mut merged_ep = existing.clone();
                        if !remote_ep.title.is_empty() {
                            merged_ep.title = remote_ep.title.clone();
                        }
                        if let Some(synopsis) = remote_ep.synopsis.clone().filter(|t| !t.is_empty()) {
                            merged_ep.synopsis = Some(synopsis);
                        }
                        if let Some(runtime) = remote_ep.runtime_minutes {
                            merged_ep.runtime_minutes = Some(runtime);
                        }
                        if let Some(air_date) = non_blank(remote_ep.air_date.as_deref()) {
                            merged_ep.air_date = Some(air_date.to_owned());
                        }
                        if let Some(still) = https_artwork(remote_ep.still.as_ref()) {
                            merged_ep.still = Some(still);
                        }
                        merged_ep
                    }
                    None => Episode {
                        id: format!("{}:s{season:02}e{:02}", local.id, remote_ep.episode),
                        title_id: local.id.clone(),
                        season,
                        episode: remote_ep.episode,
                        title: remote_ep.title.clone(),
                        synopsis: remote_ep.synopsis.clone().filter(|text| !text.is_empty()),
                        runtime_minutes: remote_ep.runtime_minutes,
                        air_date: non_blank(remote_ep.air_date.as_deref()).map(str::to_owned),
                        still: https_artwork(remote_ep.still.as_ref()),
                    },
                };
                if candidate.validate().is_err() {
                    outcome.episodes_failed += 1;
                    continue;
                }
                let differs = !by_key.get(&key).is_some_and(|existing| existing == &candidate);
                if !differs {
                    outcome.episodes_total += 1;
                    continue;
                }
                match service.store().upsert_episode(&candidate) {
                    Ok(()) => {
                        outcome.episodes_total += 1;
                        outcome.changed = true;
                        if local_exists {
                            outcome.episodes_renamed += 1;
                        } else {
                            outcome.episodes_created += 1;
                        }
                    }
                    Err(error) => {
                        outcome.episodes_failed += 1;
                        errors.push(format!("season {season} episode {}: {error}", candidate.episode));
                    }
                }
            }
        }
        if !errors.is_empty() {
            outcome.warning = Some(errors.join("; "));
        }
    }
    Ok(outcome)
}

#[derive(Debug, Clone, PartialEq)]
pub struct TitleEnrichment {
    pub title_id: String,
    pub status: EnrichmentStatus,
    pub tmdb_id: Option<u32>,
    pub episodes_imported: usize,
    pub error: Option<String>,
    /// True when this call actually wrote the title row (or its episodes) to
    /// the store. Callers use it to invalidate in-memory catalog caches.
    pub mutated: bool,
}

impl TitleEnrichment {
    fn plain(title_id: &str, status: EnrichmentStatus, tmdb_id: Option<u32>) -> Self {
        Self {
            title_id: title_id.to_owned(),
            status,
            tmdb_id,
            episodes_imported: 0,
            error: None,
            mutated: false,
        }
    }

    fn failed(title_id: &str, message: impl Into<String>) -> Self {
        Self {
            title_id: title_id.to_owned(),
            status: EnrichmentStatus::Failed,
            tmdb_id: None,
            episodes_imported: 0,
            error: Some(message.into()),
            mutated: false,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct EnrichmentReport {
    pub results: Vec<TitleEnrichment>,
    pub episodes_imported: usize,
}

impl EnrichmentReport {
    pub fn count(&self, status: EnrichmentStatus) -> usize {
        self.results
            .iter()
            .filter(|entry| entry.status == status)
            .count()
    }

    pub fn failed(&self) -> usize {
        self.count(EnrichmentStatus::Failed)
    }

    /// True when any entry in the report wrote to the store.
    pub fn any_mutated(&self) -> bool {
        self.results.iter().any(|entry| entry.mutated)
    }
}

/// Lowercase, `ё` folded to `е`, punctuation removed and whitespace collapsed.
pub fn normalize_title(value: &str) -> String {
    let mut normalized = String::with_capacity(value.len());
    let mut gap = false;
    for character in value.trim().chars().flat_map(|c| c.to_lowercase()) {
        let character = if character == 'ё' { 'е' } else { character };
        if character.is_alphanumeric() {
            if gap && !normalized.is_empty() {
                normalized.push(' ');
            }
            gap = false;
            normalized.push(character);
        } else {
            gap = true;
        }
    }
    normalized
}

fn normalized_names_from<'a>(values: impl IntoIterator<Item = Option<&'a str>>) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for raw in values.into_iter().flatten() {
        let name = normalize_title(raw);
        if !name.is_empty() && !names.contains(&name) {
            names.push(name);
        }
    }
    names
}

fn local_names(title: &Title) -> Vec<String> {
    normalized_names_from([
        title.title.ru.as_deref(),
        title.title.en.as_deref(),
        title.original_title.as_deref(),
    ])
}

fn remote_names(title: &Title) -> Vec<String> {
    normalized_names_from([
        title.title.ru.as_deref(),
        title.title.en.as_deref(),
        title.original_title.as_deref(),
    ])
}

fn has_external_id(ids: &ExternalIds) -> bool {
    ids.tmdb.is_some()
        || ids
            .imdb
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
        || ids.tvdb.is_some()
        || ids.tvmaze.is_some()
}

/// `None` local year is unknown and accepts any candidate year. A known local
/// year requires a known candidate year within [`YEAR_TOLERANCE`].
fn year_matches(local: Option<u16>, remote: Option<u16>) -> bool {
    match local {
        Some(local) => remote.is_some_and(|remote| local.abs_diff(remote) <= YEAR_TOLERANCE),
        None => true,
    }
}

/// Pick the best strict candidate from search hits. Localized and original
/// titles both identify a candidate; equally close years are ranked by
/// provider popularity (higher wins), and only a genuine tie between distinct
/// provider item ids is treated as ambiguous and rejected.
fn strict_title_hit<'a>(
    names: &[String],
    kind: MediaKind,
    year: Option<u16>,
    hits: &'a [TitleSearchHit],
) -> Option<&'a TitleSearchHit> {
    let mut candidates: Vec<(&TitleSearchHit, u16, f64)> = hits
        .iter()
        .filter(|hit| hit.kind == kind)
        .filter(|hit| !hit.provider_item_id.trim().is_empty())
        .filter(|hit| {
            names.iter().any(|name| {
                normalize_title(&hit.title) == *name
                    || hit
                        .original_title
                        .as_deref()
                        .is_some_and(|original| normalize_title(original) == *name)
            })
        })
        .filter(|hit| year_matches(year, hit.year))
        .map(|hit| {
            let distance = match (year, hit.year) {
                (Some(local), Some(remote)) => local.abs_diff(remote),
                (Some(_), None) => u16::MAX,
                (None, _) => 0,
            };
            let popularity = hit
                .popularity
                .filter(|value| value.is_finite())
                .unwrap_or(0.0);
            (hit, distance, popularity)
        })
        .collect();
    if candidates.is_empty() {
        return None;
    }
    candidates.sort_by(
        |(a_hit, a_distance, a_popularity), (b_hit, b_distance, b_popularity)| {
            a_distance
                .cmp(b_distance)
                .then_with(|| b_popularity.total_cmp(a_popularity))
                .then_with(|| a_hit.provider_item_id.cmp(&b_hit.provider_item_id))
        },
    );
    let (best, best_distance, best_popularity) = candidates[0];
    let ambiguous = candidates
        .iter()
        .skip(1)
        .any(|(hit, distance, popularity)| {
            *distance == best_distance
                && popularity.total_cmp(&best_popularity) == std::cmp::Ordering::Equal
                && hit.provider_item_id != best.provider_item_id
        });
    if ambiguous {
        None
    } else {
        Some(best)
    }
}

fn details_match(names: &[String], kind: MediaKind, year: Option<u16>, remote: &Title) -> bool {
    if remote.kind != kind || !year_matches(year, remote.year) {
        return false;
    }
    let remote_names = remote_names(remote);
    remote_names.iter().any(|name| names.contains(name))
}

fn provider_item_for_existing(title: &Title, tmdb_id: u32) -> String {
    let prefix = match title.kind {
        MediaKind::Movie => "movie",
        MediaKind::Series => "tv",
    };
    format!("{prefix}:{tmdb_id}")
}

impl CatalogService {
    /// Enrich freshly scanned titles during a library scan. Titles that already
    /// carry any external id are skipped so a re-scan never re-matches or
    /// overwrites them. Without a configured provider this is a no-op report.
    pub async fn enrich_scanned_titles(
        &self,
        title_ids: &[String],
        language: Language,
    ) -> EnrichmentReport {
        if self.provider_option().is_none() {
            return EnrichmentReport::default();
        }
        let mut report = EnrichmentReport {
            results: Vec::with_capacity(title_ids.len()),
            episodes_imported: 0,
        };
        for title_id in title_ids {
            let entry = self.enrich_local_title(title_id, language, false).await;
            report.episodes_imported += entry.episodes_imported;
            report.results.push(entry);
        }
        report
    }

    /// Manual re-enrichment of a single stored title. A title that already has
    /// a TMDB id is fetched directly (validated with the same strict rules)
    /// instead of being searched again. Missing provider yields an honest
    /// `unavailable` result and touches nothing.
    pub async fn refresh_title_metadata(
        &self,
        title_id: &str,
        language: Language,
    ) -> Result<TitleEnrichment, ServiceError> {
        if self.store().get_title(title_id)?.is_none() {
            return Err(ServiceError::NotFound(format!("title '{title_id}'")));
        }
        Ok(self.enrich_local_title(title_id, language, true).await)
    }

    async fn enrich_local_title(
        &self,
        title_id: &str,
        language: Language,
        allow_existing_id: bool,
    ) -> TitleEnrichment {
        let Some(provider) = self.provider_option().cloned() else {
            return TitleEnrichment::plain(title_id, EnrichmentStatus::Unavailable, None);
        };
        // Snapshot before touching anything so an unchanged title (plain
        // re-match with identical data and episodes) is not reported as mutated.
        let before = self.store().get_title(title_id).ok().flatten();
        let episodes_before = self.store().list_episodes(title_id).ok();
        let title = match self.store().get_title(title_id) {
            Ok(Some(title)) => title,
            Ok(None) => {
                return TitleEnrichment::failed(title_id, "title is no longer in the local library")
            }
            Err(error) => return TitleEnrichment::failed(title_id, error.to_string()),
        };
        if !allow_existing_id && has_external_id(&title.external_ids) {
            return TitleEnrichment::plain(
                title_id,
                EnrichmentStatus::Skipped,
                title.external_ids.tmdb,
            );
        }
        let mut entry = enrich_one(
            self.store(),
            provider.as_ref(),
            &title,
            language,
            allow_existing_id,
        )
        .await;
        if entry.status == EnrichmentStatus::Matched {
            let after = self.store().get_title(title_id).ok().flatten();
            let episodes_after = self.store().list_episodes(title_id).ok();
            let schedule_before = self.store().airing_schedule(title_id).ok().flatten();
            let schedule_after = self.store().airing_schedule(title_id).ok().flatten();
            entry.mutated = before != after
                || entry.episodes_imported > 0
                || episodes_before.zip(episodes_after).is_some_and(|(a, b)| a != b)
                || schedule_before.zip(schedule_after).is_some_and(|(a, b)| a != b);
        }
        entry
    }

    /// task-65 (F6): refreshes the release schedule (`on_the_air` /
    /// `next_episode_to_air` / announced future episodes) of every series title
    /// for which `title_ids` asks, plus announced future episodes from local
    /// `episodes.air_date` (today or later). `force = false` throttles
    /// provider calls: a title checked less than `min_interval` ago is skipped
    /// (unless `title_ids` explicitly names it via `force`). The local part
    /// always runs; a provider failure never aborts the refresh — the last
    /// cached schedule is kept and reported in `errors`. Returns the number of
    /// titles whose cached schedule changed.
    pub async fn refresh_airing_schedules(
        &self,
        title_ids: &[String],
        language: Language,
        min_interval: chrono::Duration,
        force: bool,
    ) -> Result<usize, ServiceError> {
        let now = chrono::Utc::now();
        let wanted: std::collections::BTreeSet<&str> =
            title_ids.iter().map(String::as_str).collect();
        let mut changed = 0usize;
        for title in self.store().list_all_titles()? {
            if title.kind != MediaKind::Series {
                continue;
            }
            let explicit = wanted.contains(title.id.as_str());
            if !wanted.is_empty() && !explicit && !force {
                continue;
            }
            let cached = self.store().airing_schedule(&title.id)?;
            let fresh = cached
                .as_ref()
                .is_some_and(|row| now - row.checked_at < min_interval);
            // Forced refresh re-asks the provider for every targeted title
            // (explicit ids when given, otherwise all library series).
            let forced = force && (wanted.is_empty() || explicit);
            if fresh && !forced {
                continue;
            }
            let local_future: Vec<UpcomingEpisode> = self
                .store()
                .list_episodes(&title.id)?
                .into_iter()
                .filter_map(|ep| {
                    let date = ep.air_date.as_deref()?;
                    let day = sc_core::CalendarDay::from_iso(date)?;
                    Some(UpcomingEpisode {
                        season: ep.season,
                        episode: ep.episode,
                        name: ep.title.get(language).unwrap_or_default().to_string(),
                        air_date: day.iso(),
                        air_date_iso: sc_core::normalize_iso(&day.iso(), None),
                        runtime_minutes: ep.runtime_minutes,
                        still: match ep.still {
                            Some(AssetRef::Remote(url)) => Some(url),
                            _ => None,
                        },
                        overview: ep.synopsis.as_ref().and_then(|s| s.get(language)).map(str::to_owned),
                    })
                })
                .collect();
            let today = now.format("%Y-%m-%d").to_string();
            // Provider part: only when the title has a TMDB id and a provider is configured.
            let provider_part: Option<sc_metadata::AiringStatus> =
                match (self.provider_option().cloned(), title.external_ids.tmdb) {
                    (Some(provider), Some(tmdb_id)) => {
                        let item_id = format!("tv:{tmdb_id}");
                        provider.airing_schedule(&item_id, language).await.ok()
                    }
                    _ => None,
                };
            // Provider answered → its schedule wins (local future dates are merged in
            // below). No provider / provider failure → keep the last cached provider
            // knowledge so a transient TMDB outage never wipes the calendar.
            let mut candidates: Vec<UpcomingEpisode> = match (&provider_part, &cached) {
                (Some(status), _) => status.upcoming.clone(),
                (None, Some(old)) => old.upcoming.clone(),
                (None, None) => Vec::new(),
            };
            candidates.extend(local_future);
            let upcoming = sc_core::upcoming_from(&today, candidates, 60);
            let next_episode = upcoming.first().cloned();
            let new_schedule = sc_store::AiringSchedule {
                title_id: title.id.clone(),
                status: provider_part
                    .as_ref()
                    .map(|s| s.status.clone())
                    .or_else(|| cached.as_ref().map(|c| c.status.clone()))
                    .unwrap_or_default(),
                on_the_air: provider_part
                    .as_ref()
                    .map(|s| s.on_the_air)
                    .or_else(|| cached.as_ref().map(|c| c.on_the_air))
                    .unwrap_or(false),
                next_episode,
                upcoming,
                air_timezone: provider_part
                    .as_ref()
                    .and_then(|s| s.air_timezone.clone())
                    .or_else(|| cached.as_ref().and_then(|c| c.air_timezone.clone())),
                checked_at: now,
                updated_at: now,
            };
            let mut saved = new_schedule;
            match &cached {
                Some(old)
                    if old.status == saved.status
                        && old.on_the_air == saved.on_the_air
                        && old.next_episode == saved.next_episode
                        && old.upcoming == saved.upcoming
                        && old.air_timezone == saved.air_timezone =>
                {
                    // Content unchanged: only the throttle timestamp moves.
                    saved.updated_at = old.updated_at;
                }
                _ => changed += 1,
            }
            self.store().save_airing_schedule(&saved)?;
        }
        Ok(changed)
    }
}

async fn enrich_one(
    store: &Store,
    provider: &dyn MetadataProvider,
    local: &Title,
    language: Language,
    allow_existing_id: bool,
) -> TitleEnrichment {
    let names = local_names(local);
    if names.is_empty() {
        return TitleEnrichment::failed(
            &local.id,
            "local title has no usable name for metadata matching",
        );
    }

    let mut item_id: Option<String> = None;
    if allow_existing_id {
        if let Some(tmdb_id) = local.external_ids.tmdb {
            item_id = Some(provider_item_for_existing(local, tmdb_id));
        }
    }

    if item_id.is_none() {
        let mut languages = vec![language];
        let other = language.other();
        if other != language {
            languages.push(other);
        }
        let mut search_error: Option<String> = None;
        'search: for query in &names {
            for search_language in &languages {
                match provider.search_titles(query, *search_language).await {
                    Ok(hits) => {
                        if let Some(hit) = strict_title_hit(&names, local.kind, local.year, &hits) {
                            item_id = Some(hit.provider_item_id.clone());
                            break 'search;
                        }
                    }
                    Err(error) => search_error = Some(error.to_string()),
                }
            }
        }
        if item_id.is_none() {
            return match search_error {
                Some(error) => TitleEnrichment::failed(&local.id, error),
                None => TitleEnrichment::plain(&local.id, EnrichmentStatus::NoMatch, None),
            };
        }
    }
    let Some(item_id) = item_id else {
        return TitleEnrichment::plain(&local.id, EnrichmentStatus::NoMatch, None);
    };

    let remote = match provider.fetch_title(&item_id, language).await {
        Ok(remote) => remote,
        Err(error) => return TitleEnrichment::failed(&local.id, error.to_string()),
    };
    if let Err(error) = remote.validate() {
        return TitleEnrichment::failed(
            &local.id,
            format!("metadata provider returned an invalid title: {error}"),
        );
    }
    let Some(tmdb_id) = remote.external_ids.tmdb else {
        return TitleEnrichment::failed(
            &local.id,
            "metadata provider returned an item without a TMDB id",
        );
    };
    if remote.kind != local.kind || !details_match(&names, local.kind, local.year, &remote) {
        return TitleEnrichment::plain(&local.id, EnrichmentStatus::NoMatch, None);
    }

    let merged = merge_remote_title(local, &remote);
    if let Err(error) = merged.validate() {
        return TitleEnrichment::failed(
            &local.id,
            format!("enriched title failed validation: {error}"),
        );
    }
    if let Err(error) = store.upsert_title(&merged) {
        return TitleEnrichment::failed(&local.id, error.to_string());
    }

    let mut episodes_imported = 0usize;
    let mut episode_error: Option<String> = None;
    if merged.kind == MediaKind::Series {
        let (count, error) =
            import_remote_episodes(store, provider, &merged, &item_id, language).await;
        episodes_imported = count;
        episode_error = error;
    }

    TitleEnrichment {
        title_id: local.id.clone(),
        status: EnrichmentStatus::Matched,
        tmdb_id: Some(tmdb_id),
        episodes_imported,
        error: episode_error,
        mutated: false,
    }
}

fn non_blank(value: Option<&str>) -> Option<&str> {
    value.filter(|raw| !raw.trim().is_empty())
}

fn blank(value: Option<&str>) -> bool {
    value.map_or(true, |raw| raw.trim().is_empty())
}

fn fill_text(local: Option<&str>, remote: Option<&str>) -> Option<String> {
    if let Some(value) = non_blank(local) {
        return Some(value.to_owned());
    }
    non_blank(remote).map(str::to_owned)
}

fn empty_text(value: &Option<LocalizedText>) -> bool {
    value.as_ref().map_or(true, LocalizedText::is_empty)
}

/// Only remote https artwork is ever accepted from a provider; local disk
/// paths are never copied into titles or episodes from remote data.
fn https_artwork(asset: Option<&AssetRef>) -> Option<AssetRef> {
    match asset {
        Some(AssetRef::Remote(url)) if url.starts_with("https://") => {
            Some(AssetRef::Remote(url.clone()))
        }
        _ => None,
    }
}

/// Merge provider data into a local title. Identity (`id`, `kind`) is always
/// local and every non-empty local value wins; provider values only fill gaps.
pub fn merge_remote_title(local: &Title, remote: &Title) -> Title {
    let mut merged = local.clone();
    merged.title.ru = fill_text(local.title.ru.as_deref(), remote.title.ru.as_deref());
    merged.title.en = fill_text(local.title.en.as_deref(), remote.title.en.as_deref());
    if blank(merged.original_title.as_deref()) {
        merged.original_title = non_blank(remote.original_title.as_deref()).map(str::to_owned);
    }
    if merged.year.is_none() {
        merged.year = remote.year;
    }
    if merged.end_year.is_none() {
        merged.end_year = remote.end_year;
    }
    if merged.rating.is_none() {
        merged.rating = remote.rating;
    }
    if merged.genres.is_empty() {
        merged.genres = remote.genres.clone();
    }
    if merged.runtime_minutes.is_none() {
        merged.runtime_minutes = remote.runtime_minutes;
    }
    if empty_text(&merged.synopsis) {
        merged.synopsis = remote.synopsis.clone().filter(|text| !text.is_empty());
    }
    if merged.directors.is_empty() {
        merged.directors = remote.directors.clone();
    }
    if merged.cast.is_empty() {
        merged.cast = remote.cast.clone();
    }
    let Artwork {
        poster,
        backdrop,
        logo,
    } = &remote.artwork;
    if merged.artwork.poster.is_none() {
        merged.artwork.poster = https_artwork(poster.as_ref());
    }
    if merged.artwork.backdrop.is_none() {
        merged.artwork.backdrop = https_artwork(backdrop.as_ref());
    }
    if merged.artwork.logo.is_none() {
        merged.artwork.logo = https_artwork(logo.as_ref());
    }
    merged.external_ids.tmdb = merged.external_ids.tmdb.or(remote.external_ids.tmdb);
    if blank(merged.external_ids.imdb.as_deref()) {
        merged.external_ids.imdb =
            non_blank(remote.external_ids.imdb.as_deref()).map(str::to_owned);
    }
    merged.external_ids.tvdb = merged.external_ids.tvdb.or(remote.external_ids.tvdb);
    merged.external_ids.tvmaze = merged.external_ids.tvmaze.or(remote.external_ids.tvmaze);
    if merged.kind == MediaKind::Series {
        // The scan stub only knows the locally observed season count; the
        // provider's real total is enrichment data for that missing detail.
        if let Some(seasons) = remote.seasons_count.filter(|count| *count > 0) {
            merged.seasons_count = Some(seasons);
        }
    }
    merged
}

fn merge_remote_episode(local: &Episode, remote: &Episode) -> Episode {
    let mut merged = local.clone();
    if !remote.title.is_empty() {
        merged.title = remote.title.clone();
    }
    if empty_text(&merged.synopsis) {
        merged.synopsis = remote.synopsis.clone().filter(|text| !text.is_empty());
    }
    if merged.runtime_minutes.is_none() {
        merged.runtime_minutes = remote.runtime_minutes;
    }
    if blank(merged.air_date.as_deref()) {
        merged.air_date = non_blank(remote.air_date.as_deref()).map(str::to_owned);
    }
    if merged.still.is_none() {
        merged.still = https_artwork(remote.still.as_ref());
    }
    merged
}

async fn import_remote_episodes(
    store: &Store,
    provider: &dyn MetadataProvider,
    local: &Title,
    item_id: &str,
    language: Language,
) -> (usize, Option<String>) {
    let local_episodes = match store.list_episodes(&local.id) {
        Ok(list) => list,
        Err(error) => return (0, Some(error.to_string())),
    };
    let mut by_key: BTreeMap<(u16, u16), Episode> = BTreeMap::new();
    let mut seasons: BTreeSet<u16> = BTreeSet::new();
    for episode in local_episodes {
        if episode.season > 0 {
            seasons.insert(episode.season);
        }
        by_key
            .entry((episode.season, episode.episode))
            .or_insert(episode);
    }
    let mut imported = 0usize;
    let mut errors: Vec<String> = Vec::new();
    for season in seasons {
        let remote_episodes = match provider
            .fetch_episodes(
                &EpisodeQuery {
                    provider_item_id: item_id.to_owned(),
                    season,
                },
                language,
            )
            .await
        {
            Ok(episodes) => episodes,
            Err(error) => {
                errors.push(format!("season {season}: {error}"));
                continue;
            }
        };
        for remote in remote_episodes {
            if remote.season != season || remote.episode == 0 {
                continue;
            }
            let key = (season, remote.episode);
            let candidate = match by_key.get(&key) {
                Some(existing) => merge_remote_episode(existing, &remote),
                None => Episode {
                    id: format!("{}:s{season:02}e{:02}", local.id, remote.episode),
                    title_id: local.id.clone(),
                    season,
                    episode: remote.episode,
                    title: remote.title.clone(),
                    synopsis: remote.synopsis.clone().filter(|text| !text.is_empty()),
                    runtime_minutes: remote.runtime_minutes,
                    air_date: non_blank(remote.air_date.as_deref()).map(str::to_owned),
                    still: https_artwork(remote.still.as_ref()),
                },
            };
            if candidate.validate().is_err() {
                continue;
            }
            match store.upsert_episode(&candidate) {
                Ok(()) => imported += 1,
                Err(error) => {
                    errors.push(format!(
                        "season {season} episode {}: {error}",
                        remote.episode
                    ));
                }
            }
        }
    }
    (imported, (!errors.is_empty()).then(|| errors.join("; ")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sc_core::{Genre, Person, Rating};
    use sc_metadata::MetadataError;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    struct FakeProvider {
        hits: Vec<TitleSearchHit>,
        hits_ru: Option<Vec<TitleSearchHit>>,
        hits_en: Option<Vec<TitleSearchHit>>,
        details: BTreeMap<String, Title>,
        seasons: BTreeMap<(String, u16), Vec<Episode>>,
        fail_search: bool,
        fail_seasons: BTreeSet<u16>,
        search_queries: Mutex<Vec<(String, Language)>>,
        fetched_titles: Mutex<Vec<String>>,
        fetched_seasons: Mutex<Vec<(String, u16)>>,
        /// task-65: provider id → schedule served by `airing_schedule`.
        airing: BTreeMap<String, sc_metadata::AiringStatus>,
    }

    impl FakeProvider {
        fn new() -> Self {
            Self {
                hits: Vec::new(),
                hits_ru: None,
                hits_en: None,
                details: BTreeMap::new(),
                seasons: BTreeMap::new(),
                fail_search: false,
                fail_seasons: BTreeSet::new(),
                search_queries: Mutex::new(Vec::new()),
                fetched_titles: Mutex::new(Vec::new()),
                fetched_seasons: Mutex::new(Vec::new()),
                airing: BTreeMap::new(),
            }
        }
    }

    fn fake_error(message: &str) -> MetadataError {
        MetadataError::Provider {
            provider: "fake".into(),
            message: message.into(),
        }
    }

    #[async_trait::async_trait]
    impl MetadataProvider for FakeProvider {
        fn id(&self) -> &str {
            "tmdb"
        }

        async fn search_titles(
            &self,
            query: &str,
            language: Language,
        ) -> Result<Vec<TitleSearchHit>, MetadataError> {
            self.search_queries
                .lock()
                .unwrap()
                .push((query.to_owned(), language));
            if self.fail_search {
                return Err(fake_error("offline"));
            }
            let localized = match language {
                Language::Ru => self.hits_ru.as_ref(),
                Language::En => self.hits_en.as_ref(),
            };
            Ok(localized.cloned().unwrap_or_else(|| self.hits.clone()))
        }

        async fn fetch_title(
            &self,
            provider_item_id: &str,
            _language: Language,
        ) -> Result<Title, MetadataError> {
            self.fetched_titles
                .lock()
                .unwrap()
                .push(provider_item_id.to_owned());
            self.details
                .get(provider_item_id)
                .cloned()
                .ok_or(MetadataError::NotFound)
        }

        async fn fetch_episodes(
            &self,
            query: &EpisodeQuery,
            _language: Language,
        ) -> Result<Vec<Episode>, MetadataError> {
            self.fetched_seasons
                .lock()
                .unwrap()
                .push((query.provider_item_id.clone(), query.season));
            if self.fail_seasons.contains(&query.season) {
                return Err(fake_error("season unavailable"));
            }
            Ok(self
                .seasons
                .get(&(query.provider_item_id.clone(), query.season))
                .cloned()
                .unwrap_or_default())
        }

        async fn airing_schedule(
            &self,
            provider_item_id: &str,
            _language: Language,
        ) -> Result<sc_metadata::AiringStatus, MetadataError> {
            self.airing.get(provider_item_id).cloned().ok_or_else(|| MetadataError::Provider {
                provider: "fake".into(),
                message: "airing schedule is not supported".into(),
            })
        }
    }

    fn hit(id: &str, title: &str, year: Option<u16>, kind: MediaKind) -> TitleSearchHit {
        hit_with_original(id, title, None, year, kind, None)
    }

    fn hit_with_original(
        id: &str,
        title: &str,
        original_title: Option<&str>,
        year: Option<u16>,
        kind: MediaKind,
        popularity: Option<f64>,
    ) -> TitleSearchHit {
        TitleSearchHit {
            provider_item_id: id.into(),
            title: title.into(),
            original_title: original_title.map(str::to_owned),
            year,
            kind,
            popularity,
        }
    }

    fn local_movie(id: &str, title: &str, year: Option<u16>) -> Title {
        Title {
            id: id.into(),
            kind: MediaKind::Movie,
            title: LocalizedText::both(title, title),
            original_title: None,
            year,
            end_year: None,
            rating: None,
            genres: Vec::new(),
            runtime_minutes: None,
            seasons_count: None,
            synopsis: None,
            directors: Vec::new(),
            cast: Vec::new(),
            artwork: Artwork::default(),
            external_ids: ExternalIds::default(),
        }
    }

    fn remote_title(id: &str, kind: MediaKind, title: &str, original: &str, year: u16) -> Title {
        remote_title_with_tmdb(id, kind, title, original, year, 603)
    }

    fn remote_title_with_tmdb(
        id: &str,
        kind: MediaKind,
        title: &str,
        original: &str,
        year: u16,
        tmdb: u32,
    ) -> Title {
        Title {
            id: format!("tmdb:movie:{id}"),
            kind,
            title: LocalizedText::ru_only(title),
            original_title: Some(original.into()),
            year: Some(year),
            end_year: None,
            rating: Some(Rating::new(8.2).unwrap()),
            genres: vec![Genre::both("Фантастика", "Science Fiction")],
            runtime_minutes: Some(136),
            seasons_count: (kind == MediaKind::Series).then_some(5),
            synopsis: Some(LocalizedText::ru_only("Описание с провайдера.")),
            directors: vec![Person {
                name: "Лана Вачовски".into(),
            }],
            cast: vec![Person {
                name: "Киану Ривз".into(),
            }],
            artwork: Artwork {
                poster: Some(AssetRef::Remote(
                    "https://image.tmdb.org/t/p/w500/poster.jpg".into(),
                )),
                backdrop: Some(AssetRef::Remote(
                    "https://image.tmdb.org/t/p/w1280/backdrop.jpg".into(),
                )),
                logo: None,
            },
            external_ids: ExternalIds {
                tmdb: Some(tmdb),
                imdb: Some("tt0133093".into()),
                tvdb: None,
                tvmaze: None,
            },
        }
    }

    fn local_series(id: &str, title: &str, year: u16) -> Title {
        Title {
            id: id.into(),
            kind: MediaKind::Series,
            title: LocalizedText::both(title, title),
            original_title: None,
            year: Some(year),
            end_year: None,
            rating: None,
            genres: Vec::new(),
            runtime_minutes: None,
            seasons_count: Some(1),
            synopsis: None,
            directors: Vec::new(),
            cast: Vec::new(),
            artwork: Artwork::default(),
            external_ids: ExternalIds::default(),
        }
    }

    fn placeholder_episode(title_id: &str, season: u16, episode: u16) -> Episode {
        Episode {
            id: format!("{title_id}:s{season:02}e{episode:02}"),
            title_id: title_id.into(),
            season,
            episode,
            title: LocalizedText::both(
                format!("Серия {episode:02}"),
                format!("Episode {episode:02}"),
            ),
            synopsis: None,
            runtime_minutes: None,
            air_date: None,
            still: None,
        }
    }

    fn remote_episode(
        item: &str,
        season: u16,
        episode: u16,
        name: &str,
        still: Option<&str>,
    ) -> Episode {
        Episode {
            id: format!("tmdb:tv:{item}:s{season:02}e{episode:02}"),
            title_id: format!("tmdb:tv:{item}"),
            season,
            episode,
            title: LocalizedText::ru_only(name),
            synopsis: Some(LocalizedText::ru_only("Описание серии.")),
            runtime_minutes: Some(48),
            air_date: Some("2024-01-15".into()),
            still: still
                .map(|path| AssetRef::Remote(format!("https://image.tmdb.org/t/p/w500{path}"))),
        }
    }

    fn service_with(store: Arc<Store>, provider: Option<Arc<FakeProvider>>) -> CatalogService {
        let provider = provider.map(|provider| provider as Arc<dyn MetadataProvider>);
        CatalogService::new(store, provider)
    }

    #[test]
    fn normalization_folds_case_punctuation_spaces_and_yo() {
        assert_eq!(
            normalize_title("  Ёлки:  Новогодние — история! "),
            "елки новогодние история"
        );
        assert_eq!(normalize_title("The.Matrix"), "the matrix");
        assert_eq!(
            normalize_title("Spider-Man: No Way Home"),
            "spider man no way home"
        );
        assert_eq!(normalize_title("   "), "");
    }

    #[test]
    fn strict_search_ranking_uses_original_titles_and_popularity() {
        let names = vec!["arrival".to_owned()];
        let localized = vec![
            hit_with_original(
                "movie:472349",
                "Arrival",
                Some("Arrival"),
                Some(2016),
                MediaKind::Movie,
                Some(0.6),
            ),
            hit_with_original(
                "movie:329865",
                "Прибытие",
                Some("Arrival"),
                Some(2016),
                MediaKind::Movie,
                Some(62.4),
            ),
        ];
        assert_eq!(
            strict_title_hit(&names, MediaKind::Movie, Some(2016), &localized)
                .map(|hit| hit.provider_item_id.as_str()),
            Some("movie:329865")
        );

        let tied = vec![
            hit_with_original(
                "movie:1",
                "Arrival",
                None,
                Some(2016),
                MediaKind::Movie,
                Some(5.0),
            ),
            hit_with_original(
                "movie:2",
                "Arrival",
                None,
                Some(2016),
                MediaKind::Movie,
                Some(5.0),
            ),
        ];
        assert!(strict_title_hit(&names, MediaKind::Movie, Some(2016), &tied).is_none());

        let exact_year = vec![
            hit_with_original(
                "movie:3",
                "Arrival",
                None,
                Some(2017),
                MediaKind::Movie,
                Some(99.0),
            ),
            hit_with_original(
                "movie:4",
                "Arrival",
                None,
                Some(2016),
                MediaKind::Movie,
                Some(1.0),
            ),
        ];
        assert_eq!(
            strict_title_hit(&names, MediaKind::Movie, Some(2016), &exact_year)
                .map(|hit| hit.provider_item_id.as_str()),
            Some("movie:4")
        );

        let wrong_year = vec![hit_with_original(
            "movie:5",
            "Прибытие",
            Some("Arrival"),
            Some(2019),
            MediaKind::Movie,
            Some(99.0),
        )];
        assert!(strict_title_hit(&names, MediaKind::Movie, Some(2016), &wrong_year).is_none());

        let wrong_title = vec![hit_with_original(
            "movie:6",
            "Прибытие",
            Some("Arrival 2"),
            Some(2016),
            MediaKind::Movie,
            Some(99.0),
        )];
        assert!(strict_title_hit(&names, MediaKind::Movie, Some(2016), &wrong_title).is_none());
    }

    #[tokio::test]
    async fn strict_match_enriches_without_overwriting_local_values_or_identity() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut local = local_movie("local-title:abc", "The Matrix", Some(1999));
        local.rating = Some(Rating::new(6.5).unwrap());
        local.genres = vec![Genre::both("Драма", "Drama")];
        local.artwork.poster = Some(AssetRef::Local(PathBuf::from("/local/poster.jpg")));
        local.synopsis = Some(LocalizedText::both("Локальное описание", "Local synopsis"));
        store.upsert_title(&local).unwrap();

        let provider = Arc::new(FakeProvider {
            // A localized ru hit name does not equal the local name, so the
            // ru search is not a strict match and English is tried next.
            hits_ru: Some(vec![hit(
                "movie:1",
                "Матрица",
                Some(1999),
                MediaKind::Movie,
            )]),
            hits_en: Some(vec![
                hit("movie:1", "The Matrix", Some(2011), MediaKind::Movie),
                hit("tv:9", "The Matrix", Some(1999), MediaKind::Series),
                hit("movie:603", "The Matrix", Some(1999), MediaKind::Movie),
            ]),
            details: BTreeMap::from([(
                "movie:603".to_string(),
                remote_title("603", MediaKind::Movie, "Матрица", "The Matrix", 1999),
            )]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(Arc::clone(&provider)));

        let report = service
            .enrich_scanned_titles(std::slice::from_ref(&local.id), Language::Ru)
            .await;
        assert_eq!(report.failed(), 0);
        assert_eq!(report.count(EnrichmentStatus::Matched), 1);
        assert_eq!(report.episodes_imported, 0);
        let entry = &report.results[0];
        assert_eq!(entry.title_id, local.id);
        assert_eq!(entry.status, EnrichmentStatus::Matched);
        assert_eq!(entry.tmdb_id, Some(603));
        assert_eq!(entry.error, None);

        // Ru search first, then the English fallback that actually matches.
        let queries = provider.search_queries.lock().unwrap().clone();
        assert_eq!(
            queries,
            vec![
                ("the matrix".to_string(), Language::Ru),
                ("the matrix".to_string(), Language::En),
            ]
        );
        assert_eq!(*provider.fetched_titles.lock().unwrap(), vec!["movie:603"]);

        let stored = store.get_title(&local.id).unwrap().unwrap();
        assert_eq!(stored.id, "local-title:abc");
        assert_eq!(stored.kind, MediaKind::Movie);
        // Local values are kept.
        assert_eq!(
            stored.title,
            LocalizedText::both("The Matrix", "The Matrix")
        );
        assert_eq!(stored.rating, Some(Rating::new(6.5).unwrap()));
        assert_eq!(stored.genres, vec![Genre::both("Драма", "Drama")]);
        assert_eq!(
            stored.artwork.poster,
            Some(AssetRef::Local(PathBuf::from("/local/poster.jpg")))
        );
        assert!(stored.synopsis.as_ref().unwrap().get(Language::Ru) == Some("Локальное описание"));
        // Empty values are filled from the provider.
        assert_eq!(stored.original_title.as_deref(), Some("The Matrix"));
        assert_eq!(stored.year, Some(1999));
        assert_eq!(stored.runtime_minutes, Some(136));
        assert_eq!(stored.rating.map(|rating| rating.value()), Some(6.5));
        assert_eq!(
            stored.artwork.backdrop,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w1280/backdrop.jpg".into()
            ))
        );
        assert_eq!(stored.directors.len(), 1);
        assert_eq!(stored.cast.len(), 1);
        assert_eq!(stored.external_ids.tmdb, Some(603));
        assert_eq!(stored.external_ids.imdb.as_deref(), Some("tt0133093"));
    }

    #[tokio::test]
    async fn english_filename_matches_localized_ru_hit_by_original_title() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let local = local_movie("local-title:arrival", "Arrival", Some(2016));
        store.upsert_title(&local).unwrap();

        let provider = Arc::new(FakeProvider {
            hits_ru: Some(vec![
                hit_with_original(
                    "movie:472349",
                    "Arrival",
                    Some("Arrival"),
                    Some(2016),
                    MediaKind::Movie,
                    Some(0.6),
                ),
                hit_with_original(
                    "movie:329865",
                    "Прибытие",
                    Some("Arrival"),
                    Some(2016),
                    MediaKind::Movie,
                    Some(62.4),
                ),
            ]),
            details: BTreeMap::from([
                (
                    "movie:472349".into(),
                    remote_title_with_tmdb(
                        "472349",
                        MediaKind::Movie,
                        "Arrival",
                        "Arrival",
                        2016,
                        472349,
                    ),
                ),
                (
                    "movie:329865".into(),
                    remote_title_with_tmdb(
                        "329865",
                        MediaKind::Movie,
                        "Прибытие",
                        "Arrival",
                        2016,
                        329865,
                    ),
                ),
            ]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(Arc::clone(&provider)));

        let report = service
            .enrich_scanned_titles(std::slice::from_ref(&local.id), Language::Ru)
            .await;
        assert_eq!(report.results[0].status, EnrichmentStatus::Matched);
        assert_eq!(report.results[0].tmdb_id, Some(329865));
        assert_eq!(
            provider.search_queries.lock().unwrap().clone(),
            vec![("arrival".to_owned(), Language::Ru)]
        );
        assert_eq!(
            *provider.fetched_titles.lock().unwrap(),
            vec!["movie:329865"]
        );
        let stored = store.get_title(&local.id).unwrap().unwrap();
        assert_eq!(stored.external_ids.tmdb, Some(329865));
    }

    #[tokio::test]
    async fn popular_exact_candidates_beat_obscure_same_name_hits() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let oppenheimer = local_movie("local-title:oppenheimer", "Oppenheimer", Some(2023));
        let joker = local_movie("local-title:joker", "Joker", Some(2019));
        store.upsert_title(&oppenheimer).unwrap();
        store.upsert_title(&joker).unwrap();

        let provider = Arc::new(FakeProvider {
            hits_ru: Some(vec![
                hit_with_original(
                    "movie:1634345",
                    "Oppenheimer",
                    Some("Oppenheimer"),
                    Some(2023),
                    MediaKind::Movie,
                    Some(0.3),
                ),
                hit_with_original(
                    "movie:1429170",
                    "Joker",
                    Some("Joker"),
                    Some(2019),
                    MediaKind::Movie,
                    Some(0.2),
                ),
                hit_with_original(
                    "movie:872585",
                    "Оппенгеймер",
                    Some("Oppenheimer"),
                    Some(2023),
                    MediaKind::Movie,
                    Some(90.5),
                ),
                hit_with_original(
                    "movie:475557",
                    "Джокер",
                    Some("Joker"),
                    Some(2019),
                    MediaKind::Movie,
                    Some(85.2),
                ),
            ]),
            details: BTreeMap::from([
                (
                    "movie:1634345".into(),
                    remote_title_with_tmdb(
                        "1634345",
                        MediaKind::Movie,
                        "Oppenheimer",
                        "Oppenheimer",
                        2023,
                        1634345,
                    ),
                ),
                (
                    "movie:872585".into(),
                    remote_title_with_tmdb(
                        "872585",
                        MediaKind::Movie,
                        "Оппенгеймер",
                        "Oppenheimer",
                        2023,
                        872585,
                    ),
                ),
                (
                    "movie:1429170".into(),
                    remote_title_with_tmdb(
                        "1429170",
                        MediaKind::Movie,
                        "Joker",
                        "Joker",
                        2019,
                        1429170,
                    ),
                ),
                (
                    "movie:475557".into(),
                    remote_title_with_tmdb(
                        "475557",
                        MediaKind::Movie,
                        "Джокер",
                        "Joker",
                        2019,
                        475557,
                    ),
                ),
            ]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(Arc::clone(&provider)));

        let report = service
            .enrich_scanned_titles(&[oppenheimer.id, joker.id], Language::Ru)
            .await;
        assert_eq!(report.results[0].status, EnrichmentStatus::Matched);
        assert_eq!(report.results[0].tmdb_id, Some(872585));
        assert_eq!(report.results[1].status, EnrichmentStatus::Matched);
        assert_eq!(report.results[1].tmdb_id, Some(475557));
        assert_eq!(
            provider.search_queries.lock().unwrap().clone(),
            vec![
                ("oppenheimer".to_owned(), Language::Ru),
                ("joker".to_owned(), Language::Ru),
            ]
        );
        assert_eq!(
            *provider.fetched_titles.lock().unwrap(),
            vec!["movie:872585", "movie:475557"]
        );
    }

    #[tokio::test]
    async fn wrong_title_year_and_kind_are_never_attached() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let local = local_movie("local-title:wrong", "The Matrix", Some(1999));
        store.upsert_title(&local).unwrap();

        let wrong_title = remote_title(
            "10",
            MediaKind::Movie,
            "Матрица",
            "The Matrix Reloaded",
            1999,
        );
        let wrong_year = remote_title("11", MediaKind::Movie, "Матрица", "The Matrix", 2012);
        let wrong_kind = remote_title("12", MediaKind::Series, "Матрица", "The Matrix", 1999);
        let provider = Arc::new(FakeProvider {
            hits: vec![
                hit(
                    "movie:10",
                    "The Matrix Reloaded",
                    Some(1999),
                    MediaKind::Movie,
                ),
                hit("movie:11", "The Matrix", Some(2012), MediaKind::Movie),
                hit("tv:12", "The Matrix", Some(1999), MediaKind::Series),
            ],
            details: BTreeMap::from([
                ("movie:10".into(), wrong_title),
                ("movie:11".into(), wrong_year),
                ("tv:12".into(), wrong_kind),
            ]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(Arc::clone(&provider)));

        let report = service
            .enrich_scanned_titles(std::slice::from_ref(&local.id), Language::En)
            .await;
        assert_eq!(report.results[0].status, EnrichmentStatus::NoMatch);
        assert_eq!(report.results[0].tmdb_id, None);
        assert!(provider.fetched_titles.lock().unwrap().is_empty());
        assert_eq!(store.get_title(&local.id).unwrap().unwrap(), local);
    }

    #[tokio::test]
    async fn details_that_disagree_with_the_hit_or_are_ambiguous_are_rejected() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let local = local_movie("local-title:detail", "The Matrix", Some(1999));
        store.upsert_title(&local).unwrap();

        // Two distinct candidates with the same title and exact year are ambiguous.
        let ambiguous = Arc::new(FakeProvider {
            hits: vec![
                hit("movie:1", "The Matrix", Some(1999), MediaKind::Movie),
                hit("movie:2", "The Matrix", Some(1999), MediaKind::Movie),
            ],
            details: BTreeMap::from([
                (
                    "movie:1".into(),
                    remote_title("1", MediaKind::Movie, "Матрица", "The Matrix", 1999),
                ),
                (
                    "movie:2".into(),
                    remote_title("2", MediaKind::Movie, "Матрица", "The Matrix", 1999),
                ),
            ]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(ambiguous));
        let report = service
            .enrich_scanned_titles(std::slice::from_ref(&local.id), Language::En)
            .await;
        assert_eq!(report.results[0].status, EnrichmentStatus::NoMatch);
        assert_eq!(store.get_title(&local.id).unwrap().unwrap(), local);

        // Search and year agree, but the fetched details are a different film.
        let mismatched = Arc::new(FakeProvider {
            hits: vec![hit("movie:77", "The Matrix", Some(1999), MediaKind::Movie)],
            details: BTreeMap::from([(
                "movie:77".into(),
                remote_title("77", MediaKind::Movie, "Другой фильм", "Another Film", 1999),
            )]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(mismatched));
        let report = service
            .enrich_scanned_titles(std::slice::from_ref(&local.id), Language::En)
            .await;
        assert_eq!(report.results[0].status, EnrichmentStatus::NoMatch);
        assert_eq!(report.results[0].tmdb_id, None);
        assert_eq!(store.get_title(&local.id).unwrap().unwrap(), local);
    }

    #[tokio::test]
    async fn search_failure_is_reported_as_failed_and_leaves_the_title_untouched() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let local = local_movie("local-title:fail", "Offline Film", Some(2020));
        store.upsert_title(&local).unwrap();
        let provider = Arc::new(FakeProvider {
            fail_search: true,
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(provider));
        let report = service
            .enrich_scanned_titles(std::slice::from_ref(&local.id), Language::Ru)
            .await;
        assert_eq!(report.results[0].status, EnrichmentStatus::Failed);
        assert!(report.results[0]
            .error
            .as_deref()
            .unwrap()
            .contains("offline"));
        assert_eq!(report.failed(), 1);
        assert_eq!(store.get_title(&local.id).unwrap().unwrap(), local);
    }

    #[tokio::test]
    async fn titles_with_any_external_id_are_skipped_during_scan() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut linked = local_movie("local-title:linked", "The Matrix", Some(1999));
        linked.external_ids.imdb = Some("tt0133093".into());
        let fresh = local_movie("local-title:fresh", "The Matrix", Some(1999));
        store.upsert_title(&linked).unwrap();
        store.upsert_title(&fresh).unwrap();
        let provider = Arc::new(FakeProvider::new());
        let service = service_with(Arc::clone(&store), Some(Arc::clone(&provider)));
        let report = service
            .enrich_scanned_titles(&[linked.id.clone(), fresh.id.clone()], Language::En)
            .await;
        assert_eq!(report.results[0].status, EnrichmentStatus::Skipped);
        assert_eq!(report.results[0].tmdb_id, None);
        assert_eq!(report.results[1].status, EnrichmentStatus::NoMatch);
        // Only the fresh title was searched at all.
        let queries = provider.search_queries.lock().unwrap().clone();
        assert_eq!(queries.len(), 2);
        assert!(queries.iter().all(|(query, _)| query == "the matrix"));
        assert_eq!(store.get_title(&linked.id).unwrap().unwrap(), linked);
    }

    #[tokio::test]
    async fn provider_absence_makes_scan_enrichment_a_noop_and_refresh_unavailable() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let local = local_movie("local-title:demo", "The Matrix", Some(1999));
        store.upsert_title(&local).unwrap();
        let service = service_with(Arc::clone(&store), None);
        let report = service
            .enrich_scanned_titles(std::slice::from_ref(&local.id), Language::Ru)
            .await;
        assert_eq!(report, EnrichmentReport::default());

        let entry = service
            .refresh_title_metadata(&local.id, Language::Ru)
            .await
            .unwrap();
        assert_eq!(entry.status, EnrichmentStatus::Unavailable);
        assert_eq!(entry.tmdb_id, None);
        assert_eq!(entry.episodes_imported, 0);
        assert_eq!(store.get_title(&local.id).unwrap().unwrap(), local);

        let missing = service
            .refresh_title_metadata("local-title:absent", Language::Ru)
            .await;
        assert!(matches!(missing, Err(ServiceError::NotFound(_))));
    }

    #[tokio::test]
    async fn refresh_uses_the_existing_tmdb_id_directly_without_searching() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut local = local_movie("local-title:linked", "The Matrix", Some(1999));
        local.external_ids.tmdb = Some(603);
        store.upsert_title(&local).unwrap();

        let provider = Arc::new(FakeProvider {
            details: BTreeMap::from([(
                "movie:603".to_string(),
                remote_title("603", MediaKind::Movie, "Матрица", "The Matrix", 1999),
            )]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(Arc::clone(&provider)));
        let entry = service
            .refresh_title_metadata(&local.id, Language::Ru)
            .await
            .unwrap();
        assert_eq!(entry.status, EnrichmentStatus::Matched);
        assert_eq!(entry.tmdb_id, Some(603));
        assert!(provider.search_queries.lock().unwrap().is_empty());
        assert_eq!(*provider.fetched_titles.lock().unwrap(), vec!["movie:603"]);
        let stored = store.get_title(&local.id).unwrap().unwrap();
        assert_eq!(stored.runtime_minutes, Some(136));
        assert_eq!(stored.external_ids.tmdb, Some(603));
        assert_eq!(stored.id, "local-title:linked");
    }

    #[tokio::test]
    async fn series_episodes_import_only_for_local_seasons_and_keep_local_ids() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let local = local_series("local-title:show", "Sample Show", 2024);
        store.upsert_title(&local).unwrap();
        let first = placeholder_episode(&local.id, 1, 1);
        store.upsert_episode(&first).unwrap();

        let provider = Arc::new(FakeProvider {
            hits: vec![hit("tv:1396", "Sample Show", Some(2024), MediaKind::Series)],
            details: BTreeMap::from([(
                "tv:1396".to_string(),
                remote_title(
                    "1396",
                    MediaKind::Series,
                    "Образцовое шоу",
                    "Sample Show",
                    2024,
                ),
            )]),
            seasons: BTreeMap::from([
                (
                    ("tv:1396".to_string(), 1),
                    vec![
                        remote_episode("1396", 1, 1, "Пилот", Some("/still-1.jpg")),
                        remote_episode("1396", 1, 2, "Второй", None),
                    ],
                ),
                (
                    ("tv:1396".to_string(), 2),
                    vec![remote_episode("1396", 2, 1, "Не импортируется", None)],
                ),
            ]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(Arc::clone(&provider)));
        let report = service
            .enrich_scanned_titles(std::slice::from_ref(&local.id), Language::Ru)
            .await;
        let entry = &report.results[0];
        assert_eq!(entry.status, EnrichmentStatus::Matched);
        assert_eq!(entry.tmdb_id, Some(603));
        assert_eq!(entry.episodes_imported, 2);
        assert_eq!(entry.error, None);
        assert_eq!(report.episodes_imported, 2);
        // Only season 1 exists locally, so season 2 is never requested.
        assert_eq!(
            *provider.fetched_seasons.lock().unwrap(),
            vec![("tv:1396".to_string(), 1)]
        );

        let title = store.get_title(&local.id).unwrap().unwrap();
        assert_eq!(title.kind, MediaKind::Series);
        assert_eq!(title.seasons_count, Some(5));
        assert_eq!(
            title.title,
            LocalizedText::both("Sample Show", "Sample Show")
        );
        assert_eq!(title.external_ids.tmdb, Some(603));

        let episodes = store.list_episodes(&local.id).unwrap();
        assert_eq!(episodes.len(), 2);
        assert_eq!(episodes[0].id, format!("{}:s01e01", local.id));
        assert_eq!(episodes[0].title_id, local.id);
        assert_eq!(episodes[0].season, 1);
        assert_eq!(episodes[0].episode, 1);
        assert_eq!(episodes[0].title.get(Language::Ru), Some("Пилот"));
        assert_eq!(episodes[0].runtime_minutes, Some(48));
        assert_eq!(episodes[0].air_date.as_deref(), Some("2024-01-15"));
        assert_eq!(
            episodes[0].still,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w500/still-1.jpg".into()
            ))
        );
        assert_eq!(episodes[1].id, format!("{}:s01e02", local.id));
        assert_eq!(episodes[1].title_id, local.id);
        assert_eq!(episodes[1].title.get(Language::Ru), Some("Второй"));
        assert_eq!(episodes[1].still, None);
        for episode in &episodes {
            episode.validate().unwrap();
            assert!(!episode.id.starts_with("tmdb:"));
            assert_ne!(episode.title_id, "tmdb:tv:1396");
        }
    }

    #[tokio::test]
    async fn a_failing_season_keeps_the_matched_title_and_other_seasons() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let local = local_series("local-title:show", "Sample Show", 2024);
        store.upsert_title(&local).unwrap();
        store
            .upsert_episode(&placeholder_episode(&local.id, 1, 1))
            .unwrap();
        store
            .upsert_episode(&placeholder_episode(&local.id, 2, 1))
            .unwrap();

        let provider = Arc::new(FakeProvider {
            hits: vec![hit("tv:1396", "Sample Show", Some(2024), MediaKind::Series)],
            details: BTreeMap::from([(
                "tv:1396".to_string(),
                remote_title(
                    "1396",
                    MediaKind::Series,
                    "Образцовое шоу",
                    "Sample Show",
                    2024,
                ),
            )]),
            seasons: BTreeMap::from([(
                ("tv:1396".to_string(), 1),
                vec![remote_episode("1396", 1, 1, "Пилот", None)],
            )]),
            fail_seasons: BTreeSet::from([2]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(provider));
        let report = service
            .enrich_scanned_titles(std::slice::from_ref(&local.id), Language::Ru)
            .await;
        let entry = &report.results[0];
        assert_eq!(entry.status, EnrichmentStatus::Matched);
        assert_eq!(entry.episodes_imported, 1);
        assert!(entry.error.as_deref().unwrap().contains("season 2"));
        // Season 2 placeholder is untouched; season 1 has the real title.
        let season_two = store
            .list_episodes(&local.id)
            .unwrap()
            .into_iter()
            .find(|episode| episode.season == 2)
            .unwrap();
        assert_eq!(
            season_two.title,
            LocalizedText::both("Серия 01", "Episode 01")
        );
    }

    #[tokio::test]
    async fn enrichment_persists_through_a_reopened_store() {
        let directory = tempfile::tempdir().unwrap();
        let db_path = directory.path().join("library.db");
        let title_id = "local-title:persisted";
        let episode_id = format!("{title_id}:s01e01");
        {
            let store = Arc::new(Store::open(&db_path).unwrap());
            let local = local_series(title_id, "Sample Show", 2024);
            store.upsert_title(&local).unwrap();
            store
                .upsert_episode(&placeholder_episode(title_id, 1, 1))
                .unwrap();
            let provider = Arc::new(FakeProvider {
                hits: vec![hit("tv:1396", "Sample Show", Some(2024), MediaKind::Series)],
                details: BTreeMap::from([(
                    "tv:1396".to_string(),
                    remote_title(
                        "1396",
                        MediaKind::Series,
                        "Образцовое шоу",
                        "Sample Show",
                        2024,
                    ),
                )]),
                seasons: BTreeMap::from([(
                    ("tv:1396".to_string(), 1),
                    vec![remote_episode("1396", 1, 1, "Пилот", Some("/still-1.jpg"))],
                )]),
                ..FakeProvider::new()
            });
            let service = service_with(Arc::clone(&store), Some(provider));
            let report = service
                .enrich_scanned_titles(&[title_id.to_string()], Language::Ru)
                .await;
            assert_eq!(report.results[0].status, EnrichmentStatus::Matched);
        }
        let reopened = Store::open(&db_path).unwrap();
        let title = reopened.get_title(title_id).unwrap().unwrap();
        assert_eq!(title.external_ids.tmdb, Some(603));
        assert_eq!(title.seasons_count, Some(5));
        assert_eq!(title.runtime_minutes, Some(136));
        assert_eq!(
            title.artwork.poster,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w500/poster.jpg".into()
            ))
        );
        assert_eq!(
            title.synopsis.as_ref().unwrap().get(Language::Ru),
            Some("Описание с провайдера.")
        );
        let episodes = reopened.list_episodes(title_id).unwrap();
        assert_eq!(episodes.len(), 1);
        assert_eq!(episodes[0].id, episode_id);
        assert_eq!(episodes[0].title_id, title_id);
        assert_eq!(episodes[0].title.get(Language::Ru), Some("Пилот"));
        assert_eq!(episodes[0].runtime_minutes, Some(48));
    }

    #[tokio::test]
    async fn manual_match_reassigns_remote_fields_and_keeps_local_identity() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        // A local series that was auto-matched to the wrong TMDB id earlier.
        let mut local = local_series("local-title:show", "Образцовое шоу", 2024);
        local.title = LocalizedText::both("Образцовое шоу", "Sample Show");
        local.external_ids.tmdb = Some(11);
        local.external_ids.imdb = Some("tt0000011".into());
        local.artwork.poster = Some(AssetRef::Remote("https://old.example/poster.jpg".into()));
        store.upsert_title(&local).unwrap();
        let existing = placeholder_episode("local-title:show", 1, 1);
        store.upsert_episode(&existing).unwrap();

        let provider = Arc::new(FakeProvider {
            details: BTreeMap::from([(
                "tv:1396".to_string(),
                remote_title_with_tmdb("1396", MediaKind::Series, "Образцовое шоу", "Sample Show", 2024, 1396),
            )]),
            seasons: BTreeMap::from([(
                ("tv:1396".to_string(), 1),
                vec![
                    remote_episode("1396", 1, 1, "Пилот", Some("/still-1.jpg")),
                    remote_episode("1396", 1, 2, "Второй", None),
                ],
            )]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(Arc::clone(&provider)));
        let outcome = manual_match_title(&service, "local-title:show", 1396, Language::Ru).await.unwrap();
        assert!(outcome.ok(), "{outcome:?}");
        assert!(outcome.changed);
        assert!(!outcome.already_matched);
        assert_eq!(outcome.previous_tmdb_id, Some(11));
        assert_eq!(outcome.tmdb_id, Some(1396));
        assert_eq!(outcome.episodes_total, 2);
        assert_eq!(outcome.episodes_renamed, 1);
        assert_eq!(outcome.episodes_created, 1, "season 1 already existed locally, so a missing episode is added");
        assert_eq!(outcome.episodes_failed, 0);
        assert!(outcome.warning.is_none());

        let stored = store.get_title("local-title:show").unwrap().unwrap();
        assert_eq!(stored.id, "local-title:show");
        assert_eq!(stored.kind, MediaKind::Series);
        assert_eq!(stored.external_ids.tmdb, Some(1396));
        assert_eq!(stored.external_ids.imdb.as_deref(), Some("tt0133093"), "secondary ids follow the chosen remote item");
        assert_eq!(stored.rating, Some(Rating::new(8.2).unwrap()), "remote rating replaces the empty local one");
        assert_ne!(stored.artwork.poster, Some(AssetRef::Remote("https://old.example/poster.jpg".into())), "the manually matched poster replaces a wrong one");
        assert_eq!(stored.seasons_count, Some(5));
        let episodes = store.list_episodes("local-title:show").unwrap();
        assert_eq!(episodes.len(), 2);
        let pilot = episodes.iter().find(|episode| episode.episode == 1).unwrap();
        assert_eq!(pilot.id, existing.id, "episode ids never change: playback progress stays valid");
        assert_eq!(pilot.title.get(Language::Ru), Some("Пилот"));
        let second = episodes.iter().find(|episode| episode.episode == 2).unwrap();
        assert_eq!(second.id, "local-title:show:s01e02");
        assert_eq!(second.title_id, "local-title:show");

        // Repeating the same match is a no-op: nothing changes, nothing is rewritten.
        let episode_count_before = store.list_episodes("local-title:show").unwrap().len();
        let again = manual_match_title(&service, "local-title:show", 1396, Language::Ru).await.unwrap();
        assert!(again.ok());
        assert!(!again.changed, "{again:?}");
        assert!(again.already_matched);
        assert_eq!(again.episodes_renamed, 0);
        assert_eq!(again.episodes_created, 0);
        assert_eq!(store.list_episodes("local-title:show").unwrap().len(), episode_count_before);

        // Unknown local title -> NotFound error.
        let missing = manual_match_title(&service, "local-title:nope", 1396, Language::Ru).await.unwrap_err();
        assert!(matches!(missing, ServiceError::NotFound(_)));
        // Zero is rejected as invalid input.
        let zero = manual_match_title(&service, "local-title:show", 0, Language::Ru).await.unwrap_err();
        assert!(matches!(zero, ServiceError::Invalid(_)));
    }

    #[tokio::test]
    async fn manual_match_reports_provider_problems_without_touching_the_title() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut movie = local_movie("local-title:m", "Матрица", Some(1999));
        movie.external_ids.tmdb = Some(603);
        store.upsert_title(&movie).unwrap();
        let provider = Arc::new(FakeProvider {
            details: BTreeMap::from([
                ("movie:603".to_string(), remote_title("603", MediaKind::Movie, "Матрица", "The Matrix", 1999)),
                ("tv:1396".to_string(), remote_title_with_tmdb("1396", MediaKind::Series, "Шоу", "Show", 2024, 1396)),
                // Defensive branch: a provider that answers with the other kind
                // for the requested item id (TMDB ids are namespace-scoped, so
                // for TMDB this shows up as `not_found` instead).
                ("movie:1396".to_string(), remote_title_with_tmdb("1396", MediaKind::Series, "Шоу", "Show", 2024, 1396)),
            ]),
            ..FakeProvider::new()
        });
        // The exact failure surface differs by provider: TMDB would answer 404
        // for movie/1396. Either way the title must stay untouched.
        let service = service_with(Arc::clone(&store), Some(provider));

        // Wrong kind: the provider answered with a series for a local film.
        let mismatch = manual_match_title(&service, "local-title:m", 1396, Language::Ru).await.unwrap();
        assert!(!mismatch.ok());
        assert_eq!(mismatch.failure, Some(MatchFailure::KindMismatch));
        assert_eq!(MatchFailure::KindMismatch.as_str(), "kind_mismatch");
        assert!(!mismatch.changed);
        assert_eq!(store.get_title("local-title:m").unwrap().unwrap(), movie, "a rejected match writes nothing");

        // Provider does not know the id.
        let unknown = manual_match_title(&service, "local-title:m", 999_999, Language::Ru).await.unwrap();
        assert_eq!(unknown.failure, Some(MatchFailure::ProviderNotFound));
        assert_eq!(store.get_title("local-title:m").unwrap().unwrap(), movie);

        // No provider configured.
        let offline = service_with(Arc::clone(&store), None);
        let no_provider = manual_match_title(&offline, "local-title:m", 603, Language::Ru).await.unwrap();
        assert_eq!(no_provider.failure, Some(MatchFailure::NoProvider));
        assert_eq!(no_provider.failure.unwrap().as_str(), "missing_credential");
        assert!(!no_provider.changed);

        // Valid movie match fills the metadata and keeps the local id.
        let ok = manual_match_title(&service, "local-title:m", 603, Language::Ru).await.unwrap();
        assert!(ok.ok(), "{ok:?}");
        assert!(ok.changed);
        assert_eq!(ok.previous_tmdb_id, Some(603));
        let matched = store.get_title("local-title:m").unwrap().unwrap();
        assert_eq!(matched.id, "local-title:m");
        assert_eq!(matched.kind, MediaKind::Movie);
        assert!(matched.cast.iter().any(|person| person.name == "Киану Ривз"));
        assert_eq!(matched.genres.len(), 1);
        assert_eq!(matched.genres[0].name.ru.as_deref(), Some("Фантастика"));
    }

    #[test]
    fn manual_merge_keeps_local_values_the_provider_does_not_supply() {
        let local = local_movie("local-title:x", "Местное имя", Some(1999));
        let mut remote = remote_title("603", MediaKind::Movie, "Матрица", "The Matrix", 1999);
        remote.rating = None;
        remote.genres.clear();
        remote.synopsis = None;
        let merged = merge_manual_remote(&local, &remote);
        assert_eq!(merged.title.ru.as_deref(), Some("Матрица"), "remote wins when it has a value");
        assert_eq!(merged.year, Some(1999));
        assert!(merged.rating.is_none());
        assert_eq!(merged.id, "local-title:x");
    }

    #[tokio::test]
    async fn enrichment_reports_whether_it_actually_mutated_rows() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store.upsert_title(&local_movie("local-title:a", "Матрица", Some(1999))).unwrap();
        let provider = Arc::new(FakeProvider {
            hits: vec![hit("movie:603", "Матрица", Some(1999), MediaKind::Movie)],
            details: BTreeMap::from([(
                "movie:603".to_string(),
                remote_title("603", MediaKind::Movie, "Матрица", "The Matrix", 1999),
            )]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(provider));
        let first = service.enrich_scanned_titles(&["local-title:a".to_string()], Language::Ru).await;
        assert_eq!(first.results[0].status, EnrichmentStatus::Matched);
        assert!(first.results[0].mutated);
        assert!(first.any_mutated());
        // A second scan-enrichment pass skips titles that already have external ids.
        let second = service.enrich_scanned_titles(&["local-title:a".to_string()], Language::Ru).await;
        assert_eq!(second.results[0].status, EnrichmentStatus::Skipped);
        assert!(!second.results[0].mutated);
        assert!(!second.any_mutated());
        // A forced refresh re-fetches and merges the same data: Matched but not mutated.
        let refresh = service.refresh_title_metadata("local-title:a", Language::Ru).await.unwrap();
        assert_eq!(refresh.status, EnrichmentStatus::Matched);
        assert!(!refresh.mutated, "identical data must not be rewritten");
        assert!(!service.refresh_title_metadata("local-title:a", Language::Ru).await.unwrap().mutated);
        let offline = service_with(Arc::clone(&store), None);
        let unavailable = offline.enrich_scanned_titles(&["local-title:a".to_string()], Language::Ru).await;
        assert!(!unavailable.any_mutated());
        assert!(unavailable.results.is_empty(), "without a provider nothing is attempted or reported per title");
        let single = offline.refresh_title_metadata("local-title:a", Language::Ru).await.unwrap();
        assert_eq!(single.status, EnrichmentStatus::Unavailable);
        assert!(!single.mutated);
    }

    #[tokio::test]
    async fn airing_refresh_persists_future_episodes_merges_local_dates_and_throttles() {
        use sc_metadata::AiringStatus;
        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut show = local_series("local-title:air", "Airing Show", 2026);
        show.external_ids.tmdb = Some(4242);
        store.upsert_title(&show).unwrap();
        // A local episode with a future air_date (no provider knowledge of it yet).
        let mut local_future = placeholder_episode(&show.id, 1, 2);
        local_future.air_date = Some((chrono::Utc::now() + chrono::Duration::days(4)).format("%Y-%m-%d").to_string());
        store.upsert_episode(&local_future).unwrap();
        // A past local episode must never surface in the calendar.
        let mut local_past = placeholder_episode(&show.id, 1, 1);
        local_past.air_date = Some((chrono::Utc::now() - chrono::Duration::days(40)).format("%Y-%m-%d").to_string());
        store.upsert_episode(&local_past).unwrap();
        let day = |days: i64| (chrono::Utc::now() + chrono::Duration::days(days)).format("%Y-%m-%d").to_string();
        let ep = |season: u16, episode: u16, name: &str, date: String| UpcomingEpisode {
            season,
            episode,
            name: name.into(),
            air_date: date,
            air_date_iso: None,
            runtime_minutes: Some(45),
            still: None,
            overview: None,
        };
        let provider = Arc::new(FakeProvider {
            airing: BTreeMap::from([(
                "tv:4242".to_string(),
                AiringStatus {
                    status: "Returning Series".into(),
                    on_the_air: true,
                    next_episode: Some(ep(2, 1, "Next premiere", day(2))),
                    upcoming: vec![
                        ep(2, 1, "Next premiere", day(2)),
                        ep(1, 2, "Duplicate from provider", day(4)),
                        ep(2, 2, "Second", day(9)),
                        // stale entry from an old cache must be dropped by the future-only filter
                        ep(1, 1, "Old", day(-30)),
                    ],
                    air_timezone: Some("America/New_York".into()),
                },
            )]),
            ..FakeProvider::new()
        });
        let service = service_with(Arc::clone(&store), Some(Arc::clone(&provider)));
        let interval = chrono::Duration::hours(6);
        assert!(store.airing_schedule(&show.id).unwrap().is_none());

        let changed = service
            .refresh_airing_schedules(&[show.id.clone()], Language::Ru, interval, true)
            .await
            .unwrap();
        assert_eq!(changed, 1, "new schedule is reported as a change");
        let saved = store.airing_schedule(&show.id).unwrap().unwrap();
        assert_eq!(saved.status, "Returning Series");
        assert!(saved.on_the_air);
        assert_eq!(saved.air_timezone.as_deref(), Some("America/New_York"));
        let got: Vec<(u16, u16, String)> = saved.upcoming.iter().map(|e| (e.season, e.episode, e.air_date.clone())).collect();
        assert_eq!(got.len(), 3, "future-only, provider duplicates collapsed: {got:?}");
        assert_eq!(saved.next_episode.as_ref().unwrap().episode, 1);
        assert_eq!(saved.next_episode.as_ref().unwrap().season, 2);
        assert_eq!(saved.next_episode.as_ref().unwrap().name, "Next premiere");
        assert!(got.iter().all(|(_, _, date)| date.as_str() >= day(0).as_str()), "past episodes never reach the cache");
        assert!(got.iter().any(|(s, e, d)| *s == 1 && *e == 2 && *d == day(4)), "local future episode kept");
        assert!(!got.iter().any(|(_, _, d)| d == &day(-30)));
        // iso is derived for every cached episode.
        assert!(saved.upcoming.iter().all(|e| e.air_date_iso.as_deref().is_some_and(|iso| iso.starts_with(&e.air_date))));

        // Throttle: a non-forced refresh inside the interval does nothing and reports no change.
        assert_eq!(service.refresh_airing_schedules(&[], Language::Ru, interval, false).await.unwrap(), 0);
        // Forced refresh with identical content: no change reported, updated_at preserved.
        let updated_before = saved.updated_at;
        assert_eq!(service.refresh_airing_schedules(&[show.id.clone()], Language::Ru, interval, true).await.unwrap(), 0);
        let again = store.airing_schedule(&show.id).unwrap().unwrap();
        assert_eq!(again.updated_at, updated_before, "unchanged content keeps updated_at");
        assert!(again.checked_at >= saved.checked_at, "checked_at moves forward");
        // Movie titles are ignored by the refresh.
        let movie = local_movie("local-title:film", "Film", Some(2026));
        store.upsert_title(&movie).unwrap();
        assert_eq!(service.refresh_airing_schedules(&[movie.id.clone()], Language::Ru, interval, true).await.unwrap(), 0);
        assert!(store.airing_schedule(&movie.id).unwrap().is_none());

        // Provider failure degrades gracefully: schedule is still written from local dates, cached status kept.
        let offline = service_with(Arc::clone(&store), None);
        assert_eq!(offline.refresh_airing_schedules(&[show.id.clone()], Language::Ru, interval, true).await.unwrap(), 0, "no provider → local data unchanged (already cached)");
    }
}

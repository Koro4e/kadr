//! Minimal TMDB v3 client. It exposes only the calls the catalog needs and
//! keeps the credential out of logs and error messages.

use crate::nfo::localized;
use crate::provider::{
    AiringStatus, CandidateQuery, DiscoverSection, EpisodeQuery, MatchCandidate, MetadataError,
    MetadataProvider, TitleSearchHit, WatchProviderOffer, WatchProviders, ImageSet, PersonDetails,
    PersonWork, TitleCast, TitleMedia, VideoItem,
};
use async_trait::async_trait;
use sc_core::{
    AssetRef, Episode, ExternalIds, Genre, Language, LocalizedText, MediaKind, Person, Rating,
    Title, UpcomingEpisode,
};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use std::time::Duration;

const DEFAULT_BASE: &str = "https://api.themoviedb.org/3/";
const POSTER_BASE: &str = "https://image.tmdb.org/t/p/w500";
const BACKDROP_BASE: &str = "https://image.tmdb.org/t/p/w1280";
const STILL_BASE: &str = "https://image.tmdb.org/t/p/w780";
/// TMDB list endpoints return 20 items per page; three pages cover the
/// maximum public limit of 50.
const MAX_LIST_PAGES: u32 = 3;

#[derive(Clone)]
pub enum TmdbAuth {
    ApiKey(String),
    Bearer(String),
}

impl From<&str> for TmdbAuth {
    fn from(value: &str) -> Self {
        Self::ApiKey(value.to_owned())
    }
}

impl From<String> for TmdbAuth {
    fn from(value: String) -> Self {
        Self::ApiKey(value)
    }
}

impl TmdbAuth {
    fn value(&self) -> &str {
        match self {
            Self::ApiKey(v) | Self::Bearer(v) => v,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TmdbKind {
    Movie,
    Tv,
}

impl TmdbKind {
    fn prefix(self) -> &'static str {
        match self {
            Self::Movie => "movie",
            Self::Tv => "tv",
        }
    }
}

pub struct TmdbClient {
    auth: TmdbAuth,
    base_url: String,
    http: reqwest::Client,
}

impl TmdbClient {
    /// Uses the public TMDB endpoint with strict host-network policy.
    pub fn new(auth: impl Into<TmdbAuth>) -> Result<Self, MetadataError> {
        Self::build(auth.into(), DEFAULT_BASE, true)
    }

    /// Allows a local mirror or a mock server. Used by tests; production
    /// callers should prefer [`TmdbClient::new`].
    pub fn with_base_url(auth: impl Into<TmdbAuth>, base_url: &str) -> Result<Self, MetadataError> {
        Self::build(auth.into(), base_url, false)
    }

    fn build(auth: TmdbAuth, base_url: &str, strict: bool) -> Result<Self, MetadataError> {
        let raw = auth.value().trim();
        if raw.is_empty() {
            return Err(MetadataError::Policy("TMDB credential is empty".into()));
        }
        if raw.len() > 512 || raw.chars().any(|c| c.is_control()) {
            return Err(MetadataError::Policy("TMDB credential is malformed".into()));
        }
        let context = if strict {
            sc_core::UrlContext::HostNetwork
        } else {
            sc_core::UrlContext::DirectUser
        };
        let mut base = sc_core::validate_url(base_url, context)
            .map_err(|e| MetadataError::Policy(e.message))?;
        if !base.path().ends_with('/') {
            let path = format!("{}/", base.path());
            base.set_path(&path);
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .user_agent(concat!("SuperpuperCinema/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| MetadataError::Provider {
                provider: "tmdb".into(),
                message: format!("cannot build HTTP client: {e}"),
            })?;
        Ok(Self {
            auth,
            base_url: base.as_str().trim_end_matches('/').to_owned(),
            http,
        })
    }

    fn language(language: Language) -> &'static str {
        match language {
            Language::Ru => "ru-RU",
            Language::En => "en-US",
        }
    }

    fn endpoint(&self, path: &str) -> String {
        format!(
            "{}{}",
            self.base_url,
            if path.starts_with('/') {
                path.to_owned()
            } else {
                format!("/{path}")
            }
        )
    }

    async fn get_json<T: DeserializeOwned>(
        &self,
        path: &str,
        language: Language,
        extra: &[(&str, String)],
    ) -> Result<T, MetadataError> {
        let mut request = self
            .http
            .get(self.endpoint(path))
            .query(&[("language", Self::language(language))])
            .query(extra);
        request = match &self.auth {
            TmdbAuth::ApiKey(key) => request.query(&[("api_key", key)]),
            TmdbAuth::Bearer(token) => request.bearer_auth(token),
        };
        let response = request.send().await.map_err(network_error)?;
        match response.status().as_u16() {
            200 => {}
            401 | 403 => return Err(MetadataError::Unauthorized),
            404 => return Err(MetadataError::NotFound),
            429 => {
                return Err(MetadataError::Provider {
                    provider: "tmdb".into(),
                    message: "rate limited by TMDB".into(),
                })
            }
            status => {
                return Err(MetadataError::Provider {
                    provider: "tmdb".into(),
                    message: format!("unexpected HTTP status {status}"),
                })
            }
        }
        let body = response.text().await.map_err(network_error)?;
        serde_json::from_str(&body)
            .map_err(|_| MetadataError::Malformed("TMDB response was not valid JSON".into()))
    }

    /// Fetches up to `limit` valid titles across list pages, preserving the
    /// upstream order and skipping entries without a usable title.
    async fn collect_list_titles(
        &self,
        path: &str,
        language: Language,
        fallback: Option<TmdbKind>,
        limit: usize,
        skip_id: Option<&str>,
    ) -> Result<Vec<Title>, MetadataError> {
        let limit = limit.clamp(1, 50);
        let mut titles = Vec::new();
        let mut page = 1_u32;
        while titles.len() < limit && page <= MAX_LIST_PAGES {
            let response: ListResponse = self
                .get_json(path, language, &[("page", page.to_string())])
                .await?;
            for item in &response.results {
                let Some(title) = parse_list_item(item, fallback, language) else {
                    continue;
                };
                if skip_id.is_some_and(|skip| skip == title.id) {
                    continue;
                }
                titles.push(title);
                if titles.len() >= limit {
                    break;
                }
            }
            if response.results.is_empty() || page >= response.total_pages.max(1) {
                break;
            }
            page += 1;
        }
        titles.truncate(limit);
        Ok(titles)
    }
}

fn section_endpoint(section: DiscoverSection) -> (&'static str, Option<TmdbKind>) {
    match section {
        DiscoverSection::Trending => ("trending/all/week", None),
        DiscoverSection::Movies => ("movie/popular", Some(TmdbKind::Movie)),
        DiscoverSection::Series => ("tv/popular", Some(TmdbKind::Tv)),
        DiscoverSection::TopRatedMovies => ("movie/top_rated", Some(TmdbKind::Movie)),
        DiscoverSection::TopRatedSeries => ("tv/top_rated", Some(TmdbKind::Tv)),
    }
}

#[derive(Deserialize)]
struct ListResponse {
    #[serde(default)]
    total_pages: u32,
    #[serde(default)]
    results: Vec<ListItem>,
}

#[derive(Deserialize)]
struct ListItem {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    media_type: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    original_title: Option<String>,
    #[serde(default)]
    original_name: Option<String>,
    #[serde(default)]
    overview: Option<String>,
    #[serde(default)]
    release_date: Option<String>,
    #[serde(default)]
    first_air_date: Option<String>,
    #[serde(default)]
    vote_average: Option<f32>,
    #[serde(default)]
    vote_count: Option<u32>,
    #[serde(default)]
    poster_path: Option<String>,
    #[serde(default)]
    backdrop_path: Option<String>,
}

/// Fills the requested language slot from TMDB's localized title and keeps
/// the original title in the other slot when it differs. For English requests
/// TMDB already returns the original text, so the localized slot is enough.
fn list_localized(language: Language, primary: &str, original: Option<&str>) -> LocalizedText {
    let primary = primary.trim();
    match language {
        Language::Ru => match original
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != primary)
        {
            Some(original) => LocalizedText::both(primary, original),
            None => LocalizedText::ru_only(primary),
        },
        Language::En => LocalizedText::en_only(primary),
    }
}

fn parse_list_item(
    item: &ListItem,
    fallback: Option<TmdbKind>,
    language: Language,
) -> Option<Title> {
    let kind = match item.media_type.as_deref() {
        Some("movie") => TmdbKind::Movie,
        Some("tv") => TmdbKind::Tv,
        Some(_) => return None,
        None => fallback?,
    };
    if item.id == 0 {
        return None;
    }
    let (localized_title, original_title, date) = match kind {
        TmdbKind::Movie => (
            item.title.as_deref(),
            item.original_title.as_deref(),
            item.release_date.as_deref(),
        ),
        TmdbKind::Tv => (
            item.name.as_deref(),
            item.original_name.as_deref(),
            item.first_air_date.as_deref(),
        ),
    };
    let original = original_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let primary = localized_title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(original.as_deref())?;
    let rating = item
        .vote_count
        .filter(|count| *count > 0)
        .and(item.vote_average)
        .and_then(|value| Rating::new(value).ok());
    let title = Title {
        id: format!("tmdb:{}:{}", kind.prefix(), item.id),
        kind: match kind {
            TmdbKind::Movie => MediaKind::Movie,
            TmdbKind::Tv => MediaKind::Series,
        },
        title: list_localized(language, primary, original.as_deref()),
        original_title: original,
        year: year_from_date(date),
        end_year: None,
        rating,
        genres: Vec::new(),
        runtime_minutes: None,
        seasons_count: None,
        synopsis: item
            .overview
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|s| localized(s.to_owned())),
        directors: Vec::new(),
        cast: Vec::new(),
        artwork: sc_core::Artwork {
            poster: item
                .poster_path
                .clone()
                .and_then(|p| remote(p, POSTER_BASE)),
            backdrop: item
                .backdrop_path
                .clone()
                .and_then(|p| remote(p, BACKDROP_BASE)),
            logo: None,
        },
        external_ids: ExternalIds {
            tmdb: u32::try_from(item.id).ok(),
            ..ExternalIds::default()
        },
    };
    title.validate().ok()?;
    Some(title)
}

fn network_error(error: reqwest::Error) -> MetadataError {
    let message = if error.is_timeout() {
        "request timed out"
    } else if error.is_connect() {
        "connection failed"
    } else {
        "transport error"
    };
    MetadataError::Provider {
        provider: "tmdb".into(),
        message: message.into(),
    }
}

#[async_trait]
impl MetadataProvider for TmdbClient {
    fn id(&self) -> &str {
        "tmdb"
    }

    async fn search_titles(
        &self,
        query: &str,
        language: Language,
    ) -> Result<Vec<TitleSearchHit>, MetadataError> {
        let query = query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let params = [("query", query.to_owned())];
        let (movies, shows) = tokio::join!(
            self.get_json::<SearchResponse>("search/movie", language, &params),
            self.get_json::<SearchResponse>("search/tv", language, &params),
        );
        let mut hits = Vec::new();
        hits.extend(parse_search(&movies?, TmdbKind::Movie)?);
        hits.extend(parse_search(&shows?, TmdbKind::Tv)?);
        hits.truncate(40);
        Ok(hits)
    }

    async fn search_candidates(
        &self,
        query: &CandidateQuery,
        language: Language,
    ) -> Result<Vec<MatchCandidate>, MetadataError> {
        let text = query.query.trim();
        if text.is_empty() {
            return Ok(Vec::new());
        }
        let mut common: Vec<(&str, String)> = vec![
            ("query", text.to_owned()),
            ("include_adult", "false".into()),
            ("page", "1".into()),
        ];
        let year = query.year.map(i32::from);
        let (movies, shows) = match query.kind {
            Some(MediaKind::Movie) => {
                let mut params = common.clone();
                if let Some(year) = year {
                    params.push(("year", year.to_string()));
                }
                (
                    Some(self.get_json::<SearchResponse>("search/movie", language, &params).await?),
                    None,
                )
            }
            Some(MediaKind::Series) => {
                let mut params = std::mem::take(&mut common);
                if let Some(year) = year {
                    params.push(("first_air_date_year", year.to_string()));
                }
                (
                    None,
                    Some(self.get_json::<SearchResponse>("search/tv", language, &params).await?),
                )
            }
            None => {
                let mut movie_params = common.clone();
                if let Some(year) = year {
                    movie_params.push(("year", year.to_string()));
                }
                let mut tv_params = std::mem::take(&mut common);
                if let Some(year) = year {
                    tv_params.push(("first_air_date_year", year.to_string()));
                }
                // Mixed query: movie + TV searches are independent TMDB calls —
                // run them concurrently so a search costs one round-trip, not two.
                let (movies, shows) = tokio::try_join!(
                    self.get_json::<SearchResponse>("search/movie", language, &movie_params),
                    self.get_json::<SearchResponse>("search/tv", language, &tv_params),
                )?;
                (Some(movies), Some(shows))
            }
        };
        let mut candidates = Vec::new();
        if let Some(movies) = &movies {
            candidates.extend(parse_candidates(movies, TmdbKind::Movie));
        }
        if let Some(shows) = &shows {
            candidates.extend(parse_candidates(shows, TmdbKind::Tv));
        }
        // TMDB's `year` / `first_air_date_year` parameters only *rank* matching
        // titles, they do not exclude other years (e.g. year=2003 still returns
        // the 1999 original). An explicit year is a hard filter here: only
        // candidates released in that exact year are returned.
        if let Some(year) = year {
            candidates.retain(|candidate| candidate.year == Some(year as u16));
        }
        if query.kind.is_none() {
            // Mixed lookup: far more popular titles first, stable for equal popularity.
            candidates.sort_by(|a, b| {
                b.popularity
                    .unwrap_or(0.0)
                    .partial_cmp(&a.popularity.unwrap_or(0.0))
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
        }
        candidates.truncate(20);
        Ok(candidates)
    }

    async fn fetch_title(
        &self,
        provider_item_id: &str,
        language: Language,
    ) -> Result<Title, MetadataError> {
        let (kind, id) = parse_item_id(provider_item_id)?;
        let path = format!("{}/{id}", kind.prefix());
        // `append_to_response` also asks for `seasons` (compact season objects with
        // their episodes) on TV: that is where future episodes live. The parser
        // ignores unknown fields, so old payloads/tests keep working unchanged.
        let details: Details = self
            .get_json(
                &path,
                language,
                &[(
                    "append_to_response",
                    if kind == TmdbKind::Tv {
                        "credits,external_ids,videos,images,seasons".to_string()
                    } else {
                        "credits,external_ids,videos,images".to_string()
                    },
                )],
            )
            .await?;
        parse_details(details, kind, language)
    }

    async fn airing_schedule(
        &self,
        provider_item_id: &str,
        language: Language,
    ) -> Result<AiringStatus, MetadataError> {
        let (kind, id) = parse_item_id(provider_item_id)?;
        if kind != TmdbKind::Tv {
            return Err(MetadataError::Malformed(
                "airing schedule can only be fetched for a TV item".into(),
            ));
        }
        let path = format!("tv/{id}");
        // `seasons` is appended so TMDB returns compact season objects that carry
        // their `episodes` (including announced future ones with air_date).
        let details: AiringResponse = self
            .get_json(
                &path,
                language,
                &[("append_to_response", "seasons".into())],
            )
            .await?;
        let status = details.status.unwrap_or_default().trim().to_string();
        let on_the_air = status == "Returning Series"
            || status == "In Production"
            || status == "Planned"
            || details.in_production.unwrap_or(false);
        let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
        let mut candidates: Vec<UpcomingEpisode> = Vec::new();
        if let Some(next) = details.next_episode_to_air.as_ref().and_then(|raw| parse_airing_episode(raw)) {
            candidates.push(next);
        }
        if let Some(last) = details.last_episode_to_air.as_ref().and_then(|raw| parse_airing_episode(raw)) {
            candidates.push(last);
        }
        for season in details.seasons.unwrap_or_default() {
            for raw in season.episodes {
                if let Some(ep) = parse_airing_episode(&raw) {
                    candidates.push(ep);
                }
            }
        }
        let mut upcoming = sc_core::upcoming_from(&today, candidates, 60);
        let next_episode = upcoming.first().cloned();
        // `upcoming` already is "today or later"; `next_episode` may legitimately be today.
        upcoming.truncate(60);
        Ok(AiringStatus {
            status,
            on_the_air,
            next_episode,
            upcoming,
            air_timezone: details.timezone,
        })
    }

    async fn fetch_episodes(
        &self,
        query: &EpisodeQuery,
        language: Language,
    ) -> Result<Vec<Episode>, MetadataError> {
        let (kind, id) = parse_item_id(&query.provider_item_id)?;
        if kind != TmdbKind::Tv {
            return Err(MetadataError::Malformed(
                "episodes can only be fetched for a TV item".into(),
            ));
        }
        let path = format!("tv/{id}/season/{}", query.season);
        let season: SeasonDetails = self.get_json(&path, language, &[]).await?;
        let title_id = format!("tmdb:tv:{id}");
        let mut episodes = Vec::new();
        for raw in season.episodes {
            let Some(number) = raw.episode_number else {
                continue;
            };
            let Some(name) = raw.name.filter(|s| !s.trim().is_empty()) else {
                continue;
            };
            let episode = Episode {
                id: format!(
                    "{title_id}:s{:02}e{number:02}",
                    raw.season_number.unwrap_or(query.season)
                ),
                title_id: title_id.clone(),
                season: raw.season_number.unwrap_or(query.season),
                episode: number,
                title: localized(name),
                synopsis: raw.overview.filter(|s| !s.trim().is_empty()).map(localized),
                runtime_minutes: raw.runtime.filter(|r| *r > 0),
                air_date: raw.air_date.filter(|s| !s.trim().is_empty()),
                still: raw.still_path.and_then(|path| remote(path, POSTER_BASE)),
            };
            if episode.validate().is_ok() {
                episodes.push(episode);
            }
        }
        Ok(episodes)
    }

    async fn discover_titles(
        &self,
        section: DiscoverSection,
        language: Language,
        limit: usize,
    ) -> Result<Vec<Title>, MetadataError> {
        let (path, fallback) = section_endpoint(section);
        self.collect_list_titles(path, language, fallback, limit, None)
            .await
    }

    async fn recommendation_titles(
        &self,
        provider_item_id: &str,
        language: Language,
        limit: usize,
    ) -> Result<Vec<Title>, MetadataError> {
        let (kind, id) = parse_item_id(provider_item_id)?;
        let path = format!("{}/{id}/recommendations", kind.prefix());
        let skip = format!("tmdb:{}:{id}", kind.prefix());
        self.collect_list_titles(&path, language, Some(kind), limit, Some(&skip))
            .await
    }

    async fn watch_providers(
        &self,
        provider_item_id: &str,
        region: &str,
        language: Language,
    ) -> Result<WatchProviders, MetadataError> {
        let (kind, id) = parse_item_id(provider_item_id)?;
        let region = region.trim().to_ascii_uppercase();
        if region.len() != 2 || !region.bytes().all(|b| b.is_ascii_alphabetic()) {
            return Err(MetadataError::Malformed(
                "watch region must be a two-letter country code".into(),
            ));
        }
        let path = format!("{}/{id}/watch/providers", kind.prefix());
        let response: WatchProvidersResponse = self.get_json(&path, language, &[]).await?;
        Ok(response.into_answer(&region, language))
    }

    /// Videos + gallery for a matched title. Uses the language-neutral
    /// include_image_language filter so backdrops without text are kept.
    async fn title_media(
        &self,
        provider_item_id: &str,
        language: Language,
    ) -> Result<TitleMedia, MetadataError> {
        let (kind, id) = parse_item_id(provider_item_id)?;
        let path = format!("{}/{id}", kind.prefix());
        let details: MediaDetails = self
            .get_json(
                &path,
                language,
                &[
                    ("append_to_response", "videos,images,credits".into()),
                    // Without these TMDB returns only videos in the requested
                    // language (ru-RU: no official trailer for some titles) and
                    // backdrops tagged ru only (often none at all).
                    ("include_video_language", "ru,en,null".into()),
                    ("include_image_language", "ru,en,null".into()),
                ],
            )
            .await?;
        Ok(parse_title_media(details, language))
    }

    /// Person biography + `combined_credits` acting roles.
    async fn person_details(
        &self,
        person_id: u32,
        language: Language,
    ) -> Result<PersonDetails, MetadataError> {
        if person_id == 0 {
            return Err(MetadataError::Malformed("TMDB person id must be positive".into()));
        }
        let path = format!("person/{person_id}");
        let details: PersonResponse = self
            .get_json(
                &path,
                language,
                &[("append_to_response", "combined_credits".into())],
            )
            .await?;
        Ok(parse_person(details, person_id))
    }
}

// ---- videos / images / people ------------------------------------------------

#[derive(Deserialize)]
struct MediaDetails {
    #[serde(default)]
    videos: Option<RawVideos>,
    #[serde(default)]
    images: Option<RawImages>,
    #[serde(default)]
    credits: Option<Credits>,
}

#[derive(Deserialize, Default)]
struct RawVideos {
    #[serde(default)]
    results: Vec<RawVideo>,
}

#[derive(Deserialize)]
struct RawVideo {
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    site: Option<String>,
    #[serde(default, rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    official: Option<bool>,
    #[serde(default)]
    iso_639_1: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
}

#[derive(Deserialize, Default)]
struct RawImages {
    #[serde(default)]
    backdrops: Vec<RawImage>,
    #[serde(default)]
    posters: Vec<RawImage>,
}

#[derive(Deserialize)]
struct RawImage {
    #[serde(default)]
    file_path: Option<String>,
    #[serde(default)]
    iso_639_1: Option<String>,
}

const MAX_VIDEOS: usize = 32;
const MAX_BACKDROPS: usize = 8;
const MAX_POSTERS: usize = 8;

/// A YouTube key is an opaque base64url-ish token; anything else is dropped so
/// it can never be interpolated into a player URL/attribute.
fn valid_youtube_key(key: &str) -> bool {
    (6..=24).contains(&key.len())
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn parse_title_media(raw: MediaDetails, language: Language) -> TitleMedia {
    let preferred = match language {
        Language::Ru => "ru",
        Language::En => "en",
    };
    let mut videos: Vec<VideoItem> = raw
        .videos
        .unwrap_or_default()
        .results
        .into_iter()
        .filter_map(|v| {
            let key = v.key?.trim().to_owned();
            if !valid_youtube_key(&key) {
                return None;
            }
            let site = v.site.unwrap_or_default();
            if !site.eq_ignore_ascii_case("YouTube") {
                return None;
            }
            let kind = v.kind.unwrap_or_default();
            if kind.trim().is_empty() {
                return None;
            }
            Some(VideoItem {
                key,
                site: "YouTube".into(),
                kind,
                name: v.name.unwrap_or_default().trim().to_owned(),
                official: v.official.unwrap_or(false),
                language: v
                    .iso_639_1
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| s.trim().to_ascii_lowercase()),
                published_at: v.published_at.filter(|s| !s.trim().is_empty()),
            })
        })
        .collect();
    // Best first: Trailer > Teaser > other, official > fan, preferred language
    // (ru when UI is Russian, otherwise en), then newest.
    let rank_type = |t: &str| match t {
        "Trailer" => 0,
        "Teaser" => 1,
        "Clip" => 2,
        "Featurette" => 3,
        _ => 4,
    };
    let rank_lang = |l: &Option<String>| -> u8 {
        match l.as_deref() {
            Some(l) if l == preferred => 0,
            Some("ru") | Some("en") => 1,
            None | Some("") => 3,
            Some(_) => 2,
        }
    };
    videos.sort_by(|a, b| {
        rank_type(&a.kind)
            .cmp(&rank_type(&b.kind))
            .then_with(|| b.official.cmp(&a.official))
            .then_with(|| rank_lang(&a.language).cmp(&rank_lang(&b.language)))
            .then_with(|| b.published_at.cmp(&a.published_at))
    });
    videos.dedup_by(|a, b| a.key == b.key);
    videos.truncate(MAX_VIDEOS);

    let images = raw.images.unwrap_or_default();
    let mut seen = std::collections::BTreeSet::new();
    let mut backdrops = Vec::new();
    for img in images.backdrops {
        let Some(path) = img.file_path.filter(|p| p.starts_with('/') && !p.contains("..")) else {
            continue;
        };
        // Backdrops may carry a language tag for text-on-image artwork; take
        // untagged or preferred-language ones first.
        let lang_rank = match img.iso_639_1.as_deref() {
            None | Some("") => 0,
            Some(l) if l == preferred => 1,
            _ => 2,
        };
        if lang_rank == 2 {
            continue;
        }
        if seen.insert(path.clone()) {
            backdrops.push((lang_rank, format!("{BACKDROP_BASE}{path}")));
        }
        if backdrops.len() >= MAX_BACKDROPS * 2 {
            break;
        }
    }
    backdrops.sort_by_key(|(rank, _)| *rank);
    let backdrops: Vec<String> = backdrops.into_iter().take(MAX_BACKDROPS).map(|(_, u)| u).collect();
    let mut seen_p = std::collections::BTreeSet::new();
    let posters = images
        .posters
        .into_iter()
        .filter_map(|img| {
            let path = img.file_path.filter(|p| p.starts_with('/') && !p.contains(".."))?;
            if img.iso_639_1.as_deref().is_some_and(|l| !l.is_empty() && l != preferred) {
                return None;
            }
            seen_p.insert(path.clone()).then(|| format!("{POSTER_BASE}{path}"))
        })
        .take(MAX_POSTERS)
        .collect();
    let mut cast: Vec<TitleCast> = raw
        .credits
        .unwrap_or(Credits { cast: Vec::new(), crew: Vec::new() })
        .cast
        .into_iter()
        .take(20)
        .filter_map(|c| {
            let name = c.name?.trim().to_owned();
            if c.id == 0 || name.is_empty() {
                return None;
            }
            Some(TitleCast {
                tmdb_id: c.id,
                name,
                character: c
                    .character
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty()),
                profile_path: c
                    .profile_path
                    .map(|s| s.trim().to_owned())
                    .filter(|s| s.starts_with('/') && !s.contains("..")),
            })
        })
        .collect();
    let mut seen_cast = std::collections::BTreeSet::new();
    cast.retain(|c| seen_cast.insert(c.tmdb_id));
    TitleMedia {
        videos,
        images: ImageSet { backdrops, posters },
        cast,
    }
}

#[derive(Deserialize)]
struct PersonResponse {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    biography: Option<String>,
    #[serde(default)]
    profile_path: Option<String>,
    #[serde(default)]
    combined_credits: Option<CombinedCredits>,
}

#[derive(Deserialize, Default)]
struct CombinedCredits {
    #[serde(default)]
    cast: Vec<RawCredit>,
}

#[derive(Deserialize)]
struct RawCredit {
    #[serde(default)]
    id: u32,
    #[serde(default)]
    media_type: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    character: Option<String>,
    #[serde(default)]
    release_date: Option<String>,
    #[serde(default)]
    first_air_date: Option<String>,
    #[serde(default)]
    poster_path: Option<String>,
    #[serde(default)]
    vote_average: Option<f32>,
    #[serde(default)]
    vote_count: Option<u32>,
    #[serde(default)]
    popularity: Option<f64>,
}

/// Upper bound kept in memory by the provider; the API trims to the 50 newest
/// works while always retaining the ones present in the user's library.
const MAX_FILMOGRAPHY: usize = 400;
const PROFILE_BASE: &str = "https://image.tmdb.org/t/p/w185";

fn parse_person(raw: PersonResponse, fallback_id: u32) -> PersonDetails {
    let mut works: Vec<(f64, PersonWork)> = raw
        .combined_credits
        .unwrap_or_default()
        .cast
        .into_iter()
        .filter_map(|c| {
            let kind = match c.media_type.as_deref()? {
                "movie" => "movie",
                "tv" => "tv",
                _ => return None,
            };
            if c.id == 0 {
                return None;
            }
            let title = c.title.or(c.name)?;
            if title.trim().is_empty() {
                return None;
            }
            let character = c
                .character
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
            let date = if kind == "movie" { c.release_date } else { c.first_air_date };
            let poster = c
                .poster_path
                .filter(|p| p.starts_with('/') && !p.contains(".."))
                .map(|p| format!("{POSTER_BASE}{p}"));
            // Unrated titles arrive as vote_average 0.0 with zero votes.
            // TMDB returns e.g. 8.717; keep one decimal as f64 so JSON has 8.7
            // (an f32 would serialise as 8.699999809265137).
            let rating = c
                .vote_count
                .filter(|n| *n > 0)
                .and(c.vote_average)
                .filter(|r| r.is_finite() && *r > 0.0)
                .map(|r| ((f64::from(r) * 10.0).round() / 10.0));
            let popularity = c.popularity.filter(|p| p.is_finite()).unwrap_or(0.0);
            Some((
                popularity,
                PersonWork {
                    tmdb_id: c.id,
                    kind: kind.into(),
                    title: title.trim().to_owned(),
                    character,
                    year: year_from_date(date.as_deref()),
                    poster,
                    rating,
                },
            ))
        })
        .collect();
    works.sort_by(|a, b| {
        b.1.year
            .unwrap_or(0)
            .cmp(&a.1.year.unwrap_or(0))
            .then_with(|| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal))
            .then_with(|| a.1.title.cmp(&b.1.title))
    });
    let mut seen = std::collections::BTreeSet::new();
    works.retain(|(_, w)| seen.insert((w.kind.clone(), w.tmdb_id)));
    let filmography = works.into_iter().take(MAX_FILMOGRAPHY).map(|(_, w)| w).collect();
    PersonDetails {
        tmdb_id: fallback_id,
        name: raw.name.unwrap_or_default(),
        biography: raw
            .biography
            .map(|b| b.trim().to_owned())
            .filter(|b| !b.is_empty()),
        profile: raw
            .profile_path
            .filter(|p| p.starts_with('/') && !p.contains(".."))
            .map(|p| format!("{PROFILE_BASE}{p}")),
        filmography,
    }
}

// ---- watch/providers (JustWatch data via TMDB) ---------------------------

#[derive(Deserialize)]
struct WatchProvidersResponse {
    #[serde(default)]
    results: std::collections::BTreeMap<String, WatchRegionEntry>,
}

#[derive(Deserialize, Default)]
struct WatchRegionEntry {
    #[serde(default)]
    link: Option<String>,
    #[serde(default)]
    flatrate: Vec<RawProvider>,
    #[serde(default)]
    free: Vec<RawProvider>,
    #[serde(default)]
    ads: Vec<RawProvider>,
    #[serde(default)]
    rent: Vec<RawProvider>,
    #[serde(default)]
    buy: Vec<RawProvider>,
}

#[derive(Deserialize)]
struct RawProvider {
    #[serde(default)]
    provider_id: u32,
    #[serde(default)]
    provider_name: Option<String>,
    #[serde(default)]
    logo_path: Option<String>,
    #[serde(default)]
    display_priority: u32,
}

impl RawProvider {
    fn into_offer(self, link: Option<String>) -> Option<WatchProviderOffer> {
        if self.provider_id == 0 {
            return None;
        }
        let name = self.provider_name?.trim().to_owned();
        if name.is_empty() {
            return None;
        }
        Some(WatchProviderOffer {
            provider_id: self.provider_id,
            name,
            logo_path: self
                .logo_path
                .map(|path| path.trim().to_owned())
                .filter(|path| path.starts_with('/')),
            display_priority: self.display_priority,
            link,
        })
    }
}

impl WatchProvidersResponse {
    /// Picks the requested region (TMDB regionalises provider names by the
    /// request language) and normalises each offer list: valid entries only,
    /// ordered by display priority, then name, with duplicate ids removed.
    fn into_answer(self, region: &str, _language: Language) -> WatchProviders {
        let Some(entry) = self.results.get(region) else {
            return WatchProviders::default();
        };
        let link = entry
            .link
            .as_deref()
            .map(str::trim)
            .filter(|url| url.starts_with("https://") || url.starts_with("http://"))
            .map(str::to_owned);
        let mut seen = std::collections::BTreeSet::new();
        let normalize = |raw: &[RawProvider]| -> Vec<WatchProviderOffer> {
            raw.iter()
                .filter_map(|provider| {
                    RawProvider {
                        provider_id: provider.provider_id,
                        provider_name: provider.provider_name.clone(),
                        logo_path: provider.logo_path.clone(),
                        display_priority: provider.display_priority,
                    }
                    .into_offer(link.clone())
                })
                .collect::<Vec<_>>()
        };
        let mut flatrate = normalize(&entry.flatrate);
        let mut free = normalize(&entry.free);
        let mut ads = normalize(&entry.ads);
        let mut rent = normalize(&entry.rent);
        let mut buy = normalize(&entry.buy);
        for list in [&mut flatrate, &mut free, &mut ads, &mut rent, &mut buy] {
            // Deduplicate inside one category only: the same service may be
            // offered both for rent and for purchase, which is useful to know.
            list.retain(|offer| seen.insert((offer.provider_id, offer.name.clone())));
            list.sort_by(|a, b| {
                a.display_priority
                    .cmp(&b.display_priority)
                    .then_with(|| a.name.cmp(&b.name))
                    .then_with(|| a.provider_id.cmp(&b.provider_id))
            });
        }
        WatchProviders {
            link,
            flatrate,
            free,
            ads,
            rent,
            buy,
        }
    }
}

fn parse_item_id(raw: &str) -> Result<(TmdbKind, u64), MetadataError> {
    let (kind, id) = raw
        .split_once(':')
        .map(|(kind, id)| (kind.to_ascii_lowercase(), id))
        .unwrap_or_else(|| ("movie".into(), raw));
    let kind = match kind.as_str() {
        "movie" => TmdbKind::Movie,
        "tv" | "series" | "show" => TmdbKind::Tv,
        _ => {
            return Err(MetadataError::Malformed(format!(
                "unsupported TMDB item prefix '{kind}'"
            )))
        }
    };
    let id =
        id.parse::<u64>().ok().filter(|id| *id > 0).ok_or_else(|| {
            MetadataError::Malformed("TMDB item id must be a positive number".into())
        })?;
    Ok((kind, id))
}

fn remote(path: String, base: &str) -> Option<AssetRef> {
    if path.trim().is_empty() {
        None
    } else if path.starts_with("https://") || path.starts_with("http://") {
        Some(AssetRef::Remote(path))
    } else {
        Some(AssetRef::Remote(format!(
            "{base}/{}",
            path.trim_start_matches('/')
        )))
    }
}

fn year_from_date(raw: Option<&str>) -> Option<u16> {
    let raw = raw?;
    raw.get(..4)?
        .parse()
        .ok()
        .filter(|y| (1888..=2200).contains(y))
}

#[derive(Deserialize)]
struct SearchResponse {
    #[serde(default)]
    results: Vec<SearchItem>,
}

#[derive(Deserialize)]
struct SearchItem {
    id: u64,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    original_title: Option<String>,
    #[serde(default)]
    original_name: Option<String>,
    #[serde(default)]
    release_date: Option<String>,
    #[serde(default)]
    first_air_date: Option<String>,
    #[serde(default)]
    popularity: Option<f64>,
    #[serde(default)]
    overview: Option<String>,
    #[serde(default)]
    poster_path: Option<String>,
}

const CANDIDATE_POSTER_BASE: &str = "https://image.tmdb.org/t/p/w342";

/// Maps a TMDB `search/movie|tv` response into manual-match candidates.
/// Namespaced id, localized and original names, year, poster and overview;
/// entries without a usable id/name are skipped. The upstream order is kept.
fn parse_candidates(response: &SearchResponse, kind: TmdbKind) -> Vec<MatchCandidate> {
    let mut out = Vec::new();
    for item in &response.results {
        let Ok(tmdb_id) = u32::try_from(item.id) else {
            continue;
        };
        if tmdb_id == 0 || tmdb_id >= 1_000_000_000 {
            continue;
        }
        let (primary, original, date) = match kind {
            TmdbKind::Movie => (
                item.title.as_deref(),
                item.original_title.as_deref(),
                item.release_date.as_deref(),
            ),
            TmdbKind::Tv => (
                item.name.as_deref(),
                item.original_name.as_deref(),
                item.first_air_date.as_deref(),
            ),
        };
        let Some(title) = primary.map(str::trim).filter(|name| !name.is_empty()) else {
            continue;
        };
        let original_title = original
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned);
        let poster = item
            .poster_path
            .as_deref()
            .map(str::trim)
            .filter(|path| path.starts_with('/') && !path.contains(char::is_whitespace))
            .map(|path| format!("{CANDIDATE_POSTER_BASE}{path}"));
        let overview = item
            .overview
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned);
        out.push(MatchCandidate {
            tmdb_id,
            kind: match kind {
                TmdbKind::Movie => MediaKind::Movie,
                TmdbKind::Tv => MediaKind::Series,
            },
            title: title.to_owned(),
            original_title,
            year: year_from_date(date),
            poster,
            overview,
            popularity: item.popularity.filter(|value| value.is_finite()),
        });
    }
    out
}

fn parse_search(
    response: &SearchResponse,
    kind: TmdbKind,
) -> Result<Vec<TitleSearchHit>, MetadataError> {
    Ok(response
        .results
        .iter()
        .filter_map(|item| {
            if item.id == 0 {
                return None;
            }
            let title = match kind {
                TmdbKind::Movie => item.title.as_ref(),
                TmdbKind::Tv => item.name.as_ref(),
            }?;
            if title.trim().is_empty() {
                return None;
            }
            let original_title = match kind {
                TmdbKind::Movie => item.original_title.as_deref(),
                TmdbKind::Tv => item.original_name.as_deref(),
            }
            .map(str::trim)
            .filter(|original| !original.is_empty())
            .map(str::to_owned);
            Some(TitleSearchHit {
                provider_item_id: format!("{}:{}", kind.prefix(), item.id),
                title: title.trim().to_owned(),
                original_title,
                year: year_from_date(match kind {
                    TmdbKind::Movie => item.release_date.as_deref(),
                    TmdbKind::Tv => item.first_air_date.as_deref(),
                }),
                kind: match kind {
                    TmdbKind::Movie => MediaKind::Movie,
                    TmdbKind::Tv => MediaKind::Series,
                },
                popularity: item.popularity.filter(|value| value.is_finite()),
            })
        })
        .collect())
}

#[derive(Deserialize)]
struct Details {
    id: u64,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    original_title: Option<String>,
    #[serde(default)]
    original_name: Option<String>,
    #[serde(default)]
    overview: Option<String>,
    #[serde(default)]
    release_date: Option<String>,
    #[serde(default)]
    first_air_date: Option<String>,
    #[serde(default)]
    vote_average: Option<f32>,
    #[serde(default)]
    vote_count: Option<u32>,
    #[serde(default)]
    runtime: Option<u32>,
    #[serde(default)]
    episode_run_time: Vec<u32>,
    #[serde(default)]
    genres: Vec<GenreEntry>,
    #[serde(default)]
    number_of_seasons: Option<u16>,
    #[serde(default)]
    poster_path: Option<String>,
    #[serde(default)]
    backdrop_path: Option<String>,
    #[serde(default)]
    credits: Option<Credits>,
    #[serde(default)]
    external_ids: Option<ExternalIdsResponse>,
}

#[derive(Deserialize)]
struct GenreEntry {
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct Credits {
    #[serde(default)]
    cast: Vec<CastEntry>,
    #[serde(default)]
    crew: Vec<CrewEntry>,
}

#[derive(Deserialize)]
struct CastEntry {
    #[serde(default)]
    id: u32,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    character: Option<String>,
    #[serde(default)]
    profile_path: Option<String>,
}

#[derive(Deserialize)]
struct CrewEntry {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    job: Option<String>,
}

#[derive(Deserialize)]
struct ExternalIdsResponse {
    #[serde(default)]
    imdb_id: Option<String>,
    #[serde(default)]
    tvdb_id: Option<serde_json::Value>,
}

fn parse_details(
    raw: Details,
    kind: TmdbKind,
    _language: Language,
) -> Result<Title, MetadataError> {
    if raw.id == 0 {
        return Err(MetadataError::Malformed("TMDB item has id 0".into()));
    }
    let title_text = match kind {
        TmdbKind::Movie => raw.title.or(raw.name),
        TmdbKind::Tv => raw.name.or(raw.title),
    }
    .filter(|s| !s.trim().is_empty())
    .ok_or_else(|| MetadataError::Malformed("TMDB item has no title".into()))?;
    let original_title = match kind {
        TmdbKind::Movie => raw.original_title,
        TmdbKind::Tv => raw.original_name.or(raw.original_title),
    }
    .filter(|s| !s.trim().is_empty());
    let mut credits = raw.credits.unwrap_or(Credits {
        cast: Vec::new(),
        crew: Vec::new(),
    });
    let directors = credits
        .crew
        .drain(..)
        .filter(|c| c.job.as_deref().is_some_and(|j| j == "Director"))
        .filter_map(|c| c.name)
        .map(|name| Person { name })
        .collect();
    let cast = credits
        .cast
        .drain(..)
        .filter_map(|c| c.name)
        .take(20)
        .map(|name| Person { name })
        .collect();
    let external_ids = raw.external_ids.unwrap_or(ExternalIdsResponse {
        imdb_id: None,
        tvdb_id: None,
    });
    let ids = ExternalIds {
        tmdb: Some(raw.id as u32),
        imdb: external_ids.imdb_id.filter(|s| !s.trim().is_empty()),
        tvdb: external_ids.tvdb_id.and_then(|v| match v {
            serde_json::Value::Number(n) => n.as_u64().and_then(|n| u32::try_from(n).ok()),
            serde_json::Value::String(s) => s.parse().ok(),
            _ => None,
        }),
        tvmaze: None,
    };
    let rating = raw
        .vote_count
        .filter(|count| *count > 0)
        .and(raw.vote_average)
        .and_then(|v| Rating::new(v).ok());
    let runtime_minutes = match kind {
        TmdbKind::Movie => raw.runtime,
        TmdbKind::Tv => raw
            .episode_run_time
            .into_iter()
            .find(|r| *r > 0)
            .or(raw.runtime),
    }
    .filter(|r| *r > 0);
    let title = Title {
        id: format!("tmdb:{}:{}", kind.prefix(), raw.id),
        kind: match kind {
            TmdbKind::Movie => MediaKind::Movie,
            TmdbKind::Tv => MediaKind::Series,
        },
        title: localized(title_text),
        original_title,
        year: year_from_date(match kind {
            TmdbKind::Movie => raw.release_date.as_deref(),
            TmdbKind::Tv => raw.first_air_date.as_deref(),
        }),
        end_year: None,
        rating,
        genres: raw
            .genres
            .into_iter()
            .filter_map(|g| g.name)
            .filter(|n| !n.trim().is_empty())
            .map(|name| Genre {
                name: localized(name),
            })
            .collect(),
        runtime_minutes,
        seasons_count: match kind {
            TmdbKind::Tv => raw.number_of_seasons.filter(|n| *n > 0),
            TmdbKind::Movie => None,
        },
        synopsis: raw.overview.filter(|s| !s.trim().is_empty()).map(localized),
        directors,
        cast,
        artwork: sc_core::Artwork {
            poster: raw.poster_path.and_then(|p| remote(p, POSTER_BASE)),
            backdrop: raw.backdrop_path.and_then(|p| remote(p, BACKDROP_BASE)),
            logo: None,
        },
        external_ids: ids,
    };
    title
        .validate()
        .map_err(|e| MetadataError::Malformed(format!("TMDB produced an invalid title: {e}")))?;
    Ok(title)
}

/// TV details response used by `airing_schedule`: status + `on_the_air`-style
/// flags + `next_episode_to_air` / `last_episode_to_air` + appended `seasons`.
#[derive(Deserialize, Default)]
struct AiringResponse {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    in_production: Option<bool>,
    #[serde(default)]
    timezone: Option<String>,
    #[serde(default)]
    next_episode_to_air: Option<SeasonEpisode>,
    #[serde(default)]
    last_episode_to_air: Option<SeasonEpisode>,
    #[serde(default)]
    seasons: Option<Vec<SeasonDetails>>,
}

#[derive(Deserialize, Default)]
struct SeasonDetails {
    #[serde(default)]
    episodes: Vec<SeasonEpisode>,
    #[serde(default)]
    episode_count: Option<u32>,
}

/// Converts a TMDB episode object (from `next_episode_to_air`, `last_episode_to_air`
/// or `seasons[].episodes[]`) into an [`UpcomingEpisode`]. Unannounced
/// placeholders (no season/episode number or no valid air_date) are skipped.
fn parse_airing_episode(raw: &SeasonEpisode) -> Option<UpcomingEpisode> {
    let season = raw.season_number.filter(|s| *s > 0)?;
    let episode = raw.episode_number.filter(|e| *e > 0)?;
    let air_date = raw.air_date.as_deref().map(str::trim).filter(|d| !d.is_empty())?;
    let day = sc_core::CalendarDay::parse(&air_date[..air_date.len().min(10)])?;
    let iso = raw
        .air_date_iso
        .as_deref()
        .and_then(|value| sc_core::normalize_iso(&day.iso(), Some(value)));
    Some(UpcomingEpisode {
        season,
        episode,
        name: raw.name.clone().unwrap_or_default(),
        air_date: day.iso(),
        air_date_iso: iso.or_else(|| sc_core::normalize_iso(&day.iso(), None)),
        runtime_minutes: raw.runtime.filter(|r| *r > 0),
        still: raw.still_path.clone().and_then(|path| match remote(path, STILL_BASE) {
            Some(AssetRef::Remote(url)) => Some(url),
            _ => None,
        }),
        overview: raw.overview.clone().filter(|s| !s.trim().is_empty()),
    })
}

#[derive(Deserialize)]
struct SeasonEpisode {
    #[serde(default)]
    episode_number: Option<u16>,
    #[serde(default)]
    season_number: Option<u16>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    overview: Option<String>,
    #[serde(default)]
    runtime: Option<u32>,
    #[serde(default)]
    air_date: Option<String>,
    /// TMDB's own timestamp when present (`air_date` is then its calendar day).
    #[serde(default)]
    air_date_iso: Option<String>,
    #[serde(default)]
    still_path: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watch_providers_pick_requested_region_and_normalise_offers() {
        let raw = r#"{
            "id": 1396,
            "results": {
                "RU": {
                    "link": "https://www.themoviedb.org/tv/1396/watch?locale=RU",
                    "flatrate": [
                        {"provider_id": 9, "provider_name": "Amazon Prime Video", "logo_path": "/p2.jpg", "display_priority": 3},
                        {"provider_id": 0, "provider_name": "Broken", "logo_path": "/x.jpg", "display_priority": 1},
                        {"provider_id": 1, "provider_name": " ", "logo_path": "/y.jpg", "display_priority": 1},
                        {"provider_id": 9, "provider_name": "Amazon Prime Video", "logo_path": "/p2.jpg", "display_priority": 9}
                    ],
                    "free": [{"provider_id": 10, "provider_name": "Free TV", "logo_path": "relative.jpg", "display_priority": 1, "type": "free"}],
                    "buy": [
                        {"provider_id": 12, "provider_name": "Apple TV", "logo_path": "/a.jpg", "display_priority": 2},
                        {"provider_id": 9, "provider_name": "Amazon Prime Video", "logo_path": "/p2.jpg", "display_priority": 5}
                    ],
                    "rent": [{"provider_id": 2, "provider_name": "Apple TV", "logo_path": null, "display_priority": 1}]
                },
                "US": {
                    "link": "https://www.themoviedb.org/tv/1396/watch?locale=US",
                    "flatrate": [{"provider_id": 8, "provider_name": "Netflix", "logo_path": "/n.jpg", "display_priority": 1}]
                }
            }
        }"#;
        let us = {
            let response: WatchProvidersResponse = serde_json::from_str(raw).unwrap();
            response.into_answer("US", Language::En)
        };
        assert_eq!(us.flatrate[0].name, "Netflix");
        let response: WatchProvidersResponse = serde_json::from_str(raw).unwrap();
        let ru = response.into_answer("RU", Language::Ru);
        assert_eq!(ru.link.as_deref(), Some("https://www.themoviedb.org/tv/1396/watch?locale=RU"));
        assert_eq!(ru.flatrate.len(), 1, "broken and duplicate offers are dropped");
        assert_eq!(ru.flatrate[0].name, "Amazon Prime Video");
        assert_eq!(ru.flatrate[0].logo_path.as_deref(), Some("/p2.jpg"));
        assert_eq!(ru.free.len(), 1);
        assert_eq!(ru.free[0].logo_path, None, "relative logos are rejected");
        assert_eq!(ru.rent.len(), 1);
        assert_eq!(ru.buy.len(), 1, "same provider in buy after flatrate is kept");
        assert_eq!(ru.buy[0].provider_id, 12);
        assert!(ru.has_offers());

        let other: WatchProvidersResponse = serde_json::from_str(raw).unwrap();
        let de = other.into_answer("DE", Language::En);
        assert!(de.link.is_none());
        assert!(!de.has_offers());
        assert_eq!(de, WatchProviders::default());
    }

    #[test]
    fn watch_providers_accept_missing_fields_and_reject_bad_ids() {
        let response: WatchProvidersResponse = serde_json::from_str(r#"{"results": {}}"#).unwrap();
        assert!(!response.into_answer("RU", Language::Ru).has_offers());
        // Offers without provider_name are skipped instead of failing the whole answer.
        let response: WatchProvidersResponse = serde_json::from_str(
            r#"{"results":{"RU":{"flatrate":[{"provider_id":5}]}}}"#,
        )
        .unwrap();
        let answer = response.into_answer("RU", Language::Ru);
        assert!(!answer.has_offers());
        assert!(parse_item_id("book:1").is_err());
    }

    #[test]
    fn item_ids_are_kind_scoped() {
        assert_eq!(parse_item_id("movie:603").unwrap(), (TmdbKind::Movie, 603));
        assert_eq!(parse_item_id("tv:1396").unwrap(), (TmdbKind::Tv, 1396));
        assert_eq!(parse_item_id("603").unwrap(), (TmdbKind::Movie, 603));
        assert!(parse_item_id("tv:0").is_err());
        assert!(parse_item_id("book:1").is_err());
    }

    #[test]
    fn search_results_map_movies_and_tv() {
        let raw = r#"{"results":[
            {"id":603,"title":"Матрица","original_title":"The Matrix","release_date":"1999-03-31","popularity":70.5},
            {"id":1396,"name":"Во все тяжкие","original_name":"Breaking Bad","first_air_date":"2008-01-20","popularity":50.25},
            {"id":7,"title":"No Original","name":"No Original","release_date":"2000-01-01","first_air_date":"2000-01-01"}
        ]}"#;
        let response: SearchResponse = serde_json::from_str(raw).unwrap();
        let movies = parse_search(&response, TmdbKind::Movie).unwrap();
        assert_eq!(movies[0].provider_item_id, "movie:603");
        assert_eq!(movies[0].title, "Матрица");
        assert_eq!(movies[0].original_title.as_deref(), Some("The Matrix"));
        assert_eq!(movies[0].year, Some(1999));
        assert_eq!(movies[0].popularity, Some(70.5));
        assert_eq!(movies[1].original_title, None);
        assert_eq!(movies[1].popularity, None);
        let shows = parse_search(&response, TmdbKind::Tv).unwrap();
        assert_eq!(shows[0].kind, MediaKind::Series);
        assert_eq!(shows[0].provider_item_id, "tv:1396");
        assert_eq!(shows[0].title, "Во все тяжкие");
        assert_eq!(shows[0].original_title.as_deref(), Some("Breaking Bad"));
        assert_eq!(shows[0].popularity, Some(50.25));
        assert_eq!(shows[1].provider_item_id, "tv:7");
        assert_eq!(shows[1].original_title, None);
    }

    #[test]
    fn movie_details_map_credits_and_images() {
        let raw = r#"{
            "id":603,"title":"Матрица","original_title":"The Matrix",
            "overview":"Нео узнаёт правду.","release_date":"1999-03-31",
            "vote_average":8.2,"vote_count":24000,"runtime":136,
            "genres":[{"name":"Фантастика"}],"poster_path":"/p.jpg",
            "backdrop_path":"/b.jpg",
            "credits":{"cast":[{"name":"Киану Ривз","character":"Neo"}],
                       "crew":[{"name":"Лана Вачовски","job":"Director"}]},
            "external_ids":{"imdb_id":"tt0133093","tvdb_id":null}
        }"#;
        let details: Details = serde_json::from_str(raw).unwrap();
        let title = parse_details(details, TmdbKind::Movie, Language::Ru).unwrap();
        assert_eq!(title.id, "tmdb:movie:603");
        assert_eq!(title.rating.unwrap().value(), 8.2);
        assert_eq!(title.directors[0].name, "Лана Вачовски");
        assert_eq!(title.cast[0].name, "Киану Ривз");
        assert_eq!(title.external_ids.imdb.as_deref(), Some("tt0133093"));
        assert!(title.artwork.poster.is_some());
    }

    #[test]
    fn zero_votes_mean_no_rating() {
        let raw = r#"{"id":1,"title":"X","vote_average":0.0,"vote_count":0}"#;
        let details: Details = serde_json::from_str(raw).unwrap();
        let title = parse_details(details, TmdbKind::Movie, Language::En).unwrap();
        assert_eq!(title.rating, None);
    }

    #[test]
    fn tv_details_keep_season_count() {
        let raw = r#"{"id":1396,"name":"Breaking Bad","number_of_seasons":5,
                      "episode_run_time":[47],"first_air_date":"2008-01-20"}"#;
        let details: Details = serde_json::from_str(raw).unwrap();
        let title = parse_details(details, TmdbKind::Tv, Language::En).unwrap();
        assert_eq!(title.kind, MediaKind::Series);
        assert_eq!(title.seasons_count, Some(5));
        assert_eq!(title.runtime_minutes, Some(47));
    }

    #[test]
    fn empty_credential_is_rejected_before_network() {
        assert!(TmdbClient::new("   ").is_err());
    }

    #[test]
    fn language_mapping_uses_regional_tags() {
        assert_eq!(TmdbClient::language(Language::Ru), "ru-RU");
        assert_eq!(TmdbClient::language(Language::En), "en-US");
    }

    #[test]
    fn discover_sections_map_to_tmdb_endpoints() {
        assert_eq!(
            section_endpoint(DiscoverSection::Trending),
            ("trending/all/week", None)
        );
        assert_eq!(
            section_endpoint(DiscoverSection::Movies),
            ("movie/popular", Some(TmdbKind::Movie))
        );
        assert_eq!(
            section_endpoint(DiscoverSection::Series),
            ("tv/popular", Some(TmdbKind::Tv))
        );
        assert_eq!(
            section_endpoint(DiscoverSection::TopRatedMovies),
            ("movie/top_rated", Some(TmdbKind::Movie))
        );
        assert_eq!(
            section_endpoint(DiscoverSection::TopRatedSeries),
            ("tv/top_rated", Some(TmdbKind::Tv))
        );
    }

    #[test]
    fn mixed_trending_results_preserve_order_and_media_type() {
        let raw = r#"{"page":1,"total_pages":1,"results":[
            {"id":603,"media_type":"movie","title":"Localized Movie","original_title":"The Matrix",
             "overview":"Neo.","release_date":"1999-03-31","vote_average":8.2,"vote_count":100,
             "poster_path":"/p.jpg","backdrop_path":"/b.jpg"},
            {"id":1396,"media_type":"tv","name":"Localized Show","original_name":"Breaking Bad",
             "first_air_date":"2008-01-20","vote_average":8.9,"vote_count":50,"poster_path":"/show.jpg"},
            {"id":77,"media_type":"person","name":"Someone"},
            {"id":0,"media_type":"movie","title":"Broken"},
            {"id":88,"media_type":"movie","title":"   ","release_date":"2020-01-01"},
            {"id":99,"media_type":"movie","title":"No Poster Movie","release_date":"not-a-date",
             "vote_average":9.0,"vote_count":0}
        ]}"#;
        let response: ListResponse = serde_json::from_str(raw).unwrap();
        let titles: Vec<Title> = response
            .results
            .iter()
            .filter_map(|item| parse_list_item(item, None, Language::Ru))
            .collect();
        let ids: Vec<&str> = titles.iter().map(|title| title.id.as_str()).collect();
        assert_eq!(ids, vec!["tmdb:movie:603", "tmdb:tv:1396", "tmdb:movie:99"]);
        assert_eq!(titles[0].kind, MediaKind::Movie);
        assert_eq!(titles[1].kind, MediaKind::Series);
        assert_eq!(titles[0].title.ru.as_deref(), Some("Localized Movie"));
        assert_eq!(titles[0].title.en.as_deref(), Some("The Matrix"));
        assert_eq!(titles[0].original_title.as_deref(), Some("The Matrix"));
        assert_eq!(titles[0].year, Some(1999));
        assert_eq!(titles[0].rating.unwrap().value(), 8.2);
        assert_eq!(titles[0].external_ids.tmdb, Some(603));
        assert_eq!(
            titles[0].artwork.poster,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w500/p.jpg".into()
            ))
        );
        assert_eq!(
            titles[0].artwork.backdrop,
            Some(AssetRef::Remote(
                "https://image.tmdb.org/t/p/w1280/b.jpg".into()
            ))
        );
        assert_eq!(titles[1].year, Some(2008));
        assert_eq!(titles[1].rating.unwrap().value(), 8.9);
        assert!(titles[1].artwork.backdrop.is_none());
        assert_eq!(titles[1].seasons_count, None);
        assert_eq!(titles[1].runtime_minutes, None);
        assert!(titles[1].genres.is_empty());
        assert_eq!(titles[2].rating, None);
        assert_eq!(titles[2].year, None);
        assert!(titles[2].artwork.poster.is_none());
    }

    #[test]
    fn list_items_need_a_fallback_kind_and_a_usable_title() {
        let raw = r#"{"id":1396,"name":"Show","first_air_date":"2024-01-15"}"#;
        let item: ListItem = serde_json::from_str(raw).unwrap();
        assert!(parse_list_item(&item, None, Language::En).is_none());
        let series = parse_list_item(&item, Some(TmdbKind::Tv), Language::En).unwrap();
        assert_eq!(series.id, "tmdb:tv:1396");
        assert_eq!(series.kind, MediaKind::Series);
        assert_eq!(series.title.en.as_deref(), Some("Show"));
        assert_eq!(series.title.ru, None);
        assert!(parse_list_item(&item, Some(TmdbKind::Movie), Language::En).is_none());
    }

    #[test]
    fn list_title_localization_keeps_original_as_secondary_text() {
        let ru = list_localized(Language::Ru, "Localized", Some("Original"));
        assert_eq!(ru.ru.as_deref(), Some("Localized"));
        assert_eq!(ru.en.as_deref(), Some("Original"));
        let same = list_localized(Language::Ru, "Original", Some("Original"));
        assert_eq!(same.ru.as_deref(), Some("Original"));
        assert_eq!(same.en, None);
        let en = list_localized(Language::En, "Original", Some("Original"));
        assert_eq!(en.en.as_deref(), Some("Original"));
        assert_eq!(en.ru, None);
    }

    #[test]
    fn candidates_keep_namespace_year_poster_overview_and_skip_junk() {
        let raw = r#"{"results":[
            {"id":603,"title":"  Матрица  ","original_title":"The Matrix","release_date":"1999-03-31","overview":"Хакер узнаёт правду.","poster_path":"/matrix.jpg","popularity":99.5},
            {"id":604,"title":"","name":"Имя только для тв","release_date":"2003-05-15","poster_path":"relative.jpg"},
            {"id":0,"title":"Zero id","release_date":"2000-01-01"},
            {"id":1396,"name":"Во все тяжкие","original_name":"Breaking Bad","first_air_date":"2008-01-20","poster_path":"/bb.jpg","overview":"  "}
        ]}"#;
        let response: SearchResponse = serde_json::from_str(raw).unwrap();
        let movies = parse_candidates(&response, TmdbKind::Movie);
        // Movie parse takes `title`; empty titles are skipped, `name` is not a movie field.
        assert_eq!(movies.len(), 1, "{movies:?}");
        let matrix = &movies[0];
        assert_eq!(matrix.tmdb_id, 603);
        assert_eq!(matrix.kind, MediaKind::Movie);
        assert_eq!(matrix.title, "Матрица");
        assert_eq!(matrix.original_title.as_deref(), Some("The Matrix"));
        assert_eq!(matrix.year, Some(1999));
        assert_eq!(matrix.poster.as_deref(), Some("https://image.tmdb.org/t/p/w342/matrix.jpg"));
        assert_eq!(matrix.overview.as_deref(), Some("Хакер узнаёт правду."));
        assert_eq!(matrix.popularity, Some(99.5));

        // Series parsing reads `name`; movie fields are ignored (id 604 has no name).
        let shows = parse_candidates(&response, TmdbKind::Tv);
        assert_eq!(shows.len(), 2, "{shows:?}");
        assert!(shows.iter().all(|c| c.kind == MediaKind::Series), "tv candidates are series");
        let bb = shows.iter().find(|c| c.tmdb_id == 1396).expect("Breaking Bad candidate");
        assert_eq!(bb.tmdb_id, 1396);
        assert_eq!(bb.kind, MediaKind::Series);
        assert_eq!(bb.title, "Во все тяжкие");
        assert_eq!(bb.original_title.as_deref(), Some("Breaking Bad"));
        assert_eq!(bb.year, Some(2008));
        assert_eq!(bb.poster.as_deref(), Some("https://image.tmdb.org/t/p/w342/bb.jpg"));
        assert_eq!(bb.overview, None, "blank overview becomes null");

        // Broken poster paths never become URLs; missing optional fields stay None.
        let raw = r#"{"results":[
            {"id":7,"title":"Bad Poster","release_date":"not-a-date","poster_path":"https://evil.example/x.jpg"},
            {"id":8,"title":"Relative Poster","poster_path":"/a b.jpg","overview":null},
            {"id":9,"title":"No Extras"}
        ]}"#;
        let response: SearchResponse = serde_json::from_str(raw).unwrap();
        let list = parse_candidates(&response, TmdbKind::Movie);
        assert_eq!(list.len(), 3);
        assert!(list.iter().all(|candidate| candidate.poster.is_none()), "{list:?}");
        assert_eq!(list[0].year, None);
        assert_eq!(list[2].original_title, None);
        assert_eq!(list[2].overview, None);
        assert_eq!(list[2].popularity, None);
    }

    #[tokio::test]
    async fn candidate_search_calls_tmdb_search_endpoints_with_kind_year_and_language() {
        use std::collections::HashMap;
        use std::sync::{Arc, Mutex};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        fn percent_decode(input: &str) -> String {
            let bytes = input.as_bytes();
            let mut out = Vec::with_capacity(bytes.len());
            let mut i = 0;
            while i < bytes.len() {
                if bytes[i] == b'%' && i + 2 < bytes.len() {
                    if let Ok(byte) = u8::from_str_radix(&input[i + 1..i + 3], 16) {
                        out.push(byte);
                        i += 3;
                        continue;
                    }
                }
                out.push(bytes[i]);
                i += 1;
            }
            String::from_utf8_lossy(&out).into_owned()
        }
        // Tiny raw-TCP HTTP/1.1 mock (sc-metadata has no HTTP server dev-dependency).
        let calls: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let base = format!("http://{}/3", listener.local_addr().unwrap());
        let calls_server = Arc::clone(&calls);
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { break };
                let calls = Arc::clone(&calls_server);
                tokio::spawn(async move {
                    let mut buffer = vec![0u8; 8192];
                    let Ok(read) = stream.read(&mut buffer).await else { return };
                    let request = String::from_utf8_lossy(&buffer[..read]).into_owned();
                    let first_line = request.lines().next().unwrap_or_default().to_owned();
                    // "GET /3/search/movie?language=ru-RU&query=... HTTP/1.1"
                    let target = first_line.split_whitespace().nth(1).unwrap_or("/");
                    let (path, query) = target.split_once('?').unwrap_or((target, ""));
                    let mut params: HashMap<String, String> = HashMap::new();
                    for pair in query.split('&') {
                        if let Some((k, v)) = pair.split_once('=') {
                            params.insert(k.to_owned(), percent_decode(&v.replace('+', " ")));
                        }
                    }
                    let kind = path.rsplit('/').next().unwrap_or("").to_owned();
                    let key = |name: &str| params.get(name).cloned().unwrap_or_default();
                    calls.lock().unwrap().push(format!(
                        "{kind}|query={}|lang={}|year={}|tv_year={}|adult={}",
                        key("query"), key("language"), key("year"), key("first_air_date_year"), key("include_adult")
                    ));
                    let (status, body) = if key("query") == "fail" {
                        ("500 Internal Server Error", r#"{"status_message":"down"}"#.to_owned())
                    } else {
                        let body = match kind.as_str() {
                            "movie" => r#"{"results":[
                                {"id":603,"title":"Матрица","original_title":"The Matrix","release_date":"1999-03-31","poster_path":"/m.jpg","overview":"Нео.","popularity":10.0},
                                {"id":604,"title":"Матрица: Перезагрузка","original_title":"The Matrix Reloaded","release_date":"2003-05-15","poster_path":"/m2.jpg","popularity":90.0}
                            ]}"#,
                            _ => r#"{"results":[
                                {"id":1396,"name":"Во все тяжкие","original_name":"Breaking Bad","first_air_date":"2008-01-20","poster_path":"/b.jpg","overview":"Химия.","popularity":50.0}
                            ]}"#,
                        };
                        ("200 OK", body.to_owned())
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        let client = TmdbClient::with_base_url(TmdbAuth::ApiKey("test-key".into()), &base).unwrap();

        // kind = movie, year given -> only search/movie with `year`, language ru-RU.
        let movies = client.search_candidates(&CandidateQuery { query: " матрица ".into(), kind: Some(MediaKind::Movie), year: Some(1999) }, Language::Ru).await.unwrap();
        assert_eq!(movies.len(), 1, "year is a hard filter even though TMDB returned a 2003 title too");
        assert_eq!(movies[0].tmdb_id, 603);
        assert_eq!(movies[0].kind, MediaKind::Movie, "a movie candidate is never reported as a series");
        let calls_now = calls.lock().unwrap().clone();
        assert_eq!(calls_now.len(), 1, "only the movie endpoint is called when kind is fixed: {calls_now:?}");
        assert_eq!(calls_now[0], "movie|query=матрица|lang=ru-RU|year=1999|tv_year=|adult=false", "the query is trimmed before it is sent");

        // kind = series, year given -> only search/tv with first_air_date_year; en-US.
        calls.lock().unwrap().clear();
        let shows = client.search_candidates(&CandidateQuery { query: "breaking bad".into(), kind: Some(MediaKind::Series), year: Some(2008) }, Language::En).await.unwrap();
        assert_eq!(shows.len(), 1);
        assert_eq!(shows[0].kind, MediaKind::Series);
        assert_eq!(shows[0].tmdb_id, 1396);
        let calls_now = calls.lock().unwrap().clone();
        assert_eq!(calls_now, vec!["tv|query=breaking bad|lang=en-US|year=|tv_year=2008|adult=false".to_string()]);
        // A year that no candidate has yields an empty, successful list (the mock still returns the 2008 show).
        let none = client.search_candidates(&CandidateQuery { query: "breaking bad".into(), kind: Some(MediaKind::Series), year: Some(1999) }, Language::En).await.unwrap();
        assert!(none.is_empty());
        assert_eq!(calls.lock().unwrap().len(), 2, "the provider was still queried for the other year");

        // kind = None -> both endpoints, no year filter, merged by popularity descending.
        calls.lock().unwrap().clear();
        let mixed = client.search_candidates(&CandidateQuery { query: "матрица".into(), kind: None, year: None }, Language::Ru).await.unwrap();
        assert_eq!(mixed.len(), 3);
        assert_eq!(mixed.iter().map(|c| (c.tmdb_id, c.kind)).collect::<Vec<_>>(), vec![(604, MediaKind::Movie), (1396, MediaKind::Series), (603, MediaKind::Movie)]);
        let calls_now = calls.lock().unwrap().clone();
        assert!(calls_now.iter().any(|c| c.starts_with("movie|query=") && c.contains("tv_year=|adult=false")), "{calls_now:?}");
        assert!(calls_now.iter().any(|c| c.starts_with("tv|query=")), "{calls_now:?}");

        // Blank query never touches the network.
        calls.lock().unwrap().clear();
        let empty = client.search_candidates(&CandidateQuery { query: "   ".into(), kind: None, year: None }, Language::Ru).await.unwrap();
        assert!(empty.is_empty());
        assert!(calls.lock().unwrap().is_empty());

        // Upstream failure surfaces as MetadataError::Provider (the HTTP layer degrades it).
        let err = client.search_candidates(&CandidateQuery { query: "fail".into(), kind: Some(MediaKind::Movie), year: None }, Language::Ru).await.unwrap_err();
        assert!(matches!(err, MetadataError::Provider { .. }), "{err:?}");
        handle.abort();
    }

    #[test]
    fn videos_prefer_trailer_official_and_youtube() {
        let raw = r#"{
            "id": 335984,
            "videos": {"results": [
                {"key":"fanClip111","site":"YouTube","type":"Clip","name":"Clip","official":true,"iso_639_1":"en","published_at":"2020-01-01T00:00:00.000Z"},
                {"key":"ruTrailer11","site":"YouTube","type":"Trailer","name":"Русский трейлер","official":true,"iso_639_1":"ru","published_at":"2017-05-08T00:00:00.000Z"},
                {"key":"enTrailer22","site":"YouTube","type":"Trailer","name":"Official Trailer","official":true,"iso_639_1":"en","published_at":"2017-05-08T00:00:00.000Z"},
                {"key":"enFanTrail3","site":"YouTube","type":"Trailer","name":"Fan trailer","official":false,"iso_639_1":"en"},
                {"key":"vimeo123456","site":"Vimeo","type":"Trailer","name":"Vimeo","official":true},
                {"key":"bad key<script>","site":"YouTube","type":"Trailer","name":"XSS","official":true},
                {"site":"YouTube","type":"Trailer","name":"no key"},
                {"key":"ruTrailer11","site":"YouTube","type":"Trailer","name":"Дубль","official":true,"iso_639_1":"ru"}
            ]},
            "images": {
                "backdrops": [
                    {"file_path":"/bd1.jpg","iso_639_1":null,"width":3840,"height":2160},
                    {"file_path":"/bd1.jpg","iso_639_1":null},
                    {"file_path":"/bd_fr.jpg","iso_639_1":"fr"},
                    {"file_path":"/../evil.jpg","iso_639_1":null},
                    {"file_path":"/bd2.jpg","iso_639_1":"ru"}
                ],
                "posters": [{"file_path":"/p1.jpg","iso_639_1":"ru"},{"file_path":"/p2.jpg","iso_639_1":"en"}]
            }
        }"#;
        let details: MediaDetails = serde_json::from_str(raw).unwrap();
        let media = parse_title_media(details, Language::Ru);
        assert_eq!(media.videos[0].key, "ruTrailer11", "ru official trailer first");
        assert_eq!(media.videos[0].kind, "Trailer");
        assert_eq!(media.videos[0].site, "YouTube");
        assert_eq!(media.videos[1].key, "enTrailer22");
        assert!(media.videos.iter().all(|v| v.site == "YouTube" && valid_youtube_key(&v.key)));
        assert_eq!(media.videos.iter().filter(|v| v.key == "ruTrailer11").count(), 1, "dedup by key");
        let pos = |k: &str| media.videos.iter().position(|v| v.key == k).unwrap();
        assert_eq!(media.videos[1].language.as_deref(), Some("en"));
        assert!(pos("ruTrailer11") < pos("enFanTrail3"));
        assert!(pos("enFanTrail3") < pos("fanClip111"));
        assert_eq!(media.images.backdrops, vec![
            "https://image.tmdb.org/t/p/w1280/bd1.jpg".to_string(),
            "https://image.tmdb.org/t/p/w1280/bd2.jpg".to_string(),
        ]);
        assert_eq!(media.images.posters, vec!["https://image.tmdb.org/t/p/w500/p1.jpg".to_string()]);

        // English UI prefers the English official trailer.
        let details: MediaDetails = serde_json::from_str(raw).unwrap();
        let en = parse_title_media(details, Language::En);
        assert_eq!(en.videos[0].key, "enTrailer22");
        assert_eq!(en.videos[1].key, "ruTrailer11");

        // Missing videos/images → empty lists, never an error.
        let empty: MediaDetails = serde_json::from_str(r#"{"id":1}"#).unwrap();
        let media = parse_title_media(empty, Language::Ru);
        assert!(media.videos.is_empty() && media.images.backdrops.is_empty() && media.images.posters.is_empty());

        // Fan trailer still surfaces when nothing official exists.
        let only_fan: MediaDetails = serde_json::from_str(r#"{"videos":{"results":[{"key":"fanTrailer9","site":"YouTube","type":"Trailer","name":"Fan","official":false}]}}"#).unwrap();
        let fan = parse_title_media(only_fan, Language::Ru);
        assert_eq!(fan.videos.len(), 1);
        assert_eq!(fan.videos[0].site, "YouTube");
        assert_eq!(fan.videos[0].kind, "Trailer");
    }

    #[test]
    fn person_filmography_maps_combined_credits() {
        let raw = r#"{
            "id": 17419,
            "name": "Брайан Крэнстон",
            "biography": "  Актёр.  ",
            "profile_path": "/bc.jpg",
            "combined_credits": {"cast": [
                {"id":1396,"media_type":"tv","name":"Во все тяжкие","character":"Walter White","first_air_date":"2008-01-20","poster_path":"/bb.jpg","vote_average":8.9,"vote_count":1000,"popularity":20.0},
                {"id":1396,"media_type":"tv","name":"Во все тяжкие","character":"Walt","first_air_date":"2008-01-20","poster_path":"/bb.jpg","vote_average":8.9,"vote_count":1000},
                {"id":187,"media_type":"movie","title":"Бойцовский клуб","character":"Narrator","release_date":"1999-10-15","poster_path":"/fc.jpg","vote_average":8.4,"vote_count":2000,"popularity":60.0},
                {"id":999,"media_type":"movie","title":"Без даты","character":"","vote_average":0.0,"vote_count":0},
                {"id":5,"media_type":"person","name":"Not a work"},
                {"id":6,"media_type":"movie","title":""}
            ]}
        }"#;
        let response: PersonResponse = serde_json::from_str(raw).unwrap();
        let person = parse_person(response, 17419);
        assert_eq!(person.tmdb_id, 17419);
        assert_eq!(person.name, "Брайан Крэнстон");
        assert_eq!(person.biography.as_deref(), Some("Актёр."));
        assert_eq!(person.profile.as_deref(), Some("https://image.tmdb.org/t/p/w185/bc.jpg"));
        assert_eq!(person.filmography.len(), 3, "dedup, non-acting and nameless dropped");
        assert_eq!(person.filmography[0].year, Some(2008), "newest works first");
        let fc = person.filmography.iter().find(|w| w.tmdb_id == 187).unwrap();
        assert_eq!(fc.kind, "movie");
        assert_eq!(fc.title, "Бойцовский клуб");
        assert_eq!(fc.year, Some(1999));
        assert_eq!(fc.character.as_deref(), Some("Narrator"));
        assert_eq!(fc.poster.as_deref(), Some("https://image.tmdb.org/t/p/w500/fc.jpg"));
        let bb = person.filmography.iter().find(|w| w.tmdb_id == 1396).unwrap();
        assert_eq!(bb.kind, "tv");
        assert_eq!(bb.year, Some(2008));
        let nodate = person.filmography.iter().find(|w| w.tmdb_id == 999).unwrap();
        assert_eq!(nodate.rating, None, "zero votes mean no rating");
        assert_eq!(nodate.year, None);
        let empty: PersonResponse = serde_json::from_str(r#"{"name":"X"}"#).unwrap();
        assert!(parse_person(empty, 1).filmography.is_empty());
    }

    #[test]
    fn airing_schedule_parses_next_and_future_episodes_and_skips_past_ones() {
        let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
        let plus = |days: i64| (chrono::Utc::now() + chrono::Duration::days(days)).format("%Y-%m-%d").to_string();
        let minus = (chrono::Utc::now() - chrono::Duration::days(2)).format("%Y-%m-%d").to_string();
        let raw = format!(
            r#"{{
              "id": 1396, "status": "Returning Series", "in_production": true, "timezone": "America/New_York",
              "next_episode_to_air": {{"episode_number": 4, "season_number": 5, "name": "Next One", "air_date": "{d1}", "air_date_iso": "{d1}T21:00:00.000Z", "runtime": 47, "still_path": "/s.jpg"}},
              "last_episode_to_air": {{"episode_number": 3, "season_number": 5, "name": "Just Aired", "air_date": "{today}", "runtime": 47}},
              "seasons": [{{"season_number": 5, "episode_count": 6, "episodes": [
                {{"episode_number": 0, "season_number": 5, "name": "Specials", "air_date": "{d2}"}},
                {{"episode_number": 3, "season_number": 5, "name": "Past", "air_date": "{past}"}},
                {{"episode_number": 4, "season_number": 5, "name": "Next One duplicate", "air_date": "{d1}"}},
                {{"episode_number": 5, "season_number": 5, "name": "Unannounced", "air_date": ""}},
                {{"episode_number": 6, "season_number": 5, "name": "", "air_date": "{d2}"}},
                {{"episode_number": 7, "season_number": 5, "name": "Bad date", "air_date": "2026-02-30"}}
              ]}}]
            }}"#,
            d1 = plus(3), d2 = plus(10), today = today, past = minus
        );
        let parsed: AiringResponse = serde_json::from_str(&raw).unwrap();
        let schedule = |parsed: AiringResponse| -> AiringStatus {
            // Same normalisation as the provider method, without the network round-trip.
            let mut candidates = Vec::new();
            if let Some(e) = parsed.next_episode_to_air.as_ref().and_then(parse_airing_episode) { candidates.push(e); }
            if let Some(e) = parsed.last_episode_to_air.as_ref().and_then(parse_airing_episode) { candidates.push(e); }
            for s in parsed.seasons.unwrap_or_default() { for r in s.episodes { if let Some(e) = parse_airing_episode(&r) { candidates.push(e); } } }
            let upcoming = sc_core::upcoming_from(&today, candidates, 60);
            AiringStatus { status: parsed.status.unwrap_or_default(), on_the_air: true, next_episode: upcoming.first().cloned(), upcoming, air_timezone: parsed.timezone }
        };
        let s = schedule(parsed);
        assert_eq!(s.status, "Returning Series");
        assert_eq!(s.air_timezone.as_deref(), Some("America/New_York"));
        let dates: Vec<(u16, u16, String)> = s.upcoming.iter().map(|e| (e.season, e.episode, e.air_date.clone())).collect();
        assert_eq!(dates, vec![(5, 3, today.clone()), (5, 4, plus(3)), (5, 6, plus(10))], "today + next + future only, sorted, deduped by S/E, invalid skipped");
        let next = s.next_episode.unwrap();
        assert_eq!((next.season, next.episode), (5, 3), "a same-day episode is the next one");
        assert_eq!(next.air_date_iso.as_deref(), Some(format!("{today}T00:00:00Z").as_str()));
        let e4 = s.upcoming.iter().find(|e| e.episode == 4).unwrap();
        assert_eq!(e4.name, "Next One", "the first occurrence (next_episode_to_air) wins over the seasons copy");
        assert_eq!(e4.runtime_minutes, Some(47));
        assert_eq!(e4.still.as_deref(), Some("https://image.tmdb.org/t/p/w780/s.jpg"));
        assert_eq!(e4.air_date_iso, Some(format!("{}T21:00:00Z", plus(3))));
        // Ended show without next_episode_to_air: nothing scheduled, no panic.
        let ended: AiringResponse = serde_json::from_str(r#"{"id": 1, "status": "Ended", "seasons": [{"season_number": 1}]}"#).unwrap();
        let e = schedule(ended);
        assert!(e.next_episode.is_none() && e.upcoming.is_empty());
    }
}

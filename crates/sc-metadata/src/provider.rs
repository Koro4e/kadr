use async_trait::async_trait;
use sc_core::{Episode, Language, Title, UpcomingEpisode};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum MetadataError {
    #[error("metadata provider '{provider}' failed: {message}")]
    Provider { provider: String, message: String },
    #[error("metadata provider authentication failed")]
    Unauthorized,
    #[error("metadata response was malformed: {0}")]
    Malformed(String),
    #[error("metadata item not found")]
    NotFound,
    #[error("metadata network policy rejected the request: {0}")]
    Policy(String),
}

/// Discovery shelves served by `/api/discover`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DiscoverSection {
    Trending,
    Movies,
    Series,
    TopRatedMovies,
    TopRatedSeries,
}

impl DiscoverSection {
    pub const ALL: [Self; 5] = [
        Self::Trending,
        Self::Movies,
        Self::Series,
        Self::TopRatedMovies,
        Self::TopRatedSeries,
    ];

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "trending" => Some(Self::Trending),
            "movies" => Some(Self::Movies),
            "series" => Some(Self::Series),
            "top_rated_movies" => Some(Self::TopRatedMovies),
            "top_rated_series" => Some(Self::TopRatedSeries),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Trending => "trending",
            Self::Movies => "movies",
            Self::Series => "series",
            Self::TopRatedMovies => "top_rated_movies",
            Self::TopRatedSeries => "top_rated_series",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct TitleSearchHit {
    pub provider_item_id: String,
    /// Localized name from the search response (`title`/`name`).
    pub title: String,
    /// Original-language name from the search response
    /// (`original_title`/`original_name`), when the provider supplies it.
    pub original_title: Option<String>,
    pub year: Option<u16>,
    pub kind: sc_core::MediaKind,
    /// Provider popularity signal used to rank otherwise equal candidates.
    pub popularity: Option<f64>,
}

/// One TMDB search candidate for the manual "refine metadata" dialog.
/// Everything the user needs to recognise the right item: numeric id,
/// namespace (`movie` / `series`), localized and original name, year, poster.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct MatchCandidate {
    pub tmdb_id: u32,
    /// Local kind of the candidate: `movie` or `series` (matches `Title.kind`
    /// and the `kind` accepted by `POST /api/titles/{id}/match`).
    pub kind: sc_core::MediaKind,
    /// Localized title as TMDB returned it for the requested language.
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<u16>,
    /// Full poster URL (`https://image.tmdb.org/t/p/w342/...`) or `None`.
    #[serde(default)]
    pub poster: Option<String>,
    /// Short overview in the requested language, when TMDB has one.
    #[serde(default)]
    pub overview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub popularity: Option<f64>,
}

/// Filters for a candidate lookup. `kind` empty = both movies and series.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CandidateQuery {
    pub query: String,
    pub kind: Option<sc_core::MediaKind>,
    pub year: Option<u16>,
}

/// Where to watch a title legally in one region, as reported by TMDB's
/// `watch/providers` endpoint (data source: JustWatch).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WatchProviders {
    /// JustWatch deep link for the title in the requested region, when any
    /// offer exists there.
    pub link: Option<String>,
    pub flatrate: Vec<WatchProviderOffer>,
    pub free: Vec<WatchProviderOffer>,
    pub ads: Vec<WatchProviderOffer>,
    pub rent: Vec<WatchProviderOffer>,
    pub buy: Vec<WatchProviderOffer>,
}

impl WatchProviders {
    /// True when the region has at least one offer in any category.
    pub fn has_offers(&self) -> bool {
        !(self.flatrate.is_empty()
            && self.free.is_empty()
            && self.ads.is_empty()
            && self.rent.is_empty()
            && self.buy.is_empty())
    }
}

/// One provider offer (a service, its logo path and display priority).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct WatchProviderOffer {
    pub provider_id: u32,
    pub name: String,
    #[serde(default)]
    pub logo_path: Option<String>,
    #[serde(default)]
    pub display_priority: u32,
    /// Direct watch link when the provider answered with one.
    #[serde(default)]
    pub link: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EpisodeQuery {
    pub provider_item_id: String,
    pub season: u16,
}

/// TMDB `status` of a TV show: `Returning Series`, `In Production`, `Planned`,
/// `Ended`, `Canceled`, `Pilot`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiringStatus {
    pub status: String,
    pub on_the_air: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_episode: Option<UpcomingEpisode>,
    /// Future episodes known to the provider (`next_episode_to_air`, a future
    /// `last_episode_to_air`, and future entries of `seasons[].episodes`),
    /// sorted by air_date and de-duplicated by (season, episode).
    #[serde(default)]
    pub upcoming: Vec<UpcomingEpisode>,
    /// Provider time zone string when known (e.g. `America/New_York`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub air_timezone: Option<String>,
}

/// One TMDB video (trailer/teaser/clip…) already filtered to YouTube.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct VideoItem {
    pub key: String,
    pub site: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    pub official: bool,
    pub language: Option<String>,
    pub published_at: Option<String>,
}

/// Backdrops/posters for a title, as absolute TMDB image URLs.
#[derive(Debug, Clone, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
pub struct ImageSet {
    pub backdrops: Vec<String>,
    pub posters: Vec<String>,
}

/// Extra media attached to a title: videos + images (not persisted in the DB).
#[derive(Debug, Clone, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
pub struct TitleMedia {
    pub videos: Vec<VideoItem>,
    pub images: ImageSet,
    /// Acting cast with TMDB person ids (for the actor -> filmography link).
    #[serde(default)]
    pub cast: Vec<TitleCast>,
}

/// One cast member of a title, straight from the TMDB `credits` block.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TitleCast {
    pub tmdb_id: u32,
    pub name: String,
    pub character: Option<String>,
    /// TMDB profile path (`/abc.jpg`) for the actor's headshot, when present.
    #[serde(default)]
    pub profile_path: Option<String>,
}

/// One acting credit in a person's filmography.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PersonWork {
    pub tmdb_id: u32,
    /// `movie` or `tv`.
    pub kind: String,
    pub title: String,
    pub character: Option<String>,
    pub year: Option<u16>,
    pub poster: Option<String>,
    /// TMDB vote_average rounded to one decimal; `None` when nobody voted.
    pub rating: Option<f64>,
}

/// A person with combined acting credits, normalised for the filmography UI.
#[derive(Debug, Clone, PartialEq, Default, serde::Serialize, serde::Deserialize)]
pub struct PersonDetails {
    pub tmdb_id: u32,
    pub name: String,
    pub biography: Option<String>,
    pub profile: Option<String>,
    pub filmography: Vec<PersonWork>,
}

/// Async metadata port. Implementations are first-party only in v1.
#[async_trait]
pub trait MetadataProvider: Send + Sync {
    fn id(&self) -> &str;

    async fn search_titles(
        &self,
        query: &str,
        language: Language,
    ) -> Result<Vec<TitleSearchHit>, MetadataError>;

    async fn fetch_title(
        &self,
        provider_item_id: &str,
        language: Language,
    ) -> Result<Title, MetadataError>;

    async fn fetch_episodes(
        &self,
        query: &EpisodeQuery,
        language: Language,
    ) -> Result<Vec<Episode>, MetadataError>;

    /// Release schedule of a TV item (`on_the_air`, `next_episode_to_air`,
    /// future episodes). Providers without this capability return an error so
    /// callers can degrade gracefully; a provider returning `Ok` with no
    /// `next_episode` simply means "nothing scheduled".
    async fn airing_schedule(
        &self,
        provider_item_id: &str,
        language: Language,
    ) -> Result<AiringStatus, MetadataError> {
        let _ = (provider_item_id, language);
        Err(MetadataError::Provider {
            provider: self.id().to_owned(),
            message: "airing schedule is not supported".into(),
        })
    }

    /// Optional discovery shelf. Providers that cannot browse return an error
    /// so the server can degrade to an unavailable payload.
    async fn discover_titles(
        &self,
        section: DiscoverSection,
        language: Language,
        limit: usize,
    ) -> Result<Vec<Title>, MetadataError> {
        let _ = (section, language, limit);
        Err(MetadataError::Provider {
            provider: self.id().to_owned(),
            message: "discovery is not supported".into(),
        })
    }

    /// Optional legal watch offers for one provider item in an ISO 3166-1
    /// alpha-2 region. Providers without this data return an error so the
    /// server can degrade to an unavailable payload.
    async fn watch_providers(
        &self,
        provider_item_id: &str,
        region: &str,
        language: Language,
    ) -> Result<WatchProviders, MetadataError> {
        let _ = (provider_item_id, region, language);
        Err(MetadataError::Provider {
            provider: self.id().to_owned(),
            message: "watch providers are not supported".into(),
        })
    }

    /// Optional title lookup for the manual matching dialog: candidates whose
    /// names match `query`, optionally restricted to one kind and one year.
    /// Providers without search return an error so the server degrades to an
    /// unavailable payload instead of failing the request.
    async fn search_candidates(
        &self,
        query: &CandidateQuery,
        language: Language,
    ) -> Result<Vec<MatchCandidate>, MetadataError> {
        let _ = (query, language);
        Err(MetadataError::Provider {
            provider: self.id().to_owned(),
            message: "candidate search is not supported".into(),
        })
    }

    /// Optional recommendations for one provider item (`movie:603` / `tv:1396`).
    async fn recommendation_titles(
        &self,
        provider_item_id: &str,
        language: Language,
        limit: usize,
    ) -> Result<Vec<Title>, MetadataError> {
        let _ = (provider_item_id, language, limit);
        Err(MetadataError::Provider {
            provider: self.id().to_owned(),
            message: "recommendations are not supported".into(),
        })
    }

    /// Optional extra media for one provider item (`movie:603` / `tv:1396`).
    async fn title_media(
        &self,
        provider_item_id: &str,
        language: Language,
    ) -> Result<TitleMedia, MetadataError> {
        let _ = (provider_item_id, language);
        Err(MetadataError::Provider {
            provider: self.id().to_owned(),
            message: "videos/images are not supported".into(),
        })
    }

    /// Optional person lookup (biography + combined acting credits).
    async fn person_details(
        &self,
        person_id: u32,
        language: Language,
    ) -> Result<PersonDetails, MetadataError> {
        let _ = (person_id, language);
        Err(MetadataError::Provider {
            provider: self.id().to_owned(),
            message: "people are not supported".into(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discover_sections_roundtrip_and_reject_unknown() {
        for section in DiscoverSection::ALL {
            assert_eq!(DiscoverSection::parse(section.as_str()), Some(section));
        }
        assert_eq!(
            DiscoverSection::parse(" TRENDING "),
            Some(DiscoverSection::Trending)
        );
        assert_eq!(DiscoverSection::parse(""), None);
        assert_eq!(DiscoverSection::parse("tv"), None);
        assert_eq!(DiscoverSection::parse("top-rated"), None);
    }
}

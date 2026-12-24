//! Minimal Jellyfin 10.x client: server check, catalog search and direct-play
//! URL construction. Authentication uses `X-Emby-Token` for API calls; the
//! player URL carries the token in its query because the player contract only
//! allows a small set of request headers. The token is never logged here.

use crate::{endpoint_error, SourceError, SourceInfo, SourceKind, SourceRequest, StreamSource};
use async_trait::async_trait;
use sc_core::{
    validate_url, Artwork, AssetRef, ExternalIds, Genre, Language, LocalizedText, MediaKind,
    Quality, SourceOrigin, StreamCandidate, StreamProtocol, Title, UrlContext,
};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use std::collections::HashMap;
use std::time::Duration;
use url::Url;

const ITEM_FIELDS: &str =
    "ProductionYear,RunTimeTicks,Genres,Overview,ProviderIds,MediaSources,ImageTags";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JellyfinServerInfo {
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct JellyfinItem {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, rename = "Type")]
    pub item_type: String,
    #[serde(default)]
    pub production_year: Option<u32>,
    #[serde(default)]
    pub run_time_ticks: Option<u64>,
    #[serde(default)]
    pub overview: Option<String>,
    #[serde(default)]
    pub genres: Vec<String>,
    #[serde(default)]
    pub provider_ids: HashMap<String, String>,
    #[serde(default)]
    pub media_sources: Vec<JellyfinMediaSource>,
    #[serde(default)]
    pub index_number: Option<u16>,
    #[serde(default)]
    pub parent_index_number: Option<u16>,
    #[serde(default)]
    pub series_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct JellyfinMediaSource {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub media_streams: Vec<JellyfinMediaStream>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct JellyfinMediaStream {
    #[serde(default, rename = "Type")]
    pub stream_type: String,
    #[serde(default)]
    pub height: Option<u16>,
    #[serde(default)]
    pub language: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct QueryResult {
    #[serde(default)]
    items: Vec<JellyfinItem>,
}

#[derive(Debug, Deserialize)]
struct SystemInfo {
    #[serde(default, rename = "ServerName")]
    server_name: String,
    #[serde(default)]
    version: String,
}

pub struct JellyfinClient {
    id: String,
    display_name: String,
    base_url: String,
    api_key: String,
    user_id: Option<String>,
    http: reqwest::Client,
}

impl JellyfinClient {
    pub fn new(base_url: &str, api_key: impl Into<String>) -> Result<Self, SourceError> {
        Self::with_identity("jellyfin", "Jellyfin", base_url, api_key, None)
    }

    pub fn with_identity(
        id: impl Into<String>,
        display_name: impl Into<String>,
        base_url: &str,
        api_key: impl Into<String>,
        user_id: Option<String>,
    ) -> Result<Self, SourceError> {
        let id = id.into();
        if id.trim().is_empty() || id.len() > 120 {
            return Err(SourceError::Invalid(
                "Jellyfin source id must be 1..=120 characters".into(),
            ));
        }
        let display_name = display_name.into();
        if display_name.trim().is_empty() {
            return Err(SourceError::Invalid(
                "Jellyfin source needs a display name".into(),
            ));
        }
        let api_key = api_key.into();
        if api_key.trim().is_empty()
            || api_key.len() > 512
            || api_key.chars().any(|c| c.is_control())
        {
            return Err(SourceError::Invalid(
                "Jellyfin API key is missing or malformed".into(),
            ));
        }
        validate_url(base_url, UrlContext::DirectUser)
            .map_err(|e| SourceError::Policy(e.message))?;
        let user_id = user_id.filter(|u| !u.trim().is_empty());
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::limited(5))
            .build()
            .map_err(|e| SourceError::Network(format!("cannot build HTTP client: {e}")))?;
        Ok(Self {
            id,
            display_name,
            base_url: base_url.trim_end_matches('/').to_owned(),
            api_key,
            user_id,
            http,
        })
    }

    fn request(&self, method: reqwest::Method, url: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, url)
            .header("X-Emby-Token", &self.api_key)
            .header(
                reqwest::header::USER_AGENT,
                concat!("SuperpuperCinema/", env!("CARGO_PKG_VERSION")),
            )
    }

    async fn checked_json<T: DeserializeOwned>(
        &self,
        response: reqwest::Response,
    ) -> Result<T, SourceError> {
        if !response.status().is_success() {
            return Err(endpoint_error(&self.id, response.status().as_u16()));
        }
        let body = response
            .text()
            .await
            .map_err(|_| SourceError::Network("failed to read Jellyfin response".into()))?;
        serde_json::from_str(&body)
            .map_err(|_| SourceError::Malformed("Jellyfin returned invalid JSON".into()))
    }

    pub async fn server_info(&self) -> Result<JellyfinServerInfo, SourceError> {
        let url = format!("{}/System/Info", self.base_url);
        let response = self
            .request(reqwest::Method::GET, &url)
            .send()
            .await
            .map_err(|_| SourceError::Network("Jellyfin server info request failed".into()))?;
        let info: SystemInfo = self.checked_json(response).await?;
        Ok(JellyfinServerInfo {
            name: info.server_name,
            version: info.version,
        })
    }

    pub async fn search_items(
        &self,
        query: &str,
        limit: u32,
    ) -> Result<Vec<JellyfinItem>, SourceError> {
        if query.trim().is_empty() {
            return Err(SourceError::Invalid(
                "Jellyfin search needs a non-empty query".into(),
            ));
        }
        let url = format!("{}/Items", self.base_url);
        let limit = limit.clamp(1, 100).to_string();
        let mut request = self.request(reqwest::Method::GET, &url).query(&[
            ("searchTerm", query.trim()),
            ("IncludeItemTypes", "Movie,Series"),
            ("Recursive", "true"),
            ("Limit", limit.as_str()),
            ("Fields", ITEM_FIELDS),
        ]);
        if let Some(user_id) = &self.user_id {
            request = request.query(&[("UserId", user_id.as_str())]);
        }
        let response = request
            .send()
            .await
            .map_err(|_| SourceError::Network("Jellyfin search request failed".into()))?;
        let result: QueryResult = self.checked_json(response).await?;
        Ok(result.items)
    }

    async fn item_by_id(&self, item_id: &str) -> Result<Option<JellyfinItem>, SourceError> {
        let url = format!("{}/Items", self.base_url);
        let response = self
            .request(reqwest::Method::GET, &url)
            .query(&[
                ("Ids", item_id),
                ("Recursive", "true"),
                ("Fields", ITEM_FIELDS),
            ])
            .send()
            .await
            .map_err(|_| SourceError::Network("Jellyfin item request failed".into()))?;
        let result: QueryResult = self.checked_json(response).await?;
        Ok(result.items.into_iter().next())
    }

    async fn episodes(
        &self,
        series_id: &str,
        season: Option<u16>,
    ) -> Result<Vec<JellyfinItem>, SourceError> {
        let url = format!("{}/Shows/{series_id}/Episodes", self.base_url);
        let mut request = self
            .request(reqwest::Method::GET, &url)
            .query(&[("Fields", ITEM_FIELDS), ("Limit", "200")]);
        if let Some(season) = season {
            request = request.query(&[("season", season.to_string())]);
        }
        let response = request
            .send()
            .await
            .map_err(|_| SourceError::Network("Jellyfin episode request failed".into()))?;
        let result: QueryResult = self.checked_json(response).await?;
        Ok(result.items)
    }

    pub fn to_title(&self, item: &JellyfinItem, language: Language) -> Result<Title, SourceError> {
        let kind = match item.item_type.as_str() {
            "Movie" => MediaKind::Movie,
            "Series" => MediaKind::Series,
            other => {
                return Err(SourceError::Malformed(format!(
                    "Jellyfin item '{}' has unsupported type '{other}'",
                    item.id
                )))
            }
        };
        if item.id.trim().is_empty() || item.name.trim().is_empty() {
            return Err(SourceError::Malformed(
                "Jellyfin item has no id or name".into(),
            ));
        }
        let localized = |text: &str| {
            if language == Language::Ru {
                LocalizedText::ru_only(text)
            } else {
                LocalizedText::en_only(text)
            }
        };
        let year = item
            .production_year
            .and_then(|year| u16::try_from(year).ok())
            .filter(|year| (1888..=2200).contains(year));
        let runtime_minutes = item
            .run_time_ticks
            .map(|ticks| (ticks / 600_000_000) as u32)
            .filter(|minutes| *minutes > 0);
        let provider = |key: &str| {
            item.provider_ids
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(key))
                .map(|(_, v)| v.clone())
        };
        let external_ids = ExternalIds {
            tmdb: provider("Tmdb").and_then(|v| v.parse().ok()),
            imdb: provider("Imdb"),
            tvdb: provider("Tvdb").and_then(|v| v.parse().ok()),
            tvmaze: provider("TvMaze").and_then(|v| v.parse().ok()),
        };
        let poster = format!("{}/Items/{}/Images/Primary", self.base_url, item.id);
        let title = Title {
            id: format!("jellyfin:{}", item.id),
            kind,
            title: localized(item.name.trim()),
            original_title: None,
            year,
            end_year: None,
            rating: None,
            genres: item
                .genres
                .iter()
                .filter(|g| !g.trim().is_empty())
                .map(|g| Genre {
                    name: localized(g.trim()),
                })
                .collect(),
            runtime_minutes,
            seasons_count: None,
            synopsis: item
                .overview
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(|s| localized(s.trim())),
            directors: Vec::new(),
            cast: Vec::new(),
            artwork: Artwork {
                poster: Some(AssetRef::Remote(poster)),
                backdrop: None,
                logo: None,
            },
            external_ids,
        };
        title
            .validate()
            .map_err(|e| SourceError::Malformed(e.to_string()))?;
        Ok(title)
    }

    fn candidate_for(&self, item: &JellyfinItem) -> Result<StreamCandidate, SourceError> {
        if item.id.trim().is_empty() {
            return Err(SourceError::Malformed("Jellyfin item has no id".into()));
        }
        let media_source = item.media_sources.first();
        let mut url = Url::parse(&format!("{}/Videos/{}/stream", self.base_url, item.id))
            .map_err(|e| SourceError::Malformed(format!("invalid Jellyfin URL: {e}")))?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("static", "true");
            pairs.append_pair("api_key", &self.api_key);
            if let Some(media_source) = media_source.filter(|m| !m.id.trim().is_empty()) {
                pairs.append_pair("MediaSourceId", &media_source.id);
            }
        }
        validate_url(url.as_str(), UrlContext::DirectUser)
            .map_err(|e| SourceError::Policy(e.message))?;
        let mut audio_languages = Vec::new();
        let mut subtitle_languages = Vec::new();
        let mut height = None;
        if let Some(media_source) = media_source {
            for stream in &media_source.media_streams {
                let language = stream
                    .language
                    .as_deref()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .map(|l| l.to_ascii_lowercase());
                match stream.stream_type.as_str() {
                    "Video" if stream.height.is_some() => {
                        height = height.max(stream.height);
                    }
                    "Audio" => {
                        if let Some(language) = language {
                            if !audio_languages.contains(&language) {
                                audio_languages.push(language);
                            }
                        }
                    }
                    "Subtitle" => {
                        if let Some(language) = language {
                            if !subtitle_languages.contains(&language) {
                                subtitle_languages.push(language);
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        let title = match (item.parent_index_number, item.index_number) {
            (Some(season), Some(episode)) => {
                format!("{} S{season:02}E{episode:02}", item.name.trim())
            }
            _ => item.name.trim().to_owned(),
        };
        let candidate = StreamCandidate {
            id: sc_core::CandidateId::new(format!("jellyfin:{}", item.id))
                .map_err(|e| SourceError::Malformed(e.to_string()))?,
            source_id: self.id.clone(),
            title,
            url,
            protocol: StreamProtocol::Progressive,
            quality: Quality {
                height,
                bitrate_kbps: None,
            },
            audio_languages,
            subtitle_languages,
            headers: Default::default(),
            expires_at: None,
            origin: SourceOrigin::builtin(),
        };
        candidate
            .validate(true)
            .map_err(|e| SourceError::Policy(e.message))?;
        Ok(candidate)
    }
}

fn strip_source_prefix(id: &str) -> &str {
    id.strip_prefix("jellyfin:").unwrap_or(id)
}

#[async_trait]
impl StreamSource for JellyfinClient {
    fn id(&self) -> &str {
        &self.id
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    fn kind(&self) -> SourceKind {
        SourceKind::Jellyfin
    }

    async fn probe(&self) -> Result<SourceInfo, SourceError> {
        let info = self.server_info().await?;
        Ok(SourceInfo {
            id: self.id.clone(),
            display_name: self.display_name.clone(),
            kind: SourceKind::Jellyfin,
            available: true,
            description: Some(format!("{} {}", info.name.trim(), info.version.trim())),
        })
    }

    async fn candidates(
        &self,
        request: &SourceRequest,
    ) -> Result<Vec<StreamCandidate>, SourceError> {
        let items = if let Some(title_id) = request.title_id.as_deref() {
            let item_id = strip_source_prefix(title_id);
            if item_id != title_id || title_id.starts_with("jellyfin:") {
                self.item_by_id(item_id)
                    .await?
                    .into_iter()
                    .collect::<Vec<_>>()
            } else {
                self.search_items(&request.query, 20).await?
            }
        } else {
            self.search_items(&request.query, 20).await?
        };
        let mut candidates = Vec::new();
        for item in items {
            match item.item_type.as_str() {
                "Movie" => {
                    if request.season.is_none() && request.episode.is_none() {
                        candidates.push(self.candidate_for(&item)?);
                    }
                }
                "Series" => {
                    let episodes = self.episodes(&item.id, request.season).await?;
                    for episode in episodes {
                        if let Some(wanted) = request.episode {
                            if episode.index_number != Some(wanted) {
                                continue;
                            }
                        }
                        candidates.push(self.candidate_for(&episode)?);
                    }
                }
                _ => {}
            }
        }
        Ok(candidates)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MOVIE: &str = r#"{
        "Id": "abc123",
        "Name": "Фильм",
        "Type": "Movie",
        "ProductionYear": 2020,
        "RunTimeTicks": 72000000000,
        "Overview": "Описание",
        "Genres": ["Action", "Sci-Fi"],
        "ProviderIds": {"Tmdb": "42", "Imdb": "tt1234567", "Tvdb": "77"},
        "MediaSources": [{
            "Id": "ms1",
            "MediaStreams": [
                {"Type": "Video", "Height": 1080},
                {"Type": "Audio", "Language": "rus"},
                {"Type": "Audio", "Language": "eng"},
                {"Type": "Subtitle", "Language": "rus"}
            ]
        }]
    }"#;

    fn client() -> JellyfinClient {
        JellyfinClient::new("http://127.0.0.1:8096", "secret-token").unwrap()
    }

    #[test]
    fn maps_item_to_title() {
        let item: JellyfinItem = serde_json::from_str(MOVIE).unwrap();
        let title = client().to_title(&item, Language::Ru).unwrap();
        assert_eq!(title.id, "jellyfin:abc123");
        assert_eq!(title.kind, MediaKind::Movie);
        assert_eq!(title.title.get(Language::Ru), Some("Фильм"));
        assert_eq!(title.year, Some(2020));
        assert_eq!(title.runtime_minutes, Some(120));
        assert_eq!(title.genres.len(), 2);
        assert_eq!(title.external_ids.tmdb, Some(42));
        assert_eq!(title.external_ids.imdb.as_deref(), Some("tt1234567"));
        assert_eq!(title.external_ids.tvdb, Some(77));
    }

    #[test]
    fn candidate_url_has_token_but_label_does_not() {
        let item: JellyfinItem = serde_json::from_str(MOVIE).unwrap();
        let candidate = client().candidate_for(&item).unwrap();
        assert_eq!(candidate.protocol, StreamProtocol::Progressive);
        assert_eq!(candidate.quality.height, Some(1080));
        assert_eq!(candidate.audio_languages, vec!["rus", "eng"]);
        assert_eq!(candidate.subtitle_languages, vec!["rus"]);
        assert!(candidate.url.as_str().contains("api_key=secret-token"));
        assert!(candidate.url.as_str().contains("MediaSourceId=ms1"));
        assert!(!candidate.display_quality().contains("secret-token"));
        assert!(candidate.validate(true).is_ok());
    }

    #[test]
    fn constructor_rejects_bad_input_but_accepts_lan_http() {
        assert!(JellyfinClient::new("http://127.0.0.1:8096", "").is_err());
        assert!(JellyfinClient::new("ftp://example.com", "key").is_err());
        assert!(JellyfinClient::new("https://example.com", "key").is_ok());
        assert!(JellyfinClient::new("http://192.168.1.5:8096", "key").is_ok());
    }

    #[test]
    fn series_episode_numbers_are_used_in_titles() {
        let raw = r#"{
            "Id": "ep1", "Name": "Pilot", "Type": "Episode",
            "ParentIndexNumber": 1, "IndexNumber": 2,
            "MediaSources": [{"Id": "ms"}]
        }"#;
        let item: JellyfinItem = serde_json::from_str(raw).unwrap();
        let candidate = client().candidate_for(&item).unwrap();
        assert_eq!(candidate.title, "Pilot S01E02");
    }
}

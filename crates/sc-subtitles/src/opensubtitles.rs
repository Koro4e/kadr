//! OpenSubtitles REST API v1 client.
//!
//! Credentials are injected by the host and never put into candidate URLs or
//! error strings. A user agent is mandatory by the service contract.

use crate::SubtitleError;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use std::time::Duration;
use tokio::sync::RwLock;

const DEFAULT_BASE: &str = "https://api.opensubtitles.com";
const MAX_SUBTITLE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SubtitleSearchQuery {
    pub query: String,
    pub languages: Vec<String>,
    pub season: Option<u16>,
    pub episode: Option<u16>,
    pub year: Option<u16>,
    pub imdb_id: Option<String>,
}

impl SubtitleSearchQuery {
    pub fn new(query: impl Into<String>) -> Self {
        Self {
            query: query.into(),
            ..Self::default()
        }
    }

    fn validate(&self) -> Result<(), SubtitleError> {
        if self.query.trim().is_empty()
            && self
                .imdb_id
                .as_deref()
                .map(str::trim)
                .unwrap_or_default()
                .is_empty()
        {
            return Err(SubtitleError::Config(
                "OpenSubtitles search needs a query or an IMDb id".into(),
            ));
        }
        for language in &self.languages {
            if language.is_empty()
                || language.len() > 8
                || !language
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return Err(SubtitleError::Config(format!(
                    "invalid subtitle language code '{language}'"
                )));
            }
        }
        if let Some(imdb) = &self.imdb_id {
            if !imdb.trim().is_empty()
                && !imdb
                    .trim_start_matches("tt")
                    .chars()
                    .all(|c| c.is_ascii_digit())
            {
                return Err(SubtitleError::Config("IMDb id must be numeric".into()));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubtitleSearchHit {
    pub file_id: u64,
    pub file_name: String,
    pub language: String,
    pub release: Option<String>,
    pub download_count: u32,
    pub hearing_impaired: bool,
    pub ai_translated: bool,
    pub machine_translated: bool,
    pub moviehash_match: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadedSubtitle {
    pub file_name: Option<String>,
    pub bytes: Vec<u8>,
}

pub struct OpenSubtitlesClient {
    api_key: String,
    user_agent: String,
    username: Option<String>,
    password: Option<String>,
    base_url: String,
    allow_local: bool,
    http: reqwest::Client,
    token: RwLock<Option<String>>,
}

impl OpenSubtitlesClient {
    pub fn new(
        api_key: impl Into<String>,
        user_agent: impl Into<String>,
    ) -> Result<Self, SubtitleError> {
        Self::build(api_key.into(), user_agent.into(), DEFAULT_BASE, false)
    }

    /// Test/self-hosted variant. A loopback HTTP base is allowed here only.
    pub fn with_base_url(
        api_key: impl Into<String>,
        user_agent: impl Into<String>,
        base_url: &str,
    ) -> Result<Self, SubtitleError> {
        Self::build(api_key.into(), user_agent.into(), base_url, true)
    }

    pub fn with_credentials(
        mut self,
        username: impl Into<String>,
        password: impl Into<String>,
    ) -> Self {
        self.username = Some(username.into());
        self.password = Some(password.into());
        self
    }

    fn build(
        api_key: String,
        user_agent: String,
        base_url: &str,
        allow_local: bool,
    ) -> Result<Self, SubtitleError> {
        if api_key.trim().is_empty()
            || api_key.len() > 512
            || api_key.chars().any(|c| c.is_control())
        {
            return Err(SubtitleError::Config(
                "OpenSubtitles API key is missing or malformed".into(),
            ));
        }
        if user_agent.trim().is_empty() || user_agent.chars().any(|c| c.is_control()) {
            return Err(SubtitleError::Config(
                "OpenSubtitles requires a non-empty User-Agent".into(),
            ));
        }
        let context = if allow_local {
            sc_core::UrlContext::DirectUser
        } else {
            sc_core::UrlContext::HostNetwork
        };
        sc_core::validate_url(base_url, context).map_err(|e| SubtitleError::Policy(e.message))?;
        let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 {
                attempt.stop()
            } else if sc_core::validate_url(attempt.url().as_str(), context).is_ok() {
                attempt.follow()
            } else {
                attempt.stop()
            }
        });
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .redirect(redirect_policy)
            .build()
            .map_err(|e| SubtitleError::Network(format!("cannot build HTTP client: {e}")))?;
        Ok(Self {
            api_key,
            user_agent,
            username: None,
            password: None,
            base_url: base_url.trim_end_matches('/').to_owned(),
            allow_local,
            http,
            token: RwLock::new(None),
        })
    }

    fn context(&self) -> sc_core::UrlContext {
        if self.allow_local {
            sc_core::UrlContext::DirectUser
        } else {
            sc_core::UrlContext::HostNetwork
        }
    }

    async fn request(
        &self,
        method: reqwest::Method,
        url: &str,
    ) -> Result<reqwest::RequestBuilder, SubtitleError> {
        let token = self.token.read().await.clone();
        let mut request = self
            .http
            .request(method, url)
            .header("Api-Key", &self.api_key)
            .header(reqwest::header::USER_AGENT, &self.user_agent);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        Ok(request)
    }

    async fn checked_json<T: DeserializeOwned>(
        &self,
        response: reqwest::Response,
    ) -> Result<T, SubtitleError> {
        match response.status().as_u16() {
            200..=299 => {}
            401 | 403 => return Err(SubtitleError::Unauthorized),
            404 => return Err(SubtitleError::NotFound),
            429 => return Err(SubtitleError::RateLimited),
            status => {
                return Err(SubtitleError::Provider(format!(
                    "OpenSubtitles returned HTTP {status}"
                )))
            }
        }
        let body = response
            .text()
            .await
            .map_err(|_| SubtitleError::Network("failed to read provider response".into()))?;
        serde_json::from_str(&body).map_err(|_| {
            SubtitleError::Malformed("OpenSubtitles response was not valid JSON".into())
        })
    }

    pub async fn login(&self) -> Result<(), SubtitleError> {
        let (Some(username), Some(password)) = (&self.username, &self.password) else {
            return Err(SubtitleError::Config(
                "OpenSubtitles login needs a username and password".into(),
            ));
        };
        let url = format!("{}/api/v1/login", self.base_url);
        let response = self
            .http
            .post(url)
            .header("Api-Key", &self.api_key)
            .header(reqwest::header::USER_AGENT, &self.user_agent)
            .json(&serde_json::json!({ "username": username, "password": password }))
            .send()
            .await
            .map_err(|_| SubtitleError::Network("login request failed".into()))?;
        let payload: LoginResponse = self.checked_json(response).await?;
        let token = payload
            .token
            .filter(|t| !t.trim().is_empty())
            .ok_or_else(|| SubtitleError::Provider("login response had no token".into()))?;
        *self.token.write().await = Some(token);
        Ok(())
    }

    pub async fn search(
        &self,
        query: &SubtitleSearchQuery,
    ) -> Result<Vec<SubtitleSearchHit>, SubtitleError> {
        query.validate()?;
        let mut params: Vec<(&str, String)> = Vec::new();
        if !query.query.trim().is_empty() {
            params.push(("query", query.query.trim().to_owned()));
        }
        if !query.languages.is_empty() {
            params.push(("languages", query.languages.join(",").to_ascii_lowercase()));
        }
        if let Some(season) = query.season {
            params.push(("season_number", season.to_string()));
        }
        if let Some(episode) = query.episode {
            params.push(("episode_number", episode.to_string()));
        }
        if let Some(year) = query.year {
            params.push(("year", year.to_string()));
        }
        if let Some(imdb) = query.imdb_id.as_deref().filter(|s| !s.trim().is_empty()) {
            params.push(("imdb_id", imdb.trim().trim_start_matches("tt").to_owned()));
        }
        let url = format!("{}/api/v1/subtitles", self.base_url);
        let response = self
            .request(reqwest::Method::GET, &url)
            .await?
            .query(&params)
            .send()
            .await
            .map_err(|_| SubtitleError::Network("subtitle search failed".into()))?;
        let payload: SearchResponse = self.checked_json(response).await?;
        Ok(parse_search_response(payload))
    }

    pub async fn download(&self, file_id: u64) -> Result<DownloadedSubtitle, SubtitleError> {
        if file_id == 0 {
            return Err(SubtitleError::Config(
                "OpenSubtitles file id must be positive".into(),
            ));
        }
        let url = format!("{}/api/v1/download", self.base_url);
        let response = self
            .request(reqwest::Method::POST, &url)
            .await?
            .json(&serde_json::json!({ "file_id": file_id }))
            .send()
            .await
            .map_err(|_| SubtitleError::Network("download request failed".into()))?;
        let payload: DownloadResponse = self.checked_json(response).await?;
        let link = payload
            .link
            .filter(|l| !l.trim().is_empty())
            .ok_or_else(|| SubtitleError::Provider("download response had no link".into()))?;
        sc_core::validate_url(&link, self.context())
            .map_err(|e| SubtitleError::Policy(e.message))?;
        let response = self
            .http
            .get(&link)
            .header(reqwest::header::USER_AGENT, &self.user_agent)
            .send()
            .await
            .map_err(|_| SubtitleError::Network("subtitle file download failed".into()))?;
        if !response.status().is_success() {
            return Err(SubtitleError::Provider(format!(
                "subtitle download returned HTTP {}",
                response.status().as_u16()
            )));
        }
        if response
            .content_length()
            .is_some_and(|len| len > MAX_SUBTITLE_BYTES as u64)
        {
            return Err(SubtitleError::Provider(
                "subtitle download is too large".into(),
            ));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| SubtitleError::Network("failed to read subtitle file".into()))?;
        if bytes.is_empty() {
            return Err(SubtitleError::Malformed(
                "downloaded subtitle is empty".into(),
            ));
        }
        if bytes.len() > MAX_SUBTITLE_BYTES {
            return Err(SubtitleError::Provider(
                "subtitle download is too large".into(),
            ));
        }
        Ok(DownloadedSubtitle {
            file_name: payload.file_name,
            bytes: bytes.to_vec(),
        })
    }
}

#[derive(Deserialize)]
struct LoginResponse {
    #[serde(default)]
    token: Option<String>,
}

#[derive(Deserialize)]
struct SearchResponse {
    #[serde(default)]
    data: Vec<SearchData>,
}

#[derive(Deserialize)]
struct SearchData {
    #[serde(default)]
    attributes: SearchAttributes,
}

#[derive(Deserialize, Default)]
struct SearchAttributes {
    #[serde(default)]
    language: String,
    #[serde(default)]
    download_count: u32,
    #[serde(default)]
    hearing_impaired: bool,
    #[serde(default)]
    ai_translated: bool,
    #[serde(default)]
    machine_translated: bool,
    #[serde(default)]
    moviehash_match: bool,
    #[serde(default)]
    release: Option<String>,
    #[serde(default)]
    files: Vec<SearchFile>,
}

#[derive(Deserialize)]
struct SearchFile {
    #[serde(default)]
    file_id: u64,
    #[serde(default)]
    file_name: Option<String>,
}

fn parse_search_response(response: SearchResponse) -> Vec<SubtitleSearchHit> {
    let mut hits = Vec::new();
    for item in response.data {
        let Some(file) = item.attributes.files.into_iter().find(|f| f.file_id > 0) else {
            continue;
        };
        hits.push(SubtitleSearchHit {
            file_id: file.file_id,
            file_name: file.file_name.unwrap_or_default(),
            language: item.attributes.language,
            release: item.attributes.release,
            download_count: item.attributes.download_count,
            hearing_impaired: item.attributes.hearing_impaired,
            ai_translated: item.attributes.ai_translated,
            machine_translated: item.attributes.machine_translated,
            moviehash_match: item.attributes.moviehash_match,
        });
    }
    hits
}

#[derive(Deserialize)]
struct DownloadResponse {
    #[serde(default)]
    link: Option<String>,
    #[serde(default)]
    file_name: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_json_maps_first_file_and_flags() {
        let raw = r#"{"total_count":1,"data":[{"attributes":{
            "language":"ru","download_count":42,"hearing_impaired":true,
            "ai_translated":false,"machine_translated":false,"moviehash_match":true,
            "release":"Movie.2020.BDRip","files":[{"file_id":777,"file_name":"Movie.ru.srt"}]
        }}]}"#;
        let response: SearchResponse = serde_json::from_str(raw).unwrap();
        let hits = parse_search_response(response);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].file_id, 777);
        assert_eq!(hits[0].language, "ru");
        assert!(hits[0].hearing_impaired);
        assert!(hits[0].moviehash_match);
    }

    #[test]
    fn entries_without_files_are_skipped() {
        let raw = r#"{"data":[{"attributes":{"language":"en","files":[]}}]}"#;
        let response: SearchResponse = serde_json::from_str(raw).unwrap();
        assert!(parse_search_response(response).is_empty());
    }

    #[test]
    fn download_json_reads_link_and_name() {
        let raw =
            r#"{"link":"https://example.invalid/sub.srt","file_name":"sub.srt","remaining":99}"#;
        let response: DownloadResponse = serde_json::from_str(raw).unwrap();
        assert_eq!(response.file_name.as_deref(), Some("sub.srt"));
        assert!(response.link.unwrap().ends_with(".srt"));
    }

    #[test]
    fn credentials_and_user_agent_are_validated() {
        assert!(OpenSubtitlesClient::new("", "app/1").is_err());
        assert!(OpenSubtitlesClient::new("key", "   ").is_err());
        assert!(OpenSubtitlesClient::new("key", "SuperpuperCinema/0.1").is_ok());
    }

    #[test]
    fn search_query_validation_rejects_empty_and_bad_language() {
        assert!(SubtitleSearchQuery::new("").validate().is_err());
        let mut q = SubtitleSearchQuery::new("movie");
        q.languages.push("ru\n".into());
        assert!(q.validate().is_err());
        q.languages = vec!["ru".into(), "en".into()];
        assert!(q.validate().is_ok());
    }

    #[test]
    fn local_base_url_is_allowed_for_mock_servers() {
        assert!(OpenSubtitlesClient::with_base_url(
            "key",
            "SuperpuperCinema/0.1",
            "http://127.0.0.1:8080"
        )
        .is_ok());
        assert!(OpenSubtitlesClient::new("key", "SuperpuperCinema/0.1")
            .map(|_| ())
            .is_ok());
    }
}

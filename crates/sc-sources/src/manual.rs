//! User-entered direct HTTP(S)/HLS links. This is intentionally not a
//! catalog or a scraper: each entry is typed by the owner and validated before
//! it can become a playback candidate.

use crate::{SourceError, SourceInfo, SourceKind, SourceRequest, StreamSource};
use async_trait::async_trait;
use sc_core::{
    reject_drm, validate_url, CandidateId, Quality, SourceOrigin, StreamCandidate, StreamProtocol,
    UrlContext,
};
use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ManualEntry {
    pub id: String,
    pub title: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality: Option<Quality>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub audio_languages: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subtitle_languages: Vec<String>,
}

pub struct ManualStreamSource {
    id: String,
    display_name: String,
    entries: Vec<ManualEntry>,
    candidates: Vec<StreamCandidate>,
}

fn infer_height(text: &str) -> Option<u16> {
    let lower = text.to_ascii_lowercase();
    for (token, height) in [
        ("2160p", 2160),
        ("4k", 2160),
        ("1440p", 1440),
        ("1080p", 1080),
        ("720p", 720),
        ("576p", 576),
        ("480p", 480),
    ] {
        if lower.contains(token) {
            return Some(height);
        }
    }
    None
}

fn is_hls(url: &Url) -> bool {
    let path = url.path().to_ascii_lowercase();
    path.ends_with(".m3u8")
        || path.ends_with(".m3u")
        || url
            .query_pairs()
            .any(|(key, _)| key.eq_ignore_ascii_case("format"))
}

fn clean_languages(languages: &[String]) -> Result<Vec<String>, SourceError> {
    let mut out = Vec::new();
    for language in languages {
        let language = language.trim().to_ascii_lowercase();
        if language.is_empty() || language.len() > 16 {
            return Err(SourceError::Invalid(
                "audio/subtitle language must be a short code".into(),
            ));
        }
        if !out.contains(&language) {
            out.push(language);
        }
    }
    Ok(out)
}

impl ManualStreamSource {
    pub fn new(
        id: impl Into<String>,
        display_name: impl Into<String>,
        entries: Vec<ManualEntry>,
    ) -> Result<Self, SourceError> {
        let id = id.into();
        if id.trim().is_empty() || id.len() > 120 {
            return Err(SourceError::Invalid(
                "manual source id must be 1..=120 characters".into(),
            ));
        }
        let display_name = display_name.into();
        if display_name.trim().is_empty() {
            return Err(SourceError::Invalid(
                "manual source needs a display name".into(),
            ));
        }
        let mut candidates = Vec::with_capacity(entries.len());
        for (index, entry) in entries.iter().enumerate() {
            let entry_id = entry.id.trim();
            if entry_id.is_empty() {
                return Err(SourceError::Invalid(format!(
                    "manual entry #{} needs an id",
                    index + 1
                )));
            }
            let title = entry.title.trim();
            if title.is_empty() || title.len() > 300 {
                return Err(SourceError::Invalid(format!(
                    "manual entry '{entry_id}' needs a title of 1..=300 characters"
                )));
            }
            reject_drm(None)?;
            let url = validate_url(&entry.url, UrlContext::DirectUser)
                .map_err(|e| SourceError::Invalid(e.message))?;
            let protocol = if is_hls(&url) {
                StreamProtocol::Hls
            } else {
                StreamProtocol::Progressive
            };
            let mut quality = entry.quality.unwrap_or_default();
            if quality.height.is_none() {
                quality.height =
                    infer_height(title).or_else(|| infer_height(&url.path().to_ascii_lowercase()));
            }
            let candidate = StreamCandidate {
                id: CandidateId::new(format!("manual:{id}:{entry_id}"))
                    .map_err(|e| SourceError::Invalid(e.to_string()))?,
                source_id: id.clone(),
                title: title.to_owned(),
                url,
                protocol,
                quality,
                audio_languages: clean_languages(&entry.audio_languages)?,
                subtitle_languages: clean_languages(&entry.subtitle_languages)?,
                headers: Default::default(),
                expires_at: None,
                origin: SourceOrigin::builtin(),
            };
            candidate
                .validate(true)
                .map_err(|e| SourceError::Invalid(e.message))?;
            candidates.push(candidate);
        }
        Ok(Self {
            id,
            display_name,
            entries,
            candidates,
        })
    }

    pub fn entries(&self) -> &[ManualEntry] {
        &self.entries
    }
}

#[async_trait]
impl StreamSource for ManualStreamSource {
    fn id(&self) -> &str {
        &self.id
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    fn kind(&self) -> SourceKind {
        SourceKind::Manual
    }

    async fn probe(&self) -> Result<SourceInfo, SourceError> {
        let available = !self.entries.is_empty();
        Ok(SourceInfo {
            id: self.id.clone(),
            display_name: self.display_name.clone(),
            kind: SourceKind::Manual,
            available,
            description: Some(if available {
                format!("{} manual link(s)", self.entries.len())
            } else {
                "no manual links configured".into()
            }),
        })
    }

    async fn candidates(
        &self,
        request: &SourceRequest,
    ) -> Result<Vec<StreamCandidate>, SourceError> {
        let query = request.query.trim().to_ascii_lowercase();
        Ok(self
            .candidates
            .iter()
            .filter(|candidate| {
                if let Some(title_id) = &request.title_id {
                    return candidate.id.as_str() == title_id;
                }
                query.is_empty() || candidate.title.to_ascii_lowercase().contains(&query)
            })
            .cloned()
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, url: &str) -> ManualEntry {
        ManualEntry {
            id: id.into(),
            title: "Movie 1080p".into(),
            url: url.into(),
            quality: None,
            audio_languages: vec!["RU".into()],
            subtitle_languages: vec![],
        }
    }

    #[test]
    fn accepts_https_and_lan_http() {
        for url in [
            "https://cdn.example.com/movie.mp4?token=secret",
            "http://192.168.1.5:8096/video.mp4",
        ] {
            let source =
                ManualStreamSource::new("manual", "Manual", vec![entry("one", url)]).unwrap();
            let candidate = &source.candidates[0];
            assert_eq!(candidate.protocol, StreamProtocol::Progressive);
            assert_eq!(candidate.quality.height, Some(1080));
            assert_eq!(candidate.display_quality(), "1080p · ru audio");
            assert!(!candidate.display_quality().contains("secret"));
        }
    }

    #[test]
    fn detects_hls_and_rejects_disallowed_urls() {
        let source = ManualStreamSource::new(
            "manual",
            "Manual",
            vec![entry(
                "hls",
                "https://cdn.example.com/live/index.m3u8?token=abc",
            )],
        )
        .unwrap();
        assert_eq!(source.candidates[0].protocol, StreamProtocol::Hls);
        for bad in [
            "magnet:?xt=urn:btih:abc",
            "ftp://example.com/a.mp4",
            "file:///C:/movie.mkv",
            "not a url",
            "https://user:pass@example.com/a.mp4",
        ] {
            assert!(
                ManualStreamSource::new("manual", "Manual", vec![entry("bad", bad)]).is_err(),
                "{bad} should be rejected"
            );
        }
    }

    #[tokio::test]
    async fn filters_by_title_and_probe_reports_entries() {
        let source = ManualStreamSource::new(
            "manual",
            "Manual",
            vec![
                entry("one", "https://cdn.example.com/one.mp4"),
                ManualEntry {
                    title: "Other".into(),
                    ..entry("two", "https://cdn.example.com/two.mp4")
                },
            ],
        )
        .unwrap();
        let request = SourceRequest {
            query: "other".into(),
            ..SourceRequest::default()
        };
        assert_eq!(source.candidates(&request).await.unwrap().len(), 1);
        let info = source.probe().await.unwrap();
        assert!(info.available);
        assert_eq!(info.kind, SourceKind::Manual);
    }
}

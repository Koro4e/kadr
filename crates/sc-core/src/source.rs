use crate::error::CoreError;
use crate::policy::{sanitize_headers, validate_url, UrlContext, UrlRejection};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fmt;
use url::Url;

macro_rules! id_type {
    ($name:ident, $label:literal) => {
        #[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(String);

        impl $name {
            pub fn new(value: impl Into<String>) -> Result<Self, CoreError> {
                let value = value.into();
                if value.trim().is_empty() || value.len() > 200 {
                    return Err(CoreError::InvalidId(format!(
                        "{} must be 1..=200 characters",
                        $label
                    )));
                }
                Ok(Self(value))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }
    };
}

id_type!(CandidateId, "candidate id");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamProtocol {
    Local,
    Progressive,
    Hls,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Quality {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bitrate_kbps: Option<u32>,
}

/// Who produced a candidate. `first_party` candidates come from built-in
/// providers compiled into the binary; `plugin` candidates come from a
/// user-installed declarative manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceOrigin {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_name: Option<String>,
}

impl SourceOrigin {
    pub fn builtin() -> Self {
        Self {
            plugin_id: None,
            plugin_name: None,
        }
    }

    pub fn plugin(id: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            plugin_id: Some(id.into()),
            plugin_name: Some(name.into()),
        }
    }
}

/// One playable link found for a title. The host never trusts it until
/// `validate` accepts it under the origin's policy.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamCandidate {
    pub id: CandidateId,
    /// Stable identifier of the provider row shown in the source sheet.
    pub source_id: String,
    pub title: String,
    pub url: Url,
    pub protocol: StreamProtocol,
    #[serde(default)]
    pub quality: Quality,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub audio_languages: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subtitle_languages: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    pub origin: SourceOrigin,
}

impl StreamCandidate {
    /// Checks scheme, address class, headers and protocol consistency for the
    /// context implied by the origin (built-in LAN sources vs user plugins).
    pub fn validate(&self, allow_lan_for_plugin: bool) -> Result<(), UrlRejection> {
        let ctx = if self.protocol == StreamProtocol::Local && self.origin.plugin_id.is_none() {
            UrlContext::LocalLibrary
        } else if self.origin.plugin_id.is_some() {
            UrlContext::RemotePlugin {
                allow_lan: allow_lan_for_plugin,
            }
        } else {
            UrlContext::DirectUser
        };
        let checked = validate_url(self.url.as_str(), ctx)?;
        let scheme = checked.scheme();
        match self.protocol {
            StreamProtocol::Local => {
                if scheme != "file" {
                    return Err(UrlRejection {
                        message: "local candidate must use a file: URL".into(),
                    });
                }
            }
            StreamProtocol::Progressive | StreamProtocol::Hls => {
                if scheme != "https" && scheme != "http" {
                    return Err(UrlRejection {
                        message: "network candidate must use http(s)".into(),
                    });
                }
            }
        }
        if self.protocol == StreamProtocol::Hls && !looks_like_hls(&checked) {
            return Err(UrlRejection {
                message: "HLS candidate URL should point to an .m3u8 playlist".into(),
            });
        }
        if self.source_id.trim().is_empty() || self.source_id.len() > 120 {
            return Err(UrlRejection {
                message: "source_id must be 1..=120 characters".into(),
            });
        }
        if self.title.trim().is_empty() || self.title.len() > 300 {
            return Err(UrlRejection {
                message: "candidate title must be 1..=300 characters".into(),
            });
        }
        if let Some(height) = self.quality.height {
            if !(144..=4320).contains(&height) {
                return Err(UrlRejection {
                    message: "quality height is outside 144..=4320".into(),
                });
            }
        }
        sanitize_headers(&self.headers)?;
        Ok(())
    }

    pub fn is_expired(&self, now: DateTime<Utc>) -> bool {
        self.expires_at.is_some_and(|at| at <= now)
    }

    /// Display label: "1080p · 2×RU". Never includes the URL.
    pub fn display_quality(&self) -> String {
        let height = self
            .quality
            .height
            .map(|h| format!("{h}p"))
            .unwrap_or_else(|| "auto".into());
        if self.audio_languages.is_empty() {
            height
        } else {
            format!("{height} · {} audio", self.audio_languages.join("/"))
        }
    }
}

fn looks_like_hls(url: &Url) -> bool {
    let path = url.path().to_ascii_lowercase();
    path.ends_with(".m3u8")
        || path.ends_with(".m3u")
        || !url.query_pairs().all(|(k, _)| k != "format")
}

/// A provider that wants to hand over a DRM-protected stream is rejected
/// before the link is ever considered. v1 has no CDM and never will.
pub fn reject_drm(scheme: Option<&str>) -> Result<(), UrlRejection> {
    let Some(scheme) = scheme else {
        return Ok(());
    };
    let normalized = scheme.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return Ok(());
    }
    let known = [
        "widevine",
        "playready",
        "fairplay",
        "clearkey",
        "marlin",
        "drm",
    ];
    if known.iter().any(|k| normalized.contains(k)) || normalized.starts_with("com.") {
        return Err(UrlRejection {
            message: format!("DRM-protected streams ({scheme}) are not supported"),
        });
    }
    Err(UrlRejection {
        message: format!("unknown protection scheme '{scheme}' is not supported"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(url: &str, protocol: StreamProtocol) -> StreamCandidate {
        StreamCandidate {
            id: CandidateId::new("c1").unwrap(),
            source_id: "local".into(),
            title: "Test".into(),
            url: Url::parse(url).unwrap(),
            protocol,
            quality: Quality {
                height: Some(1080),
                bitrate_kbps: None,
            },
            audio_languages: vec!["ru".into()],
            subtitle_languages: vec![],
            headers: BTreeMap::new(),
            expires_at: None,
            origin: SourceOrigin::builtin(),
        }
    }

    #[test]
    fn empty_candidate_id_is_rejected() {
        assert!(CandidateId::new("  ").is_err());
        assert!(CandidateId::new("ok").is_ok());
    }

    #[test]
    fn local_candidate_requires_file_scheme() {
        let c = candidate("file:///C:/m/a.mkv", StreamProtocol::Local);
        assert!(c.validate(false).is_ok());
        let mut bad = c.clone();
        bad.url = Url::parse("https://example.com/a.mkv").unwrap();
        assert!(bad.validate(false).is_err());
    }

    #[test]
    fn hls_candidate_requires_m3u8_shape() {
        let c = candidate(
            "https://cdn.example.com/a/index.m3u8?x=1",
            StreamProtocol::Hls,
        );
        assert!(c.validate(false).is_ok());
        let c = candidate("https://cdn.example.com/a/video.mp4", StreamProtocol::Hls);
        assert!(c.validate(false).is_err());
    }

    #[test]
    fn plugin_candidate_cannot_hit_private_network() {
        let mut c = candidate("https://192.168.1.10/a.m3u8", StreamProtocol::Hls);
        c.origin = SourceOrigin::plugin("some.source", "Some Source");
        assert!(c.validate(false).is_err());
        assert!(c.validate(true).is_ok());
    }

    #[test]
    fn plugin_candidate_rejects_secret_headers() {
        let mut c = candidate("https://cdn.example.com/a.m3u8", StreamProtocol::Hls);
        c.origin = SourceOrigin::plugin("some.source", "Some");
        c.headers.insert("Authorization".into(), "Bearer x".into());
        assert!(c.validate(false).is_err());
    }

    #[test]
    fn quality_height_is_bounded() {
        let mut c = candidate("https://cdn.example.com/a.m3u8", StreamProtocol::Hls);
        c.quality.height = Some(16);
        assert!(c.validate(false).is_err());
    }

    #[test]
    fn expiry_is_respected() {
        let mut c = candidate("https://cdn.example.com/a.m3u8", StreamProtocol::Hls);
        let past = Utc::now() - chrono::Duration::seconds(5);
        c.expires_at = Some(past);
        assert!(c.is_expired(Utc::now()));
        c.expires_at = Some(Utc::now() + chrono::Duration::seconds(60));
        assert!(!c.is_expired(Utc::now()));
    }

    #[test]
    fn drm_schemes_are_rejected_explicitly() {
        assert!(reject_drm(None).is_ok());
        assert!(reject_drm(Some("")).is_ok());
        for s in [
            "Widevine",
            "PlayReady",
            "FairPlay",
            "com.apple.fps",
            "ClearKey",
        ] {
            assert!(reject_drm(Some(s)).is_err(), "{s} must be rejected");
        }
        assert!(reject_drm(Some("AES-128")).is_err());
    }

    #[test]
    fn display_quality_never_leaks_url() {
        let c = candidate(
            "https://cdn.example.com/a.m3u8?token=secret",
            StreamProtocol::Hls,
        );
        let label = c.display_quality();
        assert_eq!(label, "1080p · ru audio");
        assert!(!label.contains("secret"));
    }
}

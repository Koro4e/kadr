//! Candidate / playback data model (docs/sources-engine.md В§3, В§5.3).
//!
//! The engine exposes stream URLs to the local UI, so fields that may carry
//! secrets never derive `Debug` with the raw URL; use [`StreamCandidate::redacted`]
//! or log the provider/item instead.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

/// Wire name `protocol`. `Other` keeps forward compatibility for unknown
/// manifests (the candidate is then not playable until a prober exists).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Protocol {
    #[serde(alias = "m3u8")]
    Hls,
    #[serde(alias = "mpd")]
    Dash,
    #[serde(alias = "mp4", alias = "video/mp4")]
    Mp4,
    #[serde(alias = "webm")]
    Webm,
    #[default]
    Other,
}

impl Protocol {
    /// Best-effort protocol guess from the URL.
    ///
    /// The path is checked first, then the whole URL: a plugin may route its
    /// stream through a local pass-through (`/astream?u=…%2Findex.m3u8`), where
    /// the real extension lives in a query parameter and the path alone says
    /// nothing.
    pub fn from_url(url: &str) -> Self {
        let lower = url.to_ascii_lowercase();
        let path = lower.split(['?', '#']).next().unwrap_or(&lower);
        Self::from_marker(path)
            // Pass-through URLs: the wrapped target sits in the query string.
            .or_else(|| Self::from_marker(&lower))
            .unwrap_or(Protocol::Other)
    }

    /// Container markers anywhere in `text` (covers percent-encoded targets).
    fn from_marker(text: &str) -> Option<Self> {
        if text.contains(".m3u8") {
            Some(Protocol::Hls)
        } else if text.contains(".mpd") {
            Some(Protocol::Dash)
        } else if text.contains(".mp4") || text.contains(".m4v") {
            Some(Protocol::Mp4)
        } else if text.contains(".webm") {
            Some(Protocol::Webm)
        } else {
            None
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Protocol::Hls => "hls",
            Protocol::Dash => "dash",
            Protocol::Mp4 => "mp4",
            Protocol::Webm => "webm",
            Protocol::Other => "other",
        }
    }
}

impl fmt::Display for Protocol {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum HdrKind {
    #[default]
    Sdr,
    Hdr10,
    Hlg,
    #[serde(rename = "dolby_vision", alias = "dolbyvision")]
    DolbyVision,
}

/// Quality metadata. Missing numbers are `None` в†’ rendered as `0` on the wire
/// (contract: `quality{height,width,bitrate_kbps,audio_langs}`; `0` = unknown).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Quality {
    #[serde(default)]
    pub height: Option<u16>,
    #[serde(default)]
    pub width: Option<u16>,
    #[serde(default)]
    pub bitrate_kbps: Option<u32>,
    #[serde(default)]
    pub codec: Option<String>,
    #[serde(default)]
    pub hdr: HdrKind,
    #[serde(default)]
    pub audio_languages: Vec<String>,
    #[serde(default)]
    pub source_label: Option<String>,
}

impl Quality {
    pub fn is_known(&self) -> bool {
        self.height.unwrap_or(0) > 0 || self.width.unwrap_or(0) > 0
    }
    /// Height used for scoring; 0/None means "unknown".
    pub fn height_or_zero(&self) -> u16 {
        self.height.unwrap_or(0)
    }
    pub fn bitrate_or_zero(&self) -> u32 {
        self.bitrate_kbps.unwrap_or(0)
    }
    pub fn resolution(&self) -> Option<(u16, u16)> {
        Some((self.width?, self.height?))
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
pub struct VariantInfo {
    #[serde(default)]
    pub bandwidth: u32,
    #[serde(default)]
    pub width: u16,
    #[serde(default)]
    pub height: u16,
    #[serde(default)]
    pub codecs: String,
    #[serde(default)]
    pub frame_rate: Option<f32>,
}

/// F0 placeholder: no network probing is done. `ttfb_ms = 0`, `ok = true`,
/// and the scorer treats it as "unknown speed в†’ neutral health 1.0".
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
pub struct ProbeResult {
    #[serde(default)]
    pub ttfb_ms: u32,
    #[serde(default)]
    pub rtt_ms: u32,
    #[serde(default)]
    pub throughput_kbps: u32,
    #[serde(default)]
    pub variants: Vec<VariantInfo>,
    #[serde(default)]
    pub ok: bool,
}

impl ProbeResult {
    /// The F0 stub used for every candidate.
    pub fn stub() -> Self {
        ProbeResult {
            ttfb_ms: 0,
            rtt_ms: 0,
            throughput_kbps: 0,
            variants: Vec::new(),
            ok: true,
        }
    }
}

/// A stream candidate returned by the hub. `url` is the direct manifest/file
/// URL; the REST layer decides whether to expose it (in F0 resolve does).
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamCandidate {
    pub id: String,
    pub provider: String,
    pub item_id: String,
    #[serde(default)]
    pub title: String,
    pub protocol: Protocol,
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub quality: Quality,
    #[serde(default)]
    pub score: f32,
    #[serde(default)]
    pub playable: bool,
    #[serde(default)]
    pub expires_at: Option<u64>,
    /// Additional provider ids that returned the same URL (dedupe).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub providers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe: Option<ProbeResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drm: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attestation: Option<SourceAttestation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legal: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub poster: Option<String>,
}

impl fmt::Debug for StreamCandidate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StreamCandidate")
            .field("id", &self.id)
            .field("provider", &self.provider)
            .field("item_id", &self.item_id)
            .field("protocol", &self.protocol)
            .field("url", &redact(&self.url))
            .field("quality", &self.quality)
            .field("score", &self.score)
            .field("playable", &self.playable)
            .finish()
    }
}

impl StreamCandidate {
    /// Copy for logs: URL query/fragment stripped.
    pub fn redacted_url(&self) -> String {
        redact(&self.url)
    }
    /// True when the candidate may be handed to the player.
    pub fn is_playable_now(&self, now_ms: u64) -> bool {
        self.playable && self.expires_at.map_or(true, |e| e > now_ms)
    }
}

pub fn redact(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(u) => sc_core::redact_url(&u),
        Err(_) => "<invalid-url>".to_string(),
    }
}

/// Provenance stamp: which plugin (id + version) produced the candidate.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceAttestation {
    pub provider: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub legal: bool,
}

/// Result of `resolve`: the chosen candidate + the direct play URL.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PreparedPlayback {
    pub candidate_id: String,
    pub provider: String,
    pub play_url: String,
    pub protocol: Protocol,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub start_level: i32,
    #[serde(default)]
    pub hls_js: bool,
    /// All valid candidates in priority order (best score first).
    #[serde(default)]
    pub candidates: Vec<StreamCandidate>,
}

/// One catalog row produced by a provider `search` (before normalization).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogItem {
    pub item_id: String,
    pub title: String,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub year: Option<String>,
    #[serde(default)]
    pub poster: Option<String>,
    /// Provider-declared media kind (`movie` / `series`) when the row maps it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

/// Query passed to providers. `q` is already trimmed; empty q = no search.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct SearchQuery {
    #[serde(default)]
    pub q: String,
    #[serde(default = "one")]
    pub page: u32,
    #[serde(default)]
    pub kind: Option<String>,
    /// Optional per-row override of the manifest row (`rows[].id`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row: Option<String>,
    /// Intended release year; enables strict qualification when set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub year: Option<u16>,
    /// Original-language title used as an alternative for qualification.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt_title: Option<String>,
}

fn one() -> u32 {
    1
}

impl SearchQuery {
    pub fn new(q: impl Into<String>) -> Self {
        SearchQuery {
            q: q.into().trim().to_string(),
            page: 1,
            kind: None,
            row: None,
            year: None,
            alt_title: None,
        }
    }
    pub fn is_empty(&self) -> bool {
        self.q.trim().is_empty()
    }
    pub fn cache_key(&self, provider: &str) -> String {
        format!(
            "{}|{}|{}|{}|{}|{}|{}",
            provider,
            self.q.trim().to_lowercase(),
            self.page.max(1),
            self.row.as_deref().unwrap_or(""),
            self.kind.as_deref().unwrap_or("").trim().to_lowercase(),
            self.year.map(|y| y.to_string()).unwrap_or_default(),
            self.alt_title.as_deref().unwrap_or("").trim().to_lowercase(),
        )
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderDescriptor {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub kinds: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// Exact allowed hosts (lowercase) from `permissions.network.hosts`.
    #[serde(default)]
    pub hosts: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_from_url() {
        assert_eq!(Protocol::from_url("https://a/b/master.m3u8?x=1"), Protocol::Hls);
        assert_eq!(Protocol::from_url("https://a/b/manifest.MPD"), Protocol::Dash);
        assert_eq!(Protocol::from_url("https://a/Movie (1939).mp4"), Protocol::Mp4);
        assert_eq!(Protocol::from_url("https://a/v.webm"), Protocol::Webm);
        assert_eq!(Protocol::from_url("https://a/live"), Protocol::Other);
    }

    #[test]
    fn probe_stub_is_healthy_zero_ttfb() {
        let p = ProbeResult::stub();
        assert!(p.ok);
        assert_eq!(p.ttfb_ms, 0);
        assert!(p.variants.is_empty());
    }

    #[test]
    fn debug_and_redact_hide_query_tokens() {
        let c = StreamCandidate {
            id: "x".into(),
            provider: "p".into(),
            item_id: "i".into(),
            title: "t".into(),
            protocol: Protocol::Hls,
            url: "https://cdn.example/master.m3u8?token=SECRET#frag".into(),
            headers: BTreeMap::new(),
            quality: Quality::default(),
            score: 0.0,
            playable: true,
            expires_at: None,
            providers: vec![],
            probe: None,
            drm: None,
            attestation: None,
            legal: None,
            year: None,
            subtitle: None,
            poster: None,
        };
        let dbg = format!("{c:?}");
        assert!(!dbg.contains("SECRET"));
        assert!(c.redacted_url().contains("master.m3u8"));
        assert!(!c.redacted_url().contains("SECRET"));
    }

    #[test]
    fn cache_key_normalizes_query() {
        let a = SearchQuery::new("  Cuckoo Bird ");
        let b = SearchQuery {
            q: "cuckoo bird".into(),
            page: 1,
            kind: None,
            row: None,
            year: None,
            alt_title: None,
        };
        assert_eq!(a.cache_key("p"), b.cache_key("p"));
        let c = SearchQuery {
            page: 2,
            ..b.clone()
        };
        assert_ne!(a.cache_key("p"), c.cache_key("p"));
        // Same text with a different qualifier must not reuse the cached list.
        let series = SearchQuery {
            kind: Some("series".into()),
            year: Some(2026),
            ..b.clone()
        };
        assert_ne!(a.cache_key("p"), series.cache_key("p"));
    }
}

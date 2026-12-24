//! Playback sources. v1 is deliberately limited to first-party providers:
//! local library files, user-entered direct/HLS URLs and a Jellyfin server.
//! Nothing here ranks, proxies or caches third-party streams.

pub mod jellyfin;
pub mod local;
pub mod manual;

use async_trait::async_trait;
use sc_core::{MediaKind, StreamCandidate};
use thiserror::Error;

pub use jellyfin::{JellyfinClient, JellyfinItem};
pub use local::{describe_local_file, LocalLibrarySource, LocalMediaFile};
pub use manual::{ManualEntry, ManualStreamSource};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceKind {
    Local,
    Jellyfin,
    Manual,
}

impl SourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Jellyfin => "jellyfin",
            Self::Manual => "manual",
        }
    }
}

impl std::fmt::Display for SourceKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SourceRequest {
    pub title_id: Option<String>,
    pub query: String,
    pub year: Option<u16>,
    pub season: Option<u16>,
    pub episode: Option<u16>,
    pub kind: Option<MediaKind>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceInfo {
    pub id: String,
    pub display_name: String,
    pub kind: SourceKind,
    pub available: bool,
    pub description: Option<String>,
}

#[derive(Debug, Error)]
pub enum SourceError {
    #[error("source not found")]
    NotFound,
    #[error("invalid source configuration: {0}")]
    Invalid(String),
    #[error("source network policy rejected the request: {0}")]
    Policy(String),
    #[error("source network error: {0}")]
    Network(String),
    #[error("source '{source_id}' returned HTTP {status}: {message}")]
    Upstream {
        source_id: String,
        status: u16,
        message: String,
    },
    #[error("source authentication failed")]
    Unauthorized,
    #[error("source is rate limited")]
    RateLimited,
    #[error("source response was malformed: {0}")]
    Malformed(String),
}

impl From<sc_core::UrlRejection> for SourceError {
    fn from(value: sc_core::UrlRejection) -> Self {
        Self::Policy(value.message)
    }
}

#[async_trait]
pub trait StreamSource: Send + Sync {
    fn id(&self) -> &str;
    fn display_name(&self) -> &str;
    fn kind(&self) -> SourceKind;

    async fn probe(&self) -> Result<SourceInfo, SourceError>;

    async fn candidates(
        &self,
        request: &SourceRequest,
    ) -> Result<Vec<StreamCandidate>, SourceError>;
}

pub(crate) fn endpoint_error(source: &str, status: u16) -> SourceError {
    match status {
        401 | 403 => SourceError::Unauthorized,
        404 => SourceError::NotFound,
        429 => SourceError::RateLimited,
        _ => SourceError::Upstream {
            source_id: source.to_owned(),
            status,
            message: "unexpected HTTP status".into(),
        },
    }
}

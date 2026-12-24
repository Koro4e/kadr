//! Application services that coordinate sources, health and the catalog.
//! The layer is UI-agnostic and synchronous with the store; network work is
//! async only inside provider/source calls.

pub mod catalog_service;
pub mod enrichment;
pub mod related;
pub mod source_health;
pub mod source_service;
pub mod timeline;

pub use catalog_service::CatalogService;
pub use enrichment::{
    manual_match_title, merge_manual_remote, merge_remote_title, normalize_title, EnrichmentReport,
    EnrichmentStatus, ManualMatch, MatchFailure, TitleEnrichment,
};
pub use source_health::{SourceHealthPolicy, SourceHealthService};
pub use source_service::SourceService;

use sc_core::CoreError;
use sc_metadata::MetadataError;
use sc_sources::SourceError;
use sc_store::StoreError;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ServiceError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Source(#[from] SourceError),
    #[error(transparent)]
    Metadata(#[from] MetadataError),
    #[error("invalid request: {0}")]
    Invalid(String),
    #[error("source '{0}' is temporarily unavailable (circuit open)")]
    CircuitOpen(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error(transparent)]
    Core(#[from] CoreError),
}

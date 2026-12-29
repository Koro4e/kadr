//! KADR source engine (F0 MVP): candidate models, declarative provider
//! adapter (v1 + additive v2 `url_select`/`url_template`), URL policy,
//! Source Hub (parallel fan-out, budgets, cancellation, dedupe, cache) and
//! the deterministic scorer. See `docs/sources-engine.md`.

pub mod declarative;
pub mod hls;
pub mod hub;
pub mod models;
pub mod policy;
pub mod probe;
pub mod provider;
pub mod qualify;
pub mod registry;
pub mod scorer;
pub mod cache;
pub mod subtitles;
pub mod upstream;

pub use declarative::{DeclarativeProvider, UrlSelect, WhereValue};
pub use hls::{looks_like_playlist, parse_variants, rewrite_hls, HlsRewrite, MapKind, MAX_PLAYLIST_BYTES};
pub use hub::{Budget, EngineError, EngineMetrics, Hub, MetricsSnapshot, SearchOutcome};
pub use models::{
    CatalogItem, HdrKind, PreparedPlayback, ProbeResult, Protocol, ProviderDescriptor, Quality,
    SearchQuery, SourceAttestation, StreamCandidate, VariantInfo,
};
pub use policy::{validate_url, Policy, PolicyError};
pub use probe::{ProbeError, ProbeOutcome, Prober, DEFAULT_PROBE_CAP_MS};
pub use provider::{CallCtx, Health, ProviderError, SourceProvider};
pub use qualify::{qualify, Qualified, RejectedItem};
pub use scorer::{score, score_candidate, ScoreInputs, ScoringProfile, UserPrefs};
pub use cache::TtlCache;
pub use subtitles::{looks_like_srt, looks_like_vtt, srt_to_vtt};
pub use upstream::{is_trusted_archive_cdn, UpstreamClient, UpstreamError, UpstreamPolicy, UpstreamResponse};

//! Platform-neutral domain model for Superpuper Cinema.
//!
//! This crate knows nothing about UI, libmpv, HTTP or SQLite. Every other
//! crate depends on these types; keeping them free of I/O is what lets the
//! playback engine and the UI be swapped without touching business rules.

pub mod calendar;
pub mod error;
pub mod hash;
pub mod health;
pub mod i18n;
pub mod model;
pub mod policy;
pub mod progress;
pub mod search;
pub mod settings;
pub mod source;
pub mod timeline;

pub use calendar::{
    days_until, normalize_iso, parse_day, upcoming_from, CalendarDay, ReleaseGroup, UpcomingEpisode,
};
pub use error::CoreError;
pub use health::SourceHealth;
pub use i18n::{Language, LocalizedText};
pub use model::{
    Artwork, AssetRef, Credit, Episode, ExternalIds, Genre, MediaKind, Person, Rating, Title,
};
pub use policy::{
    is_forbidden_ip, redact_url, sanitize_headers, validate_url, UrlContext, UrlRejection,
    ALLOWED_HEADERS,
};
pub use progress::{
    build_smart_rails, watched_tail_secs, ProgressState, RailAction, RailEpisode, RailItem,
    RailProgress, SmartRail, SmartRailsInput, WatchProgress, MIN_RESUME_SECS,
    SMART_RAIL_FINISH_MAX_PERCENT, SMART_RAIL_FINISH_MIN_PERCENT, SMART_RAIL_LIMIT,
    SMART_RAIL_MIN_DURATION_SECS, SMART_RAIL_REVISIT_AFTER_DAYS, WATCHED_RATIO, WATCHED_TAIL_SECS,
};
pub use hash::stable_hash;
pub use search::{compare_title_names, CatalogQuery, CatalogSort};
pub use settings::{
    AppSettings, Density, PlaybackSpeed, SettingsPatch, SubtitleBackground, SubtitleSize,
};
pub use source::{reject_drm, CandidateId, Quality, SourceOrigin, StreamCandidate, StreamProtocol};
pub use timeline::{
    classify_chapter_title, trickplay_cache_key, Chapter, MediaSegment, SegmentKind, Trickplay, TrickplayTile,
    TRICKPLAY_COLS, TRICKPLAY_INTERVAL_MS, TRICKPLAY_ROWS, TRICKPLAY_TILE_H, TRICKPLAY_TILE_W,
};

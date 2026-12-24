//! KADR plugin host (MVP): local package registry and lifecycle.
//!
//! Declarative plugins only — the host parses manifests, validates host
//! allowlists and permissions, persists enable/disable state and keeps
//! bounded per-plugin logs. It never executes plugin code: wasm/sidecar
//! manifests are read-only metadata, secrets are not stored, and the
//! health-check is a stub answering `ok` (valid, enabled) or `unknown`.
//!
//! ```no_run
//! use sc_plugin_host::PluginManager;
//! use std::path::Path;
//! # fn main() -> Result<(), Box<dyn std::error::Error>> {
//! let manager = PluginManager::new(Path::new("data/plugins"));
//! for plugin in manager.list() {
//!     println!("{} {} {:?}", plugin.id, plugin.version, plugin.state);
//! }
//! # Ok(()) }
//! ```
//!
//! Manifest formats:
//! * v1 (`schema_version: 1`) — delegated to the existing strict
//!   [`sc_plugins::parse_manifest`]; additive action fields (`url_select`,
//!   `url_template`, `file_name_pointer`, `width_pointer`) are validated there.
//! * v2 (`schema_version: 2`) — [`manifest_v2::parse_manifest_v2`]: strict
//!   serde with `deny_unknown_fields`, semver MAJOR>=1, `apiVersion` MAJOR=1,
//!   kinds/capabilities, host allowlist (no `*`, IPs, localhost or LAN names),
//!   `configSchema` keyword whitelist, `limits` ceilings; forbidden
//!   capabilities/fields (`script`, `exec`, `drm`, `torrent`, `p2p`,
//!   `filesystem`, `eval`) are hard parse errors.

pub mod logs;
pub mod manager;
pub mod manifest_v2;
pub mod manifest_v3;

pub use logs::{redact, LogEntry, LogLevel, RingLog, DEFAULT_LOG_CAPACITY, DEFAULT_LOG_FILE_BYTES};
pub use manager::{
    ActiveProvider, EnableResult, Health, InvalidPlugin, Loaded, ParsedManifest, PersistedState,
    PluginDetail, PluginError, PluginManager, PluginState, PluginSummary, RescanReport,
    SharedPluginManager, StoredPluginState, ValidPlugin, LOGS_DIR, MANIFEST_FILE, PLUGINS_DIR_ENV,
    STATE_FILE, STATE_VERSION,
};
pub use manifest_v2::{
    parse_manifest_v2, parse_manifest_v2_with_limits, parse_semver, validate_api_version,
    validate_host, validate_manifest_v2, validate_plugin_version, Entry, HostLimits, Kind, Limits,
    LocalizedOrText, ManifestV2, NetworkV2, PermissionsV2, Runtime, SecretsPermission, Semver,
    StoragePermission, FORBIDDEN_CAPABILITIES, HOST_API_MAJOR, HOST_API_VERSION,
    MAX_MANIFEST_BYTES, SCHEMA_VERSION_V2,
};
pub use manifest_v3::{
    parse_manifest_v3, parse_manifest_v3_with_limits, source_kind_rule, validate_manifest_v3,
    AvailabilityDescriptorV3, AttributionV3, EntryV3, KindV3, LimitsV3, ManifestV3, PermissionsV3,
    ProvenanceSummary, RuntimeV3, SourceKind, SourceKindRule, SCHEMA_VERSION_V3,
    SOURCE_KIND_POLICY, V3_CAPABILITIES,
};

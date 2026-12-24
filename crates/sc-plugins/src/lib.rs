//! Declarative plugin contract (v1.5, schema version 1).
//!
//! A plugin is data: a JSON manifest describing hosts it may talk to, config
//! fields the user fills in, catalog rows to request and pointer mappings into
//! JSON responses. There is no script field, no code loading, no filesystem
//! access. Parsing is strict (`deny_unknown_fields`), so a manifest that tries
//! to smuggle `script`, `exec`, `drm` or `torrent` keys fails to load.

mod manifest;
mod validator;

pub use manifest::{
    ActionSpec, Capability, ConfigField, ConfigFieldType, Manifest, NetworkPermission, Permissions,
    RequestMethod, RequestSpec, RowMap, RowSpec, SortOrder, UrlSelect,
};
pub use validator::{
    manifest_summary, parse_manifest, validate_manifest, ManifestError, PluginId,
    PLUGIN_SCHEMA_VERSION,
};

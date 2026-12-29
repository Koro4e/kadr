use sc_core::{Language, LocalizedText};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// What a manifest can declare. Deliberately closed: no "player", "torrent",
/// "drm" or "script" capabilities exist.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    Catalog,
    Search,
    Stream,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestMethod {
    Get,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NetworkPermission {
    /// Exact lowercase host names. No wildcards in v1 so a manifest cannot ask
    /// for "all of the internet" in one line.
    pub hosts: Vec<String>,
    /// Whether the plugin may be pointed at LAN/loopback addresses. The host
    /// still gates this on the user's explicit setting per plugin.
    #[serde(default)]
    pub local_network: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Permissions {
    #[serde(default)]
    pub network: NetworkPermission,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigFieldType {
    Text,
    Url,
    Number,
    Bool,
}

/// A setting the host renders in the plugin's settings panel and stores in its
/// own secret store. The plugin never sees where values are kept.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConfigField {
    pub key: String,
    #[serde(rename = "type")]
    pub kind: ConfigFieldType,
    pub label: LocalizedText,
    #[serde(default)]
    pub required: bool,
    /// Host stores the value in the OS credential store and never shows it.
    #[serde(default)]
    pub secret: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestSpec {
    /// Template. Static URLs must be `https://`; `{base}` refers to the config
    /// field `base_url`, which the host validates as HTTPS (or LAN if allowed).
    /// Placeholders: `{base}`, `{query}`, `{page}`, `{item_id}`.
    pub url: String,
    #[serde(default = "default_method")]
    pub method: RequestMethod,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u32,
}

fn default_method() -> RequestMethod {
    RequestMethod::Get
}

fn default_timeout_ms() -> u32 {
    10_000
}

/// Mapping from a JSON object to one title row. Values are RFC 6901 JSON
/// pointers relative to the item, e.g. `/title` or `/images/poster`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RowMap {
    pub title: String,
    pub url: String,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub poster: Option<String>,
    #[serde(default)]
    pub year: Option<String>,
    /// Optional JSON pointer to the provider's media kind (`movie` / `series`).
    #[serde(default)]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RowSpec {
    pub id: String,
    pub title: LocalizedText,
    pub request: RequestSpec,
    /// JSON pointer into the response selecting the array of items.
    pub items_pointer: String,
    pub map: RowMap,
}

/// Declarative choice of one entry from an array inside the action response
/// (e.g. the best MP4 derivative in Internet Archive `files[]`). Additive
/// extension: v1 manifests without it stay valid.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UrlSelect {
    /// Field → allowed values; an entry matches when its field value equals
    /// (case-insensitively) any listed value.
    pub r#where: BTreeMap<String, Vec<String>>,
    /// Field to order matching entries by (numeric when all values parse as
    /// numbers, lexicographic otherwise).
    pub order_by: String,
    #[serde(default = "default_order")]
    pub order: SortOrder,
    /// How many entries to take after ordering. Must be >= 1.
    #[serde(default = "default_take")]
    pub take: u32,
}

fn default_order() -> SortOrder {
    SortOrder::Asc
}

fn default_take() -> u32 {
    1
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortOrder {
    Asc,
    Desc,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActionSpec {
    pub id: String,
    pub title: LocalizedText,
    pub request: RequestSpec,
    /// JSON pointer into the action response that holds the stream URL.
    /// Optional when `url_template` is present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_pointer: Option<String>,
    /// Optional JSON pointer to an audio-language array.
    #[serde(default)]
    pub audio_languages_pointer: Option<String>,
    /// Optional JSON pointer to the quality height in pixels.
    #[serde(default)]
    pub height_pointer: Option<String>,
    /// Optional pointer to the file name used to fill `{file}` in `url_template`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_name_pointer: Option<String>,
    /// Optional pointer to the width in pixels of the selected file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width_pointer: Option<String>,
    /// Optional declarative selection of a file entry from an array.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_select: Option<UrlSelect>,
    /// Optional URL template built from `{base}`, `{item_id}` and `{file}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_template: Option<String>,
}

/// Plugin manifest root. `deny_unknown_fields` is the security boundary here:
/// anything not listed is a hard parse error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    pub capabilities: Vec<Capability>,
    #[serde(default)]
    pub permissions: Permissions,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub config: Vec<ConfigField>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rows: Vec<RowSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<ActionSpec>,
}

impl Manifest {
    pub fn display_name(&self, _lang: Language) -> &str {
        self.name.as_str()
    }
}

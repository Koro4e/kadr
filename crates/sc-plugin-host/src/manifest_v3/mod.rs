//! Strict `kadr.plugin.json` v3 (`schema_version: 3`) contract and policy.
//!
//! Structure mirrors `schemas/plugins/plugin-manifest.v3.schema.json` (closed
//! sets, required provenance fields, `additionalProperties: false`), and the
//! semantic rules mirror `schemas/plugins/source-kind-policy.json`
//! (source_kind → allowed kinds/capabilities/hosts/runtime, forbidden lexicon,
//! secret-like config fields, stream hints for stream-less classes).
//!
//! v3 adds legal provenance (`source_kind`, `rights_basis`, `terms_url`,
//! `region_allowlist`, `reviewed_at`, `reviewed_by`, `takedown_url`, optional
//! `evidence_urls`/`comments`), the `embed` and `availability` kinds and the
//! `availability` descriptor. The host only *registers* v3 plugins: nothing
//! is executed, no stream is resolved, no iframe is embedded, no secret is
//! read. Local packages are `trust = "community"`; `verified` requires a
//! signed registry index (out of scope of this MVP).

use chrono::{DateTime, Utc};
use regex::Regex;
use sc_core::LocalizedText;
use sc_plugins::{ManifestError, PluginId};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const SCHEMA_VERSION_V3: u32 = 3;
/// v3 requires the same contract MAJOR as v2.
pub const HOST_API_MAJOR_V3: u64 = 1;
pub const MAX_MANIFEST_V3_BYTES: usize = 512 * 1024;

/// Static copy of `schemas/plugins/source-kind-policy.json` → `source_kinds`.
/// A test in this module asserts this table equals the JSON file, so policy
/// drift breaks the tests instead of silently changing trust.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SourceKindRule {
    pub allowed_kinds: &'static [&'static str],
    pub allowed_capabilities: &'static [&'static str],
    /// `allowlist` (fixed hosts), `curated_per_plugin` (official_api),
    /// `user_configured` (own_server: hosts must be empty in the manifest).
    pub host_mode: &'static str,
    pub host_allowlist: &'static [&'static str],
    pub allow_local_network: bool,
    pub allow_secrets: bool,
    pub require_hosts: bool,
    pub forbidden_runtimes: &'static [&'static str],
}

pub const SOURCE_KIND_POLICY: &[(&str, SourceKindRule)] = &[
    (
        "public_domain",
        SourceKindRule {
            allowed_kinds: &["source-provider", "metadata"],
            allowed_capabilities: &["catalog", "search", "resolve", "stream", "meta.search", "meta.detail", "meta.images"],
            host_mode: "allowlist",
            host_allowlist: &["archive.org", "*.archive.org"],
            allow_local_network: false,
            allow_secrets: false,
            require_hosts: true,
            forbidden_runtimes: &[],
        },
    ),
    (
        "official_embed",
        SourceKindRule {
            allowed_kinds: &["embed"],
            allowed_capabilities: &["catalog", "search", "embed.official"],
            host_mode: "allowlist",
            host_allowlist: &["www.youtube.com", "www.youtube-nocookie.com", "youtube.com", "www.googleapis.com", "i.ytimg.com"],
            allow_local_network: false,
            allow_secrets: false,
            require_hosts: true,
            forbidden_runtimes: &["wasm", "sidecar"],
        },
    ),
    (
        "official_api",
        SourceKindRule {
            allowed_kinds: &["source-provider", "metadata"],
            allowed_capabilities: &["catalog", "search", "resolve", "stream", "meta.search", "meta.detail", "meta.images"],
            host_mode: "curated_per_plugin",
            host_allowlist: &[],
            allow_local_network: false,
            allow_secrets: false,
            require_hosts: true,
            forbidden_runtimes: &[],
        },
    ),
    (
        "own_server",
        SourceKindRule {
            allowed_kinds: &["source-provider", "metadata"],
            allowed_capabilities: &["catalog", "search", "resolve", "stream", "meta.search", "meta.detail", "meta.images"],
            host_mode: "user_configured",
            host_allowlist: &[],
            allow_local_network: true,
            allow_secrets: true,
            require_hosts: false,
            forbidden_runtimes: &[],
        },
    ),
    (
        "availability_only",
        SourceKindRule {
            allowed_kinds: &["availability"],
            allowed_capabilities: &["availability.query"],
            host_mode: "allowlist",
            host_allowlist: &["api.themoviedb.org", "image.tmdb.org"],
            allow_local_network: false,
            allow_secrets: false,
            require_hosts: true,
            forbidden_runtimes: &["wasm", "sidecar"],
        },
    ),
];

/// Look up the policy rule for a `source_kind`.
pub fn source_kind_rule(source_kind: &str) -> Option<&'static SourceKindRule> {
    SOURCE_KIND_POLICY.iter().find(|(name, _)| *name == source_kind).map(|(_, rule)| rule)
}

/// Closed capability vocabulary of v3 (schema `$defs.capability`).
pub const V3_CAPABILITIES: &[&str] = &[
    "catalog",
    "search",
    "resolve",
    "stream",
    "availability.query",
    "embed.official",
    "meta.search",
    "meta.detail",
    "meta.images",
    "subs.search",
    "subs.fetch",
    "filter.candidate",
    "filter.track",
    "events.subscribe",
    "http.request",
    "ui.slot",
];

/// Capability names rejected with a security-policy message before the
/// closed-enum check (the schema excludes them from the enum).
pub const V3_FORBIDDEN_CAPABILITIES: &[&str] = &[
    "script", "exec", "drm", "torrent", "p2p", "filesystem", "eval", "scrape", "extractor", "streams.extract",
];

const FORBIDDEN_KEY_NAMES: &[&str] = &["drm", "torrent", "p2p", "exec", "eval", "filesystem", "script", "magnet"];
const FORBIDDEN_TOKEN_PATTERN: &str = r"(?i)(magnet:|\.torrent\b|torrserver|lampac|widevine|playready|fairplay|licenseurl|clearkey|contentprotection|googlevideo|yt1s|savefrom|drm|p2p|torrent|scrape|extract)";
const STREAM_HINT_PATTERN: &str = r"(?i)(\.m3u8|\.mpd|/hls/|/dash/|\.ts\?|\.mp4\b|\.mkv\b|mediastream|videoplayback)";

/// `source_kind` → allowed kinds/caps/runtime/hosts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    PublicDomain,
    OfficialEmbed,
    OfficialApi,
    OwnServer,
    AvailabilityOnly,
}

impl SourceKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            SourceKind::PublicDomain => "public_domain",
            SourceKind::OfficialEmbed => "official_embed",
            SourceKind::OfficialApi => "official_api",
            SourceKind::OwnServer => "own_server",
            SourceKind::AvailabilityOnly => "availability_only",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "public_domain" => Some(SourceKind::PublicDomain),
            "official_embed" => Some(SourceKind::OfficialEmbed),
            "official_api" => Some(SourceKind::OfficialApi),
            "own_server" => Some(SourceKind::OwnServer),
            "availability_only" => Some(SourceKind::AvailabilityOnly),
            _ => None,
        }
    }
}

/// v3 kind vocabulary (v2 kinds + `embed` + `availability`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum KindV3 {
    SourceProvider,
    Availability,
    Embed,
    Metadata,
    Subtitles,
    Filter,
    Integration,
    UiExtension,
}

impl KindV3 {
    pub fn as_str(&self) -> &'static str {
        match self {
            KindV3::SourceProvider => "source-provider",
            KindV3::Availability => "availability",
            KindV3::Embed => "embed",
            KindV3::Metadata => "metadata",
            KindV3::Subtitles => "subtitles",
            KindV3::Filter => "filter",
            KindV3::Integration => "integration",
            KindV3::UiExtension => "ui-extension",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeV3 {
    Declarative,
    Wasm,
    Sidecar,
}

impl RuntimeV3 {
    pub fn as_str(&self) -> &'static str {
        match self {
            RuntimeV3::Declarative => "declarative",
            RuntimeV3::Wasm => "wasm",
            RuntimeV3::Sidecar => "sidecar",
        }
    }
}

/// v3 `entry`: `runtime` is required; `wasm` requires `module`+`sha256`+`wit`,
/// `sidecar` requires `command` (array of 1..=32 strings).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EntryV3 {
    pub runtime: RuntimeV3,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NetworkV3 {
    pub hosts: Vec<String>,
    #[serde(default)]
    pub local_network: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StorageV3 {
    #[serde(default)]
    pub kv: bool,
    #[serde(default, rename = "quotaKb", skip_serializing_if = "Option::is_none")]
    pub quota_kb: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecretsV3 {
    #[serde(default)]
    pub read: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionsV3 {
    pub network: NetworkV3,
    #[serde(default)]
    pub storage: StorageV3,
    #[serde(default)]
    pub secrets: SecretsV3,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LimitsV3 {
    #[serde(default, rename = "timeoutMs", skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u32>,
    #[serde(default, rename = "maxRequests", skip_serializing_if = "Option::is_none")]
    pub max_requests: Option<u32>,
    #[serde(default, rename = "maxMemoryMb", skip_serializing_if = "Option::is_none")]
    pub max_memory_mb: Option<u32>,
    #[serde(default, rename = "maxResponseBytes", skip_serializing_if = "Option::is_none")]
    pub max_response_bytes: Option<u64>,
    #[serde(default, rename = "maxOutputBytes", skip_serializing_if = "Option::is_none")]
    pub max_output_bytes: Option<u64>,
}

/// `{ru?, en?}` with at least one non-empty side (v3 object variant).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LocalizedV3 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ru: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub en: Option<String>,
}

impl LocalizedV3 {
    pub fn to_localized(&self) -> LocalizedText {
        LocalizedText { ru: self.ru.clone(), en: self.en.clone() }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DescriptionV3 {
    Text(String),
    Localized(LocalizedV3),
}

impl DescriptionV3 {
    pub fn to_localized(&self) -> LocalizedText {
        match self {
            DescriptionV3::Text(text) => LocalizedText::en_only(text.clone()),
            DescriptionV3::Localized(text) => text.to_localized(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttributionV3 {
    pub provider: String,
    pub via: String,
    pub label: String,
}

/// Declarative descriptor of a watch-availability plugin (ADR 0003).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AvailabilityDescriptorV3 {
    pub dataset: String,
    pub region_source: String,
    pub link_policy: String,
    pub attribution: AttributionV3,
}

/// Strict v3 manifest root (`additionalProperties: false`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManifestV3 {
    #[serde(default, rename = "$schema", skip_serializing_if = "Option::is_none")]
    pub root_schema: Option<String>,
    pub schema_version: u32,
    #[serde(rename = "apiVersion")]
    pub api_version: String,
    pub id: String,
    pub name: String,
    pub version: String,
    pub kinds: Vec<KindV3>,
    pub capabilities: Vec<String>,
    pub description: DescriptionV3,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<EntryV3>,
    pub permissions: PermissionsV3,
    #[serde(default, rename = "configSchema", skip_serializing_if = "Option::is_none")]
    pub config_schema: Option<Value>,
    pub limits: LimitsV3,
    pub source_kind: SourceKind,
    pub rights_basis: String,
    pub terms_url: String,
    pub region_allowlist: Vec<String>,
    pub reviewed_at: String,
    pub reviewed_by: String,
    pub takedown_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_urls: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comments: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub availability: Option<AvailabilityDescriptorV3>,
}

impl ManifestV3 {
    pub fn runtime(&self) -> RuntimeV3 {
        self.entry.as_ref().map(|e| e.runtime).unwrap_or(RuntimeV3::Declarative)
    }

    /// v3 never executes anything in this MVP: enabling is registration only.
    pub fn execution_mode(&self) -> &'static str {
        "none"
    }

    /// Local packages are `community`: `verified` requires a signed registry
    /// entry, which this MVP does not verify.
    pub fn trust(&self) -> &'static str {
        "community"
    }

    /// Property names of `configSchema.properties` (sorted).
    pub fn config_keys(&self) -> Vec<String> {
        let mut out: Vec<String> = self
            .config_schema
            .as_ref()
            .and_then(|s| s.get("properties"))
            .and_then(|p| p.as_object())
            .map(|props| props.keys().cloned().collect())
            .unwrap_or_default();
        out.sort();
        out
    }

    /// Config keys flagged `x-kadr-secret: true` (masking hint only; v3 policy
    /// allows it solely for `own_server`; secrets are never read by this host).
    pub fn secret_config_keys(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(props) = self
            .config_schema
            .as_ref()
            .and_then(|s| s.get("properties"))
            .and_then(|p| p.as_object())
        {
            for (key, node) in props {
                if node.get("x-kadr-secret").and_then(|v| v.as_bool()) == Some(true) {
                    out.push(key.clone());
                }
            }
        }
        out.sort();
        out
    }

    /// Prerelease/community suffix in the version (`1.0.0-community.1`).
    pub fn is_prerelease(&self) -> bool {
        self.version.contains('-')
    }

    pub fn provenance(&self) -> ProvenanceSummary {
        ProvenanceSummary {
            source_kind: self.source_kind,
            trust: self.trust(),
            rights_basis: self.rights_basis.clone(),
            terms_url: self.terms_url.clone(),
            region_allowlist: self.region_allowlist.clone(),
            reviewed_at: self.reviewed_at.clone(),
            reviewed_by: self.reviewed_by.clone(),
            takedown_url: self.takedown_url.clone(),
            availability: self.availability.clone(),
        }
    }
}

/// Provenance projection for the API (no secrets involved).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProvenanceSummary {
    pub source_kind: SourceKind,
    pub trust: &'static str,
    pub rights_basis: String,
    pub terms_url: String,
    pub region_allowlist: Vec<String>,
    pub reviewed_at: String,
    pub reviewed_by: String,
    pub takedown_url: String,
    pub availability: Option<AvailabilityDescriptorV3>,
}

fn err(msg: impl Into<String>) -> ManifestError {
    ManifestError::Json(msg.into())
}

fn https_url_ok(raw: &str) -> bool {
    if raw.len() > 2048 || raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let Some(rest) = raw.strip_prefix("https://") else {
        return false;
    };
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => (h, Some(p)),
        _ => (authority, None),
    };
    if port.is_some_and(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }
    let host_ok = !host.is_empty()
        && host.len() <= 253
        && host.contains('.')
        && !host.starts_with('.')
        && !host.ends_with('.')
        && !host.contains("..")
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'));
    host_ok
}

fn token_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(FORBIDDEN_TOKEN_PATTERN).expect("lexicon regex"))
}

fn stream_hint_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(STREAM_HINT_PATTERN).expect("stream hint regex"))
}

fn is_free_text(path: &str) -> bool {
    ["/description", "/rights_basis", "/comments", "/name", "/reviewed_by"]
        .iter()
        .any(|segment| path.contains(segment))
}

/// Structural-field scan following the reference policy: forbidden keys in
/// any object and forbidden tokens in string values outside free-text fields.
fn scan_lexicon(value: &Value, path: &str) -> Result<(), ManifestError> {
    let re = token_regex();
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                if FORBIDDEN_KEY_NAMES.contains(&key.to_ascii_lowercase().as_str()) {
                    return Err(err(format!("политика безопасности v3: запрещённый ключ '{key}' в {path}")));
                }
                scan_lexicon(child, &format!("{path}/{key}"))?;
            }
            Ok(())
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                scan_lexicon(item, &format!("{path}/{index}"))?;
            }
            Ok(())
        }
        Value::String(text) => {
            if is_free_text(path) {
                return Ok(());
            }
            if let Some(m) = re.find(text) {
                return Err(err(format!(
                    "политика безопасности v3: запрещённый токен '{}' в {path}",
                    m.as_str()
                )));
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Stream-URL hints (`.m3u8`, `.mpd`, `/hls/`, `videoplayback`, …) in
/// structural fields are refused for `availability_only` and `official_embed`.
fn scan_stream_hints(value: &Value, path: &str) -> Result<(), ManifestError> {
    let re = stream_hint_regex();
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                scan_stream_hints(child, &format!("{path}/{key}"))?;
            }
            Ok(())
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                scan_stream_hints(item, &format!("{path}/{index}"))?;
            }
            Ok(())
        }
        Value::String(text) => {
            if !is_free_text(path) {
                if let Some(m) = re.find(text) {
                    return Err(err(format!(
                        "политика v3: потоковый признак '{}' недопустим для source_kind={} ({path})",
                        m.as_str(),
                        "без потоков"
                    )));
                }
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn validate_config_schema_v3(schema: &Value) -> Result<(), ManifestError> {
    let bad = |msg: String| err(format!("configSchema (v3): {msg}"));
    const FIELD_KEYS: &[&str] = &[
        "type", "description", "format", "enum", "default", "minimum", "maximum", "pattern", "x-kadr-secret", "items", "properties",
    ];
    const TYPES: &[&str] = &["string", "boolean", "integer", "number", "array", "object"];
    const FORMATS: &[&str] = &["uri", "date-time", "email", "hostname"];

    let root = schema.as_object().ok_or_else(|| bad("корень должен быть объектом".into()))?;
    for key in root.keys() {
        if !matches!(key.as_str(), "type" | "properties" | "required") {
            return Err(bad(format!("недопустимый ключ корня '{key}' (разрешены type, properties, required)")));
        }
    }
    if root.get("type").and_then(|v| v.as_str()) != Some("object") {
        return Err(bad("корень должен иметь type=\"object\"".into()));
    }
    let props = root
        .get("properties")
        .and_then(|p| p.as_object())
        .ok_or_else(|| bad("обязателен объект properties".into()))?;
    if props.len() > 64 {
        return Err(bad("не более 64 свойств".into()));
    }
    for (name, field) in props {
        let key_valid = !name.is_empty()
            && name.len() <= 64
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'));
        if !key_valid {
            return Err(bad(format!("недопустимое имя свойства '{name}'")));
        }
        let object = field.as_object().ok_or_else(|| bad(format!("свойство '{name}' должно быть объектом")))?;
        for key in object.keys() {
            if !FIELD_KEYS.contains(&key.as_str()) {
                return Err(bad(format!("свойство '{name}': недопустимый ключ '{key}'")));
            }
        }
        let ty = match object.get("type") {
            Some(ty) => Some(ty.as_str().filter(|t| TYPES.contains(t)).ok_or_else(|| bad(format!("свойство '{name}': недопустимый type")))?),
            None => None,
        };
        let _ = ty;
        if let Some(description) = object.get("description") {
            let text = description.as_str().ok_or_else(|| bad(format!("свойство '{name}': description не строка")))?;
            if text.chars().count() > 500 {
                return Err(bad(format!("свойство '{name}': description длиннее 500")));
            }
        }
        if let Some(format) = object.get("format") {
            if !format.as_str().is_some_and(|f| FORMATS.contains(&f)) {
                return Err(bad(format!("свойство '{name}': недопустимый format")));
            }
        }
        let enumeration = match object.get("enum") {
            Some(value) => {
                let list = value.as_array().ok_or_else(|| bad(format!("свойство '{name}': enum не массив")))?;
                if list.is_empty() || list.len() > 64 {
                    return Err(bad(format!("свойство '{name}': enum 1..=64 значений")));
                }
                Some(list)
            }
            None => None,
        };
        if let Some(default) = object.get("default") {
            if default.as_object().is_some_and(|m| m.len() > 64) || default.as_array().is_some_and(|a| a.len() > 64) {
                return Err(bad(format!("свойство '{name}': default слишком большой")));
            }
            if let Some(list) = enumeration {
                if ty == Some("string") {
                    if let Some(text) = default.as_str() {
                        if !list.iter().any(|v| v.as_str() == Some(text)) {
                            return Err(bad(format!("свойство '{name}': default отсутствует в enum")));
                        }
                    }
                }
            }
        }
        for bound in ["minimum", "maximum"] {
            if let Some(value) = object.get(bound) {
                if !value.is_number() {
                    return Err(bad(format!("свойство '{name}': {bound} должно быть числом")));
                }
            }
        }
        if let (Some(min), Some(max)) = (
            object.get("minimum").and_then(|v| v.as_f64()),
            object.get("maximum").and_then(|v| v.as_f64()),
        ) {
            if min > max {
                return Err(bad(format!("свойство '{name}': minimum > maximum")));
            }
        }
        if let Some(pattern) = object.get("pattern") {
            let pattern = pattern.as_str().ok_or_else(|| bad(format!("свойство '{name}': pattern не строка")))?;
            if pattern.len() > 256 || pattern.chars().any(|c| c.is_control()) {
                return Err(bad(format!("свойство '{name}': pattern длиннее 256 или содержит управляющие символы")));
            }
            Regex::new(pattern).map_err(|e| bad(format!("свойство '{name}': некорректный pattern: {e}")))?;
        }
        if let Some(secret) = object.get("x-kadr-secret") {
            if !secret.is_boolean() {
                return Err(bad(format!("свойство '{name}': x-kadr-secret должен быть boolean")));
            }
        }
        if let Some(items) = object.get("items") {
            let ok = items.as_object().is_some_and(|m| {
                m.len() <= 32 && m.keys().all(|k| ["type", "enum", "format", "pattern", "minimum", "maximum"].contains(&k.as_str()))
            });
            if !ok {
                return Err(bad(format!("свойство '{name}': items должен быть небольшим объектом с ключами type/enum/format/pattern/minimum/maximum")));
            }
        }
        if let Some(nested) = object.get("properties") {
            let nested = nested.as_object().ok_or_else(|| bad(format!("свойство '{name}': properties не объект")))?;
            if nested.len() > 64 {
                return Err(bad(format!("свойство '{name}': properties слишком большое")));
            }
        }
    }
    if let Some(required) = root.get("required") {
        let list = required.as_array().ok_or_else(|| bad("required должен быть массивом".into()))?;
        let mut seen = std::collections::BTreeSet::new();
        for item in list {
            let name = item.as_str().ok_or_else(|| bad("required: имена должны быть строками".into()))?;
            if !props.contains_key(name) {
                return Err(bad(format!("required ссылается на неизвестное свойство '{name}'")));
            }
            if !seen.insert(name) {
                return Err(bad(format!("required: дубликат '{name}'")));
            }
        }
    }
    Ok(())
}

fn validate_reviewed_at(value: &str) -> Result<(), ManifestError> {
    let re = Regex::new(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$").expect("instant regex");
    if !re.is_match(value) {
        return Err(err(format!("reviewed_at '{value}': ожидается RFC 3339 UTC с суффиксом Z")));
    }
    let parsed: DateTime<Utc> = DateTime::parse_from_rfc3339(value)
        .map_err(|_| err(format!("reviewed_at '{value}': некорректные дата/время")))?
        .with_timezone(&Utc);
    // Semantic range check (chrono accepts only valid calendar dates here).
    let _ = parsed.timestamp();
    Ok(())
}

fn validate_limits_v3(manifest: &ManifestV3, host: &crate::manifest_v2::HostLimits) -> Result<(), ManifestError> {
    let l = &manifest.limits;
    if let Some(v) = l.timeout_ms {
        if !(100..=8000).contains(&v) || v > host.max_timeout_ms {
            return Err(err(format!("limits.timeoutMs={v}: допустимо 100..={}", host.max_timeout_ms.min(8000))));
        }
    }
    if let Some(v) = l.max_requests {
        if v == 0 || v > 30 || v > host.max_requests {
            return Err(err(format!("limits.maxRequests={v}: допустимо 1..={}", host.max_requests.min(30))));
        }
    }
    if let Some(v) = l.max_memory_mb {
        if !(4..=128).contains(&v) || v > host.max_memory_mb {
            return Err(err(format!("limits.maxMemoryMb={v}: допустимо 4..={}", host.max_memory_mb.min(128))));
        }
    }
    if let Some(v) = l.max_response_bytes {
        if !(1024..=2_097_152).contains(&v) {
            return Err(err(format!("limits.maxResponseBytes={v}: допустимо 1024..=2097152")));
        }
    }
    if let Some(v) = l.max_output_bytes {
        if !(1024..=4_194_304).contains(&v) {
            return Err(err(format!("limits.maxOutputBytes={v}: допустимо 1024..=4194304")));
        }
    }
    Ok(())
}

/// Strict v3 parse + full policy validation.
pub fn parse_manifest_v3(raw: &str) -> Result<ManifestV3, ManifestError> {
    parse_manifest_v3_with_limits(raw, &crate::manifest_v2::HostLimits::default())
}

pub fn parse_manifest_v3_with_limits(raw: &str, host: &crate::manifest_v2::HostLimits) -> Result<ManifestV3, ManifestError> {
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    if raw.len() > MAX_MANIFEST_V3_BYTES {
        return Err(err(format!("манифест превышает лимит 512 КиБ ({} байт)", raw.len())));
    }
    if raw.trim().is_empty() {
        return Err(err("пустой манифест"));
    }
    let value: Value = serde_json::from_str(raw).map_err(|e| err(format!("некорректный JSON: {e}")))?;
    let object = value.as_object().ok_or_else(|| err("манифест должен быть JSON-объектом"))?;
    if object.get("schema_version").and_then(|v| v.as_u64()) != Some(SCHEMA_VERSION_V3 as u64) {
        return Err(err("schema_version должен быть равен 3"));
    }

    // 1. Forbidden capability/kind names get a security-policy message before
    //    the closed-enum check; unknown fields are reported by serde below.
    if let Some(caps) = object.get("capabilities").and_then(|v| v.as_array()) {
        for cap in caps {
            if let Some(name) = cap.as_str() {
                let lower = name.to_ascii_lowercase();
                let last = lower.rsplit(['.', ':', '/']).next().unwrap_or(&lower);
                if V3_FORBIDDEN_CAPABILITIES.iter().any(|f| lower == *f || last == *f) {
                    return Err(err(format!(
                        "политика безопасности v3: запрещённая capability '{name}' (запрещено: {})",
                        V3_FORBIDDEN_CAPABILITIES.join(", ")
                    )));
                }
            }
        }
    }
    if let Some(kinds) = object.get("kinds").and_then(|v| v.as_array()) {
        for kind in kinds {
            if let Some(name) = kind.as_str() {
                let lower = name.to_ascii_lowercase();
                if lower.split(|c: char| !c.is_ascii_alphanumeric()).any(|p| {
                    matches!(p, "drm" | "torrent" | "p2p" | "exec" | "eval" | "filesystem" | "script" | "scrape" | "extractor")
                }) {
                    return Err(err(format!("политика безопасности v3: запрещённый kind '{name}'")));
                }
            }
        }
    }
    // 2. Lexicon in keys / structural string values (free text is exempt).
    scan_lexicon(&value, "$")?;

    // 3. Strict serde: unknown fields, missing fields and wrong types fail here.
    let manifest: ManifestV3 =
        serde_json::from_value(value.clone()).map_err(|e| err(format!("строгий разбор v3: {e}")))?;

    // 4. Stream-less classes: no stream hints in structural fields.
    if matches!(manifest.source_kind, SourceKind::AvailabilityOnly | SourceKind::OfficialEmbed) {
        scan_stream_hints(&value, "$")?;
    }

    validate_manifest_v3(&manifest, host)?;
    Ok(manifest)
}

/// Validate an already parsed v3 manifest against schema rules and policy.
pub fn validate_manifest_v3(manifest: &ManifestV3, host: &crate::manifest_v2::HostLimits) -> Result<(), ManifestError> {
    if manifest.schema_version != SCHEMA_VERSION_V3 {
        return Err(ManifestError::UnsupportedVersion(manifest.schema_version));
    }
    if let Some(root_schema) = &manifest.root_schema {
        if root_schema.is_empty() || root_schema.len() > 2048 || root_schema.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(err("$schema: некорректный uri-reference"));
        }
    }
    PluginId::new(&manifest.id)?;
    let name_len = manifest.name.trim().chars().count();
    if name_len == 0 || name_len > 120 || manifest.name.chars().any(|c| c.is_control()) {
        return Err(ManifestError::InvalidName(manifest.name.clone()));
    }
    // v3 allows MAJOR 0 (watch-availability is 0.1.0) and prerelease versions.
    crate::manifest_v2::parse_semver(&manifest.version).map_err(|_| ManifestError::InvalidVersion(manifest.version.clone()))?;
    crate::manifest_v2::validate_api_version(&manifest.api_version, HOST_API_MAJOR_V3)?;

    if manifest.kinds.is_empty() {
        return Err(err("kinds[] не может быть пустым"));
    }
    let mut seen_kinds = std::collections::BTreeSet::new();
    for kind in &manifest.kinds {
        if !seen_kinds.insert(*kind) {
            return Err(err(format!("дублирующийся kind '{}'", kind.as_str())));
        }
    }
    let mut seen_caps = std::collections::BTreeSet::new();
    for cap in &manifest.capabilities {
        if !V3_CAPABILITIES.contains(&cap.as_str()) {
            return Err(err(format!("capability '{cap}' отсутствует в закрытом словаре v3")));
        }
        if !seen_caps.insert(cap.as_str()) {
            return Err(err(format!("дублирующаяся capability '{cap}'")));
        }
    }

    let description = manifest.description.to_localized();
    if description.is_empty() {
        return Err(ManifestError::InvalidName("description пуст".into()));
    }
    for side in [description.ru.as_deref(), description.en.as_deref()].into_iter().flatten() {
        if side.trim().is_empty() || side.chars().count() > 4000 || side.chars().any(|c| c.is_control() && c != '\n' && c != '\t') {
            return Err(ManifestError::InvalidName("description: непустая строка до 4000 символов".into()));
        }
    }
    if let Some(author) = &manifest.author {
        let len = author.trim().chars().count();
        if len == 0 || len > 200 || author.chars().any(|c| c.is_control()) {
            return Err(err("author: строка 1..=200 без управляющих символов"));
        }
    }
    if let Some(license) = &manifest.license {
        let len = license.trim().chars().count();
        if len == 0 || len > 200 || license.chars().any(|c| c.is_control()) {
            return Err(err("license: строка 1..=200 без управляющих символов"));
        }
    }
    if let Some(homepage) = &manifest.homepage {
        if !https_url_ok(homepage) {
            return Err(ManifestError::InvalidHomepage);
        }
    }
    if let Some(icon) = &manifest.icon {
        let re = Regex::new(r"^[A-Za-z0-9_./-]+\.(png|svg|webp)$").expect("icon regex");
        if !re.is_match(icon) || icon.contains("..") || icon.starts_with('/') || icon.contains('\\') || icon.len() > 160 {
            return Err(err("icon: относительный путь к .png/.svg/.webp внутри пакета"));
        }
    }

    // Provenance fields.
    let rights_chars = manifest.rights_basis.chars().count();
    if !(12..=2000).contains(&rights_chars) || !manifest.rights_basis.chars().any(|c| c.is_alphabetic()) {
        return Err(err("rights_basis: обязательная строка 12..=2000 символов с текстовым обоснованием"));
    }
    for (label, url) in [("terms_url", &manifest.terms_url), ("takedown_url", &manifest.takedown_url)] {
        if !https_url_ok(url) {
            return Err(err(format!("{label}: требуется https URL без учётных данных, длина <= 2048")));
        }
    }
    if manifest.evidence_urls.as_ref().is_some_and(|v| v.len() > 32) {
        return Err(err("evidence_urls: не более 32 ссылок"));
    }
    let mut seen_urls = std::collections::BTreeSet::new();
    for url in manifest.evidence_urls.iter().flatten() {
        if !https_url_ok(url) {
            return Err(err(format!("evidence_urls: '{url}' — требуется https URL")));
        }
        if !seen_urls.insert(url.as_str()) {
            return Err(err(format!("evidence_urls: дубликат '{url}'")));
        }
    }
    if manifest.comments.as_ref().is_some_and(|c| c.chars().count() > 4000) {
        return Err(err("comments: не длиннее 4000 символов"));
    }
    let region_re = Regex::new(r"^[A-Z]{2}$").expect("region regex");
    let mut seen_regions = std::collections::BTreeSet::new();
    for region in &manifest.region_allowlist {
        if !region_re.is_match(region) {
            return Err(err(format!("region_allowlist: '{region}' — ожидается ISO 3166-1 alpha-2 (A-Z, 2 буквы)")));
        }
        if !seen_regions.insert(region.as_str()) {
            return Err(err(format!("region_allowlist: дубликат '{region}'")));
        }
    }
    if manifest.source_kind != SourceKind::AvailabilityOnly && manifest.region_allowlist.is_empty() {
        return Err(err(format!(
            "region_allowlist: пустой список допустим только для source_kind=availability_only (сейчас {})",
            manifest.source_kind.as_str()
        )));
    }
    validate_reviewed_at(&manifest.reviewed_at)?;
    let reviewer_chars = manifest.reviewed_by.trim().chars().count();
    if !(3..=200).contains(&reviewer_chars) || manifest.reviewed_by.chars().any(|c| c.is_control()) {
        return Err(err("reviewed_by: строка 3..=200 символов"));
    }

    // source_kind policy: kinds/capabilities/runtime.
    let rule = source_kind_rule(manifest.source_kind.as_str()).ok_or_else(|| err("source_kind: неизвестный класс"))?;
    for kind in &manifest.kinds {
        if !rule.allowed_kinds.contains(&kind.as_str()) {
            return Err(err(format!(
                "kind '{}' не разрешён для source_kind={} (допустимо: {})",
                kind.as_str(),
                manifest.source_kind.as_str(),
                rule.allowed_kinds.join(", ")
            )));
        }
    }
    for cap in &manifest.capabilities {
        if !rule.allowed_capabilities.contains(&cap.as_str()) {
            return Err(err(format!(
                "capability '{cap}' не разрешена для source_kind={} (допустимо: {})",
                manifest.source_kind.as_str(),
                rule.allowed_capabilities.join(", ")
            )));
        }
    }

    // entry: optional (absent = declarative); wasm/sidecar are metadata-only.
    let runtime = manifest.runtime();
    if rule.forbidden_runtimes.contains(&runtime.as_str()) {
        return Err(err(format!(
            "runtime '{}' запрещён для source_kind={}",
            runtime.as_str(),
            manifest.source_kind.as_str()
        )));
    }
    if let Some(entry) = &manifest.entry {
        let hex64 = |v: &Option<String>| v.as_deref().is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()));
        let asset_ok = |v: &str| {
            !v.is_empty()
                && v.len() <= 200
                && !v.contains("..")
                && !v.contains('\\')
                && !v.contains(':')
                && !v.starts_with('/')
                && v.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
        };
        match entry.runtime {
            RuntimeV3::Declarative => {
                if entry.module.is_some() || entry.command.is_some() || entry.wit.is_some() {
                    return Err(err("entry: runtime=declarative не допускает module/command/wit"));
                }
                if entry.sha256.as_ref().is_some_and(|sha| !hex64(&Some(sha.clone()))) {
                    return Err(err("entry.sha256: 64 hex-символа"));
                }
            }
            RuntimeV3::Wasm => {
                if !entry.module.as_deref().is_some_and(asset_ok) || !entry.module.as_deref().is_some_and(|m| m.ends_with(".wasm")) {
                    return Err(err("entry: runtime=wasm требует module (относительный путь к .wasm)"));
                }
                if !hex64(&entry.sha256) {
                    return Err(err("entry: runtime=wasm требует sha256 (64 hex-символа)"));
                }
                let wit_ok = Regex::new(r"^kadr:plugin@[0-9]+\.[0-9]+$").expect("wit regex");
                if !entry.wit.as_deref().is_some_and(|w| wit_ok.is_match(w)) {
                    return Err(err("entry: runtime=wasm требует wit вида kadr:plugin@1.0"));
                }
                if entry.command.is_some() {
                    return Err(err("entry: command недопустим для runtime=wasm"));
                }
            }
            RuntimeV3::Sidecar => {
                let Some(command) = &entry.command else {
                    return Err(err("entry: runtime=sidecar требует command (массив 1..=32 аргументов)"));
                };
                if command.is_empty() || command.len() > 32 {
                    return Err(err("entry.command: 1..=32 элементов"));
                }
                for (index, item) in command.iter().enumerate() {
                    if item.is_empty() || item.chars().count() > 200 || item.chars().any(|c| c.is_control()) {
                        return Err(err(format!("entry.command[{index}]: строка 1..=200 без управляющих символов")));
                    }
                }
                if !asset_ok(&command[0]) {
                    return Err(err("entry.command[0]: программа должна лежать внутри пакета (относительный путь)"));
                }
                if entry.module.is_some() || entry.wit.is_some() {
                    return Err(err("entry: module/wit недопустимы для runtime=sidecar"));
                }
                if entry.sha256.as_ref().is_some_and(|sha| !hex64(&Some(sha.clone()))) {
                    return Err(err("entry.sha256: 64 hex-символа"));
                }
            }
        }
    }

    // permissions.network.hosts.
    let network = &manifest.permissions.network;
    let host_re = Regex::new(r"^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$").expect("host regex");
    if network.hosts.len() > 64 {
        return Err(err("permissions.network.hosts: не более 64 хостов"));
    }
    let mut seen_hosts = std::collections::BTreeSet::new();
    for host in &network.hosts {
        if host.len() > 253 || !host_re.is_match(host) {
            return Err(err(format!(
                "permissions.network.hosts: '{host}' — недопустимый шаблон хоста (только точный домен или *.domain в нижнем регистре)"
            )));
        }
        if !seen_hosts.insert(host.as_str()) {
            return Err(err(format!("permissions.network.hosts: дубликат '{host}'")));
        }
    }
    // Class allowlist first (clear message for foreign CDNs), then the generic
    // SSRF / torrent / DRM policy shared with v2.
    match rule.host_mode {
        "allowlist" => {
            for host in &network.hosts {
                let covered = rule.host_allowlist.iter().any(|pattern| {
                    if let Some(suffix) = pattern.strip_prefix("*.") {
                        host.len() > suffix.len() + 1 && host.ends_with(&format!(".{suffix}"))
                    } else {
                        host == pattern
                    }
                });
                if !covered {
                    return Err(err(format!(
                        "политика v3: хост '{host}' не входит в allowlist класса source_kind={} (разрешено: {})",
                        manifest.source_kind.as_str(),
                        rule.host_allowlist.join(", ")
                    )));
                }
            }
        }
        "curated_per_plugin" => {
            // official_api: hosts are curated per plugin in the signed registry
            // entry (`provenance.verified_hosts`). A local package is unsigned,
            // so it is only registered as `community` with self-declared hosts
            // (never `verified`); wildcards/non-public hosts were refused above.
            for host in &network.hosts {
                if host.starts_with("*.") {
                    return Err(err(format!(
                        "политика v3: wildcard-хост '{host}' запрещён для source_kind=official_api (host_mode=curated_per_plugin: только verified_hosts из подписанной записи реестра, без wildcard)"
                    )));
                }
            }
        }
        "user_configured" => {
            if !network.hosts.is_empty() {
                return Err(err(
                    "политика v3: own_server не должен перечислять хосты в манифесте — адрес задаёт пользователь в настройках",
                ));
            }
        }
        _ => {}
    }
    if rule.require_hosts && network.hosts.is_empty() {
        return Err(err(format!(
            "политика v3: source_kind={} требует минимум один хост в permissions.network.hosts",
            manifest.source_kind.as_str()
        )));
    }
    for host in &network.hosts {
        if let Err(reason) = crate::manifest_v2::validate_host(host, crate::manifest_v2::Runtime::Wasm) {
            return Err(err(format!("политика хостов: {reason}")));
        }
    }
    if network.local_network && !rule.allow_local_network {
        return Err(err(format!(
            "политика v3: local_network запрещён для source_kind={}",
            manifest.source_kind.as_str()
        )));
    }

    // permissions.storage / secrets.
    if let Some(quota) = manifest.permissions.storage.quota_kb {
        if quota == 0 || quota > 65536 {
            return Err(err(format!("permissions.storage.quotaKb={quota}: допустимо 1..=65536")));
        }
    }
    if manifest.permissions.secrets.read.len() > 32 {
        return Err(err("permissions.secrets.read: не более 32 ключей"));
    }
    let secret_key_re = Regex::new(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$").expect("secret key regex");
    for key in &manifest.permissions.secrets.read {
        if !secret_key_re.is_match(key) {
            return Err(err(format!("permissions.secrets.read: некорректный ключ '{key}'")));
        }
    }
    if !manifest.permissions.secrets.read.is_empty() && !rule.allow_secrets {
        return Err(err(format!(
            "политика v3: secrets.read не разрешён для source_kind={}",
            manifest.source_kind.as_str()
        )));
    }
    if manifest.source_kind == SourceKind::AvailabilityOnly && manifest.permissions.storage.kv {
        return Err(err("политика v3: availability_only не использует storage.kv"));
    }

    // Contract-specific invariants.
    match manifest.source_kind {
        SourceKind::AvailabilityOnly => {
            if manifest.kinds != [KindV3::Availability] {
                return Err(err("политика v3: availability_only допускает только kinds=[\"availability\"]"));
            }
            if manifest.capabilities != ["availability.query"] {
                return Err(err("политика v3: availability_only допускает только capabilities=[\"availability.query\"]"));
            }
            let desc = manifest.availability.as_ref().ok_or_else(|| {
                err("политика v3: availability_only требует дескриптор availability {dataset, region_source, link_policy, attribution}")
            })?;
            if desc.dataset != "tmdb_watch_providers" {
                return Err(err("availability.dataset: допустимо только \"tmdb_watch_providers\""));
            }
            if desc.region_source != "user_settings" {
                return Err(err("availability.region_source: допустимо только \"user_settings\""));
            }
            if desc.link_policy != "tmdb_watch_page_only" {
                return Err(err("availability.link_policy: допустимо только \"tmdb_watch_page_only\""));
            }
            if desc.attribution.provider != "JustWatch"
                || desc.attribution.via != "TMDB"
                || desc.attribution.label != "Данные о доступности: JustWatch / TMDB"
            {
                return Err(err(
                    "availability.attribution: обязательна атрибуция provider=JustWatch, via=TMDB, label=\"Данные о доступности: JustWatch / TMDB\"",
                ));
            }
        }
        SourceKind::OfficialEmbed => {
            if manifest.kinds != [KindV3::Embed] {
                return Err(err("политика v3: official_embed допускает только kinds=[\"embed\"]"));
            }
            if manifest.capabilities.is_empty() || !manifest.capabilities.iter().any(|c| c == "embed.official") {
                return Err(err("политика v3: official_embed требует capability embed.official"));
            }
            if runtime != RuntimeV3::Declarative {
                return Err(err("политика v3: official_embed — только декларативный embed без wasm/sidecar"));
            }
        }
        SourceKind::OfficialApi | SourceKind::PublicDomain | SourceKind::OwnServer => {}
    }
    if manifest.availability.is_some() && !manifest.kinds.contains(&KindV3::Availability) {
        return Err(err("политика v3: дескриптор availability допустим только при kinds, содержащем \"availability\""));
    }

    // configSchema (v3 profile) + secret-like field names.
    if let Some(schema) = &manifest.config_schema {
        validate_config_schema_v3(schema)?;
        if let Some(props) = schema.get("properties").and_then(|p| p.as_object()) {
            let secret_like = Regex::new(r"(?i)(api_key|apikey|token|secret|password)").expect("secret regex");
            for (name, field) in props {
                if secret_like.is_match(name) {
                    return Err(err(format!(
                        "configSchema.properties.{name}: секретоподобные поля конфигурации запрещены в манифесте (секреты выдаёт хост через secrets.read)"
                    )));
                }
                if field.get("x-kadr-secret").and_then(|v| v.as_bool()) == Some(true) && !rule.allow_secrets {
                    return Err(err(format!(
                        "configSchema.properties.{name}: x-kadr-secret не разрешён для source_kind={}",
                        manifest.source_kind.as_str()
                    )));
                }
            }
        }
    }

    validate_limits_v3(manifest, host)?;
    Ok(())
}

/// Allowed capabilities by kind (kind-level vocabulary from the architecture).
pub fn capabilities_for_kind(kind: &str) -> &'static [&'static str] {
    match kind {
        "source-provider" => &["catalog", "search", "resolve", "stream"],
        "metadata" => &["meta.search", "meta.detail", "meta.images"],
        "subtitles" => &["subs.search", "subs.fetch"],
        "filter" => &["filter.candidate", "filter.track"],
        "integration" => &["events.subscribe", "http.request"],
        "ui-extension" => &["ui.slot"],
        "embed" => &["catalog", "search", "embed.official"],
        "availability" => &["availability.query"],
        _ => &[],
    }
}

/// Introspection view of a parsed v3 manifest: what the UI/engine may ask.
pub fn introspection(manifest: &ManifestV3) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("schemaVersion".into(), Value::from(SCHEMA_VERSION_V3));
    out.insert("runtime".into(), Value::from(manifest.runtime().as_str()));
    out.insert("executionMode".into(), Value::from(manifest.execution_mode()));
    out.insert("sourceKind".into(), Value::from(manifest.source_kind.as_str()));
    out.insert("trust".into(), Value::from(manifest.trust()));
    out.insert(
        "kinds".into(),
        Value::Array(manifest.kinds.iter().map(|k| Value::from(k.as_str())).collect()),
    );
    out.insert(
        "capabilities".into(),
        Value::Array(manifest.capabilities.iter().map(|c| Value::from(c.as_str())).collect()),
    );
    out.insert("prerelease".into(), Value::from(manifest.is_prerelease()));
    out.insert("runtimeDeclared".into(), Value::from(manifest.entry.is_some()));
    out.insert(
        "hosts".into(),
        Value::Array(manifest.permissions.network.hosts.iter().map(|h| Value::from(h.as_str())).collect()),
    );
    out.insert(
        "regions".into(),
        Value::Array(manifest.region_allowlist.iter().map(|r| Value::from(r.as_str())).collect()),
    );
    out.insert(
        "availability".into(),
        manifest.availability.as_ref().and_then(|a| serde_json::to_value(a).ok()).unwrap_or(Value::Null),
    );
    out.insert("secretConfigKeys".into(), Value::Array(manifest.secret_config_keys().into_iter().map(Value::from).collect()));
    out.insert("configKeys".into(), Value::Array(manifest.config_keys().into_iter().map(Value::from).collect()));
    out.insert("configSchema".into(), manifest.config_schema.clone().unwrap_or(Value::Null));
    out.insert("limits".into(), serde_json::to_value(&manifest.limits).unwrap_or(Value::Null));
    let mut caps_by_kind = serde_json::Map::new();
    for kind in &manifest.kinds {
        caps_by_kind.insert(
            kind.as_str().to_string(),
            Value::Array(capabilities_for_kind(kind.as_str()).iter().map(|c| Value::from(*c)).collect()),
        );
    }
    out.insert("capabilitiesByKind".into(), Value::Object(caps_by_kind));
    out
}

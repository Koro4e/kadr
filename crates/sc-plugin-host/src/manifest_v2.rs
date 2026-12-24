//! Strict `kadr.plugin.json` v2 (`schema_version: 2`) contract.
//!
//! v1 manifests stay with `sc_plugins::parse_manifest` unchanged. v2 adds
//! kinds, `apiVersion`, `entry`, `permissions.storage/secrets`,
//! `configSchema` and `limits`. Parsing is strict: unknown fields are errors,
//! and forbidden capability names / JSON keys (`script`, `exec`, `drm`,
//! `torrent`, `p2p`, `filesystem`, `eval`) are hard parse errors.
//!
//! The host only *reads* v2 manifests in this MVP: it never instantiates wasm
//! or sidecar entries, and `x-kadr-secret` is only a masking flag — no secret
//! value is ever read, stored or returned.

use sc_core::{LocalizedText, UrlContext};
use sc_plugins::{Capability, ManifestError, PluginId};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::net::IpAddr;

pub const SCHEMA_VERSION_V2: u32 = 2;
/// Contract MAJOR accepted by this host.
pub const HOST_API_MAJOR: u64 = 1;
pub const HOST_API_VERSION: &str = "1.0";
pub const MAX_MANIFEST_BYTES: usize = 512 * 1024;

/// Capability names that must never appear in a manifest (hard parse error).
pub const FORBIDDEN_CAPABILITIES: &[&str] = &[
    "script",
    "exec",
    "drm",
    "torrent",
    "p2p",
    "filesystem",
    "eval",
];
/// JSON keys that must never appear in a manifest (hard parse error).
const FORBIDDEN_KEYS: &[&str] = &["script", "exec", "eval", "filesystem", "drm", "torrent", "p2p"];
/// Well-known torrent trackers / clients and DRM vendors blocked in host
/// allowlists regardless of runtime. A curated denylist: exact hosts or
/// subdomains of the listed suffixes.
const BLOCKED_HOST_SUFFIXES: &[&str] = &[
    "torrent", "torrents", "torrentz", "torrentz2", "torrentgalaxy", "torrentproject", "1337x",
    "yts", "yts.mx", "yts.lt", "rarbg", "thepiratebay", "thepiratebay.org", "piratebay", "nyaa",
    "nyaa.si", "rutracker", "rutracker.org", "rutracker.net", "nnmclub", "nnm-club", "kinozal",
    "kinozal.tv", "kickasstorrents", "katcr", "limetorrents", "torlock", "zooqle", "bitsearch",
    "solidtorrents", "magnetdl", "eztv", "eztvx", "bt4g", "x1337x", "btdig", "libtorrent",
    "utorrent", "qbittorrent", "transmissionbt", "widevine", "widevine.com", "playready",
    "playready.com", "fairplay", "fairplay.com", "verimatrix", "irdeto", "clearkey",
];
/// Names that are local / private by definition and never allowed as hosts.
const LOCAL_SUFFIXES: &[&str] = &[
    "localhost",
    "localdomain",
    "local",
    "internal",
    "intranet",
    "lan",
    "home",
    "home.arpa",
    "arpa",
    "in-addr.arpa",
    "ip6.arpa",
    "onion",
    "i2p",
    "corp",
    "private",
    "test",
    "invalid",
    "example",
];

/// Host ceilings for `limits` (§6 of docs/plugins-architecture.md).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostLimits {
    pub max_timeout_ms: u32,
    pub max_memory_mb: u32,
    pub max_requests: u32,
    pub max_storage_quota_kb: u64,
}

impl Default for HostLimits {
    fn default() -> Self {
        Self {
            max_timeout_ms: 8_000,
            max_memory_mb: 128,
            max_requests: 30,
            max_storage_quota_kb: 64 * 1024,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Runtime {
    Declarative,
    Wasm,
    Sidecar,
}

impl Runtime {
    pub fn as_str(&self) -> &'static str {
        match self {
            Runtime::Declarative => "declarative",
            Runtime::Wasm => "wasm",
            Runtime::Sidecar => "sidecar",
        }
    }
}

/// Plugin purpose (`kinds[]`). Closed set from the architecture doc.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    SourceProvider,
    Metadata,
    Subtitles,
    Filter,
    Integration,
    UiExtension,
    /// v3: официальный встроенный плеер правообладателя (embed.official).
    Embed,
    /// v3: только сведения «где официально доступно» (availability.query).
    Availability,
}

impl Kind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Kind::SourceProvider => "source-provider",
            Kind::Metadata => "metadata",
            Kind::Subtitles => "subtitles",
            Kind::Filter => "filter",
            Kind::Integration => "integration",
            Kind::UiExtension => "ui-extension",
            Kind::Embed => "embed",
            Kind::Availability => "availability",
        }
    }
}

/// Description may be a plain string or `{ru, en}` in v2.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LocalizedOrText {
    Text(String),
    Localized(LocalizedText),
}

impl LocalizedOrText {
    pub fn to_localized(&self) -> LocalizedText {
        match self {
            LocalizedOrText::Text(text) => LocalizedText::en_only(text.clone()),
            LocalizedOrText::Localized(text) => text.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub runtime: Runtime,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wit: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NetworkV2 {
    #[serde(default)]
    pub hosts: Vec<String>,
    #[serde(default)]
    pub local_network: bool,
}

impl Default for NetworkV2 {
    fn default() -> Self {
        Self {
            hosts: Vec::new(),
            local_network: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoragePermission {
    #[serde(default)]
    pub kv: bool,
    #[serde(default, rename = "quotaKb", skip_serializing_if = "Option::is_none")]
    pub quota_kb: Option<u64>,
}

impl Default for StoragePermission {
    fn default() -> Self {
        Self {
            kv: false,
            quota_kb: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecretsPermission {
    /// Config keys the plugin would be allowed to read (masked flag only; the
    /// MVP stores no secrets).
    #[serde(default)]
    pub read: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionsV2 {
    #[serde(default)]
    pub network: NetworkV2,
    #[serde(default)]
    pub storage: StoragePermission,
    #[serde(default)]
    pub secrets: SecretsPermission,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limits {
    #[serde(default, rename = "timeoutMs", skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u32>,
    #[serde(default, rename = "maxMemoryMb", skip_serializing_if = "Option::is_none")]
    pub max_memory_mb: Option<u32>,
    #[serde(default, rename = "maxRequests", skip_serializing_if = "Option::is_none")]
    pub max_requests: Option<u32>,
}

/// Strict v2 manifest root.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManifestV2 {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(rename = "apiVersion")]
    pub api_version: String,
    pub kinds: Vec<Kind>,
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub permissions: PermissionsV2,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<Entry>,
    #[serde(default, rename = "configSchema", skip_serializing_if = "Option::is_none")]
    pub config_schema: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<LocalizedOrText>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<Limits>,
}

impl ManifestV2 {
    pub fn runtime(&self) -> Runtime {
        self.entry
            .as_ref()
            .map(|entry| entry.runtime)
            .unwrap_or(Runtime::Declarative)
    }

    pub fn description_text(&self) -> Option<LocalizedText> {
        self.description.as_ref().map(LocalizedOrText::to_localized)
    }

    /// Config keys marked `x-kadr-secret: true` in `configSchema` (masking only).
    pub fn secret_config_keys(&self) -> Vec<String> {
        let mut keys = Vec::new();
        if let Some(schema) = &self.config_schema {
            collect_secret_keys(schema, &mut keys);
        }
        keys.sort();
        keys.dedup();
        keys
    }
}

fn collect_secret_keys(schema: &serde_json::Value, out: &mut Vec<String>) {
    let Some(object) = schema.as_object() else {
        return;
    };
    if object.get("x-kadr-secret").and_then(|v| v.as_bool()) == Some(true) {
        if let Some(key) = object.get("x-kadr-config-key").and_then(|v| v.as_str()) {
            out.push(key.to_string());
        }
    }
    if let Some(props) = object.get("properties").and_then(|v| v.as_object()) {
        for (key, node) in props {
            if node.get("x-kadr-secret").and_then(|v| v.as_bool()) == Some(true) {
                out.push(key.clone());
            }
            collect_secret_keys(node, out);
        }
    }
}

/// Strict semver 2.0.0 core: `MAJOR.MINOR.PATCH[-pre][+build]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Semver {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

fn numeric_ident(s: &str, what: &str) -> Result<u64, String> {
    if s.is_empty() {
        return Err(format!("semver: пустой {what}"));
    }
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("semver: {what} '{s}' должен быть числом"));
    }
    if s.len() > 1 && s.starts_with('0') {
        return Err(format!("semver: {what} '{s}' не может начинаться с нуля"));
    }
    if s.len() > 9 {
        return Err(format!("semver: {what} '{s}' слишком велик"));
    }
    s.parse::<u64>().map_err(|_| format!("semver: {what} '{s}' слишком велик"))
}

/// Parse a strict semver (no leading zeros, no empty identifiers, only
/// `[0-9A-Za-z-]` in pre-release/build).
pub fn parse_semver(version: &str) -> Result<Semver, String> {
    if version.is_empty() || version.len() > 64 {
        return Err("semver: пустая или слишком длинная версия".into());
    }
    let (rest, build) = match version.split_once('+') {
        Some((rest, build)) => (rest, Some(build)),
        None => (version, None),
    };
    if let Some(build) = build {
        if build.contains('+') {
            return Err("semver: повторный '+'".into());
        }
        for ident in build.split('.') {
            if ident.is_empty()
                || !ident.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err(format!("semver: недопустимый build-идентификатор '{ident}'"));
            }
            if ident.len() > 1 && ident.bytes().all(|b| b.is_ascii_digit()) && ident.starts_with('0') {
                return Err(format!("semver: числовой build-идентификатор '{ident}' с ведущим нулём"));
            }
        }
    }
    let (core, pre) = match rest.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (rest, None),
    };
    if let Some(pre) = pre {
        for ident in pre.split('.') {
            if ident.is_empty()
                || !ident.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err(format!("semver: недопустимый pre-release идентификатор '{ident}'"));
            }
            if ident.bytes().all(|b| b.is_ascii_digit()) && ident.len() > 1 && ident.starts_with('0') {
                return Err(format!("semver: числовой pre-release '{ident}' с ведущим нулём"));
            }
        }
    }
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 {
        return Err(format!("semver: ожидается MAJOR.MINOR.PATCH, получено '{version}'"));
    }
    let major = numeric_ident(parts[0], "major")?;
    let minor = numeric_ident(parts[1], "minor")?;
    let patch = numeric_ident(parts[2], "patch")?;
    Ok(Semver { major, minor, patch })
}

/// Validate plugin `version`: strict semver with MAJOR >= 1.
pub fn validate_plugin_version(version: &str) -> Result<Semver, ManifestError> {
    let semver = parse_semver(version).map_err(|_| ManifestError::InvalidVersion(version.into()))?;
    if semver.major < 1 {
        return Err(ManifestError::InvalidVersion(format!(
            "{version} (MAJOR должен быть >= 1)"
        )));
    }
    Ok(semver)
}

/// Validate plugin `apiVersion` (`MAJOR.MINOR`): MAJOR must equal the host's.
pub fn validate_api_version(api_version: &str, host_major: u64) -> Result<(u64, u64), ManifestError> {
    let bad = || ManifestError::Json(format!("apiVersion '{api_version}': ожидается MAJOR.MINOR"));
    if api_version.len() > 16 || api_version.matches('.').count() != 1 {
        return Err(bad());
    }
    let (maj, min) = api_version.split_once('.').ok_or_else(bad)?;
    let major = numeric_ident(maj, "apiVersion.MAJOR").map_err(|_| bad())?;
    let minor = numeric_ident(min, "apiVersion.MINOR").map_err(|_| bad())?;
    if major != host_major {
        return Err(ManifestError::Json(format!(
            "apiVersion '{api_version}' несовместим с хостом (поддерживается {host_major}.x)"
        )));
    }
    Ok((major, minor))
}

/// Runtime-independent host allowlist entry check. Returns a Russian error
/// reason on rejection.
pub fn validate_host(host: &str, runtime: Runtime) -> Result<(), String> {
    if host.is_empty() || host.len() > 253 {
        return Err(format!("хост '{host}': пустой или длиннее 253 символов"));
    }
    if host.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("хост '{host}': содержит пробел/управляющий символ"));
    }
    if host.contains("://")
        || host.contains('/')
        || host.contains('?')
        || host.contains('#')
        || host.contains('@')
        || host.contains(':')
        || host.contains('[')
        || host.contains(']')
    {
        return Err(format!(
            "хост '{host}': схемы, порты, пути и учётные данные запрещены"
        ));
    }
    if host != host.to_ascii_lowercase() {
        return Err(format!("хост '{host}': должен быть в нижнем регистре"));
    }
    let (wildcard, base) = match host.strip_prefix("*.") {
        Some(rest) => (true, rest),
        None => (false, host),
    };
    if wildcard {
        if runtime == Runtime::Declarative {
            return Err(format!(
                "хост '{host}': wildcard '*.domain' запрещён для декларативных плагинов"
            ));
        }
        if base.contains('*') {
            return Err(format!("хост '{host}': недопустимый wildcard"));
        }
    } else if host.contains('*') {
        return Err(format!("хост '{host}': wildcard допустим только как '*.domain'"));
    }
    if base.starts_with('.') || base.ends_with('.') || base.contains("..") {
        return Err(format!("хост '{host}': некорректные точки"));
    }
    // IP literals (IPv4 dotted, IPv6 in any form, integer/hex/octal forms).
    //
    // Exception: an explicit loopback literal (`127.0.0.1` / `::1`). A manifest
    // that names it is declaring a local companion service the user runs on the
    // same machine (resolver, stream proxy) — the documented `own_server` shape.
    // Everything else about loopback stays gated at request time by
    // `Policy::dev_loopback`.
    let looks_numeric = |label: &str| {
        label.bytes().all(|b| b.is_ascii_digit())
            || label.starts_with("0x")
            || (label.starts_with('0') && label.len() > 1 && label.bytes().all(|b| (b'0'..=b'7').contains(&b)))
    };
    let labels: Vec<&str> = base.split('.').collect();
    let is_loopback_literal = base == "127.0.0.1" || base == "::1";
    if !is_loopback_literal && (base.parse::<IpAddr>().is_ok() || labels.iter().all(|l| looks_numeric(l))) {
        return Err(format!("хост '{host}': IP-адрес запрещён"));
    }
    if is_loopback_literal {
        return Ok(());
    }
    if labels.len() < 2 {
        return Err(format!(
            "хост '{host}': односоставные/локальные имена запрещены, нужен публичный домен"
        ));
    }
    for label in &labels {
        if label.is_empty() || label.len() > 63 {
            return Err(format!("хост '{host}': метка домена длиной 1..=63"));
        }
        if label.starts_with('-') || label.ends_with('-') {
            return Err(format!("хост '{host}': метка не может начинаться/заканчиваться на '-'"));
        }
        if !label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(format!("хост '{host}': недопустимый символ в домене"));
        }
    }
    let tld = *labels.last().unwrap_or(&"");
    if !tld.bytes().all(|b| b.is_ascii_lowercase()) || tld.len() < 2 {
        return Err(format!("хост '{host}': TLD должен быть буквенным (не IP/числовой)"));
    }
    for suffix in LOCAL_SUFFIXES {
        if base == *suffix || base.ends_with(&format!(".{suffix}")) {
            return Err(format!("хост '{host}': локальные/служебные адреса запрещены"));
        }
    }
    for suffix in BLOCKED_HOST_SUFFIXES {
        if base == *suffix || base.ends_with(&format!(".{suffix}")) {
            return Err(format!(
                "хост '{host}': запрещён политикой (торрент/P2P/DRM-ресурсы)"
            ));
        }
    }
    Ok(())
}

/// Names of forbidden JSON keys/capabilities found anywhere in the raw JSON.
fn find_forbidden(value: &serde_json::Value, path: &str, out: &mut Vec<String>) {
    match value {
        serde_json::Value::Object(map) => {
            for (key, child) in map {
                let lower = key.to_ascii_lowercase();
                let tokens: Vec<&str> = lower.split(|c: char| !c.is_ascii_alphanumeric()).collect();
                if FORBIDDEN_KEYS.iter().any(|f| tokens.contains(f)) {
                    out.push(format!("запрещённое поле '{path}.{key}'"));
                }
                if key == "capabilities" || key.ends_with("Capabilities") {
                    if let Some(list) = child.as_array() {
                        for item in list {
                            if let Some(cap) = item.as_str() {
                                if is_forbidden_capability(cap) {
                                    out.push(format!("запрещённая capability '{cap}'"));
                                }
                            }
                        }
                    }
                }
                find_forbidden(child, &format!("{path}.{key}"), out);
            }
        }
        serde_json::Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                find_forbidden(item, &format!("{path}[{index}]"), out);
            }
        }
        serde_json::Value::String(text) => {
            let lower = text.trim().to_ascii_lowercase();
            if lower.starts_with("magnet:") || lower.starts_with("torrent:") {
                out.push(format!("запрещённая схема URL в '{path}'"));
            }
        }
        _ => {}
    }
}

pub fn is_forbidden_capability(cap: &str) -> bool {
    let lower = cap.trim().to_ascii_lowercase();
    let last = lower.rsplit(['.', ':', '/']).next().unwrap_or(&lower);
    FORBIDDEN_CAPABILITIES
        .iter()
        .any(|f| lower == *f || last == *f)
}

fn scan_forbidden(raw: &str) -> Result<(), ManifestError> {
    let value: serde_json::Value = serde_json::from_str(raw)
        .map_err(|e| ManifestError::Json(format!("некорректный JSON: {e}")))?;
    let mut found = Vec::new();
    find_forbidden(&value, "$", &mut found);
    if let Some(first) = found.first() {
        return Err(ManifestError::Json(format!(
            "политика безопасности: {first} (запрещено: {})",
            FORBIDDEN_CAPABILITIES.join(", ")
        )));
    }
    Ok(())
}

const CONFIG_SCHEMA_KEYWORDS: &[&str] = &[
    "type",
    "properties",
    "required",
    "enum",
    "default",
    "description",
    "format",
    "minimum",
    "maximum",
    "pattern",
    "x-kadr-secret",
];
const CONFIG_SCHEMA_TYPES: &[&str] = &["object", "string", "number", "integer", "boolean", "array"];

fn validate_config_schema(schema: &serde_json::Value) -> Result<(), ManifestError> {
    let bad = |msg: String| ManifestError::Json(format!("configSchema: {msg}"));
    fn check(
        node: &serde_json::Value,
        depth: usize,
        required_props: Option<&serde_json::Map<String, serde_json::Value>>,
    ) -> Result<(), ManifestError> {
        let bad = |msg: String| ManifestError::Json(format!("configSchema: {msg}"));
        if depth > 8 {
            return Err(bad("слишком глубокая вложенность (max 8)".into()));
        }
        let object = node
            .as_object()
            .ok_or_else(|| bad("узел схемы должен быть объектом".into()))?;
        for key in object.keys() {
            if !CONFIG_SCHEMA_KEYWORDS.contains(&key.as_str()) {
                return Err(bad(format!(
                    "недопустимый ключ '{key}' (whitelist: {})",
                    CONFIG_SCHEMA_KEYWORDS.join(", ")
                )));
            }
        }
        let ty = object
            .get("type")
            .and_then(|v| v.as_str())
            .ok_or_else(|| bad("обязателен 'type'".into()))?;
        if !CONFIG_SCHEMA_TYPES.contains(&ty) {
            return Err(bad(format!("недопустимый type '{ty}'")));
        }
        if let Some(desc) = object.get("description") {
            if !desc.is_string() || desc.as_str().unwrap_or("").len() > 500 {
                return Err(bad("description должен быть строкой <= 500".into()));
            }
        }
        if let Some(format) = object.get("format") {
            let allowed = ["uri", "email", "date-time", "hostname", "ipv4", "uuid", "password"];
            if !format.as_str().is_some_and(|f| allowed.contains(&f)) {
                return Err(bad(format!("недопустимый format '{format}'")));
            }
        }
        if let Some(secret) = object.get("x-kadr-secret") {
            if !secret.is_boolean() {
                return Err(bad("x-kadr-secret должен быть boolean".into()));
            }
        }
        if let Some(enumeration) = object.get("enum") {
            let list = enumeration
                .as_array()
                .ok_or_else(|| bad("enum должен быть массивом".into()))?;
            if list.is_empty() || list.len() > 64 || list.iter().any(|v| v.is_object() || v.is_array()) {
                return Err(bad("enum: 1..=64 скалярных значений".into()));
            }
        }
        for bound in ["minimum", "maximum"] {
            if let Some(value) = object.get(bound) {
                if !value.is_number() {
                    return Err(bad(format!("{bound} должен быть числом")));
                }
            }
        }
        if let (Some(min), Some(max)) = (
            object.get("minimum").and_then(|v| v.as_f64()),
            object.get("maximum").and_then(|v| v.as_f64()),
        ) {
            if min > max {
                return Err(bad("minimum > maximum".into()));
            }
        }
        if let Some(pattern) = object.get("pattern") {
            let pattern = pattern
                .as_str()
                .ok_or_else(|| bad("pattern должен быть строкой".into()))?;
            if pattern.len() > 200 {
                return Err(bad("pattern длиннее 200 символов".into()));
            }
            regex::Regex::new(pattern).map_err(|e| bad(format!("некорректный pattern: {e}")))?;
        }
        if ty == "object" {
            let props = object
                .get("properties")
                .map(|p| p.as_object().ok_or_else(|| bad("properties должен быть объектом".into())))
                .transpose()?
                .ok_or_else(|| bad("object без properties недопустим".into()))?;
            if props.len() > 64 {
                return Err(bad("слишком много свойств (max 64)".into()));
            }
            for (name, child) in props {
                if name.is_empty()
                    || name.len() > 64
                    || !name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
                {
                    return Err(bad(format!("недопустимое имя свойства '{name}'")));
                }
                check(child, depth + 1, Some(props))?;
            }
            if let Some(required) = object.get("required") {
                let list = required
                    .as_array()
                    .ok_or_else(|| bad("required должен быть массивом".into()))?;
                for item in list {
                    let name = item
                        .as_str()
                        .ok_or_else(|| bad("required: имена должны быть строками".into()))?;
                    if !props.contains_key(name) {
                        return Err(bad(format!("required ссылается на неизвестное свойство '{name}'")));
                    }
                }
            }
        } else if object.contains_key("properties") || object.contains_key("required") {
            return Err(bad("properties/required допустимы только у type=object".into()));
        }
        let _ = required_props;
        Ok(())
    }
    let root = schema
        .as_object()
        .ok_or_else(|| bad("корень должен быть объектом".into()))?;
    if root.get("type").and_then(|v| v.as_str()) != Some("object") {
        return Err(bad("корень должен иметь type=object".into()));
    }
    check(schema, 0, None)
}

fn is_hex_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validate_relative_asset(name: &str, what: &str) -> Result<(), ManifestError> {
    let ok = !name.is_empty()
        && name.len() <= 120
        && !name.starts_with('.')
        && !name.contains("..")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains(':')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    if !ok {
        return Err(ManifestError::Json(format!(
            "{what} '{name}': допускается только относительное имя файла в пакете"
        )));
    }
    Ok(())
}

/// Strict v2 parse + validation. BOM and surrounding whitespace are tolerated;
/// everything else follows `deny_unknown_fields`.
pub fn parse_manifest_v2(raw: &str) -> Result<ManifestV2, ManifestError> {
    parse_manifest_v2_with_limits(raw, &HostLimits::default())
}

pub fn parse_manifest_v2_with_limits(raw: &str, host: &HostLimits) -> Result<ManifestV2, ManifestError> {
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    if raw.len() > MAX_MANIFEST_BYTES {
        return Err(ManifestError::Json(format!(
            "манифест превышает лимит 512 КиБ ({} байт)",
            raw.len()
        )));
    }
    if raw.trim().is_empty() {
        return Err(ManifestError::Json("пустой манифест".into()));
    }
    scan_forbidden(raw)?;
    let manifest: ManifestV2 = serde_json::from_str(raw)
        .map_err(|e| ManifestError::Json(format!("строгий разбор v2: {e}")))?;
    validate_manifest_v2(&manifest, host)?;
    Ok(manifest)
}

/// Validate an already parsed v2 manifest against host policy and ceilings.
pub fn validate_manifest_v2(manifest: &ManifestV2, host: &HostLimits) -> Result<(), ManifestError> {
    let bad = |msg: String| ManifestError::Json(msg);
    if manifest.schema_version != SCHEMA_VERSION_V2 {
        return Err(ManifestError::UnsupportedVersion(manifest.schema_version));
    }
    PluginId::new(&manifest.id)?;
    let name = manifest.name.trim();
    if name.is_empty() || name.len() > 120 || name.chars().any(|c| c.is_control()) {
        return Err(ManifestError::InvalidName(manifest.name.clone()));
    }
    validate_plugin_version(&manifest.version)?;
    validate_api_version(&manifest.api_version, HOST_API_MAJOR)?;

    if manifest.kinds.is_empty() {
        return Err(bad("kinds[] не может быть пустым".into()));
    }
    let mut seen_kinds = std::collections::BTreeSet::new();
    for kind in &manifest.kinds {
        if !seen_kinds.insert(*kind) {
            return Err(bad(format!("дублирующийся kind '{}'", kind.as_str())));
        }
    }

    if manifest.capabilities.is_empty() {
        return Err(bad("capabilities[] не может быть пустым".into()));
    }
    let mut seen_caps = std::collections::BTreeSet::new();
    for cap in &manifest.capabilities {
        if is_forbidden_capability(cap) {
            return Err(bad(format!(
                "политика безопасности: запрещённая capability '{cap}'"
            )));
        }
        let valid = !cap.is_empty()
            && cap.len() <= 48
            && cap
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-' | b':'));
        if !valid {
            return Err(bad(format!("некорректное имя capability '{cap}'")));
        }
        if !seen_caps.insert(cap.as_str()) {
            return Err(bad(format!("дублирующаяся capability '{cap}'")));
        }
    }
    // Capabilities must belong to what the declared kinds can do. Kinds that
    // exist in the contract but have no host support yet are still checked
    // for shape only; source-provider uses the closed v1 vocabulary.
    if manifest.kinds.contains(&Kind::SourceProvider) && manifest.kinds.len() == 1 {
        let allowed = ["catalog", "search", "resolve", "stream"];
        for cap in &manifest.capabilities {
            if !allowed.contains(&cap.as_str()) {
                return Err(bad(format!(
                    "capability '{cap}' не входит в набор kind 'source-provider' ({})",
                    allowed.join(", ")
                )));
            }
        }
    }

    let runtime = manifest.runtime();
    if let Some(entry) = &manifest.entry {
        match entry.runtime {
            Runtime::Wasm => {
                let sha = entry.sha256.as_deref().unwrap_or("");
                if !is_hex_sha256(sha) {
                    return Err(bad("entry.sha256 для runtime=wasm обязателен: 64 hex-символа".into()));
                }
                if let Some(module) = &entry.module {
                    validate_relative_asset(module, "entry.module")?;
                    if !module.ends_with(".wasm") {
                        return Err(bad("entry.module должен оканчиваться на .wasm".into()));
                    }
                }
                if entry.command.is_some() {
                    return Err(bad("entry.command недопустим для runtime=wasm".into()));
                }
            }
            Runtime::Sidecar => {
                let sha = entry.sha256.as_deref().unwrap_or("");
                if !is_hex_sha256(sha) {
                    return Err(bad("entry.sha256 для runtime=sidecar обязателен: 64 hex-символа".into()));
                }
                let command = entry.command.as_deref().unwrap_or("");
                validate_relative_asset(command, "entry.command")?;
                if entry.module.is_some() {
                    return Err(bad("entry.module недопустим для runtime=sidecar".into()));
                }
            }
            Runtime::Declarative => {
                if entry.module.is_some() || entry.command.is_some() {
                    return Err(bad(
                        "runtime=declarative не может иметь entry.module/entry.command".into(),
                    ));
                }
                if let Some(sha) = &entry.sha256 {
                    if !is_hex_sha256(sha) {
                        return Err(bad("entry.sha256: 64 hex-символа".into()));
                    }
                }
            }
        }
        if let Some(wit) = &entry.wit {
            if wit.is_empty() || wit.len() > 64 || wit.chars().any(|c| c.is_control() || c.is_whitespace()) {
                return Err(bad("entry.wit: некорректная строка".into()));
            }
        }
    }

    // permissions.network.hosts — host allowlist validation.
    let mut seen_hosts = std::collections::BTreeSet::new();
    for host in &manifest.permissions.network.hosts {
        validate_host(host, runtime).map_err(|reason| ManifestError::Json(format!("политика хостов: {reason}")))?;
        if !seen_hosts.insert(host.as_str()) {
            return Err(ManifestError::InvalidPermissionHost(format!("{host} (дубликат)")));
        }
    }
    if manifest.permissions.network.hosts.len() > 64 {
        return Err(bad("permissions.network.hosts: не более 64 хостов".into()));
    }
    if let Some(quota) = manifest.permissions.storage.quota_kb {
        if quota == 0 || quota > host.max_storage_quota_kb {
            return Err(bad(format!(
                "permissions.storage.quotaKb={quota} вне диапазона 1..={}",
                host.max_storage_quota_kb
            )));
        }
    }
    if manifest.permissions.secrets.read.len() > 32 {
        return Err(bad("permissions.secrets.read: не более 32 ключей".into()));
    }
    for key in &manifest.permissions.secrets.read {
        let valid = !key.is_empty()
            && key.len() <= 64
            && key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'));
        if !valid {
            return Err(bad(format!("permissions.secrets.read: некорректный ключ '{key}'")));
        }
    }

    if let Some(schema) = &manifest.config_schema {
        validate_config_schema(schema)?;
    }

    if let Some(description) = &manifest.description {
        let text = description.to_localized();
        if text.is_empty() || text.ru.as_deref().is_some_and(|s| s.chars().any(|c| c.is_control()))
            || text.en.as_deref().is_some_and(|s| s.chars().any(|c| c.is_control()))
        {
            return Err(ManifestError::InvalidName("description пуст или содержит управляющие символы".into()));
        }
        if text.ru.as_deref().is_some_and(|s| s.len() > 2000) || text.en.as_deref().is_some_and(|s| s.len() > 2000) {
            return Err(ManifestError::InvalidName("description длиннее 2000 символов".into()));
        }
    }

    if let Some(homepage) = &manifest.homepage {
        let url = sc_core::validate_url(homepage, UrlContext::HostNetwork)
            .map_err(|_| ManifestError::InvalidHomepage)?;
        if url.scheme() != "https" || url.fragment().is_some() {
            return Err(ManifestError::InvalidHomepage);
        }
    }
    if let Some(icon) = &manifest.icon {
        validate_relative_asset(icon, "icon")?;
    }
    if let Some(license) = &manifest.license {
        let trimmed = license.trim();
        if trimmed.is_empty() || trimmed.len() > 64 || trimmed.chars().any(|c| c.is_control()) {
            return Err(bad("license: строка 1..=64 без управляющих символов".into()));
        }
    }
    if let Some(limits) = &manifest.limits {
        if let Some(timeout) = limits.timeout_ms {
            if timeout == 0 || timeout > host.max_timeout_ms {
                return Err(bad(format!(
                    "limits.timeoutMs={timeout} превышает потолок хоста {} мс",
                    host.max_timeout_ms
                )));
            }
        }
        if let Some(memory) = limits.max_memory_mb {
            if memory == 0 || memory > host.max_memory_mb {
                return Err(bad(format!(
                    "limits.maxMemoryMb={memory} превышает потолок хоста {} МБ",
                    host.max_memory_mb
                )));
            }
        }
        if let Some(requests) = limits.max_requests {
            if requests == 0 || requests > host.max_requests {
                return Err(bad(format!(
                    "limits.maxRequests={requests} превышает потолок хоста {}",
                    host.max_requests
                )));
            }
        }
    }
    Ok(())
}

/// Capabilities of a v1 manifest mapped to the v2 vocabulary.
pub fn v1_capabilities(v1: &sc_plugins::Manifest) -> Vec<String> {
    v1.capabilities
        .iter()
        .map(|cap| match cap {
            Capability::Catalog => "catalog",
            Capability::Search => "search",
            Capability::Stream => "stream",
        })
        .map(str::to_string)
        .collect()
}

/// BTreeMap is re-exported for callers building `url_select` values.
pub type SelectMap = BTreeMap<String, Vec<String>>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_is_strict() {
        assert!(parse_semver("1.0.0").is_ok());
        assert!(parse_semver("2.3.4-rc.1+build.5").is_ok());
        for bad in ["1.0", "01.0.0", "1.0.0.0", "1.0.0-", "1.0.0-a..b", "v1.0.0", "1.0.x", "", "1.0.0+", "1.0.0-01", "1.0.0+a+b"] {
            assert!(parse_semver(bad).is_err(), "должно быть ошибкой: {bad}");
        }
        assert!(validate_plugin_version("0.3.0").is_err());
        assert!(validate_plugin_version("1.0.0").is_ok());
    }

    #[test]
    fn api_version_requires_supported_major() {
        assert_eq!(validate_api_version("1.0", 1).unwrap(), (1, 0));
        assert_eq!(validate_api_version("1.7", 1).unwrap(), (1, 7));
        for bad in ["2.0", "0.9", "1", "1.0.0", "1.x", "1.01", ""] {
            assert!(validate_api_version(bad, 1).is_err(), "{bad}");
        }
    }

    #[test]
    fn hosts_public_only_and_wildcards_only_for_code_runtimes() {
        assert!(validate_host("archive.org", Runtime::Declarative).is_ok());
        assert!(validate_host("api.archive.org", Runtime::Declarative).is_ok());
        assert!(validate_host("*.archive.org", Runtime::Wasm).is_ok());
        assert!(validate_host("*.archive.org", Runtime::Declarative).is_err());
        for bad in [
            "*", "*.org", "*.*.archive.org", "archive.*", "*.localhost", "localhost",
            "10.0.0.5", "192.168.1.10", "169.254.169.254", "0.0.0.0", "2130706433", "0x7f000001", "0177.0.0.1",
            "[::1]", "::1", "fe80::1", "fd00::1", "example.local", "printer.lan", "router", "intranet.corp",
            "foo.internal", "Archive.org", "https://archive.org", "archive.org:443", "user@archive.org", "archive.org/path",
            "archive.org.", ".archive.org", "a..archive.org", "*.example.local", "example.invalid",
        ] {
            assert!(validate_host(bad, Runtime::Wasm).is_err(), "хост должен быть отклонён: {bad}");
        }
        // Явный loopback-литерал — разрешённое исключение: так манифест
        // объявляет локальный сервис пользователя (резолвер/прокси). Все
        // прочие IP-литералы остаются запрещёнными (см. цикл выше).
        assert!(validate_host("127.0.0.1", Runtime::Declarative).is_ok());
        assert!(validate_host("127.0.0.1", Runtime::Wasm).is_ok());
        assert!(validate_host("127.0.0.2", Runtime::Declarative).is_err());
        for bad in ["tracker.torrent", "thepiratebay.org", "nyaa.si", "rutracker.org", "widevine.com", "foo.playready.com"] {
            assert!(validate_host(bad, Runtime::Declarative).is_err(), "{bad}");
        }
    }
}

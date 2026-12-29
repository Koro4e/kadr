use crate::manifest::{ActionSpec, Capability, Manifest, RequestSpec};
use sc_core::policy::{sanitize_headers, validate_url, UrlContext};
use serde::Serialize;
use std::collections::BTreeSet;
use std::fmt;
use std::str::FromStr;
use thiserror::Error;

pub const PLUGIN_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PluginId(String);

impl PluginId {
    pub fn new(value: &str) -> Result<Self, ManifestError> {
        let valid_chars = value.chars().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-' || c == '_'
        });
        let starts_ok = value
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
        // At least three dot-separated segments, e.g. "archive.public_domain.video".
        let segments = value.split('.').count();
        if !valid_chars || !starts_ok || !(3..=6).contains(&segments) || value.len() > 80 {
            return Err(ManifestError::InvalidId(value.to_string()));
        }
        if value.split('.').any(|s| s.is_empty() || s.len() > 32) {
            return Err(ManifestError::InvalidId(value.to_string()));
        }
        Ok(Self(value.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for PluginId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl FromStr for PluginId {
    type Err = ManifestError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::new(s)
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ManifestError {
    #[error("manifest is not valid JSON: {0}")]
    Json(String),
    #[error("unsupported plugin schema_version {0}; this host speaks version 1")]
    UnsupportedVersion(u32),
    #[error("invalid plugin id '{0}': need 3..=6 dot-separated lowercase segments")]
    InvalidId(String),
    #[error("invalid plugin name: {0}")]
    InvalidName(String),
    #[error("invalid plugin version '{0}': expected MAJOR.MINOR.PATCH")]
    InvalidVersion(String),
    #[error("invalid homepage: must be https and contain no credentials")]
    InvalidHomepage,
    #[error("plugin declares no capabilities")]
    NoCapabilities,
    #[error("duplicate capability {0:?}")]
    DuplicateCapability(Capability),
    #[error("config field '{0}' is invalid: {1}")]
    InvalidConfigField(String, String),
    #[error("config field key '{0}' is duplicated")]
    DuplicateConfigKey(String),
    #[error("permission hosts must be lowercase hostnames without scheme or path: '{0}'")]
    InvalidPermissionHost(String),
    #[error("row '{0}' is invalid: {1}")]
    InvalidRow(String, String),
    #[error("action '{0}' is invalid: {1}")]
    InvalidAction(String, String),
    #[error("request URL is invalid: {0}")]
    InvalidRequestUrl(String),
    #[error("request scheme '{0}' is not allowed; plugins use https only")]
    InsecureRequestScheme(String),
    #[error("request host '{host}' is not listed in permissions.network.hosts")]
    HostNotPermitted { host: String },
    #[error("request headers are invalid: {0}")]
    InvalidHeaders(String),
    #[error("unknown URL placeholder '{{{0}}}'")]
    UnknownPlaceholder(String),
    #[error("request timeout must be within 1000..=60000 ms")]
    InvalidTimeout,
    #[error("JSON pointer must be empty or start with '/': '{0}'")]
    InvalidPointer(String),
}

/// Strict parse + validate. Unknown JSON keys (including any attempted
/// `script`, `exec`, `drm`, `torrent` fields) fail at the serde layer.
pub fn parse_manifest(raw: &str) -> Result<Manifest, ManifestError> {
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    if raw.len() > 512 * 1024 {
        return Err(ManifestError::Json("manifest exceeds 512 KiB".into()));
    }
    let manifest: Manifest =
        serde_json::from_str(raw).map_err(|e| ManifestError::Json(e.to_string()))?;
    validate_manifest(&manifest)?;
    Ok(manifest)
}

pub fn validate_manifest(manifest: &Manifest) -> Result<(), ManifestError> {
    if manifest.schema_version != PLUGIN_SCHEMA_VERSION {
        return Err(ManifestError::UnsupportedVersion(manifest.schema_version));
    }
    let id = PluginId::new(&manifest.id)?;
    let _ = id;

    let name = manifest.name.trim();
    if name.is_empty() || name.len() > 120 || name.chars().any(|c| c.is_control()) {
        return Err(ManifestError::InvalidName(manifest.name.clone()));
    }
    validate_version(&manifest.version)?;
    if let Some(homepage) = &manifest.homepage {
        validate_homepage(homepage)?;
    }
    if let Some(desc) = &manifest.description {
        if desc.is_empty() {
            return Err(ManifestError::InvalidName(
                "description present but empty".into(),
            ));
        }
    }

    if manifest.capabilities.is_empty() {
        return Err(ManifestError::NoCapabilities);
    }
    let mut seen_caps = BTreeSet::new();
    for cap in &manifest.capabilities {
        let key = format!("{cap:?}");
        if !seen_caps.insert(key) {
            return Err(ManifestError::DuplicateCapability(*cap));
        }
    }
    if !manifest.permissions.network.local_network
        && manifest.rows.is_empty()
        && manifest.actions.is_empty()
        && manifest.capabilities.contains(&Capability::Stream)
    {
        // A stream-only plugin still needs at least one action to produce a URL.
        return Err(ManifestError::InvalidAction(
            "*".into(),
            "stream capability requires at least one action".into(),
        ));
    }

    validate_permissions(manifest)?;
    validate_config(manifest)?;

    let mut row_ids = BTreeSet::new();
    for row in &manifest.rows {
        validate_token("row id", &row.id, 64)
            .map_err(|m| ManifestError::InvalidRow(row.id.clone(), m.to_string()))?;
        if !row_ids.insert(row.id.clone()) {
            return Err(ManifestError::InvalidRow(
                row.id.clone(),
                "duplicate row id".into(),
            ));
        }
        if row.title.is_empty() {
            return Err(ManifestError::InvalidRow(
                row.id.clone(),
                "localized title is empty".into(),
            ));
        }
        validate_pointer(&row.items_pointer)
            .map_err(|m| ManifestError::InvalidRow(row.id.clone(), m.to_string()))?;
        for pointer in [
            Some(&row.map.title),
            Some(&row.map.url),
            row.map.subtitle.as_ref(),
            row.map.poster.as_ref(),
            row.map.year.as_ref(),
            row.map.kind.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            validate_pointer(pointer)
                .map_err(|m| ManifestError::InvalidRow(row.id.clone(), m.to_string()))?;
        }
        validate_placeholders(&row.request.url, &["base", "query", "page"])
            .map_err(|m| ManifestError::InvalidRow(row.id.clone(), m.to_string()))?;
        validate_request(&row.request, manifest, false)
            .map_err(|m| ManifestError::InvalidRow(row.id.clone(), m.to_string()))?;
        if !manifest.capabilities.contains(&Capability::Catalog)
            && !manifest.capabilities.contains(&Capability::Search)
        {
            return Err(ManifestError::InvalidRow(
                row.id.clone(),
                "rows require catalog or search capability".into(),
            ));
        }
    }

    let mut action_ids = BTreeSet::new();
    for action in &manifest.actions {
        validate_token("action id", &action.id, 64)
            .map_err(|m| ManifestError::InvalidAction(action.id.clone(), m.to_string()))?;
        if !action_ids.insert(action.id.clone()) {
            return Err(ManifestError::InvalidAction(
                action.id.clone(),
                "duplicate action id".into(),
            ));
        }
        if action.title.is_empty() {
            return Err(ManifestError::InvalidAction(
                action.id.clone(),
                "localized title is empty".into(),
            ));
        }
        validate_placeholders(&action.request.url, &["base", "page", "item_id"])
            .map_err(|m| ManifestError::InvalidAction(action.id.clone(), m.to_string()))?;
        for pointer in [
            action.url_pointer.as_ref(),
            action.audio_languages_pointer.as_ref(),
            action.height_pointer.as_ref(),
            action.file_name_pointer.as_ref(),
            action.width_pointer.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            validate_pointer(pointer)
                .map_err(|m| ManifestError::InvalidAction(action.id.clone(), m.to_string()))?;
        }
        validate_action_extension(action, manifest)
            .map_err(|m| ManifestError::InvalidAction(action.id.clone(), m))?;
        validate_request(&action.request, manifest, true)
            .map_err(|m| ManifestError::InvalidAction(action.id.clone(), m.to_string()))?;
        if !manifest.capabilities.contains(&Capability::Stream) {
            return Err(ManifestError::InvalidAction(
                action.id.clone(),
                "actions require stream capability".into(),
            ));
        }
    }
    if manifest.capabilities.contains(&Capability::Stream) && manifest.actions.is_empty() {
        return Err(ManifestError::InvalidAction(
            "*".into(),
            "stream capability requires at least one action".into(),
        ));
    }
    if (manifest.capabilities.contains(&Capability::Catalog)
        || manifest.capabilities.contains(&Capability::Search))
        && manifest.rows.is_empty()
    {
        return Err(ManifestError::InvalidRow(
            "*".into(),
            "catalog/search capability requires at least one row".into(),
        ));
    }
    Ok(())
}

/// Additive v1.1 action fields (`url_template`, `url_select`, ...): declarative
/// only, no code, no URLs outside the declared permissions.
fn validate_action_extension(action: &ActionSpec, manifest: &Manifest) -> Result<(), String> {
    if action.url_pointer.is_none() && action.url_template.is_none() {
        return Err("action needs url_pointer or url_template".into());
    }
    if let Some(template) = &action.url_template {
        if template.is_empty() || template.len() > 500 {
            return Err("url_template must be 1..=500 characters".into());
        }
        if template.starts_with("https://") {
            // Static absolute URLs must be https; the declared host is checked
            // by `validate_request` on the action request.
            let probe = template
                .replace("{item_id}", "test")
                .replace("{file}", "file.mp4");
            let url = url::Url::parse(&probe)
                .map_err(|e| format!("url_template is not a valid URL: {e}"))?;
            if url.scheme() != "https" {
                return Err("url_template must use https".into());
            }
            if !url.username().is_empty() || url.password().is_some() {
                return Err("credentials in URL are not allowed".into());
            }
            let host = url
                .host_str()
                .ok_or_else(|| "url_template has no host".to_string())?;
            if !manifest
                .permissions
                .network
                .hosts
                .iter()
                .any(|allowed| allowed == host)
            {
                return Err(format!(
                    "request host '{host}' is not listed in permissions.network.hosts"
                ));
            }
        } else if !template.starts_with("{base}") {
            return Err("url_template must start with {base} or https://".into());
        }
        validate_placeholders(template, &["base", "item_id", "file"])
            .map_err(|e| format!("url_template: {e}"))?;
    }
    if let Some(select) = &action.url_select {
        if select.r#where.is_empty() || select.r#where.len() > 16 {
            return Err("url_select.where must have 1..=16 fields".into());
        }
        let ident = |s: &str| {
            !s.is_empty()
                && s.len() <= 64
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        };
        for (field, values) in &select.r#where {
            if !ident(field) {
                return Err(format!("url_select.where: bad field name '{field}'"));
            }
            if values.is_empty() || values.len() > 32 {
                return Err(format!("url_select.where.{field} must have 1..=32 values"));
            }
            for value in values {
                if value.is_empty() || value.len() > 128 || value.chars().any(|c| c.is_control()) {
                    return Err(format!("url_select.where.{field}: bad value"));
                }
            }
        }
        if !ident(&select.order_by) {
            return Err("url_select.order_by: bad field name".into());
        }
        if select.take == 0 || select.take > 32 {
            return Err("url_select.take must be 1..=32".into());
        }
    }
    Ok(())
}

fn validate_version(version: &str) -> Result<(), ManifestError> {
    let core = version.split(['-', '+']).next().unwrap_or(version);
    let parts: Vec<&str> = core.split('.').collect();
    let ok = parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 6 && p.chars().all(|c| c.is_ascii_digit()))
        && parts[0] != "0"
        && version.len() <= 32
        && version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'));
    if ok {
        Ok(())
    } else {
        Err(ManifestError::InvalidVersion(version.to_string()))
    }
}

fn validate_homepage(raw: &str) -> Result<(), ManifestError> {
    let url =
        validate_url(raw, UrlContext::HostNetwork).map_err(|_| ManifestError::InvalidHomepage)?;
    if url.scheme() == "https" && url.fragment().is_none() {
        Ok(())
    } else {
        Err(ManifestError::InvalidHomepage)
    }
}

fn validate_token(label: &str, value: &str, max: usize) -> Result<(), String> {
    if value.is_empty() || value.len() > max {
        return Err(format!("{label} must be 1..={max} characters"));
    }
    if !value
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err(format!("{label} may contain only a-z, 0-9, '-' and '_'"));
    }
    Ok(())
}

fn validate_pointer(pointer: &str) -> Result<(), ManifestError> {
    if pointer.is_empty() || pointer.starts_with('/') {
        if pointer.len() > 200 {
            return Err(ManifestError::InvalidPointer(format!(
                "{}... exceeds 200 characters",
                &pointer[..32.min(pointer.len())]
            )));
        }
        if pointer.contains('\0') || pointer.contains('\n') {
            return Err(ManifestError::InvalidPointer(
                "pointer contains control characters".into(),
            ));
        }
        Ok(())
    } else {
        Err(ManifestError::InvalidPointer(pointer.to_string()))
    }
}

fn validate_permissions(manifest: &Manifest) -> Result<(), ManifestError> {
    let mut seen = BTreeSet::new();
    for host in &manifest.permissions.network.hosts {
        let valid = !host.is_empty()
            && host.len() <= 253
            && host == &host.to_ascii_lowercase()
            && !host.contains("://")
            && !host.contains('/')
            && !host.contains('*')
            && !host.contains(' ')
            && !host.contains('@')
            && !host.contains(':')
            && !host.starts_with('.')
            && !host.ends_with('.')
            && host
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-');
        if !valid {
            return Err(ManifestError::InvalidPermissionHost(host.clone()));
        }
        if !seen.insert(host.as_str()) {
            return Err(ManifestError::InvalidPermissionHost(format!(
                "{host} (duplicate)"
            )));
        }
    }
    if manifest.permissions.network.local_network
        && manifest.permissions.network.hosts.is_empty()
        && (manifest
            .rows
            .iter()
            .any(|r| r.request.url.starts_with("https://"))
            || manifest
                .actions
                .iter()
                .any(|a| a.request.url.starts_with("https://")))
    {
        return Err(ManifestError::InvalidRequestUrl(
            "static https requests require their host in permissions.network.hosts".into(),
        ));
    }
    Ok(())
}

fn validate_config(manifest: &Manifest) -> Result<(), ManifestError> {
    let mut keys = BTreeSet::new();
    for field in &manifest.config {
        validate_token("config key", &field.key, 40)
            .map_err(|m| ManifestError::InvalidConfigField(field.key.clone(), m))?;
        if !keys.insert(field.key.as_str()) {
            return Err(ManifestError::DuplicateConfigKey(field.key.clone()));
        }
        if field.label.is_empty() {
            return Err(ManifestError::InvalidConfigField(
                field.key.clone(),
                "label is empty".into(),
            ));
        }
    }
    let has_base = manifest.config.iter().any(|f| f.key == "base_url");
    let uses_base = manifest
        .rows
        .iter()
        .map(|r| &r.request.url)
        .chain(manifest.actions.iter().map(|a| &a.request.url))
        .any(|u| u.contains("{base}"));
    if uses_base && !has_base {
        return Err(ManifestError::InvalidConfigField(
            "base_url".into(),
            "URL templates use {base} but no 'base_url' config field is declared".into(),
        ));
    }
    if let Some(field) = manifest.config.iter().find(|f| f.key == "base_url") {
        if field.kind != crate::ConfigFieldType::Url {
            return Err(ManifestError::InvalidConfigField(
                "base_url".into(),
                "must have type 'url'".into(),
            ));
        }
    }
    Ok(())
}

fn validate_placeholders(template: &str, allowed: &[&str]) -> Result<(), ManifestError> {
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else {
            return Err(ManifestError::InvalidRequestUrl(
                "unterminated '{' in URL template".into(),
            ));
        };
        let name = &after[..close];
        if !allowed.contains(&name) {
            return Err(ManifestError::UnknownPlaceholder(name.to_string()));
        }
        rest = &after[close + 1..];
    }
    if rest.contains('}') {
        return Err(ManifestError::InvalidRequestUrl(
            "unmatched '}' in URL template".into(),
        ));
    }
    Ok(())
}

fn validate_request(
    request: &RequestSpec,
    manifest: &Manifest,
    _is_action: bool,
) -> Result<(), ManifestError> {
    if !(1000..=60_000).contains(&request.timeout_ms) {
        return Err(ManifestError::InvalidTimeout);
    }
    sanitize_headers(&request.headers).map_err(|e| ManifestError::InvalidHeaders(e.message))?;

    if request.url.starts_with("{base}") {
        let base_field = manifest
            .config
            .iter()
            .find(|f| f.key == "base_url")
            .ok_or_else(|| {
                ManifestError::InvalidRequestUrl("{base} used without base_url config".into())
            })?;
        if base_field.kind != crate::ConfigFieldType::Url {
            return Err(ManifestError::InvalidConfigField(
                "base_url".into(),
                "must have type 'url'".into(),
            ));
        }
        return Ok(());
    }

    let probe = request
        .url
        .replace("{query}", "test")
        .replace("{page}", "1")
        .replace("{item_id}", "test");
    if probe.contains('{') {
        return Err(ManifestError::InvalidRequestUrl(
            "unresolved placeholder".into(),
        ));
    }
    let url =
        url::Url::parse(&probe).map_err(|e| ManifestError::InvalidRequestUrl(e.to_string()))?;
    // Plain http is allowed for exactly one shape: an explicit loopback host in
    // `permissions.network.hosts` — the manifest declaring a local companion
    // service (resolver/proxy) the user runs on their own machine. The runtime
    // engine still gates plain http to loopback on `dev_loopback`, so this
    // only relaxes the manifest check, not the request policy.
    let declared_host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let declared_loopback = matches!(declared_host.as_str(), "localhost" | "127.0.0.1" | "::1")
        && manifest
            .permissions
            .network
            .hosts
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(&declared_host));
    if url.scheme() != "https" && !(url.scheme() == "http" && declared_loopback) {
        return Err(ManifestError::InsecureRequestScheme(
            url.scheme().to_string(),
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ManifestError::InvalidRequestUrl(
            "credentials in URL are not allowed".into(),
        ));
    }
    let host = url
        .host_str()
        .ok_or_else(|| ManifestError::InvalidRequestUrl("URL has no host".into()))?;
    if !manifest
        .permissions
        .network
        .hosts
        .iter()
        .any(|allowed| allowed == host)
    {
        return Err(ManifestError::HostNotPermitted {
            host: host.to_string(),
        });
    }
    Ok(())
}

/// Display label helper for logs/tests.
pub fn manifest_summary(manifest: &Manifest) -> String {
    format!(
        "{} {} (schema v{})",
        manifest.id, manifest.version, manifest.schema_version
    )
}

#[allow(dead_code)]
fn _assert_serialize<T: Serialize>() {}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_STREAM_MANIFEST: &str = r#"{
        "schema_version": 1,
        "id": "demo.stream.source",
        "name": "Demo",
        "version": "1.0.0",
        "capabilities": ["stream"],
        "permissions": {"network": {"hosts": ["example.com"]}},
        "actions": [{
            "id": "play",
            "title": {"en": "Play"},
            "request": {"url": "https://example.com/stream/{item_id}"},
            "url_pointer": "/url"
        }]
    }"#;

    #[test]
    fn accepts_a_valid_stream_manifest() {
        let manifest = parse_manifest(VALID_STREAM_MANIFEST).unwrap();
        assert_eq!(manifest.id, "demo.stream.source");
        assert_eq!(manifest.actions.len(), 1);
    }

    #[test]
    fn strips_a_utf8_bom_before_parsing() {
        let raw = format!("\u{feff}{VALID_STREAM_MANIFEST}");
        assert!(parse_manifest(&raw).is_ok());
    }

    #[test]
    fn rejects_unknown_executable_fields() {
        let raw = VALID_STREAM_MANIFEST.replace(
            r#""capabilities": ["stream"],"#,
            r#""capabilities": ["stream"], "script": "evil.js","#,
        );
        assert!(matches!(parse_manifest(&raw), Err(ManifestError::Json(_))));
    }

    #[test]
    fn rejects_non_https_requests() {
        let raw = VALID_STREAM_MANIFEST.replace(
            "https://example.com/stream/{item_id}",
            "http://example.com/stream/{item_id}",
        );
        match parse_manifest(&raw) {
            Err(ManifestError::InvalidAction(id, message)) => {
                assert_eq!(id, "play");
                assert!(message.contains("https only"), "{message}");
            }
            other => panic!("unexpected result: {other:?}"),
        }
    }

    #[test]
    fn rejects_hosts_outside_the_declared_permissions() {
        let raw = VALID_STREAM_MANIFEST.replace(
            "https://example.com/stream/{item_id}",
            "https://evil.example/stream/{item_id}",
        );
        match parse_manifest(&raw) {
            Err(ManifestError::InvalidAction(id, message)) => {
                assert_eq!(id, "play");
                assert!(message.contains("not listed in permissions"), "{message}");
            }
            other => panic!("unexpected result: {other:?}"),
        }
    }
}

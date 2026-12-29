//! Declarative provider adapter: `sc_plugins::Manifest` v1 + additive v2
//! action fields (Internet Archive F0 demo).
//!
//! v1: `actions[].url_pointer` → URL string, `height_pointer` → pixels,
//! `audio_languages_pointer` → string/array.
//! v2 (optional, same manifest): `url_select { where:{field: "v" | ["v1","v2"]},
//! order_by, order:"asc"|"desc", take }` selects objects from the array at
//! `url_pointer`; `url_template "{base}/download/{item_id}/{file}"` builds the
//! URL; `{file}` is the value of `file_name_pointer` with every path segment
//! percent-encoded (`%2F` is never emitted: `/` separates segments);
//! `height_pointer`/`width_pointer` are applied to the selected object.
//!
//! The v2 fields are read from raw JSON so this crate does not depend on a
//! specific `ActionSpec` layout; `sc_plugins::Manifest` is still validated.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use async_trait::async_trait;
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::Value;

use sc_plugins::{Capability, Manifest, ManifestError, RequestSpec, RowSpec};

use crate::models::{
    CatalogItem, Protocol, ProviderDescriptor, Quality, SearchQuery, SourceAttestation,
    StreamCandidate,
};
use crate::policy::{Policy, PolicyError};
use crate::provider::{effective_timeout, CallCtx, ProviderError, SourceProvider};

/// Percent-encode everything except RFC 3986 unreserved characters. `/` is
/// encoded too, so a file name is always a single segment unless the caller
/// splits on `/` on purpose ([`encode_path_segments`]).
const STRICT: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'.').remove(b'_').remove(b'~');

/// Max upstream JSON body (2 MiB per plugins-architecture §5.2).
pub const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

/// Percent-encode one path segment (space → %20, parentheses encoded, `/` → %2F).
pub fn encode_segment(s: &str) -> String {
    utf8_percent_encode(s, STRICT).to_string()
}

/// Percent-encode every `/`-separated segment and re-join with a literal `/`.
/// Used for Archive file names that live in sub-folders: `a b/c(d).mp4` →
/// `a%20b/c%28d%29.mp4` (never `%2F`).
pub fn encode_path_segments(s: &str) -> String {
    s.split('/').map(encode_segment).collect::<Vec<_>>().join("/")
}

/// Percent-encode a search query for a URL query component. Spaces → `%20`.
pub fn encode_query(s: &str) -> String {
    utf8_percent_encode(s, STRICT).to_string()
}

// ---------------------------------------------------------------------------
// v2 action extension (raw JSON)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UrlSelect {
    /// field → allowed values (string or array of strings).
    #[serde(default)]
    pub r#where: BTreeMap<String, WhereValue>,
    #[serde(default)]
    pub order_by: Option<String>,
    #[serde(default)]
    pub order: Option<Order>,
    #[serde(default)]
    pub take: Option<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(untagged)]
pub enum WhereValue {
    One(String),
    Many(Vec<String>),
}

impl WhereValue {
    pub fn matches(&self, actual: &str) -> bool {
        let a = actual.trim();
        match self {
            WhereValue::One(v) => a.eq_ignore_ascii_case(v.trim()),
            WhereValue::Many(vs) => vs.iter().any(|v| a.eq_ignore_ascii_case(v.trim())),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Order {
    Asc,
    #[default]
    Desc,
}

/// Parsed v2 fields of one action (all optional).
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct ActionExt {
    pub url_select: Option<UrlSelect>,
    pub url_template: Option<String>,
    pub file_name_pointer: Option<String>,
    pub width_pointer: Option<String>,
}

fn pointer<'a>(doc: &'a Value, ptr: &str) -> Option<&'a Value> {
    if ptr.is_empty() {
        Some(doc)
    } else {
        doc.pointer(ptr)
    }
}

fn value_to_string(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().filter_map(value_to_string).collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join(", "))
            }
        }
        _ => None,
    }
}

fn value_to_list(v: &Value) -> Vec<String> {
    match v {
        Value::String(s) => s
            .split(',')
            .map(|x| x.trim().to_string())
            .filter(|x| !x.is_empty())
            .collect(),
        Value::Array(items) => items.iter().filter_map(value_to_string).collect(),
        Value::Number(n) => vec![n.to_string()],
        _ => Vec::new(),
    }
}

/// Parse "480", "480.0", "480p", 480 → Some(480).
pub fn parse_dimension(v: &Value) -> Option<u16> {
    let n = match v {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => {
            let t = s.trim().trim_end_matches(['p', 'P']);
            if t.is_empty() {
                return None;
            }
            t.parse::<f64>().ok()?
        }
        _ => return None,
    };
    if !n.is_finite() || n <= 0.0 {
        None
    } else {
        Some(n.round().min(u16::MAX as f64) as u16)
    }
}

#[allow(dead_code)]
fn parse_u32(v: &Value) -> Option<u32> {
    let n = match v {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    if !n.is_finite() || n < 0.0 {
        None
    } else {
        Some(n.round().min(u32::MAX as f64) as u32)
    }
}

fn numeric_key(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NEG_INFINITY),
        Value::String(s) => s.trim().parse::<f64>().unwrap_or(f64::NEG_INFINITY),
        _ => f64::NEG_INFINITY,
    }
}

/// Pick objects out of `items` according to `sel`. Non-object entries are
/// ignored for `where`/`order_by` (they simply fail the filter).
pub fn select_objects<'a>(items: &'a [Value], sel: &UrlSelect) -> Vec<&'a Value> {
    let mut matched: Vec<&Value> = items
        .iter()
        .filter(|it| {
            sel.r#where.iter().all(|(field, allowed)| {
                let key = field.strip_prefix('/').unwrap_or(field);
                match it.get(key) {
                    Some(v) => value_to_string(v)
                        .map(|s| allowed.matches(&s))
                        .unwrap_or(false),
                    None => false,
                }
            })
        })
        .collect();
    if let Some(order_by) = &sel.order_by {
        let key = order_by.strip_prefix('/').unwrap_or(order_by);
        matched.sort_by(|a, b| {
            // Entries without the order field (or with a non-numeric value)
            // always rank below entries that have it, in both directions.
            let av = a.get(key).map(numeric_key).filter(|v| v.is_finite());
            let bv = b.get(key).map(numeric_key).filter(|v| v.is_finite());
            match (av, bv) {
                (Some(av), Some(bv)) => match sel.order.unwrap_or_default() {
                    Order::Desc => bv.partial_cmp(&av).unwrap_or(std::cmp::Ordering::Equal),
                    Order::Asc => av.partial_cmp(&bv).unwrap_or(std::cmp::Ordering::Equal),
                },
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => std::cmp::Ordering::Equal,
            }
        });
    }
    if let Some(take) = sel.take {
        matched.truncate(take);
    }
    matched
}

/// Placeholders of a raw URL template: `{base}`, `{query}`, `{page}`,
/// `{item_id}`, `{file}`. Unknown or unbalanced braces are hard errors.
fn render(template: &str, values: &[(&str, String)]) -> Result<String, ProviderError> {
    let mut out = String::with_capacity(template.len() + 32);
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let Some(close) = after.find('}') else {
            return Err(ProviderError::BadResponse("unterminated placeholder in URL template".into()));
        };
        let name = &after[..close];
        let val = values
            .iter()
            .find(|(k, _)| *k == name)
            .map(|(_, v)| v.as_str())
            .ok_or_else(|| ProviderError::BadResponse(format!("unknown placeholder {{{name}}}")))?;
        out.push_str(val);
        rest = &after[close + 1..];
    }
    if rest.contains('}') {
        return Err(ProviderError::BadResponse("unmatched '}' in URL template".into()));
    }
    out.push_str(rest);
    Ok(out)
}

fn check_base_url(base: &str, policy: &Policy) -> Result<String, ProviderError> {
    let trimmed = base.trim().trim_end_matches('/');
    let url = policy
        .validate_upstream(trimmed)
        .map_err(|e: PolicyError| ProviderError::PolicyViolation(e.reason))?;
    if url.path() != "/" && !url.path().is_empty() || url.query().is_some() {
        return Err(ProviderError::NotConfigured(
            "base_url must be an origin without path or query".into(),
        ));
    }
    // Keep the configured origin (validated above). Strip default port noise.
    let host = url.host_str().unwrap_or_default();
    Ok(match url.port() {
        Some(p) if p != 443 && p != 80 => format!("{}://{}:{p}", url.scheme(), host),
        _ => format!("{}://{host}", url.scheme()),
    })
}

/// Extract v2 fields from the raw manifest JSON by action id.
fn parse_extensions(raw: &Value) -> BTreeMap<String, ActionExt> {
    let mut out = BTreeMap::new();
    let Some(actions) = raw.get("actions").and_then(|a| a.as_array()) else {
        return out;
    };
    for action in actions {
        let Some(id) = action.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let ext = ActionExt {
            url_select: action
                .get("url_select")
                .and_then(|v| serde_json::from_value::<UrlSelect>(v.clone()).ok()),
            url_template: action
                .get("url_template")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            file_name_pointer: action
                .get("file_name_pointer")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            width_pointer: action
                .get("width_pointer")
                .and_then(|v| v.as_str())
                .map(str::to_string),
        };
        out.insert(id.to_string(), ext);
    }
    out
}

/// Strip the additive v2 fields from a raw manifest so a stock strict
/// `sc_plugins::Manifest` deserializer (which may not know them yet) accepts it.
fn strip_v2_fields(raw: &Value) -> Value {
    let mut cleaned = raw.clone();
    if let Some(actions) = cleaned.get_mut("actions").and_then(|a| a.as_array_mut()) {
        for action in actions {
            if let Some(obj) = action.as_object_mut() {
                for key in ["url_select", "url_template", "file_name_pointer", "width_pointer"] {
                    obj.remove(key);
                }
            }
        }
    }
    cleaned
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

pub struct DeclarativeProvider {
    manifest: Manifest,
    descriptor: ProviderDescriptor,
    extensions: BTreeMap<String, ActionExt>,
    base_url: Option<String>,
    policy: Policy,
    client: reqwest::Client,
    /// Curated identifiers parsed from `identifier:("a" OR "b" ...)` groups in
    /// the manifest's row requests. `None` = the manifest declares no such
    /// group (plain v1 providers are unrestricted). `Some(set)` = `resolve`
    /// accepts only these item ids and never sends a request for anything else.
    item_allowlist: Option<BTreeSet<String>>,
}

/// Extract the curated identifier allowlist from manifest row URL templates.
///
/// A row such as `...q=identifier%3A%28%22a%22%20OR%20%22b%22%29%20AND%20title%3A%28{query}%29`
/// pins the catalog/search to the listed ids. The same list is then enforced on
/// `resolve`: an `item_id` outside it is rejected with an empty candidate list
/// (→ 404 `no_candidate`) before any upstream request is made, so a caller
/// cannot use the metadata action as an open proxy for arbitrary Archive items.
pub fn identifier_allowlist(manifest: &Manifest) -> Option<BTreeSet<String>> {
    let mut set = BTreeSet::new();
    let mut found = false;
    for row in &manifest.rows {
        let decoded = percent_decode_str(&row.request.url).decode_utf8_lossy().into_owned();
        let mut rest = decoded.as_str();
        while let Some(pos) = rest.find("identifier:(") {
            let after = &rest[pos + "identifier:(".len()..];
            let Some(end) = after.find(')') else { break };
            let group = &after[..end];
            found = true;
            for part in group.split(" OR ") {
                let token = part.trim().trim_matches('"').trim();
                if !token.is_empty()
                    && token.len() <= 128
                    && token
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
                {
                    set.insert(token.to_string());
                }
            }
            rest = &after[end + 1..];
        }
    }
    if found {
        Some(set)
    } else {
        None
    }
}

impl std::fmt::Debug for DeclarativeProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeclarativeProvider")
            .field("id", &self.manifest.id)
            .field("version", &self.manifest.version)
            .finish()
    }
}

impl DeclarativeProvider {
    /// Build from a raw manifest JSON text (+ optional `base_url` config).
    /// Tolerates the additive v2 action fields; everything else is still
    /// validated by `sc_plugins::validate_manifest`.
    pub fn from_json(raw: &str, base_url: Option<&str>) -> Result<Self, ManifestError> {
        Self::from_json_inner(raw, base_url, Policy::dev_loopback_from_env())
    }

    /// Test/dev variant: allows plain http to loopback hosts regardless of env.
    pub fn from_json_dev(raw: &str, base_url: Option<&str>) -> Result<Self, ManifestError> {
        Self::from_json_inner(raw, base_url, true)
    }

    fn from_json_inner(raw: &str, base_url: Option<&str>, dev_loopback: bool) -> Result<Self, ManifestError> {
        let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
        let value: Value = serde_json::from_str(raw).map_err(|e| ManifestError::Json(e.to_string()))?;
        let extensions = parse_extensions(&value);
        let manifest: Manifest = match serde_json::from_value::<Manifest>(value.clone()) {
            Ok(m) => {
                sc_plugins::validate_manifest(&m)?;
                m
            }
            Err(strict_err) => {
                // Maybe the stock Manifest does not know v2 fields yet.
                let cleaned = strip_v2_fields(&value);
                match serde_json::from_value::<Manifest>(cleaned) {
                    Ok(m) => {
                        sc_plugins::validate_manifest(&m)?;
                        m
                    }
                    Err(_) => return Err(ManifestError::Json(strict_err.to_string())),
                }
            }
        };
        // v2 sanity: url_template must only use known placeholders.
        for ext in extensions.values() {
            if let Some(t) = &ext.url_template {
                render(
                    t,
                    &[("base", String::new()), ("item_id", String::new()), ("file", String::new()), ("query", String::new()), ("page", String::new())],
                )
                .map_err(|e| ManifestError::InvalidRequestUrl(e.to_string()))?;
                if ext.url_select.is_some() && !t.contains("{file}") && !t.contains("{item_id}") {
                    return Err(ManifestError::InvalidRequestUrl(
                        "url_template must reference {file} or {item_id}".into(),
                    ));
                }
            }
        }
        let policy = Policy::for_plugin(
            &manifest.permissions.network.hosts,
            true,
            dev_loopback,
        );
        let base = match base_url {
            Some(b) => Some(check_base_url(b, &policy).map_err(|e| ManifestError::Json(e.to_string()))?),
            None => None,
        };
        Ok(Self::assemble(manifest, extensions, base, policy))
    }

    /// Build from an already parsed manifest (e.g. `PluginManager::active_providers`).
    pub fn from_manifest(manifest: Manifest, base_url: Option<&str>) -> Result<Self, ManifestError> {
        sc_plugins::validate_manifest(&manifest)?;
        let value = serde_json::to_value(&manifest).map_err(|e| ManifestError::Json(e.to_string()))?;
        let extensions = parse_extensions(&value);
        let policy = Policy::for_plugin(
            &manifest.permissions.network.hosts,
            true,
            Policy::dev_loopback_from_env(),
        );
        let base = match base_url {
            Some(b) => Some(check_base_url(b, &policy).map_err(|e| ManifestError::Json(e.to_string()))?),
            None => None,
        };
        Ok(Self::assemble(manifest, extensions, base, policy))
    }

    fn assemble(
        manifest: Manifest,
        extensions: BTreeMap<String, ActionExt>,
        base_url: Option<String>,
        policy: Policy,
    ) -> Self {
        let descriptor = ProviderDescriptor {
            id: manifest.id.clone(),
            name: manifest.name.clone(),
            version: Some(manifest.version.clone()),
            kinds: vec!["source-provider".into()],
            capabilities: manifest
                .capabilities
                .iter()
                .map(|c| match c {
                    Capability::Catalog => "catalog".into(),
                    Capability::Search => "search".into(),
                    Capability::Stream => "stream".into(),
                })
                .collect(),
            hosts: manifest.permissions.network.hosts.clone(),
        };
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_millis(3000))
            .user_agent("KADR/0.1 source-engine")
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        let item_allowlist = identifier_allowlist(&manifest);
        DeclarativeProvider {
            manifest,
            descriptor,
            extensions,
            base_url,
            policy,
            client,
            item_allowlist,
        }
    }

    /// Curated identifiers parsed from the row requests, if the manifest
    /// carries an `identifier:(...)` allowlist group.
    pub fn allowed_item_ids(&self) -> Option<&BTreeSet<String>> {
        self.item_allowlist.as_ref()
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }

    pub fn policy(&self) -> &Policy {
        &self.policy
    }

    /// Override policy (e.g. enable dev loopback in tests).
    pub fn with_policy(mut self, policy: Policy) -> Self {
        self.policy = policy;
        self
    }

    pub fn with_base_url(mut self, base_url: &str) -> Result<Self, ProviderError> {
        self.base_url = Some(check_base_url(base_url, &self.policy)?);
        Ok(self)
    }

    /// Base URL used for `{base}`: explicit config, else the `base_url`
    /// config default, else the origin of the first row/action request URL.
    fn base(&self) -> Result<String, ProviderError> {
        if let Some(b) = &self.base_url {
            return Ok(b.clone());
        }
        if let Some(derived) = self.derive_base() {
            return check_base_url(&derived, &self.policy);
        }
        Err(ProviderError::NotConfigured(
            "base_url is not configured for this provider".into(),
        ))
    }

    fn derive_base(&self) -> Option<String> {
        for spec in self
            .manifest
            .rows
            .iter()
            .map(|r| &r.request)
            .chain(self.manifest.actions.iter().map(|a| &a.request))
        {
            if !spec.url.starts_with("{base}") {
                if let Ok(u) = url::Url::parse(&spec.url) {
                    return Some(u.origin().ascii_serialization());
                }
            }
        }
        let id = &self.manifest.id;
        if id.contains("archive") {
            Some("https://archive.org".into())
        } else {
            None
        }
    }

    fn render_request_url(
        &self,
        template: &str,
        values: &[(&str, String)],
    ) -> Result<url::Url, ProviderError> {
        let rendered = render(template, values)?;
        // Upstream API requests (manifest templates): scheme/credentials/host
        // rules only — content markers (licenseurl etc.) are for stream URLs.
        let url = self
            .policy
            .validate_upstream(&rendered)
            .map_err(|e| ProviderError::PolicyViolation(format!("upstream request: {}", e.reason)))?;
        Ok(url)
    }

    /// GET JSON with cancellation, deadline, size limit and policy-checked URL.
    async fn fetch_json(
        &self,
        url: url::Url,
        request: &RequestSpec,
        cx: &CallCtx,
    ) -> Result<Value, ProviderError> {
        let mut headers = HeaderMap::new();
        for (k, v) in &request.headers {
            let name = HeaderName::from_bytes(k.to_ascii_lowercase().as_bytes())
                .map_err(|_| ProviderError::BadResponse("invalid request header name".into()))?;
            let val = HeaderValue::from_str(v)
                .map_err(|_| ProviderError::BadResponse("invalid request header value".into()))?;
            headers.insert(name, val);
        }
        let timeout = effective_timeout(request.timeout_ms, cx.remaining());
        let fut = async {
            let resp = self
                .client
                .get(url.clone())
                .headers(headers)
                .timeout(timeout)
                .send()
                .await
                .map_err(map_reqwest_error)?;
            let status = resp.status();
            if !status.is_success() {
                return Err(match status.as_u16() {
                    401 | 403 => ProviderError::Unauthorized,
                    404 => ProviderError::NotFound,
                    429 => ProviderError::RateLimited { retry_after: None },
                    s => ProviderError::BadStatus { status: s },
                });
            }
            let bytes = read_body_limited(resp, MAX_BODY_BYTES).await?;
            // Archive's advancedsearch returns 200 + {"error": "..."} for bad queries.
            let value: Value = serde_json::from_slice(&bytes)
                .map_err(|_| ProviderError::BadResponse("upstream returned non-JSON body".into()))?;
            if value.get("error").is_some() && value.get("response").is_none() {
                return Err(ProviderError::BadResponse("upstream reported an error".into()));
            }
            Ok(value)
        };
        match cx.guard(fut).await {
            Ok(r) => r,
            Err(ProviderError::Timeout) => Err(ProviderError::Timeout),
            Err(e) => Err(e),
        }
    }

    /// `search` implementation against an explicit row id (default: "search").
    pub async fn search_row(
        &self,
        q: &SearchQuery,
        row_id: Option<&str>,
        cx: &CallCtx,
    ) -> Result<Vec<CatalogItem>, ProviderError> {
        if q.is_empty() {
            return Ok(Vec::new());
        }
        if !self.manifest.capabilities.iter().any(|c| matches!(c, Capability::Search | Capability::Catalog)) {
            return Ok(Vec::new());
        }
        let row = match row_id.or(q.row.as_deref()).or(Some("search")) {
            Some(id) => self
                .manifest
                .rows
                .iter()
                .find(|r| r.id == id)
                .or_else(|| self.manifest.rows.iter().find(|r| r.id == "search"))
                .or_else(|| self.manifest.rows.first()),
            None => self.manifest.rows.first(),
        };
        let Some(row) = row else {
            return Err(ProviderError::BadResponse("manifest has no rows".into()));
        };
        self.fetch_catalog_row(row, q, cx).await
    }

    async fn fetch_catalog_row(
        &self,
        row: &RowSpec,
        q: &SearchQuery,
        cx: &CallCtx,
    ) -> Result<Vec<CatalogItem>, ProviderError> {
        let base = if row.request.url.contains("{base}") {
            self.base()?
        } else {
            String::new()
        };
        // Lucene-safe for Archive-like rows: escape special chars in the value
        // inside `(...)` groups; plain words stay readable (`cuckoo bird`).
        let query_value = if row.request.url.contains("title%3A%28{query}%29") || row.request.url.contains("title:({query})") {
            lucene_escape(&q.q)
        } else {
            q.q.trim().to_string()
        };
        let url = self.render_request_url(
            &row.request.url,
            &[
                ("base", base),
                ("query", encode_query(&query_value)),
                ("page", q.page.max(1).to_string()),
            ],
        )?;
        let doc = self.fetch_json(url, &row.request, cx).await?;
        let Some(items) = pointer(&doc, &row.items_pointer).and_then(|v| v.as_array()) else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for it in items {
            let Some(item_id) = pointer(it, &row.map.url).and_then(value_to_string) else {
                continue;
            };
            if item_id.is_empty() {
                continue;
            }
            let title = pointer(it, &row.map.title)
                .and_then(value_to_string)
                .unwrap_or_else(|| item_id.clone());
            let subtitle = row.map.subtitle.as_deref().and_then(|p| pointer(it, p)).and_then(value_to_string);
            let year = row.map.year.as_deref().and_then(|p| pointer(it, p)).and_then(value_to_string);
            let kind = row.map.kind.as_deref().and_then(|p| pointer(it, p)).and_then(value_to_string);
            let poster = row.map.poster.as_deref().and_then(|p| pointer(it, p)).and_then(|v| {
                let raw = value_to_string(v)?;
                if raw.starts_with("http://") || raw.starts_with("https://") {
                    Some(raw)
                } else {
                    let base = self.base_or_origin();
                    base.map(|b| format!("{b}/services/img/{}", encode_segment(&raw)))
                }
            });
            out.push(CatalogItem {
                item_id,
                title,
                subtitle,
                year,
                poster,
                kind,
            });
        }
        Ok(out)
    }

    fn base_or_origin(&self) -> Option<String> {
        self.base().ok().or_else(|| self.derive_base())
    }

    /// Raw `resolve` for one action with v1/v2 semantics.
    async fn resolve_action(
        &self,
        action_idx: usize,
        item: &CatalogItem,
        cx: &CallCtx,
    ) -> Result<Vec<StreamCandidate>, ProviderError> {
        // Defense in depth: never fetch metadata for a non-curated item, even
        // if a caller reaches this function through another path.
        if let Some(list) = &self.item_allowlist {
            if !list.contains(item.item_id.trim()) {
                return Ok(Vec::new());
            }
        }
        let action = &self.manifest.actions[action_idx];
        let ext = self.extensions.get(&action.id).cloned().unwrap_or_default();
        let base = if action.request.url.contains("{base}") {
            self.base()?
        } else {
            String::new()
        };
        let url = self.render_request_url(
            &action.request.url,
            &[
                ("base", base.clone()),
                ("item_id", encode_segment(&item.item_id)),
            ],
        )?;
        let doc = self.fetch_json(url, &action.request, cx).await?;

        let mut out = Vec::new();
        let audio = action
            .audio_languages_pointer
            .as_deref()
            .and_then(|p| pointer(&doc, p))
            .map(value_to_list)
            .unwrap_or_default();
        let headers = Policy::sanitize_candidate_headers(&action.request.headers)
            .unwrap_or_default();
        let attestation = SourceAttestation {
            provider: self.manifest.id.clone(),
            version: Some(self.manifest.version.clone()),
            legal: true,
        };
        let root_height = action
            .height_pointer
            .as_deref()
            .and_then(|p| pointer(&doc, p))
            .and_then(parse_dimension);

        // ---- v2: url_template (+ optional url_select) --------------------
        if let Some(template) = &ext.url_template {
            let Some(array) = action.url_pointer.as_deref().and_then(|p| pointer(&doc, p)).and_then(|v| v.as_array()) else {
                return Ok(out);
            };
            let base_for_stream = if base.is_empty() {
                self.base_or_origin().unwrap_or_default()
            } else {
                base.clone()
            };
            let selected: Vec<Option<&Value>> = if let Some(sel) = &ext.url_select {
                select_objects(array, sel).into_iter().map(Some).collect()
            } else {
                array
                    .iter()
                    .filter(|v| v.is_string() || v.is_object())
                    .map(Some)
                    .collect()
            };
            for entry in selected {
                let (file, h, w, label) = match entry {
                    Some(obj) => {
                        let file = ext
                            .file_name_pointer
                            .as_deref()
                            .and_then(|p| pointer(obj, p))
                            .and_then(value_to_string);
                        let h = if ext.url_select.is_some() {
                            action.height_pointer.as_deref().and_then(|p| pointer(obj, p)).and_then(parse_dimension)
                        } else {
                            None
                        };
                        let w = ext.width_pointer.as_deref().and_then(|p| pointer(obj, p)).and_then(parse_dimension);
                        let label = obj.get("format").and_then(value_to_string);
                        (file, h, w, label)
                    }
                    None => (None, None, None, None),
                };
                let Some(file) = file else { continue };
                if file.trim().is_empty() || file.contains('\0') {
                    continue;
                }
                let encoded = encode_path_segments(file.trim_start_matches('/'));
                // {item_id} in the download template is a single path segment.
                let item_seg = encode_segment(item.item_id.split('/').next_back().unwrap_or(&item.item_id));
                let built = match render(
                    template,
                    &[
                        ("base", base_for_stream.clone()),
                        ("item_id", item_seg),
                        ("file", encoded),
                    ],
                ) {
                    Ok(b) => b,
                    Err(_) => continue,
                };
                out.push(StreamCandidate {
                    id: String::new(),
                    provider: self.manifest.id.clone(),
                    item_id: item.item_id.clone(),
                    title: item.title.clone(),
                    protocol: Protocol::from_url(&built),
                    url: built,
                    headers: headers.clone(),
                    quality: Quality {
                        height: h.or(root_height),
                        width: w,
                        bitrate_kbps: None,
                        codec: None,
                        hdr: Default::default(),
                        audio_languages: audio.clone(),
                        source_label: label,
                    },
                    score: 0.0,
                    playable: true,
                    expires_at: None,
                    providers: vec![],
                    probe: None,
                    drm: None,
                    attestation: Some(attestation.clone()),
                    legal: Some(true),
                    year: item.year.clone(),
                    subtitle: item.subtitle.clone(),
                    poster: item.poster.clone(),
                });
            }
            return Ok(out);
        }

        // ---- v1: url_pointer → string -----------------------------------
        let Some(raw) = action.url_pointer.as_deref().and_then(|p| pointer(&doc, p)).and_then(|v| v.as_str()) else {
            return Ok(out);
        };
        let raw = raw.trim();
        if raw.is_empty() {
            return Ok(out);
        }
        let protocol = Protocol::from_url(raw);
        out.push(StreamCandidate {
            id: String::new(),
            provider: self.manifest.id.clone(),
            item_id: item.item_id.clone(),
            title: item.title.clone(),
            protocol,
            url: raw.to_string(),
            headers,
            quality: Quality {
                height: root_height,
                width: None,
                bitrate_kbps: None,
                codec: None,
                hdr: Default::default(),
                audio_languages: audio,
                source_label: None,
            },
            score: 0.0,
            playable: true,
            expires_at: None,
            providers: vec![],
            probe: None,
            drm: None,
            attestation: Some(attestation),
            legal: Some(true),
            year: item.year.clone(),
            subtitle: item.subtitle.clone(),
            poster: item.poster.clone(),
        });
        Ok(out)
    }
}

#[doc(hidden)]
pub fn lucene_escape_for_test(s: &str) -> String { lucene_escape(s) }

fn lucene_escape(s: &str) -> String {
    const SPECIAL: &[char] = &['+', '-', '&', '|', '!', '(', ')', '{', '}', '[', ']', '^', '"', '~', '*', '?', ':', '\\', '/'];
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.trim().chars() {
        if SPECIAL.contains(&c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

fn map_reqwest_error(e: reqwest::Error) -> ProviderError {
    if e.is_timeout() {
        ProviderError::Timeout
    } else if e.is_connect() {
        ProviderError::Upstream("connection failed".into())
    } else if e.is_redirect() {
        ProviderError::Upstream("unexpected redirect".into())
    } else {
        ProviderError::Upstream("upstream request failed".into())
    }
}

async fn read_body_limited(mut resp: reqwest::Response, limit: usize) -> Result<Vec<u8>, ProviderError> {
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(map_reqwest_error)? {
        if buf.len() + chunk.len() > limit {
            return Err(ProviderError::BadResponse("upstream body exceeds size limit".into()));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

#[async_trait]
impl SourceProvider for DeclarativeProvider {
    fn descriptor(&self) -> &ProviderDescriptor {
        &self.descriptor
    }

    async fn search(
        &self,
        q: &SearchQuery,
        cx: &CallCtx,
    ) -> Result<Vec<CatalogItem>, ProviderError> {
        self.search_row(q, None, cx).await
    }

    async fn resolve(
        &self,
        item: &CatalogItem,
        cx: &CallCtx,
    ) -> Result<Vec<StreamCandidate>, ProviderError> {
        if item.item_id.trim().is_empty() {
            return Err(ProviderError::NotFound);
        }
        if let Some(list) = &self.item_allowlist {
            if !list.contains(item.item_id.trim()) {
                // Not curated by this provider: no upstream call, no candidate.
                return Ok(Vec::new());
            }
        }
        let mut out = Vec::new();
        let mut first_err: Option<ProviderError> = None;
        for idx in 0..self.manifest.actions.len() {
            match self.resolve_action(idx, item, cx).await {
                Ok(mut c) => out.append(&mut c),
                Err(ProviderError::Cancelled) | Err(ProviderError::Timeout) => return Err(ProviderError::Timeout),
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(e);
                    }
                }
            }
        }
        if out.is_empty() {
            if let Some(e) = first_err {
                return Err(e);
            }
            // Not an error: the item exists but has no matching open stream.
            return Ok(Vec::new());
        }
        Ok(out)
    }

    async fn resolve_id(
        &self,
        item_id: &str,
        cx: &CallCtx,
    ) -> Result<Vec<StreamCandidate>, ProviderError> {
        let item = CatalogItem {
            item_id: item_id.to_string(),
            title: String::new(),
            subtitle: None,
            year: None,
            poster: None,
            kind: None,
        };
        let mut out = self.resolve(&item, cx).await?;
        // Best-effort title from `/metadata/title` when the response carries it:
        // provider-level enrichment is optional; caller fills item fields.
        for c in &mut out {
            if c.title.is_empty() {
                c.title = item_id.to_string();
            }
        }
        Ok(out)
    }
}

/// Decode helper mirrored from `percent_encoding` for tests of round-tripping.
pub fn decode(s: &str) -> String {
    percent_decode_str(s).decode_utf8_lossy().into_owned()
}

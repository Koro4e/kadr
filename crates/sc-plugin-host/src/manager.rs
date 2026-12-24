//! `PluginManager`: local registry + lifecycle for KADR plugins (MVP).
//!
//! * scans `plugins/` and `<data_dir>/plugins` (or a single `SC_PLUGINS_DIR`);
//! * parses v1 manifests with the untouched strict `sc_plugins::parse_manifest`
//!   and v2 manifests with [`crate::manifest_v2::parse_manifest_v2`];
//! * keeps the user's enabled/disabled preference in an atomically written
//!   `state.json` (tmp file + rename) that survives restarts;
//! * never executes plugin code: wasm/sidecar entries are read-only metadata,
//!   secrets are not stored, health is a stub returning `ok`/`unknown`.

use crate::logs::{LogEntry, LogLevel, RingLog, DEFAULT_LOG_CAPACITY, DEFAULT_LOG_FILE_BYTES};
use crate::manifest_v2::{
    parse_manifest_v2_with_limits, validate_host, v1_capabilities, validate_plugin_version,
    HostLimits, Kind, ManifestV2, Runtime, HOST_API_VERSION, MAX_MANIFEST_BYTES,
};
use crate::manifest_v3::{self, parse_manifest_v3_with_limits, ManifestV3, SourceKind};
use chrono::{SecondsFormat, Utc};
use sc_plugins::{parse_manifest, Capability, Manifest, ManifestError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const MANIFEST_FILE: &str = "kadr.plugin.json";
pub const STATE_FILE: &str = "state.json";
pub const STATE_VERSION: u32 = 1;
pub const LOGS_DIR: &str = "logs";
pub const PLUGINS_DIR_ENV: &str = "SC_PLUGINS_DIR";

/// Plugin health as reported by the stub health-check.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Health {
    Ok,
    Unknown,
    Degraded,
    Down,
}

impl Health {
    pub fn as_str(&self) -> &'static str {
        match self {
            Health::Ok => "ok",
            Health::Unknown => "unknown",
            Health::Degraded => "degraded",
            Health::Down => "down",
        }
    }
}

/// Lifecycle state exposed in API and logs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PluginState {
    Enabled,
    Disabled,
    Invalid,
    Quarantined,
}

impl PluginState {
    pub fn as_str(&self) -> &'static str {
        match self {
            PluginState::Enabled => "enabled",
            PluginState::Disabled => "disabled",
            PluginState::Invalid => "invalid",
            PluginState::Quarantined => "quarantined",
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum PluginError {
    #[error("плагин '{0}' не найден")]
    NotFound(String),
    #[error("плагин '{id}' невалиден: {reason}")]
    InvalidPlugin { id: String, reason: String },
    #[error("ошибка хранилища плагинов: {0}")]
    Storage(String),
}

impl PluginError {
    pub fn code(&self) -> &'static str {
        match self {
            PluginError::NotFound(_) => "not_found",
            PluginError::InvalidPlugin { .. } => "invalid_plugin",
            PluginError::Storage(_) => "internal",
        }
    }

    pub fn reason(&self) -> String {
        self.to_string()
    }
}

/// Parsed manifest of a valid plugin.
#[derive(Debug, Clone)]
pub enum ParsedManifest {
    V1(Box<Manifest>),
    V2(Box<ManifestV2>),
    V3(Box<ManifestV3>),
}

impl ParsedManifest {
    pub fn schema_version(&self) -> u32 {
        match self {
            ParsedManifest::V1(_) => 1,
            ParsedManifest::V2(_) => 2,
            ParsedManifest::V3(_) => 3,
        }
    }
}

/// Valid, parsed plugin package.
#[derive(Debug, Clone)]
pub struct ValidPlugin {
    pub id: String,
    pub name: String,
    pub version: String,
    pub api_version: String,
    pub runtime: Runtime,
    pub kinds: Vec<Kind>,
    pub capabilities: Vec<String>,
    pub description: Option<sc_core::LocalizedText>,
    pub homepage: Option<String>,
    pub license: Option<String>,
    pub icon: Option<String>,
    pub hosts: Vec<String>,
    pub local_network: bool,
    pub storage_kv: bool,
    pub storage_quota_kb: Option<u64>,
    pub secrets_read: Vec<String>,
    pub secret_config_keys: Vec<String>,
    pub config_schema: Option<Value>,
    pub limits: Option<Value>,
    /// v3 provenance class (`None` for v1/v2 manifests).
    pub source_kind: Option<SourceKind>,
    /// `community` for local packages (v3); v1/v2 are untrusted local files too.
    pub trust: &'static str,
    /// What enabling does: `declarative` (v1 code-less data used by the engine),
    /// `none` (v3: registration + settings only; no execution, streams or fetches).
    pub execution_mode: &'static str,
    pub region_allowlist: Vec<String>,
    /// Hosts that passed review for this class. For local community packages
    /// these are self-declared manifest hosts (never `verified`).
    pub verified_hosts: Vec<String>,
    pub prerelease: bool,
    pub diagnostics: Vec<String>,
    pub availability: Option<Value>,
    pub manifest: ParsedManifest,
    pub raw: String,
    /// Package directory relative to the scan root it came from.
    pub dir: PathBuf,
}

#[derive(Debug, Clone)]
pub struct InvalidPlugin {
    pub id: String,
    pub dir: PathBuf,
    pub raw: Option<String>,
    pub error: String,
}

#[derive(Debug, Clone)]
pub enum Loaded {
    Valid(Box<ValidPlugin>),
    Invalid(InvalidPlugin),
}

/// Public summary of an installed plugin (the `/api/plugins` item shape).
#[derive(Debug, Clone, Serialize)]
pub struct PluginSummary {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(rename = "apiVersion")]
    pub api_version: String,
    #[serde(rename = "schemaVersion")]
    pub schema_version: u32,
    /// v3: legal-basis class (public_domain | official_embed | official_api | own_server | availability_only).
    #[serde(rename = "sourceKind")]
    pub source_kind: Option<String>,
    /// v3: `community` for local packages; `verified` requires a signed registry index (not in this MVP).
    pub trust: Option<&'static str>,
    /// v3: `none` — при enable плагин только регистрируется (без исполнения, потоков и сетевых вызовов).
    #[serde(rename = "executionMode")]
    pub execution_mode: Option<&'static str>,
    pub prerelease: bool,
    pub runtime: Runtime,
    pub kinds: Vec<String>,
    pub capabilities: Vec<String>,
    pub enabled: bool,
    pub valid: bool,
    pub state: PluginState,
    pub health: Health,
    #[serde(rename = "healthCheckedAt")]
    pub health_checked_at: Option<String>,
    pub description: Option<sc_core::LocalizedText>,
    pub homepage: Option<String>,
    pub license: Option<String>,
    pub icon: Option<String>,
    pub permissions: Value,
    #[serde(rename = "permissionsSummary")]
    pub permissions_summary: Vec<String>,
    #[serde(rename = "configSchema")]
    pub config_schema: Option<Value>,
    pub limits: Option<Value>,
    #[serde(rename = "lastError")]
    pub last_error: Option<String>,
    /// Directory of the package (informational; never used as a URL).
    pub dir: String,
}

/// Summary plus the raw manifest JSON.
#[derive(Debug, Clone, Serialize)]
pub struct PluginDetail {
    #[serde(flatten)]
    pub summary: PluginSummary,
    pub manifest: Option<Value>,
    /// v3: introspection (kinds, capabilities, runtime, executionMode, trust, configSchema, limits, availability).
    pub introspection: Option<Value>,
    /// v3: provenance summary (source_kind, trust, rights_basis, terms_url, regions, review, takedown).
    pub provenance: Option<Value>,
    /// v3: informational notes (community trust, prerelease).
    pub diagnostics: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RescanReport {
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub changed: Vec<String>,
    pub total: usize,
    #[serde(rename = "scannedAt")]
    pub scanned_at: String,
    pub plugins: Vec<PluginSummary>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EnableResult {
    pub changed: bool,
    pub plugin: PluginSummary,
}

/// Enabled, valid declarative provider for the source engine.
#[derive(Debug, Clone)]
pub struct ActiveProvider {
    pub id: String,
    pub name: String,
    pub version: String,
    pub manifest: Manifest,
    /// Path to the package's `kadr.plugin.json` (raw JSON for additive fields).
    pub path: PathBuf,
}

/// One installed package in memory.
#[derive(Debug)]
struct Installed {
    loaded: Loaded,
    source: PathBuf,
    fingerprint: String,
    enabled: bool,
    quarantined: bool,
    health: Health,
    health_checked_at: Option<String>,
    last_error: Option<String>,
    logs: RingLog,
}

impl Installed {
    fn summary(&self) -> PluginSummary {
        match &self.loaded {
            Loaded::Valid(valid) => {
                let (state, enabled) = if self.quarantined {
                    (PluginState::Quarantined, false)
                } else if self.enabled {
                    (PluginState::Enabled, true)
                } else {
                    (PluginState::Disabled, false)
                };
                let quota_kb = valid.storage_quota_kb.unwrap_or(1024);
                PluginSummary {
                    id: valid.id.clone(),
                    name: valid.name.clone(),
                    version: valid.version.clone(),
                    api_version: valid.api_version.clone(),
                    schema_version: valid.manifest.schema_version(),
                    runtime: valid.runtime,
                    kinds: valid.kinds.iter().map(|k| k.as_str().to_string()).collect(),
                    capabilities: valid.capabilities.clone(),
                    enabled,
                    valid: true,
                    state,
                    health: self.health,
                    health_checked_at: self.health_checked_at.clone(),
                    description: valid.description.clone(),
                    homepage: valid.homepage.clone(),
                    license: valid.license.clone(),
                    icon: valid.icon.clone(),
                    permissions: json!({
                        "network": {
                            "hosts": valid.hosts,
                            "localNetwork": valid.local_network,
                            "localNetworkAllowed": false,
                        },
                        "storage": {"kv": valid.storage_kv, "quotaKb": if valid.storage_kv { Some(quota_kb) } else { None }},
                        "secrets": {"read": valid.secrets_read},
                    }),
                    permissions_summary: permissions_summary(valid),
                    config_schema: valid.config_schema.clone(),
                    limits: valid.limits.clone(),
                    last_error: self.last_error.clone(),
                    dir: valid.dir.display().to_string(),
                    source_kind: valid.source_kind.map(|k| k.as_str().to_string()),
                    trust: (valid.manifest.schema_version() >= 3).then_some(valid.trust),
                    execution_mode: (valid.manifest.schema_version() >= 3).then_some(valid.execution_mode),
                    prerelease: valid.prerelease,
                }
            }
            Loaded::Invalid(invalid) => PluginSummary {
                id: invalid.id.clone(),
                name: dir_name(&invalid.dir),
                version: String::new(),
                api_version: String::new(),
                schema_version: 0,
                runtime: Runtime::Declarative,
                kinds: Vec::new(),
                capabilities: Vec::new(),
                enabled: false,
                valid: false,
                state: PluginState::Invalid,
                health: Health::Unknown,
                health_checked_at: None,
                description: None,
                homepage: None,
                license: None,
                icon: None,
                permissions: json!({"network": {"hosts": [], "localNetwork": false, "localNetworkAllowed": false}, "storage": {"kv": false, "quotaKb": null}, "secrets": {"read": []}}),
                permissions_summary: Vec::new(),
                config_schema: None,
                limits: None,
                last_error: Some(self.last_error.clone().unwrap_or_else(|| invalid.error.clone())),
                dir: invalid.dir.display().to_string(),
                source_kind: None,
                trust: None,
                execution_mode: None,
                prerelease: false,
            },
        }
    }

    fn manifest_value(&self) -> Option<Value> {
        match &self.loaded {
            Loaded::Valid(valid) => serde_json::from_str(&valid.raw).ok(),
            _ => None,
        }
    }

    /// v3 introspection (kinds, capabilities, runtime, executionMode, trust, configSchema, limits, availability).
    fn introspection(&self) -> Option<Value> {
        match &self.loaded {
            Loaded::Valid(valid) => v3_introspection(valid),
            _ => None,
        }
    }

    /// v3 provenance summary; `None` for v1/v2 (no legal provenance fields).
    fn provenance(&self) -> Option<Value> {
        match &self.loaded {
            Loaded::Valid(valid) => match &valid.manifest {
                ParsedManifest::V3(manifest) => serde_json::to_value(manifest.provenance()).ok(),
                _ => None,
            },
            _ => None,
        }
    }
}

fn v3_introspection(valid: &ValidPlugin) -> Option<Value> {
    match &valid.manifest {
        ParsedManifest::V3(manifest) => Some(Value::Object(manifest_v3::introspection(manifest))),
        _ => None,
    }
}

fn dir_name(dir: &Path) -> String {
    dir.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| dir.display().to_string())
}

fn permissions_summary(valid: &ValidPlugin) -> Vec<String> {
    let mut out = Vec::new();
    for host in &valid.hosts {
        out.push(format!("network: {host}"));
    }
    if valid.local_network {
        out.push("network: local_network (только с согласия пользователя)".into());
    }
    if valid.hosts.is_empty() && !valid.local_network {
        out.push("network: нет доступа к сети".into());
    }
    if valid.storage_kv {
        out.push(format!(
            "storage: kv (квота {} КБ)",
            valid.storage_quota_kb.unwrap_or(1024)
        ));
    }
    if !valid.secrets_read.is_empty() {
        out.push(format!("secrets: read [{}]", valid.secrets_read.join(", ")));
    }
    if valid.source_kind == Some(SourceKind::OfficialApi) {
        out.push(format!(
            "verified hosts: self-declared community ({})",
            if valid.verified_hosts.is_empty() { "нет".to_string() } else { valid.verified_hosts.join(", ") }
        ));
    }
    out.push("filesystem: нет доступа".into());
    out
}

fn sanitize_file_stem(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .take(80)
        .collect()
}

/// Per-plugin persisted preference.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredPluginState {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub quarantined: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PersistedState {
    pub version: u32,
    #[serde(default)]
    pub plugins: BTreeMap<String, StoredPluginState>,
}

impl Default for PersistedState {
    fn default() -> Self {
        Self {
            version: STATE_VERSION,
            plugins: BTreeMap::new(),
        }
    }
}

struct Inner {
    plugins: BTreeMap<String, Installed>,
    state: PersistedState,
}

/// Registry and lifecycle facade. All methods take `&self`; internal state is
/// behind a mutex, so the manager is `Send + Sync` and cheap to share (Arc).
pub struct PluginManager {
    root: PathBuf,
    dirs: Vec<PathBuf>,
    state_path: PathBuf,
    logs_dir: PathBuf,
    host_limits: HostLimits,
    log_capacity: usize,
    log_file_bytes: usize,
    inner: Mutex<Inner>,
}

impl std::fmt::Debug for PluginManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PluginManager")
            .field("root", &self.root)
            .field("dirs", &self.dirs)
            .field("state_path", &self.state_path)
            .finish()
    }
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// Resolve the plugin root directory. `SC_PLUGINS_DIR` wins; otherwise
/// `<data_dir>/plugins`.
pub fn resolve_root(data_dir: &Path) -> PathBuf {
    match std::env::var_os(PLUGINS_DIR_ENV) {
        Some(value) if !value.is_empty() => PathBuf::from(value),
        _ => data_dir.join("plugins"),
    }
}

/// Scan directories: `SC_PLUGINS_DIR` if set, otherwise `<root>` (the
/// data-dir `plugins/` folder) followed by `./plugins` of the working
/// directory when it differs. Earlier directories win on duplicate ids.
pub fn resolve_dirs(root: &Path, cwd: &Path) -> Vec<PathBuf> {
    if let Some(value) = std::env::var_os(PLUGINS_DIR_ENV).filter(|v| !v.is_empty()) {
        return vec![PathBuf::from(value)];
    }
    let mut dirs = vec![root.to_path_buf()];
    let cwd_plugins = cwd.join("plugins");
    let same = |a: &Path, b: &Path| match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a == b,
    };
    if !same(&cwd_plugins, root) {
        dirs.push(cwd_plugins);
    }
    dirs
}

impl PluginManager {
    /// Create a manager rooted at `root` (state, logs) and scan `<root>` plus
    /// `./plugins` of the current working directory (unless `SC_PLUGINS_DIR`
    /// overrides the scan root).
    pub fn new(root: &Path) -> Self {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        Self::with_dirs(root, resolve_dirs(root, &cwd))
    }

    /// Create a manager and scan exactly `dirs` (in priority order).
    pub fn with_dirs(root: &Path, dirs: Vec<PathBuf>) -> Self {
        Self::with_options(
            root,
            dirs,
            HostLimits::default(),
            DEFAULT_LOG_CAPACITY,
            DEFAULT_LOG_FILE_BYTES,
        )
    }

    /// Full constructor used by tests to exercise rotation limits.
    pub fn with_options(
        root: &Path,
        dirs: Vec<PathBuf>,
        host_limits: HostLimits,
        log_capacity: usize,
        log_file_bytes: usize,
    ) -> Self {
        let state_path = root.join(STATE_FILE);
        let logs_dir = root.join(LOGS_DIR);
        let state = Self::load_state_file(&state_path).unwrap_or_default();
        let manager = Self {
            root: root.to_path_buf(),
            dirs,
            state_path,
            logs_dir,
            host_limits,
            log_capacity,
            log_file_bytes,
            inner: Mutex::new(Inner {
                plugins: BTreeMap::new(),
                state,
            }),
        };
        manager.rescan();
        manager
    }

    /// Manager for the server: state and logs live under `<data_dir>/plugins`
    /// (or `SC_PLUGINS_DIR` when set). Package folders are scanned from:
    /// `SC_PLUGINS_DIR` alone when set, otherwise `<data_dir>/plugins`,
    /// `./plugins` of the process working directory, and `plugins/` in the
    /// project root inferred from the executable location (parent of the
    /// nearest `target` ancestor folder: `target/debug/sc.exe`,
    /// `target/<custom>/debug/sc.exe`). This keeps the local `plugins/` folder
    /// discoverable even when the server process was started with a different
    /// working directory (service, wrapper, tests).
    pub fn from_env(data_dir: &Path) -> Self {
        let root = resolve_root(data_dir);
        if std::env::var_os(PLUGINS_DIR_ENV).is_some_and(|v| !v.is_empty()) {
            return Self::with_dirs(&root, vec![root.clone()]);
        }
        let mut dirs: Vec<PathBuf> = vec![root.clone()];
        let push_unique = |candidate: PathBuf, dirs: &mut Vec<PathBuf>| {
            let same = |a: &Path, b: &Path| match (fs::canonicalize(a), fs::canonicalize(b)) {
                (Ok(x), Ok(y)) => x == y,
                _ => a == b,
            };
            if !dirs.iter().any(|existing| same(existing, &candidate)) {
                dirs.push(candidate);
            }
        };
        if let Ok(cwd) = std::env::current_dir() {
            push_unique(cwd.join("plugins"), &mut dirs);
        }
        if let Ok(exe) = std::env::current_exe() {
            // target/debug/sc.exe, target/<custom-dir>/debug/sc.exe or
            // target/release/sc.exe: the project root is the parent of the
            // nearest ancestor folder named `target`.
            let project_root = exe
                .ancestors()
                .skip(1)
                .take_while(|ancestor| ancestor.file_name().is_some())
                .find(|ancestor| {
                    ancestor
                        .file_name()
                        .is_some_and(|name| name.eq_ignore_ascii_case("target"))
                })
                .and_then(Path::parent)
                .map(Path::to_path_buf);
            if let Some(project_root) = project_root {
                push_unique(project_root.join("plugins"), &mut dirs);
            }
        }
        Self::with_dirs(&root, dirs)
    }

    /// Read-only manager for tests that must not scan `./plugins` or read
    /// process environment: scans only `plugins_dir`, state in `state_dir`.
    pub fn for_tests(state_dir: &Path, plugins_dir: &Path) -> Self {
        Self::with_dirs(state_dir, vec![plugins_dir.to_path_buf()])
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn dirs(&self) -> &[PathBuf] {
        &self.dirs
    }

    pub fn state_path(&self) -> &Path {
        &self.state_path
    }

    pub fn logs_dir(&self) -> &Path {
        &self.logs_dir
    }

    pub fn host_limits(&self) -> &HostLimits {
        &self.host_limits
    }

    fn load_state_file(path: &Path) -> Result<PersistedState, String> {
        match fs::read(path) {
            Ok(bytes) => {
                let state: PersistedState = serde_json::from_slice(&bytes)
                    .map_err(|e| format!("state.json повреждён: {e}"))?;
                if state.version != STATE_VERSION {
                    return Err(format!("state.json: неподдерживаемая версия {}", state.version));
                }
                Ok(state)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(PersistedState::default()),
            Err(e) => Err(format!("state.json не читается: {e}")),
        }
    }

    /// Persist `state.json` atomically: write to a temp file in the same
    /// directory, fsync, then rename over the target.
    fn write_state_atomic(&self, state: &PersistedState) -> Result<(), PluginError> {
        fs::create_dir_all(&self.root).map_err(|e| PluginError::Storage(e.to_string()))?;
        let body = serde_json::to_vec_pretty(state).map_err(|e| PluginError::Storage(e.to_string()))?;
        let tmp = self
            .root
            .join(format!(".state.json.tmp-{}-{}", std::process::id(), Utc::now().timestamp_nanos_opt().unwrap_or(0)));
        {
            use std::io::Write;
            let mut file = fs::File::create(&tmp).map_err(|e| PluginError::Storage(e.to_string()))?;
            file.write_all(&body)
                .and_then(|_| file.write_all(b"\n"))
                .and_then(|_| file.sync_all())
                .map_err(|e| {
                    let _ = fs::remove_file(&tmp);
                    PluginError::Storage(e.to_string())
                })?;
        }
        let mut last_err = None;
        for _ in 0..3 {
            match fs::rename(&tmp, &self.state_path) {
                Ok(()) => {
                    last_err = None;
                    break;
                }
                Err(e) => {
                    last_err = Some(e);
                    std::thread::sleep(std::time::Duration::from_millis(15));
                }
            }
        }
        if let Some(e) = last_err {
            let _ = fs::remove_file(&tmp);
            return Err(PluginError::Storage(e.to_string()));
        }
        Ok(())
    }

    fn new_log(&self, id: &str) -> RingLog {
        let file = self.logs_dir.join(format!("{}.log", sanitize_file_stem(id)));
        RingLog::new(self.log_capacity, self.log_file_bytes, Some(file))
    }

    /// Scan configured directories, rebuild the registry, merge persisted
    /// preferences and return what changed since the previous scan.
    pub fn rescan(&self) -> RescanReport {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let scan = self.scan_dirs(&inner.state);
        let mut added = Vec::new();
        let mut changed = Vec::new();
        let mut removed = Vec::new();
        for (id, fresh) in &scan {
            match inner.plugins.get(id) {
                None => added.push(id.clone()),
                Some(old) if old.fingerprint != fresh.fingerprint => changed.push(id.clone()),
                Some(_) => {}
            }
        }
        for id in inner.plugins.keys() {
            if !scan.contains_key(id) {
                removed.push(id.clone());
            }
        }
        inner.plugins = scan;
        added.sort();
        changed.sort();
        removed.sort();
        drop(inner);
        for id in &added {
            let _ = self.log(id, LogLevel::Info, "плагин обнаружен и зарегистрирован");
        }
        for id in &changed {
            let _ = self.log(id, LogLevel::Info, "манифест изменён — плагин перечитан");
        }
        let plugins = self.list();
        let total = plugins.len();
        RescanReport {
            added,
            removed,
            changed,
            total,
            scanned_at: now_iso(),
            plugins,
        }
    }

    fn scan_dirs(&self, state: &PersistedState) -> BTreeMap<String, Installed> {
        let mut plugins: BTreeMap<String, Installed> = BTreeMap::new();
        for dir in &self.dirs {
            let entries = match fs::read_dir(dir) {
                Ok(entries) => entries,
                Err(_) => continue,
            };
            let mut package_dirs: Vec<PathBuf> = entries
                .filter_map(|entry| entry.ok())
                .filter_map(|entry| {
                    let path = entry.path();
                    let file_type = entry.file_type().ok()?;
                    // Never follow symlinked package directories out of the root.
                    if file_type.is_symlink() || !file_type.is_dir() {
                        return None;
                    }
                    let name = entry.file_name().to_string_lossy().into_owned();
                    // Hidden/bookkeeping folders: `.git`, `.tmp-*`, `_registry`
                    // (registry metadata, not a plugin package). Plugin ids
                    // always start with a lowercase letter or a digit.
                    if name.starts_with('.') || name.starts_with('_') {
                        return None;
                    }
                    // Our own `logs/` folder may live inside the scanned root
                    // (when the state dir doubles as the plugins dir) or inside
                    // a package dir; it is never a plugin package.
                    if name == LOGS_DIR {
                        return None;
                    }
                    Some(path)
                })
                .collect();
            package_dirs.sort();
            for package_dir in package_dirs {
                let mut loaded = self.load_package(&package_dir);
                attach_package_dir(&mut loaded, &package_dir);
                let (id, raw_fingerprint) = match &loaded {
                    Loaded::Valid(valid) => (valid.id.clone(), valid.raw.clone()),
                    Loaded::Invalid(invalid) => (invalid.id.clone(), format!("invalid:{:?}", invalid.error)),
                };
                let fingerprint = {
                    use std::collections::hash_map::DefaultHasher;
                    use std::hash::{Hash, Hasher};
                    let mut hasher = DefaultHasher::new();
                    (raw_fingerprint, package_dir.display().to_string()).hash(&mut hasher);
                    format!("{:016x}", hasher.finish())
                };
                let (key, loaded, real_id) = if plugins.contains_key(&id) {
                    // Duplicate id: keep the winner, register the loser under a
                    // synthetic invalid key so the user sees the conflict.
                    let winner = &plugins[&id];
                    let dir_label = package_dir
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "package".into());
                    let error = format!(
                        "дублирующийся id '{id}': уже установлен из {}",
                        winner.source.display()
                    );
                    let synthetic = format!("{id}@duplicate:{dir_label}");
                    let loser = match loaded {
                        Loaded::Valid(valid) => Loaded::Invalid(InvalidPlugin {
                            id: synthetic.clone(),
                            dir: package_dir.clone(),
                            raw: Some(valid.raw.clone()),
                            error,
                        }),
                        Loaded::Invalid(mut invalid) => {
                            invalid.id = synthetic.clone();
                            invalid.error = error;
                            Loaded::Invalid(invalid)
                        }
                    };
                    (synthetic, loser, None)
                } else {
                    (id.clone(), loaded, Some(id.clone()))
                };
                let state_entry = real_id
                    .as_ref()
                    .and_then(|real| state.plugins.get(real))
                    .cloned()
                    .unwrap_or_default();
                let (enabled, quarantined, health, health_checked_at, last_error) = match &loaded {
                    Loaded::Valid(_) => {
                        if state_entry.quarantined {
                            (state_entry.enabled, true, Health::Down, Some(now_iso()), Some("плагин в карантине".to_string()))
                        } else if state_entry.enabled {
                            // Health stub for an active valid plugin: ok at registration.
                            (true, false, Health::Ok, Some(now_iso()), None)
                        } else {
                            (false, false, Health::Unknown, None, None)
                        }
                    }
                    Loaded::Invalid(invalid) => (state_entry.enabled, state_entry.quarantined, Health::Unknown, None, Some(invalid.error.clone())),
                };
                let logs = self.new_log(&key);
                plugins.insert(
                    key,
                    Installed {
                        loaded,
                        source: package_dir.join(MANIFEST_FILE),
                        fingerprint,
                        enabled,
                        quarantined,
                        health,
                        health_checked_at,
                        last_error,
                        logs,
                    },
                );
            }
        }
        plugins
    }

    fn load_package(&self, package_dir: &Path) -> Loaded {
        let manifest_path = package_dir.join(MANIFEST_FILE);
        let dir_label = dir_name(package_dir);
        let invalid = |id: String, raw: Option<String>, error: String| {
            Loaded::Invalid(InvalidPlugin {
                id,
                dir: package_dir.to_path_buf(),
                raw,
                error,
            })
        };
        let meta = match fs::symlink_metadata(&manifest_path) {
            Ok(meta) => meta,
            Err(_) => {
                return invalid(
                    dir_label.clone(),
                    None,
                    format!("{MANIFEST_FILE} не найден в папке пакета"),
                );
            }
        };
        if meta.file_type().is_symlink() || !meta.file_type().is_file() {
            return invalid(
                dir_label.clone(),
                None,
                format!("{MANIFEST_FILE} должен быть обычным файлом внутри пакета"),
            );
        }
        if meta.len() as usize > MAX_MANIFEST_BYTES {
            // Do not read an oversized file into memory.
            return invalid(
                dir_label.clone(),
                None,
                format!(
                    "манифест слишком большой: {} байт (лимит {MAX_MANIFEST_BYTES})",
                    meta.len()
                ),
            );
        }
        let mut bytes = Vec::new();
        let read = fs::File::open(&manifest_path)
            .and_then(|file| file.take((MAX_MANIFEST_BYTES + 1) as u64).read_to_end(&mut bytes));
        if let Err(e) = read {
            return invalid(dir_label.clone(), None, format!("не удалось прочитать манифест: {e}"));
        }
        if bytes.len() > MAX_MANIFEST_BYTES {
            return invalid(
                dir_label.clone(),
                None,
                format!("манифест превышает лимит {MAX_MANIFEST_BYTES} байт"),
            );
        }
        let raw = match String::from_utf8(bytes) {
            Ok(text) => text,
            Err(_) => return invalid(dir_label.clone(), None, "манифест не является корректным UTF-8".into()),
        };
        let stripped = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
        let schema_version = serde_json::from_str::<Value>(stripped)
            .ok()
            .and_then(|v| v.get("schema_version").and_then(|s| s.as_u64()));
        let parsed: Result<Loaded, (String, String)> = match schema_version {
            Some(1) => self.parse_v1(&raw),
            Some(2) => self.parse_v2(&raw),
            Some(3) => self.parse_v3(&raw),
            Some(other) => Err((
                dir_label.clone(),
                format!("неподдерживаемая schema_version {other} (хост понимает 1, 2 и 3)"),
            )),
            None => Err((
                dir_label.clone(),
                "отсутствует или некорректен schema_version (ожидается 1, 2 или 3)".into(),
            )),
        };
        match parsed {
            Ok(loaded) => loaded,
            Err((id, error)) => invalid(id, Some(raw), error),
        }
    }

    fn display_id_from_raw(raw: &str, fallback: &str) -> String {
        serde_json::from_str::<Value>(raw.strip_prefix('\u{feff}').unwrap_or(raw))
            .ok()
            .and_then(|v| v.get("id").and_then(|id| id.as_str()).map(str::to_string))
            .filter(|id| !id.is_empty() && id.len() <= 80 && !id.contains('/') && !id.contains('@'))
            .unwrap_or_else(|| fallback.to_string())
    }

    fn parse_v1(&self, raw: &str) -> Result<Loaded, (String, String)> {
        let stripped = raw.strip_prefix('\u{feff}').unwrap_or(raw);
        let cand_id = Self::display_id_from_raw(raw, "invalid-package");
        let manifest = parse_manifest(raw).map_err(|e| (cand_id.clone(), v1_error(&e)))?;
        let id = manifest.id.clone();
        let err = |msg: String| -> Result<Loaded, (String, String)> { Err((id.clone(), msg)) };
        // Host policy applies to v1 as well: no IPs, local names, wildcards or
        // torrent/DRM hosts.
        for host in &manifest.permissions.network.hosts {
            if let Err(reason) = validate_host(host, Runtime::Declarative) {
                return err(format!("политика хостов: {reason}"));
            }
        }
        if let Err(e) = validate_plugin_version(&manifest.version) {
            return err(v1_error(&e));
        }
        let _ = stripped;
        Ok(Loaded::Valid(Box::new(ValidPlugin {
            id: id.clone(),
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            api_version: HOST_API_VERSION.to_string(),
            runtime: Runtime::Declarative,
            kinds: vec![Kind::SourceProvider],
            capabilities: v1_capabilities(&manifest),
            description: manifest.description.clone(),
            homepage: manifest.homepage.clone(),
            license: None,
            icon: None,
            hosts: manifest.permissions.network.hosts.clone(),
            local_network: manifest.permissions.network.local_network,
            storage_kv: false,
            storage_quota_kb: None,
            secrets_read: Vec::new(),
            secret_config_keys: manifest.config.iter().filter(|f| f.secret).map(|f| f.key.clone()).collect(),
            config_schema: Some(v1_config_schema(&manifest)),
            limits: Some(json!({
                "timeoutMs": manifest.requests_timeout_cap().min(self.host_limits.max_timeout_ms),
                "source": "v1: потолок хоста, таймауты задаются в запросах rows/actions",
            })),
            source_kind: None,
            trust: "community",
            execution_mode: "declarative",
            region_allowlist: Vec::new(),
            verified_hosts: Vec::new(),
            prerelease: manifest.version.contains('-'),
            diagnostics: Vec::new(),
            availability: None,
            manifest: ParsedManifest::V1(Box::new(manifest)),
            raw: stripped.to_string(),
            dir: PathBuf::new(),
        })))
    }

    fn parse_v2(&self, raw: &str) -> Result<Loaded, (String, String)> {
        let cand_id = Self::display_id_from_raw(raw, "invalid-package");
        let manifest = parse_manifest_v2_with_limits(raw, &self.host_limits)
            .map_err(|e| (cand_id.clone(), format!("v2: {}", v1_error(&e))))?;
        let id = manifest.id.clone();
        Ok(Loaded::Valid(Box::new(ValidPlugin {
            id,
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            api_version: manifest.api_version.clone(),
            runtime: manifest.runtime(),
            kinds: manifest
                .kinds
                .iter()
                .map(|k| match k {
                    crate::manifest_v2::Kind::Embed => Kind::Embed,
                    crate::manifest_v2::Kind::Availability => Kind::Availability,
                    other => *other,
                })
                .collect(),
            capabilities: manifest.capabilities.clone(),
            description: manifest.description_text(),
            homepage: manifest.homepage.clone(),
            license: manifest.license.clone(),
            icon: manifest.icon.clone(),
            hosts: manifest.permissions.network.hosts.clone(),
            local_network: manifest.permissions.network.local_network,
            storage_kv: manifest.permissions.storage.kv,
            storage_quota_kb: manifest.permissions.storage.quota_kb,
            secrets_read: manifest.permissions.secrets.read.clone(),
            secret_config_keys: manifest.secret_config_keys(),
            config_schema: manifest.config_schema.clone(),
            limits: manifest.limits.as_ref().map(|l| {
                json!({
                    "timeoutMs": l.timeout_ms.unwrap_or(self.host_limits.max_timeout_ms),
                    "maxMemoryMb": l.max_memory_mb,
                    "maxRequests": l.max_requests,
                })
            }),
            source_kind: None,
            trust: "community",
            execution_mode: "declarative",
            region_allowlist: Vec::new(),
            verified_hosts: Vec::new(),
            prerelease: manifest.version.contains('-'),
            diagnostics: Vec::new(),
            availability: None,
            manifest: ParsedManifest::V2(Box::new(manifest)),
            raw: raw.strip_prefix('\u{feff}').unwrap_or(raw).to_string(),
            dir: PathBuf::new(),
        })))
    }

    fn parse_v3(&self, raw: &str) -> Result<Loaded, (String, String)> {
        let cand_id = Self::display_id_from_raw(raw, "invalid-package");
        let manifest = parse_manifest_v3_with_limits(raw, &self.host_limits)
            .map_err(|e| (cand_id.clone(), format!("v3: {}", v1_error(&e))))?;
        let id = manifest.id.clone();
        let limits = serde_json::to_value(&manifest.limits).unwrap_or(Value::Null);
        let mut diagnostics = Vec::new();
        if manifest.is_prerelease() {
            diagnostics.push("prerelease: версия с суффиксом (например, community) — не является стабильным релизом".to_string());
        }
        if manifest.trust() != "verified" {
            diagnostics.push("trust=community: локальный пакет не проверен подписанным индексом реестра".to_string());
        }
        Ok(Loaded::Valid(Box::new(ValidPlugin {
            id,
            name: manifest.name.clone(),
            version: manifest.version.clone(),
            api_version: manifest.api_version.clone(),
            runtime: match manifest.runtime() {
                manifest_v3::RuntimeV3::Declarative => Runtime::Declarative,
                manifest_v3::RuntimeV3::Wasm => Runtime::Wasm,
                manifest_v3::RuntimeV3::Sidecar => Runtime::Sidecar,
            },
            kinds: manifest
                .kinds
                .iter()
                .map(|k| match k {
                    manifest_v3::KindV3::SourceProvider => Kind::SourceProvider,
                    manifest_v3::KindV3::Metadata => Kind::Metadata,
                    manifest_v3::KindV3::Subtitles => Kind::Subtitles,
                    manifest_v3::KindV3::Filter => Kind::Filter,
                    manifest_v3::KindV3::Integration => Kind::Integration,
                    manifest_v3::KindV3::UiExtension => Kind::UiExtension,
                    manifest_v3::KindV3::Embed => Kind::Embed,
                    manifest_v3::KindV3::Availability => Kind::Availability,
                })
                .collect(),
            capabilities: manifest.capabilities.clone(),
            description: Some(manifest.description.to_localized()),
            homepage: manifest.homepage.clone(),
            license: manifest.license.clone(),
            icon: manifest.icon.clone(),
            hosts: manifest.permissions.network.hosts.clone(),
            local_network: manifest.permissions.network.local_network,
            storage_kv: manifest.permissions.storage.kv,
            storage_quota_kb: manifest.permissions.storage.quota_kb,
            secrets_read: manifest.permissions.secrets.read.clone(),
            secret_config_keys: manifest.secret_config_keys(),
            config_schema: manifest.config_schema.clone(),
            limits: Some(limits),
            source_kind: Some(manifest.source_kind),
            trust: manifest.trust(),
            execution_mode: manifest.execution_mode(),
            region_allowlist: manifest.region_allowlist.clone(),
            verified_hosts: manifest.permissions.network.hosts.clone(),
            prerelease: manifest.is_prerelease(),
            diagnostics,
            availability: manifest.availability.as_ref().map(|a| serde_json::to_value(a).unwrap_or(Value::Null)),
            manifest: ParsedManifest::V3(Box::new(manifest)),
            raw: raw.strip_prefix('\u{feff}').unwrap_or(raw).to_string(),
            dir: PathBuf::new(),
        })))
    }

    /// List all installed plugins sorted by id (valid and invalid).
    pub fn list(&self) -> Vec<PluginSummary> {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.plugins.values().map(Installed::summary).collect()
    }

    pub fn count(&self) -> usize {
        self.inner.lock().unwrap_or_else(|p| p.into_inner()).plugins.len()
    }

    fn with_plugin<T>(&self, id: &str, f: impl FnOnce(&Installed) -> T) -> Result<T, PluginError> {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner
            .plugins
            .get(id)
            .map(f)
            .ok_or_else(|| PluginError::NotFound(id.to_string()))
    }

    /// Summary plus raw manifest JSON.
    pub fn get(&self, id: &str) -> Result<PluginDetail, PluginError> {
        self.with_plugin(id, |installed| {
            let valid_diagnostics = match &installed.loaded {
                Loaded::Valid(valid) => valid.diagnostics.clone(),
                Loaded::Invalid(_) => Vec::new(),
            };
            PluginDetail {
                summary: installed.summary(),
                manifest: installed.manifest_value(),
                introspection: installed.introspection(),
                provenance: installed.provenance(),
                diagnostics: valid_diagnostics,
            }
        })
    }

    /// Raw parsed v1 manifest of a valid v1 plugin (for the source engine).
    pub fn v1_manifest(&self, id: &str) -> Result<Manifest, PluginError> {
        self.with_plugin(id, |installed| match &installed.loaded {
            Loaded::Valid(valid) => match &valid.manifest {
                ParsedManifest::V1(manifest) => Ok((**manifest).clone()),
                _ => Err(PluginError::InvalidPlugin {
                    id: id.to_string(),
                    reason: "не v1-манифест".into(),
                }),
            },
            Loaded::Invalid(invalid) => Err(PluginError::InvalidPlugin {
                id: id.to_string(),
                reason: invalid.error.clone(),
            }),
        })?
    }

    /// Parsed v3 manifest of a valid v3 plugin (metadata only: nothing is executed).
    pub fn v3_manifest(&self, id: &str) -> Result<ManifestV3, PluginError> {
        self.with_plugin(id, |installed| match &installed.loaded {
            Loaded::Valid(valid) => match &valid.manifest {
                ParsedManifest::V3(manifest) => Ok((**manifest).clone()),
                _ => Err(PluginError::InvalidPlugin {
                    id: id.to_string(),
                    reason: "не v3-манифест".into(),
                }),
            },
            Loaded::Invalid(invalid) => Err(PluginError::InvalidPlugin {
                id: id.to_string(),
                reason: invalid.error.clone(),
            }),
        })?
    }

    /// Idempotently enable a plugin. Enabling an invalid plugin is refused.
    pub fn enable(&self, id: &str) -> Result<EnableResult, PluginError> {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let installed = inner
            .plugins
            .get_mut(id)
            .ok_or_else(|| PluginError::NotFound(id.to_string()))?;
        if let Loaded::Invalid(invalid) = &installed.loaded {
            let reason = invalid.error.clone();
            installed.logs.push(LogLevel::Warn, "запрос enable отклонён: плагин невалиден");
            return Err(PluginError::InvalidPlugin {
                id: id.to_string(),
                reason,
            });
        }
        if installed.quarantined {
            return Err(PluginError::InvalidPlugin {
                id: id.to_string(),
                reason: "плагин в карантине".into(),
            });
        }
        let changed = !installed.enabled;
        installed.enabled = true;
        let stamp = now_iso();
        installed.health = Health::Ok;
        installed.health_checked_at = Some(stamp);
        // Health stub: a valid declarative manifest needs no live probe here.
        let v3 = matches!(&installed.loaded, Loaded::Valid(valid) if matches!(valid.manifest, ParsedManifest::V3(_)));
        if v3 {
            // v3 is registration-only: enabling never launches streams, iframes, metadata fetches or code.
            installed.logs.push(
                LogLevel::Info,
                if changed {
                    "плагин включён (v3: только регистрация и настройки; исполнение, потоки и сетевые вызовы не запускаются)"
                } else {
                    "плагин уже включён (повторный enable)"
                },
            );
        } else {
            installed.logs.push(LogLevel::Info, if changed { "плагин включён" } else { "плагин уже включён (повторный enable)" });
        }
        let summary = installed.summary();
        let mut state = inner.state.clone();
        let entry = state.plugins.entry(id.to_string()).or_default();
        entry.enabled = true;
        entry.quarantined = false;
        self.write_state_atomic(&state)?;
        inner.state = state;
        Ok(EnableResult { changed, plugin: summary })
    }

    /// Idempotently disable a plugin. Allowed for any known plugin.
    pub fn disable(&self, id: &str) -> Result<EnableResult, PluginError> {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let installed = inner
            .plugins
            .get_mut(id)
            .ok_or_else(|| PluginError::NotFound(id.to_string()))?;
        let changed = installed.enabled;
        installed.enabled = false;
        // A disabled plugin is not active: until the next enable it reports
        // health=unknown (the stub only answers ok for an enabled, valid plugin).
        installed.health = Health::Unknown;
        installed.health_checked_at = None;
        installed.logs.push(LogLevel::Info, if changed { "плагин выключен" } else { "плагин уже выключен (повторный disable)" });
        let summary = installed.summary();
        let mut state = inner.state.clone();
        let entry = state.plugins.entry(id.to_string()).or_default();
        entry.enabled = false;
        self.write_state_atomic(&state)?;
        inner.state = state;
        Ok(EnableResult { changed, plugin: summary })
    }

    /// Append a log line to the plugin's ring (rejected for unknown plugins).
    pub fn log(&self, id: &str, level: LogLevel, message: &str) -> Result<(), PluginError> {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let installed = inner
            .plugins
            .get_mut(id)
            .ok_or_else(|| PluginError::NotFound(id.to_string()))?;
        installed.logs.push(level, message);
        Ok(())
    }

    /// Ring log entries, oldest first.
    pub fn logs(&self, id: &str) -> Result<Vec<LogEntry>, PluginError> {
        self.with_plugin(id, |installed| installed.logs.entries())
    }

    /// Health-check stub: valid plugins answer `ok`, invalid ones `unknown`.
    /// A disabled plugin is not probed (keeps its last known health).
    pub fn health_check(&self, id: &str) -> Result<(Health, Option<String>), PluginError> {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let installed = inner
            .plugins
            .get_mut(id)
            .ok_or_else(|| PluginError::NotFound(id.to_string()))?;
        match &installed.loaded {
            Loaded::Valid(_) if installed.quarantined => Ok((Health::Down, installed.health_checked_at.clone())),
            Loaded::Valid(_) if installed.enabled => {
                let stamp = now_iso();
                installed.health = Health::Ok;
                installed.health_checked_at = Some(stamp.clone());
                installed.logs.push(LogLevel::Info, "health-check: ok (заглушка MVP)");
                Ok((Health::Ok, Some(stamp)))
            }
            Loaded::Valid(_) => Ok((installed.health, installed.health_checked_at.clone())),
            Loaded::Invalid(_) => Ok((Health::Unknown, installed.health_checked_at.clone())),
        }
    }

    /// Active declarative providers for the source engine: valid, enabled,
    /// runtime `declarative` and declaring `catalog`/`search`/`stream` (v1).
    /// A v1 manifest is any enabled v1 plugin; v2 declarative manifests are
    /// listed (runtime declarative) but carry no executable rows in this MVP
    /// and are therefore not returned as providers. v3 manifests (including
    /// kind=source-provider like the IPTV live pilot) are registration-only
    /// here: enabling them never yields an executable provider — live HLS and
    /// other v3 execution are out of scope for this host.
    pub fn active_providers(&self) -> Vec<ActiveProvider> {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner
            .plugins
            .iter()
            .filter_map(|(key, installed)| {
                if !installed.enabled || installed.quarantined {
                    return None;
                }
                let Loaded::Valid(valid) = &installed.loaded else {
                    return None;
                };
                if key != &valid.id {
                    return None;
                }
                // v2/v3 are registration-only in this MVP: never hand them to the source engine.
                let ParsedManifest::V1(manifest) = &valid.manifest else {
                    return None;
                };
                if valid.runtime != Runtime::Declarative {
                    return None;
                }
                if !manifest.capabilities.iter().any(|c| {
                    matches!(c, Capability::Catalog | Capability::Search | Capability::Stream)
                }) {
                    return None;
                }
                Some(ActiveProvider {
                    id: valid.id.clone(),
                    name: valid.name.clone(),
                    version: valid.version.clone(),
                    manifest: (**manifest).clone(),
                    path: installed.source.clone(),
                })
            })
            .collect()
    }
}

/// Build a JSON-schema-like config schema for a v1 manifest's `config[]`.
fn v1_config_schema(manifest: &Manifest) -> Value {
    let mut properties = serde_json::Map::new();
    let mut required = Vec::new();
    for field in &manifest.config {
        let ty = match field.kind {
            sc_plugins::ConfigFieldType::Text => "string",
            sc_plugins::ConfigFieldType::Url => "string",
            sc_plugins::ConfigFieldType::Number => "number",
            sc_plugins::ConfigFieldType::Bool => "boolean",
        };
        let mut node = serde_json::Map::new();
        node.insert("type".into(), json!(ty));
        if matches!(field.kind, sc_plugins::ConfigFieldType::Url) {
            node.insert("format".into(), json!("uri"));
        }
        let label = serde_json::to_value(&field.label).unwrap_or(Value::Null);
        node.insert("description".into(), label);
        node.insert("x-kadr-secret".into(), json!(field.secret));
        if field.required {
            required.push(json!(field.key));
        }
        properties.insert(field.key.clone(), Value::Object(node));
    }
    json!({"type": "object", "properties": properties, "required": required})
}

fn v1_error(error: &ManifestError) -> String {
    error.to_string()
}

/// `Manifest` helper: largest timeout requested by v1 rows/actions.
trait RequestTimeouts {
    fn requests_timeout_cap(&self) -> u32;
}

impl RequestTimeouts for Manifest {
    fn requests_timeout_cap(&self) -> u32 {
        self.rows
            .iter()
            .map(|r| r.request.timeout_ms)
            .chain(self.actions.iter().map(|a| a.request.timeout_ms))
            .max()
            .unwrap_or(0)
            .min(60_000)
    }
}

/// Fix up `dir` for freshly constructed `ValidPlugin`s (the directory is
/// relative to the scan root that contained the package).
pub(crate) fn attach_package_dir(loaded: &mut Loaded, scan_dir: &Path) {
    if let Loaded::Valid(valid) = loaded {
        valid.dir = scan_dir.to_path_buf();
    }
}

/// Convenience alias used by the CLI state.
pub type SharedPluginManager = Arc<PluginManager>;

#[allow(dead_code)]
fn _assert_send_sync() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<PluginManager>();
}

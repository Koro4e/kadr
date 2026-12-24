//! Local plugin-folder registry: discovers declarative `kadr.plugin.json`
//! manifests and returns the enabled `source-provider` ones as providers.
//!
//! This is the thin fallback registry for F0 (`SC_PLUGINS_DIR` or
//! `<data_dir>/plugins` + `./plugins`). It mirrors the enable/disable state
//! written by `sc-plugin-host` (`state.json`: `plugins.<id>.enabled`) so the
//! same enabled set is used. `SC_SOURCES_ENABLE_ALL=1` (dev) enables every
//! valid source manifest found locally, even without a state entry.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde::Deserialize;

use crate::declarative::DeclarativeProvider;
use crate::provider::SourceProvider;

const MAX_DEPTH: usize = 6;
const MANIFEST_FILE: &str = "kadr.plugin.json";

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct StoredPluginState {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    quarantined: bool,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct PersistedState {
    #[serde(default)]
    #[allow(dead_code)]
    version: u32,
    #[serde(default)]
    plugins: BTreeMap<String, StoredPluginState>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct SourcesConfig {
    #[serde(default)]
    base_urls: BTreeMap<String, String>,
}

/// Result of a registry scan.
pub struct RegistrySnapshot {
    pub providers: Vec<Arc<dyn SourceProvider>>,
    /// Changes whenever the discovered files, their mtimes or enable state
    /// change; keys the cached hub (and with it the search cache).
    pub signature: String,
    pub skipped: Vec<String>,
}

/// Registry roots: `SC_PLUGINS_DIR` wins; otherwise `<data_dir>/plugins` plus
/// `./plugins` (same order as sc-plugin-host).
pub fn plugin_roots(data_dir: &Path) -> Vec<PathBuf> {
    if let Some(v) = std::env::var_os("SC_PLUGINS_DIR").filter(|v| !v.is_empty()) {
        return vec![PathBuf::from(v)];
    }
    let mut roots = vec![data_dir.join("plugins")];
    if let Ok(cwd) = std::env::current_dir() {
        let cwd_plugins = cwd.join("plugins");
        if cwd_plugins != roots[0] {
            roots.push(cwd_plugins);
        }
    }
    roots
}

fn file_mtime(path: &Path) -> u128 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn collect_manifests(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > MAX_DEPTH || out.len() > 256 {
        return;
    }
    let direct = dir.join(MANIFEST_FILE);
    if direct.is_file() {
        out.push(direct);
        // A package directory may also hold nested example manifests; stop
        // here — one package = one manifest at its root.
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut subdirs: Vec<PathBuf> = entries
        .filter_map(|e| e.ok())
        .filter(|e| {
            let name = e.file_name();
            let s = name.to_string_lossy();
            !s.starts_with('.') && s != "node_modules" && s != "target" && s != "tmp"
        })
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false) || e.path().is_dir())
        .map(|e| e.path())
        .collect();
    subdirs.sort();
    for sub in subdirs {
        collect_manifests(&sub, depth + 1, out);
    }
}

fn state_enabled(data_dir: &Path, roots: &[PathBuf]) -> BTreeMap<String, bool> {
    let mut map = BTreeMap::new();
    let mut state_files: Vec<PathBuf> = Vec::new();
    if let Some(v) = std::env::var_os("SC_PLUGINS_STATE").filter(|v| !v.is_empty()) {
        state_files.push(PathBuf::from(v));
    } else {
        for r in roots {
            state_files.push(r.join("state.json"));
        }
        state_files.push(data_dir.join("plugins").join("state.json"));
    }
    for f in state_files {
        let Ok(raw) = std::fs::read_to_string(&f) else {
            continue;
        };
        let Ok(state) = serde_json::from_str::<PersistedState>(raw.trim_start_matches('\u{feff}')) else {
            continue;
        };
        for (id, st) in state.plugins {
            map.insert(id, st.enabled && !st.quarantined);
        }
    }
    map
}

fn load_base_urls(data_dir: &Path) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let path = data_dir.join("sources-config.json");
    if let Ok(raw) = std::fs::read_to_string(&path) {
        if let Ok(cfg) = serde_json::from_str::<SourcesConfig>(raw.trim_start_matches('\u{feff}')) {
            map.extend(cfg.base_urls);
        }
    }
    // Env override: SC_SOURCES_BASE_URL_<ID upper, non-alnum → '_'>.
    for (k, v) in std::env::vars() {
        if let Some(rest) = k.strip_prefix("SC_SOURCES_BASE_URL_") {
            map.entry(rest.to_ascii_lowercase()).or_insert(v);
        }
    }
    map
}

fn env_flag(name: &str) -> bool {
    std::env::var(name)
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false)
}

/// Scan plugin folders and build the enabled declarative providers.
pub fn scan(data_dir: &Path) -> RegistrySnapshot {
    scan_with(data_dir, env_flag("SC_SOURCES_ENABLE_ALL"))
}

fn scan_with(data_dir: &Path, enable_all: bool) -> RegistrySnapshot {
    let roots = plugin_roots(data_dir);
    let enabled_map = state_enabled(data_dir, &roots);
    let base_urls = load_base_urls(data_dir);
    let mut manifests: Vec<PathBuf> = Vec::new();
    for root in &roots {
        collect_manifests(root, 0, &mut manifests);
    }
    let mut providers: Vec<Arc<dyn SourceProvider>> = Vec::new();
    let mut skipped = Vec::new();
    let mut seen_ids = std::collections::BTreeSet::new();
    let mut sig_parts: Vec<String> = Vec::new();
    for path in &manifests {
        let mtime = file_mtime(path);
        sig_parts.push(format!("{}@{mtime}", path.display()));
        let raw = match std::fs::read_to_string(path) {
            Ok(r) => r,
            Err(e) => {
                skipped.push(format!("{}: unreadable ({e})", path.display()));
                continue;
            }
        };
        // Peek id/version for state lookup before full parse.
        let peek: serde_json::Value = match serde_json::from_str(raw.trim_start_matches('\u{feff}')) {
            Ok(v) => v,
            Err(e) => {
                skipped.push(format!("{}: invalid JSON ({e})", path.display()));
                continue;
            }
        };
        let id = peek.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let version = peek.get("version").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() || !seen_ids.insert(id.clone()) {
            continue;
        }
        // Only declarative source providers: v1 manifests with rows/actions.
        let caps_ok = peek
            .get("capabilities")
            .and_then(|c| c.as_array())
            .map(|a| {
                a.iter().any(|c| {
                    matches!(c.as_str(), Some("catalog" | "search" | "stream"))
                })
            })
            .unwrap_or(false);
        let is_v2_envelope = peek.get("apiVersion").is_some() || peek.get("kinds").is_some();
        if !caps_ok || is_v2_envelope {
            continue;
        }
        let enabled = enabled_map.get(&id).copied().unwrap_or(false);
        if !enabled && !enable_all {
            continue;
        }
        let base = base_urls.get(&id).map(String::as_str);
        match DeclarativeProvider::from_json(&raw, base) {
            Ok(p) => {
                sig_parts.push(format!("{id}@{version}:{}", if enabled { 1 } else { 2 }));
                providers.push(Arc::new(p));
            }
            Err(e) => skipped.push(format!("{id}: {e}")),
        }
    }
    // Base URL overrides (data/sources-config.json) change rendered requests.
    sig_parts.push(format!("cfg@{}", file_mtime(&data_dir.join("sources-config.json"))));
    let signature = sig_parts.join("|");
    RegistrySnapshot {
        providers,
        signature,
        skipped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_plugin(root: &Path, id: &str, extra_action: &str) {
        let dir = root.join(id);
        std::fs::create_dir_all(&dir).unwrap();
        let manifest = format!(
            r#"{{
              "schema_version": 1, "id": "{id}", "name": "Test {id}", "version": "1.0.0",
              "capabilities": ["catalog", "search", "stream"],
              "permissions": {{"network": {{"hosts": ["archive.org"]}}}},
              "config": [{{"key": "base_url", "type": "url", "label": {{"en": "API base"}}}}],
              "rows": [{{
                "id": "search", "title": {{"en": "Search"}},
                "request": {{"url": "{{base}}/advancedsearch.php?q={{query}}&page={{page}}"}},
                "items_pointer": "/response/docs",
                "map": {{"title": "/title", "url": "/identifier"}}
              }}],
              "actions": [{{
                "id": "resolve-mp4", "title": {{"en": "Play"}},
                "request": {{"url": "{{base}}/metadata/{{item_id}}"}},
                "url_pointer": "/files",
                "height_pointer": "/files/0/height"{extra_action}
              }}]
            }}"#
        );
        std::fs::write(dir.join(MANIFEST_FILE), manifest).unwrap();
    }

    #[test]
    fn only_enabled_source_providers_are_returned() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("plugins");
        write_plugin(&root, "org.test.alpha", "");
        write_plugin(&root, "org.test.beta", "");
        // enabled alpha only; beta disabled; gamma quarantined
        std::fs::write(
            root.join("state.json"),
            r#"{"version":1,"plugins":{"org.test.alpha":{"enabled":true},"org.test.beta":{"enabled":false},"org.test.gamma":{"enabled":true,"quarantined":true}}}"#,
        )
        .unwrap();
        let snap = scan_with(tmp.path(), false);
        let ids: Vec<String> = snap.providers.iter().map(|p| p.descriptor().id.clone()).collect();
        assert_eq!(ids, vec!["org.test.alpha".to_string()], "skipped: {:?}", snap.skipped);
        assert!(snap.signature.contains("org.test.alpha"));
    }

    #[test]
    fn v2_action_fields_still_load_from_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("plugins");
        write_plugin(
            &root,
            "org.test.v2",
            r#", "url_select": {"where": {"format": ["MPEG4"]}, "order_by": "height", "order": "desc", "take": 1}, "url_template": "{base}/download/{item_id}/{file}", "file_name_pointer": "/name", "width_pointer": "/width""#,
        );
        let snap = scan_with(tmp.path(), true);
        assert_eq!(snap.providers.len(), 1, "skipped: {:?}", snap.skipped);
        let p = &snap.providers[0];
        assert_eq!(p.descriptor().id, "org.test.v2");
        assert_eq!(p.descriptor().hosts, vec!["archive.org".to_string()]);
    }
}

//! Integration tests for sc-plugin-host: manifest v1/v2 fixtures, host policy,
//! enable/disable idempotency, rescan, state persistence, ring logs.

use sc_plugin_host::{
    parse_manifest_v2, validate_host, HostLimits, LogLevel, PluginManager, PluginState, Runtime,
    MAX_MANIFEST_BYTES,
};
use std::fs;
use std::path::{Path, PathBuf};

const ARCHIVE_V1: &str = include_str!("../../../docs/plugins/examples/internet-archive/kadr.plugin.json");

fn v2_valid() -> String {
    r#"{
      "schema_version": 2,
      "apiVersion": "1.0",
      "id": "org.example.publicdomain.archive",
      "name": "Public Domain Archive",
      "version": "1.2.0",
      "kinds": ["source-provider"],
      "capabilities": ["search", "catalog", "resolve"],
      "description": { "ru": "Каталог общественного достояния", "en": "Public domain catalog" },
      "entry": { "runtime": "declarative" },
      "permissions": {
        "network": { "hosts": ["archive.org"], "local_network": false },
        "storage": { "kv": true, "quotaKb": 1024 },
        "secrets": { "read": ["api_key"] }
      },
      "configSchema": {
        "type": "object",
        "properties": {
          "base_url": { "type": "string", "format": "uri", "default": "https://archive.org", "description": "Base URL" },
          "api_key":  { "type": "string", "x-kadr-secret": true }
        },
        "required": ["base_url"]
      },
      "icon": "icon.png",
      "homepage": "https://example.org/kadr-plugin",
      "license": "MIT",
      "limits": { "timeoutMs": 8000, "maxMemoryMb": 64, "maxRequests": 20 }
    }"#
    .to_string()
}

fn v1_echo() -> String {
    r#"{
      "schema_version": 1,
      "id": "example.echo.source",
      "name": "Echo Source",
      "version": "1.0.0",
      "description": {"en": "Test declarative provider"},
      "capabilities": ["catalog", "search"],
      "permissions": {"network": {"hosts": ["api.example.org"]}},
      "config": [{"key": "base_url", "type": "url", "label": {"en": "Base URL"}, "required": true}],
      "rows": [{
        "id": "items",
        "title": {"en": "Items"},
        "request": {"url": "https://api.example.org/search?q={query}&page={page}", "timeout_ms": 3000},
        "items_pointer": "/items",
        "map": {"title": "/title", "url": "/id"}
      }]
    }"#
    .to_string()
}

fn write_plugin(root: &Path, dir: &str, manifest: &str) {
    let package = root.join(dir);
    fs::create_dir_all(&package).unwrap();
    fs::write(package.join("kadr.plugin.json"), manifest).unwrap();
}

fn manager(state: &Path, plugins: &Path) -> PluginManager {
    PluginManager::with_dirs(state, vec![plugins.to_path_buf()])
}

fn parse_v2_error(manifest: &str) -> String {
    parse_manifest_v2(manifest).expect_err("манифест должен быть отклонён").to_string()
}

#[test]
fn v2_valid_manifest_parses_and_exposes_metadata() {
    let m = parse_manifest_v2(&v2_valid()).unwrap();
    assert_eq!(m.id, "org.example.publicdomain.archive");
    assert_eq!(m.runtime(), Runtime::Declarative);
    assert_eq!(m.kinds, vec![sc_plugin_host::Kind::SourceProvider]);
    assert_eq!(m.secret_config_keys(), vec!["api_key".to_string()]);
    assert_eq!(m.permissions.storage.quota_kb, Some(1024));
    assert!(m.entry.is_some());
}

#[test]
fn v1_archive_example_is_valid() {
    let manifest = sc_plugins::parse_manifest(ARCHIVE_V1).unwrap();
    assert_eq!(manifest.id, "org.archive.publicdomain.films");
    assert_eq!(manifest.schema_version, 1);
    assert_eq!(manifest.rows.len(), 2);
    assert_eq!(manifest.actions.len(), 1);
    assert_eq!(manifest.permissions.network.hosts, vec!["archive.org".to_string()]);
}

#[test]
fn v2_rejects_missing_id_bad_semver_zero_major_and_unknown_fields() {
    let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
    v.as_object_mut().unwrap().remove("id");
    assert!(parse_v2_error(&v.to_string()).contains("id"), "{}", parse_v2_error(&v.to_string()));

    for bad_version in ["not-a-version", "1.0", "1.02.3", "v1.0.0", "1.0.0.1", "1.0.0-", ""] {
        let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
        v["version"] = serde_json::json!(bad_version);
        assert!(parse_manifest_v2(&v.to_string()).is_err(), "версия должна быть отклонена: {bad_version}");
    }
    for zero_major in ["0.1.0", "0.0.0", "0.9.9"] {
        let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
        v["version"] = serde_json::json!(zero_major);
        assert!(parse_manifest_v2(&v.to_string()).is_err(), "MAJOR=0 должен быть отклонён: {zero_major}");
    }
    let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
    v["unknownField"] = serde_json::json!(true);
    assert!(parse_v2_error(&v.to_string()).contains("unknownField"));

    let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
    v["apiVersion"] = serde_json::json!("2.0");
    assert!(parse_v2_error(&v.to_string()).contains("apiVersion"));

    let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
    v["kinds"] = serde_json::json!([]);
    assert!(parse_v2_error(&v.to_string()).contains("kinds"));
}

#[test]
fn forbidden_capabilities_and_fields_are_hard_parse_errors() {
    for cap in ["script", "exec", "drm", "torrent", "p2p", "filesystem", "eval", "playback.drm"] {
        let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
        v["capabilities"] = serde_json::json!(["search", cap]);
        let err = parse_v2_error(&v.to_string());
        assert!(err.contains("запрещённая capability") || err.contains("запрещено"), "{cap}: {err}");
    }
    // Top-level and nested forbidden keys fail independently of serde `deny_unknown_fields`.
    for key in ["script", "exec", "drm", "torrent", "p2p", "filesystem"] {
        let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
        v[key] = serde_json::json!("x");
        assert!(parse_manifest_v2(&v.to_string()).is_err(), "ключ {key}");
        let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
        v["permissions"]["network"][key] = serde_json::json!(true);
        assert!(parse_manifest_v2(&v.to_string()).is_err(), "вложенный ключ {key}");
    }
    // Non-whitelisted configSchema keywords.
    for keyword in ["oneOf", "anyOf", "allOf", "$ref", "if", "then", "not", "patternProperties", "script"] {
        let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
        v["configSchema"]["properties"]["base_url"][keyword] = serde_json::json!({});
        assert!(parse_manifest_v2(&v.to_string()).is_err(), "configSchema keyword {keyword}");
    }
    // v1 parser still rejects executable fields.
    let v1 = v1_echo().replace("\"capabilities\": [\"catalog\", \"search\"],", "\"capabilities\": [\"catalog\", \"search\"], \"script\": \"rm -rf\",");
    assert!(sc_plugins::parse_manifest(&v1).is_err());
}

#[test]
fn host_allowlist_rejects_wildcards_ips_and_local_addresses() {
    for host in ["*", "*.archive.org", "*.org", "10.1.2.3", "192.168.0.10", "172.16.0.1", "169.254.169.254", "0.0.0.0", "::1", "localhost", "foo.local", "server.lan", "router", "archive.org:8080", "https://archive.org", "user@archive.org"] {
        assert!(validate_host(host, Runtime::Declarative).is_err(), "должен быть отклонён: {host}");
    }
    // Явный loopback-литерал — единственное исключение: манифест объявляет
    // локальный сервис пользователя. Рантайм всё равно гейтит его dev_loopback.
    assert!(validate_host("127.0.0.1", Runtime::Declarative).is_ok());
    // In a manifest for a declarative plugin a wildcard is rejected too.
    let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
    v["permissions"]["network"]["hosts"] = serde_json::json!(["*.archive.org"]);
    assert!(parse_manifest_v2(&v.to_string()).is_err());
    // WASM runtime may use *.domain, but still not IPs/local names/torrents.
    let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
    v["entry"] = serde_json::json!({"runtime": "wasm", "module": "plugin.wasm", "sha256": "a".repeat(64)});
    v["permissions"]["network"]["hosts"] = serde_json::json!(["archive.org", "*.archive.org"]);
    assert!(parse_manifest_v2(&v.to_string()).is_ok());
    for host in ["localhost", "*", "*.local", "magnet:?xt=urn:btih:x", "tracker.example", "thepiratebay.org"] {
        v["permissions"]["network"]["hosts"] = serde_json::json!([host]);
        assert!(parse_manifest_v2(&v.to_string()).is_err(), "wasm-хост должен быть отклонён: {host}");
    }
    // v1 hosts are also held to the same policy; a LAN IP literal stays
    // rejected even though an explicit loopback host is allowed.
    let v1_ip = v1_echo().replace("api.example.org", "10.0.0.7");
    let dir = tempfile::tempdir().unwrap();
    write_plugin(&dir.path().join("plugins"), "example.echo.source", &v1_ip);
    let mgr = manager(&dir.path().join("data"), &dir.path().join("plugins"));
    let list = mgr.list();
    assert_eq!(list.len(), 1);
    assert!(!list[0].valid);
    assert_eq!(list[0].state, PluginState::Invalid);
    assert!(mgr.enable("example.echo.source").is_err());
}

#[test]
fn wasm_and_sidecar_entries_need_sha256_and_limits_stay_within_ceilings() {
    let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
    v["entry"] = serde_json::json!({"runtime": "wasm", "module": "plugin.wasm"});
    assert!(parse_v2_error(&v.to_string()).contains("sha256"));
    v["entry"] = serde_json::json!({"runtime": "wasm", "module": "plugin.wasm", "sha256": "zz".repeat(32)});
    assert!(parse_v2_error(&v.to_string()).contains("sha256"));
    v["entry"] = serde_json::json!({"runtime": "wasm", "module": "../escape.wasm", "sha256": "a".repeat(64)});
    assert!(parse_manifest_v2(&v.to_string()).is_err());
    v["entry"] = serde_json::json!({"runtime": "sidecar", "command": "helper.bin", "sha256": "b".repeat(64)});
    assert!(parse_manifest_v2(&v.to_string()).is_ok());
    v["entry"] = serde_json::json!({"runtime": "declarative", "module": "x.wasm"});
    assert!(parse_manifest_v2(&v.to_string()).is_err());
    v["entry"] = serde_json::json!({"runtime": "declarative"});
    assert!(parse_manifest_v2(&v.to_string()).is_ok());

    let host = HostLimits { max_timeout_ms: 8000, max_memory_mb: 128, max_requests: 30, max_storage_quota_kb: 65536 };
    for (field, value, needle) in [("timeoutMs", 9000, "timeoutMs"), ("maxMemoryMb", 129, "maxMemoryMb"), ("maxRequests", 31, "maxRequests")] {
        let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
        v[field] = serde_json::json!(value);
        let err = sc_plugin_host::parse_manifest_v2_with_limits(&v.to_string(), &host).unwrap_err().to_string();
        assert!(err.contains(needle), "{field}: {err}");
    }
    // Exact ceiling is allowed.
    let mut v: serde_json::Value = serde_json::from_str(&v2_valid()).unwrap();
    v["limits"] = serde_json::json!({"timeoutMs": 8000, "maxMemoryMb": 128, "maxRequests": 30});
    assert!(parse_manifest_v2(&v.to_string()).is_ok());
}

#[test]
fn oversized_manifest_is_rejected_without_reading_it_in_full() {
    let dir = tempfile::tempdir().unwrap();
    let plugins = dir.path().join("plugins");
    let base = v1_echo();
    let pad_len = MAX_MANIFEST_BYTES + 1024;
    let mut big = base.trim_end().trim_end_matches('}').to_string();
    big.push_str(&format!(",\"description\":\"{}\"}}", "x".repeat(pad_len - base.len())));
    assert!(big.len() > MAX_MANIFEST_BYTES);
    write_plugin(&plugins, "example.echo.source", &big);
    let mgr = manager(&dir.path().join("data"), &plugins);
    let list = mgr.list();
    assert_eq!(list.len(), 1);
    assert!(!list[0].valid);
    assert!(list[0].last_error.as_deref().unwrap_or("").contains("слишком большой"), "{:?}", list[0].last_error);
    // Parse API caps the same way.
    assert!(sc_plugins::parse_manifest(&big).is_err());
    let v2_big = format!("{}{}", v2_valid(), " ".repeat(MAX_MANIFEST_BYTES + 10));
    assert!(parse_manifest_v2(&v2_big).is_err());
}

#[test]
fn invalid_packages_are_listed_with_reasons_and_cannot_be_enabled() {
    let dir = tempfile::tempdir().unwrap();
    let plugins = dir.path().join("plugins");
    write_plugin(&plugins, "org.example.good", &v2_valid());
    write_plugin(&plugins, "org.example.no-manifest", &v2_valid());
    fs::remove_file(plugins.join("org.example.no-manifest").join("kadr.plugin.json")).unwrap();
    write_plugin(&plugins, "org.example.badsemver", &v2_valid().replace("org.example.publicdomain.archive", "org.example.badsemver").replace("1.2.0", "ноль.1"));
    write_plugin(&plugins, "org.example.major0", &v2_valid().replace("org.example.publicdomain.archive", "org.example.major0").replace("1.2.0", "0.9.0"));
    write_plugin(&plugins, "org.example.forbidden", &v2_valid().replace("org.example.publicdomain.archive", "org.example.forbidden").replace("\"resolve\"", "\"torrent\""));
    write_plugin(&plugins, "org.example.unknown", &v2_valid().replace("org.example.publicdomain.archive", "org.example.unknown").replace("\"license\": \"MIT\",", "\"license\": \"MIT\", \"hook\": \"x\","));
    write_plugin(&plugins, "org.example.notjson", "{ not json");
    let mgr = manager(&dir.path().join("data"), &plugins);
    let list = mgr.list();
    assert_eq!(list.len(), 7, "{list:?}");
    let good: Vec<_> = list.iter().filter(|p| p.valid).collect();
    assert_eq!(good.len(), 1);
    assert_eq!(good[0].id, "org.example.publicdomain.archive");
    assert_eq!(good[0].state, PluginState::Disabled);
    assert_eq!(good[0].health, sc_plugin_host::Health::Unknown);
    let bad: Vec<_> = list.iter().filter(|p| !p.valid).collect();
    assert_eq!(bad.len(), 6);
    for p in bad {
        assert_eq!(p.state, PluginState::Invalid, "{}", p.id);
        assert!(p.last_error.is_some(), "{}", p.id);
        assert!(mgr.enable(&p.id).is_err(), "{}", p.id);
    }
    let forbidden = list.iter().find(|p| p.dir.ends_with("org.example.forbidden")).unwrap();
    assert!(forbidden.last_error.as_deref().unwrap().contains("torrent"), "{:?}", forbidden.last_error);
    // Enable without a scan hit → NotFound.
    assert!(matches!(mgr.enable("org.example.missing"), Err(sc_plugin_host::PluginError::NotFound(_))));
}

#[test]
fn enable_disable_are_idempotent_and_persist_across_restart() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("data");
    let plugins = dir.path().join("plugins");
    write_plugin(&plugins, "org.example.publicdomain.archive", &v2_valid());
    write_plugin(&plugins, "example.echo.source", &v1_echo());
    {
        let mgr = manager(&state_dir, &plugins);
        assert_eq!(mgr.list().len(), 2);
        assert!(mgr.active_providers().is_empty());

        let first = mgr.enable("example.echo.source").unwrap();
        assert!(first.changed);
        assert!(first.plugin.enabled);
        assert_eq!(first.plugin.state, PluginState::Enabled);
        assert_eq!(first.plugin.health, sc_plugin_host::Health::Ok);
        let second = mgr.enable("example.echo.source").unwrap();
        assert!(!second.changed, "повторный enable идемпотентен");
        assert!(second.plugin.enabled);
        assert_eq!(mgr.logs("example.echo.source").unwrap().iter().filter(|e| e.message.contains("повторный enable")).count(), 1);

        mgr.enable("org.example.publicdomain.archive").unwrap();
        assert_eq!(mgr.active_providers().len(), 1, "в active_providers только v1 декларативный провайдер");
        assert_eq!(mgr.active_providers()[0].id, "example.echo.source");

        let off = mgr.disable("example.echo.source").unwrap();
        assert!(off.changed);
        assert_eq!(off.plugin.state, PluginState::Disabled);
        let off_again = mgr.disable("example.echo.source").unwrap();
        assert!(!off_again.changed);
        assert!(mgr.active_providers().is_empty());

        // state.json is valid JSON, atomic write left no temp files behind.
        let state_path = state_dir.join("state.json");
        let persisted: serde_json::Value = serde_json::from_str(&fs::read_to_string(&state_path).unwrap()).unwrap();
        assert_eq!(persisted["version"], 1);
        assert_eq!(persisted["plugins"]["example.echo.source"]["enabled"], false);
        assert_eq!(persisted["plugins"]["org.example.publicdomain.archive"]["enabled"], true);
        let leftovers: Vec<_> = fs::read_dir(&state_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "временные файлы state.json остались: {leftovers:?}");
    }
    // Simulated process restart: new manager over the same folders.
    {
        let mgr = manager(&state_dir, &plugins);
        let echo = mgr.get("example.echo.source").unwrap();
        assert!(echo.summary.valid);
        assert!(!echo.summary.enabled, "disable пережил рестарт");
        assert_eq!(echo.summary.state, PluginState::Disabled);
        let archive = mgr.get("org.example.publicdomain.archive").unwrap();
        assert!(archive.summary.enabled, "enable пережил рестарт");
        assert_eq!(archive.summary.state, PluginState::Enabled);
        assert_eq!(archive.summary.health, sc_plugin_host::Health::Ok);
        assert!(mgr.active_providers().is_empty(), "выключенный провайдер не активен после рестарта");
        // The logs were restored from the log files as well.
        assert!(mgr.logs("example.echo.source").unwrap().iter().any(|e| e.message.contains("плагин выключен")));
        mgr.enable("example.echo.source").unwrap();
        assert_eq!(mgr.active_providers().len(), 1);
    }
}

#[test]
fn rescan_picks_up_new_changed_and_removed_plugins() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("data");
    let plugins = dir.path().join("plugins");
    write_plugin(&plugins, "org.example.publicdomain.archive", &v2_valid());
    let mgr = manager(&state_dir, &plugins);
    // The package was already discovered at construction; nothing changed.
    let first = mgr.rescan();
    assert!(first.added.is_empty());
    assert!(first.removed.is_empty() && first.changed.is_empty());
    assert_eq!(first.total, 1);
    assert_eq!(mgr.get("org.example.publicdomain.archive").unwrap().summary.version, "1.2.0");
    assert!(mgr.logs("org.example.publicdomain.archive").unwrap().iter().any(|e| e.message.contains("обнаружен")));

    // A new package appears while running.
    write_plugin(&plugins, "example.echo.source", &v1_echo());
    let second = mgr.rescan();
    assert_eq!(second.added, vec!["example.echo.source".to_string()]);
    assert_eq!(second.total, 2);
    assert!(mgr.get("example.echo.source").unwrap().summary.valid);

    // Enable survives a rescan and a manifest change is reported.
    mgr.enable("example.echo.source").unwrap();
    let changed_manifest = v1_echo().replace("Echo Source", "Echo Source v2").replace("1.0.0", "1.1.0");
    fs::write(plugins.join("example.echo.source").join("kadr.plugin.json"), &changed_manifest).unwrap();
    let third = mgr.rescan();
    assert_eq!(third.changed, vec!["example.echo.source".to_string()]);
    assert!(third.added.is_empty());
    let echo = mgr.get("example.echo.source").unwrap();
    assert_eq!(echo.summary.version, "1.1.0");
    assert_eq!(echo.summary.name, "Echo Source v2");
    assert!(echo.summary.enabled);
    assert_eq!(echo.manifest.unwrap()["name"], "Echo Source v2");

    // A package becoming invalid is flagged, and invalid→valid recovers.
    fs::write(plugins.join("example.echo.source").join("kadr.plugin.json"), "{}").unwrap();
    let fourth = mgr.rescan();
    assert_eq!(fourth.changed, vec!["example.echo.source".to_string()]);
    let echo = mgr.get("example.echo.source").unwrap();
    assert!(!echo.summary.valid);
    assert_eq!(echo.summary.state, PluginState::Invalid);
    assert!(mgr.active_providers().is_empty());
    fs::write(plugins.join("example.echo.source").join("kadr.plugin.json"), &changed_manifest).unwrap();
    let fifth = mgr.rescan();
    assert_eq!(fifth.changed, vec!["example.echo.source".to_string()]);
    assert!(mgr.get("example.echo.source").unwrap().summary.enabled, "статус enabled сохранён при восстановлении манифеста");

    // Removal is reported.
    fs::remove_dir_all(plugins.join("example.echo.source")).unwrap();
    let sixth = mgr.rescan();
    assert_eq!(sixth.removed, vec!["example.echo.source".to_string()]);
    assert_eq!(sixth.total, 1);
    assert!(mgr.get("example.echo.source").is_err());
    assert_eq!(mgr.logs("org.example.publicdomain.archive").unwrap()[0].level, LogLevel::Info);
}

#[test]
fn bookkeeping_folders_and_owned_logs_are_not_treated_as_packages() {
    let dir = tempfile::tempdir().unwrap();
    let plugins = dir.path().join("plugins");
    write_plugin(&plugins, "org.example.publicdomain.archive", &v2_valid());
    // Registry/metadata folders and our own logs folder never become plugins.
    fs::create_dir_all(plugins.join("_registry")).unwrap();
    fs::write(plugins.join("_registry").join("index.example.json"), "{}").unwrap();
    fs::create_dir_all(plugins.join(".hidden-pkg")).unwrap();
    write_plugin(&plugins, "logs", "not a manifest");
    // State dir doubles as the plugins dir: logs/ lives next to packages.
    let mgr = manager(&plugins, &plugins);
    mgr.log("org.example.publicdomain.archive", LogLevel::Info, "привет").unwrap();
    let rescan = mgr.rescan();
    assert!(rescan.added.is_empty() && rescan.changed.is_empty() && rescan.removed.is_empty(), "{rescan:?}");
    let list = mgr.list();
    assert_eq!(list.len(), 1, "{:?}", list.iter().map(|p| &p.id).collect::<Vec<_>>());
    assert_eq!(list[0].id, "org.example.publicdomain.archive");
    assert!(list[0].valid);
    assert!(fs::metadata(plugins.join("logs")).unwrap().is_dir());
}

#[test]
fn duplicate_ids_keep_the_first_package_and_flag_the_second() {
    let dir = tempfile::tempdir().unwrap();
    let plugins = dir.path().join("plugins");
    write_plugin(&plugins, "a-first", &v2_valid());
    write_plugin(&plugins, "b-second", &v2_valid().replace("1.2.0", "1.3.0"));
    let mgr = manager(&dir.path().join("data"), &plugins);
    let list = mgr.list();
    assert_eq!(list.len(), 2);
    let winner = list.iter().find(|p| p.valid).unwrap();
    assert_eq!(winner.version, "1.2.0");
    let loser = list.iter().find(|p| !p.valid).unwrap();
    assert!(loser.id.starts_with("org.example.publicdomain.archive@duplicate:"));
    assert!(loser.last_error.as_deref().unwrap_or("").contains("дублирующийся id"));
    mgr.enable("org.example.publicdomain.archive").unwrap();
    assert_eq!(mgr.active_providers().len(), 0);
}

#[test]
fn manager_logs_are_a_bounded_ring_and_write_a_file() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("data");
    let plugins = dir.path().join("plugins");
    write_plugin(&plugins, "org.example.publicdomain.archive", &v2_valid());
    let mgr = PluginManager::with_options(&state_dir, vec![plugins], HostLimits::default(), 200, 8 * 1024);
    for i in 0..450 {
        mgr.log("org.example.publicdomain.archive", LogLevel::Info, &format!("запись {i} token=секрет{i}")).unwrap();
    }
    mgr.log("org.example.publicdomain.archive", LogLevel::Warn, "предупреждение").unwrap();
    mgr.log("org.example.publicdomain.archive", LogLevel::Error, "ошибка").unwrap();
    let entries = mgr.logs("org.example.publicdomain.archive").unwrap();
    assert_eq!(entries.len(), 200, "кольцо ограничено 200 записями");
    assert_eq!(entries.last().unwrap().message, "ошибка");
    assert_eq!(entries.last().unwrap().level, LogLevel::Error);
    assert_eq!(entries[198].level, LogLevel::Warn);
    assert_eq!(entries[0].message, "запись 252 token=••••");
    // Ring order is chronological.
    assert!(entries.windows(2).all(|w| w[0].ts <= w[1].ts));
    let log_file = state_dir.join("logs").join("org.example.publicdomain.archive.log");
    let size = fs::metadata(&log_file).unwrap().len() as usize;
    assert!(size <= 8 * 1024, "файл лога {size} байт превысил потолок 8 КиБ");
    let content = fs::read_to_string(&log_file).unwrap();
    assert!(!content.contains("секрет"), "секреты в файл лога не попадают");
    assert!(content.contains("ошибка"));
    // Unknown plugin → NotFound.
    assert!(mgr.logs("no.such.plugin").is_err());
    // Health-check stub.
    mgr.enable("org.example.publicdomain.archive").unwrap();
    let (health, checked) = mgr.health_check("org.example.publicdomain.archive").unwrap();
    assert_eq!(health, sc_plugin_host::Health::Ok);
    assert!(checked.is_some());
    // The v1 plugin used by the engine exposes manifest, id and path.
    write_plugin(&dir.path().join("plugins"), "example.echo.source", &v1_echo());
    let mgr = manager(&dir.path().join("data2"), &dir.path().join("plugins"));
    mgr.enable("example.echo.source").unwrap();
    let active = mgr.active_providers();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].id, "example.echo.source");
    assert_eq!(active[0].manifest.rows.len(), 1);
    assert!(active[0].path.ends_with("example.echo.source/kadr.plugin.json"));
    assert!(active[0].path.is_file());
}

#[test]
fn corrupt_state_file_falls_back_to_defaults_instead_of_crashing() {
    let dir = tempfile::tempdir().unwrap();
    let state_dir = dir.path().join("data");
    let plugins = dir.path().join("plugins");
    fs::create_dir_all(&state_dir).unwrap();
    fs::write(state_dir.join("state.json"), "{ this is not json").unwrap();
    write_plugin(&plugins, "org.example.publicdomain.archive", &v2_valid());
    let mgr = manager(&state_dir, &plugins);
    assert_eq!(mgr.list().len(), 1);
    assert!(!mgr.list()[0].enabled);
    mgr.enable("org.example.publicdomain.archive").unwrap();
    let persisted: serde_json::Value = serde_json::from_str(&fs::read_to_string(state_dir.join("state.json")).unwrap()).unwrap();
    assert_eq!(persisted["plugins"]["org.example.publicdomain.archive"]["enabled"], true);
}

#[test]
fn symlinked_manifest_and_package_dirs_are_not_followed() {
    let dir = tempfile::tempdir().unwrap();
    let plugins = dir.path().join("plugins");
    let outside = dir.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("kadr.plugin.json"), v2_valid()).unwrap();
    // A manifest symlink inside a package directory is rejected.
    fs::create_dir_all(plugins.join("linked.manifest.pkg")).unwrap();
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_file(outside.join("kadr.plugin.json"), plugins.join("linked.manifest.pkg").join("kadr.plugin.json"));
    #[cfg(not(windows))]
    let linked = std::os::unix::fs::symlink(outside.join("kadr.plugin.json"), plugins.join("linked.manifest.pkg").join("kadr.plugin.json"));
    let mgr = manager(&dir.path().join("data"), &plugins);
    let list = mgr.list();
    if linked.is_ok() {
        assert_eq!(list.len(), 1);
        assert!(!list[0].valid);
        assert!(list[0].last_error.as_deref().unwrap_or("").contains("обычным файлом"));
    }
    let _ = PathBuf::from(&plugins);
}

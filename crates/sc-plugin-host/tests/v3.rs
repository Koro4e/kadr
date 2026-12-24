//! Integration tests for schema_version 3 (manifest_v3 + PluginManager + API shape).
//!
//! * the real manifests in `plugins/org.kadr.*` validate; shipped registry
//!   fixtures (4 positive / 6 negative) behave as expected;
//! * policy drift between `manifest_v3::SOURCE_KIND_POLICY` and
//!   `schemas/plugins/source-kind-policy.json` fails a test;
//! * v3 enable/disable are idempotent, persisted, and never produce an
//!   executable provider (`active_providers()` stays v1-only);
//! * v3 list/introspection exposes kinds, sourceKind, trust, executionMode,
//!   configSchema, limits, availability.

use sc_plugin_host::{
    parse_manifest_v3, parse_manifest_v3_with_limits, Health, HostLimits, LogLevel, PluginManager,
    PluginState, SourceKind, V3_CAPABILITIES,
};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

fn repo_root() -> PathBuf {
    // crates/sc-plugin-host → ../..
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap().to_path_buf()
}

fn read_json(path: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))).unwrap()
}

fn real_manifest(dir: &str) -> String {
    fs::read_to_string(repo_root().join("plugins").join(dir).join("kadr.plugin.json")).unwrap()
}

fn write_pkg(root: &Path, name: &str, manifest: &str) {
    let pkg = root.join(name);
    fs::create_dir_all(&pkg).unwrap();
    fs::write(pkg.join("kadr.plugin.json"), manifest).unwrap();
}

fn expect_invalid(raw: &str, needle: &str) {
    let err = parse_manifest_v3(raw).expect_err(&format!("должен быть отклонён (ожидался фрагмент '{needle}')")).to_string();
    assert!(err.contains(needle), "ошибка '{err}' не содержит '{needle}'");
}

#[test]
fn all_real_kadr_v3_manifests_validate_and_keep_metadata() {
    let yt = parse_manifest_v3(&real_manifest("org.kadr.youtube-official")).unwrap();
    assert_eq!(yt.id, "org.kadr.youtube.official");
    assert_eq!(yt.version, "1.0.0");
    assert_eq!(yt.source_kind, SourceKind::OfficialEmbed);
    assert_eq!(yt.kinds, vec![sc_plugin_host::KindV3::Embed]);
    assert_eq!(yt.capabilities, vec!["catalog", "search", "embed.official"]);
    assert_eq!(yt.runtime().as_str(), "declarative");
    assert_eq!(yt.execution_mode(), "none");
    assert_eq!(yt.trust(), "community");
    assert!(!yt.is_prerelease());
    assert_eq!(yt.region_allowlist, vec!["RU", "DE"]);
    assert_eq!(yt.permissions.network.hosts.len(), 5);
    assert_eq!(yt.permissions.storage.quota_kb, Some(1024));
    assert!(yt.permissions.storage.kv);
    assert_eq!(yt.limits.max_response_bytes, Some(524288));
    assert_eq!(yt.limits.max_output_bytes, Some(262144));
    assert_eq!(yt.limits.max_memory_mb, Some(32));
    assert_eq!(yt.config_keys(), vec!["cache_ttl_hours", "channels", "privacy_enhanced"]);
    assert!(yt.availability.is_none());
    assert_eq!(yt.evidence_urls.as_ref().unwrap().len(), 11);

    let av = parse_manifest_v3(&real_manifest("org.kadr.watch-availability")).unwrap();
    assert_eq!(av.id, "org.kadr.watch-availability.tmdb");
    assert_eq!(av.version, "0.1.0", "MAJOR=0 допустим для v3");
    assert_eq!(av.source_kind, SourceKind::AvailabilityOnly);
    assert_eq!(av.kinds, vec![sc_plugin_host::KindV3::Availability]);
    assert_eq!(av.capabilities, vec!["availability.query"]);
    assert!(av.region_allowlist.is_empty(), "пустой region_allowlist допустим только для availability_only");
    assert_eq!(av.permissions.network.hosts, vec!["api.themoviedb.org", "image.tmdb.org"]);
    let desc = av.availability.as_ref().unwrap();
    assert_eq!(desc.dataset, "tmdb_watch_providers");
    assert_eq!(desc.region_source, "user_settings");
    assert_eq!(desc.link_policy, "tmdb_watch_page_only");
    assert_eq!(desc.attribution.provider, "JustWatch");
    assert_eq!(desc.attribution.via, "TMDB");
    assert_eq!(desc.attribution.label, "Данные о доступности: JustWatch / TMDB");
    assert_eq!(av.limits.max_requests, Some(1));
    assert!(av.config_schema.is_some());

    let iptv = parse_manifest_v3(&real_manifest("org.kadr.iptv-public")).unwrap();
    assert_eq!(iptv.id, "org.kadr.iptv-public");
    assert_eq!(iptv.version, "1.0.0-community.1");
    assert!(iptv.is_prerelease());
    assert_eq!(iptv.source_kind, SourceKind::OfficialApi);
    assert_eq!(iptv.kinds, vec![sc_plugin_host::KindV3::SourceProvider]);
    assert_eq!(iptv.capabilities, vec!["catalog", "search", "resolve", "stream"]);
    assert_eq!(iptv.permissions.network.hosts.len(), 9);
    assert_eq!(iptv.permissions.storage.quota_kb, Some(32768));
    assert_eq!(iptv.region_allowlist, vec!["DE"]);
    assert_eq!(iptv.limits.max_requests, Some(20));
    assert_eq!(iptv.execution_mode(), "none");
    assert_eq!(iptv.trust(), "community");
}

#[test]
fn static_policy_table_matches_schemas_json() {
    let policy = read_json(&repo_root().join("schemas/plugins/source-kind-policy.json"));
    let kinds = policy["source_kinds"].as_object().unwrap();
    assert_eq!(kinds.len(), sc_plugin_host::SOURCE_KIND_POLICY.len());
    for (name, rule) in sc_plugin_host::SOURCE_KIND_POLICY {
        let json_rule = &kinds[*name];
        assert!(json_rule.is_object(), "нет правила для {name}");
        let list = |key: &str| -> Vec<String> {
            json_rule[key].as_array().map(|a| a.iter().map(|v| v.as_str().unwrap().to_string()).collect()).unwrap_or_default()
        };
        assert_eq!(rule.allowed_kinds.iter().map(|s| s.to_string()).collect::<Vec<_>>(), list("allowed_kinds"), "{name}: allowed_kinds");
        assert_eq!(rule.allowed_capabilities.iter().map(|s| s.to_string()).collect::<Vec<_>>(), list("allowed_capabilities"), "{name}: allowed_capabilities");
        assert_eq!(rule.host_mode, json_rule["host_mode"].as_str().unwrap(), "{name}: host_mode");
        assert_eq!(rule.host_allowlist.iter().map(|s| s.to_string()).collect::<Vec<_>>(), list("host_allowlist"), "{name}: host_allowlist");
        assert_eq!(rule.allow_local_network, json_rule["allow_local_network"].as_bool().unwrap(), "{name}: allow_local_network");
        assert_eq!(rule.allow_secrets, json_rule["allow_secrets"].as_bool().unwrap(), "{name}: allow_secrets");
        assert_eq!(rule.require_hosts, json_rule["require_hosts"].as_bool().unwrap(), "{name}: require_hosts");
        assert_eq!(rule.forbidden_runtimes.iter().map(|s| s.to_string()).collect::<Vec<_>>(), list("forbidden_runtimes"), "{name}: forbidden_runtimes");
    }
    // Capability vocabulary matches the schema enum exactly.
    let schema = read_json(&repo_root().join("schemas/plugins/plugin-manifest.v3.schema.json"));
    let enum_caps: Vec<String> = schema["$defs"]["capability"]["enum"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
    assert_eq!(enum_caps, V3_CAPABILITIES.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    let enum_kinds: Vec<String> = schema["properties"]["kinds"]["items"]["enum"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
    assert_eq!(enum_kinds, vec!["source-provider", "availability", "embed", "metadata", "subtitles", "filter", "integration", "ui-extension"]);
}

#[test]
fn registry_fixtures_have_expected_verdicts() {
    let fx = repo_root().join("plugins/_registry/fixtures");
    let expectations = read_json(&fx.join("expectations.json"));
    let mut checked = 0;
    for case in expectations["manifest_fixtures"].as_array().unwrap() {
        let file = case["file"].as_str().unwrap();
        let raw = fs::read_to_string(fx.join(file)).unwrap();
        let parsed = parse_manifest_v3(&raw);
        match case["expect"].as_str().unwrap() {
            "valid" => {
                let m = parsed.unwrap_or_else(|e| panic!("{file}: положительная фикстура должна проходить: {e}"));
                // Negative streaming capabilities are absent from positive fixtures.
                assert!(!m.capabilities.iter().any(|c| c == "stream" || c == "resolve") || m.source_kind != SourceKind::AvailabilityOnly, "{file}");
            }
            "invalid" => {
                let err = parsed.err().unwrap_or_else(|| panic!("{file}: негативная фикстура не должна проходить")).to_string();
                let markers: Vec<String> = case["markers"].as_array().map(|a| a.iter().map(|m| m.as_str().unwrap().to_lowercase()).collect()).unwrap_or_default();
                let err_lower = err.to_lowercase();
                // Русские формулировки для тех же классов отказа, что и в policy_check.py.
                let hit = markers.iter().any(|m| {
                    err_lower.contains(m.as_str())
                        || (m == "not in the allowlist" && err_lower.contains("не входит в allowlist"))
                        || (m == "not in verified_hosts" && err_lower.contains("verified_hosts"))
                        || (m == "curated_per_plugin" && err_lower.contains("curated_per_plugin"))
                });
                assert!(hit, "{file}: ошибка '{err}' не содержит ожидаемых маркеров {markers:?}");
            }
            other => panic!("неизвестное ожидание {other}"),
        }
        checked += 1;
    }
    assert_eq!(checked, 10, "в expectations.json должно быть 10 фикстур манифестов");
}

#[test]
fn v3_structural_and_policy_mutations_are_rejected() {
    let base = real_manifest("org.kadr.youtube-official");
    let value: Value = serde_json::from_str(&base).unwrap();

    // unknown top-level field / unknown nested field
    let mut v = value.clone();
    v["extraField"] = json!(true);
    expect_invalid(&v.to_string(), "extraField");
    let mut v = value.clone();
    v["permissions"]["network"]["proxy"] = json!("x");
    expect_invalid(&v.to_string(), "proxy");
    let mut v = value.clone();
    v["limits"]["gpu"] = json!(1);
    expect_invalid(&v.to_string(), "gpu");
    // missing required provenance fields
    for field in ["source_kind", "rights_basis", "terms_url", "region_allowlist", "reviewed_at", "reviewed_by", "takedown_url", "permissions", "limits", "description", "capabilities", "kinds"] {
        let mut v = value.clone();
        v.as_object_mut().unwrap().remove(field);
        expect_invalid(&v.to_string(), field);
    }
    // forbidden capability names / kinds
    for cap in ["drm", "torrent", "p2p", "exec", "eval", "filesystem", "script", "scrape", "extractor", "streams.extract"] {
        let mut v = value.clone();
        v["capabilities"] = json!(["catalog", cap]);
        expect_invalid(&v.to_string(), "запрещённая capability");
    }
    for cap in ["resolve", "stream", "availability.query"] {
        let mut v = value.clone();
        v["capabilities"] = json!(["catalog", "embed.official", cap]);
        expect_invalid(&v.to_string(), "не разрешена");
    }
    let mut v = value.clone();
    v["capabilities"] = json!(["catalog", "search"]); // official_embed requires embed.official
    expect_invalid(&v.to_string(), "embed.official");
    let mut v = value.clone();
    v["kinds"] = json!(["source-provider"]);
    expect_invalid(&v.to_string(), "не разрешён");
    let mut v = value.clone();
    v["kinds"] = json!(["embed", "embed"]);
    expect_invalid(&v.to_string(), "дублирующийся kind");
    let mut v = value.clone();
    v["kinds"] = json!([]);
    expect_invalid(&v.to_string(), "kinds");
    let mut v = value.clone();
    v["kinds"] = json!(["live"]);
    expect_invalid(&v.to_string(), "unknown variant");

    // official_embed: only allowlisted hosts, no wildcard, no local network, no secrets, no wasm/sidecar
    for host in ["*.youtube.com", "evil.example", "youtube.com.evil.example", "googlevideo.com", "*.googlevideo.com", "127.0.0.1", "localhost", "www.youtube.com:443", "http://www.youtube.com"] {
        let mut v = value.clone();
        v["permissions"]["network"]["hosts"] = json!([host]);
        assert!(parse_manifest_v3(&v.to_string()).is_err(), "хост {host} должен быть отклонён");
    }
    let mut v = value.clone();
    v["permissions"]["network"]["hosts"] = json!([]);
    expect_invalid(&v.to_string(), "минимум один хост");
    let mut v = value.clone();
    v["permissions"]["network"]["local_network"] = json!(true);
    expect_invalid(&v.to_string(), "local_network");
    let mut v = value.clone();
    v["permissions"]["secrets"] = json!({"read": ["youtube_api_key"]});
    expect_invalid(&v.to_string(), "secrets.read");
    let mut v = value.clone();
    v["entry"] = json!({"runtime": "wasm", "module": "plugin.wasm", "sha256": "a".repeat(64), "wit": "kadr:plugin@1.0"});
    expect_invalid(&v.to_string(), "запрещён");
    let mut v = value.clone();
    v["entry"] = json!({"runtime": "sidecar", "command": ["helper.exe"]});
    expect_invalid(&v.to_string(), "запрещён");
    // a declared wasm entry on official_api is parsed as metadata only (community, never executed)
    let mut v: Value = serde_json::from_str(&real_manifest("org.kadr.iptv-public")).unwrap();
    v["entry"] = json!({"runtime": "wasm", "module": "plugin.wasm", "sha256": "b".repeat(64), "wit": "kadr:plugin@1.0"});
    let m = parse_manifest_v3(&v.to_string()).unwrap();
    assert_eq!(m.runtime().as_str(), "wasm");
    assert_eq!(m.execution_mode(), "none");

    // provenance field shapes
    for region in ["ru", "RUS", "RUU", "1A", ""] {
        let mut v = value.clone();
        v["region_allowlist"] = json!([region]);
        assert!(parse_manifest_v3(&v.to_string()).is_err(), "регион {region}");
    }
    let mut v = value.clone();
    v["region_allowlist"] = json!([]);
    expect_invalid(&v.to_string(), "region_allowlist");
    for bad in ["2026-12-22T10:30:00+02:00", "2026-12-22 10:30:00Z", "2026-13-01T00:00:00Z", "2026-12-22", "yesterday", "2026-02-30T00:00:00Z"] {
        let mut v = value.clone();
        v["reviewed_at"] = json!(bad);
        assert!(parse_manifest_v3(&v.to_string()).is_err(), "reviewed_at {bad}");
    }
    for field in ["terms_url", "takedown_url", "homepage"] {
        for bad in ["http://example.org/x", "https://user@example.org/x", "https:///nohost", "javascript:alert(1)", "https://exa mple.org/", "ftp://example.org/"] {
            let mut v = value.clone();
            v[field] = json!(bad);
            assert!(parse_manifest_v3(&v.to_string()).is_err(), "{field}={bad}");
        }
    }
    let mut v = value.clone();
    v["rights_basis"] = json!("short");
    expect_invalid(&v.to_string(), "rights_basis");
    let mut v = value.clone();
    v["reviewed_by"] = json!("ab");
    expect_invalid(&v.to_string(), "reviewed_by");
    let mut v = value.clone();
    v["evidence_urls"] = json!(vec!["https://example.org/e".to_string(); 33]);
    expect_invalid(&v.to_string(), "evidence_urls");
    let mut v = value.clone();
    v["version"] = json!("1.0");
    expect_invalid(&v.to_string(), "version");
    let mut v = value.clone();
    v["version"] = json!("not-semver");
    expect_invalid(&v.to_string(), "version");
    let mut v = value.clone();
    v["apiVersion"] = json!("2.0");
    expect_invalid(&v.to_string(), "apiVersion");
    let mut v = value.clone();
    v["id"] = json!("nodots");
    expect_invalid(&v.to_string(), "id");
    assert!(parse_manifest_v3(&format!("{base}{}", " ".repeat(512 * 1024 + 10))).is_err());
}

#[test]
fn v3_availability_only_is_strictly_streamless() {
    let base = real_manifest("org.kadr.watch-availability");
    let value: Value = serde_json::from_str(&base).unwrap();
    // stream/resolve capability or foreign kind
    let mut v = value.clone();
    v["capabilities"] = json!(["availability.query", "resolve"]);
    expect_invalid(&v.to_string(), "не разрешена");
    let mut v = value.clone();
    v["kinds"] = json!(["source-provider"]);
    expect_invalid(&v.to_string(), "не разрешён");
    let mut v = value.clone();
    v["kinds"] = json!(["availability", "embed"]);
    expect_invalid(&v.to_string(), "не разрешён");
    // hosts restricted to TMDB
    for host in ["api.themoviedb.org.evil.example", "evil.example", "www.themoviedb.org", "*.themoviedb.org", "image.tmdb.org"] {
        let mut v = value.clone();
        v["permissions"]["network"]["hosts"] = json!([host]);
        let ok = parse_manifest_v3(&v.to_string());
        if host == "image.tmdb.org" {
            assert!(ok.is_ok());
        } else {
            assert!(ok.is_err(), "хост {host} должен быть отклонён для availability_only");
        }
    }
    // availability descriptor invariants
    for (path, bad, needle) in [
        (vec!["dataset"], json!("custom"), "availability.dataset"),
        (vec!["region_source"], json!("geoip"), "availability.region_source"),
        (vec!["link_policy"], json!("any_url"), "availability.link_policy"),
        (vec!["attribution", "provider"], json!("TMDB"), "availability.attribution"),
        (vec!["attribution", "via"], json!("JustWatch"), "availability.attribution"),
        (vec!["attribution", "label"], json!("TMDB"), "availability.attribution"),
    ] {
        let mut v = value.clone();
        let mut slot = &mut v["availability"];
        for key in &path {
            slot = &mut slot[*key];
        }
        *slot = bad;
        expect_invalid(&v.to_string(), needle);
    }
    let mut v = value.clone();
    v.as_object_mut().unwrap().remove("availability");
    expect_invalid(&v.to_string(), "availability");
    // stream hints in structural fields are refused
    for hint in ["https://cdn.example/x.m3u8", "https://cdn.example/live.mpd", "https://rr.googlevideo.com/videoplayback"] {
        let mut v = value.clone();
        v["evidence_urls"] = json!([hint]);
        let err = parse_manifest_v3(&v.to_string()).expect_err(hint).to_string();
        assert!(err.contains("потоковый признак") || err.contains("запрещённый токен"), "{hint}: {err}");
    }
    // storage.kv / local_network / declarative-only
    let mut v = value.clone();
    v["permissions"]["storage"] = json!({"kv": true});
    expect_invalid(&v.to_string(), "storage.kv");
    let mut v = value.clone();
    v["permissions"]["network"]["local_network"] = json!(true);
    expect_invalid(&v.to_string(), "local_network");
    let mut v = value.clone();
    v["entry"] = json!({"runtime": "wasm", "module": "p.wasm", "sha256": "a".repeat(64), "wit": "kadr:plugin@1.0"});
    expect_invalid(&v.to_string(), "запрещён");
    // secret-like config fields are never allowed in manifests
    let mut v = value.clone();
    v["configSchema"]["properties"]["api_key"] = json!({"type": "string", "x-kadr-secret": true});
    let err = parse_manifest_v3(&v.to_string()).expect_err("api_key").to_string();
    assert!(err.contains("секретоподобные") || err.contains("секрет"), "{err}");
    let mut v = value.clone();
    v["configSchema"]["properties"]["region"]["oneOf"] = json!([]);
    expect_invalid(&v.to_string(), "configSchema");
    let mut v = value.clone();
    v["configSchema"]["additionalProperties"] = json!(true);
    expect_invalid(&v.to_string(), "configSchema");
    let mut v = value.clone();
    v["configSchema"]["properties"]["region"]["pattern"] = json!("([a-z");
    expect_invalid(&v.to_string(), "pattern");
    let mut v = value.clone();
    v["configSchema"]["required"] = json!(["nonexistent"]);
    expect_invalid(&v.to_string(), "required");
    // free text may mention stream prohibitions; forbidden token in structured field is refused
    let mut v = value.clone();
    v["comments"] = json!("Не отдаём .m3u8, .mpd и torrent/magnet: — только ссылка.");
    assert!(parse_manifest_v3(&v.to_string()).is_ok());
    let mut v = value.clone();
    v["author"] = json!("magnet:?xt=urn:btih:abc");
    let err = parse_manifest_v3(&v.to_string()).expect_err("magnet in author").to_string();
    assert!(err.contains("запрещённый токен"), "{err}");
}

#[test]
fn v3_own_server_allows_user_configured_host_only() {
    let path = repo_root().join("plugins/_registry/fixtures/positive-own-server-jellyfin.kadr.plugin.json");
    let raw = fs::read_to_string(&path).unwrap();
    let m = parse_manifest_v3(&raw).unwrap();
    assert_eq!(m.source_kind, SourceKind::OwnServer);
    assert!(m.permissions.network.hosts.is_empty());
    assert!(m.permissions.network.local_network);
    assert_eq!(m.permissions.secrets.read, vec!["jellyfin_access_token"]);
    assert!(m.permissions.storage.kv.eq(&false));
    // own_server must not hardcode public hosts
    let mut v: Value = serde_json::from_str(&raw).unwrap();
    v["permissions"]["network"]["hosts"] = json!(["cdn.example.org"]);
    expect_invalid(&v.to_string(), "own_server");
    // public_domain accepts archive.org and *.archive.org only
    let mut v: Value = serde_json::from_str(&raw).unwrap();
    v["source_kind"] = json!("public_domain");
    let err = parse_manifest_v3(&v.to_string()).expect_err("own_server fixture as public_domain").to_string();
    assert!(err.contains("local_network") || err.contains("secrets") || err.contains("хост"), "{err}");
    // module limits: a stricter host ceiling is respected
    let host = HostLimits { max_timeout_ms: 5000, max_memory_mb: 128, max_requests: 30, max_storage_quota_kb: 65536 };
    let yt = real_manifest("org.kadr.youtube-official");
    let err = parse_manifest_v3_with_limits(&yt, &host).unwrap_err().to_string();
    assert!(err.contains("timeoutMs"), "{err}");
}

#[test]
fn manager_lists_v3_plugins_valid_disabled_unknown_and_enables_idempotently() {
    let dir = tempfile::tempdir().unwrap();
    let plugins = dir.path().join("plugins");
    for name in ["org.kadr.youtube-official", "org.kadr.watch-availability", "org.kadr.iptv-public", "org.kadr.archive-public-domain"] {
        let src = repo_root().join("plugins").join(name);
        let dst = plugins.join(name);
        fs::create_dir_all(&dst).unwrap();
        fs::copy(src.join("kadr.plugin.json"), dst.join("kadr.plugin.json")).unwrap();
    }
    // A broken v3 copy must stay invalid with a clear reason.
    let mut bad: Value = serde_json::from_str(&real_manifest("org.kadr.youtube-official")).unwrap();
    bad["id"] = json!("org.kadr.broken-v3.plugin");
    bad["capabilities"] = json!(["catalog", "embed.official", "torrent"]);
    write_pkg(&plugins, "org.kadr.broken-v3.plugin", &bad.to_string());

    let state_dir = dir.path().join("state");
    let mgr = PluginManager::with_dirs(&state_dir, vec![plugins.clone()]);
    let list = mgr.list();
    assert_eq!(list.len(), 5, "{:?}", list.iter().map(|p| (&p.id, &p.last_error)).collect::<Vec<_>>());
    let by_id = |id: &str| list.iter().find(|p| p.id == id).unwrap_or_else(|| panic!("нет {id} в списке"));

    let yt = by_id("org.kadr.youtube.official");
    assert!(yt.valid && !yt.enabled, "{:?}", yt.last_error);
    assert_eq!(yt.state, PluginState::Disabled);
    assert_eq!(yt.health, Health::Unknown);
    assert_eq!(yt.schema_version, 3);
    assert_eq!(yt.kinds, vec!["embed"]);
    assert_eq!(yt.capabilities, vec!["catalog", "search", "embed.official"]);
    assert_eq!(yt.source_kind.as_deref(), Some("official_embed"));
    assert_eq!(yt.trust, Some("community"));
    assert_eq!(yt.execution_mode, Some("none"));
    assert_eq!(yt.runtime, sc_plugin_host::Runtime::Declarative);
    assert!(!yt.prerelease);
    assert!(yt.config_schema.as_ref().unwrap()["properties"]["channels"].is_object());
    assert_eq!(yt.permissions["network"]["localNetwork"], false);
    assert_eq!(yt.permissions["storage"]["kv"], true);
    assert!(yt.permissions_summary.iter().any(|s| s.contains("www.youtube.com")));

    let av = by_id("org.kadr.watch-availability.tmdb");
    assert!(av.valid, "{:?}", av.last_error);
    assert_eq!(av.state, PluginState::Disabled);
    assert_eq!(av.health, Health::Unknown);
    assert_eq!(av.kinds, vec!["availability"]);
    assert_eq!(av.capabilities, vec!["availability.query"]);
    assert_eq!(av.source_kind.as_deref(), Some("availability_only"));
    assert_eq!(av.version, "0.1.0");

    let iptv = by_id("org.kadr.iptv-public");
    assert!(iptv.valid, "{:?}", iptv.last_error);
    assert_eq!(iptv.state, PluginState::Disabled, "community disabled by default");
    assert_eq!(iptv.health, Health::Unknown);
    assert_eq!(iptv.kinds, vec!["source-provider"]);
    assert_eq!(iptv.source_kind.as_deref(), Some("official_api"));
    assert!(iptv.prerelease);
    assert_eq!(iptv.trust, Some("community"));
    assert_eq!(iptv.limits.as_ref().unwrap()["maxRequests"], 20);

    let archive = by_id("org.kadr.archive-public-domain");
    assert!(archive.valid);
    assert_eq!(archive.schema_version, 1);
    assert_eq!(archive.kinds, vec!["source-provider"]);
    assert_eq!(archive.source_kind, None, "v1 не имеет sourceKind");
    assert_eq!(archive.execution_mode, None);

    let broken = by_id("org.kadr.broken-v3.plugin");
    assert!(!broken.valid);
    assert_eq!(broken.state, PluginState::Invalid);
    assert!(broken.last_error.as_deref().unwrap_or("").contains("torrent"), "{:?}", broken.last_error);

    // Detail/introspection for v3.
    let detail = mgr.get("org.kadr.watch-availability.tmdb").unwrap();
    let intro = detail.introspection.unwrap();
    assert_eq!(intro["schemaVersion"], 3);
    assert_eq!(intro["runtime"], "declarative");
    assert_eq!(intro["executionMode"], "none");
    assert_eq!(intro["sourceKind"], "availability_only");
    assert_eq!(intro["trust"], "community");
    assert_eq!(intro["kinds"], json!(["availability"]));
    assert_eq!(intro["regions"], json!([]));
    assert_eq!(intro["availability"]["dataset"], "tmdb_watch_providers");
    assert_eq!(intro["availability"]["attribution"]["label"], "Данные о доступности: JustWatch / TMDB");
    assert_eq!(intro["configSchema"]["properties"]["region"]["type"], "string");
    assert_eq!(intro["configSchema"]["required"], json!(["region"]));
    assert_eq!(intro["secretConfigKeys"], json!([]));
    let prov = detail.provenance.unwrap();
    assert_eq!(prov["source_kind"], "availability_only");
    assert_eq!(prov["trust"], "community");
    assert_eq!(prov["reviewed_at"], "2026-12-22T10:30:00Z");
    assert_eq!(prov["takedown_url"], "https://kadr.local/registry/takedown");
    assert!(detail.diagnostics.iter().any(|d| d.contains("community")));
    assert!(detail.diagnostics.iter().all(|d| !d.contains("prerelease")));
    let iptv_detail = mgr.get("org.kadr.iptv-public").unwrap();
    assert!(iptv_detail.diagnostics.iter().any(|d| d.contains("prerelease")));
    let iptv_intro = iptv_detail.introspection.clone().unwrap();
    assert_eq!(iptv_intro["prerelease"], true);
    assert_eq!(iptv_intro["hosts"].as_array().unwrap().len(), 9);
    // v1/v2 details have no v3 introspection.
    assert!(mgr.get("org.kadr.archive-public-domain").unwrap().introspection.is_none());
    assert!(mgr.get("org.kadr.archive-public-domain").unwrap().provenance.is_none());

    // Enable/disable of valid v3: idempotent, health ok only while enabled.
    for id in ["org.kadr.youtube.official", "org.kadr.watch-availability.tmdb", "org.kadr.iptv-public"] {
        let first = mgr.enable(id).unwrap_or_else(|e| panic!("enable {id}: {e}"));
        assert!(first.changed && first.plugin.enabled);
        assert_eq!(first.plugin.state, PluginState::Enabled);
        assert_eq!(first.plugin.health, Health::Ok);
        assert_eq!(first.plugin.execution_mode, Some("none"));
        let second = mgr.enable(id).unwrap();
        assert!(!second.changed, "повторный enable {id} идемпотентен");
        assert_eq!(mgr.logs(id).unwrap().iter().filter(|e| e.message.contains("повторный enable")).count(), 1);
        // v3 is registration-only: no executable provider appears for any of them.
        assert!(mgr.active_providers().is_empty(), "v3 не должен попадать в active_providers");
    }
    // health-check stub: enabled → ok, disabled → unknown
    let (health, checked) = mgr.health_check("org.kadr.youtube.official").unwrap();
    assert_eq!(health, Health::Ok);
    assert!(checked.is_some());
    let off = mgr.disable("org.kadr.iptv-public").unwrap();
    assert!(off.changed);
    assert_eq!(off.plugin.state, PluginState::Disabled);
    assert!(!mgr.disable("org.kadr.iptv-public").unwrap().changed);
    let (health, _) = mgr.health_check("org.kadr.iptv-public").unwrap();
    assert_eq!(health, Health::Unknown);
    // invalid v3 cannot be enabled
    assert!(mgr.enable("org.kadr.broken-v3.plugin").is_err());
    // archive v1 enabled → the only active provider is the v1 one
    mgr.enable("org.kadr.archive-public-domain").unwrap();
    let active = mgr.active_providers();
    assert_eq!(active.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), vec!["org.kadr.archive-public-domain"]);

    // v3 logs mention registration-only mode.
    let yt_logs = mgr.logs("org.kadr.youtube.official").unwrap();
    assert!(yt_logs.iter().any(|e| e.level == LogLevel::Info && e.message.contains("только регистрация")));

    // State persists across restart: youtube + archive enabled, iptv disabled.
    let persisted: Value = serde_json::from_str(&fs::read_to_string(state_dir.join("state.json")).unwrap()).unwrap();
    assert_eq!(persisted["plugins"]["org.kadr.youtube.official"]["enabled"], true);
    assert_eq!(persisted["plugins"]["org.kadr.iptv-public"]["enabled"], false);
    assert_eq!(mgr.v3_manifest("org.kadr.youtube.official").unwrap().id, "org.kadr.youtube.official");
    assert!(mgr.v3_manifest("org.kadr.archive-public-domain").is_err());
    drop(mgr);
    let mgr2 = PluginManager::with_dirs(&state_dir, vec![plugins]);
    let yt2 = mgr2.get("org.kadr.youtube.official").unwrap().summary;
    assert!(yt2.valid && yt2.enabled && yt2.health == Health::Ok, "v3 enabled пережил рестарт");
    let iptv2 = mgr2.get("org.kadr.iptv-public").unwrap().summary;
    assert!(iptv2.valid && !iptv2.enabled && iptv2.health == Health::Unknown);
    assert_eq!(mgr2.active_providers().len(), 1, "после рестарта активен только v1 archive");
    // Disabling a v3 plugin after restart is also idempotent and persisted.
    assert!(mgr2.disable("org.kadr.youtube.official").unwrap().changed);
    assert!(!mgr2.disable("org.kadr.youtube.official").unwrap().changed);
}

//! HTTP API плагинов KADR (task-50): `/api/plugins/*`.
//!
//! Все маршруты монтируются в общий `build_app` и наследуют loopback
//! origin-guard (`origin_guard`), т.е. cross-origin POST отклоняется, как и
//! для остальных `/api`. Ошибки — всегда JSON `{ok:false,error,reason}`.
//!
//! MVP без исполнения кода: отдаём реестр из [`sc_plugin_host::PluginManager`],
//! переключаем enabled/disabled (идемпотентно, состояние на диске) и логи.

use crate::server::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use sc_plugin_host::{PluginError, PluginManager};
use serde_json::{json, Value};
use std::sync::Arc;

/// Маршруты плагинов; встраиваются в `build_app` через `.merge(...)`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/plugins", get(list_plugins))
        .route("/api/plugins/rescan", post(rescan_plugins))
        .route("/api/plugins/{id}", get(get_plugin))
        .route("/api/plugins/{id}/enable", post(enable_plugin))
        .route("/api/plugins/{id}/disable", post(disable_plugin))
        .route("/api/plugins/{id}/logs", get(plugin_logs))
        .route("/api/plugins/{id}/health", post(plugin_health))
}

/// Ошибка API плагинов в формате `{ok:false,error,reason}`.
#[derive(Debug)]
struct ApiFailure {
    status: StatusCode,
    error: &'static str,
    reason: String,
}

impl ApiFailure {
    fn new(status: StatusCode, error: &'static str, reason: impl Into<String>) -> Self {
        Self {
            status,
            error,
            reason: reason.into(),
        }
    }
}

impl From<PluginError> for ApiFailure {
    fn from(error: PluginError) -> Self {
        let code = error.code();
        let status = match &error {
            PluginError::NotFound(_) => StatusCode::NOT_FOUND,
            PluginError::InvalidPlugin { .. } => StatusCode::CONFLICT,
            PluginError::Storage(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self {
            status,
            error: code,
            reason: error.reason(),
        }
    }
}

impl IntoResponse for ApiFailure {
    fn into_response(self) -> Response {
        if self.status == StatusCode::INTERNAL_SERVER_ERROR {
            eprintln!("plugins api error: {}", self.reason);
        }
        (
            self.status,
            Json(json!({"ok": false, "error": self.error, "reason": self.reason})),
        )
            .into_response()
    }
}

type PluginApiResult = Result<Json<Value>, ApiFailure>;

fn manager(state: &AppState) -> Arc<PluginManager> {
    Arc::clone(&state.plugins)
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn summaries(manager: &PluginManager) -> Result<Value, ApiFailure> {
    serde_json::to_value(manager.list())
        .map_err(|e| ApiFailure::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string()))
}

/// `GET /api/plugins` — список установленных плагинов (валидных и невалидных).
async fn list_plugins(State(state): State<AppState>) -> PluginApiResult {
    let manager = manager(&state);
    let plugins = summaries(&manager)?;
    let count = plugins.as_array().map(|a| a.len()).unwrap_or(0);
    Ok(Json(json!({
        "ok": true,
        "plugins": plugins,
        "count": count,
        "scannedAt": now_iso(),
    })))
}

/// `GET /api/plugins/{id}` — карточка плагина + сырой JSON манифеста.
async fn get_plugin(State(state): State<AppState>, Path(id): Path<String>) -> PluginApiResult {
    let manager = manager(&state);
    let detail = manager.get(&id)?;
    // v3: `introspection` (kinds/capabilities/runtime/executionMode/trust/configSchema/limits/availability)
    // и `provenance` дублируются на верхнем уровне ответа для удобства UI/движка; для v1/v2 — null.
    let introspection = detail.introspection.clone().unwrap_or(Value::Null);
    let provenance = detail.provenance.clone().unwrap_or(Value::Null);
    let plugin = serde_json::to_value(&detail).map_err(|e| {
        ApiFailure::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string())
    })?;
    Ok(Json(json!({
        "ok": true,
        "plugin": plugin,
        "introspection": introspection,
        "provenance": provenance,
    })))
}

/// `POST /api/plugins/{id}/enable` — идемпотентно включить валидный плагин.
async fn enable_plugin(State(state): State<AppState>, Path(id): Path<String>) -> PluginApiResult {
    let manager = manager(&state);
    let result = manager.enable(&id)?;
    Ok(Json(json!({
        "ok": true,
        "changed": result.changed,
        "plugin": result.plugin,
    })))
}

/// `POST /api/plugins/{id}/disable` — идемпотентно выключить плагин.
async fn disable_plugin(State(state): State<AppState>, Path(id): Path<String>) -> PluginApiResult {
    let manager = manager(&state);
    let result = manager.disable(&id)?;
    Ok(Json(json!({
        "ok": true,
        "changed": result.changed,
        "plugin": result.plugin,
    })))
}

/// `POST /api/plugins/rescan` — перечитать папки плагинов.
async fn rescan_plugins(State(state): State<AppState>) -> PluginApiResult {
    let manager = manager(&state);
    let report = manager.rescan();
    let plugins = serde_json::to_value(&report.plugins).map_err(|e| {
        ApiFailure::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", e.to_string())
    })?;
    Ok(Json(json!({
        "ok": true,
        "added": report.added,
        "removed": report.removed,
        "changed": report.changed,
        "total": report.total,
        "scannedAt": report.scanned_at,
        "plugins": plugins,
    })))
}

/// `GET /api/plugins/{id}/logs` — кольцевой лог плагина (старые первыми).
async fn plugin_logs(State(state): State<AppState>, Path(id): Path<String>) -> PluginApiResult {
    let manager = manager(&state);
    let entries = manager.logs(&id)?;
    let capacity = sc_plugin_host::DEFAULT_LOG_CAPACITY;
    let count = entries.len();
    Ok(Json(json!({
        "ok": true,
        "id": id,
        "entries": entries,
        "count": count,
        "capacity": capacity,
    })))
}

/// `POST /api/plugins/{id}/health` — health-check (заглушка MVP: ok/unknown).
async fn plugin_health(State(state): State<AppState>, Path(id): Path<String>) -> PluginApiResult {
    let manager = manager(&state);
    let (health, checked_at) = manager.health_check(&id)?;
    Ok(Json(json!({
        "ok": true,
        "id": id,
        "health": health.as_str(),
        "checkedAt": checked_at,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;

    async fn body_json(response: Response) -> (StatusCode, Value) {
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        (status, value)
    }

    fn test_state(dir: &std::path::Path) -> AppState {
        let store = Arc::new(sc_store::Store::open_in_memory().unwrap());
        let state = crate::server::tests::state_without_provider(store, false, "missing_credential");
        let mut state = state;
        state.plugins = Arc::new(PluginManager::with_dirs(&dir.join("state"), vec![dir.join("plugins")]));
        state
    }

    fn write_pkg(dir: &std::path::Path, dirname: &str, manifest: &str) {
        let package = dir.join("plugins").join(dirname);
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(package.join("kadr.plugin.json"), manifest).unwrap();
    }

    const ECHO_V1: &str = r#"{
      "schema_version": 1,
      "id": "example.echo.source",
      "name": "Echo Source",
      "version": "1.0.0",
      "capabilities": ["catalog"],
      "permissions": {"network": {"hosts": ["api.example.org"]}},
      "rows": [{
        "id": "items",
        "title": {"en": "Items"},
        "request": {"url": "https://api.example.org/search?page={page}"},
        "items_pointer": "/items",
        "map": {"title": "/title", "url": "/id"}
      }]
    }"#;

    const V2_DECL: &str = r#"{
      "schema_version": 2,
      "apiVersion": "1.0",
      "id": "org.example.publicdomain.archive",
      "name": "Public Domain Archive",
      "version": "1.3.0",
      "kinds": ["source-provider"],
      "capabilities": ["search", "catalog"],
      "permissions": {"network": {"hosts": ["archive.org"]}},
      "license": "MIT"
    }"#;

    #[tokio::test]
    async fn list_enable_disable_logs_and_errors_over_handlers() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        write_pkg(dir.path(), "example.echo.source", ECHO_V1);
        write_pkg(dir.path(), "org.example.publicdomain.archive", V2_DECL);
        write_pkg(dir.path(), "org.example.broken", r#"{"schema_version": 1, "id": "org.example.broken"}"#);

        // rescan picks up three packages, one invalid.
        let (status, value) = body_json(rescan_plugins(State(state.clone())).await.unwrap().into_response()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(value["ok"], true);
        assert_eq!(value["added"].as_array().unwrap().len(), 3);
        assert_eq!(value["total"], 3);

        // list
        let (status, value) = body_json(list_plugins(State(state.clone())).await.unwrap().into_response()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(value["ok"], true);
        assert_eq!(value["count"], 3);
        let plugins = value["plugins"].as_array().unwrap();
        let echo = plugins.iter().find(|p| p["id"] == "example.echo.source").unwrap();
        assert_eq!(echo["enabled"], false);
        assert_eq!(echo["valid"], true);
        assert_eq!(echo["state"], "disabled");
        assert_eq!(echo["health"], "unknown");
        assert_eq!(echo["kinds"][0], "source-provider");
        assert_eq!(echo["permissions"]["network"]["hosts"][0], "api.example.org");
        assert!(echo["permissionsSummary"].as_array().unwrap().iter().any(|s| s.as_str().unwrap().contains("api.example.org")));
        let broken = plugins.iter().find(|p| p["valid"] == false).unwrap();
        assert_eq!(broken["state"], "invalid");
        assert!(broken["lastError"].as_str().unwrap().len() > 5);

        // detail
        let (status, value) = body_json(get_plugin(State(state.clone()), Path("example.echo.source".into())).await.unwrap().into_response()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(value["plugin"]["manifest"]["schema_version"], 1);
        assert_eq!(value["plugin"]["name"], "Echo Source");

        // enable twice: second is a no-op
        let (status, first) = body_json(enable_plugin(State(state.clone()), Path("example.echo.source".into())).await.unwrap().into_response()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(first["changed"], true);
        assert_eq!(first["plugin"]["state"], "enabled");
        assert_eq!(first["plugin"]["health"], "ok");
        let (_, second) = body_json(enable_plugin(State(state.clone()), Path("example.echo.source".into())).await.unwrap().into_response()).await;
        assert_eq!(second["changed"], false);
        assert_eq!(second["plugin"]["enabled"], true);

        // disable twice: second is a no-op
        let (_, first) = body_json(disable_plugin(State(state.clone()), Path("example.echo.source".into())).await.unwrap().into_response()).await;
        assert_eq!(first["changed"], true);
        let (_, second) = body_json(disable_plugin(State(state.clone()), Path("example.echo.source".into())).await.unwrap().into_response()).await;
        assert_eq!(second["changed"], false);
        assert_eq!(second["plugin"]["state"], "disabled");

        // logs
        let (status, logs) = body_json(plugin_logs(State(state.clone()), Path("example.echo.source".into())).await.unwrap().into_response()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(logs["ok"], true);
        assert_eq!(logs["capacity"], 200);
        let entries = logs["entries"].as_array().unwrap();
        assert!(entries.iter().any(|e| e["message"].as_str().unwrap().contains("включён")));
        assert!(entries.iter().any(|e| e["message"].as_str().unwrap().contains("выключен")));
        assert!(entries.iter().all(|e| e["ts"].is_string() && e["level"].is_string() && e["message"].is_string()));

        // health stub
        let (status, health) = body_json(plugin_health(State(state.clone()), Path("example.echo.source".into())).await.unwrap().into_response()).await;
        assert_eq!(status, StatusCode::OK);
        // Disabling resets the health of a valid plugin to "unknown" (not probed
        // while disabled); enabling again reports "ok".
        assert_eq!(health["health"], "unknown");
        enable_plugin(State(state.clone()), Path("example.echo.source".into())).await.unwrap();
        let (_, health) = body_json(plugin_health(State(state.clone()), Path("example.echo.source".into())).await.unwrap().into_response()).await;
        assert_eq!(health["health"], "ok");

        // errors: invalid enable -> 409; unknown -> 404; all with ok:false/error/reason.
        let failed = enable_plugin(State(state.clone()), Path("org.example.broken".into())).await.unwrap_err();
        let (status, value) = body_json(failed.into_response()).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"], "invalid_plugin");
        assert!(value["reason"].as_str().unwrap().len() > 3);
        for failed in [
            get_plugin(State(state.clone()), Path("nope.missing.plugin".into())).await.unwrap_err(),
            enable_plugin(State(state.clone()), Path("nope.missing.plugin".into())).await.unwrap_err(),
            disable_plugin(State(state.clone()), Path("nope.missing.plugin".into())).await.unwrap_err(),
            plugin_logs(State(state.clone()), Path("nope.missing.plugin".into())).await.unwrap_err(),
            plugin_health(State(state.clone()), Path("nope.missing.plugin".into())).await.unwrap_err(),
        ] {
            let (status, value) = body_json(failed.into_response()).await;
            assert_eq!(status, StatusCode::NOT_FOUND);
            assert_eq!(value["ok"], false);
            assert_eq!(value["error"], "not_found");
            assert!(value["reason"].as_str().unwrap().contains("nope.missing.plugin"));
        }
    }

    fn repo_plugin(dir: &str) -> String {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap();
        std::fs::read_to_string(root.join("plugins").join(dir).join("kadr.plugin.json")).unwrap()
    }

    #[tokio::test]
    async fn v3_plugins_are_valid_disabled_unknown_and_enable_idempotently_without_execution() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        for name in ["org.kadr.youtube-official", "org.kadr.watch-availability", "org.kadr.iptv-public"] {
            write_pkg(dir.path(), name, &repo_plugin(name));
        }
        state.plugins.rescan();

        let (status, value) = body_json(list_plugins(State(state.clone())).await.unwrap().into_response()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(value["count"], 3, "{value}");
        let plugins = value["plugins"].as_array().unwrap();
        let yt = plugins.iter().find(|p| p["id"] == "org.kadr.youtube.official").expect("youtube in list");
        assert_eq!(yt["valid"], true, "{yt}");
        assert_eq!(yt["enabled"], false);
        assert_eq!(yt["state"], "disabled");
        assert_eq!(yt["health"], "unknown");
        assert_eq!(yt["schemaVersion"], 3);
        assert_eq!(yt["kinds"], json!(["embed"]));
        assert_eq!(yt["capabilities"], json!(["catalog", "search", "embed.official"]));
        assert_eq!(yt["sourceKind"], "official_embed");
        assert_eq!(yt["trust"], "community");
        assert_eq!(yt["executionMode"], "none");
        assert_eq!(yt["prerelease"], false);
        assert!(yt["configSchema"]["properties"]["channels"].is_object());
        assert_eq!(yt["permissions"]["network"]["localNetwork"], false);
        assert_eq!(yt["healthCheckedAt"], Value::Null);
        let av = plugins.iter().find(|p| p["id"] == "org.kadr.watch-availability.tmdb").expect("availability in list");
        assert_eq!(av["valid"], true, "{av}");
        assert_eq!(av["state"], "disabled");
        assert_eq!(av["health"], "unknown");
        assert_eq!(av["kinds"], json!(["availability"]));
        assert_eq!(av["sourceKind"], "availability_only");
        let iptv = plugins.iter().find(|p| p["id"] == "org.kadr.iptv-public").expect("iptv in list");
        assert_eq!(iptv["valid"], true, "{iptv}");
        assert_eq!(iptv["state"], "disabled");
        assert_eq!(iptv["health"], "unknown");
        assert_eq!(iptv["prerelease"], true);
        assert_eq!(iptv["sourceKind"], "official_api");
        assert_eq!(iptv["kinds"], json!(["source-provider"]));

        // Detail: introspection/provenance exposed both inside `plugin` and at top level.
        let (status, detail) = body_json(get_plugin(State(state.clone()), Path("org.kadr.watch-availability.tmdb".into())).await.unwrap().into_response()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(detail["introspection"]["sourceKind"], "availability_only");
        assert_eq!(detail["provenance"]["trust"], "community");
        assert_eq!(detail["plugin"]["introspection"]["executionMode"], "none");
        assert_eq!(detail["plugin"]["introspection"]["availability"]["dataset"], "tmdb_watch_providers");
        assert_eq!(detail["plugin"]["provenance"]["rights_basis"], detail["plugin"]["manifest"]["rights_basis"]);
        assert!(detail["plugin"]["diagnostics"].as_array().unwrap().iter().any(|d| d.as_str().unwrap().contains("community")));

        // Enable: idempotent; health flips to ok, executionMode stays "none".
        for id in ["org.kadr.youtube.official", "org.kadr.watch-availability.tmdb", "org.kadr.iptv-public"] {
            let (status, first) = body_json(enable_plugin(State(state.clone()), Path(id.into())).await.unwrap().into_response()).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(first["changed"], true);
            assert_eq!(first["plugin"]["state"], "enabled");
            assert_eq!(first["plugin"]["health"], "ok");
            assert_eq!(first["plugin"]["executionMode"], "none");
            let (status, second) = body_json(enable_plugin(State(state.clone()), Path(id.into())).await.unwrap().into_response()).await;
            assert_eq!(status, StatusCode::OK);
            assert_eq!(second["changed"], false);
            assert_eq!(second["plugin"]["enabled"], true);
        }
        // No executable provider is produced for v3 (IPTV live HLS is out of scope).
        assert!(state.plugins.active_providers().is_empty());
        let (status, health) = body_json(plugin_health(State(state.clone()), Path("org.kadr.iptv-public".into())).await.unwrap().into_response()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(health["health"], "ok");
        // Disable: idempotent; a disabled plugin is back to health=unknown.
        let (status, off) = body_json(disable_plugin(State(state.clone()), Path("org.kadr.youtube.official".into())).await.unwrap().into_response()).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(off["changed"], true);
        assert_eq!(off["plugin"]["state"], "disabled");
        assert_eq!(off["plugin"]["health"], "unknown");
        let (_, off2) = body_json(disable_plugin(State(state.clone()), Path("org.kadr.youtube.official".into())).await.unwrap().into_response()).await;
        assert_eq!(off2["changed"], false);
        let (_, off) = body_json(disable_plugin(State(state.clone()), Path("org.kadr.iptv-public".into())).await.unwrap().into_response()).await;
        assert_eq!(off["changed"], true);
        let (_, logs) = body_json(plugin_logs(State(state.clone()), Path("org.kadr.watch-availability.tmdb".into())).await.unwrap().into_response()).await;
        assert!(logs["entries"].as_array().unwrap().iter().any(|e| e["message"].as_str().unwrap().contains("только регистрация")));

        // Simulated restart: watch-availability stays enabled (health ok), youtube/iptv stay disabled (health unknown).
        let restarted = test_state(dir.path());
        let (_, list2) = body_json(list_plugins(State(restarted.clone())).await.unwrap().into_response()).await;
        let p2 = list2["plugins"].as_array().unwrap();
        let yt2 = p2.iter().find(|p| p["id"] == "org.kadr.youtube.official").unwrap();
        assert_eq!(yt2["valid"], true);
        assert_eq!(yt2["state"], "disabled");
        assert_eq!(yt2["health"], "unknown");
        let av2 = p2.iter().find(|p| p["id"] == "org.kadr.watch-availability.tmdb").unwrap();
        assert_eq!(av2["state"], "enabled");
        assert_eq!(av2["health"], "ok");
        assert_eq!(av2["valid"], true);
        let iptv2 = p2.iter().find(|p| p["id"] == "org.kadr.iptv-public").unwrap();
        assert_eq!(iptv2["state"], "disabled");
        assert_eq!(iptv2["health"], "unknown");
        // The disabled-after-restart youtube plugin can be enabled again idempotently.
        let (_, again) = body_json(enable_plugin(State(restarted.clone()), Path("org.kadr.youtube.official".into())).await.unwrap().into_response()).await;
        assert_eq!(again["changed"], true);
        assert_eq!(again["plugin"]["health"], "ok");
    }

    /// Minimal HTTP/1.1 client over raw TCP (no extra dev-dependencies).
    async fn http(addr: std::net::SocketAddr, method: &str, path: &str, origin: Option<&str>) -> (u16, Value) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n",
            addr.port()
        );
        if let Some(origin) = origin {
            request.push_str(&format!("Origin: {origin}\r\n"));
        }
        request.push_str("\r\n");
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        let text = String::from_utf8_lossy(&response).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").expect("HTTP response has headers");
        let status: u16 = head.split_whitespace().nth(1).unwrap().parse().unwrap();
        let value: Value = serde_json::from_str(body).unwrap_or_else(|_| json!({"raw": body}));
        (status, value)
    }

    #[tokio::test]
    async fn full_app_routes_cover_plugins_and_existing_endpoints_and_origin_guard() {
        let dir = tempfile::tempdir().unwrap();
        let state = test_state(dir.path());
        write_pkg(dir.path(), "example.echo.source", ECHO_V1);
        write_pkg(dir.path(), "org.example.publicdomain.archive", V2_DECL);
        state.plugins.rescan();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = crate::server::build_app(state.clone());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let (status, value) = http(addr, "GET", "/api/plugins", None).await;
        assert_eq!(status, 200);
        assert_eq!(value["ok"], true);
        assert_eq!(value["count"], 2);
        assert!(value["plugins"].as_array().unwrap().iter().any(|p| p["id"] == "org.example.publicdomain.archive" && p["version"] == "1.3.0"));

        // Existing routes still work next to the merged plugin router.
        let (status, health) = http(addr, "GET", "/api/health", None).await;
        assert_eq!(status, 200, "health: {health}");

        // Cross-origin mutating request is rejected by the shared origin guard.
        let (status, value) = http(addr, "POST", "/api/plugins/example.echo.source/enable", Some("https://evil.example")).await;
        assert_eq!(status, 403);
        assert_eq!(value["error"], "cross-origin request rejected");
        assert!(!state.plugins.get("example.echo.source").unwrap().summary.enabled);

        // Same-origin (loopback UI) enable/disable round-trip.
        let (status, value) = http(addr, "POST", "/api/plugins/example.echo.source/enable", Some("http://127.0.0.1:5173")).await;
        assert_eq!(status, 200, "{value}");
        assert_eq!(value["ok"], true);
        assert_eq!(value["changed"], true);
        let (status, value) = http(addr, "POST", "/api/plugins/example.echo.source/disable", Some("http://localhost:8788")).await;
        assert_eq!(status, 200);
        assert_eq!(value["changed"], true);
        let (status, value) = http(addr, "POST", "/api/plugins/example.echo.source/disable", None).await;
        assert_eq!(status, 200);
        assert_eq!(value["changed"], false);

        let (status, value) = http(addr, "GET", "/api/plugins/example.echo.source/logs", None).await;
        assert_eq!(status, 200);
        assert!(value["entries"].as_array().unwrap().iter().any(|e| e["message"].as_str().unwrap().contains("включён")));
        let (status, value) = http(addr, "GET", "/api/plugins/does.not.exist/logs", None).await;
        assert_eq!(status, 404);
        assert_eq!(value, json!({"ok": false, "error": "not_found", "reason": "плагин 'does.not.exist' не найден"}));
        let (status, value) = http(addr, "POST", "/api/plugins/rescan", None).await;
        assert_eq!(status, 200);
        assert_eq!(value["ok"], true);
        assert_eq!(value["total"], 2);
        // state.json was written next to the logs/ folder under the state dir.
        let persisted: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join("state").join("state.json")).unwrap()).unwrap();
        assert_eq!(persisted["plugins"]["example.echo.source"]["enabled"], false);

        server.abort();
    }
}

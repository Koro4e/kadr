//! HTTP-level tests for the F1 (task-60) watchlist / personal ratings API.
//!
//! Declared inside `server.rs::tests` so it can exercise the real
//! [`build_app`] route table (including the `origin_guard` middleware) over a
//! throwaway loopback listener, exactly like a browser on `:5180` does.

use super::*;
use std::collections::HashMap;

struct TestServer {
    address: SocketAddr,
    store: Arc<Store>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn start() -> TestServer {
    let store = Arc::new(Store::open_in_memory().unwrap());
    for id in ["local:alpha", "local:beta", "local:gamma"] {
        store
            .upsert_title(&title_with_tmdb_id(id, MediaKind::Movie, None))
            .unwrap();
    }
    let state = state_without_provider(Arc::clone(&store), false, "missing_credential");
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let address = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    TestServer { address, store, handle }
}

/// Raw HTTP/1.1 exchange with optional extra headers. Returns (status, JSON).
async fn call(
    server: &TestServer,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> (u16, Value) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(server.address).await.unwrap();
    let mut host = format!("Host: {}\r\n", server.address);
    for (name, value) in headers {
        if name.eq_ignore_ascii_case("host") {
            host = format!("Host: {value}\r\n");
        }
    }
    let mut request = format!("{method} {path} HTTP/1.1\r\n{host}Connection: close\r\n");
    for (name, value) in headers {
        if !name.eq_ignore_ascii_case("host") {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
    }
    if let Some(body) = body {
        request.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        ));
    }
    request.push_str("\r\n");
    if let Some(body) = body {
        request.push_str(body);
    }
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = Vec::new();
    stream.read_to_end(&mut response).await.unwrap();
    let text = String::from_utf8_lossy(&response).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((text.as_str(), ""));
    let status: u16 = head
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}

async fn get(server: &TestServer, path: &str) -> (u16, Value) {
    call(server, "GET", path, &[], None).await
}
async fn put_json(server: &TestServer, path: &str, body: Value) -> (u16, Value) {
    let text = body.to_string();
    call(server, "PUT", path, &[], Some(&text)).await
}
async fn delete(server: &TestServer, path: &str) -> (u16, Value) {
    call(server, "DELETE", path, &[], None).await
}

/// Favorites order is not part of the F1 contract: compare as a set (sorted).
fn favorite_ids(value: &Value) -> Vec<String> {
    let mut ids: Vec<String> = value["ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|id| id.as_str().unwrap().to_owned())
        .collect();
    ids.sort();
    ids
}
fn ids(value: &Value) -> Vec<String> {
    value["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["title_id"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn watchlist_routes_are_idempotent_ordered_newest_first_and_404_unknown() {
    let server = start().await;
    let (status, empty) = get(&server, "/api/watchlist").await;
    assert_eq!(status, 200);
    assert_eq!(empty["items"], json!([]));
    assert_eq!(empty["total"], 0);

    // Add alpha, then beta: the newest is listed first.
    let (status, a1) = call(&server, "PUT", "/api/watchlist/local:alpha", &[], None).await;
    assert_eq!(status, 200, "{a1}");
    assert_eq!(a1["ok"], true);
    assert_eq!(a1["title_id"], "local:alpha");
    assert_eq!(a1["in_watchlist"], true);
    // The id contains ':' — make sure axum's `{title_id}` captured it whole.
    let added_at = a1["entry"]["added_at"].as_str().unwrap().to_owned();
    assert!(added_at.ends_with('Z'), "{added_at}");
    tokio::time::sleep(Duration::from_millis(3)).await;
    let (status, b) = call(&server, "PUT", "/api/watchlist/local:beta", &[], None).await;
    assert_eq!(status, 200);
    // Repeated PUT: 200 again, same entry, and no duplicate row appears.
    tokio::time::sleep(Duration::from_millis(3)).await;
    let (status, a2) = call(&server, "PUT", "/api/watchlist/local:alpha", &[], None).await;
    assert_eq!(status, 200);
    assert_eq!(a2["entry"], a1["entry"], "repeat PUT must be a no-op");
    let (status, listed) = get(&server, "/api/watchlist").await;
    assert_eq!(status, 200);
    assert_eq!(listed["total"], 2);
    assert_eq!(ids(&listed), vec!["local:beta", "local:alpha"]);
    assert_eq!(listed["items"][0]["added_at"], b["entry"]["added_at"]);
    assert_eq!(listed["items"][1]["added_at"], added_at.as_str());
    // Each item carries the catalog card so the shelf can render without N+1 calls.
    assert_eq!(listed["items"][0]["title"]["id"], "local:beta");
    assert_eq!(listed["items"][0]["title"]["title"]["ru"].is_null(), false);

    // Unknown title → 404, nothing stored.
    let (status, err) = call(&server, "PUT", "/api/watchlist/local:ghost", &[], None).await;
    assert_eq!(status, 404, "{err}");
    assert!(!err["error"].as_str().unwrap_or("").is_empty(), "{err}");
    assert_eq!(get(&server, "/api/watchlist").await.1["total"], 2);
    assert_eq!(server.store.watchlist().unwrap().len(), 2);

    // DELETE removes one row; repeat DELETE is a harmless no-op.
    let (status, removed) = delete(&server, "/api/watchlist/local:beta").await;
    assert_eq!(status, 200);
    assert_eq!(removed["ok"], true);
    assert_eq!(removed["removed"], true);
    assert_eq!(removed["in_watchlist"], false);
    let (status, again) = delete(&server, "/api/watchlist/local:beta").await;
    assert_eq!(status, 200);
    assert_eq!(again["removed"], false);
    let (_, after) = get(&server, "/api/watchlist").await;
    assert_eq!(ids(&after), vec!["local:alpha"]);
    // Removing an id that was never listed is idempotent too (and not a 404:
    // DELETE has no "unknown title" semantics).
    let (status, _) = delete(&server, "/api/watchlist/local:never").await;
    assert_eq!(status, 200);

    // POST is not part of the contract.
    let (status, _) = call(&server, "POST", "/api/watchlist/local:alpha", &[], None).await;
    assert_eq!(status, 405);
}

#[tokio::test]
async fn watchlist_is_independent_of_favorites() {
    let server = start().await;
    // alpha is both favorite and "watch later"; beta only favorite.
    assert_eq!(call(&server, "PUT", "/api/favorites/local:alpha", &[], None).await.0, 200);
    assert_eq!(call(&server, "PUT", "/api/favorites/local:beta", &[], None).await.0, 200);
    assert_eq!(call(&server, "PUT", "/api/watchlist/local:alpha", &[], None).await.0, 200);
    let (_, favorites) = get(&server, "/api/favorites").await;
    assert_eq!(favorite_ids(&favorites), vec!["local:alpha", "local:beta"]);

    // Removing from watchlist does not un-favorite.
    assert_eq!(delete(&server, "/api/watchlist/local:alpha").await.0, 200);
    let (_, favorites) = get(&server, "/api/favorites").await;
    assert_eq!(favorite_ids(&favorites), vec!["local:alpha", "local:beta"]);
    // Un-favoriting does not empty the watchlist; and beta (favorite) is not in it.
    assert_eq!(call(&server, "PUT", "/api/watchlist/local:gamma", &[], None).await.0, 200);
    assert_eq!(delete(&server, "/api/favorites/local:gamma").await.0, 200);
    let (_, watchlist) = get(&server, "/api/watchlist").await;
    assert_eq!(ids(&watchlist), vec!["local:gamma"]);
    let (_, favorites) = get(&server, "/api/favorites").await;
    assert_eq!(favorite_ids(&favorites), vec!["local:alpha", "local:beta"]);
}

#[tokio::test]
async fn rating_routes_validate_range_merge_partial_updates_and_delete() {
    let server = start().await;
    let (status, empty) = get(&server, "/api/ratings").await;
    assert_eq!(status, 200);
    assert_eq!(empty["items"], json!([]));
    // GET single unrated title → defaults, not 404.
    let (status, unset) = get(&server, "/api/ratings/local:alpha").await;
    assert_eq!(status, 200);
    assert_eq!(unset["rating"], Value::Null);
    assert_eq!(unset["watched"], false);
    assert_eq!(unset["exists"], false);

    // Valid boundary values 1..=10 over HTTP (including the two ends).
    for value in [1u64, 5, 10] {
        let (status, saved) = put_json(&server, "/api/ratings/local:alpha", json!({"rating": value})).await;
        assert_eq!(status, 200, "{value}: {saved}");
        assert_eq!(saved["ok"], true);
        assert_eq!(saved["rating"], value);
        assert_eq!(saved["watched"], false);
    }
    // Identical repeat PUT → same updated_at (true no-op).
    let first = put_json(&server, "/api/ratings/local:alpha", json!({"rating": 10})).await.1;
    tokio::time::sleep(Duration::from_millis(5)).await;
    let repeat = put_json(&server, "/api/ratings/local:alpha", json!({"rating": 10})).await.1;
    assert_eq!(repeat, first);

    // Partial update: mark watched, keep the score.
    tokio::time::sleep(Duration::from_millis(3)).await;
    let (status, watched) = put_json(&server, "/api/ratings/local:alpha", json!({"watched": true})).await;
    assert_eq!(status, 200);
    assert_eq!(watched["rating"], 10);
    assert_eq!(watched["watched"], true);
    assert_ne!(watched["updated_at"], first["updated_at"]);

    // Invalid ratings → 422 and NOTHING changes.
    for bad in [json!(0), json!(11), json!(-1), json!(7.5), json!("8"), json!(true), json!([5])] {
        let (status, err) = put_json(&server, "/api/ratings/local:alpha", json!({"rating": bad, "watched": false})).await;
        assert_eq!(status, 422, "{bad}: {err}");
        assert!(err["error"].as_str().unwrap().contains("rating"), "{err}");
    }
    // Wrong types / unknown fields → 422; malformed JSON → 400.
    for bad in [json!({"watched": "yes"}), json!({"rating": 5, "stars": 5}), json!([]), json!("x")] {
        let (status, _) = put_json(&server, "/api/ratings/local:alpha", bad.clone()).await;
        assert_eq!(status, 422, "{bad}");
    }
    let (status, _) = call(&server, "PUT", "/api/ratings/local:alpha", &[], Some("{not json")).await;
    assert_eq!(status, 400);
    let (_, unchanged) = get(&server, "/api/ratings/local:alpha").await;
    assert_eq!(unchanged["rating"], 10);
    assert_eq!(unchanged["watched"], true);

    // Unknown title with a valid body → 404 (missing title is checked after validation).
    let (status, err) = put_json(&server, "/api/ratings/local:ghost", json!({"rating": 7})).await;
    assert_eq!(status, 404, "{err}");
    // Unknown title + invalid rating → 422 (body validation comes first).
    assert_eq!(put_json(&server, "/api/ratings/local:ghost", json!({"rating": 11})).await.0, 422);

    // Second title: watched without a rating → rating stays null.
    let (status, beta) = put_json(&server, "/api/ratings/local:beta", json!({"watched": true})).await;
    assert_eq!(status, 200);
    assert_eq!(beta["rating"], Value::Null);
    assert_eq!(beta["watched"], true);
    // Third title: rating only. The list is ordered by updated_at DESC.
    tokio::time::sleep(Duration::from_millis(3)).await;
    let (status, gamma) = put_json(&server, "/api/ratings/local:gamma", json!({"rating": 3})).await;
    assert_eq!(status, 200);
    assert_eq!(gamma["watched"], false);
    let (_, listed) = get(&server, "/api/ratings").await;
    assert_eq!(listed["total"], 3);
    assert_eq!(ids(&listed), vec!["local:gamma", "local:beta", "local:alpha"]);
    assert_eq!(listed["items"][0]["rating"], 3);
    assert_eq!(listed["items"][1]["rating"], Value::Null);

    // Clearing the rating with null keeps the watched flag.
    let (status, cleared) = put_json(&server, "/api/ratings/local:alpha", json!({"rating": null})).await;
    assert_eq!(status, 200);
    assert_eq!(cleared["rating"], Value::Null);
    assert_eq!(cleared["watched"], true);

    // Watchlist item exposes the personal state next to the title.
    assert_eq!(call(&server, "PUT", "/api/watchlist/local:gamma", &[], None).await.0, 200);
    let (_, watchlist) = get(&server, "/api/watchlist").await;
    assert_eq!(watchlist["items"][0]["rating"], 3);
    assert_eq!(watchlist["items"][0]["watched"], false);

    // DELETE: rating gone, title still in watchlist; repeat is idempotent.
    let (status, deleted) = delete(&server, "/api/ratings/local:gamma").await;
    assert_eq!(status, 200);
    assert_eq!(deleted["removed"], true);
    assert_eq!(deleted["rating"], Value::Null);
    let (status, again) = delete(&server, "/api/ratings/local:gamma").await;
    assert_eq!(status, 200);
    assert_eq!(again["removed"], false);
    assert_eq!(get(&server, "/api/ratings").await.1["total"], 2);
    assert_eq!(get(&server, "/api/ratings/local:gamma").await.1["exists"], false);
    let (_, watchlist) = get(&server, "/api/watchlist").await;
    assert_eq!(ids(&watchlist), vec!["local:gamma"]);
    assert!(watchlist["items"][0].get("rating").is_none());
}

#[tokio::test]
async fn bootstrap_and_export_expose_personal_lists_and_guard_origins() {
    let server = start().await;
    assert_eq!(call(&server, "PUT", "/api/watchlist/local:alpha", &[], None).await.0, 200);
    assert_eq!(put_json(&server, "/api/ratings/local:alpha", json!({"rating": 9, "watched": true})).await.0, 200);

    // Cross-origin mutations are rejected by the shared guard, on every new route.
    for (method, path, body) in [
        ("PUT", "/api/watchlist/local:beta", None),
        ("DELETE", "/api/watchlist/local:alpha", None),
        ("PUT", "/api/ratings/local:beta", Some("{\"rating\":5}")),
        ("DELETE", "/api/ratings/local:alpha", None),
        ("POST", "/api/import", Some("{\"favorites\":[]}")),
    ] {
        let (status, err) = call(&server, method, path, &[("Origin", "http://evil.example")], body).await;
        assert_eq!(status, 403, "{method} {path}: {err}");
    }
    // A non-loopback Host is rejected too.
    let (status, _) = call(&server, "PUT", "/api/watchlist/local:beta", &[("Host", "evil.example")], None).await;
    assert_eq!(status, 403);
    // A loopback Origin (the Vite dev server) is accepted.
    let (status, ok) = call(
        &server,
        "PUT",
        "/api/watchlist/local:beta",
        &[("Origin", "http://localhost:5184")],
        None,
    )
    .await;
    assert_eq!(status, 200, "{ok}");
    // Nothing from the rejected requests leaked through.
    let (_, ratings) = get(&server, "/api/ratings").await;
    assert_eq!(ids(&ratings), vec!["local:alpha"]);

    // Bootstrap stays additive for old clients: favorites/history untouched, and
    // the new personal state is available from the dedicated GET endpoints.
    let (status, boot) = get(&server, "/api/bootstrap").await;
    assert_eq!(status, 200);
    assert!(boot.get("favorites").is_some());
    assert_eq!(boot["settings"]["theme"], "premiere");

    // Export is v2 and carries both lists with their stored timestamps.
    let (status, exported) = get(&server, "/api/export").await;
    assert_eq!(status, 200, "{exported}");
    let backup = exported["backup"].clone();
    assert_eq!(backup["schema"], "kadr.backup.v2");
    // Export keeps the bare stored columns (no catalog card, no personal state) — exactly the GET shape stripped to {title_id, added_at}.
    let listed_watchlist = get(&server, "/api/watchlist").await.1;
    let stripped: Vec<Value> = listed_watchlist["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| json!({"title_id": item["title_id"], "added_at": item["added_at"]}))
        .collect();
    assert_eq!(backup["watchlist"], Value::Array(stripped));
    let exported_ratings: Vec<String> = backup["watchlist"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["title_id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(exported_ratings, vec!["local:beta", "local:alpha"]);
    assert!(backup["favorites"].is_array() && backup["progress"].is_array());
    let raw = backup.to_string();
    assert!(!raw.contains("watchlist_api") && !raw.contains("evil.example"));
}

#[tokio::test]
async fn backup_roundtrip_reset_and_restore_keeps_order_and_timestamps() {
    let server = start().await;
    // Start from a v1-shaped account: favorites + settings + progress.
    assert_eq!(call(&server, "PUT", "/api/favorites/local:alpha", &[], None).await.0, 200);
    assert_eq!(settings_patch_call(&server_state(&server), json!({"skip_intro": true})).await.unwrap().skip_intro, true);
    // Personal data: two watchlist rows (beta newer), two ratings.
    let a = call(&server, "PUT", "/api/watchlist/local:alpha", &[], None).await.1;
    tokio::time::sleep(Duration::from_millis(3)).await;
    let b = call(&server, "PUT", "/api/watchlist/local:beta", &[], None).await.1;
    let r1 = put_json(&server, "/api/ratings/local:alpha", json!({"rating": 4, "watched": false})).await.1;
    tokio::time::sleep(Duration::from_millis(3)).await;
    let r2 = put_json(&server, "/api/ratings/local:beta", json!({"rating": 10, "watched": true})).await.1;
    let backup = get(&server, "/api/export").await.1["backup"].clone();
    assert_eq!(backup["schema"], "kadr.backup.v2");
    assert_eq!(backup["watchlist"].as_array().unwrap().len(), 2);
    assert_eq!(backup["personal_ratings"].as_array().unwrap().len(), 2);

    // "Reset": wipe both lists through the public API, add data that the
    // backup does not know about (must be removed by a replacing import).
    assert_eq!(delete(&server, "/api/watchlist/local:alpha").await.0, 200);
    assert_eq!(delete(&server, "/api/watchlist/local:beta").await.0, 200);
    assert_eq!(delete(&server, "/api/ratings/local:alpha").await.0, 200);
    assert_eq!(delete(&server, "/api/ratings/local:beta").await.0, 200);
    assert_eq!(put_json(&server, "/api/ratings/local:gamma", json!({"rating": 2})).await.0, 200);
    assert_eq!(get(&server, "/api/watchlist").await.1["total"], 0);
    assert_eq!(get(&server, "/api/ratings").await.1["total"], 1);

    // Import the bare backup (JSON string round-trip, like a saved file).
    let text = backup.to_string();
    let (status, imported) = call(&server, "POST", "/api/import", &[], Some(&text)).await;
    assert_eq!(status, 200, "{imported}");
    assert_eq!(imported["ok"], true);
    assert_eq!(imported["watchlist"]["imported"], 2);
    assert_eq!(imported["watchlist"]["removed"], 0);
    assert_eq!(imported["personal_ratings"]["imported"], 2);
    assert_eq!(imported["personal_ratings"]["removed"], 1, "gamma rating is not in the backup");
    // Restored exactly: same order, same timestamps, same values.
    let watchlist = get(&server, "/api/watchlist").await.1;
    assert_eq!(ids(&watchlist), vec!["local:beta", "local:alpha"]);
    assert_eq!(watchlist["items"][0]["added_at"], b["entry"]["added_at"]);
    assert_eq!(watchlist["items"][1]["added_at"], a["entry"]["added_at"]);
    let ratings = get(&server, "/api/ratings").await.1;
    assert_eq!(ids(&ratings), vec!["local:beta", "local:alpha"]);
    assert_eq!(ratings["items"][0]["rating"], 10);
    assert_eq!(ratings["items"][0]["watched"], true);
    assert_eq!(ratings["items"][0]["updated_at"], r2["updated_at"]);
    assert_eq!(ratings["items"][1]["rating"], 4);
    assert_eq!(ratings["items"][1]["updated_at"], r1["updated_at"]);
    // Favorites and settings were restored too.
    assert_eq!(get(&server, "/api/favorites").await.1["ids"], json!(["local:alpha"]));
    // Export again: identical personal sections.
    let again = get(&server, "/api/export").await.1["backup"].clone();
    assert_eq!(again["watchlist"], backup["watchlist"]);
    assert_eq!(again["personal_ratings"], backup["personal_ratings"]);

    // Envelope form + merge: existing extra rows survive, matching ids are upserted.
    assert_eq!(call(&server, "PUT", "/api/watchlist/local:gamma", &[], None).await.0, 200);
    assert_eq!(put_json(&server, "/api/ratings/local:gamma", json!({"rating": 1})).await.0, 200);
    let mut merged_backup = backup.clone();
    merged_backup["replace"] = json!(false);
    merged_backup["watchlist"] = json!([{"title_id": "local:alpha", "added_at": "2026-01-02T03:04:05.000Z"}]);
    merged_backup["personal_ratings"] = json!([]);
    let (status, merged) = call(
        &server,
        "POST",
        "/api/import",
        &[],
        Some(&json!({"backup": merged_backup}).to_string()),
    )
    .await;
    assert_eq!(status, 200, "{merged}");
    assert_eq!(merged["replace"], false);
    assert_eq!(merged["watchlist"]["imported"], 1);
    assert_eq!(merged["watchlist"]["removed"], 0);
    let watchlist = get(&server, "/api/watchlist").await.1;
    // gamma kept, alpha's timestamp taken from the backup, beta untouched.
    assert_eq!(ids(&watchlist).len(), 3);
    let alpha = watchlist["items"].as_array().unwrap().iter().find(|i| i["title_id"] == "local:alpha").unwrap();
    assert_eq!(alpha["added_at"], "2026-01-02T03:04:05.000Z");
    assert_eq!(get(&server, "/api/ratings").await.1["total"], 3, "empty merge list removes nothing");

    // Unknown ids in personal lists are skipped and reported, not invented.
    let mut with_unknown = backup.clone();
    with_unknown["watchlist"] = json!([
        {"title_id": "local:alpha", "added_at": backup["watchlist"][1]["added_at"]},
        {"title_id": "local:ghost"},
        "local:phantom",
    ]);
    with_unknown["personal_ratings"] = json!([
        {"title_id": "local:alpha", "rating": 4, "watched": false, "updated_at": r1["updated_at"]},
        {"title_id": "local:ghost", "rating": 9, "watched": true},
    ]);
    let (status, result) = call(&server, "POST", "/api/import", &[], Some(&with_unknown.to_string())).await;
    assert_eq!(status, 200, "{result}");
    assert_eq!(result["watchlist"]["imported"], 1);
    assert_eq!(result["watchlist"]["skipped_unknown"], json!(["local:ghost", "local:phantom"]));
    assert_eq!(result["personal_ratings"]["imported"], 1);
    assert_eq!(result["personal_ratings"]["skipped_unknown"], json!(["local:ghost"]));
    assert_eq!(get(&server, "/api/watchlist").await.1["total"], 1);
    assert_eq!(get(&server, "/api/ratings").await.1["total"], 1);
}

#[tokio::test]
async fn backup_v1_without_personal_fields_still_imports_and_leaves_personal_lists_alone() {
    let server = start().await;
    let _ = settings_patch_call(&server_state(&server), json!({"skip_intro": true})).await;
    // Personal state exists before the v1 restore.
    let kept = call(&server, "PUT", "/api/watchlist/local:gamma", &[], None).await.1;
    let kept_rating = put_json(&server, "/api/ratings/local:gamma", json!({"rating": 6, "watched": true})).await.1;

    let v1 = json!({
        "schema": "kadr.backup.v1",
        "app": "KADR",
        "exported_at": "2026-01-01T00:00:00Z",
        "favorites": ["local:beta"],
        "progress": [{"title_id": "local:alpha", "position_secs": 12.0, "duration_secs": 100.0, "updated_at": "2026-01-01T00:00:00Z"}],
        "settings": {"skip_intro": false},
        "search_history": ["матрица"],
    });
    // Seed a favorite that the v1 replace should drop.
    assert_eq!(call(&server, "PUT", "/api/favorites/local:alpha", &[], None).await.0, 200);
    let (status, imported) = call(&server, "POST", "/api/import", &[], Some(&v1.to_string())).await;
    assert_eq!(status, 200, "{imported}");
    assert_eq!(imported["ok"], true);
    assert_eq!(imported["favorites"]["imported"], 1);
    assert_eq!(imported["favorites"]["removed"], 1);
    assert_eq!(imported["progress"]["imported"], 1);
    assert_eq!(imported["watchlist"], json!({"imported": 0, "removed": 0, "skipped_unknown": []}));
    assert_eq!(imported["personal_ratings"], json!({"imported": 0, "removed": 0, "skipped_unknown": []}));
    assert_eq!(get(&server, "/api/favorites").await.1["ids"], json!(["local:beta"]));
    assert_eq!(settings_get(State(server_state(&server))).await.unwrap().skip_intro, false);
    assert_eq!(get(&server, "/api/progress").await.1["total"], 1);
    // v1 carries no personal data → the existing personal lists are untouched.
    let watchlist = get(&server, "/api/watchlist").await.1;
    assert_eq!(ids(&watchlist), vec!["local:gamma"]);
    assert_eq!(watchlist["items"][0]["added_at"], kept["entry"]["added_at"]);
    let ratings = get(&server, "/api/ratings").await.1;
    assert_eq!(ids(&ratings), vec!["local:gamma"]);
    assert_eq!(ratings["items"][0]["rating"], 6);
    assert_eq!(ratings["items"][0]["updated_at"], kept_rating["updated_at"]);

    // v1 wrapped in the export envelope works as well.
    let (status, envelope) = call(
        &server,
        "POST",
        "/api/import",
        &[],
        Some(&json!({"ok": true, "backup": v1}).to_string()),
    )
    .await;
    assert_eq!(status, 200, "{envelope}");
    assert_eq!(get(&server, "/api/watchlist").await.1["total"], 1);

    // Unknown schema is still rejected.
    let mut wrong = v1.clone();
    wrong["schema"] = json!("kadr.backup.v99");
    let (status, _) = call(&server, "POST", "/api/import", &[], Some(&wrong.to_string())).await;
    assert_eq!(status, 400);
}

#[tokio::test]
async fn invalid_personal_entries_reject_the_whole_backup_before_any_write() {
    let server = start().await;
    assert_eq!(call(&server, "PUT", "/api/favorites/local:alpha", &[], None).await.0, 200);
    assert_eq!(call(&server, "PUT", "/api/watchlist/local:gamma", &[], None).await.0, 200);
    let rating = put_json(&server, "/api/ratings/local:gamma", json!({"rating": 6})).await.1;
    let baseline_watchlist = get(&server, "/api/watchlist").await.1;
    let baseline_ratings = get(&server, "/api/ratings").await.1;

    let bad_imports = [
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "watchlist": "not-an-array"}),
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "watchlist": [{"added_at": "2026-01-01T00:00:00Z"}]}),
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "watchlist": [{"title_id": "local:alpha", "added_at": 12345}]}),
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "watchlist": ["local:alpha", {"title_id": "local:bad\nid"}]}),
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "personal_ratings": "nope"}),
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "personal_ratings": [{"title_id": "local:alpha", "rating": 0}]}),
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "personal_ratings": [{"title_id": "local:alpha", "rating": 11}]}),
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "personal_ratings": [{"title_id": "local:alpha", "rating": 7.5}]}),
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "personal_ratings": [{"title_id": "local:alpha", "rating": "8"}]}),
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "personal_ratings": [{"title_id": "local:alpha", "watched": "yes"}]}),
        // A valid first entry followed by an invalid one: still nothing is written.
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "watchlist": [{"title_id": "local:alpha"}], "personal_ratings": [{"title_id": "local:alpha", "rating": 9}, {"title_id": "local:beta", "rating": 12}]}),
        // Duplicate personal rating rows are ambiguous → rejected.
        json!({"schema": "kadr.backup.v2", "favorites": ["local:beta"], "personal_ratings": [{"title_id": "local:alpha", "rating": 9}, {"title_id": "local:alpha", "rating": 2}]}),
    ];
    for (index, bad) in bad_imports.iter().enumerate() {
        let (status, body) = call(&server, "POST", "/api/import", &[], Some(&bad.to_string())).await;
        assert_eq!(status, 400, "#{index} {bad}: {body}");
        assert_eq!(get(&server, "/api/favorites").await.1["ids"], json!(["local:alpha"]), "#{index}: favorites untouched");
        assert_eq!(get(&server, "/api/watchlist").await.1, baseline_watchlist, "#{index}: watchlist untouched");
        assert_eq!(get(&server, "/api/ratings").await.1, baseline_ratings, "#{index}: ratings untouched");
    }

    // A v2 backup that only carries personal lists is a valid (non-empty) import.
    let only_personal = json!({
        "schema": "kadr.backup.v2",
        "watchlist": ["local:alpha"],
        "personal_ratings": [{"title_id": "local:alpha", "rating": 8, "watched": true}],
    });
    let (status, body) = call(&server, "POST", "/api/import", &[], Some(&only_personal.to_string())).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(get(&server, "/api/favorites").await.1["ids"], json!(["local:alpha"]), "favorites key absent → untouched");
    assert_eq!(get(&server, "/api/watchlist").await.1["total"], 1);
    assert_eq!(get(&server, "/api/ratings").await.1["total"], 1);
    assert_eq!(rating["rating"], 6);
}

fn server_state(server: &TestServer) -> AppState {
    state_without_provider(Arc::clone(&server.store), false, "missing_credential")
}

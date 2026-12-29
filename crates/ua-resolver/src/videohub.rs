//! VideoHUB (CDNvideohub) provider: TMDB/Wikidata -> KP id -> public playlist JSON ->
//! per-item video JSON -> HLS/MP4 through the SSRF-guarded `/vhstream` proxy.
//!
//! API contract follows the public `plapi.cdnvideohub.com` player endpoints used by
//! the open-source CDNvideohub module (Lampac NextGen) and media-engine:
//!   GET /api/v1/player/sv/playlist?pub=12&aggr=kp&id={kp}
//!   GET /api/v1/player/sv/video/{vkId}
//! The API answers only to browser-like requests (Chrome User-Agent + cinema-hd.tv
//! Origin/Referer); no keys or accounts are used. The returned VK CDN URLs are bound
//! to the requesting IP (`srcIp`) and User-Agent, so every byte is fetched by this
//! local resolver and relayed through `/vhstream`.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::header::{
    HeaderName, HeaderValue, ACCEPT, ACCEPT_ENCODING, CONTENT_LENGTH, ORIGIN, RANGE, REFERER,
    USER_AGENT,
};
use axum::http::{Method, StatusCode};
use axum::response::Response;
use regex::Captures;
use reqwest::redirect::Policy;
use reqwest::{Client, Response as UpstreamResponse};
use serde_json::{json, Value};
use crate::util::*;

pub const VH_API: &str = "https://plapi.cdnvideohub.com";
pub const VH_PUB: &str = "12";
pub const VH_ORIGIN_HOST: &str = "https://cinema-hd.tv";
pub const VH_REFERER: &str = "https://cinema-hd.tv/";
pub const VH_STREAM_PATH: &str = "/vhstream";

const VH_SEARCH_TTL: Duration = Duration::from_secs(1800);
const VH_CATALOG_TTL: Duration = Duration::from_secs(3600);
const VH_CATALOG_NEG_TTL: Duration = Duration::from_secs(30);
const VH_RESOLVE_TTL: Duration = Duration::from_secs(600);
const VH_NEG_TTL: Duration = Duration::from_secs(20);

// ---------------------------------------------------------------------------
// clients / caches / single-flight
// ---------------------------------------------------------------------------

fn direct_client(redirects: usize, read_timeout: Duration) -> Client {
    let mut b = Client::builder()
        .http1_only()
        .no_proxy()
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(read_timeout);
    b = if redirects == 0 {
        b.redirect(Policy::none())
    } else {
        b.redirect(Policy::limited(redirects))
    };
    b.build().expect("videohub HTTP client")
}

static API_CLIENT: LazyLock<Client> = LazyLock::new(|| direct_client(2, Duration::from_secs(12)));
static STREAM_CLIENT: LazyLock<Client> = LazyLock::new(|| direct_client(0, Duration::from_secs(12)));

static SEARCH_CACHE: LazyLock<Cache<Value>> = LazyLock::new(Cache::new);
static CATALOG_CACHE: LazyLock<Cache<Result<Value, String>>> = LazyLock::new(Cache::new);
static RESOLVE_CACHE: LazyLock<Cache<Value>> = LazyLock::new(Cache::new);

static FLIGHTS: LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Single-flight per key: concurrent identical requests wait and then hit the cache.
async fn flight(key: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let m = {
        let mut g = lock(&FLIGHTS);
        g.entry(key.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    m.lock_owned().await
}

fn api_headers(rb: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    rb.header(USER_AGENT, UA)
        .header(ORIGIN, VH_ORIGIN_HOST)
        .header(REFERER, VH_REFERER)
        .header(ACCEPT, "application/json")
}

fn short_err(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "timed out".to_string()
    } else {
        format!("request failed ({})", e.status().map(|s| s.as_u16()).unwrap_or(0))
    }
}

// ---------------------------------------------------------------------------
// search: VideoHUB is Kinopoisk-ID only; reuse the TMDB -> Wikidata resolver
// ---------------------------------------------------------------------------

pub async fn videohub_search(query: &str) -> Value {
    let q = query.trim().to_string();
    if q.is_empty() {
        return json!({"ok": true, "provider": "videohub", "count": 0, "items": []});
    }
    let key = q.to_lowercase();
    if let Some(v) = SEARCH_CACHE.get_fresh(&key, VH_SEARCH_TTL) {
        return v;
    }
    let _guard = flight(&format!("vh-search:{key}")).await;
    if let Some(v) = SEARCH_CACHE.get_fresh(&key, VH_SEARCH_TTL) {
        return v;
    }
    let found = crate::collaps::collaps_search(&q).await;
    if found.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return json!({
            "ok": false,
            "provider": "videohub",
            "error": found.get("error").cloned().unwrap_or(Value::Null),
            "reason": found.get("reason").cloned().unwrap_or(Value::Null),
        });
    }
    let mut items: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    if let Some(arr) = found.get("items").and_then(|v| v.as_array()) {
        for it in arr {
            let kp = it.get("kp").and_then(|v| v.as_str()).unwrap_or("").trim();
            if kp.is_empty() || !kp.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let kind = it.get("kind").and_then(|v| v.as_str()).unwrap_or("movie");
            let kind = if kind == "series" { "series" } else { "movie" };
            if !seen.insert(format!("{kind}:{kp}")) {
                continue;
            }
            let title = it.get("title").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            let year = it.get("year").and_then(|v| v.as_i64());
            let mut parts = vec![
                format!("kp={kp}"),
                format!("kind={kind}"),
                format!("year={}", year.map(|y| y.to_string()).unwrap_or_default()),
                format!("title={}", truncate_chars(&collapse_pipes(&title), 120)),
            ];
            parts.retain(|p| !p.ends_with('=') || p.starts_with("kp=") || p.starts_with("kind="));
            let page = format!("videohub|{}", parts.join("|"));
            let mut obj = json!({
                "id": format!("{kind}:{kp}"),
                "title": if title.is_empty() { q.clone() } else { title },
                "page": page,
                "kind": kind,
                "kp": kp,
            });
            if let Some(y) = year {
                obj["year"] = json!(y);
            }
            items.push(obj);
        }
    }
    let result = json!({
        "ok": true,
        "provider": "videohub",
        "query": q,
        "count": items.len(),
        "items": items,
    });
    SEARCH_CACHE.put(key, result.clone());
    result
}

fn collapse_pipes(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_pipe = false;
    for ch in s.chars() {
        if ch == '|' {
            if !prev_pipe {
                out.push(' ');
            }
            prev_pipe = true;
        } else {
            out.push(ch);
            prev_pipe = false;
        }
    }
    out
}

// ---------------------------------------------------------------------------
// playlist catalog
// ---------------------------------------------------------------------------

async fn get_json(url: &str, timeout: Duration) -> Result<Value, String> {
    let resp = api_headers(API_CLIENT.get(url))
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| short_err(&e))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    resp.json::<Value>().await.map_err(|e| format!("bad json: {e}"))
}

/// `GET /api/v1/player/sv/playlist` (catalog is cached for an hour per KP id).
async fn get_playlist(kp: &str) -> Result<Value, String> {
    if let Some(hit) = CATALOG_CACHE.get_fresh(kp, VH_CATALOG_TTL) {
        return hit;
    }
    let _guard = flight(&format!("vh-cat:{kp}")).await;
    if let Some(hit) = CATALOG_CACHE.get_fresh(kp, VH_CATALOG_TTL) {
        return hit;
    }
    let url = format!("{VH_API}/api/v1/player/sv/playlist?pub={VH_PUB}&aggr=kp&id={kp}");
    let res = get_json(&url, Duration::from_secs(12)).await.and_then(|pl| {
        if pl.get("items").map(|v| v.is_array()).unwrap_or(false) {
            Ok(pl)
        } else {
            Err("unexpected playlist payload".to_string())
        }
    });
    let stored = res.clone();
    CATALOG_CACHE.put(kp.to_string(), stored);
    res
}

/// `GET /api/v1/player/sv/video/{vkId}` — the item-level JSON with signed HLS/MP4 URLs.
async fn get_video(vk_id: &str) -> Result<Value, String> {
    let url = format!("{VH_API}/api/v1/player/sv/video/{}", quote(vk_id, ""));
    let resp = api_headers(API_CLIENT.get(&url))
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|e| short_err(&e))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("video HTTP {}", status.as_u16()));
    }
    let v: Value = resp.json().await.map_err(|e| format!("bad json: {e}"))?;
    if let Some(st) = v.get("status").and_then(|s| s.as_str()) {
        if !st.is_empty() && st != "STATUS_OK" {
            return Err(format!("video status {st}"));
        }
    }
    Ok(v)
}

fn hls_from(v: &Value) -> String {
    for cand in [v.pointer("/sources/hlsUrl"), v.get("hlsUrl")] {
        if let Some(s) = cand.and_then(|x| x.as_str()) {
            let t = s.trim();
            if t.starts_with("https://") || t.starts_with("http://") {
                return t.to_string();
            }
        }
    }
    String::new()
}

fn num(v: &Value, key: &str) -> Option<i64> {
    match v.get(key) {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::String(s)) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn voice_of(item: &Value) -> String {
    for key in ["voiceStudio", "voiceType"] {
        if let Some(s) = item.get(key).and_then(|v| v.as_str()) {
            let t = s.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    String::new()
}

// ---------------------------------------------------------------------------
// resolve
// ---------------------------------------------------------------------------

fn parse_key(raw: &str) -> (HashMap<String, String>, Option<i64>, Option<i64>) {
    let mut want_s: Option<i64> = None;
    let mut want_e: Option<i64> = None;
    let mut base = raw.trim().to_string();
    if let Some(c) = re(r"^(.*?)\|s=(\d+)\|e=(\d+)$").captures(&base) {
        let head = c.get(1).map(|m| m.as_str().to_string()).unwrap_or_default();
        want_s = c.get(2).and_then(|m| m.as_str().parse::<i64>().ok());
        want_e = c.get(3).and_then(|m| m.as_str().parse::<i64>().ok());
        base = head;
    }
    let mut fields: HashMap<String, String> = HashMap::new();
    let mut it = base.split('|');
    it.next();
    for part in it {
        if let Some((k, v)) = part.split_once('=') {
            fields.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    if want_s.is_none() {
        want_s = fields.get("s").and_then(|v| v.parse::<i64>().ok());
    }
    if want_e.is_none() {
        want_e = fields.get("e").and_then(|v| v.parse::<i64>().ok());
    }
    (fields, want_s, want_e)
}

fn cached_resolve(key: &str) -> Option<Value> {
    let g = lock(&RESOLVE_CACHE.0);
    if let Some(hit) = g.get(key) {
        let ok = hit.value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        let ttl = if ok { VH_RESOLVE_TTL } else { VH_NEG_TTL };
        if hit.at.elapsed() < ttl {
            return Some(hit.value.clone());
        }
    }
    None
}

fn fail(code: &str, reason: impl Into<String>) -> Value {
    json!({"ok": false, "provider": "videohub", "error": code, "reason": reason.into()})
}

pub async fn videohub_resolve(page_key: &str) -> Value {
    let raw_key = page_key.trim().to_string();
    if raw_key.is_empty() {
        return fail("bad_request", "page required");
    }
    if !raw_key.starts_with("videohub|") {
        return fail("bad_request", "videohub key expected");
    }
    if let Some(v) = cached_resolve(&raw_key) {
        return v;
    }
    let _guard = flight(&format!("vh-resolve:{raw_key}")).await;
    if let Some(v) = cached_resolve(&raw_key) {
        return v;
    }
    let (fields, want_s, want_e) = parse_key(&raw_key);
    let kp = fields.get("kp").cloned().unwrap_or_default();
    if kp.is_empty() || !kp.bytes().all(|b| b.is_ascii_digit()) {
        return fail("bad_request", "videohub key needs numeric kp");
    }
    let fallback_title = fields.get("title").cloned().unwrap_or_default();
    let want_voice = fields.get("voice").cloned().unwrap_or_default().to_lowercase();

    let playlist = match get_playlist(&kp).await {
        Ok(v) => v,
        Err(e) => {
            let r = fail("upstream", truncate_chars(&e, 160));
            RESOLVE_CACHE.put(raw_key, r.clone());
            return r;
        }
    };
    let items: Vec<Value> = playlist
        .get("items")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter(|i| i.is_object()).cloned().collect())
        .unwrap_or_default();
    if items.is_empty() {
        let r = fail("not_found", "no playlist items for this kinopoisk id");
        RESOLVE_CACHE.put(raw_key, r.clone());
        return r;
    }
    let page_title = playlist
        .get("titleName")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_title.clone());
    let series_flag = playlist.get("isSerial").and_then(|v| v.as_bool()).unwrap_or(false);
    let has_season_fields = items.iter().any(|i| num(i, "season").is_some() && num(i, "episode").is_some());
    let is_series = series_flag || has_season_fields;

    let mut picked_s: Option<i64> = None;
    let mut picked_e: Option<i64> = None;
    let mut group: Vec<Value>;
    if is_series {
        let with_ep: Vec<&Value> = items
            .iter()
            .filter(|i| num(i, "season").is_some() && num(i, "episode").is_some())
            .collect();
        if with_ep.is_empty() {
            let r = fail("no_stream", "series playlist has no season/episode items");
            RESOLVE_CACHE.put(raw_key, r.clone());
            return r;
        }
        let mut seasons: Vec<i64> = with_ep.iter().filter_map(|i| num(i, "season")).collect();
        seasons.sort_unstable();
        seasons.dedup();
        let season = match want_s {
            Some(ws) if seasons.contains(&ws) => ws,
            Some(ws) => {
                // Nearest available season (prefer the earlier one on ties).
                *seasons
                    .iter()
                    .min_by_key(|s| ((**s - ws).abs(), **s))
                    .unwrap_or(&seasons[0])
            }
            None => seasons[0],
        };
        let in_season: Vec<&Value> = with_ep
            .iter()
            .copied()
            .filter(|i| num(i, "season") == Some(season))
            .collect();
        let mut episodes: Vec<i64> = in_season.iter().filter_map(|i| num(i, "episode")).collect();
        episodes.sort_unstable();
        episodes.dedup();
        let episode = match want_e {
            Some(we) if episodes.contains(&we) => we,
            Some(we) => *episodes
                .iter()
                .min_by_key(|e| ((**e - we).abs(), **e))
                .unwrap_or(&episodes[0]),
            None => episodes[0],
        };
        group = in_season
            .into_iter()
            .filter(|i| num(i, "episode") == Some(episode))
            .cloned()
            .collect();
        picked_s = Some(season);
        picked_e = Some(episode);
    } else {
        group = items.clone();
    }

    // Voice selection: explicit `voice=` preference (case-insensitive substring), else list order.
    if !want_voice.is_empty() {
        if let Some(pos) = group
            .iter()
            .position(|i| voice_of(i).to_lowercase().contains(&want_voice))
        {
            if pos > 0 {
                let chosen = group.remove(pos);
                group.insert(0, chosen);
            }
        }
    }
    let mut audio: Vec<String> = Vec::new();
    let mut seen_audio: HashSet<String> = HashSet::new();
    for i in &group {
        let v = voice_of(i);
        if !v.is_empty() && seen_audio.insert(v.to_lowercase()) {
            audio.push(v);
        }
    }

    // Try up to 3 playable variants in the chosen group (covers dead vkId entries).
    let mut master = String::new();
    let mut used_vk = String::new();
    let mut used_item: Option<Value> = None;
    let mut errors: Vec<String> = Vec::new();
    let mut attempts = 0;
    for it in &group {
        let vk = it.get("vkId").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        if vk.is_empty() {
            continue;
        }
        attempts += 1;
        match get_video(&vk).await {
            Ok(video) => {
                let h = hls_from(&video);
                if h.is_empty() {
                    errors.push(format!("{vk}: no hlsUrl"));
                    continue;
                }
                master = h;
                used_vk = vk;
                used_item = Some(it.clone());
                break;
            }
            Err(e) => {
                errors.push(format!("{vk}: {e}"));
            }
        }
        if attempts >= 3 {
            break;
        }
    }
    if master.is_empty() {
        let r = fail(
            "no_stream",
            truncate_chars(&format!("video lookup failed ({})", errors.join("; ")), 240),
        );
        RESOLVE_CACHE.put(raw_key, r.clone());
        return r;
    }
    let proxied = format!(
        "{}{}?u={}",
        local_base().trim_end_matches('/'),
        VH_STREAM_PATH,
        quote(&master, "")
    );
    let chosen_voice = used_item.as_ref().map(voice_of).unwrap_or_default();
    let result = json!({
        "ok": true,
        "provider": "videohub",
        "url": proxied,
        "upstream": master,
        "referer": VH_REFERER,
        "title": page_title,
        "voice": chosen_voice,
        "audio": audio,
        "kind": if is_series { "series" } else { "movie" },
        "season": picked_s,
        "episode": picked_e,
        "source_id": used_vk,
    });
    RESOLVE_CACHE.put(raw_key, result.clone());
    result
}

// ---------------------------------------------------------------------------
// /vhstream: SSRF-guarded relay for HLS playlists, segments and MP4 (Range)
// ---------------------------------------------------------------------------

fn ipv4_public(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    if o[0] == 0 || o[0] == 10 || o[0] == 127 {
        return false;
    }
    if o[0] == 100 && (o[1] & 0xC0) == 64 {
        return false; // 100.64.0.0/10 CGNAT
    }
    if o[0] == 169 && o[1] == 254 {
        return false; // link-local
    }
    if o[0] == 172 && (o[1] & 0xF0) == 16 {
        return false;
    }
    if o[0] == 192 && o[1] == 0 && o[2] == 0 {
        return false;
    }
    if o[0] == 192 && o[1] == 0 && o[2] == 2 {
        return false;
    }
    if o[0] == 192 && o[1] == 88 && o[2] == 99 {
        return false;
    }
    if o[0] == 192 && o[1] == 168 {
        return false;
    }
    if o[0] == 198 && (o[1] & 0xFE) == 18 {
        return false;
    }
    if o[0] == 198 && o[1] == 51 && o[2] == 100 {
        return false;
    }
    if o[0] == 203 && o[1] == 0 && o[2] == 113 {
        return false;
    }
    if o[0] >= 224 {
        return false;
    }
    true
}

fn ip_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => ipv4_public(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return ipv4_public(v4);
            }
            let seg = v6.segments();
            if seg[0] == 0
                && seg[1] == 0
                && seg[2] == 0
                && seg[3] == 0
                && seg[4] == 0
                && seg[5] == 0
                && !(seg[6] == 0 && (seg[7] == 0 || seg[7] == 1))
            {
                let v4 = Ipv4Addr::new(
                    (seg[6] >> 8) as u8,
                    seg[6] as u8,
                    (seg[7] >> 8) as u8,
                    seg[7] as u8,
                );
                return ipv4_public(v4);
            }
            if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
                return false;
            }
            if seg[0] & 0xFE00 == 0xFC00 {
                return false;
            }
            if seg[0] & 0xFFC0 == 0xFE80 {
                return false;
            }
            if seg[0] & 0xFFC0 == 0xFEC0 {
                return false;
            }
            if seg[0] == 0x2001 && seg[1] == 0x0DB8 {
                return false;
            }
            if seg[0] == 0x0100 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0 {
                return false;
            }
            true
        }
    }
}

async fn host_allowed(host: &str, port: u16) -> bool {
    let h = host.trim().trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if h.is_empty() || h == "localhost" || h.ends_with(".localhost") {
        return false;
    }
    if port == 0 {
        return false;
    }
    let Ok(addrs) = tokio::net::lookup_host((h.as_str(), port)).await else {
        return false;
    };
    let mut any = false;
    for sa in addrs {
        any = true;
        if !ip_public(sa.ip()) {
            return false;
        }
    }
    any
}

pub fn wrap_uri(target: &str, base_url: &str) -> String {
    let absu = urljoin(base_url, target.trim());
    format!(
        "{}{}?u={}",
        local_base().trim_end_matches('/'),
        VH_STREAM_PATH,
        quote(&absu, "")
    )
}

/// Rewrite every URI (segment lines and `URI="..."` attributes) through /vhstream.
pub fn rewrite_videohub(text: &str, base_url: &str) -> String {
    let uri_re = re(r#"URI="([^"]+)""#);
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        let stripped = line.trim();
        if stripped.is_empty() {
            out.push(line.to_string());
            continue;
        }
        if stripped.starts_with('#') {
            let replaced = uri_re
                .replace_all(line, |caps: &Captures| {
                    format!("URI=\"{}\"", wrap_uri(caps.get(1).unwrap().as_str(), base_url))
                })
                .into_owned();
            out.push(replaced);
            continue;
        }
        out.push(wrap_uri(stripped, base_url));
    }
    format!("{}\n", out.join("\n"))
}

enum VhBody {
    Bytes(Vec<u8>),
    Upstream(UpstreamResponse),
}

struct VhResult {
    status: u16,
    headers: Vec<(String, String)>,
    body: VhBody,
}

fn h(name: &str, value: impl Into<String>) -> (String, String) {
    (name.to_string(), value.into())
}

fn text_headers() -> Vec<(String, String)> {
    vec![h("content-type", "text/plain; charset=utf-8")]
}

fn bytes_result(status: u16, headers: Vec<(String, String)>, body: Vec<u8>) -> VhResult {
    VhResult {
        status,
        headers,
        body: VhBody::Bytes(body),
    }
}

fn set_header(
    builder: axum::http::response::Builder,
    name: &str,
    value: &str,
) -> axum::http::response::Builder {
    match (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value)) {
        (Ok(n), Ok(v)) => builder.header(n, v),
        _ => builder,
    }
}

fn into_response(res: VhResult, is_head: bool) -> Response {
    match res.body {
        VhBody::Bytes(body) => {
            let mut builder = Response::builder()
                .status(StatusCode::from_u16(res.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR));
            let mut header_length: Option<String> = None;
            for (name, value) in &res.headers {
                if name.eq_ignore_ascii_case("content-length") {
                    header_length = Some(value.clone());
                    continue;
                }
                builder = set_header(builder, name, value);
            }
            builder = builder.header("Access-Control-Allow-Origin", "*");
            if is_head {
                builder = builder.header(CONTENT_LENGTH, header_length.unwrap_or_else(|| "0".to_string()));
                builder.body(Body::empty()).unwrap_or_else(|_| Response::new(Body::empty()))
            } else {
                let len = body.len();
                builder
                    .header(CONTENT_LENGTH, len.to_string())
                    .body(Body::from(body))
                    .unwrap_or_else(|_| Response::new(Body::empty()))
            }
        }
        VhBody::Upstream(resp) => {
            let status = resp.status().as_u16();
            let stream = resp.bytes_stream();
            let mut builder = Response::builder()
                .status(StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR));
            let mut declared_length: Option<String> = None;
            for (name, value) in &res.headers {
                if name.eq_ignore_ascii_case("content-length") {
                    declared_length = Some(value.clone());
                    continue;
                }
                builder = set_header(builder, name, value);
            }
            builder = builder.header("Access-Control-Allow-Origin", "*");
            if let Some(len) = declared_length {
                builder = builder.header(CONTENT_LENGTH, len);
            }
            builder
                .body(Body::from_stream(stream))
                .unwrap_or_else(|_| Response::new(Body::empty()))
        }
    }
}

fn err_resp(status: u16, msg: &str) -> Response {
    into_response(bytes_result(status, text_headers(), msg.as_bytes().to_vec()), false)
}

const MAX_REDIRECTS: usize = 5;

/// One validated GET/HEAD chain, re-validating scheme/host on every redirect hop.
async fn send_once(raw: &str, range_header: Option<&str>, head: bool) -> Result<(UpstreamResponse, String), Response> {
    let method = if head { Method::HEAD } else { Method::GET };
    let mut current = raw.to_string();
    let mut hops = 0usize;
    loop {
        let Ok(parsed) = url::Url::parse(&current) else {
            return Err(err_resp(400, "host not allowed"));
        };
        if parsed.scheme() != "https" {
            return Err(err_resp(400, "host not allowed"));
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(err_resp(400, "host not allowed"));
        }
        let host = parsed.host_str().unwrap_or("").to_string();
        let port = parsed.port_or_known_default().unwrap_or(443);
        if !host_allowed(&host, port).await {
            return Err(err_resp(400, "host not allowed"));
        }
        let mut rb = STREAM_CLIENT
            .request(method.clone(), &current)
            .header(USER_AGENT, UA)
            .header(ACCEPT, "*/*")
            .header(ACCEPT_ENCODING, "identity")
            .header(REFERER, VH_REFERER);
        if let Some(r) = range_header {
            rb = rb.header(RANGE, r);
        }
        let resp = match rb.send().await {
            Ok(r) => r,
            Err(e) => {
                let msg = if e.is_timeout() {
                    "timed out".to_string()
                } else {
                    truncate_chars(&e.to_string(), 160)
                };
                return Err(err_resp(502, &msg));
            }
        };
        let st = resp.status();
        if st.is_redirection() && hops < MAX_REDIRECTS {
            if let Some(loc) = resp.headers().get("location").and_then(|v| v.to_str().ok()) {
                match parsed.join(loc) {
                    Ok(u) => {
                        current = u.to_string();
                        hops += 1;
                        continue;
                    }
                    Err(_) => return Err(err_resp(400, "host not allowed")),
                }
            }
        }
        return Ok((resp, current));
    }
}

async fn send_upstream(
    raw: &str,
    range_header: Option<&str>,
    head_only: bool,
) -> Result<(UpstreamResponse, String), VhResult> {
    let mut head = head_only;
    loop {
        let (resp, final_url) = match send_once(raw, range_header, head).await {
            Ok(v) => v,
            Err(resp) => {
                let status = resp.status().as_u16();
                let body = axum::body::to_bytes(resp.into_body(), 4096)
                    .await
                    .map(|b| b.to_vec())
                    .unwrap_or_default();
                return Err(bytes_result(status, text_headers(), body));
            }
        };
        if head && matches!(resp.status().as_u16(), 405 | 501) {
            head = false;
            continue;
        }
        return Ok((resp, final_url));
    }
}

async fn videohub_stream_inner(raw: &str, range_header: Option<&str>, head_only: bool) -> VhResult {
    let (resp, final_url) = match send_upstream(raw, range_header, head_only).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let status = resp.status().as_u16();
    if !resp.status().is_success() {
        return bytes_result(status, text_headers(), format!("upstream {status}").into_bytes());
    }
    let ctype = header_ci(&resp, "content-type").unwrap_or_else(|| "application/octet-stream".to_string());
    let final_lower = final_url.to_ascii_lowercase();
    let is_playlist = path_of(raw).to_ascii_lowercase().ends_with(".m3u8")
        || path_of(raw).to_ascii_lowercase().ends_with(".m3u")
        || ctype.to_ascii_lowercase().contains("mpegurl")
        || final_lower.contains("/video.m3u8");

    if head_only {
        let mut out = vec![h("content-type", ctype)];
        if let Some(len) = header_ci(&resp, "content-length") {
            out.push(h("content-length", len));
        }
        return VhResult {
            status: 200,
            headers: out,
            body: VhBody::Bytes(Vec::new()),
        };
    }

    if is_playlist {
        let body = match resp.bytes().await {
            Ok(b) => b.to_vec(),
            Err(e) => {
                return bytes_result(502, text_headers(), truncate_chars(&e.to_string(), 160).into_bytes())
            }
        };
        let text = String::from_utf8_lossy(&body);
        let head32: String = text.chars().take(32).collect();
        if head32.contains("#EXTM3U") {
            let rewritten = rewrite_videohub(&text, &final_url);
            return bytes_result(
                200,
                vec![h("content-type", "application/vnd.apple.mpegurl")],
                rewritten.into_bytes(),
            );
        }
        return bytes_result(status, vec![h("content-type", ctype)], body);
    }

    let mut out = vec![h("content-type", ctype)];
    for name in ["content-range", "accept-ranges", "content-length"] {
        if let Some(v) = header_ci(&resp, name) {
            out.push(h(name, v));
        }
    }
    VhResult {
        status,
        headers: out,
        body: VhBody::Upstream(resp),
    }
}

pub async fn videohub_stream(raw: &str, range_header: Option<&str>, head_only: bool) -> Response {
    let res = match url::Url::parse(raw) {
        Ok(u) if u.scheme() == "https" => {
            let host = u.host_str().unwrap_or("");
            let port = u.port_or_known_default().unwrap_or(443);
            if !host_allowed(host, port).await {
                return err_resp(400, "host not allowed");
            }
            videohub_stream_inner(raw, range_header, head_only).await
        }
        _ => return err_resp(400, "host not allowed"),
    };
    into_response(res, head_only)
}

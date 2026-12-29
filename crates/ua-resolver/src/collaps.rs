//! Collaps provider: TMDB -> Wikidata (KP) -> embed HTML -> HLS master proxy.
//!
//! Port of `collaps_search`, `collaps_resolve`, `_collaps_parse_seasons`,
//! `_collaps_parse_key`, `collaps_stream`, `_collaps_rewrite`,
//! `_collaps_host_allowed` from `tools/ua_resolver.py`.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::http::header::{
    HeaderName, HeaderValue, ACCEPT, ACCEPT_ENCODING, CONTENT_LENGTH, ORIGIN, RANGE,
    REFERER, USER_AGENT,
};
use axum::http::{Method, StatusCode};
use axum::response::Response;
use regex::Captures;
use reqwest::redirect::Policy;
use reqwest::{Client, Response as UpstreamResponse};
use serde_json::{json, Value};
use crate::util::*;

pub const COLLAPS_API: &str = "https://api.luxembd.ws";
const COLLAPS_TOKEN: &str = "eedefb541aeba871dcfc756e6b31c02e";
pub const COLLAPS_REFERER: &str = "https://kinokrad.my/";
const COLLAPS_TTL: Duration = Duration::from_secs(1800);
const COLLAPS_RESOLVE_TTL: Duration = Duration::from_secs(3600);
const COLLAPS_NEG_TTL: Duration = Duration::from_secs(20);
const COLLAPS_GAP_MS: u64 = 1150;

// ---------------------------------------------------------------------------
// clients / caches / rate limit
// ---------------------------------------------------------------------------

fn direct_client(max_redirects: usize, read_timeout: Duration) -> Client {
    let mut b = Client::builder()
        .http1_only()
        .no_proxy()
        .connect_timeout(Duration::from_secs(12))
        .read_timeout(read_timeout);
    b = if max_redirects == 0 {
        b.redirect(Policy::none())
    } else {
        b.redirect(Policy::limited(max_redirects))
    };
    b.build().expect("collaps HTTP client")
}

/// TMDB / Wikidata client (7 s read timeout).
static API_CLIENT: LazyLock<Client> = LazyLock::new(|| direct_client(3, Duration::from_secs(7)));
/// Embed HTML client (follows redirects, 12 s).
static EMBED_CLIENT: LazyLock<Client> = LazyLock::new(|| direct_client(5, Duration::from_secs(12)));
/// cstream client: redirects handled manually so every hop is re-validated.
static STREAM_CLIENT: LazyLock<Client> = LazyLock::new(|| direct_client(0, Duration::from_secs(12)));

static SEARCH_CACHE: LazyLock<Cache<Value>> = LazyLock::new(Cache::new);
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

/// Global upstream rate limiter for the Collaps embed API.
static RATE: LazyLock<tokio::sync::Mutex<Instant>> = LazyLock::new(|| {
    let start = Instant::now()
        .checked_sub(Duration::from_secs(2))
        .unwrap_or_else(Instant::now);
    tokio::sync::Mutex::new(start)
});

fn cache_put(cache: &Cache<Value>, key: &str, value: &Value) {
    cache.put(key.to_string(), value.clone());
}

fn resolve_cached(key: &str) -> Option<Value> {
    let g = lock(&RESOLVE_CACHE.0);
    if let Some(hit) = g.get(key) {
        let ok = hit.value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
        let ttl = if ok { COLLAPS_RESOLVE_TTL } else { COLLAPS_NEG_TTL };
        if hit.at.elapsed() < ttl {
            return Some(hit.value.clone());
        }
    }
    None
}

// ---------------------------------------------------------------------------
// search: TMDB -> external ids -> Wikidata P2603 (Kinopoisk)
// ---------------------------------------------------------------------------

/// TMDB token: `SC_TMDB_TOKEN` from the environment, else the Windows registry.
fn tmdb_token() -> String {
    if let Ok(v) = std::env::var("SC_TMDB_TOKEN") {
        let t = v.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    for key in [
        "HKCU\\Environment",
        "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
    ] {
        let Ok(out) = std::process::Command::new("reg")
            .args(["query", key, "/v", "SC_TMDB_TOKEN"])
            .output()
        else {
            continue;
        };
        if !out.status.success() {
            continue;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            let mut parts = line.split_whitespace();
            let (Some(name), Some(kind), Some(val)) = (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            if name == "SC_TMDB_TOKEN" && kind.starts_with("REG_") && !val.trim().is_empty() {
                return val.trim().to_string();
            }
        }
    }
    String::new()
}

async fn tmdb_get(path: &str, token: &str) -> Result<Value, String> {
    let url = format!("https://api.themoviedb.org/3{path}");
    let resp = API_CLIENT
        .get(&url)
        .timeout(Duration::from_secs(7))
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "timed out".to_string()
            } else {
                format!("request failed ({})", e.status().map(|s| s.as_u16()).unwrap_or(0))
            }
        })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("TMDB HTTP {}", status.as_u16()));
    }
    resp.json::<Value>().await.map_err(|e| format!("bad json: {e}"))
}

/// Wikidata P2603 (Kinopoisk ID) for a batch of Q-ids in one request.
async fn wikidata_kp(qids: &[String]) -> HashMap<String, String> {
    let mut out: HashMap<String, String> = HashMap::new();
    if qids.is_empty() {
        return out;
    }
    let ids: Vec<&str> = qids.iter().take(40).map(String::as_str).collect();
    let url = format!(
        "https://www.wikidata.org/w/api.php?action=wbgetentities&props=claims&format=json&ids={}",
        quote(&ids.join("|"), "")
    );
    let resp = match API_CLIENT
        .get(&url)
        .timeout(Duration::from_secs(6))
        .header(USER_AGENT, "KADR-media-resolver/1.0")
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return out,
    };
    if !resp.status().is_success() {
        return out;
    }
    let data: Value = match resp.json().await {
        Ok(v) => v,
        Err(_) => return out,
    };
    let Some(entities) = data.get("entities").and_then(|v| v.as_object()) else {
        return out;
    };
    for (qid, ent) in entities {
        let Some(claims) = ent
            .get("claims")
            .and_then(|c| c.get("P2603"))
            .and_then(|v| v.as_array())
        else {
            continue;
        };
        for claim in claims {
            let Some(val) = claim
                .pointer("/mainsnak/datavalue/value")
                .and_then(|v| v.as_str())
            else {
                continue;
            };
            let t = val.trim();
            if !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit()) {
                out.insert(qid.clone(), t.to_string());
                break;
            }
        }
    }
    out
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

fn first_nonempty<'a>(v: &'a Value, keys: &[&str]) -> &'a str {
    for k in keys {
        if let Some(s) = v.get(*k).and_then(|x| x.as_str()) {
            if !s.is_empty() {
                return s;
            }
        }
    }
    ""
}

pub async fn collaps_search(query: &str) -> Value {
    let q = query.trim().to_string();
    if q.is_empty() {
        return json!({"ok": true, "count": 0, "items": []});
    }
    let key = q.to_lowercase();
    if let Some(v) = SEARCH_CACHE.get_fresh(&key, COLLAPS_TTL) {
        return v;
    }
    let _guard = flight(&format!("search:{key}")).await;
    if let Some(v) = SEARCH_CACHE.get_fresh(&key, COLLAPS_TTL) {
        return v;
    }
    let token = tmdb_token();
    if token.is_empty() {
        return json!({"ok": false, "error": "not_configured", "reason": "SC_TMDB_TOKEN is missing"});
    }
    let found = match tmdb_get(
        &format!(
            "/search/multi?query={}&language=ru&include_adult=false&page=1",
            quote(&q, "")
        ),
        &token,
    )
    .await
    {
        Ok(v) => v,
        Err(e) => {
            return json!({"ok": false, "error": "upstream", "reason": truncate_chars(&e, 160)})
        }
    };
    let raw: Vec<Value> = found
        .get("results")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|r| matches!(r.get("media_type").and_then(|v| v.as_str()), Some("movie") | Some("tv")))
        .take(5)
        .collect();

    // (title, media_type, tmdb_id)
    // (title, media_type, tmdb_id, date)
    let inputs: Vec<(String, String, String, String)> = raw
        .iter()
        .map(|item| {
            let mt = item
                .get("media_type")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let tid = match item.get("id") {
                Some(Value::Number(n)) => n.to_string(),
                Some(Value::String(s)) => s.clone(),
                _ => String::new(),
            };
            let title = first_nonempty(item, &["title", "name"]);
            let title = if title.is_empty() { q.clone() } else { title.to_string() };
            let date = first_nonempty(item, &["release_date", "first_air_date"]).to_string();
            (title, mt, tid, date)
        })
        .collect();

    // External ids (imdb_id, wikidata_id) concurrently.
    let futs = inputs.iter().map(|(_, mt, tid, _)| {
        let token = token.clone();
        let mt = mt.clone();
        let tid = tid.clone();
        async move {
            let mut imdb = String::new();
            let mut wd = String::new();
            if let Ok(ext) = tmdb_get(&format!("/{mt}/{tid}/external_ids"), &token).await {
                imdb = ext.get("imdb_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                wd = ext.get("wikidata_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            }
            (imdb, wd)
        }
    });
    let infos: Vec<(String, String)> = futures_util::future::join_all(futs).await;

    let wd_ids: Vec<String> = infos
        .iter()
        .filter(|i| !i.1.is_empty())
        .map(|i| i.1.clone())
        .collect();
    let kp_by_wd = wikidata_kp(&wd_ids).await;

    let mut items: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for ((title, mt, _tid, date), (imdb, wd)) in inputs.iter().zip(infos.iter()) {
        let kp = kp_by_wd.get(wd).cloned().unwrap_or_default();
        if kp.is_empty() && imdb.is_empty() {
            continue;
        }
        let kind = if mt == "tv" { "series" } else { "movie" };
        let dedupe = format!("{kind}:{}", if kp.is_empty() { imdb.clone() } else { kp.clone() });
        if !seen.insert(dedupe) {
            continue;
        }
        let mut parts: Vec<String> = Vec::new();
        if !kp.is_empty() {
            parts.push(format!("kp={kp}"));
        }
        if !imdb.is_empty() {
            parts.push(format!("imdb={imdb}"));
        }
        parts.push(format!("kind={kind}"));
        parts.push(format!("title={}", truncate_chars(&collapse_pipes(title), 120)));
        let year = date
            .get(..4)
            .and_then(|s| s.parse::<i64>().ok())
            .filter(|y| *y != 0);
        items.push(json!({
            "title": title,
            "page": format!("collaps|{}", parts.join("|")),
            "kind": kind,
            "year": year,
            "kp": kp,
            "imdb": imdb,
        }));
    }
    let result = json!({
        "ok": true,
        "provider": "collaps",
        "query": q,
        "count": items.len(),
        "items": items,
    });
    cache_put(&SEARCH_CACHE, &key, &result);
    result
}

// ---------------------------------------------------------------------------
// resolve
// ---------------------------------------------------------------------------

fn parse_key(raw: &str) -> (HashMap<String, String>, Option<i64>, Option<i64>) {
    let mut want_s: Option<i64> = None;
    let mut want_e: Option<i64> = None;
    let mut base = raw.trim().to_string();
    let suffix = re(r"^(.*?)\|s=(\d+)\|e=(\d+)$");
    let stripped = suffix.captures(&base).map(|c| {
        (
            c.get(1).map(|m| m.as_str().to_string()).unwrap_or_default(),
            c.get(2).and_then(|m| m.as_str().parse::<i64>().ok()),
            c.get(3).and_then(|m| m.as_str().parse::<i64>().ok()),
        )
    });
    if let Some((b, s, e)) = stripped {
        base = b;
        want_s = s;
        want_e = e;
    }
    let mut fields: HashMap<String, String> = HashMap::new();
    let mut it = base.split('|');
    it.next();
    for part in it {
        if let Some((k, v)) = part.split_once('=') {
            fields.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    (fields, want_s, want_e)
}

/// Balanced JSON array after `seasons:` (brackets inside strings are ignored).
fn parse_seasons(html: &str) -> Vec<Value> {
    let Some(idx) = html.find("seasons:") else {
        return Vec::new();
    };
    let Some(rel) = html[idx..].find('[') else {
        return Vec::new();
    };
    let start = idx + rel;
    let bytes = html.as_bytes();
    let limit = (start + 400_000).min(bytes.len());
    let mut depth: i32 = 0;
    let mut in_str = false;
    let mut esc = false;
    let mut end: Option<usize> = None;
    for pos in start..limit {
        let ch = bytes[pos];
        if in_str {
            if esc {
                esc = false;
            } else if ch == b'\\' {
                esc = true;
            } else if ch == b'"' {
                in_str = false;
            }
        } else if ch == b'"' {
            in_str = true;
        } else if ch == b'[' {
            depth += 1;
        } else if ch == b']' {
            depth -= 1;
            if depth == 0 {
                end = Some(pos + 1);
                break;
            }
        }
    }
    let Some(end) = end else {
        return Vec::new();
    };
    match serde_json::from_slice::<Value>(&bytes[start..end]) {
        Ok(Value::Array(a)) => a,
        _ => Vec::new(),
    }
}

fn audio_names_from(audio: Option<&Value>) -> Vec<String> {
    match audio.and_then(|a| a.get("names")).and_then(|n| n.as_array()) {
        Some(arr) => arr
            .iter()
            .map(|n| text(Some(n)).trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        None => Vec::new(),
    }
}

fn pick_master(v: &Value) -> String {
    for key in ["hls", "dasha", "dash"] {
        if let Some(x) = v.get(key) {
            if truthy(Some(x)) {
                return text(Some(x)).trim().to_string();
            }
        }
    }
    String::new()
}

/// One embed HTML request, serialized globally with a >= 1.15 s gap.
async fn fetch_embed(kind: &str, ident: &str) -> Option<(u16, String)> {
    let url = format!(
        "{COLLAPS_API}/embed/{kind}/{}?token={COLLAPS_TOKEN}",
        quote(ident, "")
    );
    {
        let mut last = RATE.lock().await;
        let now = Instant::now();
        let next = *last + Duration::from_millis(COLLAPS_GAP_MS);
        if next > now {
            tokio::time::sleep(next - now).await;
        }
        *last = Instant::now();
    }
    let resp = EMBED_CLIENT
        .get(&url)
        .timeout(Duration::from_secs(12))
        .header(USER_AGENT, UA)
        .header(REFERER, COLLAPS_REFERER)
        .header(ORIGIN, COLLAPS_REFERER.trim_end_matches('/'))
        .header(ACCEPT, "text/html,application/xhtml+xml,*/*;q=0.8")
        .send()
        .await
        .ok()?;
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    Some((status, body))
}

pub async fn collaps_resolve(page_key: &str) -> Value {
    let raw_key = page_key.trim().to_string();
    if raw_key.is_empty() {
        return json!({"ok": false, "error": "bad_request", "reason": "page required"});
    }
    if !raw_key.starts_with("collaps|") {
        return json!({"ok": false, "error": "bad_request", "reason": "collaps key expected"});
    }
    if let Some(v) = resolve_cached(&raw_key) {
        return v;
    }
    let _guard = flight(&format!("resolve:{raw_key}")).await;
    if let Some(v) = resolve_cached(&raw_key) {
        return v;
    }
    let (fields, want_s, want_e) = parse_key(&raw_key);
    let kp = fields.get("kp").cloned().unwrap_or_default();
    let imdb = fields.get("imdb").cloned().unwrap_or_default();
    let mut attempts: Vec<(&str, String)> = Vec::new();
    if !kp.is_empty() {
        attempts.push(("kp", kp));
    }
    if !imdb.is_empty() {
        attempts.push(("imdb", imdb));
    }
    if attempts.is_empty() {
        return json!({"ok": false, "error": "bad_request", "reason": "no kp/imdb id"});
    }

    let mut html = String::new();
    let mut used: Option<String> = None;
    let mut last_code = 0u16;
    for (kind_id, ident) in &attempts {
        let Some((status, body)) = fetch_embed(kind_id, ident).await else {
            last_code = 0;
            continue;
        };
        last_code = status;
        if status == 200 && (body.contains("makePlayer") || body.contains("seasons:")) {
            html = body;
            used = Some(ident.clone());
            break;
        }
    }
    let Some(source_id) = used else {
        let result = json!({"ok": false, "error": "not_found", "reason": format!("embed HTTP {last_code}")});
        cache_put(&RESOLVE_CACHE, &raw_key, &result);
        return result;
    };

    let fallback_title = fields.get("title").cloned().unwrap_or_default();
    let page_title = {
        let title_re = re(r"<title>([^<]+)</title>");
        match title_re.captures(&html) {
            Some(c) => c.get(1).map(|m| m.as_str().trim().to_string()).unwrap_or_default(),
            None => fallback_title.clone(),
        }
    };
    // Python: series = "seasons:" in html (the search-hit check also accepts makePlayer).
    let series = html.contains("seasons:");
    let mut picked_season: Option<i64> = None;
    let mut picked_episode: Option<i64> = None;
    let mut audio_names: Vec<String> = Vec::new();
    let mut master = String::new();

    if series {
        let seasons = parse_seasons(&html);
        let mut ordered: Vec<(i64, Vec<Value>)> = Vec::new();
        for se in &seasons {
            if !se.is_object() {
                continue;
            }
            let eps: Vec<Value> = se
                .get("episodes")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter(|e| e.is_object()).cloned().collect())
                .unwrap_or_default();
            if !eps.is_empty() {
                ordered.push((py_int_str(se.get("season"), 0), eps));
            }
        }
        ordered.sort_by_key(|row| row.0);
        let mut chosen: Option<Value> = None;
        if let Some((first_no, first_eps)) = ordered.first() {
            let mut season_no = *first_no;
            let mut eps = first_eps.clone();
            if let Some(ws) = want_s {
                if let Some((n, e)) = ordered.iter().find(|row| row.0 == ws) {
                    season_no = *n;
                    eps = e.clone();
                }
            }
            eps.sort_by_key(|e| py_int_str(e.get("episode"), 9999));
            let mut ep = eps[0].clone();
            if let Some(we) = want_e {
                if let Some(c) = eps
                    .iter()
                    .find(|c| py_int_str(c.get("episode"), -1) == we)
                {
                    ep = c.clone();
                }
            }
            picked_season = Some(season_no);
            picked_episode = Some(py_int_str(ep.get("episode"), 0));
            chosen = Some(ep);
        }
        let Some(ep) = chosen else {
            let result = json!({"ok": false, "error": "no_stream", "reason": "no episodes in embed"});
            cache_put(&RESOLVE_CACHE, &raw_key, &result);
            return result;
        };
        master = pick_master(&ep);
        audio_names = audio_names_from(ep.get("audio"));
    } else {
        let m = re(r#"hls:\s*"([^"]+)""#)
            .captures(&html)
            .or_else(|| re(r#"dasha?:\s*"([^"]+)""#).captures(&html));
        master = m
            .and_then(|c| c.get(1))
            .map(|x| x.as_str().trim().to_string())
            .unwrap_or_default();
        let am = re(r#"(?s)audio:\s*\{[^{}]*?"names"\s*:\s*\[([^\]]*)\]"#).captures(&html);
        if let Some(c) = am {
            if let Some(inner) = c.get(1) {
                let wrapped = format!("[{}]", inner.as_str());
                if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&wrapped) {
                    audio_names = arr
                        .iter()
                        .map(|x| text(Some(x)).trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect();
                }
            }
        }
    }

    if master.is_empty() || !master.starts_with("http") {
        let result = json!({"ok": false, "error": "no_stream", "reason": "master playlist not found"});
        cache_put(&RESOLVE_CACHE, &raw_key, &result);
        return result;
    }
    let proxied = format!(
        "{}/cstream?u={}",
        local_base().trim_end_matches('/'),
        quote(&master, "")
    );
    let clean_title = {
        let re_season = re(r"\s*\(\d+ сезон\).*?серия\)?\)?\s*$");
        let t = re_season.replace(&page_title, "").trim().to_string();
        if t.is_empty() { fallback_title } else { t }
    };
    let result = json!({
        "ok": true,
        "provider": "collaps",
        "url": proxied,
        "upstream": master,
        "referer": COLLAPS_REFERER,
        "title": clean_title,
        "voice": audio_names.first().cloned(),
        "audio": audio_names,
        "kind": if series { "series" } else { "movie" },
        "season": picked_season,
        "episode": picked_episode,
        "source_id": source_id,
    });
    cache_put(&RESOLVE_CACHE, &raw_key, &result);
    result
}

// ---------------------------------------------------------------------------
// cstream: SSRF-guarded proxy with HLS playlist rewriting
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
        return false; // 192.0.0.0/24 IETF protocol assignments
    }
    if o[0] == 192 && o[1] == 0 && o[2] == 2 {
        return false; // TEST-NET-1
    }
    if o[0] == 192 && o[1] == 88 && o[2] == 99 {
        return false; // 6to4 relay anycast
    }
    if o[0] == 192 && o[1] == 168 {
        return false;
    }
    if o[0] == 198 && (o[1] & 0xFE) == 18 {
        return false; // benchmarking 198.18/15
    }
    if o[0] == 198 && o[1] == 51 && o[2] == 100 {
        return false; // TEST-NET-2
    }
    if o[0] == 203 && o[1] == 0 && o[2] == 113 {
        return false; // TEST-NET-3
    }
    if o[0] >= 224 {
        return false; // multicast, reserved, broadcast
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
            // IPv4-compatible ::a.b.c.d (deprecated)
            if seg[0] == 0 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0 && seg[4] == 0 && seg[5] == 0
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
                return false; // unique local fc00::/7
            }
            if seg[0] & 0xFFC0 == 0xFE80 {
                return false; // link-local fe80::/10
            }
            if seg[0] & 0xFFC0 == 0xFEC0 {
                return false; // site-local (deprecated)
            }
            if seg[0] == 0x2001 && seg[1] == 0x0DB8 {
                return false; // documentation
            }
            if seg[0] == 0x0100 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0 {
                return false; // discard-only 100::/64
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
        "{}/cstream?u={}",
        local_base().trim_end_matches('/'),
        quote(&absu, "")
    )
}

/// Rewrite every URI (segment lines and `URI="..."` attributes) through /cstream.
pub fn rewrite_collaps(text: &str, base_url: &str) -> String {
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

pub enum CBody {
    Bytes(Vec<u8>),
    Upstream(UpstreamResponse),
}

pub struct CResult {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: CBody,
}

fn h(name: &str, value: impl Into<String>) -> (String, String) {
    (name.to_string(), value.into())
}

fn text_headers() -> Vec<(String, String)> {
    vec![h("content-type", "text/plain; charset=utf-8")]
}

fn bytes_result(status: u16, headers: Vec<(String, String)>, body: Vec<u8>) -> CResult {
    CResult {
        status,
        headers,
        body: CBody::Bytes(body),
    }
}

fn set_header(
    builder: axum::http::response::Builder,
    name: &str,
    value: &str,
) -> axum::http::response::Builder {
    match (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        (Ok(n), Ok(v)) => builder.header(n, v),
        _ => builder,
    }
}

fn into_response(res: CResult, is_head: bool) -> Response {
    match res.body {
        CBody::Bytes(body) => {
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
        CBody::Upstream(resp) => {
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
    into_response(
        bytes_result(status, text_headers(), msg.as_bytes().to_vec()),
        false,
    )
}

const MAX_REDIRECTS: usize = 5;

/// Send one validated GET/HEAD chain, re-validating scheme/host on every hop.
async fn send_once(
    raw: &str,
    range_header: Option<&str>,
    head: bool,
) -> Result<(UpstreamResponse, String), Response> {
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
            .header(REFERER, COLLAPS_REFERER);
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
            let loc = resp
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .map(|s| s.to_string());
            if let Some(loc) = loc {
                match parsed.join(&loc) {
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
) -> Result<(UpstreamResponse, String), CResult> {
    let mut head = head_only;
    loop {
        let (resp, final_url) = match send_once(raw, range_header, head).await {
            Ok(v) => v,
            Err(resp) => {
                // send_once only produces text errors; recover status/body from the response.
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

async fn collaps_stream_inner(raw: &str, range_header: Option<&str>, head_only: bool) -> CResult {
    let (resp, final_url) = match send_upstream(raw, range_header, head_only).await {
        Ok(v) => v,
        Err(res) => return res,
    };
    let status = resp.status().as_u16();
    if !resp.status().is_success() {
        return bytes_result(status, text_headers(), format!("upstream {status}").into_bytes());
    }
    let ctype = header_ci(&resp, "content-type").unwrap_or_else(|| "application/octet-stream".to_string());
    let is_playlist = path_of(raw).to_ascii_lowercase().ends_with(".m3u8")
        || path_of(raw).to_ascii_lowercase().ends_with(".m3u")
        || ctype.to_ascii_lowercase().contains("mpegurl");

    if head_only {
        let mut out = vec![h("content-type", ctype)];
        if let Some(len) = header_ci(&resp, "content-length") {
            out.push(h("content-length", len));
        }
        return CResult {
            status: 200,
            headers: out,
            body: CBody::Bytes(Vec::new()),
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
            let rewritten = rewrite_collaps(&text, &final_url);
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
    CResult {
        status,
        headers: out,
        body: CBody::Upstream(resp),
    }
}

pub async fn collaps_stream(raw: &str, range_header: Option<&str>, head_only: bool) -> Response {
    let res = match url::Url::parse(raw) {
        Ok(u) if u.scheme() == "https" => {
            let host = u.host_str().unwrap_or("");
            let port = u.port_or_known_default().unwrap_or(443);
            if !host_allowed(host, port).await {
                return err_resp(400, "host not allowed");
            }
            collaps_stream_inner(raw, range_header, head_only).await
        }
        _ => return err_resp(400, "host not allowed"),
    };
    into_response(res, head_only)
}

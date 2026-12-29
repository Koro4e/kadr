//! LordFilm without a headless browser.
//!
//! The site puts a JavaScript anti-bot challenge in front of pages. Instead of
//! Chromium, this module evaluates the small `get_jhash(code)` challenge in Rust,
//! carries the cookies with an HTTP cookie jar, then parses the page iframe and
//! the datavex/corevia embed HTML directly. The public JSON is the same as the
//! Python resolver's Playwright path.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use reqwest::header::{ACCEPT, ACCEPT_LANGUAGE, COOKIE, LOCATION, REFERER, SET_COOKIE, USER_AGENT};
use serde_json::{json, Value};
use crate::util::*;

use crate::kinobase::{split_ep_suffix, title_score};

const LF_RESOLVE_TTL: Duration = Duration::from_secs(300);
const LF_SEARCH_TTL: Duration = Duration::from_secs(180);
const LF_EPISODES_TTL: Duration = Duration::from_secs(600);

// --- cookie jar + JS challenge --------------------------------------------------

static LF_COOKIES: LazyLock<Mutex<HashMap<String, HashMap<String, String>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn cookie_header(host: &str) -> Option<String> {
    let map = lock(&LF_COOKIES);
    let jar = map.get(host)?;
    if jar.is_empty() {
        return None;
    }
    Some(
        jar.iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("; "),
    )
}

fn cookie_get(host: &str, name: &str) -> Option<String> {
    lock(&LF_COOKIES)
        .get(host)
        .and_then(|jar| jar.get(name).cloned())
}

fn cookie_set(host: &str, name: &str, value: &str) {
    lock(&LF_COOKIES)
        .entry(host.to_string())
        .or_default()
        .insert(name.to_string(), value.to_string());
}

fn store_response_cookies(host: &str, headers: &reqwest::header::HeaderMap) {
    for value in headers.get_all(SET_COOKIE).iter() {
        let Ok(raw) = value.to_str() else { continue };
        let first = raw.split(';').next().unwrap_or("");
        let Some((name, val)) = first.split_once('=') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        cookie_set(host, name, val.trim());
    }
}

/// The site's `get_jhash(b)` challenge: 1,677,696 rounds of integer mixing.
pub fn get_jhash(b: i64) -> i64 {
    let mut x: i64 = 123456789;
    let mut k: i64 = 0;
    for i in 0..1_677_696i64 {
        x = ((x + b) ^ (x + (x % 3) + (x % 17) + b) ^ i) % 16_776_960;
        if x % 117 == 0 {
            k = (k + 1) % 1111;
        }
    }
    k
}

async fn lf_send(
    url: &str,
    referer: Option<&str>,
    extra: &[(&str, &str)],
) -> Result<reqwest::Response, FetchError> {
    let host = host_of(url);
    let mut rb = HTTP
        .lf
        .get(url)
        .header(USER_AGENT, UA)
        .header(
            ACCEPT,
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        )
        .header(ACCEPT_LANGUAGE, "ru-RU,ru;q=0.9,uk;q=0.8,en;q=0.7");
    if let Some(r) = referer {
        rb = rb.header(REFERER, r);
    }
    if let Some(c) = cookie_header(&host) {
        rb = rb.header(COOKIE, c);
    }
    for (k, v) in extra {
        rb = rb.header(*k, *v);
    }
    rb.send().await.map_err(|e| FetchError {
        status: None,
        message: if e.is_timeout() {
            format!("timed out: {e}")
        } else {
            e.to_string()
        },
    })
}

/// GET with manual redirects, persistent cookies and automatic challenge solving.
async fn lf_get(
    url: &str,
    referer: Option<&str>,
    extra: &[(&str, &str)],
) -> Result<String, FetchError> {
    let original = url.to_string();
    let mut current = original.clone();
    let mut redirects = 0usize;
    let mut challenge_rounds = 0usize;

    loop {
        let resp = lf_send(&current, referer, extra).await?;
        let status = resp.status();
        let host = host_of(&current);
        store_response_cookies(&host, resp.headers());
        let location = resp
            .headers()
            .get(LOCATION)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());

        if status.is_redirection() {
            if let Some(loc) = location {
                redirects += 1;
                if redirects <= 10 {
                    current = urljoin(&current, &loc);
                    continue;
                }
            }
            return Err(FetchError {
                status: Some(status.as_u16()),
                message: format!("HTTP Error {}: redirect limit", status.as_u16()),
            });
        }

        let bytes = resp.bytes().await.map_err(|e| FetchError {
            status: None,
            message: e.to_string(),
        })?;
        if !status.is_success() {
            return Err(FetchError {
                status: Some(status.as_u16()),
                message: format!("HTTP Error {}", status.as_u16()),
            });
        }
        let text = String::from_utf8_lossy(&bytes).into_owned();

        // Challenge page contains get_jhash + a freshly set `__js_p_` cookie.
        if text.contains("get_jhash") && challenge_rounds < 4 {
            let code = cookie_get(&host, "__js_p_").and_then(|v| {
                v.split(',').next().and_then(|n| n.trim().parse::<i64>().ok())
            });
            if let Some(code) = code {
                let jh = get_jhash(code);
                cookie_set(&host, "__jhash_", &jh.to_string());
                cookie_set(&host, "__jua_", &quote(UA, "!~*'()"));
                challenge_rounds += 1;
                redirects = 0;
                current = original.clone();
                continue;
            }
        }
        return Ok(text);
    }
}

// --- parsing helpers ------------------------------------------------------------

fn lf_audio_from_obj(obj: Option<&Value>) -> HashMap<i64, String> {
    let mut out = HashMap::new();
    let Some(obj) = obj.and_then(Value::as_object) else {
        return out;
    };
    let (Some(names), Some(order)) = (
        obj.get("names").and_then(Value::as_array),
        obj.get("order").and_then(Value::as_array),
    ) else {
        return out;
    };
    for (name, idx) in names.iter().zip(order.iter()) {
        let Some(key) = py_int_value(Some(idx)) else {
            continue;
        };
        if let Some(s) = name.as_str() {
            let s = s.trim();
            if !s.is_empty() {
                out.insert(key, s.to_string());
            }
        }
    }
    out
}

fn lf_parse_audio_labels(player_html: &str) -> HashMap<i64, String> {
    let rx = re(r#"audio:\s*\{\s*"names":\s*(\[[^\]]*\])\s*,\s*"order":\s*(\[[^\]]*\])"#);
    let Some(c) = rx.captures(player_html) else {
        return HashMap::new();
    };
    let names: Value = match serde_json::from_str(c.get(1).unwrap().as_str()) {
        Ok(v) => v,
        Err(_) => return HashMap::new(),
    };
    let order: Value = match serde_json::from_str(c.get(2).unwrap().as_str()) {
        Ok(v) => v,
        Err(_) => return HashMap::new(),
    };
    let mut wrapper = serde_json::Map::new();
    wrapper.insert("names".to_string(), names);
    wrapper.insert("order".to_string(), order);
    lf_audio_from_obj(Some(&Value::Object(wrapper)))
}

/// Extract `playlist.seasons` JSON array from the embed player script.
pub fn lf_parse_seasons(player_html: &str) -> Vec<Value> {
    let Some(idx) = player_html.find("seasons: [") else {
        return Vec::new();
    };
    let Some(rel_start) = player_html[idx..].find('[') else {
        return Vec::new();
    };
    let start = idx + rel_start;
    let bytes = player_html.as_bytes();
    let mut depth: i32 = 0;
    let mut in_str = false;
    let mut esc = false;
    let mut end: Option<usize> = None;
    for pos in start..bytes.len() {
        let ch = bytes[pos] as char;
        if in_str {
            if esc {
                esc = false;
            } else if ch == '\\' {
                esc = true;
            } else if ch == '"' {
                in_str = false;
            }
        } else if ch == '"' {
            in_str = true;
        } else if ch == '[' {
            depth += 1;
        } else if ch == ']' {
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
    match serde_json::from_str::<Value>(&player_html[start..end]) {
        Ok(Value::Array(a)) => a,
        _ => Vec::new(),
    }
}

fn lf_sorted_seasons(seasons: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for se in seasons {
        if !se.is_object() {
            continue;
        }
        let mut eps: Vec<Value> = se
            .get("episodes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|e| e.is_object() && truthy(e.get("hls")))
            .collect();
        eps.sort_by_key(|e| py_int_str(e.get("episode"), 9999));
        let mut copy = se.clone();
        if let Some(map) = copy.as_object_mut() {
            map.insert("episodes".to_string(), Value::Array(eps));
        }
        out.push(copy);
    }
    out.sort_by_key(|se| py_int_str(se.get("season"), 9999));
    out.into_iter()
        .filter(|se| truthy(se.get("episodes")))
        .collect()
}

fn lf_pick_episode(
    seasons: &[Value],
    season: Option<i64>,
    episode: Option<i64>,
) -> Option<(i64, Value)> {
    let sorted = lf_sorted_seasons(seasons);
    let mut flat: Vec<(i64, Value)> = Vec::new();
    for se in &sorted {
        let se_num = py_int_str(se.get("season"), 0);
        let eps = se.get("episodes").and_then(Value::as_array).cloned().unwrap_or_default();
        for ep in eps {
            flat.push((se_num, ep.clone()));
            if season.is_none() && episode.is_none() {
                continue;
            }
            if let Some(s) = season {
                if se_num != s {
                    continue;
                }
            }
            if let Some(e) = episode {
                if py_int_str(ep.get("episode"), 0) != e {
                    continue;
                }
            }
            return Some((se_num, ep));
        }
    }
    if season.is_none() && episode.is_none() {
        return flat.into_iter().next();
    }
    None
}

fn lf_clean_ep_title(raw: Option<&Value>, fallback: &str) -> String {
    let raw_text = if truthy(raw) { py_str(raw.unwrap()) } else { String::new() };
    let mut title = re(r"\s+").replace_all(&raw_text, " ").trim().to_string();
    if title.contains(" - ") {
        let tail = title.rsplit(" - ").next().unwrap_or("").trim().to_string();
        if !tail.is_empty() {
            title = tail;
        }
    }
    if title.is_empty() {
        fallback.to_string()
    } else {
        title
    }
}

// --- page loading ---------------------------------------------------------------

type PageCacheEntry = (Instant, String, String);
static LF_PAGE_CACHE: LazyLock<Mutex<HashMap<String, PageCacheEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn find_embed(page_html: &str) -> Option<String> {
    let patterns = [
        r#"(?i)(?:src|data-src)=["']((?:https?:)?//[^"']*(?:datavex|corevia)[^"']*/embed/[^"']*)["']"#,
        r#"(?i)((?:https?:)?//[^"'\s<>]*(?:datavex|corevia)[^"'\s<>]*/embed/[^"'\s<>]*)"#,
    ];
    for pat in patterns {
        if let Some(c) = re(pat).captures(page_html) {
            let mut url = c.get(1).unwrap().as_str().to_string();
            if url.starts_with("//") {
                url = format!("https:{url}");
            }
            return Some(url);
        }
    }
    None
}

async fn lf_fetch_embed_html(embed: &str, page_origin: &str) -> Option<String> {
    let referer = format!("{page_origin}/");
    let origin_hdr = page_origin.to_string();
    let attempts: [&[(&str, &str)]; 2] = [&[], &[("Origin", origin_hdr.as_str())]];
    for extra in attempts {
        if let Ok(html) = lf_get(embed, Some(&referer), extra).await {
            if html.contains(".m3u8") || html.contains("seasons: [") {
                return Some(html);
            }
        }
    }
    None
}

async fn lf_load_page(base_page: &str) -> Result<(String, String), Value> {
    {
        let cache = lock(&LF_PAGE_CACHE);
        if let Some((at, embed, html)) = cache.get(base_page) {
            if at.elapsed() < LF_RESOLVE_TTL {
                return Ok((embed.clone(), html.clone()));
            }
        }
    }
    let page_origin = origin_of(base_page);
    // The anti-bot layer occasionally serves an interstitial without the
    // player iframe even after the cookie challenge; re-request a few times.
    let mut got_embed: Option<String> = None;
    for attempt in 0..3 {
        let html = match lf_get(base_page, Some(&format!("{page_origin}/")), &[]).await {
            Ok(h) => h,
            Err(e) => return Err(json!({"ok": false, "error": "upstream", "reason": e.reason(160)})),
        };
        if let Some(embed) = find_embed(&html) {
            got_embed = Some(embed);
            break;
        }
        if attempt < 2 {
            tokio::time::sleep(Duration::from_millis(400 * (attempt as u64 + 1))).await;
        }
    }
    let Some(embed) = got_embed else {
        return Err(json!({"ok": false, "error": "no_player"}));
    };
    let Some(player_html) = lf_fetch_embed_html(&embed, &page_origin).await else {
        return Err(json!({"ok": false, "error": "upstream", "reason": "embed fetch failed"}));
    };
    {
        let mut cache = lock(&LF_PAGE_CACHE);
        cache.insert(
            base_page.to_string(),
            (Instant::now(), embed.clone(), player_html.clone()),
        );
        while cache.len() > 32 {
            let oldest = cache
                .iter()
                .min_by_key(|(_, (at, _, _))| *at)
                .map(|(k, _)| k.clone());
            match oldest {
                Some(k) => {
                    cache.remove(&k);
                }
                None => break,
            }
        }
    }
    Ok((embed, player_html))
}

// --- search ---------------------------------------------------------------------

static LF_SEARCH_CACHE: LazyLock<Mutex<HashMap<String, (Instant, Value)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub async fn lf_search(query: &str) -> Value {
    let key = query.trim().to_lowercase();
    {
        let cache = lock(&LF_SEARCH_CACHE);
        if let Some((at, res)) = cache.get(&key) {
            if at.elapsed() < LF_SEARCH_TTL {
                return res.clone();
            }
        }
    }
    let url = format!(
        "{LF_ORIGIN}/index.php?do=search&subaction=search&story={}",
        quote(query, "/")
    );
    let html = match lf_get(&url, None, &[]).await {
        Ok(h) => h,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": e.reason(160)}),
    };

    let link_re = re(r#"<a[^>]+href="(https?://[^"]+/\d+-[^"]+\.html)"[^>]*>"#);
    let title_re = re(r#"class="th-title[^"]*"[^>]*>\s*([^<]+)"#);
    let mut items: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for m in link_re.find_iter(&html) {
        let caps = link_re.captures(m.as_str()).unwrap();
        let link = caps.get(1).unwrap().as_str().to_string();
        if seen.contains(&link) {
            continue;
        }
        seen.push(link.clone());
        let tail: String = html[m.end()..].chars().take(1200).collect();
        let title = match title_re.captures(&tail) {
            Some(c) => c.get(1).unwrap().as_str().trim().to_string(),
            None => link.rsplit('/').next().unwrap_or(&link).to_string(),
        };
        items.push(json!({
            "title": truncate_chars(&title, 120),
            "page": link,
            "catalog": "lordfilm",
            "player": "lordfilm",
            "kind": if link.contains("/serialy/") { "series" } else { "movie" },
        }));
    }

    let mut scored: Vec<(i64, usize, Value)> = items
        .into_iter()
        .enumerate()
        .map(|(idx, it)| {
            let score = title_score(query, &text(it.get("title")));
            (score, idx, it)
        })
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    let best = scored.first().map(|r| r.0).unwrap_or(0);
    if best >= 500 {
        scored.retain(|row| row.0 >= best);
    }
    let items: Vec<Value> = scored.into_iter().take(MAX_ITEMS).map(|r| r.2).collect();
    let result = json!({
        "ok": true,
        "provider": "lordfilm",
        "query": query,
        "count": items.len(),
        "items": items,
    });
    lock(&LF_SEARCH_CACHE).insert(key, (Instant::now(), result.clone()));
    result
}

// --- resolve / episodes ---------------------------------------------------------

static LF_RESOLVE_CACHE: LazyLock<Mutex<HashMap<String, (Instant, Value)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

static LF_EPISODES_CACHE: LazyLock<Mutex<HashMap<String, (Instant, Value)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn lf_cache_put(cache: &Mutex<HashMap<String, (Instant, Value)>>, key: String, val: Value, limit: usize) {
    let mut g = lock(cache);
    g.insert(key, (Instant::now(), val));
    while g.len() > limit {
        let oldest = g
            .iter()
            .min_by_key(|(_, (at, _))| *at)
            .map(|(k, _)| k.clone());
        match oldest {
            Some(k) => {
                g.remove(&k);
            }
            None => break,
        }
    }
}

pub async fn lf_resolve(page_url: &str) -> Value {
    let raw_key = page_url.trim().to_string();
    let (base_page, want_season, want_episode) = split_ep_suffix(&raw_key);
    if !base_page.starts_with("https://") || !base_page.contains(".lordfilm") {
        return json!({"ok": false, "error": "bad_request", "reason": "lordfilm page only"});
    }
    {
        let cache = lock(&LF_RESOLVE_CACHE);
        if let Some((at, res)) = cache.get(&raw_key) {
            if at.elapsed() < LF_RESOLVE_TTL {
                return res.clone();
            }
        }
    }
    let (_embed, player_html) = match lf_load_page(&base_page).await {
        Ok(v) => v,
        Err(e) => return e,
    };

    let seasons = lf_parse_seasons(&player_html);
    let audio_names: HashMap<i64, String>;
    let mut picked_season: Option<i64> = None;
    let mut picked_episode: Option<i64> = None;
    let master: String;
    if !seasons.is_empty() {
        let Some((se_num, chosen)) = lf_pick_episode(&seasons, want_season, want_episode) else {
            return json!({"ok": false, "error": "no_episode"});
        };
        picked_season = Some(se_num);
        picked_episode = Some(py_int_str(chosen.get("episode"), 0));
        master = text_or(chosen.get("hls"), "");
        audio_names = lf_audio_from_obj(chosen.get("audio"));
    } else {
        if want_season.is_some() || want_episode.is_some() {
            return json!({"ok": false, "error": "no_episode"});
        }
        audio_names = lf_parse_audio_labels(&player_html);
        let found = re(r#"https://[^\s"']+\.m3u8[^\s"']*"#).find(&player_html);
        match found {
            Some(m) => master = m.as_str().to_string(),
            None => return json!({"ok": false, "error": "no_stream"}),
        }
    }
    if master.is_empty() {
        return json!({"ok": false, "error": "no_stream"});
    }
    let proxied = format!("{}/lfstream?u={}", local_base(), quote(&master, ""));
    let result = json!({
        "ok": true,
        "provider": "lordfilm",
        "url": proxied,
        "upstream": master,
        "subtitles": [],
        "referer": LF_EMBED_REFERER,
        "season": picked_season,
        "episode": picked_episode,
    });
    lf_cache_put(&LF_RESOLVE_CACHE, raw_key, result.clone(), 256);
    if !audio_names.is_empty() {
        crate::streams::lf_store_audio_labels(&master, audio_names);
    }
    result
}

pub async fn lf_episodes(page_url: &str) -> Value {
    let raw_key = page_url.trim().to_string();
    let (base_page, _s, _e) = split_ep_suffix(&raw_key);
    if !base_page.starts_with("https://") || !base_page.contains(".lordfilm") {
        return json!({"ok": false, "error": "bad_request", "reason": "lordfilm page only"});
    }
    {
        let cache = lock(&LF_EPISODES_CACHE);
        if let Some((at, res)) = cache.get(&base_page) {
            if at.elapsed() < LF_EPISODES_TTL {
                return res.clone();
            }
        }
    }
    let (_embed, player_html) = match lf_load_page(&base_page).await {
        Ok(v) => v,
        Err(e) => return e,
    };
    let mut seasons_out: Vec<Value> = Vec::new();
    for se in lf_sorted_seasons(&lf_parse_seasons(&player_html)) {
        let se_num = py_int_str(se.get("season"), 0);
        let mut eps_out: Vec<Value> = Vec::new();
        for ep in se.get("episodes").and_then(Value::as_array).cloned().unwrap_or_default() {
            let ep_num = py_int_str(ep.get("episode"), 0);
            let audio = lf_audio_from_obj(ep.get("audio"));
            let mut keys: Vec<i64> = audio.keys().copied().collect();
            keys.sort();
            let voices: Vec<String> = keys.iter().filter_map(|k| audio.get(k).cloned()).collect();
            let mut cc: Vec<String> = Vec::new();
            if let Some(arr) = ep.get("cc").and_then(Value::as_array) {
                for c in arr {
                    if c.is_object() && truthy(c.get("url")) {
                        cc.push(py_str(c.get("url").unwrap()));
                    }
                }
            }
            let duration = match ep.get("duration").filter(|d| !d.is_null()) {
                Some(d) => json!(py_int_str(Some(d), 0)),
                None => Value::Null,
            };
            eps_out.push(json!({
                "episode": ep_num,
                "title": lf_clean_ep_title(ep.get("title"), &format!("{ep_num} серия")),
                "duration": duration,
                "voices": voices,
                "subtitles": cc,
            }));
        }
        if !eps_out.is_empty() {
            seasons_out.push(json!({"season": se_num, "episodes": eps_out}));
        }
    }
    if seasons_out.is_empty() {
        return json!({"ok": false, "error": "no_episodes"});
    }
    let result = json!({
        "ok": true,
        "provider": "lordfilm",
        "page": base_page,
        "seasons": seasons_out,
    });
    lf_cache_put(&LF_EPISODES_CACHE, base_page, result.clone(), 64);
    result
}

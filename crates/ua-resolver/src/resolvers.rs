//! hdvbua/ashdi resolution, catalog search, aggregated search and Dailymotion API.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::LazyLock;
use std::time::Duration;

use futures_util::future::join_all;
use serde_json::{json, Value};
use crate::util::*;

use crate::streams::dm_stream;

pub const PLAYERS: &[(&str, &str, &str)] = &[
    ("hdvbua", "https://hdvbua.pro", "https://hdvbua.pro/vid/{id}"),
    ("ashdi", "https://ashdi.vip", "https://ashdi.vip/vod/{id}"),
];

pub const SEARCH_ORDER: &[&str] = &["eneyida", "ashdi", "uafilm", "uakino", "kinoukr"];

fn search_spec(provider: &str) -> Option<(&'static str, &'static str)> {
    match provider {
        "eneyida" => Some(("https://eneyida.tv", r#"<a[^>]+href="(https?://eneyida\.tv/\d+-[^"]+\.html)""#)),
        "ashdi" => Some(("https://klonua.com", r#"<a[^>]+href="(https?://klonua\.com/[a-z]+/\d+-[^"]+\.html)""#)),
        "uafilm" => Some(("https://klonua.com", r#"<a[^>]+href="(https?://klonua\.com/[a-z]+/\d+-[^"]+\.html)""#)),
        "uakino" => Some(("https://uakino.best", r#"class="movie-title"\s+href="([^"]+)""#)),
        "kinoukr" => Some(("https://kinoukr.tv", r#"href="(?:https?://kinoukr\.tv)?(/\d+-[^"]+\.html)""#)),
        _ => None,
    }
}

const IFRAME_PATTERNS: &[(&str, &str)] = &[
    ("hdvbua", r#"<iframe[^>]+src="(https://hdvbua\.pro/vid/\d+[^"]*)""#),
    ("ashdi", r#"<iframe[^>]+src="(https://ashdi\.vip/vod/\d+[^"]*)""#),
];

const TRAILER_MARKERS: &[&str] = &["/trailers/", "/trailer/", "trailer_", "_trailer", "/preview/"];

fn is_trailer(url: &str) -> bool {
    let low = url.to_lowercase();
    TRAILER_MARKERS.iter().any(|m| low.contains(m))
}

fn drop_trailers(streams: &[String]) -> Vec<String> {
    streams.iter().filter(|s| !is_trailer(s)).cloned().collect()
}

pub fn extract_hls(html: &str) -> Vec<String> {
    let rx = re(r#"https?://[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*"#);
    let mut out: Vec<String> = Vec::new();
    for m in rx.find_iter(html) {
        let url = m.as_str().replace("\\/", "/");
        if !out.contains(&url) {
            out.push(url);
        }
    }
    out.sort_by_key(|u| (if u.contains("index.m3u8") { 0u8 } else { 1u8 }, u.len()));
    out
}

pub fn extract_vtt(html: &str) -> Vec<String> {
    let rx = re(r#"https?://[^\s"'<>\\]+\.vtt"#);
    rx.find_iter(html).map(|m| m.as_str().to_string()).collect()
}

fn sum_extinf(text: &str) -> f64 {
    let mut total = 0.0f64;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let first = rest.split(',').next().unwrap_or("");
            if let Ok(v) = first.trim().parse::<f64>() {
                total += v;
            }
        }
    }
    total
}

pub async fn playlist_seconds(url: &str) -> Option<f64> {
    let text = fetch(url, Some(ASHDI_REFERER), None).await.ok()?;
    if text.contains("#EXTINF") {
        return Some(sum_extinf(&text));
    }
    let variants: Vec<&str> = text
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    let first = urljoin(url, variants.first()?);
    let inner = fetch(&first, Some(ASHDI_REFERER), None).await.ok()?;
    if inner.contains("#EXTINF") {
        Some(sum_extinf(&inner))
    } else {
        None
    }
}

async fn pick_real_stream(streams: &[String]) -> (Option<String>, Vec<String>, Option<String>) {
    let dropped = drop_trailers(streams);
    let candidates = if dropped.is_empty() {
        streams.to_vec()
    } else {
        dropped
    };
    let mut too_short = 0usize;
    for url in &candidates {
        let seconds = playlist_seconds(url).await;
        if let Some(sec) = seconds {
            if sec < TRAILER_SECONDS {
                too_short += 1;
                continue;
            }
        }
        let alt = candidates
            .iter()
            .filter(|u| *u != url)
            .take(4)
            .cloned()
            .collect();
        return (Some(url.clone()), alt, None);
    }
    if too_short > 0 {
        (None, Vec::new(), Some("trailer_only".to_string()))
    } else {
        (None, Vec::new(), None)
    }
}

pub async fn resolve(provider: &str, item_id: &str) -> Value {
    let Some((_name, referer, template)) = PLAYERS.iter().find(|(n, _, _)| *n == provider) else {
        return json!({"ok": false, "error": "unknown_provider", "reason": provider});
    };
    let page_url = template.replace("{id}", item_id);
    let html = match fetch(&page_url, Some(&format!("{referer}/")), None).await {
        Ok(h) => h,
        Err(e) => {
            return match e.status {
                Some(status) => json!({"ok": false, "error": "upstream_status", "status": status, "url": page_url}),
                None => json!({"ok": false, "error": "upstream", "reason": e.reason(160), "url": page_url}),
            }
        }
    };

    let streams = extract_hls(&html);
    if streams.is_empty() {
        return json!({"ok": false, "error": "no_stream", "url": page_url});
    }

    let (picked, alt, why) = pick_real_stream(&streams).await;
    let Some(picked) = picked else {
        return json!({
            "ok": false,
            "error": why.unwrap_or_else(|| "no_stream".to_string()),
            "reason": "у плеера только трейлер, полного фильма нет",
            "url": page_url,
        });
    };

    let mut selected = vec![picked.clone()];
    selected.extend(alt);
    let alt_tail: Vec<String> = selected.iter().skip(1).take(4).cloned().collect();

    let subs_all = extract_vtt(&html);
    let mut subs: Vec<String> = Vec::new();
    for s in subs_all {
        if !subs.contains(&s) {
            subs.push(s);
        }
        if subs.len() >= 2 {
            break;
        }
    }

    let public_url = if provider == "ashdi" {
        format!("{}{}?u={}", local_base(), "/astream", quote(&selected[0], ""))
    } else {
        selected[0].clone()
    };
    json!({
        "ok": true,
        "provider": provider,
        "url": public_url,
        "upstream": selected[0],
        "alt": alt_tail,
        "subtitles": subs,
        "referer": format!("{referer}/"),
    })
}

fn valid_page_url(page_url: &str) -> bool {
    re(r"^https://[a-z0-9.\-]+/").is_match(page_url)
}

fn append_fields(result: &mut Value, fields: &[(&str, Value)]) {
    if let Some(map) = result.as_object_mut() {
        for (k, v) in fields {
            map.insert((*k).to_string(), v.clone());
        }
    }
}

pub async fn resolve_page(page_url: &str) -> Value {
    if !valid_page_url(page_url) {
        return json!({"ok": false, "error": "bad_request", "reason": "page must be an absolute https URL"});
    }
    let origin = origin_of(page_url);
    let html = match smart_fetch(page_url, Some(&format!("{origin}/"))).await {
        Ok(h) => h,
        Err(e) => {
            return match e.status {
                Some(status) => json!({"ok": false, "error": "upstream_status", "status": status, "url": page_url}),
                None => json!({"ok": false, "error": "upstream", "reason": e.reason(160), "url": page_url}),
            }
        }
    };

    let direct = extract_hls(&html);
    if !direct.is_empty() {
        let alt: Vec<String> = direct.iter().skip(1).take(3).cloned().collect();
        return json!({"ok": true, "source": "page", "page": page_url, "url": direct[0], "alt": alt});
    }

    for (name, pattern) in IFRAME_PATTERNS {
        let Some(caps) = re(pattern).captures(&html) else {
            continue;
        };
        let player_url = caps.get(1).unwrap().as_str().to_string();
        let Some(pid) = re(r"/(?:vid|vod)/(\d+)").captures(&player_url) else {
            continue;
        };
        let id = pid.get(1).unwrap().as_str().to_string();
        let mut result = resolve(name, &id).await;
        if truthy(result.get("ok")) {
            append_fields(
                &mut result,
                &[
                    ("source", json!("iframe")),
                    ("page", json!(page_url)),
                    ("iframe", json!(player_url)),
                ],
            );
        }
        return result;
    }
    json!({"ok": false, "error": "no_player", "page": page_url})
}

pub async fn resolve_any(page_url: &str) -> Value {
    if !valid_page_url(page_url) {
        return json!({"ok": false, "error": "bad_request", "reason": "page must be an absolute https URL"});
    }
    let origin = origin_of(page_url);
    let html = match smart_fetch(page_url, Some(&format!("{origin}/"))).await {
        Ok(h) => h,
        Err(e) => {
            return json!({"ok": false, "error": "upstream", "reason": e.reason(160), "page": page_url})
        }
    };

    let direct = extract_hls(&html);
    if !direct.is_empty() {
        return json!({"ok": true, "source": "page", "page": page_url, "url": direct[0]});
    }

    let mut tried: Vec<String> = Vec::new();
    for (name, pattern) in IFRAME_PATTERNS {
        for caps in re(pattern).captures_iter(&html) {
            let player_url = caps.get(1).unwrap().as_str().to_string();
            let Some(pid) = re(r"/(?:vid|vod)/(\d+)").captures(&player_url) else {
                continue;
            };
            let id = pid.get(1).unwrap().as_str().to_string();
            tried.push(player_url.clone());
            let mut result = resolve(name, &id).await;
            if truthy(result.get("ok")) {
                append_fields(
                    &mut result,
                    &[
                        ("source", json!("iframe")),
                        ("page", json!(page_url)),
                        ("iframe", json!(player_url)),
                    ],
                );
                return result;
            }
        }
    }

    // hdvbua series: the page embeds a season/episode list at /embd/<id>; the
    // player JSON there holds one .m3u8 per episode (e.g. Breaking Bad AMC MVO).
    for caps in re(r#"<iframe[^>]+src="(https://hdvbua\.pro/embd/(\d+))""#).captures_iter(&html) {
        let embed = caps.get(1).unwrap().as_str().to_string();
        tried.push(embed.clone());
        let Ok(list_html) = fetch(&embed, Some("https://hdvbua.pro/"), None).await else {
            continue;
        };
        let streams: Vec<String> = extract_hls(&list_html)
            .into_iter()
            .filter(|u| !is_trailer(u))
            .collect();
        if let Some(first) = streams.first() {
            let subs = extract_vtt(&list_html);
            return json!({
                "ok": true,
                "provider": "hdvbua",
                "url": first,
                "upstream": first,
                "alt": streams.iter().skip(1).take(3).cloned().collect::<Vec<_>>(),
                "subtitles": subs.into_iter().take(2).collect::<Vec<_>>(),
                "referer": "https://hdvbua.pro/",
                "source": "embd",
                "page": page_url,
                "iframe": embed,
            });
        }
    }

    // uakino holds some players in an AJAX playlists.php block.
    for (voice, player_url) in uakino_players(page_url, &html).await {
        let Some(pid) = re(r"/(?:vid|vod)/(\d+)").captures(&player_url) else {
            continue;
        };
        let id = pid.get(1).unwrap().as_str().to_string();
        tried.push(player_url.clone());
        let mut result = resolve("ashdi", &id).await;
        if truthy(result.get("ok")) {
            append_fields(
                &mut result,
                &[
                    ("source", json!("uakino-playlists")),
                    ("page", json!(page_url)),
                    ("iframe", json!(player_url)),
                    ("voice", json!(voice)),
                ],
            );
            return result;
        }
    }

    let tried_tail: Vec<String> = tried.into_iter().take(4).collect();
    json!({"ok": false, "error": "no_player", "page": page_url, "tried": tried_tail})
}

pub fn html_unescape(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#039;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .trim()
        .to_string()
}

/// uakino AJAX playlist block. Python needed a warmed curl_cffi session; here it is a
/// plain HTTP attempt, so on a Cloudflare-protected response this simply yields none.
pub async fn uakino_players(page_url: &str, page_html: &str) -> Vec<(String, String)> {
    let Some(caps) = re(r#"id="pre"[^>]*data-news_id="(\d+)""#).captures(page_html) else {
        return Vec::new();
    };
    let news_id = caps.get(1).unwrap().as_str().to_string();
    let ajax = format!(
        "https://uakino.best/engine/ajax/playlists.php?{}",
        form_urlencode(&[("news_id", &news_id), ("xfield", "playlist")])
    );
    let headers = [
        ("Referer", page_url),
        ("X-Requested-With", "XMLHttpRequest"),
        ("Accept", "application/json, text/javascript, */*; q=0.01"),
    ];
    let raw = match fetch_custom(&ajax, None, None, &headers, TIMEOUT).await {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let Ok(payload) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let inner = text(payload.get("response"));
    let rx = re(r#"data-file="([^"]+)"\s+data-id="[^"]*"\s+data-voice="([^"]*)""#);
    let mut out = Vec::new();
    for caps in rx.captures_iter(&inner) {
        let url = caps.get(1).unwrap().as_str();
        if !url.starts_with("https://") {
            continue;
        }
        let voice_raw = html_unescape(caps.get(2).unwrap().as_str());
        let voice = if voice_raw.is_empty() { "UA".to_string() } else { voice_raw };
        out.push((voice, url.to_string()));
    }
    out
}

// --- search --------------------------------------------------------------------

async fn describe_link(link: &str, referer: &str) -> Option<Value> {
    let page = smart_fetch(link, Some(referer)).await.ok()?;
    let title_rx = re(r"<title>([^<]*)</title>");
    let raw_title = match title_rx.captures(&page) {
        Some(c) => c.get(1).unwrap().as_str().to_string(),
        None => link.to_string(),
    };
    let title = raw_title.trim().to_string();
    let cleaned = re(r"(?i)\s*скачати[^\n]*$").replace(&title, "").to_string();
    let title = truncate_chars(&cleaned, 120);
    let mut player = Value::Null;
    for (name, pat) in IFRAME_PATTERNS {
        if let Some(c) = re(pat).captures(&page) {
            player = json!({"provider": name, "url": c.get(1).unwrap().as_str()});
            break;
        }
    }
    Some(json!({"title": title, "page": link, "player": player}))
}

fn uk_spellings(word: &str) -> Vec<String> {
    let pairs = [("и", "і"), ("ы", "и"), ("э", "е"), ("ё", "йо"), ("ъ", "")];
    let mut out = Vec::new();
    for (ru, uk) in pairs {
        if word.contains(ru) {
            out.push(word.replace(ru, uk));
        }
    }
    out
}

fn query_tokens(query: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    for word in re(r"\W+").split(&query.to_lowercase()) {
        if word.chars().count() > 2 {
            tokens.push(word.to_string());
            tokens.extend(uk_spellings(word));
        }
    }
    tokens
}

fn only_relevant(items: Vec<Value>, query: &str) -> Vec<Value> {
    let tokens = query_tokens(query);
    if tokens.is_empty() {
        return items;
    }
    items
        .into_iter()
        .filter(|item| {
            let title = text(item.get("title")).to_lowercase();
            let page = text(item.get("page")).to_lowercase();
            tokens.iter().any(|t| title.contains(t) || page.contains(t))
        })
        .collect()
}

async fn describe_links(origin: &str, links: &[String], query: &str, provider: &str) -> Value {
    let referer = format!("{origin}/");
    let described = join_all(links.iter().map(|l| describe_link(l, &referer))).await;
    let items: Vec<Value> = described.into_iter().flatten().collect();
    let items = only_relevant(items, query);
    json!({"ok": true, "provider": provider, "query": query, "count": items.len(), "items": items})
}

fn dedupe_links(html: &str, pattern: &str) -> Vec<String> {
    let rx = re(pattern);
    let mut out: Vec<String> = Vec::new();
    for caps in rx.captures_iter(html) {
        let Some(m) = caps.get(1) else { continue };
        let s = m.as_str().to_string();
        if !out.contains(&s) {
            out.push(s);
        }
        if out.len() >= MAX_ITEMS {
            break;
        }
    }
    out
}

async fn uakino_search(origin: &str, pattern: &str, query: &str) -> Value {
    let base = format!("{origin}/ua/");
    let browser = [
        ("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
        ("Accept-Language", "ru-RU,ru;q=0.9,uk;q=0.8,en;q=0.7"),
    ];
    if let Err(e) = fetch_custom(&base, None, None, &browser, SEARCH_TIMEOUT).await {
        return json!({"ok": false, "error": "upstream", "reason": e.reason(160)});
    }
    let body = form_urlencode(&[("do", "search"), ("subaction", "search"), ("story", query)]);
    let post_headers = [
        ("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
        ("Accept-Language", "ru-RU,ru;q=0.9,uk;q=0.8,en;q=0.7"),
        ("Referer", base.as_str()),
        ("Origin", origin),
    ];
    let text_body = match fetch_custom(&base, None, Some(&body), &post_headers, SEARCH_TIMEOUT).await {
        Ok(t) => t,
        Err(e) => {
            if let Some(status) = e.status {
                return json!({"ok": false, "error": "upstream_status", "status": status});
            }
            return json!({"ok": false, "error": "upstream", "reason": e.reason(160)});
        }
    };
    let links = dedupe_links(&text_body, pattern);
    describe_links(origin, &links, query, "uakino").await
}

async fn catalog_search(origin: &str, pattern: &str, query: &str, sections: &[&str]) -> Value {
    let mut links: Vec<String> = Vec::new();
    let rx = re(pattern);
    for section in sections {
        let Ok(html) = smart_fetch(&format!("{origin}/{section}/"), Some(&format!("{origin}/"))).await else {
            continue;
        };
        for caps in rx.captures_iter(&html) {
            let found = caps.get(1).unwrap().as_str();
            let link = if found.starts_with("http") {
                found.to_string()
            } else {
                format!("{origin}{found}")
            };
            if !links.contains(&link) {
                links.push(link);
            }
        }
    }
    if links.is_empty() {
        return json!({"ok": false, "error": "no_catalog", "provider": "kinoukr"});
    }
    let needle = query.trim().to_lowercase();
    let filtered: Vec<String> = links
        .into_iter()
        .filter(|l| !needle.is_empty() && l.to_lowercase().contains(&needle))
        .collect();
    if filtered.is_empty() {
        return json!({"ok": true, "provider": "kinoukr", "query": query, "count": 0, "items": []});
    }
    let take: Vec<String> = filtered.into_iter().take(MAX_ITEMS).collect();
    describe_links(origin, &take, query, "kinoukr").await
}

fn title_relevant(title: &str, query: &str) -> bool {
    let tokens = query_tokens(query);
    if tokens.is_empty() {
        return true;
    }
    let low = title.to_lowercase();
    tokens.iter().any(|t| low.contains(t.as_str()))
}

async fn search_once(provider: &str, origin: &str, pattern: &str, query: &str) -> Value {
    if provider == "uakino" {
        return uakino_search(origin, pattern, query).await;
    }
    if provider == "kinoukr" {
        return catalog_search(origin, pattern, query, &["content", "films"]).await;
    }
    let body = form_urlencode(&[("do", "search"), ("subaction", "search"), ("story", query)]);
    let html = match fetch(&format!("{origin}/index.php?do=search"), Some(&format!("{origin}/")), Some(&body)).await {
        Ok(h) => h,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": e.reason(160)}),
    };
    let links = dedupe_links(&html, pattern);
    let referer = format!("{origin}/");
    let described = join_all(links.iter().map(|l| describe_link(l, &referer))).await;
    let items: Vec<Value> = described.into_iter().flatten().collect();
    let items = only_relevant(items, query);
    json!({"ok": true, "provider": provider, "query": query, "count": items.len(), "items": items})
}

pub async fn search(provider: &str, query: &str) -> Value {
    let Some((origin, pattern)) = search_spec(provider) else {
        return json!({"ok": false, "error": "unknown_provider", "reason": provider});
    };
    let base = search_once(provider, origin, pattern, query).await;
    let base_items = item_list(&base);
    let already_relevant = base_items
        .iter()
        .any(|it| title_relevant(&text_or(it.get("title"), ""), query));
    if already_relevant || base_items.is_empty() && !truthy(base.get("ok")) {
        return base;
    }
    if base_items.is_empty() && query_tokens(query).is_empty() {
        return base;
    }
    // Ukrainian catalogues miss Russian spellings ("Гарри Поттер" vs "Гаррі Поттер"):
    // retry with the letter-swap transliteration, then a real translation.
    let mut items = base_items;
    let mut alternates: Vec<String> = Vec::new();
    let swap = to_ukrainian(query);
    if swap.to_lowercase() != query.to_lowercase() {
        alternates.push(swap);
    }
    if items.is_empty() {
        if let Some(t) = translate_uk(query).await {
            if t.to_lowercase() != query.to_lowercase() && !alternates.iter().any(|a| a.to_lowercase() == t.to_lowercase()) {
                alternates.push(t);
            }
        }
    }
    for alt in alternates {
        let res = search_once(provider, origin, pattern, &alt).await;
        if !truthy(res.get("ok")) {
            continue;
        }
        for it in item_list(&res) {
            let page = text_or(it.get("page"), "");
            if !page.is_empty() && !items.iter().any(|e| text_or(e.get("page"), "") == page) {
                items.push(it);
            }
        }
        if items.iter().any(|it| title_relevant(&text_or(it.get("title"), ""), query)) {
            break;
        }
    }
    if items.is_empty() {
        return base;
    }
    json!({"ok": true, "provider": provider, "query": query, "count": items.len(), "items": items})
}

// --- aggregated search ---------------------------------------------------------

static UA_SEARCH_CACHE: LazyLock<Cache<Value>> = LazyLock::new(Cache::new);

/// Python `_to_ukrainian`: one-pass letter transliteration plus a few word swaps.
pub fn to_ukrainian(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        let low = ch.to_lowercase().next().unwrap_or(ch);
        match low {
            'и' => out.push(if ch.is_uppercase() { 'І' } else { 'і' }),
            'ы' => out.push(if ch.is_uppercase() { 'И' } else { 'и' }),
            'э' => out.push(if ch.is_uppercase() { 'Е' } else { 'е' }),
            'ъ' => {}
            'ё' => out.push_str(if ch.is_uppercase() { "ЙО" } else { "йо" }),
            _ => out.push(ch),
        }
    }
    for (ru, uk) in [("Побег", "Втеча"), ("побег", "втеча"), ("Из ", "Із "), ("из ", "із ")] {
        out = out.replace(ru, uk);
    }
    out
}

/// Python `_translate_uk`: free MyMemory API, None on any failure.
async fn translate_uk(text: &str) -> Option<String> {
    let url = format!(
        "https://api.mymemory.translated.net/get?q={}&langpair=ru|uk",
        quote(text, "/")
    );
    let raw = fetch(&url, None, None).await.ok()?;
    let payload: Value = serde_json::from_str(&raw).ok()?;
    let translated = crate::util::text(payload.get("responseData").and_then(|v| v.get("translatedText")));
    let trimmed = translated.trim();
    let stripped = re(r"^[XХ]\s*[-–—]\s*").replace(trimmed, "").to_string();
    let out = stripped
        .trim_matches(|c: char| " .,;:!?\"'«»".contains(c))
        .trim()
        .to_string();
    if out.is_empty() || out.to_lowercase() == text.to_lowercase() {
        return None;
    }
    if out.chars().count() > 120 {
        return None;
    }
    Some(out)
}

async fn run_searches(wanted: &[String], query: &str) -> Vec<(String, Value)> {
    join_all(wanted.iter().map(|p| {
        let p = p.clone();
        let q = query.to_string();
        async move {
            let res = search(&p, &q).await;
            (p, res)
        }
    }))
    .await
}

fn item_list(res: &Value) -> Vec<Value> {
    res.get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn has_items(res: &Value) -> bool {
    truthy(res.get("ok")) && truthy(res.get("items"))
}

pub async fn search_all(query: &str, providers: Option<&[String]>) -> Value {
    let wanted: Vec<String> = match providers {
        Some(p) if !p.is_empty() => p.to_vec(),
        _ => SEARCH_ORDER.iter().map(|s| s.to_string()).collect(),
    };
    let providers_key = match providers {
        Some(p) if !p.is_empty() => {
            let mut sorted = p.to_vec();
            sorted.sort();
            sorted.join(",")
        }
        _ => String::new(),
    };
    let cache_key = format!("{}\x1f{}", query.trim().to_lowercase(), providers_key);
    if let Some(hit) = UA_SEARCH_CACHE.get_fresh(&cache_key, Duration::from_secs(120)) {
        return hit;
    }

    let mut results = run_searches(&wanted, query).await;
    if !results.iter().any(|(_, r)| has_items(r)) {
        let mut alternates: Vec<String> = Vec::new();
        if let Some(t) = translate_uk(query).await {
            if !t.is_empty() {
                alternates.push(t);
            }
        }
        let translit = to_ukrainian(query);
        if !translit.is_empty() {
            alternates.push(translit);
        }
        for alt in alternates {
            if alt.to_lowercase() == query.to_lowercase() {
                continue;
            }
            let attempt = run_searches(&wanted, &alt).await;
            if attempt.iter().any(|(_, r)| has_items(r)) {
                results = attempt;
                break;
            }
        }
    }

    let mut merged: Vec<Value> = Vec::new();
    let mut seen_pages: HashSet<String> = HashSet::new();
    let mut errors: Vec<Value> = Vec::new();
    for (name, res) in &results {
        if !truthy(res.get("ok")) {
            errors.push(json!({
                "provider": name,
                "error": res.get("error").cloned().unwrap_or(Value::Null),
                "reason": res.get("reason").cloned().unwrap_or(Value::Null),
            }));
            continue;
        }
        for item in item_list(res) {
            let page = text_or(item.get("page"), "");
            if page.is_empty() || seen_pages.contains(&page) {
                continue;
            }
            seen_pages.insert(page.clone());
            let player = item.get("player").cloned().unwrap_or(Value::Null);
            let player_provider = if truthy(Some(&player)) {
                player.get("provider").cloned().unwrap_or(Value::Null)
            } else {
                Value::Null
            };
            merged.push(json!({
                "title": text_or(item.get("title"), &page),
                "page": page,
                "catalog": name,
                "player": player_provider,
            }));
        }
    }

    // Round-robin interleave per catalog, in first-seen catalog order.
    let mut bucket_order: Vec<String> = Vec::new();
    let mut buckets: HashMap<String, VecDeque<Value>> = HashMap::new();
    for entry in merged {
        let cat = text(entry.get("catalog"));
        if !buckets.contains_key(&cat) {
            bucket_order.push(cat.clone());
        }
        buckets.entry(cat).or_default().push_back(entry);
    }
    let mut interleaved: Vec<Value> = Vec::new();
    loop {
        let mut progressed = false;
        for name in &bucket_order {
            if let Some(bucket) = buckets.get_mut(name) {
                if let Some(entry) = bucket.pop_front() {
                    interleaved.push(entry);
                    progressed = true;
                }
            }
        }
        if !progressed {
            break;
        }
    }

    let words: Vec<String> = re(r"\W+")
        .split(&query.to_lowercase())
        .filter(|w| w.chars().count() > 2)
        .map(|w| w.to_string())
        .collect();
    let relevance = |entry: &Value| -> i64 {
        let title = text(entry.get("title")).to_lowercase();
        let mut score: i64 = words.iter().filter(|w| title.contains(w.as_str())).count() as i64;
        if !words.is_empty() {
            let head: String = title.chars().take(60).collect();
            if words.iter().all(|w| head.contains(w.as_str())) {
                score += 2;
            }
        }
        score
    };
    interleaved.sort_by(|a, b| relevance(b).cmp(&relevance(a)));

    let count = interleaved.len();
    // Aggregate fan-out needs a larger window than one site's page: with a
    // single shared MAX_ITEMS=8 cap, round-robin interleaving dropped exact
    // originals (e.g. «Матриця 1999») that sat at position 9+ behind sequels
    // and spin-offs. The engine qualifies and resolves up to 8 per provider.
    let items: Vec<Value> = interleaved.into_iter().take(24).collect();
    let result = json!({
        "ok": true,
        "query": query,
        "count": count,
        "items": items,
        "errors": errors,
    });
    UA_SEARCH_CACHE.put(cache_key, result.clone());
    result
}

// --- Dailymotion API -----------------------------------------------------------

pub async fn dm_search(query: &str) -> Value {
    let api = format!(
        "https://api.dailymotion.com/videos?search={}&limit=8&fields=id,title,duration,thumbnail_480_url,url,owner",
        quote(query, "/")
    );
    let raw = match fetch(&api, Some(DM_REFERER), None).await {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": e.reason(160)}),
    };
    let payload: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": truncate_chars(&e.to_string(), 160)}),
    };
    let mut items = Vec::new();
    if let Some(list) = payload.get("list").and_then(Value::as_array) {
        for v in list {
            let Some(vid) = v.get("id").filter(|id| truthy(Some(id))) else {
                continue;
            };
            let vid_s = py_str(vid);
            let duration = v.get("duration").filter(|d| truthy(Some(d))).cloned().unwrap_or(json!(0));
            let dur_num = duration.as_f64().unwrap_or(0.0);
            if dur_num < MIN_TITLE_SECONDS {
                continue;
            }
            let page = text_or(v.get("url"), &format!("https://www.dailymotion.com/video/{vid_s}"));
            items.push(json!({
                "title": text_or(v.get("title"), &vid_s),
                "id": vid_s,
                "duration": duration,
                "poster": v.get("thumbnail_480_url").cloned().unwrap_or(Value::Null),
                "page": page,
            }));
        }
    }
    json!({"ok": true, "provider": "dailymotion", "query": query, "count": items.len(), "items": items})
}

pub async fn dm_refresh_token(url: &str) -> Option<String> {
    let caps = re(r"/video/([a-zA-Z0-9]{4,20})\.m3u8").captures(url)?;
    let video_id = caps.get(1).unwrap().as_str();
    let meta = format!("https://www.dailymotion.com/player/metadata/video/{video_id}");
    let raw = fetch(&meta, Some(DM_REFERER), None).await.ok()?;
    let payload: Value = serde_json::from_str(&raw).ok()?;
    for q in payload
        .get("qualities")
        .and_then(|v| v.get("auto"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(u) = q.get("url").filter(|u| truthy(Some(u))) {
            return Some(py_str(u));
        }
    }
    None
}

pub async fn dm_resolve(video_id: &str) -> Value {
    let video_id = video_id.trim();
    if !re(r"^[a-zA-Z0-9]{4,20}$").is_match(video_id) {
        return json!({"ok": false, "error": "bad_request", "reason": "bad dailymotion id"});
    }
    let url = format!("https://www.dailymotion.com/player/metadata/video/{video_id}");
    let raw = match fetch(&url, Some(DM_REFERER), None).await {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": e.reason(160)}),
    };
    let payload: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "error": "upstream", "reason": truncate_chars(&e.to_string(), 160)}),
    };
    let auto: Vec<Value> = payload
        .get("qualities")
        .and_then(|q| q.get("auto"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let some_stream = auto
        .iter()
        .find_map(|q| q.get("url").filter(|u| truthy(Some(u))).map(py_str));
    let Some(stream) = some_stream else {
        return json!({"ok": false, "error": "no_stream", "id": video_id});
    };
    let alts: Vec<String> = auto
        .iter()
        .skip(1)
        .take(3)
        .filter_map(|q| q.get("url").filter(|u| truthy(Some(u))).map(py_str))
        .collect();
    let proxied = format!("{}{}?u={}", local_base(), DMSTREAM_PATH, quote(&stream, ""));

    let mut primed = false;
    let mut attempt_url = stream.clone();
    for _ in 0..4 {
        let (status, _headers, _body) = dm_stream(&attempt_url, None).await;
        if status == 200 {
            primed = true;
            break;
        }
        let Some(refreshed) = dm_refresh_token(&attempt_url).await else {
            break;
        };
        if refreshed == attempt_url {
            break;
        }
        attempt_url = refreshed;
    }

    json!({
        "ok": true,
        "provider": "dailymotion",
        "id": video_id,
        "url": proxied,
        "upstream": stream,
        "alt": alts,
        "title": payload.get("title").cloned().unwrap_or(Value::Null),
        "duration": payload.get("duration").cloned().unwrap_or(Value::Null),
        "primed": primed,
        "via": "local-proxy",
    })
}

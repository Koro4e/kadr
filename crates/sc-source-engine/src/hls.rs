//! HLS playlist parsing / rewriting for the local proxy (§7, §5.2, §6.1).
//!
//! `rewrite_hls` turns a fetched master/media playlist into one whose URIs
//! (variant playlists, segments, `EXT-X-MEDIA`, `EXT-X-MAP`,
//! `EXT-X-I-FRAME-STREAM-INF` URIs and AES-128 `EXT-X-KEY` URIs) point back at
//! the local proxy through the caller's `map` callback. `EXT-X-KEY` /
//! `EXT-X-SESSION-KEY` may only be `METHOD=NONE` or `METHOD=AES-128` (open
//! encryption); everything else (SAMPLE-AES*, unknown) is refused as
//! `policy_violation` — DRM is never proxied. The pure function does not do
//! network I/O and is covered by unit tests.

use url::Url;

use crate::models::VariantInfo;
use crate::policy::PolicyError;

/// Max playlist size accepted by the proxy/prober (4 MiB).
pub const MAX_PLAYLIST_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MapKind {
    /// A child playlist (variant) referenced from a master playlist.
    Playlist,
    /// A media segment.
    Segment,
    /// An initialization segment (`EXT-X-MAP`).
    InitSegment,
    /// An AES-128 key URI (`EXT-X-KEY` URI=...).
    Key,
    /// A rendition playlist (`EXT-X-MEDIA` URI=..., `EXT-X-I-FRAME-STREAM-INF`).
    Rendition,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HlsRewrite {
    pub text: String,
    /// True if any `EXT-X-STREAM-INF` was present.
    pub is_master: bool,
    /// Media playlist without `ENDLIST` and not `VOD` (live / EVENT).
    pub is_live: bool,
    /// Variants parsed from `EXT-X-STREAM-INF` (master playlists only).
    pub variants: Vec<VariantInfo>,
    /// True when at least one AES-128 `EXT-X-KEY` was seen.
    pub aes128: bool,
    /// Number of URI references rewritten.
    pub rewritten: usize,
}

impl HlsRewrite {
    /// Cache TTL for the rewritten playlist: live playlists change every
    /// segment, VOD/master playlists are stable for a short while.
    pub fn ttl_secs(&self) -> u64 {
        if self.is_live || self.is_master {
            1
        } else {
            30
        }
    }
}

/// Does a body look like an HLS playlist? (Used for content-type sniffing
/// when an upstream serves `.m3u8` as text/plain or octet-stream.)
pub fn looks_like_playlist(text: &str) -> bool {
    text.trim_start().starts_with("#EXTM3U")
}

/// Split an attribute list `A=1,B="x,y",C=0x1` into (name, raw_value).
fn split_attributes(list: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let bytes = list.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i] == b',' || bytes[i] == b' ') {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && bytes[i] != b'=' && bytes[i] != b',' {
            i += 1;
        }
        let name = list[start..i].trim().to_string();
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1; // skip '='
        let val_start = i;
        if i < bytes.len() && bytes[i] == b'"' {
            i += 1;
            while i < bytes.len() && bytes[i] != b'"' {
                i += 1;
            }
            if i < bytes.len() {
                i += 1; // closing quote
            }
            out.push((name, list[val_start..i].to_string()));
        } else {
            while i < bytes.len() && bytes[i] != b',' {
                i += 1;
            }
            out.push((name, list[val_start..i].trim().to_string()));
        }
    }
    out
}

fn unquote(v: &str) -> &str {
    v.strip_prefix('"').map(|s| s.strip_suffix('"').unwrap_or(s)).unwrap_or(v)
}

fn attr_value<'a>(attrs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    attrs.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

/// Replace the value of `URI="..."` in an attribute tag line, keeping the
/// rest of the tag byte-for-byte. Returns `None` when there is no URI attr.
fn replace_uri_attr(line: &str, attrs: &[(String, String)], new_uri: &str) -> Option<String> {
    // Find the raw token `URI="` at an attribute boundary (preceded by ':' or ',').
    let bytes = line.as_bytes();
    let mut i = 0;
    while i + 5 <= bytes.len() {
        let boundary = i == 0 || bytes[i - 1] == b':' || bytes[i - 1] == b',';
        if boundary && line[i..i + 5].eq_ignore_ascii_case("URI=\"") {
            // Replace the *contents* of the quoted attribute: keep everything
            // up to and including the opening quote (`line[..i + 5]`), emit the
            // new URI, re-emit the closing quote and then the untouched tail.
            // A trailing attribute list like `,BYTERANGE="719@0"` therefore
            // stays a separate quoted attribute instead of being glued to the
            // URI (which previously leaked `p=pluginId,BYTERANGE="…"` into the
            // proxy query and caused 403 host_not_allowed / fragLoadError).
            let start = i + 5;
            let mut end = start;
            while end < bytes.len() && bytes[end] != b'"' {
                end += 1;
            }
            if end < bytes.len() {
                let mut out = String::with_capacity(line.len() + new_uri.len());
                out.push_str(&line[..start]);
                out.push_str(new_uri);
                out.push('"');
                out.push_str(&line[end + 1..]);
                return Some(out);
            }
        }
        i += 1;
    }
    let _ = attrs;
    None
}

/// Resolve a URI reference against the playlist's final URL and apply the
/// mapper (which validates the target and returns the proxied URL).
fn map_uri(
    raw: &str,
    base: &Url,
    kind: MapKind,
    map: &mut dyn FnMut(&Url, MapKind) -> Result<String, PolicyError>,
) -> Result<String, PolicyError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(PolicyError::policy("empty URI in playlist"));
    }
    let joined = base.join(raw).map_err(|_| PolicyError::policy("malformed URI in playlist"))?;
    if !matches!(joined.scheme(), "http" | "https") {
        return Err(PolicyError::policy(format!(
            "playlist URI scheme '{}' is not allowed",
            joined.scheme()
        )));
    }
    map(&joined, kind)
}

/// Parse `EXT-X-STREAM-INF` attributes into a [`VariantInfo`].
pub fn parse_stream_inf(attrs: &[(String, String)]) -> VariantInfo {
    let mut v = VariantInfo::default();
    if let Some(b) = attr_value(attrs, "BANDWIDTH").and_then(|s| s.parse::<u32>().ok()) {
        v.bandwidth = b;
    }
    if let Some(res) = attr_value(attrs, "RESOLUTION") {
        if let Some((w, h)) = res.split_once('x').or_else(|| res.split_once('X')) {
            v.width = w.trim().parse().unwrap_or(0);
            v.height = h.trim().parse().unwrap_or(0);
        }
    }
    if let Some(codecs) = attr_value(attrs, "CODECS") {
        v.codecs = unquote(codecs).to_string();
    }
    if let Some(fr) = attr_value(attrs, "FRAME-RATE").and_then(|s| s.parse::<f32>().ok()) {
        v.frame_rate = Some(fr);
    }
    v
}

/// Check an `EXT-X-KEY` / `EXT-X-SESSION-KEY` tag. Returns the URI to rewrite
/// when AES-128 with URI. Unknown / sample-AES methods are policy violations.
fn check_key_tag(attrs: &[(String, String)]) -> Result<Option<String>, PolicyError> {
    let method = attr_value(attrs, "METHOD").map(unquote).unwrap_or("");
    match method.to_ascii_uppercase().as_str() {
        "NONE" => Ok(None),
        "AES-128" => {
            let uri = attr_value(attrs, "URI").map(unquote).unwrap_or("");
            if uri.is_empty() {
                return Err(PolicyError::policy("AES-128 EXT-X-KEY without URI"));
            }
            Ok(Some(uri.to_string()))
        }
        other => Err(PolicyError::policy(format!(
            "unsupported HLS encryption METHOD={}: only NONE and AES-128 are allowed (DRM is not proxied)",
            if other.is_empty() { "<missing>" } else { other }
        ))),
    }
}

/// Rewrite every URI in an HLS playlist through `map`.
pub fn rewrite_hls(
    input: &str,
    base: &Url,
    map: &mut dyn FnMut(&Url, MapKind) -> Result<String, PolicyError>,
) -> Result<HlsRewrite, PolicyError> {
    let input = input.trim_start_matches('\u{feff}');
    if !looks_like_playlist(input) {
        return Err(PolicyError::policy("not an HLS playlist (missing #EXTM3U)"));
    }
    if input.len() > MAX_PLAYLIST_BYTES {
        return Err(PolicyError::policy("playlist exceeds size limit"));
    }
    let mut out = String::with_capacity(input.len() * 2);
    let mut is_master = false;
    let mut is_live = true;
    let mut variants = Vec::new();
    let mut aes128 = false;
    let mut rewritten = 0usize;
    let mut expect_uri_kind: Option<MapKind> = None;
    let mut ended = false;

    for raw_line in input.lines() {
        let line = raw_line.trim_end_matches('\r');
        let trimmed = line.trim();
        if trimmed.is_empty() {
            out.push('\n');
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix('#') {
            let (tag, attrs_str) = match rest.find(':') {
                Some(pos) => (&rest[..pos], &rest[pos + 1..]),
                None => (rest, ""),
            };
            match tag {
                "EXT-X-STREAM-INF" => {
                    is_master = true;
                    let attrs = split_attributes(attrs_str);
                    let info = parse_stream_inf(&attrs);
                    variants.push(info);
                    expect_uri_kind = Some(MapKind::Playlist);
                    out.push_str(line);
                    out.push('\n');
                }
                "EXT-X-MEDIA" | "EXT-X-I-FRAME-STREAM-INF" => {
                    let attrs = split_attributes(attrs_str);
                    if let Some(uri) = attr_value(&attrs, "URI").map(unquote) {
                        let kind = if tag == "EXT-X-MEDIA" { MapKind::Rendition } else { MapKind::Playlist };
                        let mapped = map_uri(uri, base, kind, map)?;
                        rewritten += 1;
                        match replace_uri_attr(line, &attrs, &mapped) {
                            Some(newline) => out.push_str(&newline),
                            None => out.push_str(line),
                        }
                        out.push('\n');
                        continue;
                    }
                    out.push_str(line);
                    out.push('\n');
                }
                "EXT-X-MAP" => {
                    let attrs = split_attributes(attrs_str);
                    let uri = attr_value(&attrs, "URI").map(unquote).unwrap_or("");
                    if uri.is_empty() {
                        return Err(PolicyError::policy("EXT-X-MAP without URI"));
                    }
                    let mapped = map_uri(uri, base, MapKind::InitSegment, map)?;
                    rewritten += 1;
                    match replace_uri_attr(line, &attrs, &mapped) {
                        Some(newline) => out.push_str(&newline),
                        None => out.push_str(line),
                    }
                    out.push('\n');
                }
                "EXT-X-KEY" | "EXT-X-SESSION-KEY" => {
                    let attrs = split_attributes(attrs_str);
                    match check_key_tag(&attrs)? {
                        Some(uri) => {
                            aes128 = true;
                            let mapped = map_uri(&uri, base, MapKind::Key, map)?;
                            rewritten += 1;
                            // Do not forward a KEYFORMAT hint for open AES-128.
                            match replace_uri_attr(line, &attrs, &mapped) {
                                Some(newline) => out.push_str(&newline),
                                None => out.push_str(line),
                            }
                            out.push('\n');
                        }
                        None => {
                            out.push_str(line);
                            out.push('\n');
                        }
                    }
                }
                "EXT-X-PLAYLIST-TYPE" => {
                    if attrs_str.trim().eq_ignore_ascii_case("VOD") {
                        is_live = false;
                    }
                    out.push_str(line);
                    out.push('\n');
                }
                "EXT-X-ENDLIST" => {
                    ended = true;
                    out.push_str(line);
                    out.push('\n');
                }
                other => {
                    // Any other tag that carries a URI attribute we do not
                    // understand (e.g. EXT-X-PRELOAD-HINT, EXT-X-RENDITION-REPORT,
                    // EXT-X-CONTENT-STEERING) is dropped so that no absolute
                    // third-party URL leaks to the player and nothing bypasses
                    // the proxy. Plain information tags pass through.
                    // Any tag carrying a URI attribute (URI=, SERVER-URI=, ...)
                    // is dropped unless it was handled above.
                    let carries_uri = split_attributes(attrs_str)
                        .iter()
                        .any(|(k, _)| k.to_ascii_uppercase().ends_with("URI"));
                    let _ = other;
                    if !carries_uri {
                        out.push_str(line);
                        out.push('\n');
                    }
                }
            }
            continue;
        }
        // URI line.
        let kind = expect_uri_kind.take().unwrap_or(MapKind::Segment);
        let mapped = map_uri(trimmed, base, kind, map)?;
        rewritten += 1;
        out.push_str(&mapped);
        out.push('\n');
    }
    if is_master {
        // A master playlist is not "live" itself; live flag is only meaningful
        // for media playlists (variants without ENDLIST).
        is_live = false;
    } else {
        is_live = !(ended || !is_live);
    }
    Ok(HlsRewrite {
        text: out,
        is_master,
        is_live,
        variants,
        aes128,
        rewritten,
    })
}

/// Parse only the variant list from a master playlist without rewriting.
pub fn parse_variants(input: &str) -> Vec<VariantInfo> {
    let mut out = Vec::new();
    for raw_line in input.lines() {
        let line = raw_line.trim();
        if let Some(rest) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            out.push(parse_stream_inf(&split_attributes(rest)));
        }
    }
    out
}

/// Does the playlist (text) contain any `#EXT-X-ENDLIST` or VOD type?
pub fn media_is_vod(input: &str) -> bool {
    input.lines().any(|l| l.trim() == "#EXT-X-ENDLIST" || l.trim().eq_ignore_ascii_case("#EXT-X-PLAYLIST-TYPE:VOD"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn fake_map<'a>(seen: &'a RefCell<Vec<String>>) -> impl FnMut(&Url, MapKind) -> Result<String, PolicyError> + 'a {
        move |u: &Url, kind: MapKind| {
            let raw = u.as_str().to_string();
            seen.borrow_mut().push(format!("{kind:?}|{raw}"));
            if !matches!(u.host_str(), Some("cdn.example.org") | Some("origin.example.org") | Some("keys.example.org") | Some("devstreaming-cdn.apple.com")) {
                return Err(PolicyError::host(format!("host not allowed: {u}")));
            }
            Ok(format!("/api/proxy?u={}&kind={kind:?}", urlencoding(u.as_str())))
        }
    }

    fn urlencoding(s: &str) -> String {
        percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string()
    }

    const MASTER: &str = "#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aac\",NAME=\"English\",LANGUAGE=\"en\",DEFAULT=YES,URI=\"audio/en.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS=\"avc1.4d401e,mp4a.40.2\",FRAME-RATE=29.97\n360p/index.m3u8\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,RESOLUTION=640x360,URI=\"iframe/360.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS=\"avc1.640028,mp4a.40.2\"\nhttps://cdn.example.org/1080p/index.m3u8?token=SIG\n";

    #[test]
    fn master_playlist_rewrites_variants_media_and_iframe() {
        let base = Url::parse("https://origin.example.org/vod/master.m3u8").unwrap();
        let seen = RefCell::new(Vec::new());
        let mut map = fake_map(&seen);
        let r = rewrite_hls(MASTER, &base, &mut map).unwrap();
        assert!(r.is_master);
        assert!(!r.is_live);
        assert_eq!(r.rewritten, 4);
        assert_eq!(r.variants.len(), 2);
        assert_eq!(r.variants[0].bandwidth, 800_000);
        assert_eq!((r.variants[0].width, r.variants[0].height), (640, 360));
        assert_eq!(r.variants[0].codecs, "avc1.4d401e,mp4a.40.2");
        assert_eq!(r.variants[0].frame_rate, Some(29.97));
        assert_eq!((r.variants[1].width, r.variants[1].height), (1920, 1080));
        // No original absolute/relative URI remains in the rewritten text.
        assert!(!r.text.contains("360p/index.m3u8"));
        assert!(!r.text.contains("https://cdn.example.org"));
        assert!(!r.text.contains("audio/en.m3u8"));
        assert!(r.text.contains("#EXT-X-MEDIA:TYPE=AUDIO"));
        assert!(r.text.contains("NAME=\"English\""));
        assert!(r.text.contains(&format!("/api/proxy?u={}&kind=Rendition", urlencoding("https://origin.example.org/vod/audio/en.m3u8"))));
        assert!(r.text.contains(&format!("/api/proxy?u={}&kind=Playlist", urlencoding("https://cdn.example.org/1080p/index.m3u8?token=SIG"))));
        let seen = seen.borrow();
        assert!(seen[0].starts_with("Rendition|https://origin.example.org/vod/audio/en.m3u8"));
        assert!(seen[1].starts_with("Playlist|https://origin.example.org/vod/360p/index.m3u8"));
        assert!(seen[2].starts_with("Playlist|https://origin.example.org/vod/iframe/360.m3u8"));
        assert!(seen[3].starts_with("Playlist|https://cdn.example.org/1080p/index.m3u8?token=SIG"));
    }

    #[test]
    fn media_playlist_rewrites_segments_map_and_aes128_key() {
        let pl = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:6\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI=\"https://keys.example.org/k?id=1\",IV=0x00000000000000000000000000000001\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:6.0,\nseg-000.ts\n#EXTINF:6.0,\nsegments/seg-001.ts?x=1\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:6.0,\n/abs/seg-002.ts\n#EXT-X-ENDLIST\n";
        let base = Url::parse("https://origin.example.org/vod/720p/index.m3u8").unwrap();
        let seen = RefCell::new(Vec::new());
        let mut map = fake_map(&seen);
        let r = rewrite_hls(pl, &base, &mut map).unwrap();
        assert!(!r.is_master);
        assert!(!r.is_live, "VOD with ENDLIST");
        assert!(r.aes128);
        assert_eq!(r.rewritten, 5, "key + map + 3 segments");
        assert!(r.text.contains("METHOD=AES-128"));
        assert!(r.text.contains("IV=0x00000000000000000000000000000001"));
        assert!(r.text.contains("METHOD=NONE"));
        let enc = urlencoding;
        assert!(r.text.contains(&format!("/api/proxy?u={}&kind=Key", enc("https://keys.example.org/k?id=1"))));
        assert!(r.text.contains(&format!("/api/proxy?u={}&kind=InitSegment", enc("https://origin.example.org/vod/720p/init.mp4"))));
        assert!(r.text.contains(&format!("/api/proxy?u={}&kind=Segment", enc("https://origin.example.org/vod/720p/seg-000.ts"))));
        assert!(r.text.contains(&format!("/api/proxy?u={}&kind=Segment", enc("https://origin.example.org/vod/720p/segments/seg-001.ts?x=1"))));
        assert!(r.text.contains(&format!("/api/proxy?u={}&kind=Segment", enc("https://origin.example.org/abs/seg-002.ts"))));
        assert!(!r.text.contains("\nseg-000.ts"), "no raw segment URIs left");
        let seen = seen.borrow();
        assert!(seen[0].starts_with("Key|https://keys.example.org/k?id=1"));
        assert!(seen[1].starts_with("InitSegment|https://origin.example.org/vod/720p/init.mp4"));
        assert!(seen[2].starts_with("Segment|https://origin.example.org/vod/720p/seg-000.ts"));
        assert_eq!(r.ttl_secs(), 30);
    }

    #[test]
    fn live_playlist_is_detected_by_missing_endlist() {
        let pl = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:10\n#EXTINF:4.0,\nseg10.ts\n#EXTINF:4.0,\nseg11.ts\n";
        let base = Url::parse("https://origin.example.org/live/chunklist.m3u8").unwrap();
        let seen = RefCell::new(Vec::new());
        let mut map = fake_map(&seen);
        let r = rewrite_hls(pl, &base, &mut map).unwrap();
        assert!(r.is_live);
        assert_eq!(r.ttl_secs(), 1);
        assert_eq!(r.rewritten, 2);
    }

    #[test]
    fn drm_and_sample_aes_and_unknown_key_methods_are_policy_violations() {
        let base = Url::parse("https://origin.example.org/vod/x.m3u8").unwrap();
        for key in [
            "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://key\"",
            "#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI=\"https://keys.example.org/k\"",
            "#EXT-X-KEY:METHOD=SAMPLE-AES-CENC,URI=\"https://keys.example.org/k\"",
            "#EXT-X-KEY:METHOD=WIDEVINE,URI=\"https://keys.example.org/k\"",
            "#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI=\"https://keys.example.org/k\"",
            "#EXT-X-KEY:URI=\"https://keys.example.org/k\"",
            "#EXT-X-KEY:METHOD=AES-128",
        ] {
            let pl = format!("#EXTM3U\n{key}\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n");
            let seen = RefCell::new(Vec::new());
            let mut map = fake_map(&seen);
            let err = rewrite_hls(&pl, &base, &mut map).unwrap_err();
            assert_eq!(err.code, "policy_violation", "{key}: {err:?}");
        }
    }

    #[test]
    fn non_http_uri_schemes_and_foreign_hosts_are_rejected() {
        let base = Url::parse("https://origin.example.org/vod/x.m3u8").unwrap();
        for uri in ["skd://key", "data:text/plain;base64,AAAA", "file:///etc/passwd", "https://evil.example/seg.ts"] {
            let pl = format!("#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"{uri}\"\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n");
            let seen = RefCell::new(Vec::new());
            let mut map = fake_map(&seen);
            let err = rewrite_hls(&pl, &base, &mut map).unwrap_err();
            assert_eq!(err.code, if uri.starts_with("https://") { "host_not_allowed" } else { "policy_violation" }, "{uri}");
        }
    }

    #[test]
    fn unknown_uri_carrying_tags_are_dropped_not_leaked() {
        let pl = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-CONTENT-STEERING:SERVER-URI=\"https://steer.example.org/api\"\n#EXT-X-RENDITION-REPORT:URI=\"../other.m3u8\",LAST-MSN=3\n";
        let base = Url::parse("https://origin.example.org/vod/master.m3u8").unwrap();
        let seen = RefCell::new(Vec::new());
        let mut map = fake_map(&seen);
        let r = rewrite_hls(pl, &base, &mut map).unwrap();
        assert!(!r.text.contains("steer.example.org"));
        assert!(!r.text.contains("other.m3u8"));
        assert!(!r.text.contains("CONTENT-STEERING"));
        assert!(!r.text.contains("RENDITION-REPORT"));
        // The variant URI is rewritten through the map (original relative name is gone).
        assert!(!r.text.contains("\nlow.m3u8"));
        assert_eq!(r.rewritten, 1);
        assert_eq!(r.variants.len(), 1);
    }

    #[test]
    fn uri_attributes_with_trailing_attributes_stay_quoted_and_separate() {
        // Regression: Apple BipBop media playlist has
        //   #EXT-X-MAP:URI="main.mp4",BYTERANGE="719@0"
        // The rewritten map must keep BYTERANGE="719@0" as a separate attribute.
        let pl = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI=\"main.mp4\",BYTERANGE=\"719@0\"\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\",IV=0x10,BYTERANGE=\"16@719\"\n#EXTINF:6.0,\nseg.mp4\n#EXT-X-ENDLIST\n";
        let base = Url::parse("https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/v2/prog_index.m3u8").unwrap();
        let seen = RefCell::new(Vec::new());
        let mut map = fake_map(&seen);
        let r = rewrite_hls(pl, &base, &mut map).unwrap();
        let map_line = r.text.lines().find(|l| l.starts_with("#EXT-X-MAP:")).unwrap();
        assert!(map_line.starts_with("#EXT-X-MAP:URI=\"/api/proxy?u="), "{map_line}");
        assert!(map_line.ends_with("\",BYTERANGE=\"719@0\""), "BYTERANGE must stay a separate quoted attr: {map_line}");
        assert_eq!(map_line.matches('"').count(), 4, "exactly two quoted attributes: {map_line}");
        // What the upstream receives is the bare URI between the quotes (no glued attrs).
        let inside = map_line.strip_prefix("#EXT-X-MAP:URI=\"").unwrap().split('"').next().unwrap();
        assert!(inside.ends_with("&kind=InitSegment"), "{inside}");
        assert!(!inside.contains("BYTERANGE") && !inside.contains(','), "{inside}");
        assert!(inside.starts_with("/api/proxy?u=") && inside.contains("&kind=InitSegment"), "{inside}");
        // The proxy query parser sees the plugin id param as a clean value: no
        // `,BYTERANGE=…` tail / stray quote inside the URI parameter.
        assert!(!inside.contains('\"') && !inside.contains("BYTERANGE"), "{inside}");
        let key_line = r.text.lines().find(|l| l.starts_with("#EXT-X-KEY:")).unwrap();
        assert!(key_line.contains("URI=\"/api/proxy?u="), "{key_line}");
        assert!(key_line.ends_with("\",IV=0x10,BYTERANGE=\"16@719\""), "key trailing attrs: {key_line}");
        assert!(key_line.contains("METHOD=AES-128"));
        // And the decoded target URL is exactly the original key URL.
        // The fake mapper percent-encodes the absolute upstream URL into `u=`;
        // decoding it must give back exactly the original key/map URL.
        let decoded = |l: &str| -> String {
            let after = l.split("u=").nth(1).unwrap();
            let token = after.split('&').next().unwrap();
            percent_encoding::percent_decode_str(token).decode_utf8().unwrap().into_owned()
        };
        assert_eq!(decoded(map_line), "https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/v2/main.mp4");
        assert_eq!(decoded(key_line), "https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/v2/key.bin");
    }

    #[test]
    fn garbage_and_missing_header_are_refused() {
        let base = Url::parse("https://origin.example.org/x.m3u8").unwrap();
        let seen = RefCell::new(Vec::new());
        let mut map = fake_map(&seen);
        assert!(rewrite_hls("<html>not a playlist</html>", &base, &mut map).is_err());
        assert!(rewrite_hls("", &base, &mut map).is_err());
    }

    #[test]
    fn parse_variants_standalone() {
        let v = parse_variants(MASTER);
        assert_eq!(v.len(), 2);
        assert_eq!(v[1].bandwidth, 5_000_000);
        assert_eq!(v[1].height, 1080);
        assert_eq!(v[1].codecs, "avc1.640028,mp4a.40.2");
        assert!(!media_is_vod(MASTER));
    }
}

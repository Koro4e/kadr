//! URL policy for candidates (docs/sources-engine.md §3, §4, §16;
//! docs/plugins-architecture.md §6).
//!
//! Only open, legal streams: http(s) with no credentials, host in the
//! plugin's `permissions.network.hosts` (or the global allowlist), no DRM /
//! P2P markers. Plain http is allowed only for loopback/LAN in dev mode.

use std::collections::BTreeSet;
use std::net::IpAddr;

use serde::{Deserialize, Serialize};
use url::Url;

use sc_core::policy::{sanitize_headers, validate_url as core_validate_url, UrlContext};

/// Global allowlist of legal open catalogs / public CDN hosts. A plugin still
/// has to list hosts it returns, but a candidate URL may point at a host that
/// is either in the plugin's hosts OR in this list (decision: "allowlist
/// хостов из permissions.network.hosts плагина + глобальный allowlist").
pub const GLOBAL_ALLOWLIST: &[&str] = &[
    "archive.org",
    "www.archive.org",
    "ia800000.us.archive.org",
    "ia600000.us.archive.org",
    // Apple public HLS test streams
    "devstreaming-cdn.apple.com",
    "devimages-cdn.apple.com",
    // Blender Foundation open movie (Big Buck Bunny) public test mirrors
    "test-streams.mux.dev",
    "commondatastorage.googleapis.com",
    "storage.googleapis.com",
    "download.blender.org",
    "peach.blender.org",
];

/// Hosts/substrings that indicate DRM/license endpoints, bit-torrent peers or
/// known pirate aggregators. Matching is case-insensitive on the full URL.
const DRM_SCHEMES: &[&str] = &["widevine", "playready", "fairplay", "clearkey", "edef8ba9", "9a04f079"];
const DRM_PATH_MARKERS: &[&str] = &[
    "licenseurl",
    "license_url",
    "/license",
    "getlicense",
    "contentprotection",
    ".ism/",
    "/manifest(format=",
    "drmtoday",
    "axs.azure",
];
const P2P_MARKERS: &[&str] = &[
    "magnet:",
    "urn:btih",
    ".torrent",
    "torrent+",
    "webtorrent",
    "stremio://",
    "acestream://",
    "sopcast",
];
/// Explicitly forbidden host suffixes (torrent trackers / magnets / pirate
/// link aggregators). Not exhaustive; allowlist is the primary guard.
const FORBIDDEN_HOST_SUFFIXES: &[&str] = &[
    ".torrent",
    ".onion",
    "thepiratebay.org",
    "1337x.to",
    "yts.mx",
    "rarbg.to",
    "nyaa.si",
    "torrentgalaxy.to",
    "kickass.to",
    "rutracker.org",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PolicyError {
    /// Stable machine code: `policy_violation` or `host_not_allowed`.
    pub code: String,
    pub reason: String,
}

impl PolicyError {
    fn new(code: &str, reason: impl Into<String>) -> Self {
        PolicyError {
            code: code.to_string(),
            reason: reason.into(),
        }
    }
    pub fn policy(reason: impl Into<String>) -> Self {
        Self::new("policy_violation", reason)
    }
    pub fn host(reason: impl Into<String>) -> Self {
        Self::new("host_not_allowed", reason)
    }
}

/// Who is asking. `Dev` allows plain http to loopback (tests, local fixture
/// servers on 127.0.0.1). Enabled only by `SC_SOURCES_DEV_LOOPBACK=1`,
/// `SC_SOURCES_DEV_LOOPBACK` env at server start, or `cfg(test)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Policy {
    /// Plugin-specific extra hosts (`permissions.network.hosts`).
    pub plugin_hosts: BTreeSet<String>,
    /// Global allowlist (default [`GLOBAL_ALLOWLIST`]); empty disables it.
    pub global_hosts: BTreeSet<String>,
    /// Dev mode: allow plain http to loopback (127.0.0.1 / ::1 / localhost).
    pub dev_loopback: bool,
    /// User explicitly opted in to LAN for this plugin (`local_network`).
    pub local_network: bool,
}

impl Default for Policy {
    fn default() -> Self {
        Policy::global()
    }
}

impl Policy {
    pub fn global() -> Self {
        Policy {
            plugin_hosts: BTreeSet::new(),
            global_hosts: GLOBAL_ALLOWLIST.iter().map(|s| s.to_string()).collect(),
            dev_loopback: false,
            local_network: false,
        }
    }

    /// Policy for one plugin: its declared hosts + optional global list.
    pub fn for_plugin(hosts: &[String], global: bool, dev_loopback: bool) -> Self {
        Policy {
            plugin_hosts: hosts.iter().map(|h| h.to_ascii_lowercase()).collect(),
            global_hosts: if global {
                GLOBAL_ALLOWLIST.iter().map(|s| s.to_string()).collect()
            } else {
                BTreeSet::new()
            },
            dev_loopback,
            local_network: true,
        }
    }

    pub fn dev() -> Self {
        Policy {
            dev_loopback: true,
            ..Policy::global()
        }
    }

    /// Dev loopback enabled from the environment (server runtime).
    pub fn dev_loopback_from_env() -> bool {
        std::env::var("SC_SOURCES_DEV_LOOPBACK")
            .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
            .unwrap_or(false)
    }

    pub fn host_allowed(&self, host: &str) -> bool {
        let h = host.trim_end_matches('.').to_ascii_lowercase();
        self.plugin_hosts.contains(&h) || self.global_hosts.contains(&h)
    }

    /// Validate a raw candidate/upstream URL. Returns the normalized URL with
    /// fragment stripped (credentials rejected, never silently stripped).
    pub fn validate(&self, raw: &str) -> Result<Url, PolicyError> {
        self.validate_impl(raw, true)
    }

    /// Validate an upstream API request URL (manifest template rendered by the
    /// host). Same scheme/credentials/host/loopback rules as [`Self::validate`],
    /// but the DRM/P2P content markers are NOT applied: API query parameters
    /// such as `fl[]=licenseurl` (Internet Archive metadata fields) are not
    /// stream markers. Candidate/stream URLs always go through `validate`.
    pub fn validate_upstream(&self, raw: &str) -> Result<Url, PolicyError> {
        self.validate_impl(raw, false)
    }

    fn validate_impl(&self, raw: &str, check_content_markers: bool) -> Result<Url, PolicyError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 4096 {
            return Err(PolicyError::policy("empty or oversized URL"));
        }
        let lower = trimmed.to_ascii_lowercase();
        let no_ws: String = lower.chars().filter(|c| !c.is_whitespace() && *c != '\0').collect();
        for m in P2P_MARKERS {
            if check_content_markers && (no_ws.contains(m) || no_ws.starts_with(m)) {
                return Err(PolicyError::policy(format!("P2P/torrent source is forbidden ({m})")));
            }
        }
        // Reject before parsing: url crate would accept these as opaque paths.
        if let Some((scheme, _)) = trimmed.split_once(':') {
            let s = scheme.to_ascii_lowercase();
            if !matches!(s.as_str(), "http" | "https") {
                return Err(PolicyError::policy(format!(
                    "scheme '{s}' is not allowed: only http/https stream URLs are accepted"
                )));
            }
        } else {
            return Err(PolicyError::policy("URL has no scheme"));
        }
        let mut url = Url::parse(trimmed).map_err(|_| PolicyError::policy("malformed URL"))?;
        if !url.username().is_empty() || url.password().is_some() {
            return Err(PolicyError::policy("credentials in URL are not allowed"));
        }
        if url.port() == Some(0) {
            return Err(PolicyError::policy("port 0 is not dialable"));
        }
        let host = url
            .host_str()
            .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
            .ok_or_else(|| PolicyError::policy("URL has no host"))?;

        // DRM / license markers anywhere in scheme/host/path/query.
        let inspect = format!(
            "{}://{}{}?{}",
            url.scheme(),
            host,
            url.path().to_ascii_lowercase(),
            url.query().unwrap_or("").to_ascii_lowercase()
        );
        for m in DRM_SCHEMES.iter().chain(DRM_PATH_MARKERS.iter()) {
            if check_content_markers && inspect.contains(m) {
                return Err(PolicyError::policy(format!(
                    "DRM/license marker detected ({m}): DRM streams are not supported"
                )));
            }
        }
        if host.ends_with(".m3u8") || host.ends_with(".mp4") || host.contains('/') {
            return Err(PolicyError::policy("invalid host"));
        }
        if let Some(suffix) = FORBIDDEN_HOST_SUFFIXES.iter().find(|s| host == s.trim_start_matches('.') || host.ends_with(*s)) {
            return Err(PolicyError::policy(format!("forbidden host '{host}' ({suffix})")));
        }

        let is_loopback = host == "localhost" || host.ends_with(".localhost")
            || host.parse::<IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false)
            || host == "[::1]";

        // Scheme rules.
        if url.scheme() == "http" {
            if is_loopback {
                if !self.dev_loopback {
                    return Err(PolicyError::policy(
                        "plain http to loopback is allowed only in dev mode",
                    ));
                }
            } else if self.local_network && host.parse::<IpAddr>().map(is_private_ip).unwrap_or(false) {
                // Explicit LAN opt-in (Jellyfin/Plex): http allowed for private IPs only.
            } else {
                return Err(PolicyError::policy("plain http is not allowed; use https"));
            }
        }

        // Host allowlist.
        let bare_host = host.trim_start_matches('[').trim_end_matches(']');
        let listed = self.host_allowed(&host) || self.host_allowed(bare_host)
            || (is_loopback && self.dev_loopback);
        if !listed {
            return Err(PolicyError::host(format!(
                "host '{host}' is not in the allowed hosts of the plugin or the global allowlist"
            )));
        }

        // SSRF guard for non-dev, non-LAN hosts.
        //
        // A loopback origin the plugin's own manifest declares explicitly
        // (`hosts: ["127.0.0.1"]`) is the documented "own_server" shape: the
        // user runs a local companion service (resolver/proxy) and consents to
        // it. In that case the SSRF literal check must not re-reject the very
        // host the manifest was allowed to declare; plain http to loopback has
        // already been gated on `dev_loopback` above.
        let explicit_loopback_host = is_loopback && self.host_allowed(&host);
        let allow_lan_ctx = self.local_network && !is_loopback && !self.dev_loopback;
        if !self.dev_loopback && !explicit_loopback_host {
            let ctx = UrlContext::RemotePlugin {
                allow_lan: allow_lan_ctx,
            };
            core_validate_url(url.as_str(), ctx).map_err(|e| {
                if is_loopback && self.local_network {
                    // local_network opt-in with https loopback: sc-core forbids
                    // loopback for RemotePlugin; mirror it unless dev mode.
                    PolicyError::policy(format!("URL rejected by policy: {}", e.message))
                } else {
                    PolicyError::policy(format!("URL rejected by policy: {}", e.message))
                }
            })?;
        }
        url.set_fragment(None);
        Ok(url)
    }

    /// Canonical dedupe key for a normalized URL.
    pub fn dedupe_key(url: &Url) -> String {
        let mut u = url.clone();
        u.set_fragment(None);
        u.to_string()
    }

    /// Sanitizes candidate headers to the public safe subset.
    pub fn sanitize_candidate_headers(
        headers: &std::collections::BTreeMap<String, String>,
    ) -> Result<std::collections::BTreeMap<String, String>, PolicyError> {
        sanitize_headers(headers).map_err(|e| PolicyError::policy(e.message))
    }
}

fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

/// Convenience wrapper kept close to the design name.
pub fn validate_url(raw: &str, policy: &Policy) -> Result<Url, PolicyError> {
    policy.validate(raw)
}

/// Is a raw URL safe to be fetched by the engine as an upstream API request?
/// Used for manifest request templates (same host list, no content markers).
pub fn validate_upstream(raw: &str, policy: &Policy) -> Result<Url, PolicyError> {
    policy.validate_upstream(raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn archive_policy() -> Policy {
        Policy::for_plugin(&["archive.org".to_string()], true, false)
    }

    #[test]
    fn archive_direct_mp4_allowed() {
        let p = archive_policy();
        let u = p
            .validate("https://archive.org/download/the-cuckoo-bird-1939/The%20Cuckoo%20Bird%20%281939%29.mp4")
            .unwrap();
        assert_eq!(u.scheme(), "https");
        assert_eq!(u.host_str(), Some("archive.org"));
    }

    #[test]
    fn host_outside_allowlist_is_rejected() {
        let p = archive_policy();
        let err = p.validate("https://evil.example.com/video.mp4").unwrap_err();
        assert_eq!(err.code, "host_not_allowed");
        let err = p.validate("https://dn710200.ca.archive.org/x.mp4").unwrap_err();
        assert_eq!(err.code, "host_not_allowed", "wildcard subdomains are not implicitly allowed");
    }

    #[test]
    fn drm_p2p_and_bad_schemes_are_policy_violations() {
        let p = Policy::dev();
        for raw in [
            "magnet:?xt=urn:btih:abcdef",
            "https://archive.org/download/x/movie.torrent",
            "https://archive.org/download/x/movie.mp4?ref=magnet:abc",
            "ftp://archive.org/movie.mp4",
            "file:///C:/movie.mp4",
            "javascript:alert(1)",
            "rtmp://archive.org/live",
            "data:video/mp4;base64,AAAA",
            "https://archive.org/drm/widevine?licenseUrl=x",
            "https://archive.org/x.mp4?x=playready",
            "https://archive.org/x.mp4?token=fairplay",
            "https://archive.org/x.mp4?x=clearkey",
            "https://archive.org/x.mp4?x=contentprotection",
            "https://archive.org/x.ism/manifest",
            "https://archive.org/x.isml/Manifest(format=m3u8-aapl)",
            "https://archive.org/getLicense?id=1",
            "https://user:pass@archive.org/movie.mp4",
        ] {
            let err = p.validate(raw).unwrap_err();
            assert_eq!(err.code, "policy_violation", "{raw} -> {:?}", err);
        }
    }

    #[test]
    fn http_to_public_host_or_loopback_rejected_outside_dev() {
        let p = archive_policy();
        assert!(p.validate("http://archive.org/x.mp4").is_err());
        let err = p.validate("http://127.0.0.1:8811/x.m3u8").unwrap_err();
        assert_eq!(err.code, "policy_violation");
    }

    #[test]
    fn loopback_http_only_in_dev_mode_and_only_loopback_hosts() {
        let p = Policy::dev();
        assert!(p.validate("http://127.0.0.1:8811/fixture/master.m3u8").is_ok());
        assert!(p.validate("https://127.0.0.1:8811/master.m3u8").is_ok());
        let err = p.validate("http://192.168.1.50/x.mp4").unwrap_err();
        assert_eq!(err.code, "policy_violation");
        let err = p.validate("http://example.com/x.mp4").unwrap_err();
        assert_eq!(err.code, "policy_violation");
    }

    #[test]
    fn upstream_api_requests_may_name_metadata_fields_but_candidates_may_not() {
        let p = archive_policy();
        // Archive advancedsearch row asks for the `licenseurl` metadata field:
        // an API query parameter, not a stream marker.
        let api = "https://archive.org/advancedsearch.php?q=collection%3Afeature_films&fl%5B%5D=licenseurl&rows=24&page=1&output=json";
        assert!(p.validate_upstream(api).is_ok(), "upstream API URL must be allowed");
        // The same marker in a candidate/stream URL is still a DRM violation.
        let cand = "https://archive.org/download/x/movie.mp4?licenseurl=https://widevine.example/lic";
        assert_eq!(p.validate(cand).unwrap_err().code, "policy_violation");
        // Host and scheme checks still apply to upstream requests.
        let err = p.validate_upstream("https://evil.example/advancedsearch.php?fl[]=licenseurl").unwrap_err();
        assert_eq!(err.code, "host_not_allowed");
        assert!(p.validate_upstream("http://archive.org/advancedsearch.php").is_err());
        assert!(p.validate_upstream("magnet:?xt=urn:btih:x").is_err());
    }

    #[test]
    fn fragment_is_stripped_for_dedupe() {
        let p = Policy::dev();
        let u = p.validate("https://archive.org/x.mp4#t=10").unwrap();
        assert!(u.fragment().is_none());
        assert!(!u.as_str().contains('#'));
    }
}

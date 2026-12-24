//! Upstream HTTP plumbing for the local proxy and the prober
//! (docs/sources-engine.md §7, §5.2).
//!
//! - [`UpstreamPolicy`]: per-hop host policy = plugin `permissions.network.hosts`
//!   (exact or `*.domain`) ∪ global allowlist, plus one narrow, explicit trusted
//!   redirect rule: `archive.org` → `dnNNN.{ca,us}.archive.org` (the CDN node
//!   Archive 302s to). No general wildcard is opened.
//! - DNS is resolved before every hop and private / loopback / link-local
//!   addresses are refused unless the plugin explicitly targets LAN hosts
//!   (`local_network`) or the dev loopback switch is on for loopback hosts.
//! - [`UpstreamClient::send`]: manual redirect following (≤ 5 hops) with the
//!   policy and DNS check re-applied to every `Location`; only GET/HEAD.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, LOCATION};
use reqwest::Method;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::policy::{Policy, PolicyError, GLOBAL_ALLOWLIST};

pub const MAX_REDIRECTS: usize = 5;

fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

fn is_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()),
    }
}

fn host_is_loopback_name(host: &str) -> bool {
    host == "localhost" || host.ends_with(".localhost")
}

/// `dnNNN.ca.archive.org` / `dnNNN.us.archive.org` — Archive's download nodes.
pub fn is_trusted_archive_cdn(host: &str) -> bool {
    let Some(rest) = host.strip_prefix("dn") else {
        return false;
    };
    let Some((digits, tail)) = rest.split_once('.') else {
        return false;
    };
    !digits.is_empty()
        && digits.len() <= 6
        && digits.bytes().all(|b| b.is_ascii_digit())
        && (tail == "ca.archive.org" || tail == "us.archive.org")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpstreamPolicy {
    /// Plugin hosts: exact lowercase names or `*.domain` wildcards.
    pub plugin_hosts: Vec<String>,
    pub global_hosts: Vec<String>,
    /// Dev mode: plain http / any port to loopback (`127.0.0.1`, `::1`, `localhost`).
    pub dev_loopback: bool,
    /// Plugin explicitly targets private LAN addresses (own Jellyfin/Plex).
    pub local_network: bool,
}

impl UpstreamPolicy {
    pub fn from_parts(plugin_hosts: &[String], dev_loopback: bool, local_network: bool) -> Self {
        UpstreamPolicy {
            plugin_hosts: plugin_hosts.iter().map(|h| h.to_ascii_lowercase()).collect(),
            global_hosts: GLOBAL_ALLOWLIST.iter().map(|s| s.to_string()).collect(),
            dev_loopback,
            local_network,
        }
    }

    /// Policy for a provider descriptor. A manifest that lists a LAN literal
    /// IP / `localhost` in its hosts is treated as the explicit LAN opt-in.
    pub fn for_hosts(plugin_hosts: &[String], dev_loopback: bool) -> Self {
        let local = plugin_hosts.iter().any(|h| {
            let h = h.trim().to_ascii_lowercase();
            h == "localhost"
                || h.parse::<IpAddr>().map(|ip| is_private_ip(ip) || is_loopback_ip(ip)).unwrap_or(false)
        });
        Self::from_parts(plugin_hosts, dev_loopback, local)
    }

    /// Does the manifest allow Archive (so the trusted CDN redirect rule applies)?
    pub fn archive_enabled(&self) -> bool {
        let has = |list: &[String]| {
            list.iter().any(|h| h == "archive.org" || h == "*.archive.org")
        };
        has(&self.plugin_hosts) || has(&self.global_hosts)
    }

    fn host_in(list: &[String], host: &str) -> bool {
        list.iter().any(|pattern| {
            if let Some(suffix) = pattern.strip_prefix("*.") {
                host.len() > suffix.len() + 1 && host.ends_with(suffix) && host.as_bytes()[host.len() - suffix.len() - 1] == b'.'
            } else {
                pattern == host
            }
        })
    }

    pub fn host_allowed(&self, host: &str) -> bool {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        Self::host_in(&self.plugin_hosts, &host) || Self::host_in(&self.global_hosts, &host)
    }

    /// May a hop from `from` to `to` be followed?
    pub fn check_hop(&self, from: &Url, to: &Url) -> Result<(), PolicyError> {
        self.check_scheme_and_creds(to)?;
        let Some(host) = to.host_str() else {
            return Err(PolicyError::policy("redirect target has no host"));
        };
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        if self.host_allowed(&host) || (self.dev_loopback && host_is_loopback_name(&host)) {
            return Ok(());
        }
        let from_host = from.host_str().unwrap_or("").trim_end_matches('.').to_ascii_lowercase();
        if self.archive_enabled() && is_trusted_archive_cdn(&host) && from_host == "archive.org" {
            return Ok(());
        }
        Err(PolicyError::host(format!(
            "redirect target host '{host}' is not allowed"
        )))
    }

    fn check_scheme_and_creds(&self, url: &Url) -> Result<(), PolicyError> {
        if !url.username().is_empty() || url.password().is_some() {
            return Err(PolicyError::policy("credentials in URL are not allowed"));
        }
        if url.port() == Some(0) {
            return Err(PolicyError::policy("port 0 is not dialable"));
        }
        let Some(host) = url.host_str() else {
            return Err(PolicyError::policy("URL has no host"));
        };
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        match url.scheme() {
            "https" => Ok(()),
            "http" => {
                let loopback = host_is_loopback_name(&host)
                    || host.parse::<IpAddr>().map(is_loopback_ip).unwrap_or(false);
                if loopback && self.dev_loopback {
                    return Ok(());
                }
                if self.local_network {
                    if host_is_loopback_name(&host) {
                        return Err(PolicyError::policy("plain http to loopback is allowed only in dev mode"));
                    }
                    // Only explicit LAN targets: private IP literals or LAN-style
                    // hostnames. Public names stay https-only even for LAN plugins.
                    let private_literal = host.parse::<IpAddr>().map(is_private_ip).unwrap_or(false);
                    let lan_name = host.ends_with(".local") || host.ends_with(".lan") || host.ends_with(".home.arpa");
                    if private_literal || lan_name {
                        return Ok(());
                    }
                }
                Err(PolicyError::policy("plain http is not allowed; use https"))
            }
            other => Err(PolicyError::policy(format!(
                "scheme '{other}' is not allowed: only http/https stream URLs are accepted"
            ))),
        }
    }

    /// Validate the initial (user/candidate supplied) URL including the DRM /
    /// P2P content markers. Wildcard plugin hosts are honoured.
    pub fn validate_initial(&self, raw: &str) -> Result<Url, PolicyError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.len() > 8192 {
            return Err(PolicyError::policy("empty or oversized URL"));
        }
        let url = Url::parse(trimmed).map_err(|_| PolicyError::policy("malformed URL"))?;
        self.check_scheme_and_creds(&url)?;
        let host = url
            .host_str()
            .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
            .ok_or_else(|| PolicyError::policy("URL has no host"))?;
        if !(self.host_allowed(&host) || (self.dev_loopback && host_is_loopback_name(&host))) {
            return Err(PolicyError::host(format!(
                "host '{host}' is not in the allowed hosts of the plugin or the global allowlist"
            )));
        }
        // Full candidate policy: content markers + SSRF literal checks. The
        // temporary policy pins the concrete host so wildcard entries pass.
        let mut plugin_hosts: std::collections::BTreeSet<String> =
            self.plugin_hosts.iter().filter(|h| !h.starts_with("*.")).cloned().collect();
        plugin_hosts.insert(host.clone());
        let concrete = Policy {
            plugin_hosts,
            global_hosts: self.global_hosts.iter().cloned().collect(),
            dev_loopback: self.dev_loopback,
            local_network: self.local_network,
        };
        concrete.validate(trimmed)
    }

    /// Interpret one resolved IP for this policy.
    pub fn ip_allowed(&self, ip: IpAddr) -> bool {
        if is_loopback_ip(ip) {
            return self.dev_loopback;
        }
        let mapped_v4 = match ip {
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4),
            _ => None,
        };
        let check = mapped_v4.unwrap_or(ip);
        if self.local_network && is_private_ip(check) {
            return true;
        }
        // Everything public: reuse sc-core SSRF guard (it forbids private,
        // loopback, link-local, CGNAT, reserved, documentation, multicast...).
        !sc_core::policy::is_forbidden_ip(check, self.dev_loopback && is_loopback_ip(check))
    }

    /// Resolve the URL host and check every returned address.
    pub async fn resolve_checked(&self, url: &Url) -> Result<Vec<SocketAddr>, PolicyError> {
        let host = url
            .host_str()
            .ok_or_else(|| PolicyError::policy("URL has no host"))?
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_ascii_lowercase();
        let port = url.port_or_known_default().unwrap_or(443);
        if let Ok(ip) = host.parse::<IpAddr>() {
            if !self.ip_allowed(ip) {
                return Err(PolicyError::policy(format!(
                    "URL host resolves to a forbidden address ({ip})"
                )));
            }
            return Ok(vec![SocketAddr::new(ip, port)]);
        }
        if host == "localhost" || host.ends_with(".localhost") {
            if !self.dev_loopback {
                return Err(PolicyError::policy("URL targets a local hostname"));
            }
            let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
                .await
                .map_err(|_| PolicyError::policy("host name could not be resolved"))?
                .collect();
            return Ok(addrs);
        }
        let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
            .await
            .map_err(|_| PolicyError::policy(format!("host '{host}' could not be resolved")))?
            .collect();
        if addrs.is_empty() {
            return Err(PolicyError::policy(format!("host '{host}' resolved to no addresses")));
        }
        if let Some(bad) = addrs.iter().find(|a| !self.ip_allowed(a.ip())) {
            return Err(PolicyError::policy(format!(
                "host '{host}' resolves to a private, loopback or reserved address ({})",
                bad.ip()
            )));
        }
        Ok(addrs)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpstreamError {
    Policy(PolicyError),
    Timeout,
    Cancelled,
    TooManyRedirects,
    Request(String),
}

impl UpstreamError {
    pub fn code(&self) -> &'static str {
        match self {
            UpstreamError::Policy(e) => {
                if e.code == "host_not_allowed" {
                    "host_not_allowed"
                } else {
                    "policy_violation"
                }
            }
            UpstreamError::Timeout => "upstream_timeout",
            UpstreamError::Cancelled => "cancelled",
            UpstreamError::TooManyRedirects => "too_many_redirects",
            UpstreamError::Request(_) => "upstream_error",
        }
    }
}

/// Response head of the final hop.
pub struct UpstreamResponse {
    pub status: reqwest::StatusCode,
    pub final_url: Url,
    pub response: reqwest::Response,
}

/// Shared upstream HTTP client with manual, policy-checked redirects.
#[derive(Clone)]
pub struct UpstreamClient {
    client: reqwest::Client,
}

impl Default for UpstreamClient {
    fn default() -> Self {
        Self::new()
    }
}

impl UpstreamClient {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_millis(4000))
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(8)
            .user_agent("KADR/0.1 local-proxy")
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        UpstreamClient { client }
    }

    /// Send GET/HEAD following at most [`MAX_REDIRECTS`] redirects. Every hop
    /// is policy-checked and DNS-checked. `timeout_head` bounds DNS + wait for
    /// response headers per hop; the body is streamed by the caller afterwards.
    pub async fn send(
        &self,
        method: Method,
        url: &Url,
        headers: &HeaderMap,
        timeout_head: Duration,
        policy: &UpstreamPolicy,
        cancel: &CancellationToken,
    ) -> Result<UpstreamResponse, UpstreamError> {
        let mut current = url.clone();
        let mut method = method;
        for hop in 0..=MAX_REDIRECTS {
            if cancel.is_cancelled() {
                return Err(UpstreamError::Cancelled);
            }
            if hop > 0 {
                // Caller validated hop 0; later hops were checked in check_hop.
                policy.resolve_checked(&current).await.map_err(UpstreamError::Policy)?;
            } else {
                policy.resolve_checked(&current).await.map_err(UpstreamError::Policy)?;
            }
            let request = self.client.request(method.clone(), current.clone()).headers(headers.clone());
            let sent = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(UpstreamError::Cancelled),
                r = tokio::time::timeout(timeout_head, request.send()) => match r {
                    Err(_) => return Err(UpstreamError::Timeout),
                    Ok(Err(e)) => {
                        if e.is_connect() || e.is_request() {
                            return Err(UpstreamError::Request("upstream connection failed".into()));
                        }
                        return Err(UpstreamError::Request("upstream request failed".into()));
                    }
                    Ok(Ok(resp)) => resp,
                }
            };
            let status = sent.status();
            let is_redirect = matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308);
            if is_redirect {
                let location = sent.headers().get(LOCATION).and_then(|v| v.to_str().ok()).map(str::to_string);
                let Some(location) = location else {
                    return Err(UpstreamError::Request("redirect without Location".into()));
                };
                if hop == MAX_REDIRECTS {
                    return Err(UpstreamError::TooManyRedirects);
                }
                let next = current
                    .join(location.trim())
                    .map_err(|_| UpstreamError::Request("invalid redirect location".into()))?;
                policy.check_hop(&current, &next).map_err(UpstreamError::Policy)?;
                if status.as_u16() == 303 {
                    method = Method::GET;
                }
                current = next;
                continue;
            }
            // The final URL must still be on an accepted host (non-redirect
            // responses come from the requested URL; nothing else to check).
            return Ok(UpstreamResponse {
                status,
                final_url: current,
                response: sent,
            });
        }
        Err(UpstreamError::TooManyRedirects)
    }
}

/// Build a `HeaderMap` from sanitized candidate headers (only public safe set).
pub fn upstream_headers(headers: &std::collections::BTreeMap<String, String>) -> HeaderMap {
    let mut out = HeaderMap::new();
    if let Ok(clean) = sc_core::policy::sanitize_headers(headers) {
        for (k, v) in clean {
            if let (Ok(name), Ok(value)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(&v),
            ) {
                out.insert(name, value);
            }
        }
    }
    out
}

/// Convenience for tests/callers: clone a typed map.
pub fn header_map_from_pairs(pairs: &[(&str, &str)]) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (k, v) in pairs {
        if let (Ok(n), Ok(val)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            out.insert(n, val);
        }
    }
    out
}

#[allow(dead_code)]
fn _assert_send_sync() {
    fn check<T: Send + Sync>() {}
    check::<Arc<UpstreamClient>>();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(hosts: &[&str]) -> UpstreamPolicy {
        UpstreamPolicy::from_parts(&hosts.iter().map(|s| s.to_string()).collect::<Vec<_>>(), false, false)
    }

    #[test]
    fn archive_trusted_cdn_pattern() {
        assert!(is_trusted_archive_cdn("dn710200.ca.archive.org"));
        assert!(is_trusted_archive_cdn("dn790001.us.archive.org"));
        assert!(!is_trusted_archive_cdn("archive.org"));
        assert!(!is_trusted_archive_cdn("evil.ca.archive.org"));
        assert!(!is_trusted_archive_cdn("dn1.ca.archive.org.evil.example"));
        assert!(!is_trusted_archive_cdn("dn.ca.archive.org"));
        assert!(!is_trusted_archive_cdn("www.archive.org"));
    }

    #[test]
    fn archive_redirect_rule_is_narrow() {
        let p = policy(&["archive.org"]);
        let from = Url::parse("https://archive.org/download/x/y.mp4").unwrap();
        let cdn = Url::parse("https://dn710200.ca.archive.org/0/items/x/y.mp4").unwrap();
        assert!(p.check_hop(&from, &cdn).is_ok(), "archive.org → dnNNN.ca.archive.org allowed");
        // Another starter host cannot reach the CDN node.
        let other = Url::parse("https://download.blender.org/x.mp4").unwrap();
        assert_eq!(p.check_hop(&other, &cdn).unwrap_err().code, "host_not_allowed");
        // CDN node cannot redirect to an unrelated host or to another dn host.
        let evil = Url::parse("https://evil.example/x.mp4").unwrap();
        assert!(p.check_hop(&cdn, &evil).is_err());
        let cdn2 = Url::parse("https://dn790001.us.archive.org/x.mp4").unwrap();
        assert!(p.check_hop(&cdn, &cdn2).is_err());
        // Without archive host in the policy there is no trusted rule.
        let p2 = UpstreamPolicy {
            global_hosts: Vec::new(),
            ..policy(&["download.blender.org"])
        };
        assert!(p2.check_hop(&from, &cdn).is_err());
    }

    #[test]
    fn wildcard_plugin_hosts_and_exact_global_hosts() {
        let p = UpstreamPolicy::from_parts(&["*.example-cdn.org".to_string()], false, false);
        assert!(p.host_allowed("a.example-cdn.org"));
        assert!(p.host_allowed("a.b.example-cdn.org"));
        assert!(!p.host_allowed("example-cdn.org"), "wildcard requires a subdomain label");
        assert!(!p.host_allowed("evilexample-cdn.org"));
        assert!(p.host_allowed("devstreaming-cdn.apple.com"), "global allowlist host");
        assert!(!p.host_allowed("evil.example"));
    }

    #[test]
    fn initial_url_policy_blocks_foreign_hosts_drm_and_http() {
        let p = policy(&["archive.org"]);
        let ok = p.validate_initial("https://archive.org/download/x/y.mp4").unwrap();
        assert!(ok.fragment().is_none());
        assert_eq!(p.validate_initial("https://evil.example/x.mp4").unwrap_err().code, "host_not_allowed");
        let e = p.validate_initial("https://archive.org/x?licenseUrl=https://widevine.example/lic").unwrap_err();
        assert_eq!(e.code, "policy_violation");
        assert!(p.validate_initial("magnet:?xt=urn:btih:abc").is_err());
        assert!(p.validate_initial("http://archive.org/x.mp4").is_err());
        assert!(p.validate_initial("https://user:pw@archive.org/x.mp4").is_err());
        // A dnNNN node is not directly allowed unless it is reached via redirect.
        assert!(p.validate_initial("https://dn710200.ca.archive.org/0/x.mp4").is_err());
    }

    #[test]
    fn ip_policy_blocks_private_loopback_and_allows_public() {
        let p = policy(&["archive.org"]);
        assert!(p.ip_allowed("93.184.216.34".parse().unwrap()));
        assert!(!p.ip_allowed("127.0.0.1".parse().unwrap()));
        assert!(!p.ip_allowed("192.168.1.5".parse().unwrap()));
        assert!(!p.ip_allowed("10.0.0.1".parse().unwrap()));
        assert!(!p.ip_allowed("169.254.169.254".parse().unwrap()));
        assert!(!p.ip_allowed("::1".parse().unwrap()));
        assert!(!p.ip_allowed("::ffff:127.0.0.1".parse().unwrap()));
        assert!(!p.ip_allowed("100.64.0.1".parse().unwrap()));
        assert!(!p.ip_allowed("fe80::1".parse().unwrap()));
        // Dev loopback: loopback only; private LAN still refused without local_network.
        let dev = UpstreamPolicy::from_parts(&[], true, false);
        assert!(dev.ip_allowed("127.0.0.1".parse().unwrap()));
        assert!(!dev.ip_allowed("192.168.1.5".parse().unwrap()));
        // Explicit LAN plugin: private allowed, loopback still not.
        let lan = UpstreamPolicy::from_parts(&["192.168.1.20".to_string()], false, true);
        assert!(lan.ip_allowed("192.168.1.20".parse().unwrap()));
        assert!(!lan.ip_allowed("127.0.0.1".parse().unwrap()));
        // Public addresses are not an SSRF risk; the host allowlist still gates them.
        assert!(lan.ip_allowed("93.184.216.34".parse().unwrap()));
    }

    #[tokio::test]
    async fn dns_check_rejects_private_literal_and_localhost_outside_dev() {
        let p = policy(&["archive.org"]);
        let err = p.resolve_checked(&Url::parse("https://127.0.0.1/x.mp4").unwrap()).await.unwrap_err();
        assert_eq!(err.code, "policy_violation");
        let err = p.resolve_checked(&Url::parse("https://localhost/x.mp4").unwrap()).await.unwrap_err();
        assert_eq!(err.code, "policy_violation");
        let dev = UpstreamPolicy::from_parts(&[], true, false);
        assert!(dev.resolve_checked(&Url::parse("http://127.0.0.1:9/x.mp4").unwrap()).await.is_ok());
    }
}

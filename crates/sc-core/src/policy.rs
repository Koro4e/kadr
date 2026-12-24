//! Where a URL is allowed to come from and what it may target.
//!
//! This is the single choke point for every link that reaches libmpv or the
//! metadata fetcher. UI and providers never open URLs directly; they hand them
//! to `validate_url` first. The rules are deliberately boring and conservative.

use std::collections::BTreeMap;
use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::str::FromStr;
use thiserror::Error;
use url::Url;

/// Header names a caller may pass to the player. Everything else (cookies,
/// authorization, proxy headers) is rejected. Names are lowercase.
pub const ALLOWED_HEADERS: &[&str] = &["accept", "accept-language", "range", "user-agent"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UrlContext {
    /// A file path discovered in a library folder. `file:` is allowed, network
    /// schemes are not.
    LocalLibrary,
    /// A URL the user typed in by hand for "HTTPS/HLS playlist". HTTP is
    /// allowed here (LAN devices, loopback test servers), credentials are not.
    DirectUser,
    /// A URL returned by a third-party declarative plugin. HTTPS only unless
    /// the owner explicitly enabled LAN access for that plugin.
    RemotePlugin { allow_lan: bool },
    /// Metadata/artwork/subtitle fetcher operated by the host. HTTPS only, no
    /// private addresses: a plugin cannot point it at localhost.
    HostNetwork,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{}", .message)]
pub struct UrlRejection {
    pub message: String,
}

impl UrlRejection {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

fn reject<T>(message: impl Into<String>) -> Result<T, UrlRejection> {
    Err(UrlRejection::new(message))
}

/// Whether an IP may be dialed for the given context. The host resolves DNS
/// itself and passes every resolved address through this function before
/// connecting (SSRF guard for redirects and rebinding).
pub fn is_forbidden_ip(ip: IpAddr, allow_lan: bool) -> bool {
    if allow_lan {
        return false;
    }
    match ip {
        IpAddr::V4(v4) => is_forbidden_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_forbidden_v4(mapped);
            }
            is_forbidden_v6(v6)
        }
    }
}

fn is_forbidden_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || o[0] == 0
        || (o[0] == 100 && (64..=127).contains(&o[1])) // CGNAT 100.64.0.0/10
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19)) // benchmarking
        || (o[0] == 192 && o[1] == 0 && o[2] == 0) // IETF protocol assignments
        || (o[0] == 192 && o[1] == 0 && o[2] == 2) // TEST-NET-1
        || (o[0] == 192 && o[1] == 88 && o[2] == 99) // 6to4 relay anycast
        || o[0] >= 240 // reserved + limited broadcast
}

fn is_forbidden_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (s[0] & 0xfe00) == 0xfc00 // unique local fc00::/7
        || (s[0] & 0xffc0) == 0xfe80 // link-local fe80::/10
        || (s[0] & 0xffc0) == 0xfec0 // site-local (deprecated)
        || (s[0] == 0x2001 && s[1] == 0x0db8) // documentation
        || (s[0] == 0x0064 && s[1] == 0xff9b) // NAT64
        || (s[0] == 0x2002) // 6to4
}

fn host_looks_lan(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    h == "localhost"
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h.ends_with(".lan")
        || h.ends_with(".home.arpa")
        || h == "router"
}

fn parsed_literal(host: &str) -> Option<IpAddr> {
    let trimmed = host.trim_start_matches('[').trim_end_matches(']');
    IpAddr::from_str(trimmed).ok()
}

pub fn validate_url(raw: &str, context: UrlContext) -> Result<Url, UrlRejection> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return reject("empty URL");
    }
    if trimmed.len() > 4096 {
        return reject("URL is too long");
    }
    let url = Url::parse(trimmed).map_err(|e| UrlRejection::new(format!("malformed URL: {e}")))?;

    if !url.username().is_empty() || url.password().is_some() {
        return reject("credentials in URLs are not allowed");
    }

    if url.scheme() == "file" {
        return validate_file_url(&url, context);
    }

    let allow_lan = match context {
        UrlContext::LocalLibrary => {
            return reject("local library entries must be file: URLs");
        }
        UrlContext::DirectUser => true,
        UrlContext::RemotePlugin { allow_lan } => allow_lan,
        UrlContext::HostNetwork => false,
    };

    match url.scheme() {
        "https" => {}
        "http" => match context {
            UrlContext::DirectUser => {}
            UrlContext::RemotePlugin { allow_lan: true } => {
                let host = url
                    .host_str()
                    .ok_or_else(|| UrlRejection::new("URL has no host"))?;
                let is_lan = parsed_literal(host).is_some_and(|ip| is_forbidden_ip(ip, false))
                    || host_looks_lan(host);
                if !is_lan {
                    return reject("plain http from a plugin is allowed only for LAN hosts");
                }
            }
            UrlContext::RemotePlugin { allow_lan: false } | UrlContext::HostNetwork => {
                return reject("only https is allowed in this context");
            }
            UrlContext::LocalLibrary => unreachable!(),
        },
        other => {
            return reject(format!(
                "unsupported URL scheme '{other}': only https, user-provided http and local files are allowed"
            ));
        }
    }

    let host = url
        .host_str()
        .ok_or_else(|| UrlRejection::new("URL has no host"))?;
    if host.is_empty() {
        return reject("URL has no host");
    }
    if url.port() == Some(0) {
        return reject("port 0 is not dialable");
    }

    if !allow_lan {
        if let Some(ip) = parsed_literal(host) {
            if is_forbidden_ip(ip, false) {
                return reject("URL targets a private, loopback or reserved address");
            }
        } else if host_looks_lan(host) {
            return reject("URL targets a local hostname");
        }
    }
    Ok(url)
}

fn validate_file_url(url: &Url, context: UrlContext) -> Result<Url, UrlRejection> {
    if context != UrlContext::LocalLibrary {
        return reject("file: URLs are only accepted from the local library");
    }
    match url.host_str() {
        None | Some("") | Some("localhost") => {}
        Some(_) => return reject("remote file: hosts are not allowed"),
    }
    // A Windows drive letter survives as a two-character path prefix (/C:/...).
    let path = url.path();
    if path.len() <= 1 {
        return reject("file: URL has no path");
    }
    Ok(url.clone())
}

/// Rejects header maps that smuggle credentials or proxy overrides.
pub fn sanitize_headers(
    headers: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, UrlRejection> {
    if headers.len() > 16 {
        return reject("too many request headers");
    }
    let mut out = BTreeMap::new();
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if !ALLOWED_HEADERS.contains(&lower.as_str()) {
            return reject(format!("header '{name}' is not allowed"));
        }
        if value.len() > 1024
            || value.contains('\r')
            || value.contains('\n')
            || value.contains('\0')
        {
            return reject(format!("header '{name}' has an unsafe value"));
        }
        out.insert(lower, value.clone());
    }
    Ok(out)
}

/// Log-safe URL: keeps scheme, host and path shape, drops query and fragment
/// (signed stream URLs carry tokens there).
pub fn redact_url(url: &Url) -> String {
    let mut clean = url.clone();
    clean.set_query(None);
    clean.set_fragment(None);
    if url.query().is_some() {
        clean.set_query(Some("redacted"));
    }
    clean.to_string()
}

impl fmt::Display for UrlContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LocalLibrary => f.write_str("local library"),
            Self::DirectUser => f.write_str("user-provided URL"),
            Self::RemotePlugin { .. } => f.write_str("plugin"),
            Self::HostNetwork => f.write_str("host network"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn https_public_host_is_fine_everywhere() {
        for ctx in [
            UrlContext::DirectUser,
            UrlContext::RemotePlugin { allow_lan: false },
            UrlContext::HostNetwork,
        ] {
            let u = validate_url("https://example.com/live/master.m3u8", ctx).unwrap();
            assert_eq!(u.scheme(), "https");
        }
    }

    #[test]
    fn credentials_are_rejected() {
        let err = validate_url(
            "https://user:pass@example.com/a.m3u8",
            UrlContext::DirectUser,
        )
        .unwrap_err();
        assert!(err.message.contains("credentials"));
        let err =
            validate_url("https://user@example.com/a.m3u8", UrlContext::DirectUser).unwrap_err();
        assert!(err.message.contains("credentials"));
    }

    #[test]
    fn forbidden_schemes_are_rejected() {
        for raw in [
            "magnet:?xt=urn:btih:abc",
            "ftp://example.com/movie.mkv",
            "rtmp://example.com/live",
            "javascript:alert(1)",
            "data:text/plain,hello",
            "torrent://example.com/a",
        ] {
            assert!(
                validate_url(raw, UrlContext::DirectUser).is_err(),
                "{raw} must be rejected"
            );
        }
    }

    #[test]
    fn http_allowed_only_for_user_or_explicit_lan() {
        let public = "http://example.com/video.m3u8";
        assert!(validate_url(public, UrlContext::DirectUser).is_ok());
        assert!(validate_url(public, UrlContext::RemotePlugin { allow_lan: false }).is_err());
        assert!(validate_url(public, UrlContext::RemotePlugin { allow_lan: true }).is_err());
        assert!(validate_url(public, UrlContext::HostNetwork).is_err());

        let lan = "http://192.168.1.20:8096/video.m3u8";
        assert!(validate_url(lan, UrlContext::DirectUser).is_ok());
        assert!(validate_url(lan, UrlContext::RemotePlugin { allow_lan: true }).is_ok());
        assert!(validate_url(lan, UrlContext::RemotePlugin { allow_lan: false }).is_err());
    }

    #[test]
    fn private_https_blocks_remote_plugin_and_host_network() {
        for raw in [
            "https://127.0.0.1/a.m3u8",
            "https://10.0.0.5/a.m3u8",
            "https://192.168.0.10/a.m3u8",
            "https://172.16.0.1/a.m3u8",
            "https://169.254.169.254/latest/meta-data",
            "https://[::1]/a",
            "https://[fd00::1]/a",
            "https://[fe80::1]/a",
            "https://localhost/a",
            "https://printer.local/a",
            "https://nas.lan/a",
            "https://100.64.0.1/a",
            "https://0.0.0.0/a",
        ] {
            assert!(
                validate_url(raw, UrlContext::RemotePlugin { allow_lan: false }).is_err(),
                "{raw} must be blocked for plugins"
            );
            assert!(
                validate_url(raw, UrlContext::HostNetwork).is_err(),
                "{raw} must be blocked for host fetcher"
            );
        }
    }

    #[test]
    fn mapped_ipv6_loopback_is_blocked() {
        let mapped: Ipv6Addr = "::ffff:127.0.0.1".parse().unwrap();
        assert!(is_forbidden_ip(IpAddr::V6(mapped), false));
    }

    #[test]
    fn user_may_dial_loopback_for_local_testing() {
        assert!(validate_url("http://127.0.0.1:8080/a.m3u8", UrlContext::DirectUser).is_ok());
    }

    #[test]
    fn file_urls_require_library_context() {
        assert!(validate_url("file:///C:/Movies/a.mkv", UrlContext::LocalLibrary).is_ok());
        assert!(validate_url("file:///home/me/a.mkv", UrlContext::LocalLibrary).is_ok());
        assert!(validate_url("file:///C:/Movies/a.mkv", UrlContext::DirectUser).is_err());
        assert!(validate_url("file://evil.example/share/a.mkv", UrlContext::LocalLibrary).is_err());
    }

    #[test]
    fn library_context_does_not_accept_http() {
        assert!(validate_url("https://example.com/a.mkv", UrlContext::LocalLibrary).is_err());
    }

    #[test]
    fn port_zero_is_rejected() {
        assert!(validate_url("https://example.com:0/a", UrlContext::DirectUser).is_err());
    }

    #[test]
    fn header_allowlist_is_enforced() {
        let mut good = BTreeMap::new();
        good.insert("User-Agent".into(), "SuperpuperCinema/0.1".into());
        good.insert("Range".into(), "bytes=0-".into());
        let clean = sanitize_headers(&good).unwrap();
        assert!(clean.contains_key("user-agent"));
        assert!(clean.contains_key("range"));

        for bad in [
            "Authorization",
            "Cookie",
            "Proxy-Authorization",
            "Host",
            "X-Forwarded-For",
        ] {
            let mut h = BTreeMap::new();
            h.insert(bad.into(), "secret".into());
            assert!(sanitize_headers(&h).is_err(), "{bad} must be rejected");
        }
    }

    #[test]
    fn header_values_cannot_inject_crlf() {
        let mut h = BTreeMap::new();
        h.insert("user-agent".into(), "x\r\nAuthorization: y".into());
        assert!(sanitize_headers(&h).is_err());
    }

    #[test]
    fn redact_url_hides_query_but_keeps_path() {
        let u = Url::parse("https://cdn.example.com/movie/master.m3u8?token=secret#frag").unwrap();
        let r = redact_url(&u);
        assert!(!r.contains("secret"));
        assert!(!r.contains("frag"));
        assert!(r.contains("/movie/master.m3u8"));
    }
}

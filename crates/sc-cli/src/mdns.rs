//! Tiny multicast-DNS (mDNS) responder: advertises ONE fixed name for KADR's
//! LAN gateway, so the TV address is the same bookmarks-friendly URL no matter
//! which phone (or PC) currently hosts KADR.
//!
//! Phone/PC DHCP names differ per device (`S25-…`, `koro4e`, …) and IPs change
//! when a device rejoins Wi-Fi. Instead every KADR gateway claims the shared
//! alias `kadr.local` → its current LAN IPv4. The TV opens
//! `http://kadr.local:<port>/tv` once; when another phone takes over as the
//! host it answers the same name with its own address.
//!
//! Scope: only A queries for `kadr.local` are answered (plus periodic
//! unsolicited announcements); no other DNS names or service records are
//! touched. If the responder cannot bind (port 5353 in use without sharing),
//! KADR keeps working and the UI falls back to the IP/hostname URL.

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub const NAME: &str = "kadr.local";
const GROUP: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
const PORT: u16 = 5353;
const TTL_SECONDS: u32 = 120;
const ANNOUNCE_EVERY: Duration = Duration::from_secs(60);

static ACTIVE: AtomicBool = AtomicBool::new(false);

/// True when the responder thread is bound and announcing `kadr.local`.
pub fn active() -> bool {
    ACTIVE.load(Ordering::Relaxed)
}

fn encode_name(name: &str, out: &mut Vec<u8>) {
    for label in name.split('.') {
        out.push(label.len() as u8);
        out.extend_from_slice(label.as_bytes());
    }
    out.push(0);
}

/// Builds a DNS response with the A record for `kadr.local`.
/// `with_question` echoes the question section (legacy unicast replies).
fn build_response(id: u16, with_question: bool, ip: Ipv4Addr) -> Vec<u8> {
    let mut p = Vec::with_capacity(64);
    p.extend_from_slice(&id.to_be_bytes());
    p.extend_from_slice(&[0x84, 0x00]); // QR=1, AA=1, standard query, no error
    p.extend_from_slice(&(if with_question { 1u16 } else { 0u16 }).to_be_bytes());
    p.extend_from_slice(&1u16.to_be_bytes()); // answer: A record
    p.extend_from_slice(&0u16.to_be_bytes());
    p.extend_from_slice(&0u16.to_be_bytes());
    if with_question {
        encode_name(NAME, &mut p);
        p.extend_from_slice(&1u16.to_be_bytes()); // QTYPE A
        p.extend_from_slice(&1u16.to_be_bytes()); // QCLASS IN
    }
    encode_name(NAME, &mut p);
    p.extend_from_slice(&1u16.to_be_bytes()); // TYPE A
    p.extend_from_slice(&0x8001u16.to_be_bytes()); // CLASS IN + cache-flush
    p.extend_from_slice(&TTL_SECONDS.to_be_bytes());
    p.extend_from_slice(&4u16.to_be_bytes());
    p.extend_from_slice(&ip.octets());
    p
}

/// Returns `(id, asks_for_kadr_a)` for an incoming DNS query, or `None` when
/// the packet is not a standard query or does not ask for our A record.
fn parse_query(buf: &[u8]) -> Option<(u16, bool)> {
    if buf.len() < 12 {
        return None;
    }
    let flags = u16::from_be_bytes([buf[2], buf[3]]);
    if flags & 0x8000 != 0 {
        return None; // a response, not a query
    }
    let opcode = (flags >> 11) & 0x0f;
    if opcode != 0 {
        return None;
    }
    let qd = u16::from_be_bytes([buf[4], buf[5]]);
    let id = u16::from_be_bytes([buf[0], buf[1]]);
    let mut pos = 12usize;
    let mut wants = false;
    for _ in 0..qd {
        let start = pos;
        let mut labels: Vec<String> = Vec::new();
        loop {
            if pos >= buf.len() {
                return Some((id, wants));
            }
            let len = buf[pos] as usize;
            if len == 0 {
                pos += 1;
                break;
            }
            if len & 0xc0 == 0xc0 {
                // compression pointer in a question — skip 2 bytes, stop
                pos += 2;
                break;
            }
            if pos + 1 + len > buf.len() {
                return Some((id, wants));
            }
            labels.push(String::from_utf8_lossy(&buf[pos + 1..pos + 1 + len]).to_ascii_lowercase());
            pos += 1 + len;
        }
        if pos + 4 > buf.len() {
            return Some((id, wants));
        }
        let qtype = u16::from_be_bytes([buf[pos], buf[pos + 1]]);
        let qclass = u16::from_be_bytes([buf[pos + 2], buf[pos + 3]]) & 0x7fff;
        pos += 4;
        let _ = start;
        let name = labels.join(".");
        if (name == NAME || name == "kadr.local.") && qclass == 1 && (qtype == 1 || qtype == 255) {
            wants = true;
        }
    }
    Some((id, wants))
}

/// Starts the responder in a background thread. `local_ip` is the LAN IPv4
/// the A record points to. Returns true when the socket was bound and the
/// thread is announcing. Safe to call once per process; subsequent calls while
/// active just return true.
pub fn start(local_ip: Ipv4Addr) -> bool {
    if ACTIVE.load(Ordering::Relaxed) {
        return true;
    }
    let socket = match bind_socket(local_ip) {
        Some(s) => s,
        None => return false,
    };
    ACTIVE.store(true, Ordering::Relaxed);
    std::thread::Builder::new()
        .name("kadr-mdns".into())
        .spawn(move || run(socket, local_ip))
        .map(|_| true)
        .unwrap_or_else(|_| {
            ACTIVE.store(false, Ordering::Relaxed);
            false
        })
}

fn bind_socket(local_ip: Ipv4Addr) -> Option<UdpSocket> {
    let domain = socket2::Domain::IPV4;
    let sock = socket2::Socket::new(domain, socket2::Type::DGRAM, Some(socket2::Protocol::UDP)).ok()?;
    sock.set_reuse_address(true).ok()?;
    #[cfg(unix)]
    let _ = sock.set_reuse_port(true);
    sock.bind(&SocketAddr::from(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, PORT)).into()).ok()?;
    let std_sock: UdpSocket = sock.into();
    std_sock.join_multicast_v4(&GROUP, &Ipv4Addr::UNSPECIFIED).ok()?;
    let _ = std_sock.set_multicast_loop_v4(true);
    let _ = std_sock.set_multicast_ttl_v4(255);
    // Pin outgoing announcements to the interface that owns the LAN IPv4.
    let _ = sock2(&std_sock).set_multicast_if_v4(&local_ip);
    // `join_multicast_v4` needs the interface; join on the detected address too.
    let _ = std_sock.join_multicast_v4(&GROUP, &local_ip);
    let _ = std_sock.set_read_timeout(Some(Duration::from_millis(200)));
    Some(std_sock)
}

fn sock2(std_sock: &UdpSocket) -> socket2::SockRef<'_> {
    socket2::SockRef::from(std_sock)
}

fn run(socket: UdpSocket, local_ip: Ipv4Addr) {
    let group = SocketAddrV4::new(GROUP, PORT);
    let announcement = build_response(0, false, local_ip);
    let mut last_announce = Instant::now() - ANNOUNCE_EVERY;
    let mut announce_burst = 0u8;
    let mut buf = [0u8; 1500];
    loop {
        let now = Instant::now();
        if now.duration_since(last_announce) >= ANNOUNCE_EVERY || announce_burst > 0 && now.duration_since(last_announce) >= Duration::from_millis(900) {
            let _ = socket.send_to(&announcement, group);
            last_announce = now;
            if announce_burst > 0 {
                announce_burst -= 1;
            } else {
                announce_burst = 2; // two repeats shortly after the periodic one
            }
        }
        match socket.recv_from(&mut buf) {
            Ok((n, src)) => {
                if let Some((id, wants)) = parse_query(&buf[..n]) {
                    if wants {
                        if src.port() == PORT {
                            // Multicast query: answer to the group.
                            let _ = socket.send_to(&build_response(id, false, local_ip), group);
                        } else {
                            // Legacy unicast query: answer to the querier with the question echoed.
                            let _ = socket.send_to(&build_response(id, true, local_ip), src);
                        }
                    }
                }
            }
            Err(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_a_record_for_kadr_local() {
        let ip = Ipv4Addr::new(192, 168, 178, 53);
        let packet = build_response(0x1234, true, ip);
        assert_eq!(&packet[0..2], &[0x12, 0x34]);
        assert_eq!(packet[2], 0x84);
        assert_eq!(u16::from_be_bytes([packet[6], packet[7]]), 1);
        // trailing A record bytes: type 1, class 0x8001, len 4, ip
        let tail = &packet[packet.len() - 14..];
        assert_eq!(tail, &[0, 1, 0x80, 1, 0, 0, 0, TTL_SECONDS as u8, 0, 4, 192, 168, 178, 53]);
    }

    #[test]
    fn parses_queries_for_our_name_and_ignores_others() {
        // Query: kadr.local A IN
        let mut q = vec![0xAB, 0xCD, 0x00, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0];
        encode_name("KADR.local", &mut q);
        q.extend_from_slice(&[0, 1, 0, 1]);
        assert_eq!(parse_query(&q), Some((0xABCD, true)));

        let mut other = vec![0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0];
        encode_name("example.local", &mut other);
        other.extend_from_slice(&[0, 1, 0, 1]);
        assert_eq!(parse_query(&other), Some((0, false)));
        // A response (QR=1) is ignored.
        let mut resp = build_response(0, false, Ipv4Addr::LOCALHOST);
        resp[2] = 0x84;
        assert_eq!(parse_query(&resp), None);
    }
}

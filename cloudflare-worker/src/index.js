// KADR Cloud — облачный relay/хаб ТВ-комнат для постоянной страницы KADR-ТВ.
// Worker + один Durable Object «Hub» (WebSocket Hibernation API, SQLite-backed).
// Видео через DO НЕ гоняется: Durable Object занимается только регистрацией ТВ,
// привязкой телефона по 6-значному коду, командами load/command и состоянием state.
// Медиа-прокси (GET/HEAD /api/cloud/media?u=<https upstream>, /api/cloud/media/<b64url>)
// живёт в stateless-части воркера ДО маршрутизации в DO: он стримит сегменты,
// поддерживает Range/206 и переписывает все URI HLS-плейлистов. Он не читает и не
// пишет комнаты, поэтому не влияет на presence и авто-release (room.last_active).
//
// Протокол (совместим с LAN-хабом /api/cast/* и /tv/ws):
//   POST /api/cloud/tv/register          { token?, name? }        -> { ok, id, tv_token, code, claimed, owner_name }
//   GET  /ws/cloud?role=tv&token=<tv>    WebSocket: hello/load/command/claim/release/forget  <-  state/episode/request/ping
//   POST /api/cloud/claim                { code, name? }          -> { ok, token?, device, receiver }  (Bearer optional)
//   POST /api/cloud/receivers/:id/claim  { code }                 -> { ok, device, receiver }
//   GET  /api/cloud/status | /receivers  (Bearer)                 -> { ok, enabled, cloud, device, receivers[] }
//   POST /api/cloud/receivers/:id/load    (Bearer) load body      -> { ok, delivered, now, state }
//   POST /api/cloud/receivers/:id/command (Bearer) { command, … } -> { ok, delivered, command }
//   POST /api/cloud/receivers/:id/request/clear (Bearer)          -> { ok }
//   POST /api/cloud/receivers/:id/release (Bearer)                -> { ok, receiver }
//   POST /api/cloud/receivers/:id/forget  (Bearer)                -> { ok }
//   GET  /ws/cloud?role=ctl&token=<ctl>   WebSocket контроллера (события state/request/receiver)
//   GET  /api/cloud/health                                        -> { ok, service, rooms, online }
//   GET  /api/cloud/media?u=<urlencoded https>   | /api/cloud/media/<base64url(https)>
//         медиа-прокси: HLS-плейлисты переписываются на прокси, сегменты стримятся как есть.

import { DurableObject } from "cloudflare:workers";
import { QUICK_PAGE_HTML } from "./quick-page.js";

const QUICK_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const QUICK_EXPIRED_HTML =
  '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>KADR · QR устарел</title></head><body style="margin:0;background:#07080a;color:#f4f6f8;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center"><div style="max-width:320px;padding:24px"><div style="font-weight:700;font-size:20px">QR-код устарел</div><div style="margin-top:10px;font-size:14px;line-height:1.55;color:rgba(238,242,246,.62)">Откройте на экране телевизора свежий QR-код и наведите камеру ещё раз.</div></div></body></html>';

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "Content-Type, Authorization",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-max-age": "86400",
};

const MAX_ROOMS = 128;
const MAX_LOAD_BYTES = 64 * 1024;
const MAX_SOURCES = 8;
const MAX_EPISODES = 600;
const MAX_TITLE = 200;
const UNCLAIMED_TTL_MS = 2 * 60 * 60 * 1000;
const CLAIMED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
// Activity timeout of a linked TV. The phone is NOT the source of truth: the KADR app
// polls GET /api/cloud/status every ~7 s and may hold a ctl WebSocket, so phone polls
// and sockets never extend the lifetime of a room. A room is kept alive only by real
// playback on the linked TV: a `state` frame with playing:true (playback), or an
// explicit manual action from the phone (claim / load / command / QR-remote command).
// These touch room.last_active; paused/stopped/ended/error/idle frames and all
// automatic requests do not. ACTIVITY_IDLE_MS after the last touch the Durable Object
// alarm (or sweepInactive() at the start of any fetch) releases the room: the TV gets
// {type:'release', reason:'inactive', code:<new code>} and the old phone token loses
// access (403 on its linked receivers). Default for production: 5 minutes.
// Overridable for local tests via the worker var ACTIVITY_IDLE_MS (Number, ms).
const ACTIVITY_IDLE_MS = 5 * 60 * 1000;
// Extra time before the alarm fires so a playback frame that arrives right at the
// boundary is processed as activity first.
const ACTIVITY_ALARM_GRACE_MS = 2 * 1000;
// Re-arm the alarm only when it drifts more than this from the current deadline
// (avoids a storage alarm write on every playback frame).
const ACTIVITY_ALARM_TOLERANCE_MS = 2500;
const ACTIVITY_IDLE_REASON = "inactive";
// How long a revoked (auto-released) phone token is remembered to answer 403.
const REVOKED_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const QUICK_TTL_MS = 12 * 60 * 60 * 1000;
const QUICK_KEY_RE = /^[0-9a-f]{32}$/;
const COMMANDS = ["play", "pause", "toggle", "seek", "seek_by", "next", "prev", "next_episode", "episode", "audio", "stop", "volume", "mute"];
const STATUSES = ["idle", "loading", "buffering", "playing", "paused", "ended", "error", "unsupported"];

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Cloud media proxy (HLS/DASH/MP4 relay with playlist rewriting). It is handled
    // in the stateless worker BEFORE the generic CORS/DO routing, so media traffic
    // never wakes the Hub and never touches presence / room.last_active.
    if (url.pathname === "/api/cloud/media" || url.pathname.startsWith("/api/cloud/media/")) {
      return await handleMediaProxy(request, url, env);
    }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const p = url.pathname;
    if (!(p.startsWith("/api/cloud/") || p === "/api/cloud" || p === "/ws/cloud" || p.startsWith("/r/"))) {
      return jsonResp({ error: "not found" }, 404);
    }
    const stub = env.HUB.get(env.HUB.idFromName("global"));
    const headers = new Headers(request.headers);
    headers.set("x-kadr-ip", request.headers.get("cf-connecting-ip") || "");
    headers.set("x-kadr-origin", request.headers.get("origin") || "");
    return stub.fetch(new Request(request.url, { method: request.method, headers, body: request.body }));
  },
};

/* ─────────────────────────── облачный медиа-прокси ───────────────────────────
 * GET/HEAD /api/cloud/media?u=<url-encoded https upstream>
 * GET/HEAD /api/cloud/media/<base64url(https upstream)>
 *
 * The cloud TV page is served over https and cannot reach the phone's LAN
 * resolver, while CDNs reject cross-origin playback (CORS/Referer/signature).
 * This relay fetches the upstream from Cloudflare, streams segments through
 * untouched (Range/206 supported) and rewrites every URI in HLS playlists to
 * absolute proxied URLs. SSRF guards: only https on the default port, no
 * credentials, private/loopback/link-local literal hosts rejected, every
 * redirect hop re-validated, redirect count capped. Cookies/Authorization are
 * never forwarded upstream.
 */
const MEDIA_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Range, Content-Type, Accept, If-Range",
  "access-control-expose-headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
  "access-control-max-age": "86400",
};
const MEDIA_MAX_REDIRECTS = 6;
const MEDIA_TIMEOUT_MS = 30000;
const MEDIA_PLAYLIST_MAX_BYTES = 2 * 1024 * 1024;
const MEDIA_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function mediaError(error, status) {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...MEDIA_CORS,
    },
  });
}

function ipv4Blocked(a, b, c) {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true; // this-net, private, loopback, multicast/reserved
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  return false;
}

function ipv6Blocked(h) {
  // h: lowercase IPv6 literal without brackets, may contain an embedded dotted quad.
  let text = h;
  let tail = [];
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (dotted) {
    const p = dotted.slice(1).map((x) => Number(x));
    if (p.some((x) => x > 255)) return true;
    tail = [(p[0] << 8) | p[1], (p[2] << 8) | p[3]];
    text = text.slice(0, -dotted[0].length).replace(/:$/, "") + ":";
  }
  const halves = text.split("::");
  if (halves.length > 2) return true;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const all = [...head, ...tail, ...rest].map((x) => (/^[0-9a-f]{1,4}$/i.test(x) ? parseInt(x, 16) : NaN));
  if (all.some((x) => Number.isNaN(x))) return true;
  let g;
  if (halves.length === 2) {
    const missing = 8 - all.length;
    if (missing < 1) return true;
    g = [...head.map((x) => parseInt(x, 16)), ...new Array(missing).fill(0), ...tail, ...rest.map((x) => parseInt(x, 16))];
  } else {
    if (all.length !== 8) return true;
    g = all;
  }
  const [a, b, c, d, e, f] = g;
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0) return true; // ::, ::1, IPv4-compatible ::/96
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0xffff) return ipv4Blocked(f >> 8, f & 255, 0); // ::ffff:0:0/96
  if (a === 0x64 && b === 0xff9b) return ipv4Blocked(g[6] >> 8, g[6] & 255, 0); // NAT64 64:ff9b::/96
  if (a === 0x2002) return ipv4Blocked(b >> 8, b & 255, c >> 8); // 6to4 embeds IPv4
  if ((a & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((a & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((a & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((a & 0xff00) === 0xff00) return true; // multicast
  if (a === 0x2001 && b === 0x0db8) return true; // documentation
  if (a === 0x2001 && b === 0) return true; // Teredo
  return false;
}

/** True for hosts that must never be fetched by the public relay. Hostnames are
 *  checked by name (localhost, .local, .internal, single-label); IP literals are
 *  checked by full range. DNS names resolving to private addresses are also
 *  refused by Cloudflare's own fetch (it does not route to private networks). */
function isBlockedMediaHost(hostname) {
  let h = String(hostname || "").toLowerCase().replace(/\.+$/, "");
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".localdomain")) return true;
  if (h.endsWith(".internal") || h.endsWith(".home.arpa") || h.endsWith(".lan") || h.endsWith(".intranet") || h.endsWith(".localnet")) return true;
  if (h === "metadata" || h === "metadata.google.internal") return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const p = v4.slice(1).map((x) => Number(x));
    if (p.some((x) => x > 255)) return true;
    return ipv4Blocked(p[0], p[1], p[2]);
  }
  if (h.includes(":")) return ipv6Blocked(h);
  if (!h.includes(".")) return true; // single-label intranet name
  return false;
}

/** Only https:// on the default port, without embedded credentials, on a public host. */
function parseMediaUpstream(raw) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    return { error: "bad_url", status: 400 };
  }
  if (u.protocol !== "https:") return { error: "https_only", status: 400 };
  if (u.username || u.password) return { error: "credentials_not_allowed", status: 400 };
  if (u.port && u.port !== "443") return { error: "port_not_allowed", status: 400 };
  if (isBlockedMediaHost(u.hostname)) return { error: "forbidden_host", status: 403 };
  return { url: u };
}

function mediaTargetFromUrl(url) {
  const p = url.pathname;
  if (p === "/api/cloud/media") return url.searchParams.get("u") || "";
  const prefix = "/api/cloud/media/";
  if (!p.startsWith(prefix)) return "";
  const token = p.slice(prefix.length);
  if (!/^[A-Za-z0-9_-]{1,4096}$/.test(token)) return "";
  try {
    const b64 = token.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

function isPlaylistResponse(contentType, upstreamUrl, originalUrl) {
  if (/mpegurl/i.test(contentType || "")) return true;
  if (/\.m3u8$/i.test(upstreamUrl.pathname)) return true;
  if (originalUrl && /\.m3u8$/i.test(originalUrl.pathname)) return true;
  return false;
}

function rewriteHlsPlaylist(text, baseUrl, proxyBase) {
  const wrap = (raw) => {
    const s = String(raw || "").trim();
    if (!s) return raw;
    let abs;
    try {
      abs = new URL(s, baseUrl);
    } catch {
      return raw;
    }
    if (abs.protocol !== "https:") return raw; // only https is fetchable through the relay
    if (abs.origin === proxyBase.origin && abs.pathname === proxyBase.pathname) return raw; // already proxied
    return proxyBase.href + "?u=" + encodeURIComponent(abs.href);
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) return line.replace(/URI="([^"]*)"/g, (m, uri) => 'URI="' + wrap(uri) + '"');
      return wrap(trimmed);
    })
    .join("\n");
}

async function handleMediaProxy(request, url, env) {
  const method = request.method;
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: MEDIA_CORS });
  if (method !== "GET" && method !== "HEAD") {
    return mediaError("method_not_allowed", 405);
  }
  const rawTarget = mediaTargetFromUrl(url).trim();
  if (!rawTarget) return mediaError("missing_url", 400);
  const parsed = parseMediaUpstream(rawTarget);
  if (parsed.error) return mediaError(parsed.error, parsed.status);

  const origin = String((env && env.PUBLIC_ORIGIN) || url.origin).replace(/\/+$/, "");
  const proxyBase = new URL(origin + "/api/cloud/media");
  const rangeHeader = request.headers.get("range");
  const ifRangeHeader = request.headers.get("if-range");
  const userAgent = request.headers.get("user-agent") || MEDIA_UA;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, MEDIA_TIMEOUT_MS);

  let upstream = null;
  let upstreamUrl = parsed.url;
  try {
    for (let hop = 0; hop <= MEDIA_MAX_REDIRECTS; hop++) {
      const headers = new Headers();
      headers.set("user-agent", userAgent);
      headers.set("accept", "*/*");
      headers.set("accept-language", "ru,en;q=0.8");
      // NOTE: the Workers runtime stamps every outbound subrequest with `Cf-Worker: <zone>`
      // and does not let the script remove it; some CDNs (interkh/kinokrad, ashdi) answer
      // 424/403 to it. Nothing to do at this layer — the browser-style fallback UA is used.
      if (rangeHeader) headers.set("range", rangeHeader);
      if (ifRangeHeader) headers.set("if-range", ifRangeHeader);
      let res;
      try {
        res = await fetch(upstreamUrl.href, { method, headers, redirect: "manual", signal: controller.signal });
      } catch {
        if (timedOut) return mediaError("upstream_timeout", 504);
        return mediaError("upstream_unreachable", 502);
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (location) {
          if (hop >= MEDIA_MAX_REDIRECTS) {
            try { if (res.body) await res.body.cancel(); } catch { /* ignore */ }
            return mediaError("too_many_redirects", 502);
          }
          let next;
          try {
            next = new URL(location, upstreamUrl);
          } catch {
            try { if (res.body) await res.body.cancel(); } catch { /* ignore */ }
            return mediaError("bad_redirect", 502);
          }
          const nextParsed = parseMediaUpstream(next.href);
          if (nextParsed.error) {
            try { if (res.body) await res.body.cancel(); } catch { /* ignore */ }
            return mediaError("redirect_" + nextParsed.error, nextParsed.status === 400 ? 403 : nextParsed.status);
          }
          try { if (res.body) await res.body.cancel(); } catch { /* ignore */ }
          upstreamUrl = nextParsed.url;
          continue;
        }
      }
      upstream = res;
      break;
    }
  } finally {
    clearTimeout(timer);
  }
  if (!upstream) return mediaError("too_many_redirects", 502);

  const contentType = (upstream.headers.get("content-type") || "").toLowerCase();
  const playlist = isPlaylistResponse(contentType, upstreamUrl, parsed.url);
  if (playlist && upstream.status === 200 && method === "GET") {
    const declared = Number(upstream.headers.get("content-length") || "0");
    if (Number.isFinite(declared) && declared > MEDIA_PLAYLIST_MAX_BYTES) {
      try { if (upstream.body) await upstream.body.cancel(); } catch { /* ignore */ }
      return mediaError("playlist_too_large", 502);
    }
    let text;
    try {
      text = await upstream.text();
    } catch {
      return mediaError("upstream_read_failed", 502);
    }
    if (text.length > MEDIA_PLAYLIST_MAX_BYTES) return mediaError("playlist_too_large", 502);
    const rewritten = rewriteHlsPlaylist(text, upstreamUrl, proxyBase);
    const outType = /mpegurl/i.test(contentType) ? contentType : "application/vnd.apple.mpegurl; charset=utf-8";
    return new Response(rewritten, {
      status: 200,
      headers: {
        "content-type": outType,
        "cache-control": "no-store",
        ...MEDIA_CORS,
      },
    });
  }

  // Ordinary resource (TS/M4S/MP4/key/…): stream the body without buffering it.
  const out = new Headers(MEDIA_CORS);
  for (const name of ["content-type", "content-length", "accept-ranges", "content-range", "etag", "last-modified", "content-encoding"]) {
    const value = upstream.headers.get(name);
    if (value !== null) out.set(name, value);
  }
  out.set("cache-control", playlist ? "no-store" : upstream.headers.get("cache-control") || "public, max-age=60");
  const noBody = method === "HEAD" || upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
  return new Response(noBody ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  });
}

function nowMs() {
  return Date.now();
}
function iso(t) {
  return new Date(t || nowMs()).toISOString();
}
function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  let s = "";
  for (let i = 0; i < a.length; i++) s += a[i].toString(16).padStart(2, "0");
  return s;
}
function randomCode() {
  const a = new Uint16Array(1);
  crypto.getRandomValues(a);
  return String(a[0] % 1000000).padStart(6, "0");
}
async function sha256hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s)));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}
function cleanStr(v, max) {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : undefined;
}
function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
function int(v, lo, hi) {
  const n = num(v);
  if (n === undefined) return undefined;
  const i = Math.trunc(n);
  return i >= lo && i <= hi ? i : undefined;
}
function idleState(prev) {
  return {
    status: "idle",
    position: 0,
    duration: 0,
    playing: false,
    volume: prev && num(prev.volume) !== undefined ? prev.volume : 1,
    muted: prev ? Boolean(prev.muted) : false,
    engine: "none",
    error: null,
    audio_tracks: [],
    audio_index: -1,
    updated_at: iso(),
  };
}
function bad(error, status = 400) {
  const e = new Error(error);
  e.status = status;
  return e;
}

/* ───────────────────────────── валидация load ───────────────────────────── */

function isHttpsUrl(u) {
  return typeof u === "string" && /^https:\/\/[^\s]+$/i.test(u);
}
function cleanSource(src) {
  if (!src || typeof src !== "object") return null;
  const url = typeof src.url === "string" ? src.url.trim() : "";
  if (!isHttpsUrl(url)) return null;
  const out = { url: url.slice(0, 2048) };
  const label = cleanStr(src.label, 60);
  if (label) out.label = label;
  return out;
}
function cleanStream(stream) {
  if (!stream || typeof stream !== "object") return null;
  const raw = Array.isArray(stream.sources) ? stream.sources : [];
  const sources = [];
  for (const s of raw) {
    if (sources.length >= MAX_SOURCES) break;
    const c = cleanSource(s);
    if (c && !sources.some((x) => x.url === c.url)) sources.push(c);
  }
  if (!sources.length) return null;
  const out = { sources };
  const kind = cleanStr(stream.kind, 16);
  const protocol = cleanStr(stream.protocol, 16);
  const quality = cleanStr(stream.quality, 40);
  const provider = cleanStr(stream.provider, 80);
  if (kind) out.kind = kind;
  if (protocol) out.protocol = protocol;
  if (quality) out.quality = quality;
  if (provider) out.provider = provider;
  const sp = num(stream.start_position);
  if (sp !== undefined && sp > 1 && sp <= 604800) out.start_position = Math.round(sp * 1000) / 1000;
  return out;
}
function cleanItem(item) {
  if (!item || typeof item !== "object") return null;
  const title = cleanStr(item.title, MAX_TITLE);
  if (!title) return null;
  const out = { title };
  const subtitle = cleanStr(item.subtitle, MAX_TITLE);
  const titleId = cleanStr(item.title_id, 120);
  const kind = cleanStr(item.kind, 16);
  const year = cleanStr(item.year, 8);
  const poster = typeof item.poster === "string" && (/^https:\/\//i.test(item.poster) || item.poster.startsWith("/")) ? item.poster.slice(0, 1024) : undefined;
  if (subtitle) out.subtitle = subtitle;
  if (titleId) out.title_id = titleId;
  if (kind) out.kind = kind;
  if (year) out.year = year;
  if (poster) out.poster = poster;
  const season = int(item.season, 0, 1000);
  const episode = int(item.episode, 0, 10000);
  if (season !== undefined) out.season = season;
  if (episode !== undefined) out.episode = episode;
  return out;
}
/** Cloud TV page is HTTPS and has no LAN proxy: only https:// video URLs work. */
function cleanLoad(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad("load payload must be a JSON object");
  let size = 0;
  try {
    size = JSON.stringify(input).length;
  } catch {
    throw bad("load payload is not serializable");
  }
  if (size > MAX_LOAD_BYTES) throw bad("load payload is too large");
  const rawSources = input.stream && Array.isArray(input.stream.sources) ? input.stream.sources : [];
  if (rawSources.some((s) => s && typeof s.url === "string" && (/^http:\/\//i.test(s.url.trim()) || s.url.trim().startsWith("/")))) {
    throw bad("cloud_https_only");
  }
  const item = cleanItem(input.item);
  if (!item) throw bad("item.title is required");
  const stream = cleanStream(input.stream);
  if (!stream) throw bad("stream.sources must contain at least one https:// URL");
  const out = { item, stream };
  const episodes = [];
  if (Array.isArray(input.episodes)) {
    for (const ep of input.episodes) {
      if (episodes.length >= MAX_EPISODES) break;
      if (!ep || typeof ep !== "object") continue;
      const e = {};
      const season = int(ep.season, 0, 1000);
      const episode = int(ep.episode, 0, 10000);
      if (season !== undefined) e.season = season;
      if (episode !== undefined) e.episode = episode;
      const title = cleanStr(ep.title, MAX_TITLE);
      const subtitle = cleanStr(ep.subtitle, MAX_TITLE);
      if (title) e.title = title;
      if (subtitle) e.subtitle = subtitle;
      if (ep.stream) {
        const st = cleanStream(ep.stream);
        if (st) e.stream = st;
      }
      if (episodes.length < MAX_EPISODES) episodes.push(e);
    }
  }
  if (episodes.length) out.episodes = episodes;
  if (Array.isArray(input.audio_tracks)) {
    const tracks = [];
    for (const t of input.audio_tracks) {
      if (tracks.length >= 32) break;
      if (!t || typeof t !== "object") continue;
      const label = cleanStr(t.label, 80) || "Дорожка " + (tracks.length + 1);
      const lang = cleanStr(t.lang, 16) || "";
      tracks.push({ label, lang });
    }
    if (tracks.length) out.audio_tracks = tracks;
  }
  const sourceLabel = cleanStr(input.source_label, 120);
  if (sourceLabel) out.source_label = sourceLabel;
  return out;
}
function nowSummary(load) {
  const it = load.item || {};
  const st = load.stream || {};
  return {
    title: it.title || null,
    subtitle: it.subtitle || null,
    title_id: it.title_id || null,
    kind: it.kind || null,
    year: it.year || null,
    poster: it.poster || null,
    season: it.season === undefined ? null : it.season,
    episode: it.episode === undefined ? null : it.episode,
    quality: st.quality || null,
    provider: st.provider || null,
    stream_kind: st.kind || st.protocol || null,
    source_label: load.source_label || null,
    primary_url: (st.sources && st.sources[0] && st.sources[0].url) || null,
    episodes_count: Array.isArray(load.episodes) ? load.episodes.length : 0,
  };
}

function buildCommandFrame(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("command payload must be a JSON object");
  const command = typeof body.command === "string" ? body.command : typeof body.action === "string" ? body.action : "";
  if (!COMMANDS.includes(command)) throw bad("unsupported command '" + String(command).slice(0, 24) + "'");
  const frame = { type: "command", command };
  if (command === "seek") {
    const position = num(body.position);
    if (position === undefined || position < 0 || position > 604800) throw bad("field 'position' must be between 0 and 604800");
    frame.position = position;
  } else if (command === "seek_by") {
    const delta = num(body.delta);
    if (delta === undefined || delta < -3600 || delta > 3600) throw bad("field 'delta' must be between -3600 and 3600 seconds");
    frame.delta = delta;
  } else if (command === "episode" || command === "next_episode") {
    const season = int(body.season, 0, 1000);
    const episode = int(body.episode, 0, 10000);
    const delta = int(body.delta, -100, 100);
    if (season !== undefined) frame.season = season;
    if (episode !== undefined) frame.episode = episode;
    if (delta !== undefined) frame.delta = delta;
  } else if (command === "audio") {
    const index = int(body.index, 0, 64);
    if (index === undefined) throw bad("command 'audio' requires 'index'");
    frame.index = index;
  } else if (command === "volume") {
    const volume = num(body.volume);
    if (volume === undefined || volume < 0 || volume > 1) throw bad("field 'volume' must be between 0 and 1");
    frame.volume = volume;
  } else if (command === "mute") {
    if (typeof body.muted !== "boolean") throw bad("command 'mute' requires 'muted'");
    frame.muted = body.muted;
  }
  return frame;
}

/* ───────────────────────────── Durable Object Hub ───────────────────────────── */

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.rooms = new Map();
    this.ctrls = new Map();
    this.tvIndex = new Map(); // tv_token_hash -> room id
    this.ctlIndex = new Map(); // ctrl_token_hash -> ctrl id
    this.rl = new Map(); // rate limit buckets (in-memory)
    this.loaded = false;
    ctx.blockConcurrencyWhile(async () => {
      await this.loadDoc();
    });
  }

  async loadDoc() {
    if (this.loaded) return;
    try {
      const doc = await this.ctx.storage.get("doc");
      if (doc && typeof doc === "object") {
        this.rooms = new Map(Object.entries(doc.rooms || {}));
        this.ctrls = new Map(Object.entries(doc.ctrls || {}));
        this.tvIndex = new Map(Object.entries(doc.tvIndex || {}));
        this.ctlIndex = new Map(Object.entries(doc.ctlIndex || {}));
      }
    } catch {
      /* start with an empty hub */
    }
    this.loaded = true;
  }

  async save() {
    const rooms = {};
    for (const [id, r] of this.rooms) {
      const copy = { ...r };
      delete copy.conn; // never persisted
      rooms[id] = copy;
    }
    await this.ctx.storage.put("doc", {
      rooms,
      ctrls: Object.fromEntries(this.ctrls),
      tvIndex: Object.fromEntries(this.tvIndex),
      ctlIndex: Object.fromEntries(this.ctlIndex),
    });
  }

  tvSockets(roomId) {
    try {
      return this.ctx.getWebSockets("tv:" + roomId);
    } catch {
      return [];
    }
  }
  ctlSockets(deviceId) {
    try {
      return this.ctx.getWebSockets("ctl:" + deviceId);
    } catch {
      return [];
    }
  }
  online(roomId) {
    const sockets = this.tvSockets(roomId);
    for (const ws of sockets) {
      try {
        const st = ws.readyState;
        if (st === undefined || st === null || st === 1) return true;
      } catch {
        return true;
      }
    }
    return false;
  }
  quickSockets(roomId) {
    try {
      return this.ctx.getWebSockets("quick:" + roomId);
    } catch {
      return [];
    }
  }
  quickInfo(room) {
    return {
      id: room.id,
      name: room.name,
      online: this.online(room.id),
      claimed: Boolean(room.owner),
      owner_name: room.owner ? room.owner.name : null,
    };
  }
  async issueQuick(room) {
    const key = randomHex(16);
    room.quick_hash = await sha256hex(key);
    room.quick_expires_at = nowMs() + QUICK_TTL_MS;
    return key;
  }
  async quickRoom(key) {
    if (typeof key !== "string" || !QUICK_KEY_RE.test(key)) return null;
    const hash = await sha256hex(key);
    const now = nowMs();
    for (const room of this.rooms.values()) {
      if (room.quick_hash === hash && room.quick_expires_at > now) return room;
    }
    return null;
  }
  // Revoke every open quick-remote socket of a room (key rotation/forget).
  revokeQuick(roomId, reason) {
    for (const ws of this.quickSockets(roomId)) {
      this.wsSend(ws, { type: "revoked", reason });
      try {
        ws.close(4001, "revoked");
      } catch {
        /* already closed */
      }
    }
  }
  async quickGrant(room) {
    // A new QR on the TV screen supersedes the old one: old phones lose access.
    if (room.quick_hash) this.revokeQuick(room.id, "rotated");
    const key = await this.issueQuick(room);
    return { quick_path: "/r/" + key, quick_expires_at: iso(room.quick_expires_at) };
  }

  wsSend(ws, frame) {
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }
  sendTv(roomId, frame) {
    let delivered = false;
    for (const ws of this.tvSockets(roomId)) {
      if (this.wsSend(ws, frame)) delivered = true;
    }
    return delivered;
  }
  sendCtl(deviceId, frame) {
    if (!deviceId) return;
    for (const ws of this.ctlSockets(deviceId)) this.wsSend(ws, frame);
  }
  broadcastEvent(room, frame) {
    if (room.owner && room.owner.device_id) this.sendCtl(room.owner.device_id, frame);
    this.broadcastQuick(room, frame);
  }
  // Quick-remote sockets only ever see safe, code-free updates for their room.
  broadcastQuick(room, frame, onlineOverride) {
    const sockets = this.quickSockets(room.id);
    if (!sockets.length || !frame) return;
    let out = null;
    if (frame.type === "state") out = { type: "state", state: frame.state };
    else if (frame.type === "episode") out = { type: "now", now: room.now };
    else if (frame.type === "receiver") {
      const receiver = this.quickInfo(room);
      if (onlineOverride === false) receiver.online = false;
      out = { type: "status", receiver, state: room.state, now: room.now };
    }
    if (!out) return;
    for (const ws of sockets) this.wsSend(ws, out);
  }

  info(room, deviceId) {
    const mine = Boolean(room.owner && deviceId && room.owner.device_id === deviceId);
    const trusted = mine || deviceId === "host" || deviceId === undefined || deviceId === null;
    return {
      id: room.id,
      name: room.name,
      code: trusted ? room.code : null,
      claimed: Boolean(room.owner),
      mine,
      owner_name: room.owner ? room.owner.name : null,
      online: this.online(room.id),
      state: room.state,
      now: room.now,
      pending_request: room.pending,
      created_at: iso(room.created_at),
      last_seen: iso(room.last_seen),
    };
  }

  rateOk(bucket, limit, windowMs) {
    const now = nowMs();
    const key = bucket;
    let list = this.rl.get(key);
    if (!list) {
      list = [];
      this.rl.set(key, list);
    }
    while (list.length && now - list[0] > windowMs) list.shift();
    if (list.length >= limit) return false;
    list.push(now);
    return true;
  }

  async prune() {
    const now = nowMs();
    let changed = false;
    for (const [id, r] of Array.from(this.rooms)) {
      const offline = !this.online(id);
      const ttl = r.owner ? CLAIMED_TTL_MS : UNCLAIMED_TTL_MS;
      if (offline && now - r.last_seen > ttl) {
        this.rooms.delete(id);
        this.tvIndex.delete(r.tv_token_hash);
        changed = true;
      }
    }
    // Forget revoked phone tokens after a day (their 403 tombstones are not kept forever).
    for (const [id, c] of Array.from(this.ctrls)) {
      if (c && c.revoked && now - c.revoked > REVOKED_TOKEN_TTL_MS) {
        this.ctrls.delete(id);
        for (const [hash, cid] of Array.from(this.ctlIndex)) if (cid === id) this.ctlIndex.delete(hash);
        changed = true;
      }
    }
    if (this.rooms.size > MAX_ROOMS) {
      const candidates = Array.from(this.rooms.values())
        .filter((r) => !this.online(r.id))
        .sort((a, b) => (a.owner ? 1 : 0) - (b.owner ? 1 : 0) || a.last_seen - b.last_seen);
      for (const r of candidates) {
        if (this.rooms.size <= MAX_ROOMS) break;
        this.rooms.delete(r.id);
        this.tvIndex.delete(r.tv_token_hash);
        changed = true;
      }
    }
    return changed;
  }

  async authController(request) {
    const raw = request.headers.get("authorization") || "";
    const m = /^Bearer\s+([A-Za-z0-9_-]{16,128})$/i.exec(raw.trim());
    if (!m) return null;
    const hash = await sha256hex(m[1]);
    const id = this.ctlIndex.get(hash);
    if (!id) return null;
    const ctrl = this.ctrls.get(id);
    if (!ctrl) return null;
    if (ctrl.revoked) throw bad("this phone was unlinked after inactivity: pair it again with the new code from the TV screen", 403);
    ctrl.last_seen = nowMs();
    // NOTE: phone presence (last_seen, ctl WebSocket, status polls) is informational
    // only. It never touches room.last_active and never arms the idle alarm.
    return ctrl;
  }

  /* ──────────────────────── активность ТВ (реальное воспроизведение) и авто-release ──────────────────────── */

  /** Idle timeout in ms: ACTIVITY_IDLE_MS from the DO env var, else the 5-minute default. */
  activityIdleMs() {
    const v = Number(this.env && this.env.ACTIVITY_IDLE_MS);
    return Number.isFinite(v) && v >= 1000 ? v : ACTIVITY_IDLE_MS;
  }
  /** Start of the current inactivity window: last real activity, or claim time for legacy rooms. */
  roomActivityAt(room) {
    const la = Number(room && room.last_active);
    if (Number.isFinite(la) && la > 0) return la;
    const since = Number(room && room.owner && room.owner.since);
    if (Number.isFinite(since) && since > 0) return since;
    const seen = Number(room && room.last_seen);
    return Number.isFinite(seen) ? seen : 0;
  }
  /** True when a linked room has had no real activity for ACTIVITY_IDLE_MS. */
  roomInactive(room, now) {
    return Boolean(room && room.owner) && now - this.roomActivityAt(room) >= this.activityIdleMs();
  }
  /**
   * Register real activity on a linked room (TV state frame with playing:true, or an
   * explicit manual phone action: claim/load/command/QR command). Unlinked rooms are
   * ignored. Persisted with the room; the alarm is re-armed afterwards by the caller.
   */
  touchActivity(room, now = nowMs()) {
    if (!room || !room.owner) return false;
    const prev = this.roomActivityAt(room);
    // Never move the window backwards (stale alarm / clock jitter).
    room.last_active = Math.max(prev, now);
    room.owner.active_at = room.last_active;
    return true;
  }
  /** Earliest moment any linked room becomes stale, or null when nobody owns a TV. */
  alarmDeadline() {
    let at = null;
    for (const room of this.rooms.values()) {
      if (!room.owner) continue;
      const deadline = this.roomActivityAt(room) + this.activityIdleMs() + ACTIVITY_ALARM_GRACE_MS;
      if (at === null || deadline < at) at = deadline;
    }
    return at;
  }
  /** Make sure a Durable Object alarm exists to run sweepInactive() without a request. */
  async ensureAlarm(now = nowMs()) {
    try {
      const at = this.alarmDeadline();
      const cur = await this.ctx.storage.getAlarm();
      if (at === null) {
        if (cur !== null && cur !== undefined) await this.ctx.storage.deleteAlarm();
        return;
      }
      if (cur === null || cur === undefined || Math.abs(cur - at) > ACTIVITY_ALARM_TOLERANCE_MS) {
        await this.ctx.storage.setAlarm(Math.max(at, now + 1000));
      }
    } catch {
      /* alarms are best effort: sweepInactive() runs on every fetch/alarm too */
    }
  }
  /**
   * Drop ownership and playback: TV returns to the waiting screen with a fresh code.
   * For automatic release (reason "inactive") the one-shot phone token issued by the
   * claim is revoked: the linked receivers then answer 403 for the old phone.
   */
  async releaseRoom(room, reason) {
    const previousOwner = room.owner;
    room.owner = null;
    let code = randomCode();
    for (let i = 0; i < 8 && code === room.code; i++) code = randomCode();
    room.code = code;
    room.pending = null;
    room.load = null;
    room.now = null;
    room.state = idleState(room.state);
    const now = nowMs();
    room.last_seen = now;
    room.last_active = 0;
    if (reason === ACTIVITY_IDLE_REASON && previousOwner && previousOwner.device_id) {
      // The old phone loses access: its token stays known but revoked, so every later
      // request with it is answered with 403 (status, load, command, ctl WS…). A claim
      // with a fresh code from the TV issues a new token even if the old one is sent.
      const old = this.ctrls.get(previousOwner.device_id);
      if (old) {
        old.revoked = now;
        old.last_seen = now;
      }
    }
    await this.save();
    this.sendTv(room.id, { type: "release", reason, code: room.code });
    this.broadcastQuick(room, { type: "receiver" });
    if (reason === ACTIVITY_IDLE_REASON && previousOwner && previousOwner.device_id) {
      const notice = { type: "released", receiver_id: room.id, reason };
      for (const ws of this.ctlSockets(previousOwner.device_id)) {
        this.wsSend(ws, notice);
        try {
          ws.close(4001, "released");
        } catch {
          /* already closed */
        }
      }
    }
    // Deal with the alarm right away: re-arm for the next deadline or clear it when
    // no room is owned anymore.
    await this.ensureAlarm(now);
    return true;
  }
  /** Auto-release every linked room without real activity for ACTIVITY_IDLE_MS. */
  async sweepInactive(now = nowMs()) {
    let released = 0;
    for (const room of Array.from(this.rooms.values())) {
      if (!this.roomInactive(room, now)) continue;
      await this.releaseRoom(room, ACTIVITY_IDLE_REASON);
      released += 1;
    }
    return released;
  }
  /** Durable Object alarm: release inactive TVs, then re-arm or clear the alarm. */
  async alarm() {
    await this.loadDoc();
    const now = nowMs();
    try {
      await this.sweepInactive(now);
    } finally {
      await this.ensureAlarm(nowMs());
    }
  }

  ownerRoom(ctrl, roomId) {
    const room = this.rooms.get(roomId);
    if (!room) throw bad("unknown receiver", 404);
    if (!room.owner || room.owner.device_id !== ctrl.id) throw bad("receiver is not linked to this controller", 403);
    return room;
  }

  /* ───────────────────────────── HTTP ───────────────────────────── */

  async fetch(request) {
    await this.loadDoc();
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return jsonResp({ error: "bad request" }, 400);
    }
    const path = url.pathname;
    const method = request.method;
    try {
      if (path === "/ws/cloud") {
        if (method !== "GET") return jsonResp({ error: "method not allowed" }, 405);
        return await this.handleWs(request, url);
      }
      const qws = /^\/r\/([0-9a-f]{32})\/ws$/.exec(path);
      if (qws && method === "GET") return await this.quickWs(request, qws[1]);
      const qp = /^\/r\/([0-9a-f]{32})\/?$/.exec(path);
      if (qp && method === "GET") return await this.quickPage(request, qp[1]);
      if (path === "/api/cloud/health" && method === "GET") {
        let online = 0;
        for (const id of this.rooms.keys()) if (this.online(id)) online += 1;
        return jsonResp({ ok: true, service: "kadr-cloud", rooms: this.rooms.size, online });
      }
      // Reconcile first: alarms can be delayed, so any request (a phone status poll, a
      // TV frame, a claim…) sweeps rooms whose playback activity is older than
      // ACTIVITY_IDLE_MS before it is served.
      await this.sweepInactive(nowMs());
      const pruned = await this.prune();
      if (pruned) await this.save();
      if (path === "/api/cloud/tv/register" && method === "POST") return await this.tvRegister(request);
      if (path === "/api/cloud/claim" && method === "POST") return await this.claim(request, null);
      if (path === "/api/cloud/status" && method === "GET") return await this.status(request);
      if (path === "/api/cloud/receivers" && method === "GET") return await this.status(request);
      const m = /^\/api\/cloud\/receivers\/([A-Za-z0-9_-]{1,40})(?:\/([a-z/]+))?$/.exec(path);
      if (m) {
        const roomId = m[1];
        const action = m[2] || "";
        if (action === "claim" && method === "POST") return await this.claim(request, roomId);
        if (method !== "POST") return jsonResp({ error: "method not allowed" }, 405);
        const ctrl = await this.authController(request);
        if (!ctrl) return jsonResp({ error: "pair this phone with KADR first" }, 401);
        if (action === "load") return await this.load(ctrl, roomId, request);
        if (action === "command") return await this.command(ctrl, roomId, request);
        if (action === "request/clear") return await this.clearRequest(ctrl, roomId);
        if (action === "release") return await this.release(ctrl, roomId);
        if (action === "forget") return await this.forget(ctrl, roomId);
      }
      return jsonResp({ error: "unknown cloud endpoint" }, 404);
    } catch (e) {
      const status = e && e.status ? e.status : 500;
      const msg = e && e.status ? e.message : "internal_error";
      return jsonResp({ error: String(msg || "error") }, status);
    }
  }

  async readJson(request) {
    const text = await request.text();
    if (!text || text.length > MAX_LOAD_BYTES + 4096) throw bad("request body is too large or empty");
    try {
      return JSON.parse(text);
    } catch {
      throw bad("request body must be valid JSON");
    }
  }

  async tvRegister(request) {
    const ip = request.headers.get("x-kadr-ip") || "local";
    if (!this.rateOk("reg:" + ip, 40, 10 * 60 * 1000)) throw bad("too many registrations, wait a bit", 429);
    const body = await this.readJson(request).catch(() => ({}));
    const requestedName = cleanStr(body && body.name, 60);
    const token = typeof (body && body.token) === "string" ? body.token.trim() : "";
    if (token) {
      const hash = await sha256hex(token);
      const id = this.tvIndex.get(hash);
      const room = id ? this.rooms.get(id) : null;
      if (room) {
        if (requestedName && (room.name === "Телевизор" || room.name.indexOf("ТВ") === 0)) room.name = requestedName;
        room.last_seen = nowMs();
        const quick = await this.quickGrant(room);
        await this.save();
        return jsonResp({
          ok: true,
          id: room.id,
          name: room.name,
          code: room.code,
          claimed: Boolean(room.owner),
          owner_name: room.owner ? room.owner.name : null,
          tv_token: token,
          resumed: true,
          ws_path: "/ws/cloud",
          ...quick,
        });
      }
    }
    if (this.rooms.size >= MAX_ROOMS) {
      await this.prune();
      if (this.rooms.size >= MAX_ROOMS) throw bad("receiver limit reached: forget an old TV first", 503);
    }
    let roomId;
    do {
      roomId = "r" + randomHex(6);
    } while (this.rooms.has(roomId));
    const tvToken = randomHex(32);
    const hash = await sha256hex(tvToken);
    const now = nowMs();
    const room = {
      id: roomId,
      name: requestedName || "Телевизор",
      tv_token_hash: hash,
      code: randomCode(),
      created_at: now,
      last_seen: now,
      owner: null,
      state: idleState(null),
      load: null,
      now: null,
      pending: null,
    };
    this.rooms.set(roomId, room);
    this.tvIndex.set(hash, roomId);
    const quick = await this.quickGrant(room);
    await this.save();
    return jsonResp({
      ok: true,
      id: roomId,
      name: room.name,
      code: room.code,
      claimed: false,
      owner_name: null,
      tv_token: tvToken,
      resumed: false,
      ws_path: "/ws/cloud",
      ...quick,
    });
  }

  async claim(request, forcedRoomId) {
    const ip = request.headers.get("x-kadr-ip") || "local";
    if (!this.rateOk("claim:" + ip, 12, 60 * 1000)) throw bad("too many attempts, wait a minute", 429);
    const body = await this.readJson(request).catch(() => ({}));
    const rawCode = body && (body.code !== undefined ? body.code : body.pin);
    const code = typeof rawCode === "string" ? rawCode.replace(/\D/g, "").slice(0, 6) : "";
    if (code.length !== 6) throw bad("code is invalid: enter 6 digits from the TV screen", 403);
    let room = null;
    if (forcedRoomId) {
      const r = this.rooms.get(forcedRoomId);
      if (r && !r.owner && r.code === code) room = r;
    } else {
      for (const r of this.rooms.values()) {
        if (!r.owner && r.code === code) {
          room = r;
          break;
        }
      }
    }
    if (!room) throw bad("code is invalid or the TV is already linked", 403);
    let ctrl = null;
    try {
      ctrl = await this.authController(request);
    } catch (e) {
      // A revoked token must not block re-pairing: claim with the new code issues a new one.
      if (!e || e.status !== 403) throw e;
    }
    let issuedToken;
    if (!ctrl) {
      const name = cleanStr(body && body.name, 60) || "Телефон";
      issuedToken = randomHex(32);
      const hash = await sha256hex(issuedToken);
      const id = "c" + randomHex(6);
      const now = nowMs();
      ctrl = { id, name, token_hash: hash, created_at: now, last_seen: now, claim_token: true };
      this.ctrls.set(id, ctrl);
      this.ctlIndex.set(hash, id);
    }
    const claimedAt = nowMs();
    let newCode = randomCode();
    for (let i = 0; i < 8 && newCode === room.code; i++) newCode = randomCode();
    room.code = newCode; // one-time code: rotated on every claim
    // Manual phone action: starts a fresh inactivity window (persisted with the room).
    room.owner = { device_id: ctrl.id, name: ctrl.name, since: claimedAt, keep_token: Boolean(ctrl.claim_token), active_at: claimedAt };
    room.last_active = claimedAt;
    room.pending = null;
    room.last_seen = nowMs();
    await this.save();
    await this.ensureAlarm(claimedAt);
    this.sendTv(room.id, { type: "claim", by: ctrl.name });
    const frame = { type: "receiver", receiver: this.info(room, ctrl.id) };
    this.broadcastEvent(room, frame);
    const out = { ok: true, device: { id: ctrl.id, name: ctrl.name }, receiver: this.info(room, ctrl.id) };
    if (issuedToken) out.token = issuedToken;
    return jsonResp(out);
  }

  async status(request) {
    // Polling /status is NOT activity: it keeps ctrl.last_seen fresh but never touches
    // room.last_active or the alarm. Rooms past ACTIVITY_IDLE_MS were already released
    // by sweepInactive() at the start of fetch(); an old phone then gets an empty list.
    const ctrl = await this.authController(request);
    // No controller token yet (fresh phone / fresh browser): answer 200 with an
    // empty list so the UI can show the "code from the TV screen" form.
    if (!ctrl) return jsonResp({ ok: true, enabled: true, cloud: true, gateway: true, device: null, receivers: [] });
    const list = Array.from(this.rooms.values())
      .filter((r) => (r.owner && r.owner.device_id === ctrl.id) || (!r.owner && this.online(r.id)))
      .sort((a, b) => b.last_seen - a.last_seen)
      .slice(0, 64)
      .map((r) => this.info(r, ctrl.id));
    return jsonResp({
      ok: true,
      enabled: true,
      cloud: true,
      gateway: true,
      device: { id: ctrl.id, name: ctrl.name },
      receivers: list,
    });
  }

  async load(ctrl, roomId, request) {
    const room = this.ownerRoom(ctrl, roomId);
    const body = await this.readJson(request);
    const clean = cleanLoad(body);
    const prevState = room.state || {};
    room.load = clean;
    room.now = nowSummary(clean);
    room.pending = null;
    room.state = {
      status: "loading",
      position: 0,
      duration: 0,
      playing: false,
      volume: num(prevState.volume) !== undefined ? prevState.volume : 1,
      muted: Boolean(prevState.muted),
      engine: "none",
      error: null,
      audio_tracks: [],
      audio_index: -1,
      updated_at: iso(),
    };
    const now = nowMs();
    room.last_seen = now;
    // Manual phone action: activity.
    this.touchActivity(room, now);
    await this.save();
    await this.ensureAlarm(now);
    const delivered = this.sendTv(room.id, { type: "load", load: clean });
    const resp = { ok: true, delivered, now: room.now, state: room.state };
    this.broadcastEvent(room, { type: "receiver", receiver: this.info(room, ctrl.id) });
    return jsonResp(resp);
  }

  async command(ctrl, roomId, request) {
    const room = this.ownerRoom(ctrl, roomId);
    const body = await this.readJson(request);
    const frame = buildCommandFrame(body);
    const command = frame.command;
    if (command === "stop") {
      room.load = null;
      room.now = null;
      room.pending = null;
      room.state = idleState(room.state);
    }
    const now = nowMs();
    room.last_seen = now;
    // Manual phone action: activity.
    this.touchActivity(room, now);
    await this.save();
    await this.ensureAlarm(now);
    const delivered = this.sendTv(room.id, frame);
    this.broadcastEvent(room, { type: "receiver", receiver: this.info(room, ctrl.id) });
    return jsonResp({ ok: true, delivered, command: frame });
  }

  async clearRequest(ctrl, roomId) {
    const room = this.ownerRoom(ctrl, roomId);
    room.pending = null;
    await this.save();
    this.broadcastEvent(room, { type: "receiver", receiver: this.info(room, ctrl.id) });
    return jsonResp({ ok: true });
  }

  async release(ctrl, roomId) {
    const room = this.ownerRoom(ctrl, roomId);
    await this.releaseRoom(room, "controller released the TV");
    return jsonResp({ ok: true, receiver: this.info(room, null) });
  }

  async forget(ctrl, roomId) {
    const room = this.ownerRoom(ctrl, roomId);
    this.rooms.delete(room.id);
    this.tvIndex.delete(room.tv_token_hash);
    await this.save();
    this.sendTv(room.id, { type: "forget" });
    for (const ws of this.tvSockets(room.id)) {
      try {
        ws.close(4001, "forgotten");
      } catch {
        /* already closed */
      }
    }
    for (const ws of this.ctlSockets(ctrl.id)) {
      this.wsSend(ws, { type: "forgotten", receiver_id: room.id });
    }
    for (const ws of this.quickSockets(room.id)) {
      this.wsSend(ws, { type: "revoked", reason: "forgotten" });
      try {
        ws.close(4001, "revoked");
      } catch {
        /* already closed */
      }
    }
    return jsonResp({ ok: true });
  }

  /* ───────────────────────────── Quick remote (QR) ───────────────────────────── */

  async quickPage(request, key) {
    const ip = request.headers.get("x-kadr-ip") || "local";
    if (!this.rateOk("quickpage:" + ip, 120, 60 * 1000)) {
      return new Response(QUICK_EXPIRED_HTML, { status: 429, headers: QUICK_HEADERS });
    }
    const room = await this.quickRoom(key);
    return new Response(room ? QUICK_PAGE_HTML : QUICK_EXPIRED_HTML, { status: room ? 200 : 410, headers: QUICK_HEADERS });
  }

  async quickWs(request, key) {
    if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
      return jsonResp({ error: "expected WebSocket upgrade" }, 426);
    }
    const ip = request.headers.get("x-kadr-ip") || "local";
    if (!this.rateOk("quickws:" + ip, 60, 60 * 1000)) return jsonResp({ error: "too many attempts, wait a bit" }, 429);
    const room = await this.quickRoom(key);
    if (!room) return jsonResp({ error: "quick key is invalid or expired" }, 401);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, ["quick:" + room.id]);
    server.serializeAttachment({ role: "quick", roomId: room.id, keyHash: room.quick_hash });
    this.wsSend(server, {
      type: "hello",
      receiver: this.quickInfo(room),
      state: room.state,
      now: room.now,
      expires_at: iso(room.quick_expires_at),
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  /* ───────────────────────────── WebSocket (Hibernation API) ───────────────────────────── */

  async handleWs(request, url) {
    if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
      return jsonResp({ error: "expected WebSocket upgrade" }, 426);
    }
    const role = url.searchParams.get("role") || "";
    const token = url.searchParams.get("token") || "";
    if (!token || token.length > 128) return jsonResp({ error: "token required" }, 401);
    const hash = await sha256hex(token);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    if (role === "tv") {
      const roomId = this.tvIndex.get(hash);
      const room = roomId ? this.rooms.get(roomId) : null;
      if (!room) return jsonResp({ error: "unknown TV token" }, 401);
      // one active TV socket per room: close stale ones first
      for (const old of this.tvSockets(room.id)) {
        try {
          old.close(4002, "replaced");
        } catch {
          /* ignore */
        }
      }
      this.ctx.acceptWebSocket(server, ["tv:" + room.id]);
      server.serializeAttachment({ role: "tv", roomId: room.id });
      room.last_seen = nowMs();
      await this.save();
      const claimed = Boolean(room.owner);
      this.wsSend(server, {
        type: "hello",
        receiver: {
          id: room.id,
          name: room.name,
          code: room.code,
          claimed,
          owner_name: room.owner ? room.owner.name : null,
        },
        load: claimed ? room.load : null,
        state: room.state,
      });
      this.broadcastEvent(room, { type: "receiver", receiver: this.info(room, room.owner ? room.owner.device_id : null) });
      return new Response(null, { status: 101, webSocket: client });
    }
    if (role === "ctl") {
      const id = this.ctlIndex.get(hash);
      const ctrl = id ? this.ctrls.get(id) : null;
      if (!ctrl) return jsonResp({ error: "unknown controller token" }, 401);
      if (ctrl.revoked) return jsonResp({ error: "this phone was unlinked after inactivity" }, 403);
      this.ctx.acceptWebSocket(server, ["ctl:" + ctrl.id]);
      server.serializeAttachment({ role: "ctl", deviceId: ctrl.id });
      ctrl.last_seen = nowMs();
      // An open ctl socket is NOT activity: it never touches room.last_active and never
      // delays/extends the inactivity alarm. A still-linked room past its threshold was
      // already released by sweepInactive() (the alarm or the start of this request).
      this.wsSend(server, { type: "ready", device: { id: ctrl.id, name: ctrl.name } });
      return new Response(null, { status: 101, webSocket: client });
    }
    return jsonResp({ error: "unknown role" }, 400);
  }

  async webSocketMessage(ws, message) {
    let att;
    try {
      att = ws.deserializeAttachment();
    } catch {
      att = null;
    }
    if (!att) return;
    if (att.role === "quick") {
      await this.loadDoc();
      const room = this.rooms.get(att.roomId);
      if (!room || !(room.quick_expires_at > nowMs()) || att.keyHash !== room.quick_hash) {
        this.wsSend(ws, {
          type: "revoked",
          reason: !room || att.keyHash !== room.quick_hash ? "rotated" : "expired",
        });
        try {
          ws.close(4001, "revoked");
        } catch {
          /* already closed */
        }
        return;
      }
      if (typeof message !== "string" || message.length > 8 * 1024) return;
      let frame;
      try {
        frame = JSON.parse(message);
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object" || frame.type !== "command") return;
      if (!this.rateOk("quickcmd:" + room.id, 40, 10 * 1000)) {
        this.wsSend(ws, { type: "error", error: "too many commands, slow down" });
        return;
      }
      let cmd;
      try {
        cmd = buildCommandFrame(frame);
      } catch (e) {
        this.wsSend(ws, { type: "error", error: String((e && e.message) || "bad command") });
        return;
      }
      if (cmd.command === "stop") {
        room.load = null;
        room.now = null;
        room.pending = null;
        room.state = idleState(room.state);
      }
      const now = nowMs();
      room.last_seen = now;
      // Manual QR-remote action counts as activity (may re-arm the alarm).
      this.touchActivity(room, now);
      await this.save();
      await this.ensureAlarm(now);
      const delivered = this.sendTv(room.id, cmd);
      this.broadcastEvent(room, { type: "receiver", receiver: this.info(room, room.owner ? room.owner.device_id : null) });
      this.wsSend(ws, { type: "ack", ok: true, delivered, command: cmd.command });
      return;
    }
    if (att.role === "ctl") return; // controller is poll/event only
    if (att.role !== "tv") return;
    await this.loadDoc();
    const room = this.rooms.get(att.roomId);
    if (!room) {
      try {
        ws.close(4001, "unknown room");
      } catch {
        /* ignore */
      }
      return;
    }
    if (typeof message !== "string" || message.length > 64 * 1024) return;
    let frame;
    try {
      frame = JSON.parse(message);
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;
    const type = frame.type;
    if (type === "state") {
      const prev = room.state || {};
      room.state = {
        status: STATUSES.includes(frame.status) ? frame.status : "idle",
        position: num(frame.position) !== undefined ? Math.max(0, Math.min(604800, frame.position)) : 0,
        duration: num(frame.duration) !== undefined ? Math.max(0, Math.min(604800, frame.duration)) : 0,
        playing: Boolean(frame.playing),
        volume: num(frame.volume) !== undefined ? Math.max(0, Math.min(1, frame.volume)) : num(prev.volume) ?? 1,
        muted: Boolean(frame.muted),
        engine: cleanStr(frame.engine, 24) || "none",
        error: typeof frame.error === "string" ? frame.error.slice(0, 500) : null,
        audio_tracks: Array.isArray(frame.audio_tracks)
          ? frame.audio_tracks.slice(0, 32).map((t) => ({ label: cleanStr(t && t.label, 80) || "Дорожка", lang: cleanStr(t && t.lang, 16) || "" }))
          : [],
        audio_index: int(frame.audio_index, -1, 64) ?? -1,
        updated_at: iso(),
      };
      const now = nowMs();
      room.last_seen = now;
      // Activity = the TV is really playing right now. Only playing:true frames extend
      // room.last_active; paused/stopped/ended/error/idle/buffering frames with
      // playing:false leave the inactivity timer running untouched.
      let active = false;
      if (room.state.playing === true && this.touchActivity(room, now)) active = true;
      await this.save();
      if (active) await this.ensureAlarm(now);
      if (room.owner) this.broadcastEvent(room, { type: "state", receiver_id: room.id, state: room.state });
      return;
    }
    if (type === "episode") {
      if (room.now && typeof room.now === "object") {
        const season = int(frame.season, 0, 1000);
        const episode = int(frame.episode, 0, 10000);
        const title = cleanStr(frame.title, MAX_TITLE);
        const subtitle = cleanStr(frame.subtitle, MAX_TITLE);
        if (season !== undefined) room.now.season = season;
        if (episode !== undefined) room.now.episode = episode;
        if (title) room.now.title = title;
        if (subtitle) room.now.subtitle = subtitle;
      }
      room.last_seen = nowMs();
      await this.save();
      this.broadcastEvent(room, { type: "episode", receiver_id: room.id, now: room.now });
      return;
    }
    if (type === "request") {
      const kind = frame.request;
      if (!["next", "prev", "episodes", "episode"].includes(kind)) return;
      room.pending = kind;
      room.last_seen = nowMs();
      await this.save();
      this.broadcastEvent(room, { type: "request", receiver_id: room.id, pending_request: kind, season: frame.season ?? null, episode: frame.episode ?? null });
      return;
    }
    if (type === "ping") {
      // touch only: presence heartbeat, no storage write
      room.last_seen = nowMs();
    }
  }

  async webSocketClose(ws) {
    let att = null;
    try {
      att = ws.deserializeAttachment();
    } catch {
      att = null;
    }
    try {
      ws.close();
    } catch {
      /* already closed */
    }
    if (att && att.role === "tv") {
      await this.loadDoc();
      const room = this.rooms.get(att.roomId);
      if (room) {
        // If the TV reconnected already, keep the new socket's presence.
        const online = this.online(room.id);
        if (!online) {
          room.last_seen = nowMs();
          await this.save().catch(() => {});
        }
        if (room.owner) this.broadcastEvent(room, { type: "receiver", receiver: this.info(room, room.owner ? room.owner.device_id : null) });
        else this.broadcastQuick(room, { type: "receiver" }, online);
        if (!online) this.broadcastQuick(room, { type: "receiver" }, false);
      }
    }
    // Controller WebSocket opened/closed: phone presence only, the inactivity timer of
    // linked TVs depends solely on room.last_active and is not affected.
  }

  async webSocketError(ws) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
}

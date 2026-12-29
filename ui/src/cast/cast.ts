// KADR · Android/TV cast: API-клиент хаба /api/cast/*, нормализация данных
// (item/stream/episodes для TV-страницы) и тексты ошибок. Без зависимостей от React.

export type CastAudioTrackState = { index: number; label: string; lang: string };
export type CastState = {
  status: string;
  position: number;
  duration: number;
  playing: boolean;
  volume: number;
  muted: boolean;
  engine: string;
  error: string | null;
  diag?: string | null;
  audio_tracks: CastAudioTrackState[];
  audio_index: number;
  updated_at?: string;
};
export type CastNow = {
  title: string | null;
  subtitle: string | null;
  title_id?: string | null;
  kind?: string | null;
  year?: string | null;
  poster?: string | null;
  season?: number | null;
  episode?: number | null;
  quality?: string | null;
  provider?: string | null;
  stream_kind?: string | null;
  source_label?: string | null;
  primary_url?: string | null;
  episodes_count?: number;
};
/** Additional details for a TV-initiated request. `pending_request` stays the
 *  plain kind (next/prev/episodes/episode) for backwards compatibility; for
 *  `episode` the hub now adds whitelisted integers here (zero-based `index`
 *  into the full episode list sent with the last load, plus delta for
 *  relative next/prev requests). */
export type CastPendingRequestData = {
  season?: number | null;
  episode?: number | null;
  index?: number | null;
  delta?: number | null;
};
export type CastReceiver = {
  id: string;
  name: string;
  code?: string;
  claimed: boolean;
  mine: boolean;
  owner_name: string | null;
  online: boolean;
  state: CastState;
  now: CastNow | null;
  pending_request: string | null;
  pending_request_data?: CastPendingRequestData | null;
  created_at?: string;
  last_seen?: string;
};
export type CastDevice = { id: string; name: string };

export type CastSource = { url: string; label?: string };
export type CastStream = {
  sources: CastSource[];
  kind?: string;
  protocol?: string;
  quality?: string;
  provider?: string;
  start_position?: number;
};
export type CastEpisode = {
  season?: number;
  episode?: number;
  title?: string;
  subtitle?: string;
  stream?: { sources: CastSource[]; kind?: string; protocol?: string; quality?: string; provider?: string };
};
export type CastAudioTrack = { id?: string; label: string; lang?: string; selected?: boolean };
export type CastItem = {
  title: string;
  subtitle?: string;
  title_id?: string;
  kind?: string;
  year?: string;
  season?: number;
  episode?: number;
  poster?: string;
};
export type CastLoad = {
  item: CastItem;
  stream: CastStream;
  episodes?: CastEpisode[];
  audio_tracks?: CastAudioTrack[];
  source_label?: string;
};

export type CastCommandName =
  | "play"
  | "pause"
  | "toggle"
  | "seek"
  | "seek_by"
  | "next"
  | "prev"
  | "next_episode"
  | "episode"
  | "audio"
  | "stop"
  | "volume"
  | "mute";
export type CastCommandInput = {
  command: CastCommandName;
  position?: number;
  delta?: number;
  season?: number;
  episode?: number;
  index?: number;
  volume?: number;
  muted?: boolean;
};

export type CastApiResult<T = Record<string, unknown>> = {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
};

const MAX_EPISODES = 600;
const MAX_SOURCES = 8;
const ONLINE_EPISODE_ENDPOINTS: Record<string, string> = {
  "org.kadr.lordfilm": "/lf-episodes",
  "org.kadr.kinobase": "/kb-episodes",
};

/* ─────────────────────────── облачный режим (Cloudflare relay) ─────────────────────────── */

const CLOUD_MODE_KEY = "kadr.cast.mode";
const CLOUD_TOKEN_KEY = "kadr.cloud.token";
const CLOUD_BASE_KEY = "kadr.cloud.base";
/** Same-origin `/api/cloud/*` on koro4e.eu.cc + `wss://koro4e.eu.cc/ws/cloud`. */
export const CLOUD_DEFAULT_BASE = "https://koro4e.eu.cc";

function lsGet(key: string): string {
  try {
    return window.localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}
function lsSet(key: string, value: string): void {
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    /* localStorage may be unavailable */
  }
}

/** Cloud relay is used when the user switched «На ТВ» to cloud, or when the UI
 *  itself is served from the cloud domain. LAN /api/cast stays the default on LAN. */
export function isCloudCastMode(): boolean {
  const mode = lsGet(CLOUD_MODE_KEY);
  if (mode === "cloud") return true;
  if (mode === "lan") return false;
  try {
    const h = window.location.hostname.toLowerCase();
    return h === "koro4e.eu.cc" || h.endsWith(".pages.dev") || h.endsWith(".workers.dev");
  } catch {
    return false;
  }
}
export function setCloudCastMode(on: boolean): void {
  lsSet(CLOUD_MODE_KEY, on ? "cloud" : "lan");
}
export function cloudCastBase(): string {
  return (lsGet(CLOUD_BASE_KEY) || CLOUD_DEFAULT_BASE).replace(/\/+$/, "");
}
export function cloudCastToken(): string {
  return lsGet(CLOUD_TOKEN_KEY);
}
export function clearCloudCastToken(): void {
  lsSet(CLOUD_TOKEN_KEY, "");
}
/** /api/cast/status -> /api/cloud/status, /api/cast/receivers/:id/load -> /api/cloud/receivers/:id/load */
export function cloudCastPath(path: string): string {
  return path.replace(/^\/api\/cast(?=\/|$|\?)/, "/api/cloud");
}

async function castFetch<T>(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<CastApiResult<T>> {
  const cloud = isCloudCastMode();
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (cloud) {
      const token = cloudCastToken();
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    const init: RequestInit = {
      method,
      credentials: cloud ? "omit" : "same-origin",
      cache: "no-store",
      headers,
      signal,
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const url = cloud ? cloudCastBase() + cloudCastPath(path) : path;
    const resp = await fetch(url, init);
    let data: unknown = null;
    try {
      data = await resp.json();
    } catch {
      data = null;
    }
    const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
    if (cloud && obj && typeof obj.token === "string" && obj.token) lsSet(CLOUD_TOKEN_KEY, obj.token);
    if (resp.ok && obj && obj.ok !== false) {
      return { ok: true, status: resp.status, data: obj as T };
    }
    const err = obj && typeof obj.error === "string" && obj.error ? obj.error : `http_${resp.status}`;
    return { ok: false, status: resp.status, data: (obj as T) || undefined, error: err };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, status: 0, error: /abort/i.test(message) ? "aborted" : `network:${message}` };
  }
}

export type CastStatusResponse = {
  ok: boolean;
  enabled?: boolean;
  gateway?: boolean;
  receivers?: CastReceiver[];
  device?: CastDevice;
};

export function castStatus(signal?: AbortSignal) {
  return castFetch<CastStatusResponse>("GET", "/api/cast/status", undefined, signal);
}
export function castReceivers(signal?: AbortSignal) {
  return castFetch<CastStatusResponse>("GET", "/api/cast/receivers", undefined, signal);
}
export function castClaimCode(code: string) {
  return castFetch<{ ok: boolean; receiver: CastReceiver }>("POST", "/api/cast/claim", { code });
}
export function castClaimReceiver(id: string, code: string) {
  return castFetch<{ ok: boolean; receiver: CastReceiver }>(
    "POST",
    `/api/cast/receivers/${encodeURIComponent(id)}/claim`,
    { code },
  );
}
/** One-tap LAN pairing: claim a TV that is still waiting for a controller.
 *  The backend rejects TVs owned by another phone (403) and unknown ids (404). */
export function castAutoClaim(receiverId: string) {
  return castFetch<{ ok: boolean; receiver: CastReceiver }>(
    "POST",
    `/api/cast/receivers/${encodeURIComponent(receiverId)}/auto-claim`,
  );
}
export function castLoad(receiverId: string, load: CastLoad) {
  return castFetch<{ ok: boolean; delivered?: boolean; error?: string }>(
    "POST",
    `/api/cast/receivers/${encodeURIComponent(receiverId)}/load`,
    load,
  );
}
export function castCommand(receiverId: string, input: CastCommandInput) {
  return castFetch<{ ok: boolean; delivered?: boolean; queued?: boolean; pending_commands?: number; error?: string }>(
    "POST",
    `/api/cast/receivers/${encodeURIComponent(receiverId)}/command`,
    input,
  );
}
export function castClearRequest(receiverId: string) {
  return castFetch<{ ok: boolean }>(
    "POST",
    `/api/cast/receivers/${encodeURIComponent(receiverId)}/request/clear`,
  );
}
export function castRelease(receiverId: string) {
  return castFetch<{ ok: boolean; receiver?: CastReceiver }>(
    "POST",
    `/api/cast/receivers/${encodeURIComponent(receiverId)}/release`,
  );
}
export function castForget(receiverId: string) {
  return castFetch<{ ok: boolean }>(
    "POST",
    `/api/cast/receivers/${encodeURIComponent(receiverId)}/forget`,
  );
}

/* ─────────────────────────── тексты ─────────────────────────── */

export function castErrorText(error: string | null | undefined, ru: boolean): string {
  const raw = (error || "").trim();
  const low = raw.toLowerCase();
  if (!raw || low === "aborted") return ru ? "Запрос отменён." : "Request cancelled.";
  if (low.includes("cloud_https_only") || low.includes("https://")) {
    return ru
      ? "Облачный ТВ принимает только HTTPS-ссылки на видео (MP4/HLS). Локальные файлы и LAN-потоки из облака недоступны — выберите онлайн-источник или LAN-режим."
      : "Cloud TV accepts only HTTPS video URLs (MP4/HLS). Local files and LAN streams are not reachable from the cloud — pick an online source or use LAN mode.";
  }
  if (low.includes("already linked")) {
    return ru
      ? "Код уже использован или ТВ привязан к другому телефону. Посмотрите новый код на экране ТВ."
      : "The code was already used or the TV is linked to another phone. Check the new code on the TV screen.";
  }
  if (low.startsWith("network") || low === "failed to fetch" || low === "load failed") {
    return ru ? "Нет связи с KADR. Проверьте сеть." : "Cannot reach KADR. Check the network.";
  }
  if (low.includes("code is invalid") || low.includes("invalid code")) {
    return ru
      ? "Неверный код. Проверьте 6 цифр на экране телевизора."
      : "Wrong code. Check the 6 digits on the TV screen.";
  }
  if (low.includes("too many")) {
    return ru ? "Слишком много попыток. Подождите минуту." : "Too many attempts. Wait a minute.";
  }
  if (low.includes("disabled") || low.includes("not enabled") || low.includes("service unavailable")) {
    return ru
      ? "ТВ-режим выключен на сервере (SC_REMOTE_ENABLED=1)."
      : "TV mode is off on the server (SC_REMOTE_ENABLED=1).";
  }
  if (low.includes("not linked") || low.includes("not owner") || low.includes("403")) {
    return ru ? "Телевизор привязан к другому телефону." : "This TV is linked to another phone.";
  }
  if (low.includes("unknown receiver") || low.includes("404")) {
    return ru ? "Телевизор не найден. Обновите список." : "TV not found. Refresh the list.";
  }
  if (low.includes("too large")) {
    return ru ? "Слишком большой список серий для передачи на ТВ." : "Episode list is too large to send to the TV.";
  }
  if (low.includes("receiver limit")) {
    return ru ? "Достигнут лимит телевизоров. Забудьте старый ТВ." : "TV limit reached. Forget an old TV first.";
  }
  return raw;
}

export function castStatusLabel(status: string | null | undefined, ru: boolean): string {
  switch (status) {
    case "loading":
      return ru ? "Загрузка" : "Loading";
    case "buffering":
      return ru ? "Буферизация" : "Buffering";
    case "playing":
      return ru ? "Играет" : "Playing";
    case "paused":
      return ru ? "Пауза" : "Paused";
    case "ready":
      return ru ? "Готово к запуску" : "Ready";
    case "blocked":
      return ru ? "Ждёт запуска" : "Waiting to start";
    case "stopped":
      return ru ? "Остановлено" : "Stopped";
    case "ended":
      return ru ? "Завершено" : "Ended";
    case "error":
      return ru ? "Ошибка" : "Error";
    case "unsupported":
      return ru ? "Не поддерживается" : "Unsupported";
    case "idle":
      return ru ? "Ожидание" : "Idle";
    default:
      return ru ? "Неизвестно" : "Unknown";
  }
}

export function castPendingText(pending: string | null | undefined, ru: boolean): string {
  switch (pending) {
    case "next":
      return ru ? "ТВ просит включить следующую серию — выберите её на телефоне." : "TV asks for the next episode — pick it on the phone.";
    case "prev":
      return ru ? "ТВ просит предыдущую серию — выберите её на телефоне." : "TV asks for the previous episode — pick it on the phone.";
    case "episode":
      return ru ? "На ТВ выбрали серию — откройте список серий на телефоне." : "An episode was picked on the TV — open the episode list on the phone.";
    case "episodes":
      return ru ? "ТВ просит список серий — откройте его на телефоне." : "TV asks for the episode list — open it on the phone.";
    default:
      return ru ? "ТВ ждёт выбора на телефоне." : "TV is waiting for a pick on the phone.";
  }
}

/* ─────────────────────────── URL и сборка load ─────────────────────────── */

/** Приводит URL потока к виду, понятному ТВ: same-origin /api/... → относительный путь,
 *  иначе абсолютный http(s). Локальные и прокси-URL KADR на ТВ идут через его шлюз. */
export function castAbsUrl(raw: string): string {
  const url = (raw || "").trim();
  if (!url || /[\s\u0000-\u001f]/.test(url)) return "";
  if (url.startsWith("/")) return url.startsWith("//") ? "" : url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password) return "";
    if (parsed.pathname.startsWith("/api/")) return parsed.pathname + parsed.search;
    return parsed.toString();
  } catch {
    return "";
  }
}

export function isHlsCastStream(protocol: string | null | undefined, url: string | null | undefined): boolean {
  const p = String(protocol || "").toLowerCase();
  if (p.includes("hls") || p.includes("m3u8")) return true;
  return /\.m3u8(\?|$)/i.test(String(url || ""));
}

/** DASH (MPD) is not playable by Chromium 47 natively and hls.js is HLS-only.
 *  It gets its own kind so the TV says so clearly instead of feeding .mpd to <video>. */
export function isDashCastStream(protocol: string | null | undefined, url: string | null | undefined): boolean {
  const p = String(protocol || "").toLowerCase();
  if (p.includes("dash") || p.includes("mpd")) return true;
  return /\.mpd(\?|$)/i.test(String(url || ""));
}

export type CastTitleMeta = {
  title: string;
  subtitle?: string;
  year?: string;
  titleId?: string;
  kind?: "movie" | "series" | "";
  sourceLabel?: string;
};

/** Минимальный набор полей OnlinePlayback, нужный для cast (без импорта тяжёлых модулей). */
export type CastOnlineStream = {
  playUrl: string;
  protocol?: string;
  provider?: string;
  itemTitle?: string;
  qualityText?: string;
  titleId?: string;
  failover?: { playUrl?: string; qualityText?: string; provider?: string; title?: string }[];
  season?: number;
  episode?: number;
};

export type CastBuildOpts = {
  startPosition?: number;
  episodes?: CastEpisode[];
  audioTracks?: CastAudioTrack[];
};

/** One hop of proxy unwrapping: base64url / base64 / percent-encoded `u=` target. */
function decodeProxyTarget(encoded: string): string {
  let value = encoded.trim();
  try {
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const decoded = atob(padded);
    if (/^https?:\/\//i.test(decoded)) return decoded;
  } catch {
    /* not base64 — fall through to percent-decoding */
  }
  try {
    if (/%[0-9a-f]{2}/i.test(value)) value = decodeURIComponent(value);
  } catch {
    /* keep as is */
  }
  return value;
}

/** Returns the `u=` target of a local KADR reverse proxy (`/api/proxy`, `/cstream`,
 *  `/kstream`, `/lfstream` …), or null when the URL is not a proxy link. */
function proxyTarget(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url, "http://kadr.local");
  } catch {
    return null;
  }
  const p = parsed.pathname;
  const local = parsed.host === "kadr.local" || parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  // `/api/proxy` (Rust host) on any local origin, or the Python UA resolver on its
  // loopback port (8790): `/cstream`, `/kstream`, `/lfstream`, `/vhstream`, …
  const resolver = local && (parsed.port === "8790" || /^\/(cstream|kstream|lfstream|vhstream)$/.test(p));
  if (!(parsed.pathname === "/api/proxy" || resolver)) return null;
  const u = parsed.searchParams.get("u");
  if (!u) return null;
  const decoded = decodeProxyTarget(u);
  return /^https?:\/\//i.test(decoded) ? decoded : null;
}

/** Cloud TV page has no KADR proxy: unwrap the local proxy chain to the original
 *  media URL so the TV can fetch it directly. The phone's resolve returns
 *  `/api/proxy?u=<http://127.0.0.1:8790/kstream?u=<https://cdn…/master.m3u8>>`,
 *  so several hops (and the local Python resolver) must be peeled off. Only an
 *  `https://` result is usable by the cloud TV page (https page, no local host). */
export function unwrapProxyUrlForCloud(url: string): string {
  let current = (url || "").trim();
  for (let hop = 0; hop < 8; hop += 1) {
    const next = proxyTarget(current);
    if (!next || next === current) break;
    current = next;
  }
  return /^https:\/\//i.test(current) ? current : "";
}

export function onlineCastSources(stream: CastOnlineStream): CastSource[] {
  const out: CastSource[] = [];
  const seen = new Set<string>();
  const cloud = isCloudCastMode();
  const add = (raw: string | undefined, label?: string) => {
    if (out.length >= MAX_SOURCES) return;
    let url = castAbsUrl(raw || "");
    if (cloud) {
      // Cloud TV page is https and cannot reach the phone's localhost resolver/proxy:
      // keep only direct https media URLs, never a `/api/proxy` or `http://127.0.0.1` link.
      url = unwrapProxyUrlForCloud(url);
      // …and route the direct CDN URL through the cloud media relay (CORS / Referer /
      // signature are enforced per requester; the TV can only play same-origin relay URLs).
      if (url) url = cloudMediaProxyUrl(url);
    }
    if (!url || seen.has(url)) return;
    if (seen.size >= MAX_SOURCES) return;
    seen.add(url);
    const cleanLabel = (label || "").replace(/\s+/g, " ").trim().slice(0, 60);
    out.push(cleanLabel ? { url, label: cleanLabel } : { url });
  };
  const adaptive = isHlsCastStream(stream.protocol, stream.playUrl);
  const dash = !adaptive && isDashCastStream(stream.protocol, stream.playUrl);
  add(stream.playUrl, adaptive ? "HLS" : dash ? "DASH" : "MP4");
  for (const f of stream.failover || []) add(f?.playUrl, f?.qualityText || f?.provider || "резерв");
  return out;
}

/** Wraps a direct https media URL into the KADR cloud worker media relay.
 *  The cloud TV page is served over https and has no access to the phone's LAN
 *  proxy, while CDNs usually reject cross-origin playback (CORS/Referer/signature).
 *  The relay streams segments, supports Range and rewrites all HLS URIs, so the TV
 *  only ever talks to its own origin. Only used in cloud mode on a configured base. */
export function cloudMediaProxyUrl(url: string): string {
  const base = cloudCastBase();
  if (!base || !/^https?:\/\//i.test(base) || !/^https:\/\//i.test(url)) return "";
  return `${base}/api/cloud/media?u=${encodeURIComponent(url)}`;
}

/** Pre-flight for cloud TV: ask the cloud media relay for the stream the TV is about to
 *  load. Some CDNs (interkh/kinokrad, ashdi, VK) answer 424/403 to Cloudflare's
 *  `Cf-Worker` egress, so such a stream is accepted by the relay's `/load` but can never
 *  play on the TV. The phone checks the relayed URL first, tries every failover source
 *  and moves the first working one to the front. Returns ok for non-cloud / direct URLs. */
export async function probeCloudTvMedia(load: CastLoad, timeoutMs = 10000): Promise<{ ok: boolean; status: number }> {
  const sources = Array.isArray(load?.stream?.sources) ? load.stream.sources : [];
  if (!sources.length) return { ok: false, status: 0 };
  let lastStatus = 0;
  for (let i = 0; i < sources.length; i += 1) {
    const url = sources[i]?.url || "";
    if (!/\/api\/cloud\/media\?/.test(url)) return { ok: true, status: 0 };
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
    let status = 0;
    try {
      const resp = await fetch(url, { method: "GET", cache: "no-store", credentials: "omit", signal: ctrl.signal });
      status = resp.status;
      try { await resp.body?.cancel(); } catch { /* body already closed */ }
    } catch {
      status = 0;
    } finally {
      window.clearTimeout(timer);
    }
    if (status >= 200 && status < 300) {
      if (i > 0) sources.unshift(sources.splice(i, 1)[0]);
      return { ok: true, status };
    }
    if (status) lastStatus = status;
  }
  return { ok: false, status: lastStatus };
}

function cleanLabel(value: string | undefined | null, max = 120): string | undefined {
  const s = String(value || "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : undefined;
}

function joinParts(parts: (string | undefined | null)[]): string | undefined {
  const s = parts
    .map((p) => cleanLabel(p))
    .filter(Boolean)
    .join(" · ");
  return s || undefined;
}

export function buildOnlineCastLoad(
  stream: CastOnlineStream,
  meta: CastTitleMeta,
  opts: CastBuildOpts = {},
): CastLoad | null {
  const sources = onlineCastSources(stream);
  if (!sources.length) return null;
  const adaptive = isHlsCastStream(stream.protocol, stream.playUrl);
  const dash = !adaptive && isDashCastStream(stream.protocol, stream.playUrl);
  const streamKind = adaptive ? "hls" : dash ? "dash" : "mp4";
  const season = typeof stream.season === "number" && Number.isFinite(stream.season) ? Math.trunc(stream.season) : undefined;
  const episode = typeof stream.episode === "number" && Number.isFinite(stream.episode) ? Math.trunc(stream.episode) : undefined;
  const epCode = season != null && episode != null ? `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}` : "";
  const item: CastItem = {
    title: (cleanLabel(meta.title, 200) || cleanLabel(stream.itemTitle, 200) || "KADR") as string,
  };
  const itemSubtitle = joinParts([epCode || undefined, meta.subtitle]);
  if (itemSubtitle) item.subtitle = itemSubtitle.slice(0, 200);
  const titleId = cleanLabel(meta.titleId || stream.titleId, 120);
  if (titleId) item.title_id = titleId;
  if (meta.kind === "movie" || meta.kind === "series") item.kind = meta.kind;
  const year = cleanLabel(meta.year, 8);
  if (year) item.year = year;
  if (season != null) item.season = season;
  if (episode != null) item.episode = episode;

  const provider = cleanLabel(stream.provider, 80);
  const quality = cleanLabel(stream.qualityText, 40);
  const castStream: CastStream = {
    sources,
    kind: streamKind,
    protocol: cleanLabel(stream.protocol, 24) || streamKind,
  };
  if (quality) castStream.quality = quality;
  if (provider) castStream.provider = provider;
  const startPos = Number(opts.startPosition) || 0;
  if (startPos > 1) castStream.start_position = Math.round(startPos * 1000) / 1000;

  const load: CastLoad = { item, stream: castStream };
  const episodes = (opts.episodes || []).slice(0, MAX_EPISODES);
  if (episodes.length) load.episodes = episodes;
  if (opts.audioTracks && opts.audioTracks.length) load.audio_tracks = opts.audioTracks.slice(0, 32);
  const sourceLabel = cleanLabel(meta.sourceLabel || joinParts([provider, quality]), 120) || (adaptive ? "HLS" : "MP4");
  load.source_label = sourceLabel;
  return load;
}

export type CastLocalRow = {
  id: string;
  label: string;
  detail?: string;
  quality?: string;
  protocol?: string;
  playable?: boolean;
  season?: number;
  episode?: number;
};

export function localPlayCastUrl(rowId: string): string {
  return `/api/play/${encodeURIComponent(rowId)}`;
}

export function buildLocalEpisode(row: CastLocalRow): CastEpisode | null {
  if (row.season == null || row.episode == null || row.playable === false || !row.id) return null;
  return {
    season: Math.trunc(row.season),
    episode: Math.trunc(row.episode),
    title: cleanLabel(row.label, 200) || `Серия ${row.episode}`,
    stream: {
      kind: "mp4",
      protocol: cleanLabel(row.protocol, 24) || "file",
      quality: cleanLabel(row.quality, 40),
      sources: [{ url: localPlayCastUrl(row.id), label: cleanLabel(row.quality, 40) || "MP4" }],
    },
  };
}

export function buildLocalCastDiv(rows: CastLocalRow[], currentIndex: number): CastEpisode[] {
  const out: CastEpisode[] = [];
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    if (index === currentIndex) return;
    const ep = buildLocalEpisode(row);
    if (!ep) return;
    const key = `${ep.season}:${ep.episode}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(ep);
  });
  out.sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
  return out.slice(0, MAX_EPISODES);
}

export function buildLocalCastLoad(
  row: CastLocalRow,
  meta: CastTitleMeta,
  opts: CastBuildOpts = {},
): CastLoad | null {
  if (!row || !row.id || row.playable === false) return null;
  const season = row.season != null && Number.isFinite(row.season) ? Math.trunc(row.season) : undefined;
  const episode = row.episode != null && Number.isFinite(row.episode) ? Math.trunc(row.episode) : undefined;
  const epCode = season != null && episode != null ? `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}` : "";
  const item: CastItem = { title: (cleanLabel(meta.title, 200) || "KADR") as string };
  const itemSubtitle = joinParts([epCode || undefined, meta.subtitle, cleanLabel(row.label, 80)]);
  if (itemSubtitle) item.subtitle = itemSubtitle.slice(0, 200);
  const titleId = cleanLabel(meta.titleId, 120);
  if (titleId) item.title_id = titleId;
  if (meta.kind === "movie" || meta.kind === "series") item.kind = meta.kind;
  const year = cleanLabel(meta.year, 8);
  if (year) item.year = year;
  if (season != null) item.season = season;
  if (episode != null) item.episode = episode;

  const quality = cleanLabel(row.quality, 40);
  const provider = cleanLabel(row.detail || row.label, 80);
  const castStream: CastStream = {
    sources: [{ url: localPlayCastUrl(row.id), label: cleanLabel(row.quality, 40) || "MP4" }],
    kind: "mp4",
    protocol: cleanLabel(row.protocol, 24) || "file",
  };
  if (quality) castStream.quality = quality;
  if (provider) castStream.provider = provider;
  const startPos = Number(opts.startPosition) || 0;
  if (startPos > 1) castStream.start_position = Math.round(startPos * 1000) / 1000;

  const load: CastLoad = { item, stream: castStream };
  const episodes = (opts.episodes || []).slice(0, MAX_EPISODES);
  if (episodes.length) load.episodes = episodes;
  if (opts.audioTracks && opts.audioTracks.length) load.audio_tracks = opts.audioTracks.slice(0, 32);
  load.source_label = cleanLabel(meta.sourceLabel || joinParts([cleanLabel(row.label, 60), quality]), 120) || "MP4";
  return load;
}

/** Список серий онлайн-сериала из резолвера (только метаданные; поток выбирается на телефоне). */
export async function fetchOnlineCastEpisodes(
  pluginId: string | null | undefined,
  pageUrl: string | null | undefined,
  signal?: AbortSignal,
): Promise<CastEpisode[]> {
  const endpoint = ONLINE_EPISODE_ENDPOINTS[pluginId || ""];
  if (!endpoint || !pageUrl) return [];
  try {
    const resp = await fetch(`${endpoint}?page=${encodeURIComponent(pageUrl)}`, {
      signal,
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) return [];
    const data = (await resp.json()) as {
      ok?: boolean;
      seasons?: { season?: number; episodes?: { episode?: number; title?: string; name?: string }[] }[];
    };
    if (!data || data.ok === false || !Array.isArray(data.seasons)) return [];
    const out: CastEpisode[] = [];
    const seen = new Set<string>();
    for (const s of data.seasons) {
      const sn = Number(s?.season);
      const season = Number.isFinite(sn) ? Math.max(0, Math.min(1000, Math.trunc(sn))) : 0;
      for (const e of Array.isArray(s?.episodes) ? s.episodes : []) {
        const en = Number(e?.episode);
        if (!Number.isFinite(en)) continue;
        const episode = Math.max(0, Math.min(10000, Math.trunc(en)));
        const key = `${season}:${episode}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const title = cleanLabel(e?.title || e?.name, 200) || `Серия ${episode}`;
        out.push({ season, episode, title });
        if (out.length >= MAX_EPISODES) break;
      }
      if (out.length >= MAX_EPISODES) break;
    }
    out.sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
    return out;
  } catch {
    return [];
  }
}

/** Грубая оценка размера JSON для отсечения слишком больших load до отправки (лимит сервера 64 KiB). */
export function castLoadTooLarge(load: CastLoad, limitBytes = 62 * 1024): boolean {
  try {
    return new Blob([JSON.stringify(load)]).size > limitBytes;
  } catch {
    return false;
  }
}

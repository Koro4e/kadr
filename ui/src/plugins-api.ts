/**
 * KADR — типизированный API-клиент раздела «Плагины» и «Онлайн-источники».
 *
 * Эндпоинты (docs/plugins-architecture.md §§7–10, docs/sources-engine.md §5.4):
 *   GET  /api/plugins                         → { ok, plugins: PluginSummary[], count, scannedAt }
 *   GET  /api/plugins/{id}                    → { ok, plugin: PluginDetail }
 *   POST /api/plugins/rescan                  → { ok, added, removed, changed, total, scannedAt, plugins }
 *   POST /api/plugins/{id}/enable | disable   → { ok, changed, plugin }
 *   POST /api/plugins/{id}/health             → { ok, id, health, checkedAt }
 *   GET  /api/plugins/{id}/logs               → { ok, id, entries, count, capacity }
 *   POST /api/sources/search  { q, page? }    → { ok, candidates, took_ms, available?, reason? }
 *   POST /api/sources/resolve { pluginId, itemId, candidate_id? } → { ok, playUrl, protocol, candidates, ... }
 *
 * Клиент относительный (как и остальной UI): в проде это тот же origin, в dev —
 * Vite-прокси `/api` (VITE_API=http://127.0.0.1:8820 — мок, по умолчанию 8788).
 * Конфиг плагинов (пока нет бэкенда config) хранится в localStorage kadr.pluginConfig.<id>.
 */

/* ────────────────────────────── Плагины ────────────────────────────── */

export type LocalizedText = { ru?: string | null; en?: string | null } | string | null | undefined;

export type PluginState = "enabled" | "disabled" | "invalid" | "quarantined" | string;
export type PluginHealth = "ok" | "degraded" | "down" | "unknown" | string;

export type PluginPermissions = {
  network?: { hosts?: string[]; localNetwork?: boolean; local_network?: boolean };
  storage?: { kv?: boolean; quotaKb?: number };
  secrets?: { read?: string[] };
};

export type PluginSummary = {
  id: string;
  name: string;
  version: string;
  apiVersion?: string;
  schemaVersion?: number;
  runtime?: string;
  kinds: string[];
  capabilities?: string[];
  enabled: boolean;
  valid: boolean;
  state?: PluginState;
  health: PluginHealth;
  healthCheckedAt?: string | null;
  description?: LocalizedText;
  homepage?: string | null;
  license?: string | null;
  icon?: string | null;
  permissions?: PluginPermissions | null;
  permissionsSummary?: string[];
  configSchema?: JsonSchema | null;
  limits?: Record<string, unknown> | null;
  lastError?: string | null;
  dir?: string;
};

export type PluginDetail = PluginSummary & { manifest?: unknown };

export type PluginsListResponse = {
  ok: boolean;
  plugins: PluginSummary[];
  count?: number;
  scannedAt?: string | null;
};

export type RescanResponse = PluginsListResponse & {
  added?: string[];
  removed?: string[];
  changed?: string[];
  total?: number;
};

export type PluginMutationResponse = {
  ok: boolean;
  changed?: boolean;
  plugin?: PluginSummary;
};

export type PluginLogEntry = {
  ts: string;
  level: "info" | "warn" | "error" | string;
  message: string;
};

export type PluginLogsResponse = {
  ok: boolean;
  id: string;
  entries: PluginLogEntry[];
  count?: number;
  capacity?: number;
};

export type PluginHealthResponse = {
  ok: boolean;
  id?: string;
  health?: PluginHealth;
  checkedAt?: string | null;
};

export type PluginErrorBody = { ok?: false; error?: string; reason?: string | null; message?: string };

/** JSON Schema (подмножество, которое разрешает хост: type, properties, required, enum, default, description, format, minimum, maximum, pattern, x-kadr-secret). */
export type JsonSchemaProperty = {
  type?: string | string[];
  format?: string;
  title?: string | LocalizedText;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  multipleOf?: number;
  pattern?: string;
  "x-kadr-secret"?: boolean;
};

export type JsonSchema = {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: unknown;
};

/* ────────────────────────────── Источники ────────────────────────────── */

export type SourceProtocol = "mp4" | "webm" | "hls" | "dash" | "other" | string;

export type SourceQuality = {
  height: number;
  width: number;
  bitrate_kbps: number;
  /** бэкенд F0 отдаёт `codec`; contract-поле — `video_codec`/`videoCodec` (принимаем все). */
  codec?: string | null;
  video_codec?: string | null;
  videoCodec?: string | null;
  hdr?: string | null;
  audio_langs: string[];
  audio_languages?: string[];
  audio_codecs: string[];
  source_label?: string | null;
};

export type SourceCandidate = {
  id: string;
  provider: string;
  item_id: string;
  title: string;
  protocol: SourceProtocol;
  url?: string;
  /** task-53: проксированный URL кандидата из resolve (для HLS — манифест через /api/proxy). */
  proxyUrl?: string | null;
  proxy_url?: string | null;
  playUrl?: string | null;
  headers?: Record<string, string>;
  quality: SourceQuality;
  score: number;
  playable: boolean;
  providers?: string[];
  year?: string | null;
  subtitle?: string | null;
  legal?: boolean | null;
};

/** Qualification metadata from the title page: sources must match it. */
export type SourceSearchMeta = {
  year?: string | number;
  kind?: "movie" | "series";
  originalTitle?: string;
  titleId?: string;
};

export type SourcesSearchRequest = {
  q: string;
  page?: number;
  year?: string;
  kind?: "movie" | "series";
  originalTitle?: string;
  titleId?: string;
};

export type SourceRejected = {
  provider?: string;
  title?: string;
  year?: string | null;
  kind?: string | null;
  code?: string;
  reason?: string;
};

export type SourcesSearchResponse = {
  ok: boolean;
  candidates: SourceCandidate[];
  took_ms: number;
  available?: boolean;
  reason?: string | null;
  message?: string | null;
  error?: string | null;
  rejected?: SourceRejected[];
  rejected_count?: number;
};

export type SourcesResolveRequest = { pluginId: string; itemId: string; candidate_id?: string };

export type SourcesResolveResponse = {
  ok: boolean;
  playUrl?: string | null;
  play_url?: string | null;
  /** task-53: проксированный URL (для HLS/DASH playUrl уже равен ему; для MP4/WebM — запасной путь). */
  proxyUrl?: string | null;
  proxy_url?: string | null;
  /** id сессии прокси = candidate_id из resolve (TTL 30 мин). */
  sid?: string | null;
  /** true, если playUrl — прямой URL апстрима, а не прокси. */
  direct?: boolean | null;
  /** true, если поток надо играть через hls.js (HLS). */
  hls_js?: boolean | null;
  pluginId?: string | null;
  took_ms?: number | null;
  protocol?: SourceProtocol | null;
  candidate_id?: string | null;
  candidateId?: string | null;
  provider?: string | null;
  startLevel?: number | null;
  hlsConfig?: Record<string, unknown> | null;
  dashConfig?: Record<string, unknown> | null;
  subtitles?: unknown[];
  candidates?: SourceCandidate[];
  available?: boolean;
  reason?: string | null;
  message?: string | null;
  error?: string | null;
};

/* ────────────────────────────── Ошибки ────────────────────────────── */

export type ApiFailureKind = "offline" | "timeout" | "http" | "bad-response";

/** Ошибка запроса к локальному API: различаем «сервер недоступен» и HTTP-ошибку с телом {ok:false,error,reason}. */
export class PluginsApiError extends Error {
  kind: ApiFailureKind;
  status: number;
  code: string;
  reason: string | null;
  constructor(kind: ApiFailureKind, message: string, opts: { status?: number; code?: string; reason?: string | null } = {}) {
    super(message);
    this.name = "PluginsApiError";
    this.kind = kind;
    this.status = opts.status ?? 0;
    this.code = opts.code ?? kind;
    this.reason = opts.reason ?? null;
  }
}

export function isOfflineError(error: unknown): boolean {
  return error instanceof PluginsApiError && (error.kind === "offline" || error.code === "offline" || error.code === "upstream_unreachable" || error.status === 502 || error.status === 503 || error.status === 504);
}

export function isPluginsApiError(error: unknown): error is PluginsApiError {
  return error instanceof PluginsApiError;
}

export type RequestOptions = { signal?: AbortSignal; timeoutMs?: number };

async function request<T>(path: string, init: RequestInit = {}, opts: RequestOptions = {}): Promise<T> {
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 12000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
  } catch (error) {
    if (opts.signal?.aborted && !timedOut) throw new PluginsApiError("timeout", "Запрос отменён", { code: "aborted" });
    if (timedOut) throw new PluginsApiError("timeout", "Локальный сервер не ответил вовремя", { code: "timeout" });
    throw new PluginsApiError("offline", (error as Error)?.message || "Локальный сервер недоступен", { code: "offline" });
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }

  const text = await response.text().catch(() => "");
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const body = (data ?? {}) as PluginErrorBody;
    const code = typeof body.error === "string" ? body.error : `http_${response.status}`;
    throw new PluginsApiError(response.status === 0 ? "offline" : "http", body.reason || body.message || body.error || `HTTP ${response.status}`, {
      status: response.status,
      code,
      reason: typeof body.reason === "string" ? body.reason : null,
    });
  }
  if (data == null || typeof data !== "object") {
    throw new PluginsApiError("bad-response", "Сервер вернул не JSON", { status: response.status, code: "bad_response" });
  }
  const obj = data as { ok?: boolean; error?: string; reason?: string };
  // Контракт: ошибки приходят как {ok:false,error,reason} — иногда с HTTP 200 у старых версий прокси.
  if (obj.ok === false && (obj.error || obj.reason)) {
    throw new PluginsApiError("http", obj.reason || obj.error || "Ошибка API", { status: response.status, code: obj.error || "error", reason: obj.reason ?? null });
  }
  return data as T;
}

/* ────────────────────────────── Нормализация ────────────────────────────── */

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : v == null ? fallback : String(v));
const num = (v: unknown, fallback = 0): number => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
};
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : []);

export function normalizeHealth(v: unknown): PluginHealth {
  const h = str(v, "unknown").toLowerCase();
  return h === "ok" || h === "degraded" || h === "down" || h === "unknown" ? h : h || "unknown";
}

export function normalizePlugin(raw: unknown): PluginSummary {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const enabled = Boolean(r.enabled);
  const valid = r.valid === undefined ? String(r.state ?? "") !== "invalid" : Boolean(r.valid);
  const state = str(r.state, enabled ? "enabled" : valid ? "disabled" : "invalid");
  const permissions = (r.permissions && typeof r.permissions === "object" ? r.permissions : null) as PluginPermissions | null;
  return {
    id: str(r.id),
    name: str(r.name) || str(r.id) || "Плагин",
    version: str(r.version, "0.0.0"),
    apiVersion: r.apiVersion != null ? str(r.apiVersion) : undefined,
    schemaVersion: r.schemaVersion != null ? num(r.schemaVersion) : undefined,
    runtime: r.runtime != null ? str(r.runtime) : undefined,
    kinds: strArr(r.kinds),
    capabilities: strArr(r.capabilities),
    enabled,
    valid,
    state,
    health: normalizeHealth(r.health),
    healthCheckedAt: typeof r.healthCheckedAt === "string" ? r.healthCheckedAt : null,
    description: (r.description ?? null) as LocalizedText,
    homepage: typeof r.homepage === "string" ? r.homepage : null,
    license: typeof r.license === "string" ? r.license : null,
    icon: typeof r.icon === "string" ? r.icon : null,
    permissions,
    permissionsSummary: strArr(r.permissionsSummary),
    configSchema: r.configSchema && typeof r.configSchema === "object" ? (r.configSchema as JsonSchema) : null,
    limits: r.limits && typeof r.limits === "object" ? (r.limits as Record<string, unknown>) : null,
    lastError: typeof r.lastError === "string" && r.lastError ? r.lastError : null,
    dir: typeof r.dir === "string" ? r.dir : undefined,
  };
}

export function normalizeLogEntry(raw: unknown): PluginLogEntry {
  if (typeof raw === "string") return { ts: "", level: "info", message: raw };
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const level = str(r.level, "info").toLowerCase();
  return {
    ts: str(r.ts ?? r.time ?? r.timestamp),
    level: level === "warn" || level === "warning" ? "warn" : level === "error" ? "error" : "info",
    message: str(r.message ?? r.msg ?? r.text),
  };
}

export function normalizeQuality(raw: unknown): SourceQuality {
  const q = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    height: num(q.height, 0),
    width: num(q.width, 0),
    bitrate_kbps: num(q.bitrate_kbps ?? q.bitrateKbps, 0),
    codec: typeof q.codec === "string" ? q.codec : null,
    video_codec: typeof q.video_codec === "string" ? q.video_codec : typeof q.videoCodec === "string" ? q.videoCodec : null,
    hdr: typeof q.hdr === "string" ? q.hdr : null,
    audio_langs: strArr(q.audio_langs ?? q.audio_languages ?? q.audioLangs),
    audio_codecs: strArr(q.audio_codecs ?? q.audioCodecs),
    source_label: typeof q.source_label === "string" ? q.source_label : typeof q.sourceLabel === "string" ? q.sourceLabel : null,
  };
}

export function normalizeCandidate(raw: unknown): SourceCandidate {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const protocol = str(r.protocol, "other").toLowerCase();
  return {
    id: str(r.id),
    provider: str(r.provider),
    item_id: str(r.item_id ?? r.itemId),
    title: str(r.title),
    protocol,
    url: typeof r.url === "string" ? r.url : undefined,
    proxyUrl: typeof r.proxyUrl === "string" && r.proxyUrl ? r.proxyUrl : typeof r.proxy_url === "string" && r.proxy_url ? r.proxy_url : null,
    playUrl: typeof r.playUrl === "string" && r.playUrl ? r.playUrl : typeof r.play_url === "string" && r.play_url ? r.play_url : null,
    headers: r.headers && typeof r.headers === "object" ? (r.headers as Record<string, string>) : undefined,
    quality: normalizeQuality(r.quality),
    score: num(r.score, 0),
    playable: Boolean(r.playable),
    providers: strArr(r.providers),
    year: typeof r.year === "string" ? r.year : typeof r.year === "number" ? String(r.year) : null,
    subtitle: typeof r.subtitle === "string" ? r.subtitle : null,
    legal: typeof r.legal === "boolean" ? r.legal : null,
  };
}

/* ────────────────────────────── Запросы: плагины ────────────────────────────── */

export async function fetchPlugins(opts: RequestOptions = {}): Promise<{ plugins: PluginSummary[]; scannedAt: string | null }> {
  const data = await request<PluginsListResponse>("/api/plugins", {}, opts);
  const list = Array.isArray(data.plugins) ? data.plugins : [];
  return { plugins: list.map(normalizePlugin).filter((p) => p.id), scannedAt: typeof data.scannedAt === "string" ? data.scannedAt : null };
}

export async function fetchPlugin(id: string, opts: RequestOptions = {}): Promise<PluginDetail> {
  // Бэкенд: GET /api/plugins/{id} → { ok, plugin: PluginSummary & { manifest } } (плоский PluginDetail, без вложенности).
  const data = await request<{ ok: boolean; plugin?: unknown }>(`/api/plugins/${encodeURIComponent(id)}`, {}, opts);
  const raw = (data.plugin ?? {}) as Record<string, unknown>;
  return { ...normalizePlugin(raw), manifest: raw.manifest };
}

export async function rescanPlugins(opts: RequestOptions = {}): Promise<{
  plugins: PluginSummary[];
  scannedAt: string | null;
  added: string[];
  removed: string[];
  changed: string[];
  total: number;
}> {
  const data = await request<RescanResponse>("/api/plugins/rescan", { method: "POST" }, opts);
  const list = Array.isArray(data.plugins) ? data.plugins : [];
  return {
    plugins: list.map(normalizePlugin).filter((p) => p.id),
    scannedAt: typeof data.scannedAt === "string" ? data.scannedAt : null,
    added: strArr(data.added),
    removed: strArr(data.removed),
    changed: strArr(data.changed),
    total: num(data.total, list.length),
  };
}

export async function setPluginEnabled(id: string, enabled: boolean, opts: RequestOptions = {}): Promise<{ changed: boolean; plugin: PluginSummary | null }> {
  const data = await request<PluginMutationResponse>(
    `/api/plugins/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`,
    { method: "POST" },
    opts,
  );
  return { changed: Boolean(data.changed), plugin: data.plugin ? normalizePlugin(data.plugin) : null };
}

export async function checkPluginHealth(id: string, opts: RequestOptions = {}): Promise<{ health: PluginHealth; checkedAt: string | null }> {
  const data = await request<PluginHealthResponse>(`/api/plugins/${encodeURIComponent(id)}/health`, { method: "POST" }, opts);
  return { health: normalizeHealth(data.health), checkedAt: typeof data.checkedAt === "string" ? data.checkedAt : null };
}

export async function fetchPluginLogs(id: string, opts: RequestOptions = {}): Promise<{ entries: PluginLogEntry[]; capacity: number }> {
  const data = await request<PluginLogsResponse>(`/api/plugins/${encodeURIComponent(id)}/logs`, {}, opts);
  const entries = (Array.isArray(data.entries) ? data.entries : []).map(normalizeLogEntry).filter((e) => e.message);
  return { entries, capacity: num(data.capacity, 200) };
}

/* ────────────────────────────── Запросы: источники ────────────────────────────── */

export type CleanSourceMeta = {
  year?: string;
  kind?: "movie" | "series";
  originalTitle?: string;
  titleId?: string;
};

export function cleanSourceMeta(meta?: SourceSearchMeta | null): CleanSourceMeta | undefined {
  if (!meta) return undefined;
  const yearRaw = meta.year == null ? "" : String(meta.year).trim();
  const year = /^(18|19|20)\d{2}$/.test(yearRaw) ? yearRaw : undefined;
  const kind = meta.kind === "movie" || meta.kind === "series" ? meta.kind : undefined;
  const originalRaw = (meta.originalTitle || "").replace(/\s+/g, " ").trim();
  const originalTitle = originalRaw.length > 0 ? originalRaw : undefined;
  const titleId = meta.titleId && meta.titleId.trim() ? meta.titleId.trim() : undefined;
  if (!year && !kind && !originalTitle && !titleId) return undefined;
  return { year, kind, originalTitle, titleId };
}

export async function searchSources(
  q: string,
  page: number | undefined,
  opts: RequestOptions = {},
  meta?: SourceSearchMeta,
): Promise<SourcesSearchResponse> {
  const query = q.trim();
  if (!query) throw new PluginsApiError("bad-response", "Пустой запрос не отправляется", { code: "empty_query" });
  const clean = cleanSourceMeta(meta);
  const body: SourcesSearchRequest = { q: query };
  if (page && page > 1) body.page = page;
  if (clean?.year) body.year = clean.year;
  if (clean?.kind) body.kind = clean.kind;
  if (clean?.originalTitle) body.originalTitle = clean.originalTitle;
  if (clean?.titleId) body.titleId = clean.titleId;
  const data = await request<SourcesSearchResponse>("/api/sources/search", { method: "POST", body: JSON.stringify(body) }, { timeoutMs: 15000, ...opts });
  const candidates = (Array.isArray(data.candidates) ? data.candidates : []).map(normalizeCandidate).filter((c) => c.id || c.item_id);
  const rejected = Array.isArray(data.rejected)
    ? data.rejected.filter((row): row is SourceRejected => Boolean(row && typeof row === "object"))
    : [];
  return {
    ok: data.ok !== false,
    candidates,
    took_ms: num(data.took_ms, 0),
    available: typeof data.available === "boolean" ? data.available : undefined,
    reason: typeof data.reason === "string" ? data.reason : null,
    message: typeof data.message === "string" ? data.message : null,
    error: typeof data.error === "string" ? data.error : null,
    rejected,
    rejected_count: typeof data.rejected_count === "number" ? data.rejected_count : rejected.length,
  };
}

export async function resolveSource(req: SourcesResolveRequest, opts: RequestOptions = {}): Promise<SourcesResolveResponse> {
  const body: SourcesResolveRequest = { pluginId: req.pluginId, itemId: req.itemId };
  if (req.candidate_id) body.candidate_id = req.candidate_id;
  const data = await request<SourcesResolveResponse>("/api/sources/resolve", { method: "POST", body: JSON.stringify(body) }, { timeoutMs: 20000, ...opts });
  return {
    ...data,
    ok: data.ok !== false,
    playUrl: typeof data.playUrl === "string" ? data.playUrl : typeof data.play_url === "string" ? data.play_url : null,
    proxyUrl: typeof data.proxyUrl === "string" && data.proxyUrl ? data.proxyUrl : typeof data.proxy_url === "string" && data.proxy_url ? data.proxy_url : null,
    sid: typeof data.sid === "string" && data.sid ? data.sid : null,
    direct: typeof data.direct === "boolean" ? data.direct : null,
    hls_js: typeof data.hls_js === "boolean" ? data.hls_js : null,
    pluginId: typeof data.pluginId === "string" && data.pluginId ? data.pluginId : null,
    took_ms: typeof data.took_ms === "number" ? data.took_ms : null,
    protocol: typeof data.protocol === "string" ? data.protocol.toLowerCase() : null,
    candidate_id: typeof data.candidate_id === "string" ? data.candidate_id : typeof data.candidateId === "string" ? data.candidateId : null,
    provider: typeof data.provider === "string" ? data.provider : null,
    startLevel: typeof data.startLevel === "number" ? data.startLevel : null,
    candidates: Array.isArray(data.candidates) ? data.candidates.map(normalizeCandidate) : [],
    available: typeof data.available === "boolean" ? data.available : undefined,
    reason: typeof data.reason === "string" ? data.reason : null,
    message: typeof data.message === "string" ? data.message : null,
    error: typeof data.error === "string" ? data.error : null,
  };
}

/* ────────────────────────────── task-53: probe + playback metrics ────────────────────────────── */

/** Ответ `POST /api/sources/probe {candidate_id}`: TTFB/throughput/variants/height (кэш 5–10 мин на бэке). */
export type SourceProbeResponse = {
  ok?: boolean;
  protocol?: string | null;
  ttfb_ms?: number | null;
  rtt_ms?: number | null;
  throughput_kbps?: number | null;
  height?: number | null;
  width?: number | null;
  bitrate_kbps?: number | null;
  variants?: unknown;
  cached?: boolean | null;
  error?: string | null;
  candidate_id?: string | null;
};

/** Побочный (best-effort) probe: не бросает, чтобы не ломать воспроизведение; ждём не дольше 2.5 с. */
export async function probeSourceCandidate(candidateId: string, opts: RequestOptions = {}): Promise<SourceProbeResponse | null> {
  if (!candidateId) return null;
  try {
    const data = await request<SourceProbeResponse>("/api/sources/probe", { method: "POST", body: JSON.stringify({ candidate_id: candidateId }) }, { timeoutMs: 2500, ...opts });
    return data;
  } catch {
    return null;
  }
}

/**
 * Сессия воспроизведения для `POST /api/sources/metrics` (whitelisted-поля бэкенда `PlaybackSession`,
 * хранение — data/playback-metrics.json, без URL/заголовков и без телеметрии наружу).
 * Сервер принимает `{session:{…}}` или плоский объект; лишние ключи отбрасывает.
 */
export type PlaybackMetricSession = {
  provider?: string;
  candidate_id?: string;
  startup_ms?: number;
  ttfb_ms?: number;
  rebuffer_ratio?: number;
  avg_bitrate_kbps?: number;
  switch_count?: number;
  playtime_ms?: number;
  events?: string[];
};

/** Отправка сессии метрик (fire-and-forget; при закрытии вкладки — через sendBeacon). */
export function postPlaybackMetrics(session: PlaybackMetricSession, opts: { beacon?: boolean } = {}): void {
  // Только разрешённые сервером скалярные поля и имена событий — без playUrl, заголовков и кусков манифеста.
  const clean: PlaybackMetricSession = {};
  if (session.provider) clean.provider = String(session.provider).slice(0, 80);
  if (session.candidate_id) clean.candidate_id = String(session.candidate_id).slice(0, 128);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : undefined);
  for (const k of ["startup_ms", "ttfb_ms", "rebuffer_ratio", "avg_bitrate_kbps", "playtime_ms"] as const) {
    const n = num(session[k]);
    if (n !== undefined) clean[k] = n;
  }
  if (typeof session.switch_count === "number" && Number.isFinite(session.switch_count) && session.switch_count >= 0) clean.switch_count = Math.round(session.switch_count);
  if (Array.isArray(session.events) && session.events.length) clean.events = session.events.slice(0, 64).map((e) => String(e).slice(0, 40));
  if (Object.keys(clean).length <= 2) return; // нечего сохранять, кроме идентификаторов
  const body = JSON.stringify({ session: clean });
  try {
    if (opts.beacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      navigator.sendBeacon("/api/sources/metrics", new Blob([body], { type: "application/json" }));
      return;
    }
    void fetch("/api/sources/metrics", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body, keepalive: true }).catch(() => {});
  } catch {
    /* метрики не должны влиять на воспроизведение */
  }
}

/* ────────────────────────────── Тексты причин ────────────────────────────── */

/** Человекочитаемая причина, почему онлайн-поиск недоступен (available:false / reason / HTTP-коды). */
export function sourceReasonText(reason: string | null | undefined, ru: boolean): string {
  switch ((reason || "").toLowerCase()) {
    case "missing_credential":
      return ru
        ? "Для этого провайдера не заданы учётные данные (ключ API). Секреты появятся в v1.5."
        : "This provider needs credentials (an API key) that are not configured yet. Secrets arrive in v1.5.";
    case "demo_mode":
      return ru
        ? "Демо-режим: онлайн-источники отключены, доступен только демонстрационный каталог."
        : "Demo mode: online sources are disabled, only the demo catalog is available.";
    case "no_enabled_sources":
    case "no_plugins":
    case "no_providers":
    case "no_enabled_providers":
    case "none_enabled":
      return ru
        ? "Нет включённых плагинов-провайдеров. Включите источник в разделе «Плагины»."
        : "No enabled source plugins. Turn a provider on in “Plugins”.";
    case "not_configured":
      return ru ? "Провайдер не настроен: заполните параметры в разделе «Плагины»." : "The provider is not configured yet: fill in its settings under “Plugins”.";
    case "disabled":
      return ru ? "Плагин-провайдер выключен." : "The provider plugin is disabled.";
    case "offline":
      return ru ? "Нет связи с локальным сервером." : "The local server is unreachable.";
    case "timeout":
    case "upstream_timeout":
      return ru ? "Источник не ответил вовремя. Попробуйте ещё раз." : "The source did not respond in time. Try again.";
    case "forbidden":
    case "policy":
    case "not_allowed":
      return ru ? "Источник отклонён политикой безопасности KADR." : "The source was rejected by KADR’s safety policy.";
    case "drm":
      return ru ? "Поток защищён DRM — такие источники не поддерживаются." : "The stream is DRM-protected and is not supported.";
    case "496":
    case "http_496":
      return ru ? "Провайдер вернул код 496 (доступ ограничен). Попробуйте другой источник." : "The provider returned code 496 (access restricted). Try another source.";
    case "no_candidates":
      return ru ? "Подходящих кандидатов нет." : "No suitable candidates.";
    default:
      return reason ? reason : ru ? "Онлайн-поиск сейчас недоступен." : "Online search is unavailable right now.";
  }
}

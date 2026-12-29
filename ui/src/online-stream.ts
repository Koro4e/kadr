/**
 * Общий resolve онлайн-кандидата → объект OnlinePlayback для плеера KADR.
 * Используется списком источников (SourcesPanel) и панелями плеера
 * («Источник» и «Серии»), чтобы HLS/failover/ошибки собирались в одном месте.
 */
import {
  isPluginsApiError,
  resolveSource,
  sourceReasonText,
  type SourceCandidate,
  type SourceQuality,
  type SourcesResolveResponse,
} from "./plugins-api";
import type { OnlinePlayback } from "./OnlinePlayback";

export type StreamTarget = {
  /** pluginId провайдера (org.kadr.lordfilm, org.kadr.kinobase, …). */
  pluginId: string;
  /** item_id для /api/sources/resolve; для серии может нести суффикс `|s=1|e=2`. */
  itemId: string;
  /** Базовый item_id страницы (без суффикса) — его хранит плеер для выбора серий. */
  baseItemId?: string;
  candidateId?: string;
  title: string;
  titleId?: string;
  protocol?: string;
  quality?: SourceQuality;
  season?: number;
  episode?: number;
};

export type StreamResolveResult =
  | { kind: "stream"; stream: OnlinePlayback; response: SourcesResolveResponse }
  | { kind: "dash"; response: SourcesResolveResponse }
  | { kind: "error"; message: string; reason?: string | null; response?: SourcesResolveResponse };

type Translate = (en: string, ru: string) => string;

function heightText(q: SourceQuality | undefined): string {
  return q && q.height > 0 ? `${q.height}p` : "";
}

function protoText(protocol: string): string {
  return protocol === "hls" ? "HLS" : protocol.toUpperCase();
}

export function streamTargetFromCandidate(
  candidate: SourceCandidate,
  meta: { title: string; titleId?: string },
): StreamTarget {
  return {
    pluginId: candidate.provider,
    itemId: candidate.item_id,
    baseItemId: candidate.item_id,
    candidateId: candidate.id,
    title: candidate.title || meta.title,
    titleId: meta.titleId,
    protocol: candidate.protocol,
    quality: candidate.quality,
  };
}

/**
 * Быстрый повторный resolve и прогрев соседних серий.
 * Сервер уже кеширует ответы провайдеров, но сам HTTP-раунд + повторный resolve
 * при переключении серии занимают время; поэтому держим результат в памяти вкладки
 * (TTL 3 мин, только успешные потоки) и умеем прогревать следующий эпизод заранее.
 */
const RESOLVE_CACHE_TTL_MS = 180_000;
const resolveCache = new Map<string, { at: number; result: StreamResolveResult }>();
const resolveInFlight = new Map<string, Promise<StreamResolveResult>>();

function resolveKey(target: StreamTarget): string {
  return `${target.pluginId}|${target.itemId}|${target.candidateId ?? ""}`;
}

/** Готовый поток из кеша (или null). Ошибки не кешируются. */
export function peekResolvedStream(target: StreamTarget): StreamResolveResult | null {
  const key = resolveKey(target);
  const hit = resolveCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > RESOLVE_CACHE_TTL_MS) {
    resolveCache.delete(key);
    return null;
  }
  return hit.result;
}

export async function resolveStreamTarget(target: StreamTarget, ru: boolean, t: Translate): Promise<StreamResolveResult> {
  const key = resolveKey(target);
  const hit = peekResolvedStream(target);
  if (hit) return hit;
  const flight = resolveInFlight.get(key);
  if (flight) return flight;
  const p = resolveStreamTargetUncached(target, ru, t)
    .then((result) => {
      if (result.kind === "stream") {
        resolveCache.set(key, { at: Date.now(), result });
        if (resolveCache.size > 64) {
          const oldest = resolveCache.keys().next().value;
          if (oldest != null) resolveCache.delete(oldest);
        }
      }
      return result;
    })
    .finally(() => {
      resolveInFlight.delete(key);
    });
  resolveInFlight.set(key, p);
  return p;
}

/**
 * Прогрев resolve для будущей серии: не блокирует UI и не шумит ошибками.
 * Возвращает поток (свежий или из кеша), чтобы вызывающий мог прогреть и его плейлист.
 */
export function prefetchStreamTarget(target: StreamTarget, ru: boolean, t: Translate): Promise<OnlinePlayback | null> {
  if (peekResolvedStream(target)?.kind === "stream") {
    return Promise.resolve((peekResolvedStream(target) as { kind: "stream"; stream: OnlinePlayback }).stream);
  }
  return resolveStreamTarget(target, ru, t)
    .then((res) => (res.kind === "stream" ? res.stream : null))
    .catch(() => null);
}

const warmAt = new Map<string, number>();
const WARM_MIN_INTERVAL_MS = 4_000;
/** Потолок битрейта стартового уровня (как START_MAX_BITRATE_BPS в OnlinePlayback). */
const WARM_START_MAX_BPS = 2_600_000;

/**
 * Прогрев HLS-плейлистов потока через локальный прокси: master + дочерние плейлисты
 * стартового видео-варианта и аудиодорожки + их первые сегменты (warm=1) кладутся
 * в кеш браузера и бэкенда, поэтому hls.js при переключении серии стартует мгновенно.
 * `hint` — startLevel из resolve (индекс уровня в списке hls.js, отсортированном по высоте).
 */
export async function warmPlayback(playUrl: string, hint?: number | null): Promise<void> {
  if (!playUrl || !playUrl.startsWith("/api/proxy")) return;
  const now = Date.now();
  const last = warmAt.get(playUrl);
  if (last != null && now - last < WARM_MIN_INTERVAL_MS) return;
  warmAt.set(playUrl, now);
  try {
    const resp = await fetch(playUrl, { credentials: "omit" });
    if (!resp.ok) return;
    const text = await resp.text();
    if (!text.includes("#EXTM3U") || !text.includes("#EXT-X-STREAM-INF")) return;
    const picks: string[] = [];
    const variants: Array<{ url: string; bw: number; height: number; audioGroup: string }> = [];
    const audios: Array<{ group: string; uri: string; isDefault: boolean }> = [];
    let pendingBw = -1;
    let pendingHeight = 0;
    let pendingAudioGroup = "";
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith("#EXT-X-STREAM-INF")) {
        const m = /BANDWIDTH=(\d+)/i.exec(line);
        pendingBw = m ? Number(m[1]) : 0;
        const rm = /RESOLUTION=\d+x(\d+)/i.exec(line);
        pendingHeight = rm ? Number(rm[1]) : 0;
        const ag = /AUDIO="([^"]*)"/i.exec(line);
        pendingAudioGroup = ag ? ag[1] : "";
        continue;
      }
      if (line.startsWith("#EXT-X-MEDIA")) {
        if (/TYPE=SUBTITLES/i.test(line)) continue;
        const m = /URI="([^"]+)"/.exec(line);
        if (m && m[1] && /TYPE=AUDIO/i.test(line)) {
          const g = /GROUP-ID="([^"]*)"/i.exec(line);
          audios.push({ group: g ? g[1] : "", uri: m[1], isDefault: /DEFAULT=YES/i.test(line) });
        }
        continue;
      }
      if (line.startsWith("#")) continue;
      if (pendingBw >= 0) {
        variants.push({ url: line, bw: pendingBw, height: pendingHeight, audioGroup: pendingAudioGroup });
        pendingBw = -1;
        pendingHeight = 0;
        pendingAudioGroup = "";
      }
    }
    // hls.js сортирует уровни по высоте (затем по битрейту) — повторяем этот порядок,
    // чтобы индекс startLevel из resolve указывал на тот же вариант.
    variants.sort((a, b) => {
      if (a.height !== b.height) return a.height - b.height;
      return a.bw - b.bw;
    });
    if (!variants.length) return;
    // Выбираем тот же стартовый уровень, что и chooseStartLevel в OnlinePlayback:
    // подсказка resolve, если укладывается в потолок; иначе самый высокий ≤ 2.6 Мбит/с.
    let startIdx = -1;
    if (typeof hint === "number" && Number.isFinite(hint) && hint >= 0) {
      const h = Math.max(0, Math.min(Math.round(hint), variants.length - 1));
      const hBw = variants[h]?.bw || 0;
      if (hBw > 0 && hBw <= WARM_START_MAX_BPS) startIdx = h;
    }
    if (startIdx < 0) {
      for (let i = 0; i < variants.length; i++) {
        const bw = variants[i].bw;
        if (bw > 0 && bw <= WARM_START_MAX_BPS) startIdx = i;
      }
      if (startIdx < 0) startIdx = 0;
    }
    const startVariant = variants[startIdx];
    if (!startVariant) return;
    // Аудиодорожка по умолчанию из той же группы, что у стартового видео-варианта
    // (у Kinobase группы аудио различаются по качеству: audio480/audio720/audio1080).
    const sameGroup = audios.filter((a) => a.group === startVariant.audioGroup);
    const defaultAudio =
      sameGroup.find((a) => a.isDefault)?.uri ||
      sameGroup[0]?.uri ||
      audios.find((a) => a.isDefault)?.uri ||
      audios[0]?.uri ||
      "";
    // Греем только стартовый видео-вариант и его аудиодорожку: остальные варианты
    // hls.js запросит сам при переключении ABR.
    picks.push(startVariant.url);
    if (defaultAudio) picks.push(defaultAudio);
    const uniqPicks = [...new Set(picks)];
    const playlists = await Promise.all(
      uniqPicks.map((u) =>
        fetch(u, { credentials: "omit" })
          .then((r) => (r.ok ? r.text() : ""))
          .catch(() => ""),
      ),
    );
    // Догреваем первый сегмент (и init-сегмент fMP4) стартового видео-варианта и
    // аудиодорожки: бэкенд кладёт их в горячий кеш, поэтому первый кадр появляется
    // без похода к CDN. Остальные варианты подгрузятся при переключении ABR.
    const media = new Set<string>();
    const addMedia = (u: string) => {
      if (u && u.startsWith("/api/proxy")) media.add(u);
    };
    for (let i = 0; i < playlists.length; i++) {
      const text = playlists[i];
      if (!text.includes("#EXTM3U") || text.includes("#EXT-X-STREAM-INF")) continue;
      const isStartVideo = i === 0;
      const isAudio = defaultAudio !== "" && uniqPicks[i] === defaultAudio;
      if (!isStartVideo && !isAudio) continue;
      const lines = text.split(/\r?\n/);
      for (const raw of lines) {
        const line = raw.trim();
        if (line.startsWith("#EXT-X-MAP")) {
          const m = /URI="([^"]+)"/.exec(line);
          if (m) addMedia(m[1]);
          continue;
        }
        if (!line || line.startsWith("#")) continue;
        addMedia(line);
        break;
      }
    }
    await Promise.allSettled(
      // warm=1: только прогревочные запросы сегментов кладутся в горячий кеш бэкенда.
      [...media].map((u) =>
        fetch(u + (u.includes("?") ? "&" : "?") + "warm=1", { credentials: "omit" }).then((r) => (r.ok ? r.arrayBuffer() : null)),
      ),
    );
  } catch {
    /* прогрев — необязательный */
  }
}

async function resolveStreamTargetUncached(target: StreamTarget, ru: boolean, t: Translate): Promise<StreamResolveResult> {
  let res: SourcesResolveResponse;
  try {
    res = await resolveSource({ pluginId: target.pluginId, itemId: target.itemId, candidate_id: target.candidateId });
  } catch (e) {
    let message: string;
    let reason: string | null = null;
    if (isPluginsApiError(e)) {
      if (e.kind === "offline" || e.kind === "timeout") {
        message = e.kind === "offline" ? t("The local server is unreachable.", "Нет связи с локальным сервером.") : t("The server did not respond in time.", "Сервер не ответил вовремя.");
      } else if (e.status === 409 && e.code === "not_playable") {
        reason = e.code;
        message = t("This candidate is not playable right now.", "Этот кандидат сейчас невоспроизводим.");
      } else if (e.status === 404) {
        message = t("The engine does not know this item any more (404). Try searching again.", "Движок больше не знает этот материал (404). Попробуйте найти заново.");
      } else {
        reason = e.reason || e.code;
        message = (e.reason && sourceReasonText(e.reason, ru)) || e.message || `HTTP ${e.status}`;
      }
    } else {
      message = e instanceof Error ? e.message : String(e);
    }
    return { kind: "error", message, reason };
  }
  if (res.available === false) {
    const reason = res.reason || "unavailable";
    return { kind: "error", reason, message: sourceReasonText(reason, ru), response: res };
  }
  const protocol = (res.protocol || target.protocol || "").toLowerCase();
  const playUrl = res.playUrl || "";
  if (!playUrl) {
    return { kind: "error", message: t("The engine returned no playback URL.", "Движок не вернул ссылку на поток."), response: res };
  }
  if (protocol === "dash") return { kind: "dash", response: res };
  const chosenId = res.candidate_id || res.candidateId || target.candidateId || res.sid || playUrl;
  const q = res.candidates?.find((c) => c.id === chosenId)?.quality || target.quality;
  const effectiveProtocol = protocol || "hls";
  const qualityText = [heightText(q), protoText(effectiveProtocol)].filter(Boolean).join(" · ") || t("Online", "Онлайн");
  const base = {
    protocol: effectiveProtocol,
    provider: res.pluginId || res.provider || target.pluginId,
    pluginId: target.pluginId,
    itemId: target.baseItemId ?? target.itemId,
    itemTitle: target.title,
    qualityText,
    titleId: target.titleId || "",
    candidateId: chosenId,
    sid: res.sid || undefined,
    season: target.season,
    episode: target.episode,
  };
  if (protocol === "hls") {
    const hlsUrl = res.proxyUrl || playUrl;
    // Резервные HLS-кандидаты для failover: тот же item/провайдер, протокол hls, есть URL.
    const failover = (res.candidates || [])
      .filter((c) => c && c.id && c.protocol === "hls" && (c.item_id === target.itemId || (target.baseItemId != null && c.item_id === target.baseItemId)) && c.provider === target.pluginId)
      .map((c) => ({
        candidateId: c.id,
        provider: c.provider || target.pluginId,
        protocol: "hls",
        playUrl: c.id === chosenId ? hlsUrl : c.proxyUrl || c.playUrl || "",
        title: c.title || target.title,
        qualityText: [heightText(c.quality), "HLS"].filter(Boolean).join(" · "),
      }))
      .filter((c) => Boolean(c.playUrl));
    failover.sort((a, b) => (a.candidateId === chosenId ? -1 : b.candidateId === chosenId ? 1 : 0));
    return {
      kind: "stream",
      response: res,
      stream: {
        ...base,
        playUrl: hlsUrl,
        startLevel: typeof res.startLevel === "number" ? res.startLevel : null,
        failover,
      },
    };
  }
  return { kind: "stream", response: res, stream: { ...base, playUrl } };
}

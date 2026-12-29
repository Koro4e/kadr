/**
 * task-53 (F2): адаптивное онлайн-воспроизведение HLS через hls.js внутри существующего плеера KADR.
 *
 * Что делает модуль:
 *  - `mountOnlinePlayback(video, stream, callbacks)` создаёт hls.js-сессию для `protocol === "hls"`
 *    (нативный MP4/WebM сюда не попадает — он идёт прежним путём: `src=playUrl` у <video>);
 *  - конфиг hls.js — docs/sources-engine.md §6.1: enableWorker, lowLatencyMode:false, startFragPrefetch,
 *    abrEwmaDefaultEstimate из `POST /api/sources/probe` (или разумный fallback), abrBandWidthFactor 0.9,
 *    abrBandWidthUpFactor 0.7, буферы 30/120 с / 60 МБ / backBuffer 30 с, frag/manifest LoadPolicy;
 *  - `startLevel` выставляется по `MANIFEST_PARSED` (из resolve `startLevel`, иначе по probe/оценке скорости),
 *    `autoLevelCapping` — потолок по высоте экрана/устройству;
 *  - ERROR: NETWORK → `startLoad()` с backoff, MEDIA → `recoverMediaError()` / `swapAudioCodec()` +
 *    `recoverMediaError()`, при повторной фатальной ошибке или «неизлечимой» (манифест/ключи) — failover
 *    на следующий HLS-кандидат из resolve (`candidates[].proxyUrl`) с сохранением `currentTime`;
 *  - события метрик (manifest_parsed, first_frame, frag_loaded, level_switched, downshift, stalled,
 *    failover, playback_ended…) → `POST /api/sources/metrics` (локальный JSON на бэкенде, без URL и наружу);
 *  - живой снимок состояния для OSD-плашки и блока «Диагностика воспроизведения» (`useOnlineDiagnostics`).
 *
 * Прокси-URL приходят из resolve (`proxyUrl` / `playUrl`) и используются как есть: hls.js сам URI не переписывает.
 */
import { useSyncExternalStore } from "react";
import Hls, { type ErrorData, type HlsConfig } from "hls.js";
import {
  postPlaybackMetrics,
  probeSourceCandidate,
  type PlaybackMetricSession,
  type SourceProbeResponse,
} from "./plugins-api";

/* ─────────────────────────────── Типы ─────────────────────────────── */

/** Один HLS-кандидат (для failover). URL уже проксированный (или прямой для моков/локальных сетей). */
export type OnlineFailoverCandidate = {
  candidateId: string;
  provider: string;
  protocol: string;
  playUrl: string;
  title?: string;
  qualityText?: string;
};

/** Результат resolve, переданный в существующий плеер App.tsx. */
export type OnlinePlayback = {
  /** URL для <video>: для MP4/WebM — прямой/проксированный файл; для HLS — проксированный манифест. */
  playUrl: string;
  protocol: string;
  provider: string;
  itemTitle: string;
  qualityText: string;
  titleId: string;
  candidateId: string;
  /** id сессии прокси (= candidate_id из resolve), TTL 30 мин на бэке. */
  sid?: string;
  /** Стартовый уровень из resolve (индекс варианта в манифесте) или null — выбрать по probe. */
  startLevel?: number | null;
  /** Для HLS: выбранный кандидат первым + резервные HLS-кандидаты из resolve для failover. */
  failover?: OnlineFailoverCandidate[];
  /** pluginId провайдера (org.kadr.lordfilm, …) — по нему плеер запрашивает список серий. */
  pluginId?: string;
  /** Базовый item_id страницы (без суффикса серии) — для переключения серий. */
  itemId?: string;
  /** Какая серия играет сейчас (если поток разрешён с суффиксом `|s=…|e=…`). */
  season?: number;
  episode?: number;
};

export type PlaybackPhase =
  | "idle"
  | "unsupported"
  | "probing"
  | "loading-manifest"
  | "buffering"
  | "playing"
  | "paused"
  | "recovering"
  | "failover"
  | "ended"
  | "error";

export type PlaybackLevelInfo = { index: number; height: number; bitrateKbps: number; name: string };
export type PlaybackAudioInfo = { index: number; name: string; lang: string; default: boolean };

/** Живой снимок сессии (для plашки в плеере и блока «Диагностика»). */
export type PlaybackSnapshot = {
  engine: "hls.js" | "native" | "none";
  protocol: string;
  phase: PlaybackPhase;
  provider: string;
  candidateId: string;
  title: string;
  quality: string;
  levelIndex: number;
  levelCount: number;
  levels: PlaybackLevelInfo[];
  manualLevel: number | null;
  /** Звуковые дорожки текущей группы HLS (озвучки). */
  audioTracks: PlaybackAudioInfo[];
  /** Активная дорожка (индекс в audioTracks), -1 если нет. */
  audioTrackIndex: number;
  capping: number | null;
  /** Оценка полосы hls.bandwidthEstimate, кбит/с. */
  estimatedKbps: number;
  bufferSec: number;
  startupMs: number | null;
  ttfbMs: number | null;
  failoverIndex: number;
  failoverCount: number;
  switches: number;
  downshifts: number;
  recoveries: number;
  stalledMs: number;
  fragsLoaded: number;
  events: string[];
  error: string | null;
  notice: string | null;
  probe: SourceProbeResponse | null;
};

export type OnlinePlaybackOptions = {
  isRu: () => boolean;
  /** Текст ошибки для оверлея плеера ("" — скрыть). */
  onError?: (message: string) => void;
  /** Видео готово к воспроизведению (MSE создан / canplay). */
  onReady?: () => void;
  onSnapshot?: (snapshot: PlaybackSnapshot) => void;
};

export type OnlinePlaybackHandle = {
  /** Остановить сессию: снять слушатели, hls.destroy(), дослать метрики. */
  destroy: () => void;
  /** Ручной выбор уровня (индекс); null — вернуть авто-ABR. */
  setManualLevel: (index: number | null) => void;
  /** Ручной выбор звуковой дорожки (индекс в hls.audioTracks). */
  setAudioTrack: (index: number) => void;
  getSnapshot: () => PlaybackSnapshot;
};

export function isAdaptiveProtocol(protocol?: string | null): boolean {
  const p = (protocol || "").toLowerCase();
  return p === "hls" || p === "dash";
}

/* ─────────────────────────── Живая диагностика (внешнее хранилище) ─────────────────────────── */

let lastSnapshot: PlaybackSnapshot | null = null;
const diagListeners = new Set<() => void>();

function publishDiag(snapshot: PlaybackSnapshot | null): void {
  lastSnapshot = snapshot;
  diagListeners.forEach((cb) => {
    try {
      cb();
    } catch {
      /* подписчик не должен ломать плеер */
    }
  });
}

/** Подписка на последний снимок сессии (для «Диагностики воспроизведения»). */
export function subscribeOnlineDiagnostics(cb: () => void): () => void {
  diagListeners.add(cb);
  return () => {
    diagListeners.delete(cb);
  };
}

export function getOnlineDiagnostics(): PlaybackSnapshot | null {
  return lastSnapshot;
}

/** Последний снимок (null, пока адаптивный поток ни разу не запускался в этой вкладке). */
export function useOnlineDiagnostics(): PlaybackSnapshot | null {
  return useSyncExternalStore(subscribeOnlineDiagnostics, getOnlineDiagnostics, () => null);
}

/* ─────────────────────────────── Константы ─────────────────────────────── */

/** Ожидание probe убрано: hls.js стартует сразу, probe идёт параллельно (см. boot()). */
/** Оценка полосы, если probe не ответил или вернул 0: не оставляем дефолтные 500 кбит/с hls.js. */
const DEFAULT_ESTIMATE_BPS = 2_000_000;
const MAX_ESTIMATE_BPS = 10_000_000;
/** Выше какого разрешения не подниматься при autoLevelCapping. */
const MAX_AUTO_HEIGHT = 1080;
/** Запас по полосе при стартовом выборе уровня, если startLevel не задан бэкендом. */
const START_BANDWIDTH_SAFETY = 0.8;
/** Потолок битрейта первого фрагмента: ~720p, чтобы первый кадр появился быстро. */
const START_MAX_BITRATE_BPS = 2_600_000;

/** Сборка конфигурации hls.js по docs/sources-engine.md §6.1. */
export function buildHlsConfig(estimateBps: number): Partial<HlsConfig> {
  const estimate = Math.max(300_000, Math.min(MAX_ESTIMATE_BPS, Math.round(estimateBps || DEFAULT_ESTIMATE_BPS)));
  return {
    enableWorker: true,
    lowLatencyMode: false, // VOD; live-режим — вне этой задачи
    // startLevel ставим в MANIFEST_PARSED и сами запускаем загрузку (см. ниже): при autoStartLoad:true первый
    // фрагмент мог бы запроситься с авто-уровнем ещё до того, как мы узнали варианты манифеста.
    autoStartLoad: false,
    startFragPrefetch: true,
    abrEwmaDefaultEstimate: estimate,
    abrEwmaDefaultEstimateMax: MAX_ESTIMATE_BPS,
    abrEwmaFastVoD: 3.0,
    abrEwmaSlowVoD: 9.0,
    abrBandWidthFactor: 0.9,
    abrBandWidthUpFactor: 0.7,
    maxBufferLength: 30,
    maxMaxBufferLength: 120,
    maxBufferSize: 60 * 1000 * 1000,
    backBufferLength: 30,
    maxBufferHole: 0.5,
    maxStarvationDelay: 4,
    maxLoadingDelay: 4,
    fragLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 8000,
        maxLoadTimeMs: 20000,
        timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
        errorRetry: { maxNumRetry: 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
      },
    },
    manifestLoadPolicy: {
      default: {
        maxTimeToFirstByteMs: 8000,
        maxLoadTimeMs: 15000,
        timeoutRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 2000 },
        errorRetry: { maxNumRetry: 2, retryDelayMs: 1000, maxRetryDelayMs: 4000 },
      },
    },
    // Прокси/прямой поток: без cookies; кастомные заголовки не выставляем (candidate.headers добавляет бэкенд-прокси).
    xhrSetup: (xhr: XMLHttpRequest) => {
      try {
        xhr.withCredentials = false;
      } catch {
        /* некоторые окружения не дают менять withCredentials */
      }
    },
  };
}

/** Потолок индекса уровня по высоте экрана/устройства (для autoLevelCapping). */
export function autoLevelCapIndex(levels: Array<{ height?: number; bitrate?: number }>): number {
  const n = levels.length;
  if (n <= 1) return Math.max(0, n - 1);
  let maxH = MAX_AUTO_HEIGHT;
  try {
    const sh = window.screen?.height || 0;
    if (sh > 0) maxH = Math.min(maxH, Math.max(720, sh));
    const weak = (navigator.hardwareConcurrency || 8) <= 2;
    if (weak) maxH = Math.min(maxH, 720);
  } catch {
    /* вне браузера — остаётся MAX_AUTO_HEIGHT */
  }
  let cap = n - 1;
  for (let i = 0; i < n; i++) {
    const h = Number(levels[i]?.height || 0);
    if (h > 0 && h > maxH) {
      cap = Math.max(0, i - 1);
      break;
    }
  }
  return cap;
}

/**
 * Стартовый уровень: приоритет — `startLevel` из resolve (индекс уровня, как его отдал движок);
 * иначе — самый высокий вариант в пределах 80% оценки полосы (probe/abrEwmaDefaultEstimate), не выше capping;
 * если ничего не подходит — самый низкий (быстрее первый кадр).
 */
export function chooseStartLevel(
  levels: Array<{ height?: number; bitrate?: number }>,
  hint: number | null | undefined,
  estimateBps: number,
  capIndex: number,
): number {
  const n = levels.length;
  if (!n) return -1;
  const maxAllowed = Math.max(0, Math.min(n - 1, capIndex));
  // Стартовый уровень ограничен и по полосе, и по битрейту: первый фрагмент 1080p (5+ Мбит/с)
  // грузится в разы дольше; стартуем ≤ ~720p, дальше ABR сам поднимает качество.
  const budget = Math.min(Math.max(0, estimateBps) * START_BANDWIDTH_SAFETY, START_MAX_BITRATE_BPS);
  let picked = -1;
  for (let i = 0; i <= maxAllowed; i++) {
    const br = Number(levels[i]?.bitrate || 0);
    if (br > 0 && br <= budget) picked = i;
  }
  if (typeof hint === "number" && Number.isFinite(hint) && hint >= 0) {
    const h = Math.max(0, Math.min(Math.round(hint), maxAllowed));
    const hBr = Number(levels[h]?.bitrate || 0);
    // Первый кадр важнее максимального качества: подсказка движка (часто «0» = самый тяжёлый
    // вариант, 1080p/5 Мбит/с) тормозит старт. Берём её, только если она укладывается в
    // стартовый бюджет полосы; иначе — облегчённый уровень, а ABR поднимет качество сам.
    if (hBr > 0 && hBr <= budget) return h;
    if (picked >= 0) return picked;
    return h;
  }
  if (picked < 0) picked = 0;
  return picked;
}

function bufferAhead(video: HTMLVideoElement): number {
  try {
    const t = video.currentTime;
    const buf = video.buffered;
    for (let i = 0; i < buf.length; i++) {
      if (buf.start(i) <= t + 0.25 && buf.end(i) >= t - 0.05) return Math.max(0, buf.end(i) - t);
    }
    if (buf.length > 0) return Math.max(0, buf.end(buf.length - 1) - t);
  } catch {
    /* буфер может быть недоступен до MSE init */
  }
  return 0;
}

/* ─────────────────────────────── Основной вход ─────────────────────────────── */

/**
 * Создать и запустить сессию адаптивного воспроизведения на существующем <video>.
 * Возвращает handle; `destroy()` обязателен при закрытии плеера/смене потока.
 */
export function mountOnlinePlayback(video: HTMLVideoElement, stream: OnlinePlayback, opts: OnlinePlaybackOptions): OnlinePlaybackHandle {
  const tr = (en: string, ruText: string) => (opts.isRu() ? ruText : en);
  let destroyed = false;
  let hls: Hls | null = null;
  let engine: "hls.js" | "native" | "none" = "none";
  let timers: number[] = [];
  let removeNative: Array<() => void> = [];
  let currentCandidateId = stream.candidateId;
  let currentProvider = stream.provider;
  const tried = new Set<string>([stream.candidateId]);
  const failoverList: OnlineFailoverCandidate[] = Array.isArray(stream.failover) && stream.failover.length ? stream.failover : [];
  const primary: OnlineFailoverCandidate = failoverList[0] || {
    candidateId: stream.candidateId,
    provider: stream.provider,
    protocol: stream.protocol,
    playUrl: stream.playUrl,
    title: stream.itemTitle,
    qualityText: stream.qualityText,
  };

  let estimateBps = DEFAULT_ESTIMATE_BPS;
  let probe: SourceProbeResponse | null = null;
  let pendingSeek: number | null = null;
  let lastPlayableTime = 0;

  // — метрики сессии (то, что уйдёт в POST /api/sources/metrics и data/playback-metrics.json) —
  let sessionStart = performance.now();
  let firstFrameMs: number | null = null;
  let firstFlushSent = false;
  let ttfbMs: number | null = null;
  let submitting = false;
  let netFatal = 0;
  let mediaFatal = 0;
  let lastTimeWall = 0;
  let lastEmitAt = 0;
  let bufferingSince: number | null = null;
  /** интервалы для flush (после отправки обнуляются) */
  let playMs = 0;
  let watchMs = 0;
  let stallMsSinceFlush = 0;
  let stallMsTotal = 0;
  let switchesSinceFlush = 0;
  let switchesTotal = 0;
  let downshiftsTotal = 0;
  let recoveriesTotal = 0;
  let failoversTotal = 0;
  let fragsLoadedTotal = 0;
  let bitrateWeight = 0;
  let bitrateSumKbps = 0;
  let eventsSinceFlush: string[] = [];
  let eventsTotal: string[] = [];
  let prevLevel = -1;

  // — снимок —
  const makeSnapshot = (): PlaybackSnapshot => ({
    engine,
    protocol: stream.protocol,
    phase: "idle",
    provider: currentProvider,
    candidateId: currentCandidateId,
    title: stream.itemTitle,
    quality: stream.qualityText,
    levelIndex: -1,
    levelCount: 0,
    levels: [],
    manualLevel: null,
    audioTracks: [],
    audioTrackIndex: -1,
    capping: null,
    estimatedKbps: 0,
    bufferSec: 0,
    startupMs: firstFrameMs,
    ttfbMs,
    failoverIndex: failoversTotal,
    failoverCount: Math.max(1, failoverList.length),
    switches: switchesTotal,
    downshifts: downshiftsTotal,
    recoveries: recoveriesTotal,
    stalledMs: Math.round(stallMsTotal),
    fragsLoaded: fragsLoadedTotal,
    events: eventsTotal.slice(-14),
    error: null,
    notice: null,
    probe,
  });
  let snap: PlaybackSnapshot = makeSnapshot();
  const emit = () => {
    if (destroyed) return;
    snap.engine = engine;
    snap.provider = currentProvider;
    snap.candidateId = currentCandidateId;
    snap.startupMs = firstFrameMs;
    snap.ttfbMs = ttfbMs;
    snap.failoverIndex = failoversTotal;
    snap.failoverCount = Math.max(1, failoverList.length);
    snap.switches = switchesTotal;
    snap.downshifts = downshiftsTotal;
    snap.recoveries = recoveriesTotal;
    snap.stalledMs = Math.round(stallMsTotal);
    snap.fragsLoaded = fragsLoadedTotal;
    snap.events = eventsTotal.slice(-14);
    snap.probe = probe;
    if (hls) {
      try {
        snap.estimatedKbps = Math.round((hls.bandwidthEstimate || estimateBps) / 1000);
        snap.levelCount = hls.levels ? hls.levels.length : snap.levelCount;
        snap.levels = hls.levels
          ? hls.levels.map((l, i) => ({ index: i, height: Number(l.height || 0), bitrateKbps: Math.round(Number(l.bitrate || 0) / 1000), name: String(l.name || "") }))
          : [];
        const audioTracks = (hls.audioTracks || []) as Array<{ name?: string; lang?: string; default?: boolean }>;
        snap.audioTracks = audioTracks.map((t, i) => ({
          index: i,
          name: String(t.name || ""),
          lang: String(t.lang || ""),
          default: Boolean(t.default),
        }));
        const activeAudio = typeof hls.audioTrack === "number" ? hls.audioTrack : -1;
        snap.audioTrackIndex =
          activeAudio >= 0 && activeAudio < snap.audioTracks.length ? activeAudio : snap.audioTracks.length ? 0 : -1;
        if (typeof hls.autoLevelCapping === "number") snap.capping = hls.autoLevelCapping;
      } catch {
        /* после destroy hls может быть уже частично разобран */
      }
    }
    snap.bufferSec = bufferAhead(video);
    const copy: PlaybackSnapshot = {
      ...snap,
      levels: snap.levels.slice(),
      audioTracks: snap.audioTracks.map((t) => ({ ...t })),
      events: snap.events.slice(),
    };
    snap = copy;
    try {
      (window as unknown as { __kadrOnlineSnapshot?: PlaybackSnapshot }).__kadrOnlineSnapshot = copy;
    } catch {
      /* noop */
    }
    publishDiag(copy);
    try {
      opts.onSnapshot?.(copy);
    } catch {
      /* подписчик не должен ломать воспроизведение */
    }
  };

  const setPhase = (phase: PlaybackPhase, notice: string | null = null) => {
    snap.phase = phase;
    snap.notice = notice;
    emit();
  };
  const pushEvent = (name: string) => {
    eventsSinceFlush.push(name);
    eventsTotal.push(name);
    if (eventsTotal.length > 120) eventsTotal = eventsTotal.slice(-120);
  };

  /* ─────────── метрики: POST /api/sources/metrics (только whitelisted-поля) ─────────── */

  const flushMetrics = (beacon: boolean, force = false) => {
    if (destroyed && !beacon) return;
    if (submitting) return;
    const playSeconds = playMs / 1000;
    if (!force && playMs < 1500 && firstFrameMs == null) return;
    if (!force && playMs < 500 && eventsSinceFlush.length === 0) return;
    const session: PlaybackMetricSession = {
      provider: currentProvider,
      candidate_id: currentCandidateId,
      events: eventsSinceFlush.slice(-64),
    };
    if (firstFrameMs != null && !firstFlushSent) session.startup_ms = Math.round(firstFrameMs);
    if (ttfbMs != null) session.ttfb_ms = Math.round(ttfbMs);
    if (playSeconds > 0) session.playtime_ms = Math.round(playMs);
    const denom = watchMs + stallMsSinceFlush;
    if (denom > 0 && stallMsSinceFlush > 0) session.rebuffer_ratio = Math.min(1, Math.max(0, stallMsSinceFlush / denom));
    if (bitrateWeight > 0) session.avg_bitrate_kbps = Math.round((bitrateSumKbps / bitrateWeight) * 10) / 10;
    if (switchesSinceFlush > 0) session.switch_count = switchesSinceFlush;
    submitting = true;
    try {
      postPlaybackMetrics(session, { beacon });
      if (firstFrameMs != null) firstFlushSent = true;
    } finally {
      submitting = false;
      // после отправки начинаем новый «сегмент» (бэк добавляет каждую отправку как отдельную сессию)
      playMs = 0;
      watchMs = 0;
      stallMsSinceFlush = 0;
      switchesSinceFlush = 0;
      bitrateWeight = 0;
      bitrateSumKbps = 0;
      eventsSinceFlush = [];
    }
  };

  /* ─────────── нативные слушатели <video> (общие для hls.js и native HLS) ─────────── */

  const onTimeUpdate = () => {
    if (destroyed) return;
    const now = performance.now();
    const t = video.currentTime;
    if (Number.isFinite(t) && t > 0) lastPlayableTime = t;
    const dt = lastTimeWall > 0 ? Math.min(2000, Math.max(0, now - lastTimeWall)) : 0;
    lastTimeWall = now;
    let forceEmit = false;
    if (!video.paused && !video.ended) {
      watchMs += dt;
      playMs += dt;
      if (firstFrameMs == null && t > 0.02) {
        firstFrameMs = now - sessionStart;
        pushEvent("first_frame");
        snap.phase = "playing";
        snap.notice = null;
        forceEmit = true;
      }
    }
    // снимок для OSD/«Диагностики» — не чаще ~2 раз в секунду (timeupdate идёт ~4 раза/с); первый кадр — сразу
    if (forceEmit || now - lastEmitAt > 450) {
      lastEmitAt = now;
      emit();
    }
  };

  const onWaiting = () => {
    if (destroyed) return;
    if (bufferingSince == null) {
      bufferingSince = performance.now();
      pushEvent("stalled");
    }
    if (snap.phase === "playing") {
      snap.phase = "buffering";
      snap.notice = null;
      emit();
    }
  };
  const onPlaying = () => {
    if (destroyed) return;
    const now = performance.now();
    if (bufferingSince != null) {
      const delta = Math.max(0, now - bufferingSince);
      stallMsSinceFlush += delta;
      stallMsTotal += delta;
      bufferingSince = null;
      pushEvent("rebuffer_end");
    }
    lastTimeWall = now;
    netFatal = 0;
    mediaFatal = 0;
    if (firstFrameMs != null) {
      snap.phase = "playing";
      snap.notice = null;
    }
    // После failover: если hls не позиционировал сам — докручиваем сохранённую позицию.
    if (pendingSeek != null && pendingSeek > 1) {
      try {
        if (Math.abs(video.currentTime - pendingSeek) > 1.5 && video.seekable.length > 0) {
          const end = video.seekable.end(video.seekable.length - 1);
          video.currentTime = Math.min(pendingSeek, Math.max(0, end - 0.5));
        }
      } catch {
        /* seeking может быть ещё недоступен */
      }
      pendingSeek = null;
    }
    emit();
  };
  const onPause = () => {
    if (destroyed) return;
    if (video.ended) return;
    lastTimeWall = 0;
    if (firstFrameMs != null) {
      snap.phase = "paused";
      emit();
    }
    flushMetrics(false);
  };
  const onEnded = () => {
    if (destroyed) return;
    lastTimeWall = 0;
    pushEvent("playback_ended");
    snap.phase = "ended";
    emit();
    flushMetrics(false, true);
  };
  const onSeeking = () => {
    if (destroyed) return;
    // ручной seek пользователя: при следующем переключении уровня буфер пересчитается
    emit();
  };
  const onVideoError = () => {
    if (destroyed) return;
    if (engine === "native") {
      failWith(tr("This stream failed to load. Try another candidate.", "Не удалось загрузить поток. Попробуйте другого кандидата."));
    }
    // для hls.js ошибки приходят в Hls.Events.ERROR; video.error здесь — производная от MSE
  };
  const onPageHide = () => {
    flushMetrics(true, true);
  };
  const addNative = (type: keyof HTMLVideoElementEventMap, fn: () => void) => {
    video.addEventListener(type, fn);
    removeNative.push(() => video.removeEventListener(type, fn));
  };

  const failWith = (message: string) => {
    snap.phase = "error";
    snap.error = message;
    snap.notice = null;
    emit();
    try {
      video.pause();
    } catch {
      /* noop */
    }
    try {
      opts.onError?.(message);
    } catch {
      /* noop */
    }
    flushMetrics(false, true);
  };

  const clearTimers = () => {
    timers.forEach((id) => window.clearTimeout(id));
    timers = [];
  };
  const destroyInstance = () => {
    clearTimers();
    const inst = hls;
    hls = null;
    if (inst) {
      try {
        inst.destroy();
      } catch {
        /* noop */
      }
    }
  };

  /* ─────────── создание hls.js для кандидата ─────────── */

  const createFor = (cand: OnlineFailoverCandidate, resumeAt: number | null, attempt: number) => {
    if (destroyed) return;
    currentCandidateId = cand.candidateId;
    currentProvider = cand.provider || currentProvider;
    netFatal = 0;
    mediaFatal = 0;
    prevLevel = -1;
    pendingSeek = resumeAt != null && resumeAt > 1 ? resumeAt : null;
    sessionStart = performance.now();
    lastTimeWall = 0;

    const fail = (en: string, ruText: string) => {
      if (cand.candidateId !== currentCandidateId) return;
      const message = tr(en, ruText);
      failWith(message);
    };

    if (stream.protocol === "dash") {
      // hls.js работает только с HLS (M3U8); DASH-манифесты он не разбирает.
      if (engine === "none") engine = "hls.js";
      snap.phase = "unsupported";
      snap.error = tr(
        "DASH streams are not supported by the built-in player yet (only HLS). Open the link in an external player or choose an HLS/MP4 source.",
        "DASH-потоки встроенный плеер пока не воспроизводит (поддерживается только HLS). Откройте ссылку во внешнем плеере или выберите HLS/MP4-источник.",
      );
      emit();
      opts.onError?.(snap.error);
      return;
    }
    if (!cand.playUrl) {
      fail("The engine returned no playback URL for this candidate.", "Движок не вернул ссылку на поток для этого кандидата.");
      return;
    }
    if (cand.playUrl.startsWith("https://") || cand.playUrl.startsWith("http://") || cand.playUrl.startsWith("/")) {
      /* ok */
    } else {
      fail("The engine returned an unsupported stream URL.", "Движок вернул ссылку неподдерживаемого формата.");
      return;
    }
    // Безопасность: для HLS через прокси бэкенд сам выставляет CORS; если браузер не умеет MSE — пробуем нативный HLS (Safari).
    if (!Hls.isSupported()) {
      if (cand.protocol === "hls" && video.canPlayType("application/vnd.apple.mpegurl")) {
        engine = "native";
        setPhase("loading-manifest");
        video.src = cand.playUrl;
        pushEvent("manifest_parsed");
        try {
          video.load();
        } catch {
          /* noop */
        }
        const nativePlay = () => {
          if (destroyed || engine !== "native") return;
          if (pendingSeek != null && pendingSeek > 1 && Number.isFinite(video.duration)) {
            try {
              video.currentTime = Math.min(pendingSeek, Math.max(0, video.duration - 0.5));
            } catch {
              /* noop */
            }
          }
          pendingSeek = null;
          const p = video.play();
          if (p && typeof p.catch === "function") p.catch(() => {});
        };
        video.addEventListener("loadedmetadata", nativePlay);
        video.addEventListener("canplay", nativePlay);
        removeNative.push(() => {
          video.removeEventListener("loadedmetadata", nativePlay);
          video.removeEventListener("canplay", nativePlay);
        });
        video.addEventListener("error", onVideoError);
        removeNative.push(() => video.removeEventListener("error", onVideoError));
        return;
      }
      engine = "none";
      fail("HLS playback is not supported by this browser.", "Этот браузер не умеет воспроизводить HLS (нет Media Source Extensions).");
      return;
    }

    engine = "hls.js";
    const config: Partial<HlsConfig> = buildHlsConfig(estimateBps);
    let instance: Hls;
    try {
      instance = new Hls(config);
    } catch (e) {
      engine = "none";
      fail(`Could not start the stream player: ${(e as Error)?.message || "hls.js error"}`, `Не удалось запустить плеер потока: ${(e as Error)?.message || "ошибка hls.js"}.`);
      return;
    }
    hls = instance;

    instance.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
      if (destroyed || instance !== hls) return;
      const levels = data.levels || instance.levels || [];
      const capIdx = autoLevelCapIndex(levels);
      // 1) потолок авто-выбора (1080p/экран/слабое устройство) — autoLevelCapping
      try {
        instance.autoLevelCapping = capIdx;
      } catch {
        /* some builds may not expose the setter before levels are loaded */
      }
      // 2) стартовый уровень: из resolve (startLevel) или по probe/оценке полосы — hls.startLevel по MANIFEST_PARSED
      const hint = attempt === 0 ? stream.startLevel ?? null : null;
      const startLevel = chooseStartLevel(levels, hint, estimateBps, capIdx);
      try {
        if (startLevel >= 0) instance.startLevel = startLevel;
      } catch {
        /* noop */
      }
      snap.levelCount = levels.length;
      snap.capping = capIdx;
      snap.levels = levels.map((l, i) => ({ index: i, height: Number(l.height || 0), bitrateKbps: Math.round(Number(l.bitrate || 0) / 1000), name: String(l.name || "") }));
      snap.levelIndex = startLevel;
      pushEvent("manifest_parsed");
      emit();
      try {
        // явный старт уже с выбранным уровнем (см. autoStartLoad:false в buildHlsConfig)
        instance.startLoad(pendingSeek != null ? pendingSeek : -1);
      } catch {
        failover("start");
        return;
      }
      setPhase("buffering", pendingSeek != null ? tr(`Resuming from ${Math.round(pendingSeek)} s…`, `Продолжаем с ${Math.round(pendingSeek)} с…`) : null);
      tryPlay();
    });

    instance.on(Hls.Events.LEVEL_SWITCHED, (_evt, data) => {
      if (destroyed || instance !== hls) return;
      const lvl = instance.levels?.[data.level];
      if (prevLevel >= 0 && data.level !== prevLevel) {
        switchesSinceFlush += 1;
        switchesTotal += 1;
        pushEvent("level_switched");
        if (data.level < prevLevel) {
          downshiftsTotal += 1;
          pushEvent("downshift");
        }
      }
      prevLevel = data.level;
      snap.levelIndex = data.level;
      snap.estimatedKbps = Math.round((instance.bandwidthEstimate || estimateBps) / 1000);
      if (lvl) {
        /* высота уровня доступна в snap.levels */
      }
      emit();
    });

    instance.on(Hls.Events.FRAG_LOADED, (_evt, data) => {
      if (destroyed || instance !== hls) return;
      const frag = data.frag;
      const st = frag?.stats;
      netFatal = 0;
      if (frag) {
        const lvl = instance.levels?.[frag.level];
        const dur = Number.isFinite(frag.duration) ? Number(frag.duration) : 0;
        if (dur > 0 && lvl && lvl.bitrate > 0) {
          // средний битрейт сессии, взвешенный по длительности загруженных фрагментов (кбит/с)
          bitrateWeight += dur;
          bitrateSumKbps += (lvl.bitrate / 1000) * dur;
        }
        if (ttfbMs == null && st?.loading && st.loading.first > 0) {
          ttfbMs = Math.max(0, st.loading.first - st.loading.start);
        }
        if (fragsLoadedTotal < 100000) fragsLoadedTotal += 1;
        if (eventsSinceFlush.length < 60) pushEvent("frag_loaded");
      }
      emit();
    });

    instance.on(Hls.Events.ERROR, (_evt, data: ErrorData) => {
      if (destroyed || instance !== hls) return;
      if (!data.fatal) {
        // нефатальные: буферизация/дырки — hls.js дожимает сам; фиксируем только простой буфера
        if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR && bufferingSince == null) {
          bufferingSince = performance.now();
          pushEvent("stalled");
          if (snap.phase === "playing") {
            snap.phase = "buffering";
            emit();
            // если прослойка «залипла» дольше 2.5 с без waiting-события — считаем ребуфером
            const started = bufferingSince;
            timers.push(
              window.setTimeout(() => {
                if (destroyed || instance !== hls || bufferingSince !== started) return;
                if (video.paused || video.ended) return;
                // watchdog: перезапуск загрузки с текущей позиции
                recoveriesTotal += 1;
                snap.recoveries = recoveriesTotal;
                emit();
                try {
                  instance.startLoad(Math.max(0, video.currentTime));
                } catch {
                  /* noop */
                }
              }, 2500),
            );
          }
        }
        return;
      }
      // ── фатальная ошибка hls.js ──
      recoveriesTotal += 1;
      const detail = String(data.details || "error");
      pushEvent("error_" + detail.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 30));
      const isNetwork = data.type === Hls.ErrorTypes.NETWORK_ERROR;
      const isMedia = data.type === Hls.ErrorTypes.MEDIA_ERROR;
      const isManifest = detail.startsWith("manifest");
      snap.recoveries = recoveriesTotal;
      snap.error = null;

      if (isNetwork && !isManifest) {
        netFatal += 1;
        // По политике §6.1: первый фатальный сетевой сбой → startLoad() с backoff; второй подряд → failover.
        if (netFatal < 2) {
          snap.phase = "recovering";
          snap.notice = tr("Network hiccup — reconnecting to the stream…", "Сеть подвела — переподключаемся к потоку…");
          emit();
          const delay = 700 * netFatal;
          timers.push(
            window.setTimeout(() => {
              if (destroyed || instance !== hls) return;
              if (video.error) {
                failover("network");
                return;
              }
              try {
                instance.startLoad(lastPlayableTime > 1 ? lastPlayableTime : -1);
                tryPlay();
              } catch {
                failover("network");
              }
            }, delay),
          );
          return;
        }
        failover("network");
        return;
      }
      if (isMedia) {
        mediaFatal += 1;
        snap.phase = "recovering";
        snap.notice = tr("Recovering the media pipeline…", "Восстанавливаем декодирование потока…");
        emit();
        try {
          if (mediaFatal === 1) {
            instance.recoverMediaError();
          } else if (mediaFatal === 2) {
            instance.swapAudioCodec();
            instance.recoverMediaError();
          } else {
            failover("media");
            return;
          }
          timers.push(
            window.setTimeout(() => {
              if (destroyed || instance !== hls) return;
              tryPlay();
            }, 250),
          );
        } catch {
          failover("media");
        }
        return;
      }
      // манифест/ключи/мукс/прочее — этот кандидат исчерпан, сразу пробуем следующий HLS-кандидат
      failover(isManifest ? "manifest" : detail);
    });

    instance.on(Hls.Events.LEVEL_LOADED, (_evt, data) => {
      if (destroyed || instance !== hls) return;
      if (ttfbMs == null && data.stats?.loading && data.stats.loading.first > 0) {
        ttfbMs = Math.max(0, data.stats.loading.first - data.stats.loading.start);
      }
    });

    instance.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
      if (destroyed || instance !== hls) return;
      emit();
    });

    instance.on(Hls.Events.AUDIO_TRACK_SWITCHED, () => {
      if (destroyed || instance !== hls) return;
      emit();
    });

    instance.on(Hls.Events.MEDIA_ATTACHED, () => {
      if (destroyed || instance !== hls) return;
      emit();
    });

    setPhase("loading-manifest");
    instance.attachMedia(video);
    instance.loadSource(cand.playUrl);
  };

  /** Запуск/продолжение воспроизведения (в т.ч. после паузы, восстановления, failover). */
  function tryPlay() {
    if (destroyed) return;
    if (engine === "native") return; // nativePlay повешен на loadedmetadata/canplay
    if (engine !== "hls.js") return;
    if (!video.paused || video.ended) return;
    // До готовности MSE play() может отклониться NotSupportedError — это нормально, повторим на canplay.
    const p = video.play();
    if (p && typeof p.catch === "function") {
      p.catch((error: unknown) => {
        const name = (error as { name?: string })?.name || "";
        if (name === "NotAllowedError") {
          snap.notice = tr(
            "Autoplay was blocked by the browser — press Space or the play button to start.",
            "Браузер заблокировал автовоспроизведение — нажмите пробел или кнопку воспроизведения.",
          );
          emit();
        }
      });
    }
  }

  /** Failover: закрыть текущую hls-сессию (метрики сегмента уже отправлены) и открыть следующий HLS-кандидат с той же позиции. */
  function failover(reason: string) {
    if (destroyed) return;
    const saved = video.currentTime > 1 ? video.currentTime : lastPlayableTime;
    // сегмент текущего кандидата фиксируем в локальных метриках
    flushMetrics(false, true);
    destroyInstance();
    engine = "none";
    const next = failoverList.find((c) => c && c.playUrl && c.protocol === "hls" && c.candidateId !== currentCandidateId && !tried.has(c.candidateId));
    if (!next) {
      snap.phase = "error";
      snap.error = tr(
        `Could not play the HLS stream (${reason}). Try another candidate or a local file.`,
        `Не удалось воспроизвести HLS-поток (${reason}). Попробуйте другого кандидата или локальный файл.`,
      );
      snap.notice = null;
      emit();
      try {
        video.pause();
      } catch {
        /* noop */
      }
      try {
        opts.onError?.(snap.error);
      } catch {
        /* noop */
      }
      return;
    }
    tried.add(next.candidateId);
    failoversTotal += 1;
    pushEvent("failover");
    try {
      opts.onError?.("");
    } catch {
      /* noop */
    }
    setPhase("failover", tr(`Primary source failed — switching to a backup stream…`, "Основной источник недоступен — переключаемся на резервный поток…"));
    createFor(next, saved > 1 ? saved : null, failoversTotal);
    emit();
  }

  /* ─────────── старт: hls.js сразу, probe параллельно ─────────── */

  const boot = () => {
    if (destroyed) return;
    pushEvent("playback_start");
    engine = "hls.js";
    if (stream.protocol === "dash") {
      createFor(primary, null, 0);
      return;
    }
    // Раньше boot ждал probe до 900 мс и только потом создавал hls.js. Теперь манифест
    // грузится сразу, а оценка полосы от probe просто уточняет стартовый уровень, если успела.
    void probeSourceCandidate(primary.candidateId)
      .then((probeResult) => {
        if (destroyed) return;
        probe = probeResult;
        if (probe && probe.ok !== false && typeof probe.throughput_kbps === "number" && probe.throughput_kbps > 0) {
          estimateBps = Math.max(300_000, Math.min(MAX_ESTIMATE_BPS, Math.round(probe.throughput_kbps * 1000)));
          if (typeof probe.ttfb_ms === "number" && probe.ttfb_ms >= 0 && ttfbMs == null) ttfbMs = probe.ttfb_ms;
        }
        emit();
      })
      .catch(() => {});
    createFor(primary, null, 0);
  };

  // — общие нативные слушатели <video> (один раз на сессию) —
  addNative("timeupdate", onTimeUpdate);
  addNative("waiting", onWaiting);
  addNative("playing", onPlaying);
  addNative("pause", onPause);
  addNative("ended", onEnded);
  addNative("seeking", onSeeking);
  addNative("canplay", () => {
    if (destroyed) return;
    try {
      opts.onReady?.();
    } catch {
      /* noop */
    }
    if (engine === "hls.js") tryPlay();
    emit();
  });
  addNative("loadedmetadata", () => {
    if (destroyed) return;
    emit();
  });
  window.addEventListener("pagehide", onPageHide);
  removeNative.push(() => window.removeEventListener("pagehide", onPageHide));

  void boot();
  emit();

  return {
    destroy: () => {
      if (destroyed) return;
      // фиксируем последний сегмент (если играли после прошлого flush)
      try {
        if (playMs > 300 || eventsSinceFlush.includes("first_frame")) flushMetrics(false, false);
      } catch {
        /* noop */
      }
      destroyed = true;
      clearTimers();
      removeNative.forEach((off) => {
        try {
          off();
        } catch {
          /* noop */
        }
      });
      removeNative = [];
      destroyInstance();
      try {
        if (engine !== "native") {
          video.pause();
          video.removeAttribute("src");
          video.load();
        }
      } catch {
        /* noop */
      }
      engine = "none";
    },
    setManualLevel: (index: number | null) => {
      if (!hls || destroyed) return;
      try {
        if (index == null || index < 0) {
          hls.currentLevel = -1; // авто-ABR
          snap.manualLevel = null;
        } else {
          hls.currentLevel = index;
          snap.manualLevel = index;
        }
        emit();
      } catch {
        /* noop */
      }
    },
    setAudioTrack: (index: number) => {
      if (!hls || destroyed) return;
      try {
        const tracks = (hls.audioTracks || []) as Array<{ name?: string; lang?: string; default?: boolean }>;
        if (!Number.isInteger(index) || index < 0 || index >= tracks.length) return;
        hls.audioTrack = index;
        snap.audioTrackIndex = index;
        emit();
      } catch {
        /* noop */
      }
    },
    getSnapshot: () => ({
      ...snap,
      levels: snap.levels.slice(),
      audioTracks: snap.audioTracks.map((t) => ({ ...t })),
      events: snap.events.slice(),
    }),
  };
}

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type SyntheticEvent,
} from "react";
import {
  ArrowLeft,
  Check,
  ListVideo,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  Settings as SettingsIcon,
  SkipForward,
  Tv,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import {
  mountOnlinePlayback,
  type OnlinePlayback,
  type OnlinePlaybackHandle,
  type PlaybackAudioInfo,
  type PlaybackLevelInfo,
  type PlaybackSnapshot,
} from "../../OnlinePlayback";
import {
  resolveOnlineStreams,
  type AutoOnlineResult,
} from "../../online-autoplay";
import {
  displayTitle,
  formatRuntime,
  formatTime,
  progressRatio,
  type ApiProgress,
} from "../../data";
import { resolveArtwork } from "../../artworkUrls";
import { providerLabel } from "../components/SourcePickerSheet";
import { Button, Sheet, Spinner } from "../components/ui";
import {
  errorText,
  fetchTitle,
  itemIdFor,
  putProgress,
  type ApiEpisode,
  type ProgressPayload,
  type TitleDetail,
} from "../lib/api";
import { useAmbient } from "../lib/ambient";
import { navigate, replaceLocation, titleHref, watchHref } from "../lib/router";
import { getRememberedTitle } from "../lib/search";
import { getPreferredSource, openSourcePicker, setPreferredSource } from "../lib/sourcePicker";
import { clearPendingLocalFile, peekPendingLocalFile } from "../lib/localPlayback";
import { useApp } from "../state/AppContext";

/* ─────────────────────────── constants & helpers ─────────────────────────── */

const STARTUP_TIMEOUT_MS = 18_000;
const SAVE_INTERVAL_MS = 5_000;
const REFRESH_INTERVAL_MS = 15_000;
const HIDE_CONTROLS_MS = 3_200;
const NEXT_COUNTDOWN_SECS = 5;
const SPEEDS = [0.75, 1, 1.25, 1.5, 2];

type PlayerPhase = "boot" | "resolving" | "ready" | "playing" | "error" | "ended" | "notfound";
type CandidateOutcome = "failed" | "stopped";

type StreamInfo = {
  provider: string;
  quality: string;
  protocol: string;
};

type PlayTarget = {
  season?: number;
  episode?: number;
  episodeRow?: ApiEpisode;
  startPosition: number;
};

type NextEpisode = {
  season: number;
  episode: number;
  name: string;
};

type SaveOptions = {
  force?: boolean;
  keepalive?: boolean;
  refresh?: boolean;
  position?: number;
};

type SessionBridge = {
  save: (opts?: SaveOptions) => boolean;
  onEnded: () => void;
  onPlaying: () => void;
  onCanPlay: () => void;
  onLoadedMetadata: () => void;
  onNativeError: () => void;
  onPause: () => void;
  onSeeked: () => void;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeSpeed(raw: unknown): number {
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0.25 && n <= 4) return n;
  return 1;
}

function formatSpeed(speed: number): string {
  return `${Number.isInteger(speed) ? speed : String(speed).replace(".", ",")}×`;
}

function sortEpisodes(rows: ApiEpisode[]): ApiEpisode[] {
  return [...rows]
    .filter((ep) => ep && Number.isFinite(Number(ep.season)) && Number.isFinite(Number(ep.episode)))
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

function episodeName(ep: ApiEpisode | undefined, lang: "ru" | "en"): string {
  if (!ep || ep.title == null) return "";
  const raw =
    typeof ep.title === "string"
      ? ep.title
      : lang === "ru"
        ? ep.title.ru || ep.title.en || ""
        : ep.title.en || ep.title.ru || "";
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (/^(серия|эпизод|episode)\s*\d+$/i.test(clean)) return "";
  return clean;
}

function timeValue(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isFinishedProgress(row: ApiProgress | null | undefined): boolean {
  if (!row) return false;
  const total = Number(row.duration_secs);
  const pos = Number(row.position_secs);
  if (!Number.isFinite(pos) || !Number.isFinite(total) || total <= 0) return false;
  return pos >= Math.max(0, total - 5) || (total >= 60 && pos / total >= 0.98);
}

function progressForEpisode(
  rows: ApiProgress[],
  season: number,
  episode: number,
  episodeRow?: ApiEpisode,
): ApiProgress | undefined {
  if (episodeRow?.id) {
    const byId = rows.find((r) => r && (r.episode_id === episodeRow.id || r.item_id === episodeRow.id));
    if (byId) return byId;
  }
  return rows.find((r) => r && r.season === season && r.episode === episode);
}

function episodeForProgress(row: ApiProgress, episodes: ApiEpisode[]): ApiEpisode | undefined {
  if (row.season != null && row.episode != null) {
    const byNumber = episodes.find((e) => e.season === row.season && e.episode === row.episode);
    if (byNumber) return byNumber;
  }
  return episodes.find(
    (e) =>
      (Boolean(row.episode_id) && e.id === row.episode_id) ||
      e.id === row.item_id ||
      (row.item_id && row.item_id.startsWith(`${e.id}:`)),
  );
}

function audioTrackLabel(track: PlaybackAudioInfo, index: number): string {
  const name = (track.name || "").trim();
  if (name) return name;
  const lang = (track.lang || "").toLowerCase();
  const labels: Record<string, string> = {
    ru: "Русский",
    rus: "Русский",
    en: "English",
    eng: "English",
    uk: "Українська",
    ukr: "Українська",
    kk: "Қазақша",
    de: "Deutsch",
    fr: "Français",
    es: "Español",
    it: "Italiano",
    tr: "Türkçe",
  };
  return labels[lang] || (track.lang ? track.lang.toUpperCase() : `Дорожка ${index + 1}`);
}

function bufferedEnd(video: HTMLVideoElement): number {
  try {
    const buf = video.buffered;
    let end = 0;
    for (let i = 0; i < buf.length; i += 1) end = Math.max(end, buf.end(i));
    if (Number.isFinite(video.duration) && video.duration > 0) end = Math.min(end, video.duration);
    return Math.max(0, end);
  } catch {
    return 0;
  }
}

/** Технический id плагина (org.kadr.xxx) → человеческое имя; обычные имена не трогаем. */
function providerName(raw: string): string {
  return /^(org\.kadr|source|lampac)\./.test(raw) ? providerLabel(raw) : raw;
}

/** Длинные названия набираются мельче, чтобы не занимать больше трёх строк. */
function titleSize(text: string): string {
  return text.length > 30 ? " is-long" : text.length > 16 ? " is-medium" : "";
}

/** Цвет кадра живёт, пока на экране сам плеер (в ТВ-режиме его задаёт пульт). */
function PlayerAmbient({ image }: { image: string | null | undefined }) {
  useAmbient(image);
  return null;
}

/** Кадр фильма во весь экран под загрузкой, ошибкой и финалом. */
function PlayerArt({ image }: { image: string | null | undefined }) {
  if (!image) return null;
  return <img className="player__art" src={image} alt="" aria-hidden="true" />;
}

/* ─────────────────────────────── component ─────────────────────────────── */

export default function PlayerPage({
  id,
  season,
  episode,
  position,
  source,
}: {
  id: string;
  season?: number;
  episode?: number;
  position?: number;
  /** Провайдер из шита «Выберите источник» (?source= в адресе /watch). */
  source?: string;
}) {
  const app = useApp();
  const tvMode = app.output === "tv";

  const appRef = useRef(app);
  appRef.current = app;
  // Источник из адреса — запасной путь, если модульная память выбора не пережила перезагрузку.
  const routeSourceRef = useRef<string | undefined>(source);
  routeSourceRef.current = source;

  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const handleRef = useRef<OnlinePlaybackHandle | null>(null);
  const genRef = useRef<AsyncGenerator<AutoOnlineResult, void, unknown> | null>(null);
  const currentStreamRef = useRef<OnlinePlayback | null>(null);
  const runIdRef = useRef(0);
  const sessionRef = useRef<SessionBridge | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const lastSaveAtRef = useRef(0);
  const lastRefreshAtRef = useRef(0);
  const seekingRef = useRef(false);
  const seekDraftRef = useRef(0);
  const nextEpisodeRef = useRef<NextEpisode | null>(null);

  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<PlayerPhase>("boot");
  const phaseRef = useRef<PlayerPhase>("boot");
  const [detail, setDetail] = useState<TitleDetail | null>(null);
  const [target, setTarget] = useState<PlayTarget | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [streamInfo, setStreamInfo] = useState<StreamInfo | null>(null);
  const [snap, setSnap] = useState<PlaybackSnapshot | null>(null);

  const [isPaused, setIsPaused] = useState(true);
  const [waiting, setWaiting] = useState(false);
  const [needsTap, setNeedsTap] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [seekingValue, setSeekingValue] = useState<number | null>(null);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const initialSpeed = normalizeSpeed(app.settings.playback_speed);
  const [speed, setSpeed] = useState(initialSpeed);
  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  const speedRef = useRef(speed);
  volumeRef.current = volume;
  mutedRef.current = muted;
  speedRef.current = speed;

  const [controlsVisible, setControlsVisible] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [seasonsOpen, setSeasonsOpen] = useState(false);
  const [selectedSeason, setSelectedSeason] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pipSupported, setPipSupported] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);

  const setPhaseSafe = useCallback((next: PlayerPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  /* ── derived view model ── */

  const isSeries = detail?.title.kind === "series";
  const titleName = detail ? displayTitle(detail.title, app.lang) : "";
  const sortedEpisodes = useMemo(() => sortEpisodes(detail?.episodes ?? []), [detail]);
  const seasonNumbers = useMemo(
    () => Array.from(new Set(sortedEpisodes.map((e) => e.season))).sort((a, b) => a - b),
    [sortedEpisodes],
  );
  const selectedEpisodes = useMemo(
    () => sortedEpisodes.filter((e) => e.season === selectedSeason),
    [sortedEpisodes, selectedSeason],
  );
  const episodeRow =
    target?.episodeRow ??
    (isSeries && target?.season != null && target.episode != null
      ? sortedEpisodes.find((e) => e.season === target.season && e.episode === target.episode)
      : undefined);
  const episodeNameText = episodeName(episodeRow, app.lang);
  const episodeCodeText =
    isSeries && target?.season != null && target.episode != null
      ? app.tr(`Сезон ${target.season}, серия ${target.episode}`, `Season ${target.season}, episode ${target.episode}`)
      : "";
  const artwork = useMemo(
    () => (detail ? resolveArtwork(detail.title) : { poster: null, backdrop: null }),
    [detail],
  );
  const backdrop = artwork.backdrop || artwork.poster;
  const nextEpisode = useMemo<NextEpisode | null>(() => {
    if (!isSeries || !target || target.season == null || target.episode == null) return null;
    const index = sortedEpisodes.findIndex((e) => e.season === target.season && e.episode === target.episode);
    if (index < 0) return null;
    const next = sortedEpisodes[index + 1];
    if (!next) return null;
    return { season: next.season, episode: next.episode, name: episodeName(next, app.lang) };
  }, [isSeries, target, sortedEpisodes, app.lang]);
  nextEpisodeRef.current = nextEpisode;

  const fallbackDuration = (() => {
    const minutes = episodeRow?.runtime_minutes ?? detail?.title.runtime_minutes ?? 0;
    return minutes && minutes > 0 ? minutes * 60 : 0;
  })();
  const totalDuration = duration > 0 ? duration : fallbackDuration;
  const displayedTime = seekingValue ?? currentTime;
  const playedPct = totalDuration > 0 ? clamp((displayedTime / totalDuration) * 100, 0, 100) : 0;
  const bufferedPct =
    totalDuration > 0 ? Math.max(playedPct, clamp((buffered / totalDuration) * 100, 0, 100)) : 0;
  const seekStyle = {
    "--p-progress": `${playedPct}%`,
    "--p-buffer": `${bufferedPct}%`,
  } as CSSProperties;
  const volumePct = (muted ? 0 : volume) * 100;
  const volumeStyle = { "--p-vol": `${volumePct}%` } as CSSProperties;

  const videoInteractive = phase === "ready" || phase === "playing";
  const showLoader = phase === "boot" || phase === "resolving";
  const showCenterPlay = videoInteractive && isPaused && needsTap && !settingsOpen && !seasonsOpen;
  const showBuffering = videoInteractive && waiting && !isPaused && !needsTap;
  const shouldAutoHide =
    videoInteractive && !isPaused && !settingsOpen && !seasonsOpen && !needsTap;
  const shouldAutoHideRef = useRef(false);
  shouldAutoHideRef.current = shouldAutoHide;

  const qualityOptions = useMemo(() => {
    const byHeight = new Map<number, PlaybackLevelInfo>();
    for (const level of snap?.levels ?? []) {
      if (!level || !Number.isFinite(level.height) || level.height <= 0) continue;
      const prev = byHeight.get(level.height);
      if (!prev || level.bitrateKbps > prev.bitrateKbps) byHeight.set(level.height, level);
    }
    return Array.from(byHeight.values()).sort((a, b) => b.height - a.height);
  }, [snap]);

  const audioTracks = snap?.audioTracks ?? [];
  const activeAudio = snap?.audioTrackIndex ?? -1;
  const activeLevel = snap?.manualLevel ?? null;
  const sourceLabel = streamInfo ? [providerName(streamInfo.provider), streamInfo.quality].filter(Boolean).join(" · ") : "";
  const engineLabel = !streamInfo
    ? ""
    : snap?.engine === "hls.js"
      ? app.tr("HLS · адаптивный", "HLS · adaptive")
      : snap?.engine === "native"
        ? app.tr("HLS · нативно", "HLS · native")
        : (streamInfo.protocol || "online").toUpperCase();

  /* ── TV mode: this component is never shown, go to the TV remote ── */

  useEffect(() => {
    if (!tvMode) return;
    // The cast button / a stale Back entry can leave us at /watch while output = tv.
    // Replace the entry so Back cannot land here again. App Shell already renders
    // TvPage for this state; this effect only fixes the history entry.
    navigate("/tv", { replace: true });
  }, [tvMode]);

  /* ── PiP capability + fullscreen state ── */

  useEffect(() => {
    const video = videoRef.current as (HTMLVideoElement & { requestPictureInPicture?: unknown }) | null;
    const doc = document as Document & { pictureInPictureEnabled?: boolean };
    setPipSupported(
      Boolean(doc.pictureInPictureEnabled && video && typeof video.requestPictureInPicture === "function"),
    );
  }, []);

  useEffect(() => {
    const onFullscreenChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", onFullscreenChange);
    onFullscreenChange();
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  /* ── controls auto-hide ── */

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current != null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const scheduleHide = useCallback(() => {
    clearHideTimer();
    if (!shouldAutoHideRef.current) return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      if (shouldAutoHideRef.current) setControlsVisible(false);
    }, HIDE_CONTROLS_MS);
  }, [clearHideTimer]);

  const wakeControls = useCallback(() => {
    setControlsVisible(true);
    scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    if (!shouldAutoHide) {
      clearHideTimer();
      setControlsVisible(true);
      return;
    }
    setControlsVisible(true);
    scheduleHide();
    return clearHideTimer;
  }, [shouldAutoHide, clearHideTimer, scheduleHide]);

  /* ── main session: load detail → resolve streams → start candidates → save progress ── */

  useEffect(() => {
    if (tvMode) return;
    const videoEl = videoRef.current;
    if (!videoEl) return;
    const video: HTMLVideoElement = videoEl;

    const runId = ++runIdRef.current;
    let disposed = false;
    const isAlive = () => !disposed && runIdRef.current === runId;

    let localTarget: PlayTarget | null = null;
    let localDetail: TitleDetail | null = null;
    let token = 0;
    let activeToken = 0;
    let startupTimer: number | null = null;
    let finishCandidate: ((outcome: CandidateOutcome) => void) | null = null;
    let onPlayingHook: (() => void) | null = null;
    let onCanPlayHook: (() => void) | null = null;
    let onLoadedMetadataHook: (() => void) | null = null;
    let onNativeErrorHook: (() => void) | null = null;
    let lastError = "";
    let resumeAt = 0;
    let generator: AsyncGenerator<AutoOnlineResult, void, unknown> | null = null;

    lastSaveAtRef.current = 0;

    /* reset the previous session's UI and media element */
    setPhaseSafe("boot");
    setDetail(null);
    setTarget(null);
    setErrorMessage("");
    setStreamInfo(null);
    setSnap(null);
    setIsPaused(true);
    setWaiting(false);
    setNeedsTap(false);
    setCurrentTime(0);
    setDuration(0);
    setBuffered(0);
    setSeekingValue(null);
    seekingRef.current = false;
    setControlsVisible(true);
    setSettingsOpen(false);
    setSeasonsOpen(false);
    setCountdown(null);
    genRef.current = null;
    sessionRef.current = null;

    const previousHandle = handleRef.current;
    handleRef.current = null;
    if (previousHandle) {
      try {
        previousHandle.destroy();
      } catch {
        /* noop */
      }
    }
    currentStreamRef.current = null;
    clearHideTimer();
    if (startupTimer != null) {
      window.clearTimeout(startupTimer);
      startupTimer = null;
    }
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {
      /* noop */
    }
    video.volume = volumeRef.current;
    video.muted = mutedRef.current;
    video.playbackRate = speedRef.current;

    function clearStartupTimer() {
      if (startupTimer != null) {
        window.clearTimeout(startupTimer);
        startupTimer = null;
      }
    }

    function cleanupCandidateResources() {
      clearStartupTimer();
      onPlayingHook = null;
      onCanPlayHook = null;
      onLoadedMetadataHook = null;
      onNativeErrorHook = null;
      const handle = handleRef.current;
      handleRef.current = null;
      currentStreamRef.current = null;
      if (handle) {
        try {
          handle.destroy();
        } catch {
          /* noop */
        }
      }
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch {
        /* noop */
      }
    }

    function maybeRefreshContinue(force: boolean) {
      const now = Date.now();
      if (!force && now - lastRefreshAtRef.current < REFRESH_INTERVAL_MS) return;
      lastRefreshAtRef.current = now;
      void appRef.current.refreshContinue().catch(() => {});
    }

    function persistProgress(opts: SaveOptions = {}): boolean {
      if (!localTarget || !localDetail) return false;
      const posRaw = opts.position != null ? opts.position : video.currentTime;
      if (!Number.isFinite(posRaw)) return false;
      if (!opts.force && posRaw < 3) return false;
      const now = Date.now();
      if (!opts.force && now - lastSaveAtRef.current < SAVE_INTERVAL_MS) return false;

      const rawDuration =
        Number.isFinite(video.duration) && video.duration > 0
          ? video.duration
          : episodeRowRuntime(localTarget, localDetail);
      if (!Number.isFinite(rawDuration) || rawDuration <= 0) return false;
      const durationSecs = Math.max(1, Math.round(rawDuration));
      const positionSecs = Math.max(0, Math.min(durationSecs, posRaw));
      const payload: ProgressPayload = {
        title_id: id,
        episode_id: localTarget.episodeRow?.id ?? null,
        season: localTarget.season ?? null,
        episode: localTarget.episode ?? null,
        position_secs: positionSecs,
        duration_secs: durationSecs,
        subtitle_offset_ms: 0,
      };
      const itemId = localTarget.episodeRow?.id || itemIdFor(id, localTarget.season, localTarget.episode);
      lastSaveAtRef.current = now;

      if (opts.keepalive) {
        try {
          void fetch(`/api/progress/${encodeURIComponent(itemId)}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            keepalive: true,
          }).catch(() => {});
        } catch {
          /* noop */
        }
      } else {
        void putProgress(itemId, payload).catch(() => {});
      }
      if (opts.refresh) maybeRefreshContinue(true);
      else maybeRefreshContinue(false);
      return true;
    }

    const bridge: SessionBridge = {
      save: (opts) => persistProgress(opts),
      onEnded: () => {
        const total =
          Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : episodeRowRuntime(localTarget, localDetail);
        if (localTarget && total > 0) {
          persistProgress({ force: true, refresh: true, position: total });
        }
        const hasNext = Boolean(nextEpisodeRef.current);
        const autoplay = appRef.current.settings.autoplay_next !== false;
        setCountdown(localDetail?.title.kind === "series" && hasNext && autoplay ? NEXT_COUNTDOWN_SECS : null);
      },
      onPlaying: () => onPlayingHook?.(),
      onCanPlay: () => onCanPlayHook?.(),
      onLoadedMetadata: () => onLoadedMetadataHook?.(),
      onNativeError: () => onNativeErrorHook?.(),
      onPause: () => {
        if (!video.ended) persistProgress({ force: true, refresh: true });
      },
      onSeeked: () => {
        persistProgress({ force: true });
      },
    };
    sessionRef.current = bridge;

    function failCandidate(message: string) {
      if (!isAlive() || activeToken === 0) return;
      activeToken = 0;
      if (message) lastError = message;
      const pos = video.currentTime;
      if (Number.isFinite(pos) && pos > 3) resumeAt = Math.max(resumeAt, pos);
      cleanupCandidateResources();
      setSnap(null);
      setWaiting(false);
      setNeedsTap(false);
      if (isAlive()) {
        setPhaseSafe("resolving");
        setControlsVisible(true);
      }
      const settle = finishCandidate;
      finishCandidate = null;
      settle?.("failed");
    }

    const tryCandidate = (stream: OnlinePlayback): Promise<CandidateOutcome> =>
      new Promise<CandidateOutcome>((resolve) => {
        if (!isAlive()) {
          resolve("stopped");
          return;
        }
        const protocol = String(stream.protocol || "").toLowerCase();
        const url = stream.playUrl || "";
        if (!url) {
          lastError = appRef.current.tr(
            "Источник не вернул ссылку на поток.",
            "The source did not return a playback URL.",
          );
          resolve("failed");
          return;
        }
        if (protocol === "dash") {
          lastError = appRef.current.tr(
            "DASH-потоки встроенный плеер пока не воспроизводит. Попробуйте другой источник.",
            "The built-in player does not support DASH streams yet. Try another source.",
          );
          resolve("failed");
          return;
        }

        const myToken = ++token;
        activeToken = myToken;
        finishCandidate = resolve;
        resumeAt = resumeAt > 1 ? resumeAt : 0;
        const startAt = resumeAt > 1 ? resumeAt : localTarget?.startPosition ?? 0;
        let readySignalled = false;
        let startApplied = startAt <= 1;
        currentStreamRef.current = stream;
        setSnap(null);
        setWaiting(false);
        setNeedsTap(false);

        const isCurrent = () => isAlive() && activeToken === myToken;

        function applyStartPosition() {
          if (startApplied || !isCurrent()) return;
          const dur = video.duration;
          if (!Number.isFinite(dur) || dur <= 0) return;
          startApplied = true;
          if (startAt >= dur - 1.5) return;
          const value = Math.min(startAt, Math.max(0, dur - 1));
          if (value > 1 && Math.abs(video.currentTime - value) > 1) {
            try {
              video.currentTime = value;
            } catch {
              /* noop */
            }
          }
        }

        function attemptPlay() {
          if (!isCurrent()) return;
          try {
            const playPromise = video.play();
            if (playPromise && typeof playPromise.catch === "function") {
              playPromise.catch((err: unknown) => {
                if (!isCurrent()) return;
                const name = (err as { name?: string } | null)?.name || "";
                if (name === "NotAllowedError") {
                  setNeedsTap(true);
                  setWaiting(false);
                }
              });
            }
          } catch {
            if (isCurrent()) setNeedsTap(true);
          }
        }

        function markReady(engine: "hls" | "native") {
          if (!isCurrent() || readySignalled) return;
          readySignalled = true;
          clearStartupTimer();
          applyStartPosition();
          setStreamInfo({
            provider: stream.provider || "",
            quality: stream.qualityText || "",
            protocol: engine === "hls" ? "hls" : protocol || "mp4",
          });
          if (phaseRef.current === "boot" || phaseRef.current === "resolving") setPhaseSafe("ready");
        }

        startupTimer = window.setTimeout(() => {
          if (!isCurrent()) return;
          failCandidate(
            appRef.current.tr(
              "Источник не отвечает. Пробуем следующий…",
              "The source is taking too long to respond. Trying the next one…",
            ),
          );
        }, STARTUP_TIMEOUT_MS);

        if (protocol === "hls") {
          let handle: OnlinePlaybackHandle | null = null;
          try {
            handle = mountOnlinePlayback(video, stream, {
              isRu: () => appRef.current.ru,
              onError: (message) => {
                if (!isCurrent() || !message) return;
                failCandidate(message);
              },
              onReady: () => {
                if (!isCurrent()) return;
                markReady("hls");
                applyStartPosition();
                attemptPlay();
              },
              onSnapshot: (nextSnap) => {
                if (!isCurrent()) return;
                setSnap(nextSnap);
              },
            });
          } catch (err) {
            failCandidate(errorText(err, appRef.current.tr("Не удалось запустить поток.", "Could not start the stream.")));
            return;
          }
          if (!isCurrent()) {
            try {
              handle.destroy();
            } catch {
              /* noop */
            }
            return;
          }
          handleRef.current = handle;
          onPlayingHook = () => {
            if (!isCurrent()) return;
            markReady("hls");
            applyStartPosition();
          };
          return;
        }

        /* Native playback for MP4 / WebM / direct HTTP streams. */
        onLoadedMetadataHook = () => {
          if (!isCurrent()) return;
          applyStartPosition();
          attemptPlay();
        };
        onCanPlayHook = () => {
          if (!isCurrent()) return;
          markReady("native");
          applyStartPosition();
          attemptPlay();
        };
        onPlayingHook = () => {
          if (!isCurrent()) return;
          markReady("native");
          applyStartPosition();
        };
        onNativeErrorHook = () => {
          if (!isCurrent()) return;
          const code = video.error?.code;
          failCandidate(
            code === 4
              ? appRef.current.tr(
                  "Браузер не может воспроизвести этот формат. Пробуем другой источник…",
                  "This browser cannot play this format. Trying another source…",
                )
              : appRef.current.tr(
                  "Не удалось загрузить поток. Пробуем другой источник…",
                  "Could not load this stream. Trying another source…",
                ),
          );
        };

        try {
          video.src = url;
          video.load();
        } catch (err) {
          failCandidate(errorText(err, appRef.current.tr("Не удалось открыть поток.", "Could not open the stream.")));
          return;
        }
        attemptPlay();
      });

    function onVisibilityChange() {
      if (document.visibilityState === "hidden") {
        const pos = video.currentTime;
        if (Number.isFinite(pos) && pos > 3) {
          persistProgress({ force: true, keepalive: true, refresh: true });
        }
      }
    }
    function onPageHide() {
      const pos = video.currentTime;
      if (Number.isFinite(pos) && pos > 3) {
        persistProgress({ force: true, keepalive: true, refresh: true });
      }
    }
    function onBeforeUnload() {
      const pos = video.currentTime;
      if (Number.isFinite(pos) && pos > 3) {
        persistProgress({ force: true, keepalive: true });
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("beforeunload", onBeforeUnload);

    void (async () => {
      try {
        let data: TitleDetail;
        try {
          data = await fetchTitle(id);
        } catch (detailErr) {
          // Каталожные карточки из онлайн-источников могут ещё не иметь подробностей на сервере
          // (эпизоды, прогресс). Для запуска онлайн-потока достаточно метаданных из каталога.
          const catalogTitle = appRef.current.catalogById.get(id) ?? getRememberedTitle(id);
          if (!catalogTitle) throw detailErr;
          data = { title: catalogTitle, episodes: [], progress: [] };
        }
        if (!isAlive()) return;
        if (!data || !data.title) throw new Error("notfound");
        localDetail = data;
        const episodes = sortEpisodes(Array.isArray(data.episodes) ? data.episodes : []);
        const progressRows = Array.isArray(data.progress) ? data.progress : [];
        const series = data.title.kind === "series";

        let targetSeason: number | undefined;
        let targetEpisode: number | undefined;
        let targetRow: ApiEpisode | undefined;

        if (series) {
          const latestUnfinished = progressRows
            .filter((row) => row && !isFinishedProgress(row) && Boolean(episodeForProgress(row, episodes)))
            .sort((a, b) => timeValue(b.updated_at) - timeValue(a.updated_at))[0];
          const latestEpisode = latestUnfinished ? episodeForProgress(latestUnfinished, episodes) : undefined;
          const firstEpisode = episodes[0];
          const explicitSeason = season != null && Number.isFinite(season) ? season : undefined;
          const explicitEpisode = episode != null && Number.isFinite(episode) ? episode : undefined;
          targetSeason = explicitSeason ?? latestEpisode?.season ?? firstEpisode?.season ?? 1;
          targetEpisode = explicitEpisode ?? latestEpisode?.episode ?? firstEpisode?.episode ?? 1;
          targetRow = episodes.find((e) => e.season === targetSeason && e.episode === targetEpisode);
        }

        let startPosition = 0;
        const settings = appRef.current.settings;
        const explicitPosition = position != null && Number.isFinite(position) && position > 0 ? position : 0;
        if (explicitPosition > 0) {
          startPosition = explicitPosition;
        } else if (settings.resume_from_position !== false) {
          const storedRow = series
            ? progressForEpisode(progressRows, targetSeason ?? 1, targetEpisode ?? 1, targetRow)
            : progressRows.find((r) => r && (r.item_id === id || r.title_id === id)) ?? progressRows[0];
          if (storedRow && Number.isFinite(storedRow.position_secs) && storedRow.position_secs > 5 && !isFinishedProgress(storedRow)) {
            startPosition = storedRow.position_secs;
          }
        }

        const playTarget: PlayTarget = {
          season: series ? targetSeason : undefined,
          episode: series ? targetEpisode : undefined,
          episodeRow: series ? targetRow : undefined,
          startPosition,
        };
        localTarget = playTarget;
        setDetail(data);
        setTarget(playTarget);
        setSelectedSeason(series ? targetSeason ?? 1 : 1);
        setErrorMessage("");
        setControlsVisible(true);
        setPhaseSafe("resolving");

        // Выбор из шита «Выберите источник»: играет ровно выбранный кандидат (без перебора чужих).
        const preferred = getPreferredSource(id) ?? (routeSourceRef.current ? { provider: routeSourceRef.current } : null);

        // Запасной путь из шита: «Смотреть файл с устройства» — blob-URL играет в этом же плеере.
        const localFile = !preferred ? peekPendingLocalFile(id) : null;
        if (localFile) {
          clearPendingLocalFile();
          const localStream: OnlinePlayback = {
            playUrl: localFile.url,
            protocol: "file",
            provider: appRef.current.tr("Файл с устройства", "Local file"),
            itemTitle: localFile.name,
            qualityText: localFile.name,
            titleId: id,
            candidateId: "",
          };
          const outcome = await tryCandidate(localStream);
          if (!isAlive()) return;
          if (outcome !== "failed") return;
        }

        const gen = resolveOnlineStreams({
          title: displayTitle(data.title, appRef.current.lang),
          originalTitle: data.title.original_title || undefined,
          year: data.title.year ? String(data.title.year) : undefined,
          titleId: data.title.id,
          ru: appRef.current.ru,
          t: (en, ruText) => (appRef.current.ru ? ruText : en),
          episode: series ? { season: targetSeason ?? 1, episode: targetEpisode ?? 1 } : undefined,
          series,
          kind: data.title.kind,
          preferred: preferred ?? undefined,
        });
        generator = gen;
        genRef.current = gen;

        for await (const item of gen) {
          if (!isAlive()) return;
          if (item.kind === "error") {
            if (!lastError) lastError = item.message || "";
            // Выбранный источник не сработал — снимаем выбор, чтобы «Повторить»/следующий запуск
            // пошли обычным автопоиском (и чтобы ошибка предлагала выбрать другой источник).
            if (preferred) {
              setPreferredSource(id, null);
              routeSourceRef.current = undefined;
              try {
                replaceLocation(watchHref(id, { season: playTarget.season, episode: playTarget.episode }));
              } catch {
                /* noop */
              }
            }
            break;
          }
          let outcome: CandidateOutcome = "failed";
          try {
            outcome = await tryCandidate(item.stream);
          } catch (err) {
            if (!isAlive()) return;
            activeToken = 0;
            clearStartupTimer();
            cleanupCandidateResources();
            lastError = errorText(
              err,
              appRef.current.tr("Не удалось запустить поток.", "Could not start the stream."),
            );
          }
          if (!isAlive()) return;
          if (outcome === "failed") continue;
          return;
        }

        if (!isAlive()) return;
        const fallback = appRef.current.tr(
          "Не удалось найти рабочий источник. Попробуйте позже или выберите другой фильм.",
          "We couldn't find a working source. Try again later or choose another film.",
        );
        setStreamInfo(null);
        setSnap(null);
        setWaiting(false);
        setNeedsTap(false);
        setErrorMessage(lastError.trim() || fallback);
        setPhaseSafe("error");
      } catch (err) {
        if (!isAlive()) return;
        console.warn("[kadr-player] session failed", err, (err as Error | undefined)?.stack);
        const message = errorText(err, "");
        setErrorMessage(
          /404/.test(message)
            ? appRef.current.tr(
                "Фильм не найден или больше недоступен в каталоге.",
                "This film was not found or is no longer available in the catalog.",
              )
            : appRef.current.tr(
                "Не удалось загрузить данные фильма. Проверьте соединение и попробуйте ещё раз.",
                "Could not load the film details. Check your connection and try again.",
              ),
        );
        setPhaseSafe("notfound");
      }
    })();

    return () => {
      disposed = true;
      if (runIdRef.current === runId) runIdRef.current = runId + 1;

      if (localTarget && localDetail) {
        const pos = video.currentTime;
        if (Number.isFinite(pos) && pos > 3) {
          persistProgress({ force: true, keepalive: true, refresh: true });
        }
      }

      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", onBeforeUnload);

      activeToken = 0;
      token += 1;
      clearStartupTimer();
      const settle = finishCandidate;
      finishCandidate = null;
      settle?.("stopped");
      cleanupCandidateResources();
      if (generator) {
        const stale = generator;
        generator = null;
        try {
          void stale.return(undefined).catch(() => {});
        } catch {
          /* generator already finished */
        }
      }
      genRef.current = null;
      if (sessionRef.current === bridge) sessionRef.current = null;
    };
    // The component is remounted by the router for a new title/season/episode; position is included for same-route seeks.
  }, [id, season, episode, position, tvMode, attempt, setPhaseSafe, clearHideTimer]);

  /* ── video element event handlers ── */

  const handleTimeUpdate = (e: SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget;
    if (!seekingRef.current) setCurrentTime(v.currentTime);
    setBuffered(bufferedEnd(v));
    sessionRef.current?.save();
  };

  const handleDurationChange = (e: SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget;
    setDuration(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0);
    setBuffered(bufferedEnd(v));
  };

  const handleLoadedMetadata = (e: SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget;
    setDuration(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0);
    setBuffered(bufferedEnd(v));
    sessionRef.current?.onLoadedMetadata();
  };

  const handleCanPlay = () => {
    setWaiting(false);
    sessionRef.current?.onCanPlay();
  };

  const handlePlaying = () => {
    setIsPaused(false);
    setWaiting(false);
    setNeedsTap(false);
    if (phaseRef.current === "ready" || phaseRef.current === "playing") setPhaseSafe("playing");
    sessionRef.current?.onPlaying();
  };

  const handlePlay = () => {
    setIsPaused(false);
    setNeedsTap(false);
  };

  const handlePause = (e: SyntheticEvent<HTMLVideoElement>) => {
    if (e.currentTarget.ended) return;
    setIsPaused(true);
    setWaiting(false);
    sessionRef.current?.onPause();
  };

  const handleWaiting = (e: SyntheticEvent<HTMLVideoElement>) => {
    if (!e.currentTarget.paused && !e.currentTarget.ended) setWaiting(true);
  };

  const handleSeeking = (e: SyntheticEvent<HTMLVideoElement>) => {
    if (!e.currentTarget.paused) setWaiting(true);
  };

  const handleSeeked = (e: SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget;
    if (!seekingRef.current) {
      setCurrentTime(v.currentTime);
      setSeekingValue(null);
    }
    setBuffered(bufferedEnd(v));
    sessionRef.current?.onSeeked();
  };

  const handleProgress = (e: SyntheticEvent<HTMLVideoElement>) => {
    setBuffered(bufferedEnd(e.currentTarget));
  };

  const handleVideoError = () => {
    sessionRef.current?.onNativeError();
  };

  const handleVideoEnded = () => {
    setIsPaused(true);
    setWaiting(false);
    setNeedsTap(false);
    setControlsVisible(true);
    setPhaseSafe("ended");
    sessionRef.current?.onEnded();
  };

  /* ── playback actions ── */

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (phaseRef.current !== "ready" && phaseRef.current !== "playing") return;
    wakeControls();
    if (v.paused || v.ended) {
      if (v.ended) {
        try {
          v.currentTime = 0;
        } catch {
          /* noop */
        }
        setPhaseSafe("ready");
      }
      setNeedsTap(false);
      try {
        const promise = v.play();
        if (promise && typeof promise.catch === "function") {
          promise.catch((err: unknown) => {
            const name = (err as { name?: string } | null)?.name || "";
            if (name === "NotAllowedError") setNeedsTap(true);
          });
        }
      } catch {
        setNeedsTap(true);
      }
    } else {
      try {
        v.pause();
      } catch {
        /* noop */
      }
    }
  }, [setPhaseSafe, wakeControls]);

  const replay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    setCountdown(null);
    try {
      v.currentTime = 0;
    } catch {
      /* noop */
    }
    setCurrentTime(0);
    setSeekingValue(null);
    setIsPaused(false);
    setWaiting(false);
    setNeedsTap(false);
    setPhaseSafe("ready");
    try {
      const promise = v.play();
      if (promise && typeof promise.catch === "function") {
        promise.catch((err: unknown) => {
          const name = (err as { name?: string } | null)?.name || "";
          if (name === "NotAllowedError") {
            setNeedsTap(true);
            setIsPaused(true);
          }
        });
      }
    } catch {
      setNeedsTap(true);
      setIsPaused(true);
    }
  }, [setPhaseSafe]);

  const seekBy = useCallback((delta: number) => {
    const v = videoRef.current;
    if (!v) return;
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    if (dur <= 0) return;
    const next = clamp(v.currentTime + delta, 0, Math.max(0, dur - 0.1));
    try {
      v.currentTime = next;
    } catch {
      /* noop */
    }
    setCurrentTime(next);
    if (!seekingRef.current) setSeekingValue(null);
  }, []);

  const applyVolume = useCallback((next: number) => {
    const value = clamp(next, 0, 1);
    const v = videoRef.current;
    setVolume(value);
    setMuted(value === 0);
    if (v) {
      v.volume = value;
      v.muted = value === 0;
    }
  }, []);

  const changeVolume = useCallback(
    (delta: number) => {
      const base = mutedRef.current ? 0 : volumeRef.current;
      applyVolume(base + delta);
    },
    [applyVolume],
  );

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    const nextMuted = !mutedRef.current;
    if (!nextMuted && volumeRef.current === 0) {
      setVolume(0.6);
      if (v) v.volume = 0.6;
    }
    setMuted(nextMuted);
    if (v) v.muted = nextMuted;
  }, []);

  const applySpeed = useCallback((next: number) => {
    const value = normalizeSpeed(next);
    setSpeed(value);
    speedRef.current = value;
    const v = videoRef.current;
    if (v) {
      try {
        v.playbackRate = value;
      } catch {
        /* noop */
      }
    }
  }, []);

  const cycleSpeed = useCallback(() => {
    const index = SPEEDS.findIndex((s) => Math.abs(s - speedRef.current) < 0.001);
    applySpeed(SPEEDS[(index + 1) % SPEEDS.length]);
  }, [applySpeed]);

  const toggleFullscreen = useCallback(() => {
    const el = containerRef.current;
    const v = videoRef.current as
      | (HTMLVideoElement & { webkitEnterFullscreen?: () => void })
      | null;
    if (document.fullscreenElement) {
      try {
        void document.exitFullscreen?.().catch(() => {});
      } catch {
        /* noop */
      }
      return;
    }
    if (el?.requestFullscreen) {
      void el.requestFullscreen().catch(() => {
        try {
          v?.webkitEnterFullscreen?.();
        } catch {
          /* noop */
        }
      });
    } else {
      try {
        v?.webkitEnterFullscreen?.();
      } catch {
        /* noop */
      }
    }
  }, []);

  const togglePip = useCallback(async () => {
    const v = videoRef.current as
      | (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> })
      | null;
    const doc = document as Document & {
      pictureInPictureElement?: Element | null;
      exitPictureInPicture?: () => Promise<void>;
    };
    if (!v?.requestPictureInPicture) return;
    try {
      if (doc.pictureInPictureElement) await doc.exitPictureInPicture?.();
      else await v.requestPictureInPicture();
    } catch {
      /* browser refused PiP — keep watching inline */
    }
  }, []);

  /* ── seek slider ── */

  const beginSeek = () => {
    seekingRef.current = true;
    const value = currentTime;
    seekDraftRef.current = value;
    setSeekingValue(value);
    wakeControls();
  };

  const handleSeekChange = (e: ChangeEvent<HTMLInputElement>) => {
    const value = Number(e.currentTarget.value);
    if (!Number.isFinite(value)) return;
    seekDraftRef.current = value;
    seekingRef.current = true;
    setSeekingValue(value);
    setCurrentTime(value);
    const v = videoRef.current;
    if (v && Number.isFinite(v.duration) && v.duration > 0) {
      try {
        v.currentTime = clamp(value, 0, Math.max(0, v.duration - 0.05));
      } catch {
        /* noop */
      }
    }
  };

  const endSeek = () => {
    if (!seekingRef.current) return;
    seekingRef.current = false;
    const v = videoRef.current;
    const value = seekDraftRef.current;
    if (v && Number.isFinite(v.duration) && v.duration > 0) {
      try {
        v.currentTime = clamp(value, 0, Math.max(0, v.duration - 0.05));
      } catch {
        /* noop */
      }
    }
    setCurrentTime(value);
    setSeekingValue(null);
    sessionRef.current?.save({ force: true });
  };

  const handleSeekKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
      seekingRef.current = true;
    }
  };

  /* ── navigation & sheet actions ── */

  const goToTitle = useCallback(() => {
    navigate(titleHref(id));
  }, [id]);

  /** Сменить источник, не выходя из плеера: шит откроется поверх /watch, выбор перезапустит сессию. */
  const openSourcePickerOverlay = useCallback(() => {
    const t = detail?.title;
    setSettingsOpen(false);
    setSeasonsOpen(false);
    setControlsVisible(true);
    openSourcePicker({
      titleId: id,
      title: t ? displayTitle(t, appRef.current.lang) : "",
      originalTitle: t?.original_title || undefined,
      year: t?.year ? String(t.year) : undefined,
      series: t?.kind === "series",
      episode: t?.kind === "series" ? { season: target?.season ?? 1, episode: target?.episode ?? 1 } : undefined,
      position: 0,
      poster: artwork.poster,
    });
  }, [detail, artwork, id, target]);

  const restart = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  const castToTv = () => {
    const v = videoRef.current;
    const current = v && Number.isFinite(v.currentTime) && v.currentTime > 0 ? v.currentTime : 0;
    const castPosition = current || target?.startPosition || 0;
    sessionRef.current?.save({ force: true, refresh: true });
    try {
      v?.pause();
    } catch {
      /* noop */
    }
    app.setOutput("tv");
    void app.startTvPlay({
      titleId: id,
      title: detail?.title,
      season: isSeries ? target?.season : undefined,
      episode: isSeries ? target?.episode : undefined,
      position: castPosition,
    });
  };

  const openSeasons = () => {
    if (!isSeries) return;
    setSelectedSeason(target?.season ?? 1);
    setSettingsOpen(false);
    setSeasonsOpen(true);
    setControlsVisible(true);
  };

  const openEpisode = (ep: ApiEpisode) => {
    const stored = progressForEpisode(detail?.progress ?? [], ep.season, ep.episode, ep);
    const isCurrent = target?.season === ep.season && target?.episode === ep.episode;
    const livePos = isCurrent && totalDuration > 0 ? displayedTime : 0;
    const candidate = livePos > 0 ? livePos : stored?.position_secs ?? 0;
    const blockedByStoredFinish = !livePos && isFinishedProgress(stored);
    const resumePosition =
      app.settings.resume_from_position !== false && candidate > 5 && !blockedByStoredFinish
        ? candidate
        : undefined;
    setSeasonsOpen(false);
    navigate(watchHref(id, { season: ep.season, episode: ep.episode, position: resumePosition }));
  };

  const goToNextEpisode = () => {
    if (!nextEpisode) return;
    setCountdown(null);
    navigate(watchHref(id, { season: nextEpisode.season, episode: nextEpisode.episode }));
  };

  /* ── ended-screen countdown ── */

  useEffect(() => {
    if (phase !== "ended" || countdown == null) return;
    if (countdown <= 0) {
      if (nextEpisode) {
        navigate(watchHref(id, { season: nextEpisode.season, episode: nextEpisode.episode }));
      }
      return;
    }
    const timer = window.setTimeout(() => {
      setCountdown((value) => (value == null ? null : Math.max(0, value - 1)));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [phase, countdown, nextEpisode, id]);

  // Leaving the ended state in any other way stops the countdown.
  useEffect(() => {
    if (phase !== "ended") setCountdown(null);
  }, [phase]);

  /* ── keyboard shortcuts ── */

  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const targetEl = e.target as HTMLElement | null;
    const tag = targetEl?.tagName?.toUpperCase() || "";
    const isFormField =
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      Boolean(targetEl?.isContentEditable);
    if (isFormField) return;

    if (settingsOpen) {
      if (e.key === "Escape") {
        e.preventDefault();
        setSettingsOpen(false);
        wakeControls();
      }
      return;
    }
    if (seasonsOpen) return;

    if (e.key === "Escape") {
      if (document.fullscreenElement) return;
      e.preventDefault();
      goToTitle();
      return;
    }

    if ((tag === "BUTTON" || tag === "A") && (e.key === " " || e.key === "Enter")) return;

    const key = e.key.toLowerCase();
    const isSpace = key === " " || key === "spacebar" || e.code === "Space";
    const canPlay = phase === "ready" || phase === "playing";

    if (isSpace || key === "k") {
      if (!canPlay) return;
      e.preventDefault();
      togglePlay();
      wakeControls();
      return;
    }
    if (key === "arrowleft" || key === "arrowright") {
      if (!canPlay) return;
      e.preventDefault();
      seekBy(key === "arrowleft" ? -10 : 10);
      wakeControls();
      return;
    }
    if (key === "arrowup" || key === "arrowdown") {
      if (!canPlay) return;
      e.preventDefault();
      changeVolume(key === "arrowup" ? 0.05 : -0.05);
      wakeControls();
      return;
    }
    if (key === "m") {
      e.preventDefault();
      toggleMute();
      wakeControls();
      return;
    }
    if (key === "f") {
      e.preventDefault();
      toggleFullscreen();
      wakeControls();
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => keyHandlerRef.current(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  /* ── render: TV output never mounts <video> ── */

  if (tvMode) {
    // Never render the old hidden black `.player` placeholder: App Shell shows TvPage.
    return null;
  }

  const toggleVideoClick = () => {
    if (!controlsVisible) {
      wakeControls();
      return;
    }
    if (settingsOpen || seasonsOpen) return;
    togglePlay();
  };

  const volumeIcon =
    muted || volume === 0 ? (
      <VolumeX size={21} strokeWidth={1.8} />
    ) : volume < 0.5 ? (
      <Volume1 size={21} strokeWidth={1.8} />
    ) : (
      <Volume2 size={21} strokeWidth={1.8} />
    );

  const loaderTitle = titleName || app.tr("Кино начинается", "The film is about to begin");
  const nextTitle = nextEpisode
    ? nextEpisode.name || app.tr(`Серия ${nextEpisode.episode}`, `Episode ${nextEpisode.episode}`)
    : "";
  const isNotFound = phase === "notfound";
  const isError = phase === "error";
  const isEnded = phase === "ended";

  return (
    <div
      ref={containerRef}
      className={`player on-image${controlsVisible ? "" : " is-controls-hidden"}${isFullscreen ? " is-fullscreen" : ""}${settingsOpen ? " is-settings-open" : ""}`}
      onPointerMove={wakeControls}
      onPointerDown={wakeControls}
    >
      <PlayerAmbient image={backdrop} />
      <video
        ref={videoRef}
        className="player__video"
        playsInline
        preload="auto"
        onClick={toggleVideoClick}
        onTimeUpdate={handleTimeUpdate}
        onDurationChange={handleDurationChange}
        onLoadedMetadata={handleLoadedMetadata}
        onCanPlay={handleCanPlay}
        onPlaying={handlePlaying}
        onPlay={handlePlay}
        onPause={handlePause}
        onWaiting={handleWaiting}
        onSeeking={handleSeeking}
        onSeeked={handleSeeked}
        onProgress={handleProgress}
        onError={handleVideoError}
        onEnded={handleVideoEnded}
      />

      {/* ── loading overlay ── */}
      {showLoader && (
        <div className="player__screen player__loader">
          <PlayerArt image={backdrop} />
          <button type="button" className="player__icon-btn player__screen-back" onClick={goToTitle} aria-label={app.tr("К фильму", "Back to film")}>
            <ArrowLeft size={22} strokeWidth={2} />
          </button>
          <div className="player__copy" role="status" aria-live="polite">
            {phase === "resolving" && episodeCodeText && <p className="player__lead">{episodeCodeText}</p>}
            <h1 className={`player__display${titleSize(loaderTitle)}`}>{loaderTitle}</h1>
            <span className="player__loader-bar" aria-hidden="true">
              <i />
            </span>
            <p className="player__loader-status">
              {phase === "boot"
                ? app.tr("Готовим экран…", "Preparing the screen…")
                : app.tr("Ищем источник…", "Finding a source…")}
            </p>
            <p className="player__loader-hint">
              {phase === "boot"
                ? app.tr("Ещё мгновение, и начнём просмотр.", "One moment, your screening is about to begin.")
                : app.tr(
                    "Подбираем доступный поток. Обычно это занимает несколько секунд.",
                    "Matching you with an available stream. This usually takes a few seconds.",
                  )}
            </p>
          </div>
        </div>
      )}

      {/* ── top chrome ── */}
      {videoInteractive && (
        <header className="player__top player__chrome">
          <button type="button" className="player__icon-btn player__back" onClick={goToTitle} aria-label={app.tr("К фильму", "Back to film")}>
            <ArrowLeft size={22} strokeWidth={2} />
          </button>
          <div className="player__top-actions">
            <button
              type="button"
              className="player__pill"
              onClick={castToTv}
              title={app.tr("Смотреть на телевизоре", "Watch on TV")}
              aria-label={app.tr("Смотреть на телевизоре", "Watch on TV")}
            >
              <Tv size={18} strokeWidth={1.8} />
              <span className="player__pill-label">{app.tr("На ТВ", "On TV")}</span>
            </button>
            {isSeries && (
              <button
                type="button"
                className="player__pill"
                onClick={openSeasons}
                title={app.tr("Выбрать серию", "Choose an episode")}
                aria-label={app.tr("Серии", "Episodes")}
              >
                <ListVideo size={18} strokeWidth={1.8} />
                <span className="player__pill-label">{app.tr("Серии", "Episodes")}</span>
              </button>
            )}
            <button
              type="button"
              className={`player__icon-btn player__gear${settingsOpen ? " is-active" : ""}`}
              onClick={() => {
                setSettingsOpen((open) => !open);
                wakeControls();
              }}
              aria-label={app.tr("Настройки плеера", "Player settings")}
              aria-expanded={settingsOpen}
              aria-controls="player-settings"
            >
              <SettingsIcon size={21} strokeWidth={1.8} />
            </button>
          </div>
        </header>
      )}

      {/* ── mid-stage: buffering, centre play, HLS failover notice ── */}
      {showBuffering && (
        <div className="player__buffering" role="status" aria-label={app.tr("Буферизация", "Buffering")}>
          <Spinner className="spinner--lg" />
        </div>
      )}

      {showCenterPlay && (
        <div className="player__center-wrap">
          <button
            type="button"
            className="player__center-play"
            onClick={togglePlay}
            aria-label={app.tr("Смотреть", "Play")}
          >
            <Play size={34} strokeWidth={0} fill="currentColor" aria-hidden="true" />
          </button>
          <span className="player__tap-hint" role="status">
            {app.tr("Нажмите, чтобы начать просмотр", "Tap to start watching")}
          </span>
        </div>
      )}

      {videoInteractive && snap?.notice && (
        <div className="player__notice" role="status" aria-live="polite">
          <Spinner />
          <span>{snap.notice}</span>
        </div>
      )}

      {/* ── settings panel ── */}
      {settingsOpen && videoInteractive && (
        <aside id="player-settings" className="player__settings" role="dialog" aria-modal="false" aria-label={app.tr("Настройки воспроизведения", "Playback settings")}>
          <div className="player__settings-head">
            <h2 className="player__settings-title">{app.tr("Настройки", "Settings")}</h2>
            <button
              type="button"
              className="player__icon-btn player__settings-close"
              onClick={() => {
                setSettingsOpen(false);
                wakeControls();
              }}
              aria-label={app.tr("Закрыть настройки", "Close settings")}
            >
              <X size={19} strokeWidth={1.8} />
            </button>
          </div>

          <div className="player__settings-scroll">
            <section className="player__settings-section">
              <h3 className="player__settings-label">{app.tr("Скорость", "Speed")}</h3>
              <div className="player__speeds" role="group" aria-label={app.tr("Скорость воспроизведения", "Playback speed")}>
                {SPEEDS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    className="player__option player__option--speed"
                    aria-pressed={Math.abs(speed - value) < 0.001}
                    onClick={() => applySpeed(value)}
                  >
                    {formatSpeed(value)}
                  </button>
                ))}
              </div>
            </section>

            {audioTracks.length > 0 && (
              <section className="player__settings-section">
                <h3 className="player__settings-label">{app.tr("Звук", "Audio")}</h3>
                <div className="player__tracks" role="group" aria-label={app.tr("Звуковая дорожка", "Audio track")}>
                  {audioTracks.map((track, index) => {
                    const active = activeAudio === index;
                    return (
                      <button
                        key={`${track.index}-${track.lang || track.name || index}`}
                        type="button"
                        className="player__option player__option--track"
                        aria-pressed={active}
                        onClick={() => {
                          handleRef.current?.setAudioTrack(track.index);
                          setSnap((prev) =>
                            prev ? { ...prev, audioTrackIndex: track.index } : prev,
                          );
                        }}
                      >
                        <span>{audioTrackLabel(track, index)}</span>
                        {active && <Check size={16} strokeWidth={2} aria-hidden="true" />}
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {qualityOptions.length > 0 && (
              <section className="player__settings-section">
                <h3 className="player__settings-label">{app.tr("Качество", "Quality")}</h3>
                <div className="player__qualities" role="group" aria-label={app.tr("Качество видео", "Video quality")}>
                  <button
                    type="button"
                    className="player__option"
                    aria-pressed={activeLevel == null}
                    onClick={() => {
                      handleRef.current?.setManualLevel(null);
                      setSnap((prev) => (prev ? { ...prev, manualLevel: null } : prev));
                    }}
                  >
                    {app.tr("Авто", "Auto")}
                  </button>
                  {qualityOptions.map((level) => (
                    <button
                      key={level.index}
                      type="button"
                      className="player__option"
                      aria-pressed={activeLevel === level.index}
                      onClick={() => {
                        handleRef.current?.setManualLevel(level.index);
                        setSnap((prev) => (prev ? { ...prev, manualLevel: level.index } : prev));
                      }}
                    >
                      {level.height}p
                    </button>
                  ))}
                </div>
              </section>
            )}

            <section className="player__settings-section">
              <h3 className="player__settings-label">{app.tr("Источник", "Source")}</h3>
              <div className="player__source-card">
                <div className="player__source-meta">
                  <strong>{providerName(streamInfo?.provider || "") || app.tr("Онлайн-поток", "Online stream")}</strong>
                  <span>
                    {[
                      streamInfo?.quality || "",
                      engineLabel && !(streamInfo?.quality || "").toUpperCase().includes(engineLabel) ? engineLabel : "",
                      snap && snap.bufferSec > 0
                        ? app.tr(`буфер ${Math.round(snap.bufferSec)} с`, `buffer ${Math.round(snap.bufferSec)} s`)
                        : "",
                    ]
                      .filter(Boolean)
                      .join(" · ") || app.tr("Поток подключён", "Stream connected")}
                  </span>
                </div>
                <Button className="player__source-change" onClick={openSourcePickerOverlay}>
                  {app.tr("Другой источник", "Another source")}
                </Button>
              </div>
            </section>
          </div>
        </aside>
      )}

      {/* ── bottom chrome ── */}
      {videoInteractive && (
        <footer className="player__bottom player__chrome">
          <div className="player__heading">
            <h1 className={`player__title${titleSize(titleName)}`} title={titleName}>
              {titleName}
            </h1>
            <div className="player__sub">
              {episodeCodeText && (
                <span className="player__ep">
                  {episodeCodeText}
                  {episodeNameText ? `. ${episodeNameText}` : ""}
                </span>
              )}
              {sourceLabel && (
                <span className="player__source" title={sourceLabel}>
                  {sourceLabel}
                </span>
              )}
            </div>
          </div>

          <div className="player__timeline">
            <span className="player__time" aria-label={app.tr("Прошло", "Elapsed")}>
              {formatTime(displayedTime)}
            </span>
            <div className="player__seek-wrap" style={seekStyle}>
              <input
                type="range"
                className="player__seek"
                min={0}
                max={totalDuration > 0 ? totalDuration : 0}
                step={0.1}
                value={totalDuration > 0 ? clamp(displayedTime, 0, totalDuration) : 0}
                disabled={duration <= 0}
                aria-label={app.tr("Позиция воспроизведения", "Playback position")}
                aria-valuetext={`${formatTime(displayedTime)} / ${formatTime(totalDuration)}`}
                onChange={handleSeekChange}
                onPointerDown={beginSeek}
                onPointerUp={endSeek}
                onPointerCancel={endSeek}
                onTouchStart={beginSeek}
                onTouchEnd={endSeek}
                onTouchCancel={endSeek}
                onMouseDown={beginSeek}
                onMouseUp={endSeek}
                onKeyDown={handleSeekKeyDown}
                onKeyUp={endSeek}
                onBlur={endSeek}
              />
            </div>
            <span className="player__time player__time--total" aria-label={app.tr("Всего", "Duration")}>
              {formatTime(totalDuration)}
            </span>
          </div>

          <div className="player__controls">
            <div className="player__controls-side player__controls-left">
              <div className="player__volume">
                <button
                  type="button"
                  className="player__icon-btn"
                  onClick={toggleMute}
                  aria-label={muted ? app.tr("Включить звук", "Unmute") : app.tr("Выключить звук", "Mute")}
                >
                  {volumeIcon}
                </button>
                <input
                  type="range"
                  className="player__volume-range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  style={volumeStyle}
                  aria-label={app.tr("Громкость", "Volume")}
                  onChange={(e) => applyVolume(Number(e.currentTarget.value))}
                  onPointerDown={wakeControls}
                  onKeyDown={wakeControls}
                />
              </div>
            </div>

            <div className="player__transport">
              <button
                type="button"
                className="player__skip"
                onClick={() => {
                  seekBy(-10);
                  wakeControls();
                }}
                aria-label={app.tr("Назад на 10 секунд", "Back 10 seconds")}
                title={app.tr("Назад на 10 секунд", "Back 10 seconds")}
                disabled={duration <= 0}
              >
                <RotateCcw size={26} strokeWidth={1.9} aria-hidden="true" />
                <span aria-hidden="true">10</span>
              </button>
              <button
                type="button"
                className="player__play-toggle"
                onClick={togglePlay}
                aria-label={isPaused ? app.tr("Воспроизвести", "Play") : app.tr("Пауза", "Pause")}
                disabled={!videoInteractive}
              >
                {isPaused ? (
                  <Play size={34} strokeWidth={0} fill="currentColor" aria-hidden="true" />
                ) : (
                  <Pause size={34} strokeWidth={0} fill="currentColor" aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                className="player__skip"
                onClick={() => {
                  seekBy(10);
                  wakeControls();
                }}
                aria-label={app.tr("Вперёд на 10 секунд", "Forward 10 seconds")}
                title={app.tr("Вперёд на 10 секунд", "Forward 10 seconds")}
                disabled={duration <= 0}
              >
                <RotateCw size={26} strokeWidth={1.9} aria-hidden="true" />
                <span aria-hidden="true">10</span>
              </button>
            </div>

            <div className="player__controls-side player__controls-right">
              <button
                type="button"
                className="player__speed-btn"
                onClick={cycleSpeed}
                aria-label={app.tr(`Скорость ${formatSpeed(speed)}. Сменить`, `Speed ${formatSpeed(speed)}. Change`)}
                title={app.tr("Скорость воспроизведения", "Playback speed")}
              >
                {formatSpeed(speed)}
              </button>
              {pipSupported && (
                <button
                  type="button"
                  className="player__icon-btn"
                  onClick={() => void togglePip()}
                  aria-label={app.tr("Картинка в картинке", "Picture in picture")}
                  title={app.tr("Картинка в картинке", "Picture in picture")}
                >
                  <PictureInPicture2 size={21} strokeWidth={1.8} />
                </button>
              )}
              <button
                type="button"
                className="player__icon-btn"
                onClick={toggleFullscreen}
                aria-label={
                  isFullscreen
                    ? app.tr("Выйти из полноэкранного режима", "Exit fullscreen")
                    : app.tr("Во весь экран", "Fullscreen")
                }
                title={isFullscreen ? app.tr("Свернуть", "Exit fullscreen") : app.tr("Во весь экран", "Fullscreen")}
              >
                {isFullscreen ? (
                  <Minimize size={21} strokeWidth={1.8} />
                ) : (
                  <Maximize size={21} strokeWidth={1.8} />
                )}
              </button>
            </div>
          </div>
        </footer>
      )}

      {/* ── error overlay ── */}
      {isError && (
        <div className="player__screen player__state" role="alert">
          <PlayerArt image={backdrop} />
          <div className="player__copy">
            <p className="player__lead">{[titleName, episodeCodeText].filter(Boolean).join(". ")}</p>
            <h1 className="player__display is-medium">{app.tr("Не удалось включить видео", "We couldn't start the video")}</h1>
            <p className="player__state-text">{errorMessage}</p>
            <p className="player__state-hint">
              {isSeries
                ? app.tr(
                    "Можно попробовать ещё раз или выбрать другую серию: источник подберётся заново.",
                    "Try again or pick another episode: a fresh source will be matched automatically.",
                  )
                : app.tr(
                    "Можно попробовать ещё раз: источник подберётся заново.",
                    "Try again: a fresh source will be matched automatically.",
                  )}
            </p>
            <div className="player__actions">
              <Button variant="primary" size="lg" onClick={restart}>
                <RotateCcw size={18} strokeWidth={2} />
                {app.tr("Повторить", "Try again")}
              </Button>
              <Button size="lg" onClick={openSourcePickerOverlay}>
                {app.tr("Выбрать другой источник", "Choose another source")}
              </Button>
              {isSeries && (
                <Button size="lg" onClick={openSeasons}>
                  <ListVideo size={18} strokeWidth={2} />
                  {app.tr("Выбрать серию", "Choose episode")}
                </Button>
              )}
              <Button variant="quiet" size="lg" onClick={goToTitle}>
                {app.tr("К фильму", "Back to film")}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ── not found overlay ── */}
      {isNotFound && (
        <div className="player__screen player__state" role="alert">
          <div className="player__copy">
            <h1 className="player__display">{app.tr("Фильм не найден", "Film not found")}</h1>
            <p className="player__state-text">{errorMessage}</p>
            <div className="player__actions">
              <Button variant="primary" size="lg" onClick={goToTitle}>
                <ArrowLeft size={18} strokeWidth={2} />
                {app.tr("К фильму", "Back to film")}
              </Button>
              <Button size="lg" onClick={restart}>
                <RotateCcw size={18} strokeWidth={2} />
                {app.tr("Повторить", "Try again")}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ── ended overlay ── */}
      {isEnded && (
        <div className="player__screen player__ended" role="dialog" aria-modal="true" aria-label={app.tr("Просмотр завершён", "Screening complete")}>
          <PlayerArt image={backdrop} />
          <div className="player__copy">
            <p className="player__lead">
              {app.tr("Просмотр завершён", "Screening complete")}
              {nextEpisode ? `. ${titleName}, ${episodeCodeText.toLowerCase()}` : ""}
            </p>
            {nextEpisode ? (
              <>
                <h1 className={`player__display${titleSize(nextTitle)}`}>
                  <span className="sr-only">{app.tr("Далее: ", "Up next: ")}</span>
                  {nextTitle}
                </h1>
                <p className="player__next-meta">
                  {app.tr(
                    `Далее: сезон ${nextEpisode.season}, серия ${nextEpisode.episode}`,
                    `Up next: season ${nextEpisode.season}, episode ${nextEpisode.episode}`,
                  )}
                </p>
              </>
            ) : (
              <>
                <h1 className={`player__display${titleSize(titleName)}`}>{titleName}</h1>
                {episodeCodeText && <p className="player__next-meta">{episodeCodeText}</p>}
              </>
            )}

            <div className="player__actions">
              {nextEpisode && (
                <Button variant="primary" size="lg" onClick={goToNextEpisode}>
                  <SkipForward size={18} strokeWidth={2} />
                  {app.tr("Следующая серия", "Next episode")}
                </Button>
              )}
              <Button variant={nextEpisode ? "soft" : "primary"} size="lg" onClick={replay}>
                <RotateCcw size={18} strokeWidth={2} />
                {app.tr("Смотреть снова", "Watch again")}
              </Button>
              <Button size="lg" onClick={goToTitle}>
                {app.tr("К фильму", "Back to film")}
              </Button>
              {!nextEpisode && !isSeries && (
                <Button variant="quiet" size="lg" onClick={() => navigate("/catalog")}>
                  {app.tr("Выбрать другой фильм", "Choose another film")}
                </Button>
              )}
            </div>
          </div>
          {nextEpisode && app.settings.autoplay_next !== false && countdown != null && (
            <div className="player__countdown">
              <span className="player__countdown-num" key={countdown} aria-hidden="true">
                {countdown}
              </span>
              <span className="player__countdown-row">
                <span className="player__countdown-label">{app.tr(`Начнётся через ${countdown} с`, `Starts in ${countdown} s`)}</span>
                <Button onClick={() => setCountdown(null)}>{app.tr("Отмена", "Cancel")}</Button>
              </span>
              <span className="player__countdown-bar" aria-hidden="true">
                <i style={{ "--p-count": 1 - countdown / NEXT_COUNTDOWN_SECS } as CSSProperties} />
              </span>
            </div>
          )}
        </div>
      )}

      {/* ── episode picker (shared Sheet, dark scoped by player.css) ── */}
      {isSeries && detail && (
        <Sheet
          open={seasonsOpen}
          onClose={() => {
            setSeasonsOpen(false);
            wakeControls();
          }}
          title={app.tr("Серии", "Episodes")}
          wide
          overlayClassName="player-sheet on-image"
        >
          <div className="psheet">
            {seasonNumbers.length > 1 && (
              <div className="psheet__seasons" role="tablist" aria-label={app.tr("Сезоны", "Seasons")}>
                {seasonNumbers.map((seasonNumber) => (
                  <button
                    key={seasonNumber}
                    type="button"
                    role="tab"
                    aria-selected={selectedSeason === seasonNumber}
                    className="chip psheet__season"
                    onClick={() => setSelectedSeason(seasonNumber)}
                  >
                    {app.tr(`Сезон ${seasonNumber}`, `Season ${seasonNumber}`)}
                  </button>
                ))}
              </div>
            )}

            <div className="psheet__list">
              {selectedEpisodes.map((ep) => {
                const stored = progressForEpisode(detail.progress ?? [], ep.season, ep.episode, ep);
                const isCurrent = target?.season === ep.season && target?.episode === ep.episode;
                const liveRatio =
                  isCurrent && totalDuration > 0 && displayedTime > 0
                    ? clamp(displayedTime / totalDuration, 0, 1)
                    : 0;
                const ratio = liveRatio || progressRatio(stored);
                const watched = !isCurrent && ratio >= 0.98;
                const name = episodeName(ep, app.lang);
                return (
                  <button
                    key={ep.id || `${ep.season}:${ep.episode}`}
                    type="button"
                    className={`psheet__ep${isCurrent ? " is-current" : ""}`}
                    onClick={() => openEpisode(ep)}
                  >
                    <span className="psheet__ep-num">{ep.episode}</span>
                    <span className="psheet__ep-body">
                      <span className="psheet__ep-title">
                        {name || app.tr(`Серия ${ep.episode}`, `Episode ${ep.episode}`)}
                      </span>
                      {ep.runtime_minutes ? (
                        <span className="psheet__ep-meta">{formatRuntime(ep.runtime_minutes, app.lang)}</span>
                      ) : null}
                      {ratio > 0 && !watched && (
                        <span className="psheet__bar" aria-hidden="true">
                          <i style={{ width: `${Math.round(clamp(ratio, 0, 1) * 100)}%` }} />
                        </span>
                      )}
                    </span>
                    {isCurrent ? (
                      <span className="psheet__side">{app.tr("Сейчас", "Now")}</span>
                    ) : watched ? (
                      <span className="psheet__side">
                        <Check size={18} strokeWidth={2.2} aria-hidden="true" />
                        <span className="sr-only">{app.tr("Просмотрено", "Watched")}</span>
                      </span>
                    ) : ratio > 0 ? (
                      <span className="psheet__side">{Math.round(clamp(ratio, 0, 1) * 100)}%</span>
                    ) : null}
                  </button>
                );
              })}
              {selectedEpisodes.length === 0 && (
                <p className="psheet__empty">
                  {app.tr("В этом сезоне пока нет серий.", "There are no episodes in this season yet.")}
                </p>
              )}
            </div>
          </div>
        </Sheet>
      )}
    </div>
  );
}

function episodeRowRuntime(target: PlayTarget | null, detail: TitleDetail | null): number {
  const minutes = target?.episodeRow?.runtime_minutes ?? detail?.title.runtime_minutes ?? 0;
  return minutes && Number.isFinite(minutes) && minutes > 0 ? minutes * 60 : 0;
}

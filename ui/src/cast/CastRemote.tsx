// KADR · общий пульт ТВ. Используется и на странице «Телевизор» (v2), и в
// полноэкранном слое TvCastLayer — одни и те же контролы, состояния и ошибки.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AudioLines, Check, ChevronDown, ChevronRight, ChevronUp, CircleAlert, Cloud, Layers, ListVideo,
  Loader2, Minus, Pause, Play, Plus, RefreshCw, RotateCcw, RotateCw, SkipBack, SkipForward, Square,
  Tv, Unplug,
  Volume1, Volume2, VolumeX, Wifi, WifiOff, X,
} from "lucide-react";
import {
  castErrorText, castPendingText, castStatusLabel,
  type CastCommandInput, type CastLoad, type CastReceiver,
} from "./cast";
import "../v2/styles/tv.css";

export type CastRemoteResult = { ok: boolean; delivered?: boolean; error?: string };

export type CastRemoteProps = {
  ru: boolean;
  receiver: CastReceiver;
  cloud?: boolean;
  /** Последний load, отправленный с этого телефона: серии, дорожки, постер. */
  load?: CastLoad | null;
  /** Широкий кадр фильма из каталога; без него на экране пульта живёт постер. */
  backdrop?: string | null;
  pendingRequest?: string | null;
  /** Внешняя подготовка потока (AppContext.startTvPlay). */
  externalBusy?: boolean;
  externalBusyText?: string | null;
  externalError?: string | null;
  queuedTitle?: string | null;
  onRetry?: () => void;
  onDismissError?: () => void;
  onCommand: (input: CastCommandInput, receiverId?: string) => Promise<CastRemoteResult>;
  onStop: () => Promise<CastRemoteResult>;
  onRelease: () => Promise<CastRemoteResult>;
  onRefresh?: () => void;
  onToast?: (message: string) => void;
  onClearPending?: () => void;
  /** Нажатие Play, когда на ТВ ещё ничего не загружено (пульт/слой могут
   *  отправить текущий или отложенный фильм). `false` — показать подсказку. */
  onPlayIdle?: (receiver: CastReceiver) => Promise<boolean | void> | boolean | void;
  /** Выбор серии на телефоне: заново резолвит поток серии и шлёт на ТВ load+play.
   *  Нужен для онлайн-сериалов: на ТВ в load уходит только список серий без
   *  `stream`, поэтому команда `episode` там не запускает воспроизведение.
   *  `true` — серия принята и запускается, `false`/throw — ошибка (панель остаётся). */
  onPickEpisode?: (season: number, episode: number, index: number) => Promise<boolean> | boolean;
  /** Легаси-слой открывает собственный выбор серий/источников. */
  onOpenEpisodes?: () => boolean | void;
  onOpenSources?: () => void;
  /** Префикс id контролов: legacy-тесты используют tvCast*. */
  idPrefix?: string;
  className?: string;
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function formatCastClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(s).padStart(2, "0")}`;
}

function remoteErrorText(raw: string | undefined, ru: boolean, fallback: string): string {
  const value = (raw || "").trim();
  if (!value) return fallback;
  // A few server strings arrive unlocalized from the TV/resolve pipeline.
  if (/^title not found$/i.test(value)) {
    return ru ? "Фильм не найден в каталоге." : "Film not found in the catalog.";
  }
  const text = castErrorText(value, ru);
  if (text === value && (/^http_\d+$/.test(value) || /_failed$/.test(value) || /^network/.test(value))) return fallback;
  return text;
}

export function CastRemote(props: CastRemoteProps) {
  const {
    ru, receiver, cloud, load, backdrop, pendingRequest, externalBusy, externalBusyText,
    externalError, queuedTitle, onRetry, onDismissError, onCommand, onStop, onRelease,
    onRefresh, onToast, onClearPending, onPlayIdle, onPickEpisode, onOpenEpisodes, onOpenSources,
    idPrefix = "tvCast", className,
  } = props;
  const id = (name: string) => `${idPrefix}${name}`;

  const state = receiver.state;
  const now = receiver.now;
  const status = state?.status || "idle";
  const online = receiver.online !== false;
  const duration = Math.max(0, Number(state?.duration) || 0);
  const livePos = clamp(Number(state?.position) || 0, 0, duration > 0.5 ? duration : Number.MAX_SAFE_INTEGER);
  const liveVol = clamp(typeof state?.volume === "number" ? state.volume : 1, 0, 1);
  const liveMuted = Boolean(state?.muted);

  const [pendingAction, setPendingAction] = useState("");
  const pendingRef = useRef("");
  const [cmdError, setCmdError] = useState("");
  const [notice, setNotice] = useState("");
  const [brokenArt, setBrokenArt] = useState<Record<string, boolean>>({});
  const [panel, setPanel] = useState<"episodes" | "audio" | null>(null);
  const [optimisticPlay, setOptimisticPlayState] = useState<boolean | null>(null);
  const [seekTarget, setSeekTargetState] = useState<number | null>(null);
  const [dragPos, setDragPosState] = useState<number | null>(null);
  const [volTarget, setVolTargetState] = useState<number | null>(null);
  const [mutedTarget, setMutedTargetState] = useState<boolean | null>(null);
  const [volDrag, setVolDragState] = useState<number | null>(null);
  const [optimisticEpisode, setOptimisticEpisode] = useState<{ season: number; episode: number; index: number } | null>(null);
  const [optimisticAudio, setOptimisticAudioState] = useState<number | null>(null);
  const [panelSeason, setPanelSeason] = useState<number | null>(null);
  const [requestedEpisode, setRequestedEpisode] = useState<{ index: number; season?: number; episode?: number } | null>(null);
  const [requestedKind, setRequestedKind] = useState<"episode" | "episodes" | "next" | "prev" | null>(null);

  const dragPosRef = useRef<number | null>(null);
  const volDragRef = useRef<number | null>(null);
  const noticeTimer = useRef(0);
  // Each optimistic value has its own expiry timer: a shared timer used to let a
  // newer optimistic state (e.g. the episode pick) cancel a pending fallback of
  // another control, so a failed command could stay "successful" forever.
  const optimisticTimers = useRef<Record<string, number>>({});
  const pendingKeyRef = useRef("");
  const lastReceiverRef = useRef(receiver.id);
  // Generation guard: responses from a command sent to a PREVIOUS TV must not
  // clear pending state / show notices for the newly selected one.
  const generationRef = useRef(0);
  const panelRef = useRef<HTMLElement | null>(null);

  useEffect(() => () => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    Object.values(optimisticTimers.current).forEach((t) => window.clearTimeout(t));
    optimisticTimers.current = {};
  }, []);

  // Reset transient remote state when another TV becomes active.
  useEffect(() => {
    if (lastReceiverRef.current === receiver.id) return;
    lastReceiverRef.current = receiver.id;
    generationRef.current += 1;
    pendingRef.current = "";
    setPendingAction("");
    setCmdError("");
    setNotice("");
    setPanel(null);
    setOptimisticPlayState(null);
    setSeekTargetState(null);
    setDragPosState(null);
    dragPosRef.current = null;
    setVolTargetState(null);
    setMutedTargetState(null);
    setVolDragState(null);
    volDragRef.current = null;
    setOptimisticEpisode(null);
    setOptimisticAudioState(null);
    setRequestedEpisode(null);
    setRequestedKind(null);
    setPanelSeason(null);
  }, [receiver.id]);

  // When the TV reports another episode (confirmed pick, auto-next, TV remote),
  // the optimistic highlight is no longer needed — trust the device again.
  useEffect(() => {
    setOptimisticEpisode(null);
  }, [now?.title_id, now?.season, now?.episode]);

  const flash = useCallback((text: string, ms = 2600) => {
    setNotice(text);
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(""), ms);
  }, []);

  const fail = useCallback((raw: string | undefined, fallback: string) => {
    const text = remoteErrorText(raw, ru, fallback);
    setCmdError(text);
    onToast?.(text);
  }, [onToast, ru]);

  const optimisticLater = useCallback((key: string, clear: () => void, ms = 2400) => {
    const timers = optimisticTimers.current;
    if (timers[key]) window.clearTimeout(timers[key]);
    timers[key] = window.setTimeout(() => {
      delete timers[key];
      clear();
    }, ms);
  }, []);

  const setOptimisticPlay = useCallback((value: boolean | null) => {
    setOptimisticPlayState(value);
    if (value != null) optimisticLater("play", () => setOptimisticPlayState(null));
  }, [optimisticLater]);
  const setSeekTarget = useCallback((value: number | null) => {
    setSeekTargetState(value);
    if (value != null) optimisticLater("seek", () => setSeekTargetState(null));
  }, [optimisticLater]);
  const setVolTarget = useCallback((value: number | null) => {
    setVolTargetState(value);
    if (value != null) optimisticLater("volume", () => setVolTargetState(null));
  }, [optimisticLater]);
  const setMutedTarget = useCallback((value: boolean | null) => {
    setMutedTargetState(value);
    if (value != null) optimisticLater("muted", () => setMutedTargetState(null));
  }, [optimisticLater]);
  const setOptimisticAudio = useCallback((value: number | null) => {
    setOptimisticAudioState(value);
    if (value != null) optimisticLater("audio", () => setOptimisticAudioState(null));
  }, [optimisticLater]);

  const clearOptimistic = useCallback((key: string) => {
    const timers = optimisticTimers.current;
    if (timers[key]) {
      window.clearTimeout(timers[key]);
      delete timers[key];
    }
  }, []);

  /** Serialize commands: one request at a time, duplicate taps are dropped. */
  const send = useCallback(async (action: string, input: CastCommandInput): Promise<boolean> => {
    if (pendingRef.current) return false;
    const gen = generationRef.current;
    pendingRef.current = action;
    setPendingAction(action);
    setCmdError("");
    try {
      const res = await onCommand(input, receiver.id);
      if (!res.ok) {
        fail(res.error, ru ? "Не удалось передать команду на телевизор." : "Couldn’t send the command to the TV.");
        return false;
      }
      if (res.delivered === false) {
        flash(ru ? "Команда в очереди: телевизор сейчас не в сети." : "Command queued: the TV is offline right now.");
      }
      return true;
    } catch (e) {
      fail(e instanceof Error ? e.message : "", ru ? "Не удалось передать команду на телевизор." : "Couldn’t send the command to the TV.");
      return false;
    } finally {
      if (generationRef.current === gen) {
        pendingRef.current = "";
        setPendingAction("");
      }
    }
  }, [fail, flash, onCommand, receiver.id, ru]);

  /* ── derived media info ─────────────────────────────────── */
  const kind = String(now?.kind || load?.item.kind || "").toLowerCase();
  // Keep the full list and original positions: the hub's `episode` command and
  // pending_request_data.index are zero-based indexes into this exact array.
  const episodes = useMemo(() => (Array.isArray(load?.episodes) ? load!.episodes! : []), [load]);
  const isSeries = Boolean(
    episodes.length > 1 ||
    (now?.episodes_count || 0) > 1 ||
    /series|episode|tv/.test(kind) ||
    now?.season != null || now?.episode != null || load?.item.season != null || load?.item.episode != null,
  );
  const hasMedia = Boolean((now && now.title) || (load && load.item.title));
  const hasSession = Boolean(hasMedia || state?.playing || status === "paused" || status === "error" || status === "ended" || status === "blocked" || duration > 0.5);
  const playingNow = Boolean(state?.playing) && status !== "paused" && status !== "ended" && status !== "idle";
  const starting = status === "loading" || status === "buffering" || status === "blocked";
  const effectivePlaying = optimisticPlay ?? (playingNow || starting);

  const curSeason = optimisticEpisode?.season ?? now?.season ?? load?.item.season ?? episodes[0]?.season ?? 0;
  const curEpisodeNo = optimisticEpisode?.episode ?? now?.episode ?? load?.item.episode ?? episodes[0]?.episode ?? 0;
  const curIndex = optimisticEpisode?.index ?? episodes.findIndex(
    (ep) => (ep.season ?? 1) === (curSeason ?? 1) && (ep.episode ?? 1) === (curEpisodeNo ?? 1),
  );
  // -1 = текущую серию не удалось сопоставить со списком: соседей не угадываем,
  // отдаём переход относительной командой ТВ.
  const prevIndex = curIndex > 0 ? curIndex - 1 : -1;
  const nextIndex = curIndex >= 0 && curIndex < episodes.length - 1 ? curIndex + 1 : -1;
  const atFirst = episodes.length > 0 && curIndex === 0;
  const atLast = episodes.length > 0 && curIndex === episodes.length - 1;

  const tracks = useMemo(() => {
    const fromState = Array.isArray(state?.audio_tracks) ? state!.audio_tracks : [];
    if (fromState.length) return fromState;
    return (load?.audio_tracks || []).map((t, i) => ({ index: i, label: t.label || `Track ${i + 1}`, lang: t.lang || "" }));
  }, [load, state]);
  const audioIndex = optimisticAudio ?? (typeof state?.audio_index === "number" && state.audio_index >= 0 ? state.audio_index : -1);

  const shownPos = clamp(dragPos ?? seekTarget ?? livePos, 0, duration > 0.5 ? duration : Number.MAX_SAFE_INTEGER);
  const shownVol = clamp(volDrag ?? volTarget ?? liveVol, 0, 1);
  const effectiveMuted = mutedTarget ?? liveMuted;
  const seekable = duration > 0.5;

  const busy = pendingAction !== "";
  const canControl = online && !busy && Boolean(receiver.mine && receiver.claimed);
  const canSeek = canControl && hasMedia;
  const canEpisodes = canControl && isSeries;
  const prevDisabled = !canControl || !isSeries || !hasSession || atFirst;
  const nextDisabled = !canControl || !isSeries || !hasSession || atLast;
  const tracksKnown = tracks.length > 0;

  const sourceLabel = now?.source_label || [now?.provider, now?.quality].filter(Boolean).join(" · ") || load?.source_label || "";
  const poster = now?.poster || load?.item.poster || "";
  const title = now?.title || load?.item.title || "";
  const subtitle = now?.subtitle || load?.item.subtitle || "";
  const episodeTag = isSeries && (curEpisodeNo > 0 || (optimisticEpisode?.episode || 0) > 0)
    ? [curSeason > 0 ? `Сезон ${curSeason}` : "", curEpisodeNo > 0 ? `${curSeason > 0 ? "серия" : "Серия"} ${curEpisodeNo}` : ""].filter(Boolean).join(", ")
    : "";

  /* ── play / pause / idle ────────────────────────────────── */
  const togglePlayback = useCallback(async () => {
    if (pendingRef.current || !online) return;
    if (effectivePlaying) {
      clearOptimistic("play");
      setOptimisticPlay(false);
      const ok = await send("pause", { command: "pause" });
      if (!ok) {
        clearOptimistic("play");
        setOptimisticPlayState(null);
      }
      return;
    }
    if (hasSession) {
      clearOptimistic("play");
      setOptimisticPlay(true);
      const ok = await send("play", { command: "play" });
      if (!ok) {
        clearOptimistic("play");
        setOptimisticPlayState(null);
      }
      flash(ru ? "Запускаем на телевизоре…" : "Starting on TV…");
      return;
    }
    // Nothing has been loaded yet (fresh pairing / after Stop): try to cast the
    // current or queued film; never just disable Play because `now` is empty.
    if (onPlayIdle) {
      pendingRef.current = "cast";
      setPendingAction("cast");
      setCmdError("");
      const gen = generationRef.current;
      try {
        const started = await onPlayIdle(receiver);
        if (started === false) {
          flash(ru ? "Откройте фильм в каталоге и нажмите «Смотреть» — он запустится здесь." : "Open a film in the catalog and press “Watch” — it will start here.");
        }
      } catch (e) {
        fail(e instanceof Error ? e.message : "", ru ? "Не удалось запустить фильм на телевизоре." : "Couldn’t start the film on the TV.");
      } finally {
        if (generationRef.current === gen) {
          pendingRef.current = "";
          setPendingAction("");
        }
      }
      return;
    }
    flash(ru ? "Откройте фильм в каталоге и нажмите «Смотреть» — он появится здесь." : "Open a film in the catalog and press “Watch” — it will appear here.");
  }, [effectivePlaying, fail, flash, hasSession, onPlayIdle, online, receiver, ru, send]);

  /* ── seek ───────────────────────────────────────────────── */
  const commitSeek = useCallback(async () => {
    const raw = dragPosRef.current;
    if (raw == null) return;
    dragPosRef.current = null;
    setDragPosState(null);
    if (!seekable || !online) return;
    const target = clamp(raw, 0, duration);
    if (Math.abs(target - livePos) < 1) return;
    clearOptimistic("seek");
    setSeekTarget(target);
    const ok = await send("seek", { command: "seek", position: Math.round(target * 1000) / 1000 });
    if (!ok) {
      clearOptimistic("seek");
      setSeekTargetState(null);
    }
    else flash(ru ? `Перемотка на ${formatCastClock(target)}` : `Seeked to ${formatCastClock(target)}`);
  }, [duration, flash, livePos, online, seekable, send, setSeekTarget]);

  const nudge = useCallback(async (delta: number) => {
    if (!online || pendingRef.current) return;
    const base = seekTarget ?? livePos;
    const target = duration > 0.5 ? clamp(base + delta, 0, duration) : null;
    clearOptimistic("seek");
    if (target != null) setSeekTarget(target);
    // Always use the relative command: it works even before the TV has reported
    // duration (HLS startup), which is why ±10s must not depend on `now`.
    const ok = await send(delta < 0 ? "seek-back" : "seek-forward", { command: "seek_by", delta });
    if (!ok) {
      clearOptimistic("seek");
      if (target != null) setSeekTargetState(null);
      return;
    }
    flash(delta < 0 ? (ru ? "−10 секунд" : "−10 seconds") : ru ? "+10 секунд" : "+10 seconds");
  }, [duration, flash, livePos, online, ru, seekTarget, send, setSeekTarget]);

  /* ── episodes ───────────────────────────────────────────── */
  const pickEpisode = useCallback(async (ep: { season?: number; episode?: number; title?: string }, index: number) => {
    if (!online || pendingRef.current) return;
    const season = ep.season ?? 1;
    const episode = ep.episode ?? 1;
    setOptimisticEpisode({ season, episode, index });
    setRequestedEpisode(null);
    setRequestedKind(null);
    if (onPickEpisode) {
      // Online series carry no playable `stream` in load.episodes: the TV can't
      // start the episode by itself, so the phone re-resolves it and sends a
      // fresh load+play. Keep the picker open until that actually succeeded.
      pendingRef.current = "episode";
      setPendingAction("episode");
      setCmdError("");
      const gen = generationRef.current;
      setOptimisticPlayState(null);
      setSeekTargetState(null);
      setMutedTargetState(null);
      setOptimisticAudioState(null);
      try {
        const ok = await onPickEpisode(season, episode, index);
        if (generationRef.current !== gen) return;
        if (!ok) {
          setOptimisticEpisode(null);
          setOptimisticPlayState(null);
          setPanel("episodes");
          return;
        }
        setPanel(null);
        flash(ru ? `Серия ${episode} запускается на телевизоре…` : `Starting episode ${episode} on the TV…`, 3200);
      } catch (e) {
        if (generationRef.current !== gen) return;
        setOptimisticEpisode(null);
        setOptimisticPlayState(null);
        setPanel("episodes");
        fail(e instanceof Error ? e.message : "", ru ? "Не удалось запустить серию на телевизоре." : "Couldn’t start the episode on the TV.");
      } finally {
        if (generationRef.current === gen) {
          pendingRef.current = "";
          setPendingAction("");
        }
      }
      return;
    }
    setPanel(null);
    const ok = await send("episode", { command: "episode", season, episode, index });
    if (!ok) {
      setOptimisticEpisode(null);
      setPanel("episodes");
      return;
    }
    flash(ru ? `Серия ${episode} выбрана` : `Episode ${episode} selected`);
  }, [fail, flash, online, onPickEpisode, ru, send]);

  const stepEpisode = useCallback(async (dir: -1 | 1) => {
    if (!online || pendingRef.current) return;
    // With a phone-side resolver (v2 page) neighbours go through the same
    // load+play path as the list picker. Without it (legacy layer) or when the
    // current episode is unknown, keep the relative TV command.
    const neighborIdx = dir > 0 ? nextIndex : prevIndex;
    if (onPickEpisode && neighborIdx >= 0 && episodes[neighborIdx]) {
      await pickEpisode(episodes[neighborIdx], neighborIdx);
      return;
    }
    const neighbor = neighborIdx >= 0 ? episodes[neighborIdx] : null;
    if (neighbor) {
      setOptimisticEpisode({ season: neighbor.season ?? 1, episode: neighbor.episode ?? 1, index: neighborIdx });
    }
    const ok = await send(dir > 0 ? "next" : "prev", { command: dir > 0 ? "next" : "prev" });
    if (!ok) {
      setOptimisticEpisode(null);
      return;
    }
    flash(dir > 0 ? (ru ? "Следующая серия" : "Next episode") : ru ? "Предыдущая серия" : "Previous episode");
  }, [episodes, flash, nextIndex, online, onPickEpisode, pickEpisode, prevIndex, ru, send]);

  const openEpisodes = useCallback(() => {
    if (!canEpisodes) return;
    if (onOpenEpisodes) {
      onOpenEpisodes();
      return;
    }
    if (panel === "episodes") {
      setPanel(null);
      return;
    }
    setRequestedEpisode(null);
    setRequestedKind(null);
    setPanelSeason(curSeason || null);
    setPanel("episodes");
    // The list lives in a compact card under the pad; make sure it is on screen.
    if (typeof window !== "undefined") {
      window.setTimeout(() => {
        try {
          const el = document.getElementById(id("EpisodesBtn"));
          el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        } catch { /* older WebViews */ }
      }, 30);
    }
  }, [canEpisodes, curSeason, id, onOpenEpisodes, panel]);

  /* ── audio ──────────────────────────────────────────────── */
  const pickAudio = useCallback(async (index: number) => {
    if (!online || pendingRef.current) return;
    clearOptimistic("audio");
    setOptimisticAudio(index);
    const ok = await send("audio", { command: "audio", index });
    if (!ok) {
      clearOptimistic("audio");
      setOptimisticAudioState(null);
      return;
    }
    setPanel(null);
    flash(ru ? "Звуковая дорожка переключена" : "Audio track switched");
  }, [clearOptimistic, flash, online, ru, send, setOptimisticAudio]);

  /* ── volume / mute ──────────────────────────────────────── */
  const applyVolume = useCallback(async (target: number, wasMuted: boolean): Promise<boolean> => {
    const rounded = Math.round(clamp(target, 0, 1) * 100) / 100;
    clearOptimistic("volume");
    setVolTarget(rounded);
    const ok = await send("volume", { command: "volume", volume: rounded });
    if (!ok) {
      clearOptimistic("volume");
      setVolTargetState(null);
      return false;
    }
    if (rounded > 0 && wasMuted) {
      clearOptimistic("muted");
      setMutedTarget(false);
      const unmute = await send("unmute", { command: "mute", muted: false });
      if (!unmute) {
        clearOptimistic("muted");
        setMutedTargetState(null);
      }
    }
    return true;
  }, [clearOptimistic, send, setMutedTarget, setVolTarget]);

  const commitVolume = useCallback(async () => {
    const raw = volDragRef.current;
    if (raw == null) return;
    volDragRef.current = null;
    setVolDragState(null);
    if (!online) return;
    await applyVolume(raw, effectiveMuted);
  }, [applyVolume, effectiveMuted, online]);

  const stepVolume = useCallback(async (delta: number) => {
    if (!online || pendingRef.current) return;
    await applyVolume(liveVol + delta, effectiveMuted);
  }, [applyVolume, effectiveMuted, liveVol, online]);

  const toggleMute = useCallback(async () => {
    if (!online || pendingRef.current) return;
    const next = !effectiveMuted;
    clearOptimistic("muted");
    setMutedTarget(next);
    const ok = await send("mute", { command: "mute", muted: next });
    if (!ok) {
      clearOptimistic("muted");
      setMutedTargetState(null);
      return;
    }
    flash(next ? (ru ? "Звук выключен" : "Muted") : ru ? "Звук включён" : "Unmuted");
  }, [clearOptimistic, effectiveMuted, flash, online, ru, send, setMutedTarget]);

  /* ── stop / release ─────────────────────────────────────── */
  const stopPlayback = useCallback(async () => {
    if (pendingRef.current) return;
    const gen = generationRef.current;
    pendingRef.current = "stop";
    setPendingAction("stop");
    setCmdError("");
    try {
      const res = await onStop();
      if (generationRef.current !== gen) return;
      if (!res.ok) {
        fail(res.error, ru ? "Не удалось остановить воспроизведение." : "Couldn’t stop playback.");
        return;
      }
      setPanel(null);
      // Pending timers must not resurrect an optimistic state after the session ended.
      clearOptimistic("play");
      clearOptimistic("seek");
      clearOptimistic("audio");
      clearOptimistic("muted");
      setOptimisticPlayState(null);
      setSeekTargetState(null);
      setOptimisticEpisode(null);
      setPanelSeason(null);
      dragPosRef.current = null;
      setDragPosState(null);
      flash(ru ? "Остановлено. Телевизор остаётся подключён." : "Stopped. The TV stays connected.");
    } catch (e) {
      fail(e instanceof Error ? e.message : "", ru ? "Не удалось остановить воспроизведение." : "Couldn’t stop playback.");
    } finally {
      if (generationRef.current === gen) {
        pendingRef.current = "";
        setPendingAction("");
      }
    }
  }, [clearOptimistic, fail, flash, onStop, ru]);

  const releaseTv = useCallback(async () => {
    if (pendingRef.current) return;
    const gen = generationRef.current;
    pendingRef.current = "release";
    setPendingAction("release");
    setCmdError("");
    try {
      const res = await onRelease();
      if (generationRef.current !== gen) return;
      if (!res.ok) fail(res.error, ru ? "Не удалось отключить телевизор." : "Couldn’t disconnect the TV.");
    } catch (e) {
      if (generationRef.current !== gen) return;
      fail(e instanceof Error ? e.message : "", ru ? "Не удалось отключить телевизор." : "Couldn’t disconnect the TV.");
    } finally {
      if (generationRef.current === gen) {
        pendingRef.current = "";
        setPendingAction("");
      }
    }
  }, [fail, onRelease, ru]);

  /* ── TV-initiated requests (episode picker) ─────────────── */
  useEffect(() => {
    if (!pendingRequest) {
      pendingKeyRef.current = "";
      return;
    }
    const key = `${receiver.id}|${pendingRequest}`;
    if (pendingKeyRef.current === key) return;
    pendingKeyRef.current = key;
    if (onOpenEpisodes) return; // legacy layer opens its own picker in TvCastLayer
    if (["episode", "episodes", "next", "prev"].includes(pendingRequest)) {
      const data = receiver.pending_request_data || null;
      const idx = typeof data?.index === "number" && Number.isFinite(data.index) ? data.index : -1;
      const season = typeof data?.season === "number" && Number.isFinite(data.season) ? data.season : undefined;
      const episode = typeof data?.episode === "number" && Number.isFinite(data.episode) ? data.episode : undefined;
      const target = idx >= 0 ? episodes[idx] : undefined;
      if (idx >= 0 || season != null || episode != null) {
        setRequestedEpisode({ index: idx, season, episode });
        setPanelSeason(season ?? target?.season ?? curSeason ?? null);
      } else {
        setRequestedEpisode(null);
        setPanelSeason(curSeason || null);
      }
      setRequestedKind(pendingRequest as "episode" | "episodes" | "next" | "prev");
      setPanel("episodes");
      flash(castPendingText(pendingRequest, ru), 4500);
      onClearPending?.();
    }
  }, [curSeason, episodes, flash, onClearPending, onOpenEpisodes, pendingRequest, receiver.id, receiver.pending_request_data, ru]);

  // Close a stale picker if the TV is disconnected / no longer controllable.
  useEffect(() => {
    if (!online || !(receiver.mine && receiver.claimed)) setPanel(null);
  }, [online, receiver.mine, receiver.claimed]);

  const seasons = useMemo(() => {
    const seen = new Set<number>();
    for (const ep of episodes) seen.add(ep.season ?? 1);
    return Array.from(seen).sort((a, b) => a - b);
  }, [episodes]);
  const activeSeason = panelSeason != null && seasons.includes(panelSeason) ? panelSeason : seasons[0] ?? 0;
  const seasonEpisodes = episodes
    .map((ep, idx) => ({ ep, idx }))
    .filter(({ ep }) => (ep.season ?? 1) === activeSeason);

  // The pickers open in a compact card right under the pad. On a phone the
  // card (and its scrollable list) may fall below the fixed bottom nav — bring
  // it into view whenever it opens or its height changes (season switch,
  // TV-initiated request while the pad is scrolled).
  const panelOpen = panel !== null;
  useEffect(() => {
    if (!panelOpen || typeof window === "undefined") return;
    const t = window.setTimeout(() => {
      const el = panelRef.current;
      if (!el) return;
      try {
        el.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } catch { /* older WebViews */ }
    }, 60);
    return () => window.clearTimeout(t);
  }, [panelOpen, panel, activeSeason]);

  // Список закрывает клавиши на любом экране: фокус переходит в него и возвращается обратно.
  useEffect(() => {
    if (!panel || typeof window === "undefined") return;
    const triggerId = `${idPrefix}${panel === "audio" ? "AudioBtn" : "EpisodesBtn"}`;
    panelRef.current?.querySelector<HTMLElement>(".tv-panel__close")?.focus({ preventScroll: true });
    return () => {
      window.requestAnimationFrame(() => {
        const active = document.activeElement;
        if (!active || active === document.body) document.getElementById(triggerId)?.focus({ preventScroll: true });
      });
    };
  }, [idPrefix, panel]);

  const primaryLabel = effectivePlaying
    ? ru ? "Пауза" : "Pause"
    : !hasSession && pendingTvLooksQueued(queuedTitle)
      ? ru ? "Запустить выбранный фильм" : "Start the selected film"
      : hasSession ? (status === "ended" ? ru ? "Повторить" : "Replay" : ru ? "Смотреть" : "Play") : ru ? "Запустить на ТВ" : "Start on TV";

  const tone = !online
    ? "offline"
    : status === "error" || status === "unsupported"
      ? "error"
      : status === "playing"
        ? "playing"
        : starting
          ? "busy"
          : status === "paused"
            ? "paused"
            : "idle";

  // Вся строка состояния живёт на кадре: одна, без повторов под кнопками.
  const stageLabel = !online
    ? ru ? "Ждём телевизор" : "Waiting for the TV"
    : pendingAction === "seek"
      ? ru ? "Перемотка" : "Seeking"
      : status === "loading" || status === "buffering"
        ? ru ? "Телевизор загружает поток…" : "TV is loading the stream…"
        : status === "error"
          ? ru ? "Ошибка на ТВ — нажмите «Повторить»" : "TV error — press Retry"
          : pendingAction === "episode"
            ? ru ? "Запускаем серию на телевизоре…" : "Starting the episode on the TV…"
            : pendingAction === "cast" || externalBusy
              ? ru ? "Готовим поток для телевизора…" : "Preparing the stream for the TV…"
              : status === "paused"
                ? ru ? "Пауза на телевизоре" : "Paused on TV"
                : status === "ended" || status === "unsupported" || status === "stopped" || status === "blocked"
                  ? castStatusLabel(status, ru)
                  : effectivePlaying
                    ? ru ? "Играет на телевизоре" : "Playing on TV"
                    : hasSession ? ru ? "Готово к воспроизведению" : "Ready to play" : ru ? "Телевизор подключён" : "TV connected";
  const stageBusy = online && (status === "loading" || status === "buffering" || Boolean(externalBusy) || ["seek", "episode", "cast"].includes(pendingAction));
  const StageIcon = !online
    ? WifiOff
    : stageBusy
      ? Loader2
      : status === "error" || status === "unsupported"
        ? CircleAlert
        : status === "ended"
          ? Check
          : status === "paused"
            ? Pause
            : hasSession ? Play : Tv;

  const wideArt = backdrop && !brokenArt[backdrop] ? backdrop : "";
  const posterArt = poster && !brokenArt[poster] ? poster : "";
  const art = wideArt || posterArt;
  const breakArt = (url: string) => setBrokenArt((prev) => ({ ...prev, [url]: true }));
  const meta = [
    hasMedia ? (isSeries ? (ru ? "Сериал" : "Series") : ru ? "Фильм" : "Film") : "",
    episodeTag,
    sourceLabel,
  ].filter(Boolean);

  return (
    <div
      className={`tv-remote cast-remote${online ? "" : " is-offline"}${className ? ` ${className}` : ""}`}
      data-cast-remote=""
      data-cast-status={status}
    >
      {!online && (
        <div className="tv-note tv-note--warn" role="status">
          <WifiOff size={18} aria-hidden="true" />
          <span>
            {ru
              ? `«${receiver.name || "Телевизор"}» сейчас не в сети. Включите ТВ и откройте KADR‑ТВ — пульт оживёт сам, как только появится связь.`
              : `“${receiver.name || "TV"}” is offline. Turn on the TV and open KADR TV — the remote reconnects automatically.`}
          </span>
          {onRefresh && (
            <button type="button" className="btn btn--sm" onClick={onRefresh}>
              <RefreshCw size={14} aria-hidden="true" /> {ru ? "Проверить" : "Check"}
            </button>
          )}
        </div>
      )}

      {externalBusy && (
        <div className="tv-note" role="status">
          <Loader2 size={18} className="cast-spin" aria-hidden="true" />
          <span>
            {externalBusyText || (ru ? "Готовим поток для телевизора…" : "Preparing the stream for your TV…")}
            {queuedTitle ? ` ${ru ? "Фильм" : "Film"} «${queuedTitle}».` : ""}
          </span>
        </div>
      )}

      {externalError && (
        <div className="tv-error" role="alert">
          <CircleAlert size={18} aria-hidden="true" />
          <span className="tv-error__text">
            {queuedTitle && <strong>{queuedTitle}: </strong>}
            {externalError}
          </span>
          <span className="tv-error__actions">
            {onRetry && (
              <button type="button" className="btn btn--sm" onClick={onRetry}>{ru ? "Повторить" : "Retry"}</button>
            )}
            {onDismissError && (
              <button type="button" className="btn btn--sm" onClick={onDismissError}>{ru ? "Скрыть" : "Dismiss"}</button>
            )}
          </span>
        </div>
      )}

      {cmdError && panel !== "episodes" && (
        <div className="tv-error" role="alert">
          <CircleAlert size={18} aria-hidden="true" />
          <span className="tv-error__text">{cmdError}</span>
          <span className="tv-error__actions">
            <button type="button" className="btn btn--sm" onClick={() => setCmdError("")}>{ru ? "Скрыть" : "Dismiss"}</button>
          </span>
        </div>
      )}

      <div className="tv-remote__grid">
        <section
          className={`tv-now${art ? " on-image has-art" : ""}${art && !wideArt ? " has-poster" : ""}`}
          aria-label={ru ? "Сейчас на телевизоре" : "Now on TV"}
        >
          {art && (
            <div className="tv-now__media" aria-hidden="true">
              <img key={art} className="tv-now__img" src={art} alt="" onError={() => breakArt(art)} />
              <div className="tv-now__shade" />
              {!wideArt && <img className="tv-now__poster" src={art} alt="" />}
            </div>
          )}

          <div className="tv-now__top">
            <span className={`tv-now__status is-${tone}`} role="status" aria-live="polite">
              <StageIcon
                size={16}
                className={stageBusy ? "cast-spin" : ""}
                fill={StageIcon === Play || StageIcon === Pause ? "currentColor" : "none"}
                aria-hidden="true"
              />
              {stageLabel}
            </span>
            <span className="tv-now__device">
              {cloud ? <Cloud size={16} aria-hidden="true" /> : online ? <Wifi size={16} aria-hidden="true" /> : <WifiOff size={16} aria-hidden="true" />}
              <span className="tv-now__device-name">{receiver.name || (ru ? "Телевизор" : "TV")}</span>
              <span className="sr-only">
                {cloud ? (ru ? "облако" : "cloud") : "LAN"}, {online ? (ru ? "в сети" : "online") : ru ? "не в сети" : "offline"}
              </span>
            </span>
          </div>

          <div className={`tv-now__notice${notice ? " is-visible" : ""}`} role="status" aria-live="polite">
            {notice}
          </div>

          <div className="tv-now__body">
            {meta.length > 0 && (
              <div className="tv-now__meta">
                {meta.map((part) => <span key={part}>{part}</span>)}
              </div>
            )}
            <h2 className={`tv-now__title${title.length > 34 ? " is-long" : title.length > 16 ? " is-medium" : ""}`}>
              {title || (ru ? "Пока ничего не играет" : "Nothing is playing yet")}
            </h2>
            {subtitle && <div className="tv-now__subtitle">{subtitle}</div>}
            {!title && (
              <p className="tv-now__empty">
                {ru
                  ? "Откройте каталог и нажмите «Смотреть» у любого фильма — он появится здесь и запустится на телевизоре."
                  : "Open the catalog and press “Watch” on any film — it will appear here and start on your TV."}
              </p>
            )}

            {state?.error && (
              <div className="tv-error" role="alert">
                <span className="tv-error__text">{castErrorText(state.error, ru)}</span>
                {canControl && (
                  <button type="button" className="btn btn--sm" onClick={() => void togglePlayback()} disabled={busy}>{ru ? "Повторить" : "Retry"}</button>
                )}
              </div>
            )}
            {state?.diag && !state?.error && (
              <span className="tv-now__diag" role="status" title={ru ? "Телевизор пока не продвинулся — диагностика для поиска причины" : "The TV hasn't made progress yet — diagnostic for troubleshooting"}>
                {state.diag}
              </span>
            )}
            {status === "unsupported" && !state?.error && (
              <div className="tv-error" role="alert">
                <span className="tv-error__text">{ru ? "Телевизор не может открыть этот поток. Выберите другой источник или серию." : "The TV can’t play this stream. Pick another source or episode."}</span>
              </div>
            )}

            {hasMedia && (
              <div className={`tv-seek${dragPos != null ? " is-dragging" : ""}`}>
                <input
                id={id("Seek")}
                data-cast="seek"
                className="tv-seek__input"
                type="range"
                min={0}
                max={Math.max(1, Math.floor(duration || 1))}
                step={1}
                value={Math.round(seekable ? shownPos : 0)}
                disabled={!canSeek || !seekable}
                aria-label={ru ? "Позиция на телевизоре" : "TV playback position"}
                aria-valuetext={`${formatCastClock(shownPos)}${seekable ? ` / ${formatCastClock(duration)}` : ""}`}
                style={{ ["--tv-seek-pct" as string]: `${seekable ? clamp((shownPos / duration) * 100, 0, 100) : 0}%` }}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  dragPosRef.current = v;
                  setDragPosState(v);
                }}
                onPointerDown={(e) => {
                  if (!canSeek || !seekable) return;
                  const v = Number((e.currentTarget as HTMLInputElement).value);
                  dragPosRef.current = v;
                  setDragPosState(v);
                }}
                onPointerUp={() => void commitSeek()}
                onPointerCancel={() => void commitSeek()}
                onBlur={() => { if (dragPosRef.current != null) void commitSeek(); }}
                onKeyUp={(e) => {
                  if (/^(Arrow|Home|End|Page)/.test(e.key)) void commitSeek();
                }}
              />
                <div className="tv-seek__scale">
                  <span aria-label={ru ? "Время воспроизведения" : "Playback time"}>{formatCastClock(shownPos)}</span>
                  <span className="tv-seek__hint" aria-hidden="true">{draggingLabel(dragPos, ru)}</span>
                  <span aria-hidden="true" title={seekable ? undefined : ru ? "Телевизор ещё не сообщил длительность" : "The TV hasn’t reported the duration yet"}>{seekable ? formatCastClock(duration) : "—:—"}</span>
                </div>
              </div>
            )}
          </div>
        </section>

        <section className={`tv-pad${isSeries ? " tv-pad--series" : ""}`} aria-label={ru ? "Пульт телевизора" : "TV remote"}>
          <div className="tv-pad__tools">
            <button
              type="button"
              id={id("AudioBtn")}
              data-cast="audio"
              className={`tv-tool${panel === "audio" ? " is-active" : ""}`}
              onClick={() => setPanel((p) => (p === "audio" ? null : "audio"))}
              disabled={!canControl || !tracksKnown}
              aria-haspopup="true"
              aria-expanded={panel === "audio"}
              title={!tracksKnown ? (ru ? "Дорожки появятся, когда телевизор начнёт воспроизведение" : "Tracks appear once the TV starts playback") : undefined}
            >
              <AudioLines size={20} aria-hidden="true" />
              <span className="tv-tool__text">
                <span className="tv-tool__label">{ru ? "Звук" : "Audio"}</span>
                <span className="tv-tool__value">
                  {tracksKnown
                    ? (tracks.find((t) => t.index === audioIndex)?.label || tracks[0]?.label || (ru ? "Дорожка" : "Track"))
                    : ru ? "Нет данных" : "No data"}
                </span>
              </span>
              {panel === "audio" ? <ChevronUp size={18} aria-hidden="true" /> : <ChevronDown size={18} aria-hidden="true" />}
            </button>
            {onOpenSources && (
              <button type="button" className="tv-tool" onClick={onOpenSources} disabled={!online}>
                <Layers size={20} aria-hidden="true" />
                <span className="tv-tool__text">
                  <span className="tv-tool__label">{ru ? "Источники" : "Sources"}</span>
                  <span className="tv-tool__value">{sourceLabel || (ru ? "Выбрать" : "Pick")}</span>
                </span>
                <ChevronRight size={18} aria-hidden="true" />
              </button>
            )}
          </div>

          {panel === "audio" && (
            <section role="dialog" className="tv-panel" ref={panelRef} aria-label={ru ? "Выбор звуковой дорожки" : "Choose audio track"}>
              <div className="tv-panel__head">
                <div>
                  <div className="tv-panel__title">{ru ? "Звук" : "Audio"}</div>
                  <div className="tv-panel__sub">{ru ? "Дорожки, которые сообщил телевизор." : "Tracks reported by the TV."}</div>
                </div>
                <button type="button" className="tv-panel__close" onClick={() => setPanel(null)} aria-label={ru ? "Закрыть выбор звука" : "Close audio picker"}>
                  <X size={18} aria-hidden="true" />
                </button>
              </div>
              <ul className="tv-tracks">
                {tracks.map((track) => {
                  const active = track.index === audioIndex;
                  return (
                    <li key={track.index}>
                      <button
                        type="button"
                        data-cast="audio-track"
                        data-index={track.index}
                        className={`tv-track${active ? " is-active" : ""}`}
                        aria-pressed={active}
                        disabled={!canControl || pendingAction !== ""}
                        onClick={() => void pickAudio(track.index)}
                      >
                        <span className="tv-track__mark" aria-hidden="true">{active ? <Check size={15} /> : null}</span>
                        <span className="tv-track__label">{track.label || (ru ? `Дорожка ${track.index + 1}` : `Track ${track.index + 1}`)}</span>
                        {track.lang && <span className="tv-track__lang">{track.lang}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          <div className="tv-pad__episodes" hidden={!isSeries}>
            <button
              type="button"
              id={id("PrevBtn")}
              data-cast="prev"
              className="tv-key tv-key--episode"
              onClick={() => void stepEpisode(-1)}
              disabled={prevDisabled}
              aria-label={ru ? "Предыдущая серия" : "Previous episode"}
              title={ru ? "Предыдущая серия" : "Previous episode"}
            >
              <SkipBack size={22} aria-hidden="true" />
            </button>
            <button
              type="button"
              id={id("EpisodesBtn")}
              data-cast="episodes"
              className={`tv-tool${panel === "episodes" ? " is-active" : ""}`}
              onClick={openEpisodes}
              disabled={!canEpisodes}
              aria-haspopup={onOpenEpisodes ? undefined : "true"}
              aria-expanded={onOpenEpisodes ? undefined : panel === "episodes"}
              title={!isSeries ? (ru ? "Фильм — серий нет" : "A film has no episodes") : undefined}
            >
              <ListVideo size={20} aria-hidden="true" />
              <span className="tv-tool__text">
                <span className="tv-tool__label">{ru ? "Серии" : "Episodes"}</span>
                <span className="tv-tool__value">
                  {episodeTag ? episodeTag : episodes.length > 0 ? ru ? `${episodes.length} серий` : `${episodes.length} episodes` : isSeries ? ru ? "Выбрать" : "Pick" : ru ? "Фильм" : "Film"}
                </span>
              </span>
              {panel === "episodes" ? <ChevronUp size={18} aria-hidden="true" /> : <ChevronDown size={18} aria-hidden="true" />}
            </button>
            <button
              type="button"
              id={id("NextBtn")}
              data-cast="next"
              className="tv-key tv-key--episode"
              onClick={() => void stepEpisode(1)}
              disabled={nextDisabled}
              aria-label={ru ? "Следующая серия" : "Next episode"}
              title={ru ? "Следующая серия" : "Next episode"}
            >
              <SkipForward size={22} aria-hidden="true" />
            </button>
          </div>

          {panel === "episodes" && (
            <section role="dialog" className="tv-panel" ref={panelRef} aria-label={ru ? "Выбор серии" : "Choose episode"}>
              <div className="tv-panel__head">
                <div>
                  <div className="tv-panel__title">{ru ? "Серии" : "Episodes"}</div>
                  <div className="tv-panel__sub">
                    {episodes.length > 0
                      ? onPickEpisode
                        ? ru ? "Нажмите на серию — она запустится на телевизоре." : "Tap an episode to start it on the TV."
                        : ru ? "Нажмите на серию — телевизор переключится на неё." : "Tap an episode to switch the TV to it."
                      : ru ? "Список серий не передан на телефон." : "The episode list wasn’t sent to this phone."}
                  </div>
                </div>
                <button type="button" className="tv-panel__close" onClick={() => setPanel(null)} aria-label={ru ? "Закрыть список серий" : "Close episode list"}>
                  <X size={18} aria-hidden="true" />
                </button>
              </div>
              {requestedKind && (
                <div className="tv-panel__request" role="status">
                  <Tv size={15} aria-hidden="true" />
                  <span>
                    {requestedKind === "next"
                      ? ru ? "Телевизор просит следующую серию — выберите её ниже." : "The TV is asking for the next episode — pick it below."
                      : requestedKind === "prev"
                        ? ru ? "Телевизор просит предыдущую серию — выберите её ниже." : "The TV is asking for the previous episode — pick it below."
                        : requestedKind === "episodes"
                          ? ru ? "Телевизор просит выбрать серию — нажмите на нужную." : "The TV is waiting for an episode — tap the one you want."
                          : ru ? "Серия выбрана на телевизоре — нажмите, чтобы запустить её." : "An episode was picked on the TV — tap to start it."}
                  </span>
                </div>
              )}
              {cmdError && panel === "episodes" && (
                <div className="tv-panel__error" role="alert">
                  <CircleAlert size={15} aria-hidden="true" />
                  <span>{cmdError}</span>
                </div>
              )}
              {episodes.length === 0 ? (
                <div className="tv-panel__empty">
                  <p>
                    {ru
                      ? "Кнопки «Серия» назад/вперёд продолжают работать. Чтобы выбрать серию списком, запустите фильм с телефона заново."
                      : "The previous/next buttons still work. To pick from a list, start the film from the phone again."}
                  </p>
                  {onOpenSources && (
                    <button type="button" className="btn btn--sm" onClick={() => { setPanel(null); onOpenSources(); }}>
                      {ru ? "Выбрать другой источник" : "Choose another source"}
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {seasons.length > 1 && (
                    <div className="tv-panel__chips" role="tablist" aria-label={ru ? "Сезоны" : "Seasons"}>
                      {seasons.map((s) => (
                        <button
                          key={s}
                          type="button"
                          role="tab"
                          aria-selected={s === activeSeason}
                          className={`chip${s === activeSeason ? " is-active" : ""}`}
                          onClick={() => setPanelSeason(s)}
                        >
                          {ru ? `Сезон ${s}` : `Season ${s}`}
                        </button>
                      ))}
                    </div>
                  )}
                  <ul className="tv-episodes">
                    {seasonEpisodes.map(({ ep, idx }) => {
                      const s = ep.season ?? 1;
                      const e = ep.episode ?? 1;
                      const current = idx === curIndex;
                      const requested = Boolean(requestedEpisode) && (
                        requestedEpisode!.index === idx ||
                        (requestedEpisode!.index < 0 &&
                          (requestedEpisode!.season == null || requestedEpisode!.season === s) &&
                          requestedEpisode!.episode === e)
                      );
                      return (
                        <li key={`${s}:${e}:${idx}`}>
                          <button
                            type="button"
                            data-cast="episode"
                            data-season={s}
                            data-episode={e}
                            data-index={idx}
                            className={`tv-episode${current ? " is-current" : ""}${requested ? " is-requested" : ""}`}
                            aria-current={current ? "true" : undefined}
                            disabled={!canControl || pendingAction !== ""}
                            onClick={() => void pickEpisode(ep, idx)}
                          >
                            <span className="tv-episode__num">
                              {ru ? `Серия ${e}` : `Episode ${e}`}
                              {seasons.length > 1 ? <small>{ru ? `сезон ${s}` : `season ${s}`}</small> : null}
                            </span>
                            <span className="tv-episode__title">{ep.title || `${s} × ${e}`}</span>
                            {requested && !current && <span className="tv-episode__now tv-episode__now--requested"><Tv size={13} aria-hidden="true" /> {ru ? "Запрошено на ТВ" : "Requested on TV"}</span>}
                            {current && <span className="tv-episode__now"><Play size={12} fill="currentColor" strokeWidth={0} aria-hidden="true" /> {ru ? "Сейчас" : "Now"}</span>}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </section>
          )}

          <div className="tv-pad__transport">
            <button
              type="button"
              id={id("SeekBack")}
              data-cast="seek-back"
              className="tv-key"
              onClick={() => void nudge(-10)}
              disabled={!canSeek}
              aria-label={ru ? "Назад на 10 секунд" : "Back 10 seconds"}
              title={ru ? "Назад на 10 секунд" : "Back 10 seconds"}
            >
              <RotateCcw size={28} strokeWidth={1.9} aria-hidden="true" />
              <span className="tv-key__hint">10 {ru ? "с" : "s"}</span>
            </button>
            <button
              type="button"
              id={id("PlayBtn")}
              data-cast="playpause"
              className="tv-key tv-key--main"
              onClick={() => void togglePlayback()}
              disabled={!online || busy}
              aria-label={primaryLabel}
              aria-pressed={effectivePlaying}
              title={primaryLabel}
            >
              {pendingAction === "play" || pendingAction === "pause" || pendingAction === "cast" || pendingAction === "episode" ? (
                <Loader2 size={38} className="cast-spin" aria-hidden="true" />
              ) : effectivePlaying ? (
                <Pause size={44} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              ) : (
                <Play size={44} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              id={id("SeekForward")}
              data-cast="seek-forward"
              className="tv-key"
              onClick={() => void nudge(10)}
              disabled={!canSeek}
              aria-label={ru ? "Вперёд на 10 секунд" : "Forward 10 seconds"}
              title={ru ? "Вперёд на 10 секунд" : "Forward 10 seconds"}
            >
              <RotateCw size={28} strokeWidth={1.9} aria-hidden="true" />
              <span className="tv-key__hint">10 {ru ? "с" : "s"}</span>
            </button>
          </div>

          <div className="tv-volume" role="group" aria-label={ru ? "Громкость телевизора" : "TV volume"}>
            <button
              type="button"
              id={id("MuteBtn")}
              data-cast="mute"
              className={`tv-key tv-volume__mute${effectiveMuted ? " is-on" : ""}`}
              onClick={() => void toggleMute()}
              disabled={!canControl}
              aria-label={effectiveMuted ? (ru ? "Включить звук на ТВ" : "Unmute TV") : ru ? "Выключить звук на ТВ" : "Mute TV"}
              aria-pressed={effectiveMuted}
              title={effectiveMuted ? (ru ? "Включить звук" : "Unmute") : ru ? "Выключить звук" : "Mute"}
            >
              {effectiveMuted || shownVol <= 0.001 ? <VolumeX size={24} aria-hidden="true" /> : shownVol < 0.5 ? <Volume1 size={24} aria-hidden="true" /> : <Volume2 size={24} aria-hidden="true" />}
            </button>
            <button
              type="button"
              id={id("VolDown")}
              data-cast="volume-down"
              className="tv-key tv-volume__step"
              onClick={() => void stepVolume(-0.1)}
              disabled={!canControl}
              aria-label={ru ? "Тише на 10%" : "Volume down 10%"}
            ><Minus size={24} strokeWidth={2.2} aria-hidden="true" /></button>
            <div className={`tv-volume__bar${effectiveMuted ? " is-muted" : ""}`}>
              <input
              id={id("Volume")}
              data-cast="volume"
              className="tv-volume__input"
              type="range"
              min={0}
              max={100}
              step={1}
              value={Math.round(shownVol * 100)}
              disabled={!canControl}
              aria-label={ru ? "Громкость телевизора" : "TV volume"}
              aria-valuetext={`${effectiveMuted ? 0 : Math.round(shownVol * 100)}%`}
              style={{ ["--tv-vol-pct" as string]: `${Math.round(shownVol * 100)}%` }}
              onChange={(e) => {
                const v = Number(e.target.value) / 100;
                volDragRef.current = v;
                setVolDragState(v);
              }}
              onPointerUp={() => void commitVolume()}
              onPointerCancel={() => void commitVolume()}
              onBlur={() => { if (volDragRef.current != null) void commitVolume(); }}
              onKeyUp={(e) => {
                if (/^(Arrow|Home|End|Page)/.test(e.key)) void commitVolume();
              }}
            />
              <span className="tv-volume__value" aria-hidden="true">{effectiveMuted ? 0 : Math.round(shownVol * 100)}%</span>
            </div>
            <button
              type="button"
              id={id("VolUp")}
              data-cast="volume-up"
              className="tv-key tv-volume__step"
              onClick={() => void stepVolume(0.1)}
              disabled={!canControl}
              aria-label={ru ? "Громче на 10%" : "Volume up 10%"}
            ><Plus size={24} strokeWidth={2.2} aria-hidden="true" /></button>
          </div>

          <div className="tv-pad__actions">
            <button
              type="button"
              id={id("StopBtn")}
              data-cast="stop"
              className="btn btn--lg"
              onClick={() => void stopPlayback()}
              disabled={busy || !(hasSession || status !== "idle")}
            >
              {pendingAction === "stop" ? <Loader2 size={18} className="cast-spin" aria-hidden="true" /> : <Square size={15} fill="currentColor" strokeWidth={0} aria-hidden="true" />}
              <span>{ru ? "Остановить" : "Stop"}</span>
            </button>
            <button
              type="button"
              id={id("ReleaseBtn")}
              data-cast="release"
              className="btn btn--lg btn--quiet"
              onClick={() => void releaseTv()}
              disabled={busy}
            >
              {pendingAction === "release" ? <Loader2 size={18} className="cast-spin" aria-hidden="true" /> : <Unplug size={18} aria-hidden="true" />}
              <span>{ru ? "Отключить ТВ" : "Disconnect TV"}</span>
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}

function draggingLabel(dragPos: number | null, ru: boolean): string {
  if (dragPos == null) return "";
  return ru ? "Отпустите, чтобы перемотать" : "Release to seek";
}

function pendingTvLooksQueued(queuedTitle?: string | null): boolean {
  return Boolean(queuedTitle && queuedTitle.trim());
}

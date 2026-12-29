// KADR · Android/TV cast: состояние хаба /api/cast (телевизоры, привязка,
// отправка load, пульт, опрос). Один экземпляр на приложение (хук в App).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  castAutoClaim,
  castClaimCode,
  castClaimReceiver,
  castClearRequest,
  castCommand,
  castForget,
  castLoad,
  castRelease,
  castStatus,
  isCloudCastMode,
  setCloudCastMode,
  type CastCommandInput,
  type CastLoad,
  type CastReceiver,
  type CastStatusResponse,
} from "./cast";

const LEGACY_ACTIVE_KEY = "kadr.cast.active";
const CLOUD_ACTIVE_KEY = "kadr.cast.active.cloud";
const LOADS_KEY = "kadr.cast.loads.v1";
const FAST_POLL_MS = 700;
const SLOW_POLL_MS = 7000;
const CLAIM_HOLD_MS = 4000;

/** One-tap LAN pairing result. `unavailable` means the server has no auto-claim
 *  endpoint (or the receiver disappeared) — fall back to the 6-digit code. */
export type CastAutoClaimResult = CastActionResult & { unavailable?: boolean };
export type CastActionResult = { ok: boolean; error?: string; receiver?: CastReceiver; status?: number };
export type CastCommandResult = { ok: boolean; delivered?: boolean; error?: string; status?: number };

function activeKey(cloud: boolean): string {
  return cloud ? CLOUD_ACTIVE_KEY : LEGACY_ACTIVE_KEY;
}

function readActive(cloud: boolean): string {
  try {
    return window.localStorage.getItem(activeKey(cloud)) || "";
  } catch {
    return "";
  }
}

function readLoads(): Record<string, CastLoad> {
  try {
    const raw = window.sessionStorage.getItem(LOADS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, CastLoad> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, CastLoad>)) {
      if (id && value && value.item && value.stream && Array.isArray(value.stream.sources)) out[id] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeLoads(loads: Record<string, CastLoad>): void {
  try {
    window.sessionStorage.setItem(LOADS_KEY, JSON.stringify(loads));
  } catch {
    /* sessionStorage may be unavailable or full */
  }
}

export function useTvCast() {
  const [loaded, setLoaded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [gateway, setGateway] = useState(false);
  // «Облако KADR» (Cloudflare relay, /api/cloud/*) vs LAN-хаб (/api/cast/*).
  const [cloud, setCloudState] = useState<boolean>(() => isCloudCastMode());
  const [receivers, setReceivers] = useState<CastReceiver[]>([]);
  const [activeId, setActiveIdState] = useState<string>(() => readActive(isCloudCastMode()));
  const [armed, setArmedState] = useState(false);
  const [layerOpen, setLayerOpen] = useState(false);
  const [pollError, setPollError] = useState("");
  // Последний load, отправленный на каждый ТВ: из него пульт знает список серий
  // и умеет отправлять команду `episode` с season/episode/index. Живёт в памяти
  // вкладки (sessionStorage), чтобы пережить переход «фильм → ТВ» и перезагрузку.
  const [loads, setLoads] = useState<Record<string, CastLoad>>(() => readLoads());
  const [autoClaimingId, setAutoClaimingId] = useState("");
  const [autoClaimError, setAutoClaimError] = useState("");
  const [autoUnavailable, setAutoUnavailable] = useState(false);

  const cloudRef = useRef(cloud);
  cloudRef.current = cloud;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const armedRef = useRef(armed);
  armedRef.current = armed;
  const layerOpenRef = useRef(layerOpen);
  layerOpenRef.current = layerOpen;
  const receiversRef = useRef(receivers);
  receiversRef.current = receivers;
  const linkedRef = useRef(false);
  const aliveRef = useRef(true);
  const inFlightRef = useRef(false);
  const rerunRef = useRef(false);
  const holdUntilRef = useRef(0);
  const refreshRef = useRef<() => Promise<CastStatusResponse | null>>(async () => null);
  const autoWantedRef = useRef(false);
  const autoBusyRef = useRef(false);
  const autoAttemptedRef = useRef<Set<string>>(new Set());
  const autoUnavailableRef = useRef(false);
  const autoClaimLocksRef = useRef<Map<string, Promise<CastAutoClaimResult>>>(new Map());
  const commandLocksRef = useRef<Map<string, Promise<CastCommandResult>>>(new Map());
  const autoWantedTimerRef = useRef(0);
  // Receivers that the user explicitly released/forgot in this session: automatic
  // pairing must never immediately re-claim them (only a fresh explicit tap on
  // «Подключить» / requestAutoClaim may look at them again).
  const autoReleasedRef = useRef<Set<string>>(new Set());
  // Receiver ids that currently have a command in flight. Used to avoid clearing
  // the optimistic hold while another command is still pending.
  const activeCommandsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const setActiveId = useCallback((id: string) => {
    activeIdRef.current = id;
    setActiveIdState(id);
    try {
      const key = activeKey(cloudRef.current);
      if (id) window.localStorage.setItem(key, id);
      else window.localStorage.removeItem(key);
    } catch {
      /* localStorage may be unavailable */
    }
  }, []);

  const applyReceiver = useCallback((info: CastReceiver) => {
    if (!info || !info.id) return;
    setReceivers((prev) => {
      const index = prev.findIndex((r) => r.id === info.id);
      if (index < 0) return [info, ...prev];
      const next = prev.slice();
      next[index] = { ...prev[index], ...info };
      return next;
    });
  }, []);

  const rememberLoad = useCallback((receiverId: string, load: CastLoad) => {
    setLoads((prev) => {
      const next: Record<string, CastLoad> = { [receiverId]: load };
      // Keep only a few recent receivers so sessionStorage never grows unbounded.
      for (const [id, value] of Object.entries(prev)) {
        if (id === receiverId) continue;
        if (Object.keys(next).length >= 6) break;
        next[id] = value;
      }
      writeLoads(next);
      return next;
    });
  }, []);

  const dropLoad = useCallback((receiverId: string) => {
    setLoads((prev) => {
      if (!(receiverId in prev)) return prev;
      const next = { ...prev };
      delete next[receiverId];
      writeLoads(next);
      return next;
    });
  }, []);

  /** Pair with the TV the user just tapped / opened. Safe to call manually: it
   *  bypasses the automatic once-per-receiver guard, but still shares an
   *  in-flight request with an automatic attempt. */
  const autoClaim = useCallback(async (receiverId: string): Promise<CastAutoClaimResult> => {
    if (!receiverId) return { ok: false, error: "unknown receiver" };
    if (cloudRef.current) return { ok: false, error: "auto_claim_requires_lan", unavailable: true };
    const existing = autoClaimLocksRef.current.get(receiverId);
    if (existing) return existing;
    setAutoClaimingId(receiverId);
    setAutoClaimError("");
    const job = (async (): Promise<CastAutoClaimResult> => {
      const res = await castAutoClaim(receiverId);
      if (res.ok && res.data?.receiver) {
        const receiver = res.data.receiver;
        autoUnavailableRef.current = false;
        autoWantedRef.current = false;
        autoReleasedRef.current.delete(receiverId);
        if (aliveRef.current) {
          setAutoUnavailable(false);
          setAutoClaimError("");
        }
        holdUntilRef.current = Date.now() + CLAIM_HOLD_MS;
        // Tapping «Подключить» makes this phone the TV remote right away.
        armedRef.current = true;
        setArmedState(true);
        applyReceiver(receiver);
        setActiveId(receiver.id);
        linkedRef.current = true;
        void refreshRef.current?.();
        return { ok: true, receiver };
      }
      const unavailable = res.status === 404 || res.status === 405 || res.status === 501;
      if (unavailable) {
        autoUnavailableRef.current = true;
        if (aliveRef.current) setAutoUnavailable(true);
      }
      const error = res.error || `http_${res.status}`;
      if (aliveRef.current) setAutoClaimError(error);
      return { ok: false, error, status: res.status, unavailable };
    })();
    autoClaimLocksRef.current.set(receiverId, job);
    try {
      return await job;
    } finally {
      autoClaimLocksRef.current.delete(receiverId);
      if (aliveRef.current) setAutoClaimingId((cur) => (cur === receiverId ? "" : cur));
    }
  }, [applyReceiver, setActiveId]);

  /** Automatic LAN pairing: only when exactly one unclaimed TV is online and NO
   *  TV is linked/selected. Never runs for cloud (cloud needs an explicit code).
   *  Every candidate is tried at most once automatically; manual taps retry. */
  const maybeAutoClaim = useCallback(() => {
    if (!autoWantedRef.current || cloudRef.current || autoBusyRef.current) return;
    if (autoUnavailableRef.current || linkedRef.current || activeIdRef.current) return;
    const candidates = receiversRef.current.filter(
      (r) => r.online === true && r.mine !== true && r.claimed === false && !autoReleasedRef.current.has(r.id),
    );
    if (candidates.length !== 1) return;
    const candidate = candidates[0];
    if (!candidate.id || autoAttemptedRef.current.has(candidate.id)) return;
    autoAttemptedRef.current.add(candidate.id);
    // One automatic attempt per user action (open TV tab / switch output / open sheet).
    autoWantedRef.current = false;
    if (autoWantedTimerRef.current) {
      window.clearTimeout(autoWantedTimerRef.current);
      autoWantedTimerRef.current = 0;
    }
    autoBusyRef.current = true;
    void autoClaim(candidate.id).finally(() => {
      autoBusyRef.current = false;
      // A new, different TV may have appeared while the first attempt ran.
      maybeAutoClaim();
    });
  }, [autoClaim]);

  /** Call when the TV tab / pairing sheet is opened or output is switched to TV. */
  const requestAutoClaim = useCallback(() => {
    autoWantedRef.current = true;
    if (autoWantedTimerRef.current) window.clearTimeout(autoWantedTimerRef.current);
    // Don't leave auto-pairing armed forever if no TV shows up right away.
    autoWantedTimerRef.current = window.setTimeout(() => {
      autoWantedRef.current = false;
      autoWantedTimerRef.current = 0;
    }, 15000);
    maybeAutoClaim();
    void refreshRef.current?.();
  }, [maybeAutoClaim]);

  const cancelAutoClaim = useCallback(() => {
    autoWantedRef.current = false;
    if (autoWantedTimerRef.current) {
      window.clearTimeout(autoWantedTimerRef.current);
      autoWantedTimerRef.current = 0;
    }
  }, []);

  /** Explicit user gesture only: allow auto-pairing again and forget the
   *  "recently released" blacklist so a TV the user just unlinked can be
   *  picked up again when they deliberately reopen the TV tab / press Connect. */
  const requestAutoClaimFresh = useCallback(() => {
    autoReleasedRef.current.clear();
    autoAttemptedRef.current.clear();
    requestAutoClaim();
  }, [requestAutoClaim]);

  const refresh = useCallback(async (): Promise<CastStatusResponse | null> => {
    if (inFlightRef.current) {
      rerunRef.current = true;
      return null;
    }
    inFlightRef.current = true;
    try {
      const res = await castStatus();
      if (!aliveRef.current) return null;
      if (res.ok && res.data) {
        const data = res.data as CastStatusResponse;
        setLoaded(true);
        setEnabled(Boolean(data.enabled));
        setGateway(Boolean(data.gateway));
        const list = Array.isArray(data.receivers) ? data.receivers : [];
        receiversRef.current = list;
        setReceivers(list);
        setPollError("");
        const id = activeIdRef.current;
        if (id && Date.now() >= holdUntilRef.current) {
          const mine = list.find((r) => r.id === id);
          if (!mine || !mine.mine || !mine.claimed) {
            setActiveId("");
            armedRef.current = false;
            setArmedState(false);
          }
        } else if (!id) {
          // A phone paired straight from the TV code (legacy /remote page) already
          // owns the TV when the app opens: link it without another tap.
          const owned = list.filter((r) => r.claimed && r.mine);
          if (owned.length === 1) setActiveId(owned[0].id);
        }
        const resolvedId = activeIdRef.current;
        const activeNow = resolvedId ? list.find((r) => r.id === resolvedId) : undefined;
        linkedRef.current = Boolean(activeNow && activeNow.mine && activeNow.claimed);
        maybeAutoClaim();
        return data;
      }
      setLoaded(true);
      if (res.status === 503 || res.status === 404 || res.status === 403) {
        setEnabled(false);
      }
      setPollError(res.error || `http_${res.status}`);
      return null;
    } finally {
      inFlightRef.current = false;
      if (rerunRef.current) {
        rerunRef.current = false;
        window.setTimeout(() => void refresh(), 60);
      }
    }
  }, [maybeAutoClaim, setActiveId]);
  refreshRef.current = refresh;

  // Опрос: часто, пока открыт слой, идёт ТВ-сессия или есть привязанный ТВ
  // (живая позиция пульта); редко — когда ТВ не выбран.
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    const tick = async () => {
      const data = await refresh();
      if (stopped) return;
      const fast =
        layerOpenRef.current ||
        Boolean(activeIdRef.current) ||
        Boolean(data && !data.enabled);
      timer = window.setTimeout(tick, fast ? FAST_POLL_MS : SLOW_POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [refresh]);

  /** Переключить «На ТВ» между LAN-хабом и облачным relay (Cloudflare). */
  const setCloudMode = useCallback(
    (on: boolean) => {
      if (cloudRef.current === on) return;
      setCloudCastMode(on);
      cloudRef.current = on;
      setCloudState(on);
      // LAN and cloud receivers live in different hubs: forget the active link.
      setReceivers([]);
      receiversRef.current = [];
      setActiveId("");
      linkedRef.current = false;
      armedRef.current = false;
      setArmedState(false);
      holdUntilRef.current = 0;
      setPollError("");
      setAutoClaimError("");
      setAutoUnavailable(false);
      autoUnavailableRef.current = false;
      autoAttemptedRef.current.clear();
      autoWantedRef.current = false;
      void refresh();
    },
    [refresh, setActiveId],
  );

  const openLayer = useCallback(() => {
    layerOpenRef.current = true;
    setLayerOpen(true);
    void refresh();
  }, [refresh]);

  const closeLayer = useCallback(() => {
    layerOpenRef.current = false;
    setLayerOpen(false);
  }, []);

  const arm = useCallback(
    (receiverId?: string) => {
      if (receiverId) setActiveId(receiverId);
      holdUntilRef.current = Date.now() + CLAIM_HOLD_MS;
      armedRef.current = true;
      setArmedState(true);
      layerOpenRef.current = true;
      setLayerOpen(true);
    },
    [setActiveId],
  );

  const disarm = useCallback(() => {
    armedRef.current = false;
    setArmedState(false);
    layerOpenRef.current = false;
    setLayerOpen(false);
  }, []);

  const select = useCallback(
    (id: string) => {
      if (activeIdRef.current !== id) {
        armedRef.current = false;
        setArmedState(false);
      }
      setActiveId(id);
      void refresh();
    },
    [refresh, setActiveId],
  );

  const claimByCode = useCallback(
    async (code: string): Promise<CastActionResult> => {
      const res = await castClaimCode(code);
      if (res.ok && res.data?.receiver) {
        const receiver = res.data.receiver;
        autoWantedRef.current = false;
        autoReleasedRef.current.clear();
        holdUntilRef.current = Date.now() + CLAIM_HOLD_MS;
        // Claimed from the phone UI: the phone becomes the TV remote right away.
        armedRef.current = true;
        setArmedState(true);
        applyReceiver(receiver);
        setActiveId(receiver.id);
        linkedRef.current = true;
        return { ok: true, receiver };
      }
      return { ok: false, error: res.error, status: res.status };
    },
    [applyReceiver, setActiveId],
  );

  const claimReceiver = useCallback(
    async (id: string, code: string): Promise<CastActionResult> => {
      const res = await castClaimReceiver(id, code);
      if (res.ok && res.data?.receiver) {
        const receiver = res.data.receiver;
        autoWantedRef.current = false;
        autoReleasedRef.current.clear();
        holdUntilRef.current = Date.now() + CLAIM_HOLD_MS;
        armedRef.current = true;
        setArmedState(true);
        applyReceiver(receiver);
        setActiveId(receiver.id);
        linkedRef.current = true;
        return { ok: true, receiver };
      }
      return { ok: false, error: res.error, status: res.status };
    },
    [applyReceiver, setActiveId],
  );

  const loadFor = useCallback(
    async (receiverId: string, load: CastLoad): Promise<CastCommandResult> => {
      const res = await castLoad(receiverId, load);
      if (res.ok) {
        rememberLoad(receiverId, load);
        // Оптимистично показываем «сейчас на ТВ» до ответа опроса.
        setReceivers((prev) =>
          prev.map((r) =>
            r.id === receiverId
              ? {
                  ...r,
                  now: {
                    title: load.item.title,
                    subtitle: load.item.subtitle ?? null,
                    title_id: load.item.title_id ?? null,
                    kind: load.item.kind ?? null,
                    year: load.item.year ?? null,
                    season: load.item.season ?? null,
                    episode: load.item.episode ?? null,
                    quality: load.stream.quality ?? null,
                    provider: load.stream.provider ?? null,
                    stream_kind: load.stream.kind ?? null,
                    source_label: load.source_label ?? null,
                    primary_url: load.stream.sources[0]?.url ?? null,
                    episodes_count: load.episodes?.length ?? 0,
                  },
                  pending_request: null,
                  state: {
                    ...r.state,
                    status: "loading",
                    position: 0,
                    duration: 0,
                    playing: false,
                    error: null,
                    audio_tracks: [],
                    audio_index: -1,
                  },
                }
              : r,
          ),
        );
        void refresh();
        return { ok: true, delivered: res.data?.delivered };
      }
      return { ok: false, error: res.error };
    },
    [refresh, rememberLoad],
  );

  const command = useCallback(async (input: CastCommandInput, receiverId?: string): Promise<CastCommandResult> => {
    const id = receiverId || activeIdRef.current;
    if (!id) return { ok: false, error: "unknown receiver" };
    // Deduplicate identical in-flight commands (double tap / duplicate effects)
    // BEFORE touching any optimistic state: a duplicate tap must be a no-op.
    const key = `${id}|${JSON.stringify(input)}`;
    const existing = commandLocksRef.current.get(key);
    if (existing) return existing;
    // Reflect the state right away (700ms polling would otherwise make the
    // remote feel laggy). The pending hold is short and polling confirms it.
    let lastOptimistic: Record<string, unknown> = {};
    const patchActiveState = (patch: Record<string, unknown>) => {
      const now = Date.now();
      activeCommandsRef.current.add(id);
      holdUntilRef.current = Math.max(holdUntilRef.current, now + 900);
      setReceivers((prev) =>
        prev.map((r) => {
          if (r.id !== id) return r;
          // Remember the pre-patch values once, so a rejected command restores
          // exactly what the TV reported before our optimistic overlay.
          const before = r.state as unknown as Record<string, unknown> | undefined;
          for (const field of Object.keys(patch)) {
            if (!(field in lastOptimistic)) lastOptimistic[field] = before ? before[field] : undefined;
          }
          return { ...r, state: { ...r.state, ...patch } as CastReceiver["state"] };
        }),
      );
    };
    if (input.command === "pause") patchActiveState({ status: "paused", playing: false });
    else if (input.command === "play" || input.command === "toggle") patchActiveState({ status: "playing", playing: true });
    else if (input.command === "seek" && typeof input.position === "number") patchActiveState({ position: input.position });
    else if (input.command === "volume" && typeof input.volume === "number") patchActiveState({ volume: input.volume });
    else if (input.command === "mute" && typeof input.muted === "boolean") patchActiveState({ muted: input.muted });
    else if (input.command === "audio" && typeof input.index === "number") patchActiveState({ audio_index: input.index });
    // Roll back the optimistic patch if the hub rejected the command, otherwise
    // the remote would keep showing a state the TV never entered.
    const clearPatch = () => {
      setReceivers((prev) =>
        prev.map((r) => {
          if (r.id !== id || !r.state) return r;
          const reverted: Record<string, unknown> = { ...r.state };
          for (const [field, value] of Object.entries(lastOptimistic)) {
            if (value === undefined) delete reverted[field];
            else reverted[field] = value;
          }
          return { ...r, state: reverted as CastReceiver["state"] };
        }),
      );
    };
    let resOk = false;
    const job = (async (): Promise<CastCommandResult> => {
      const res = await castCommand(id, input);
      resOk = res.ok;
      // Optimistic status only sticks when the hub accepted the command; if it
      // was rejected (offline/403) polling restores the real device state.
      if (!res.ok) {
        if (Object.keys(lastOptimistic).length > 0) clearPatch();
      }
      if (res.ok) return { ok: true, delivered: res.data?.delivered };
      return { ok: false, error: res.error, status: res.status } as CastCommandResult;
    })();
    commandLocksRef.current.set(key, job);
    activeCommandsRef.current.add(id);
    try {
      return await job;
    } finally {
      commandLocksRef.current.delete(key);
      // Only drop the optimistic hold when no other command for this receiver
      // is still in flight; a failed command must not cancel a newer hold.
      let stillActive = false;
      for (const k of commandLocksRef.current.keys()) {
        if (k.startsWith(`${id}|`)) { stillActive = true; break; }
      }
      if (!stillActive) {
        activeCommandsRef.current.delete(id);
        if (!resOk) holdUntilRef.current = 0;
      }
    }
  }, []);

  const clearPending = useCallback(async () => {
    const id = activeIdRef.current;
    if (!id) return;
    setReceivers((prev) => prev.map((r) => (r.id === id ? { ...r, pending_request: null } : r)));
    await castClearRequest(id);
  }, []);

  const stop = useCallback(async (): Promise<CastCommandResult> => {
    const id = activeIdRef.current;
    let result: CastCommandResult = { ok: true };
    if (id) {
      const res = await castCommand(id, { command: "stop" });
      result = res.ok ? { ok: true, delivered: res.data?.delivered } : { ok: false, error: res.error, status: res.status };
      // Only a stop acknowledged by the hub ends the session. On a rejected
      // command (TV offline / not owner) the film is still loaded on the TV —
      // keep `now`, the episode list and the remote controls intact.
      // Also never apply an optimistic idle over a newer session started while
      // the request was in flight.
      if (res.ok) {
        holdUntilRef.current = 0;
        dropLoad(id);
        // Optimistic idle state: keep the link (and this remote) alive, only the
        // playback session ends. Polling confirms the cleared `now`.
        setReceivers((prev) =>
          prev.map((r) =>
            r.id === id
              ? {
                  ...r,
                  now: null,
                  pending_request: null,
                  state: {
                    ...r.state,
                    status: "idle",
                    position: 0,
                    duration: 0,
                    playing: false,
                    error: null,
                    audio_tracks: [],
                    audio_index: -1,
                  },
                }
              : r,
          ),
        );
      }
    }
    void refresh();
    return result;
  }, [dropLoad, refresh]);

  const release = useCallback(
    async (receiverId?: string): Promise<CastActionResult> => {
      const id = receiverId || activeIdRef.current;
      if (!id) return { ok: false, error: "unknown receiver" };
      const res = await castRelease(id);
      if (res.ok) {
        // Explicit user disconnect: never let an armed auto-claim (or a late
        // poll) re-attach this phone to the TV the user just released.
        autoReleasedRef.current.add(id);
        autoWantedRef.current = false;
        if (autoWantedTimerRef.current) {
          window.clearTimeout(autoWantedTimerRef.current);
          autoWantedTimerRef.current = 0;
        }
        dropLoad(id);
        if (res.data?.receiver) applyReceiver(res.data.receiver);
        if (activeIdRef.current === id) {
          setActiveId("");
          armedRef.current = false;
          setArmedState(false);
          linkedRef.current = false;
        }
        void refresh();
        return { ok: true, receiver: res.data?.receiver };
      }
      return { ok: false, error: res.error, status: res.status };
    },
    [applyReceiver, dropLoad, refresh, setActiveId],
  );

  const forget = useCallback(
    async (receiverId: string): Promise<CastActionResult> => {
      const res = await castForget(receiverId);
      if (res.ok) {
        autoReleasedRef.current.add(receiverId);
        autoWantedRef.current = false;
        if (autoWantedTimerRef.current) {
          window.clearTimeout(autoWantedTimerRef.current);
          autoWantedTimerRef.current = 0;
        }
        dropLoad(receiverId);
        setReceivers((prev) => prev.filter((r) => r.id !== receiverId));
        if (activeIdRef.current === receiverId) {
          setActiveId("");
          armedRef.current = false;
          setArmedState(false);
          linkedRef.current = false;
        }
        void refresh();
        return { ok: true };
      }
      return { ok: false, error: res.error, status: res.status };
    },
    [dropLoad, refresh, setActiveId],
  );

  const activeReceiver = useMemo(
    () => receivers.find((r) => r.id === activeId) || null,
    [receivers, activeId],
  );
  const linked = Boolean(activeReceiver && activeReceiver.mine && activeReceiver.claimed);
  linkedRef.current = linked;
  const pendingRequest = linked ? activeReceiver?.pending_request || null : null;
  const activeLoad = useMemo(() => {
    if (!activeId || !activeReceiver || !activeReceiver.now) return null;
    const load = loads[activeId];
    if (!load) return null;
    const now = activeReceiver.now;
    if (now.title && load.item.title && now.title !== load.item.title) return null;
    if (now.title_id && load.item.title_id && now.title_id !== load.item.title_id) return null;
    return load;
  }, [activeId, activeReceiver, loads]);

  return {
    loaded,
    enabled,
    gateway,
    cloud,
    setCloudMode,
    receivers,
    activeId,
    activeReceiver,
    linked,
    load: activeLoad,
    armed,
    layerOpen,
    pendingRequest,
    pollError,
    autoClaimingId,
    autoClaimError,
    autoUnavailable,
    autoClaim,
    requestAutoClaim,
    requestAutoClaimFresh,
    cancelAutoClaim,
    refresh,
    openLayer,
    closeLayer,
    arm,
    disarm,
    select,
    claimByCode,
    claimReceiver,
    loadFor,
    command,
    clearPending,
    stop,
    release,
    forget,
  };
}

export type TvCastController = ReturnType<typeof useTvCast>;

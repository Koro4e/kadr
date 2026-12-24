import { useEffect, useRef, useState } from "react";

/* ──────────────────────────────────────────────────────────────────────────────
   LAN remote (task-37): host-side types + thin API layer.
   The LAN surface itself lives on another port and is served by the backend
   (report-lan.md). Everything here talks to the loopback API only.
   ────────────────────────────────────────────────────────────────────────────── */

export type RemoteDevice = {
  id: string;
  name: string;
  created_at?: string | null;
  last_seen?: string | null;
  expires_at?: string | null;
};

export type RemotePairing = { active: boolean; expires_in: number };

export type RemoteStatus = {
  enabled: boolean;
  port: number | null;
  pair_url: string | null;
  lan_url?: boolean;
  max_devices?: number;
  pairing: RemotePairing | null;
  devices: RemoteDevice[];
  latest_seq?: number;
  player_active?: boolean;
  has_state?: boolean;
};

export type RemotePairingStart = {
  code: string;
  expires_in: number;
  pair_url: string | null;
  lan_url?: boolean;
  remaining_slots?: number;
  error?: string;
};

export type RemoteAction =
  | "play" | "pause" | "toggle" | "seek" | "seek_by" | "next" | "prev" | "stop"
  | "nav_up" | "nav_down" | "nav_left" | "nav_right" | "nav_ok" | "nav_back" | "nav_home"
  | "nav_menu" | "vol_up" | "vol_down" | "mute" | "subtitles" | "fullscreen" | "text";
export type RemoteCommand = {
  seq: number;
  action: RemoteAction;
  position?: number;
  delta?: number;
  device_name?: string;
};

type CommandsPayload = { items?: RemoteCommand[]; latest_seq?: number; total?: number };

export type RemoteStatePayload = {
  title: string | null;
  subtitle: string | null;
  playing: boolean;
  position: number;
  duration: number;
};

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<{ status: number; data: T | null }> {
  try {
    const response = await fetch(url, init);
    const data = (await response.json().catch(() => null)) as T | null;
    return { status: response.status, data };
  } catch {
    return { status: 0, data: null };
  }
}

export function remoteStatus(signal?: AbortSignal) {
  return jsonRequest<RemoteStatus>("/api/remote/status", { signal, headers: { Accept: "application/json" } }).then((r) => r.data);
}

export function remoteStartPairing(signal?: AbortSignal) {
  return jsonRequest<RemotePairingStart>("/api/remote/pairing/start", { method: "POST", signal, headers: { "Content-Type": "application/json" }, body: "{}" });
}

export function remoteRevokeDevice(id: string) {
  return jsonRequest<{ ok?: boolean; revoked?: unknown }>(`/api/remote/devices/${encodeURIComponent(id)}/revoke`, { method: "POST" });
}

export function remoteRevokeAll() {
  return jsonRequest<{ ok?: boolean; revoked?: number }>("/api/remote/devices/revoke-all", { method: "POST" });
}

/** Normalise free text for the remote protocol: no control characters, ≤200 chars, empty → null. */
export function remoteText(value: string | null | undefined): string | null {
  if (!value) return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  return clean || null;
}

export function remoteStateBody(payload: RemoteStatePayload): RemoteStatePayload {
  const duration = Number.isFinite(payload.duration) ? Math.max(0, Math.min(604800, payload.duration)) : 0;
  let position = Number.isFinite(payload.position) ? Math.max(0, payload.position) : 0;
  if (duration > 0) position = Math.min(position, duration);
  return {
    title: remoteText(payload.title),
    subtitle: remoteText(payload.subtitle),
    playing: Boolean(payload.playing),
    position: Math.round(position * 100) / 100,
    duration: Math.round(duration * 100) / 100,
  };
}

/**
 * Time of the last state POST, shared by every bridge instance. The server answers 429
 * for anything faster than 4 Hz (250 ms window), and React StrictMode mounts effects
 * twice in development — the module-level guard makes the second pass a no-op instead
 * of a burst the server would reject.
 */
let lastStatePostAt = 0;
const STATE_MIN_GAP_MS = 300;

export function postRemoteState(payload: RemoteStatePayload, opts?: { keepalive?: boolean; force?: boolean }) {
  const now = Date.now();
  if (!opts?.force && now - lastStatePostAt < STATE_MIN_GAP_MS) return Promise.resolve(undefined);
  lastStatePostAt = now;
  return fetch("/api/remote/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(remoteStateBody(payload)),
    keepalive: Boolean(opts?.keepalive),
  }).catch(() => undefined);
}

export function clearRemoteState(opts?: { beacon?: boolean }) {
  if (opts?.beacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    try {
      if (navigator.sendBeacon("/api/remote/state/clear")) return;
    } catch {
      /* fall through to fetch keepalive */
    }
  }
  try {
    void fetch("/api/remote/state/clear", { method: "POST", keepalive: true }).catch(() => {});
  } catch {}
}

/** Whether the backend reports a LAN surface. Polled sparingly; refreshed when the remote card opens. */
export function useRemoteEnabled(): [boolean, (value: boolean) => void] {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let alive = true;
    const probe = () => {
      void remoteStatus().then((s) => {
        if (alive && s && typeof s.enabled === "boolean") setEnabled(s.enabled);
      });
    };
    probe();
    const timer = window.setInterval(probe, 15000);
    const onVisible = () => {
      if (document.visibilityState === "visible") probe();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return [enabled, setEnabled];
}

export type BridgeActions = {
  play: () => void;
  pause: () => void;
  /** Flip play/pause through the player's own toggle (handles «ended → replay from 0», play failures). */
  toggle: () => void;
  seekTo: (seconds: number) => void;
  step: (seconds: number) => void;
  next: () => void;
  prev: () => void;
  stop: () => void;
};

/**
 * Player bridge for the LAN remote.
 *   • Commands: one long-poll chain (`after=last&timeout_ms=20000`), started from the
 *     server's current `latest_seq` (wait=false) so commands queued before the player
 *     opened are never replayed. `last` follows `latest_seq` on every answer, so a
 *     backend restart (seq back to 0) self-heals. Network errors just retry.
 *   • State: published on every meaningful change (play/pause/seek/episode switch) and
 *     at most once a second while playing. The server rate-limits to 4 Hz; a 429 is
 *     swallowed. Clearing the state happens on leaving the player / page hide.
 * The hook is called unconditionally by App (before any early return).
 */
export function useLanRemoteBridge(enabled: boolean, playing: boolean, actions: BridgeActions, getState: () => RemoteStatePayload | null): void {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const getStateRef = useRef(getState);
  getStateRef.current = getState;

  // Commands: long-poll chain (only while a video is on screen and the remote is enabled).
  useEffect(() => {
    if (!enabled || !playing) return;
    const controller = new AbortController();
    let alive = true;
    let timer = 0;
    let last = -1;
    const loop = async () => {
      if (!alive) return;
      try {
        if (last < 0) {
          // Prime: learn the current head without waiting and discard anything older.
          const head = await jsonRequest<CommandsPayload>("/api/remote/commands?after=0&wait=false", { signal: controller.signal });
          if (!alive) return;
          last = Number.isFinite(head.data?.latest_seq) ? Number(head.data!.latest_seq) : 0;
        } else {
          const r = await fetch(`/api/remote/commands?after=${last}&wait=true&timeout_ms=20000`, {
            signal: controller.signal,
            headers: { Accept: "application/json" },
          });
          if (!alive) return;
          if (r.ok) {
            const data = (await r.json().catch(() => null)) as CommandsPayload | null;
            const latest = Number.isFinite(data?.latest_seq) ? Number(data!.latest_seq) : last;
            const items = Array.isArray(data?.items) ? data!.items : [];
            // Server restarted (seq reset) or simply nothing new: follow the head, apply what is newer.
            for (const c of items) {
              if (!c || typeof c.seq !== "number" || c.seq <= last) continue;
              const a = actionsRef.current;
              switch (c.action) {
                case "play": a.play(); break;
                case "pause": a.pause(); break;
                case "toggle": a.toggle(); break;
                case "seek": if (Number.isFinite(c.position)) a.seekTo(Number(c.position)); break;
                case "seek_by": if (Number.isFinite(c.delta)) a.step(Number(c.delta)); break;
                case "next": a.next(); break;
                case "prev": a.prev(); break;
                case "stop": a.stop(); break;
                case "nav_menu":
                case "mute":
                case "vol_up":
                case "vol_down":
                case "subtitles":
                case "fullscreen":
                case "text":
                  break; // player: обрабатывает useV9RemoteNav (window-событие)
                case "nav_up":
                case "nav_down":
                case "nav_left":
                case "nav_right":
                case "nav_ok":
                case "nav_back":
                case "nav_home":
                case "nav_menu":
                case "vol_up":
                case "vol_down":
                case "mute":
                case "subtitles":
                case "fullscreen":
                case "text":
                  break; // v9: навигацию/текст ведёт useV9RemoteNav (работает и вне плеера)
                default: break;
              }
              last = Math.max(last, c.seq);
            }
            if (latest < last) last = latest;
            else if (items.length === 0) last = latest;
          } else if (r.status === 503 || r.status === 404) {
            // Remote was switched off under us: back off quietly.
            await new Promise((res) => window.setTimeout(res, 5000));
          }
        }
      } catch {
        if (controller.signal.aborted || !alive) return;
        await new Promise((res) => window.setTimeout(res, 1500));
      }
      if (alive) timer = window.setTimeout(loop, 0);
    };
    void loop();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [enabled, playing]);

  // State: push on changes (immediately + after a short settle) and once a second while playing.
  // Keying on primitives avoids a request per timeupdate. `epoch` re-arms on every player open.
  const [epoch, setEpoch] = useState(0);
  const wasPlayingRef = useRef(false);
  useEffect(() => {
    // Bump only on the transition into the player, so StrictMode's double mount does not
    // produce a second effect run and a second POST.
    if (playing && !wasPlayingRef.current) setEpoch((n) => n + 1);
    wasPlayingRef.current = playing;
  }, [playing]);

  useEffect(() => {
    if (!enabled || !playing) return;
    let alive = true;
    let lastBody = "";
    let lastAt = 0;
    let inFlight = false;
    const push = () => {
      if (!alive || inFlight) return;
      const state = getStateRef.current();
      if (!state) return;
      const body = remoteStateBody(state);
      const key = JSON.stringify(body);
      const now = Date.now();
      // ≤4 Hz hard limit (server answers 429 beyond 250 ms window); normal pace is ≥1000 ms.
      if (key === lastBody && now - lastAt < 1000) return;
      if (now - lastAt < 300) return;
      if (now - lastStatePostAt < STATE_MIN_GAP_MS) return;
      inFlight = true;
      lastBody = key;
      lastAt = now;
      void postRemoteState(body).then((res) => {
        if (res && res.status === 429) lastAt = Date.now();
      }).finally(() => {
        inFlight = false;
      });
    };
    // Immediate first state for this player open, then once a second (covers position drift).
    push();
    const timer = window.setInterval(push, 1000);
    const onVisible = () => {
      if (document.visibilityState === "visible") push();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled, playing, epoch]);

  // Clear when leaving the player and when the page goes away (tab close / reload / bfcache).
  useEffect(() => {
    if (!enabled) return;
    const onHide = () => {
      if (playing) clearRemoteState({ beacon: true });
    };
    const onPageShow = (e: PageTransitionEvent) => {
      if (e.persisted && playing) setEpoch((n) => n + 1);
    };
    window.addEventListener("pagehide", onHide);
    window.addEventListener("beforeunload", onHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("beforeunload", onHide);
      window.removeEventListener("pageshow", onPageShow);
      if (playing) clearRemoteState();
    };
  }, [enabled, playing]);
}

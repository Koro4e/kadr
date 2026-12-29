import { useSyncExternalStore } from "react";

/** Output target: play in-app or send the stream to a paired TV. */
export type OutputMode = "device" | "tv";
export type ThemePref = "system" | "dark" | "light";

export type V2Prefs = {
  theme: ThemePref;
  output: OutputMode;
};

const KEY = "kadr.v2.prefs";
const DEFAULTS: V2Prefs = { theme: "system", output: "device" };
const listeners = new Set<() => void>();
let current: V2Prefs | null = null;

export function readPrefs(): V2Prefs {
  if (current) return current;
  let parsed: Partial<V2Prefs> = {};
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw) parsed = JSON.parse(raw) as Partial<V2Prefs>;
  } catch {
    parsed = {};
  }
  current = {
    theme: parsed.theme === "dark" || parsed.theme === "light" || parsed.theme === "system" ? parsed.theme : DEFAULTS.theme,
    output: parsed.output === "tv" ? "tv" : "device",
  };
  return current;
}

export function writePrefs(patch: Partial<V2Prefs>): void {
  const next = { ...readPrefs(), ...patch };
  current = next;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage may be unavailable in private mode */
  }
  applyTheme(next.theme);
  listeners.forEach((cb) => cb());
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function getSnapshot(): V2Prefs {
  return readPrefs();
}

export function usePrefs(): V2Prefs {
  return useSyncExternalStore(subscribe, getSnapshot, () => DEFAULTS);
}

export function setOutputMode(mode: OutputMode): void {
  writePrefs({ output: mode });
}

export function setThemePref(theme: ThemePref): void {
  writePrefs({ theme });
}

export function resolvedTheme(pref: ThemePref = readPrefs().theme): "dark" | "light" {
  if (pref !== "system") return pref;
  try {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function applyTheme(pref: ThemePref = readPrefs().theme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = resolvedTheme(pref);
}

let systemWatching = false;
export function initTheme(): void {
  applyTheme();
  if (systemWatching) return;
  systemWatching = true;
  try {
    window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
      if (readPrefs().theme === "system") applyTheme("system");
    });
  } catch {
    /* older WebViews */
  }
}

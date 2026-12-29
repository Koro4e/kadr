import { useEffect, useState } from "react";

export type NativeServerInfo = {
  platform: string;
  localMode: boolean;
  gatewayUrl: string | null;
  tvUrl: string | null;
  tvIpUrl?: string | null;
  mdnsAliasUrl?: string | null;
  mdns?: boolean;
  serverUrl: string | null;
};

/** True for an mDNS `.local` address (kadr.local, koro4e.local, …). */
export function isDotLocalUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "").endsWith(".local");
  } catch {
    return /\.local(?::\d+)?(?:\/|$)/i.test(url);
  }
}

/**
 * Picks the first usable TV URL. Direct numeric-IP URLs win; mDNS `.local`
 * aliases are never returned as the working address because the TV, phone or
 * router may not resolve them.
 */
export function pickTvUrl(...candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    const value = typeof candidate === "string" ? candidate.trim() : "";
    if (value && !isDotLocalUrl(value)) return value;
  }
  return null;
}

type KadrNativeBridge = {
  getServerInfo?: () => string;
  openServerSettings?: () => void;
};

declare global {
  interface Window {
    KadrNative?: KadrNativeBridge;
  }
}

/** Exact server info from the Android host. Returns null in a regular browser. */
export function readNativeServerInfo(): NativeServerInfo | null {
  if (typeof window === "undefined") return null;
  const bridge = window.KadrNative;
  if (!bridge || typeof bridge.getServerInfo !== "function") return null;
  try {
    const raw = bridge.getServerInfo();
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const data = parsed as Partial<NativeServerInfo>;
    return {
      platform: typeof data.platform === "string" ? data.platform : "android",
      localMode: Boolean(data.localMode),
      gatewayUrl: typeof data.gatewayUrl === "string" && data.gatewayUrl ? data.gatewayUrl : null,
      tvUrl: typeof data.tvUrl === "string" && data.tvUrl ? data.tvUrl : null,
      tvIpUrl: typeof data.tvIpUrl === "string" && data.tvIpUrl ? data.tvIpUrl : null,
      mdnsAliasUrl: typeof data.mdnsAliasUrl === "string" && data.mdnsAliasUrl ? data.mdnsAliasUrl : null,
      mdns: Boolean(data.mdns),
      serverUrl: typeof data.serverUrl === "string" && data.serverUrl ? data.serverUrl : null,
    };
  } catch {
    return null;
  }
}

/** Polls the native bridge while the Android host is starting/changing server mode. */
export function useNativeServerInfo(refreshMs = 1500): NativeServerInfo | null {
  const [info, setInfo] = useState<NativeServerInfo | null>(() => readNativeServerInfo());

  useEffect(() => {
    const refresh = () => {
      const next = readNativeServerInfo();
      setInfo((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    refresh();
    const timer = window.setInterval(refresh, refreshMs);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refreshMs]);

  return info;
}

/** Opens the native KADR server setup (mode, gateway, port, TMDB, server URL). */
export function openNativeServerSettings(): boolean {
  const bridge = typeof window !== "undefined" ? window.KadrNative : undefined;
  if (!bridge || typeof bridge.openServerSettings !== "function") return false;
  try {
    bridge.openServerSettings();
    return true;
  } catch {
    return false;
  }
}

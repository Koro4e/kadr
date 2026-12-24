import { useEffect, useState } from "react";
import type { TitleMediaInfo } from "./TrailerModal";

const cache = new Map<string, TitleMediaInfo>();
const EMPTY: TitleMediaInfo = { available: false, trailer: null, videos: [], images: { backdrops: [], posters: [] }, cast: [] };

/**
 * Loads `GET /api/titles/{id}/media` (TMDB videos/images/cast ids, cached in
 * memory for 10 min). Never throws: an unavailable answer simply means no
 * trailer button and no gallery, so the detail page behaves as before.
 */
export function useTitleMedia(titleId?: string | null): TitleMediaInfo {
  const [media, setMedia] = useState<TitleMediaInfo>(() => (titleId ? cache.get(titleId) ?? EMPTY : EMPTY));
  useEffect(() => {
    if (!titleId) {
      setMedia(EMPTY);
      return;
    }
    const cached = cache.get(titleId);
    if (cached) {
      setMedia(cached);
      return;
    }
    let alive = true;
    setMedia(EMPTY);
    fetch(`/api/titles/${encodeURIComponent(titleId)}/media`)
      .then((r) => (r.ok ? (r.json() as Promise<TitleMediaInfo>) : Promise.reject(new Error(String(r.status)))))
      .then((data) => {
        if (!alive || !data || typeof data !== "object") return;
        cache.set(titleId, data);
        setMedia(data);
      })
      .catch(() => {
        // Network hiccup: stay silent and uncached; the next open retries.
      });
    return () => {
      alive = false;
    };
  }, [titleId]);
  return media;
}

/** Backdrops worth showing as stills (deduplicated, https only). */
export function usableBackdrops(media: TitleMediaInfo, heroBackdrop?: string | null): string[] {
  const list = Array.isArray(media.images?.backdrops) ? media.images!.backdrops! : [];
  const seen = new Set<string>();
  // The hero already shows backdrop[0] in the header; stills start from it too
  // (the gallery is the place to see it large), but dedupe identical URLs.
  void heroBackdrop;
  return list.filter((url) => typeof url === "string" && url.startsWith("https://") && !seen.has(url) && seen.add(url));
}

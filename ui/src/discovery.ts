import { useEffect, useState } from "react";
import type { ApiTitle } from "./data";

export const DISCOVER_SECTIONS = [
  "trending",
  "movies",
  "series",
  "top_rated_movies",
  "top_rated_series",
] as const;

export type DiscoverSection = (typeof DISCOVER_SECTIONS)[number];

type ApiListResponse = {
  available?: unknown;
  items?: unknown;
  provider?: unknown;
  reason?: unknown;
};

const isText = (value: unknown): boolean =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

export function validTitle(value: unknown): value is ApiTitle {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    (item.kind === "movie" || item.kind === "series") &&
    isText(item.title)
  );
}

async function getList(
  url: string,
  signal?: AbortSignal,
): Promise<{ available: boolean; items: ApiTitle[] }> {
  try {
    const response = await fetch(url, {
      signal,
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return { available: false, items: [] };
    const data = (await response.json().catch(() => null)) as ApiListResponse | null;
    if (!data || typeof data !== "object") return { available: false, items: [] };
    const items = Array.isArray(data.items) ? data.items.filter(validTitle) : [];
    if (data.available === false) return { available: false, items: [] };
    return { available: true, items };
  } catch {
    return { available: false, items: [] };
  }
}

export function uniqueById(lists: ApiTitle[][]): ApiTitle[] {
  const seen = new Set<string>();
  const out: ApiTitle[] = [];
  for (const list of lists) {
    for (const item of list) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

function interleave(lists: ApiTitle[][]): ApiTitle[] {
  const queues = lists.map((list) => [...list]);
  const out: ApiTitle[] = [];
  const seen = new Set<string>();
  let added = true;
  while (added) {
    added = false;
    for (const queue of queues) {
      while (queue.length) {
        const next = queue.shift()!;
        if (seen.has(next.id)) continue;
        seen.add(next.id);
        out.push(next);
        added = true;
        break;
      }
    }
  }
  return out;
}

export type DiscoveryState = {
  loading: boolean;
  available: boolean;
  trending: ApiTitle[];
  movies: ApiTitle[];
  series: ApiTitle[];
  topRated: ApiTitle[];
  topMovies: ApiTitle[];
  topSeries: ApiTitle[];
};

export function useDiscovery(): DiscoveryState {
  const [state, setState] = useState<DiscoveryState>({
    loading: true,
    available: false,
    trending: [],
    movies: [],
    series: [],
    topRated: [],
    topMovies: [],
    topSeries: [],
  });

  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    const url = (section: DiscoverSection) => `/api/discover?section=${section}&limit=20`;
    void Promise.all([
      getList(url("trending"), controller.signal),
      getList(url("movies"), controller.signal),
      getList(url("series"), controller.signal),
      getList(url("top_rated_movies"), controller.signal),
      getList(url("top_rated_series"), controller.signal),
    ]).then(([trending, movies, series, topMovies, topSeries]) => {
      if (!alive) return;
      const topRated = interleave([
        [...topMovies.items].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0)),
        [...topSeries.items].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0)),
      ]);
      setState({
        loading: false,
        available:
          trending.items.length +
            movies.items.length +
            series.items.length +
            topMovies.items.length +
            topSeries.items.length >
          0,
        trending: uniqueById([trending.items]),
        movies: movies.items,
        series: series.items,
        topRated,
        topMovies: topMovies.items,
        topSeries: [...topSeries.items].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0)),
      });
    });
    return () => {
      alive = false;
      controller.abort();
    };
  }, []);

  return state;
}

export type RecommendationsState = {
  status: "idle" | "loading" | "ready" | "unavailable";
  items: ApiTitle[];
};

export function useRecommendations(
  titleId: string | null,
  refreshToken: number,
): RecommendationsState {
  const [state, setState] = useState<RecommendationsState>({ status: "idle", items: [] });

  useEffect(() => {
    if (!titleId) {
      setState({ status: "idle", items: [] });
      return;
    }
    const controller = new AbortController();
    let alive = true;
    setState((old) => ({ status: "loading", items: old.items }));
    void getList(
      `/api/titles/${encodeURIComponent(titleId)}/recommendations?limit=12`,
      controller.signal,
    ).then((result) => {
      if (!alive) return;
      setState(
        result.items.length
          ? { status: "ready", items: result.items }
          : { status: "unavailable", items: [] },
      );
    });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [titleId, refreshToken]);

  return state;
}

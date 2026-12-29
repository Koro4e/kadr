import { useEffect, useRef, useState } from "react";

/** Кандидат из TMDB-поиска (ещё не в каталоге). */
export type V9RemoteHit = {
  kind: "movie" | "tv";
  tmdb_id: number;
  title: string;
  original_title?: string;
  year?: number | null;
  poster?: string | null;
  overview?: string | null;
};

export type V9LocalHit = {
  source: "local";
  /** индекс в films[] */
  index: number;
  id: string;
  title: string;
  original?: string;
  original_title?: string;
  kind: "movie" | "series";
  year?: string;
  rating?: number | null;
  poster?: string | null;
  genres?: string[];
  synopsis?: string;
  overview?: string;
};

export type V9SearchHit = V9LocalHit | ({ source: "tmdb" } & V9RemoteHit);

const norm = (s: string) =>
  (s || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export function localScore(hit: V9LocalHit, q: string): number {
  const nq = norm(q);
  if (!nq) return 0;
  const t = norm(hit.title);
  const o = norm(hit.original || "");
  if (t === nq) return 100;
  if (t.startsWith(nq)) return 88;
  if (t.includes(nq)) return 76;
  if (o === nq) return 72;
  if (o.startsWith(nq)) return 64;
  if (o.includes(nq)) return 56;
  // по словам: «тяжкие» должно находить «Во все тяжкие».
  // Для нескольких слов не даём одному короткому совпадению («во» → «Воскрешение»)
  // затаскивать в выдачу десятки посторонних тайтлов: учитываем только целые слова
  // и префиксы от 3 символов, а полноту совпадения — весом.
  const words = nq.split(" ").filter(Boolean);
  const tw = t.split(" ");
  const ow = o.split(" ");
  let hitW = 0;
  let exactW = 0;
  for (const w of words) {
    if (tw.includes(w) || ow.includes(w)) {
      hitW++;
      exactW++;
    } else if (w.length >= 3 && (tw.some((x) => x.startsWith(w)) || ow.some((x) => x.startsWith(w)))) {
      hitW++;
    }
  }
  if (hitW > 0) return 24 + (hitW / words.length) * 20 + (exactW / words.length) * 8;
  // префиксы жанров (драма → драма) — только для каталога, слабый вес
  if ((hit.genres || []).some((g) => norm(g).startsWith(nq))) return 12;
  return 0;
}

/**
 * Двухступенчатый поиск:
 *   1) мгновенно — локальный каталог (уже загруженные films[]), с релевантностью;
 *   2) через 170 мс — TMDB (discover/search), чтобы находить фильмы, которых
 *      ещё нет в каталоге; их можно открыть сразу, как «удалённую» карточку.
 * Повторные запросы в течение 5 минут берутся из памяти (без сети и задержки).
 */
const SEARCH_CACHE_TTL = 5 * 60 * 1000;
const searchCache = new Map<string, { items: ({ source: "tmdb" } & V9RemoteHit)[]; available: boolean; at: number }>();
function cacheSearch(key: string, value: { items: ({ source: "tmdb" } & V9RemoteHit)[]; available: boolean }) {
  searchCache.set(key, { ...value, at: Date.now() });
  if (searchCache.size > 80) {
    let oldestKey: string | null = null;
    let oldest = Infinity;
    for (const [k, v] of searchCache) if (v.at < oldest) { oldest = v.at; oldestKey = k; }
    if (oldestKey != null) searchCache.delete(oldestKey);
  }
}

export function useV9Search(
  q: string,
  local: V9LocalHit[],
  lang: "ru" | "en" = "ru",
): { hits: V9SearchHit[]; remoteBusy: boolean; remoteAvailable: boolean } {
  const [remote, setRemote] = useState<({ source: "tmdb" } & V9RemoteHit)[]>([]);
  const [busy, setBusy] = useState(false);
  const [available, setAvailable] = useState(true);
  const ctrl = useRef<AbortController | null>(null);

  useEffect(() => {
    const query = q.trim();
    if (ctrl.current) ctrl.current.abort();
    if (query.length < 2) {
      setRemote([]);
      setBusy(false);
      return;
    }
    const cacheKey = lang + ":" + query.toLowerCase();
    const cached = searchCache.get(cacheKey);
    if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL) {
      setRemote(cached.items);
      setAvailable(cached.available);
      setBusy(false);
      return;
    }
    // Не показываем чужие (от прошлого запроса) онлайн-результаты, пока грузится новый:
    // локальные совпадения уже на экране, TMDB добавится через ~120 мс + сеть.
    setRemote([]);
    setBusy(true);
    const c = new AbortController();
    ctrl.current = c;
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/discover/search?q=${encodeURIComponent(query)}&limit=25&language=${lang}`,
          { signal: c.signal, cache: "no-store", headers: { Accept: "application/json" } },
        );
        if (!res.ok) throw new Error("http " + res.status);
        const data = (await res.json()) as { available?: boolean; items?: V9RemoteHit[] };
        if (c.signal.aborted) return;
        const available = data.available !== false;
        setAvailable(available);
        const seen = new Set<string>();
        const items: ({ source: "tmdb" } & V9RemoteHit)[] = [];
        for (const it of data.items || []) {
          if (!it || typeof it.tmdb_id !== "number") continue;
          const key = it.kind + ":" + it.tmdb_id;
          if (seen.has(key)) continue;
          seen.add(key);
          items.push({ ...it, source: "tmdb" });
        }
        cacheSearch(cacheKey, { items, available });
        setRemote(items);
      } catch {
        if (!c.signal.aborted) {
          setAvailable(false);
          setRemote([]);
        }
      } finally {
        if (!c.signal.aborted) setBusy(false);
      }
    }, 120);
    return () => {
      window.clearTimeout(timer);
      c.abort();
    };
  }, [q, lang]);

  const query = q.trim();
  const localHits = query ? local.filter((h) => localScore(h, query) > 0).sort((a, b) => localScore(b, query) - localScore(a, query)) : [];
  // удалённые, которых нет в каталоге — убираем дубли по названию+году с локальными
  const localKeys = new Set<string>();
  for (const h of localHits) {
    const y = h.year || "";
    for (const name of [h.title, h.original, h.original_title]) {
      const n = norm(name || "");
      if (n) localKeys.add(n + "|" + y);
    }
  }
  const remoteHits = remote.filter((r) => {
    const y = r.year || "";
    const names = [r.title, r.original_title].map((name) => norm(name || "")).filter(Boolean);
    return !names.some((name) => localKeys.has(name + "|" + y));
  });
  return { hits: [...localHits, ...remoteHits], remoteBusy: busy, remoteAvailable: available };
}

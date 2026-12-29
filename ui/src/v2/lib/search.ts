import { useEffect, useRef, useState } from "react";
import type { ApiTitle, Lang } from "../../data";
import { displayTitle } from "../../data";
import { ratingOf } from "../../model";

/* ── normalisation ────────────────────────────────────────── */

/** Lowercase, strip accents/ё, fold punctuation — the same form for index and query. */
export function normalizeSearchText(value: string): string {
  return (value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function pushNormalized(list: string[], value: string | null | undefined): void {
  const normalized = normalizeSearchText(value || "");
  if (normalized && !list.includes(normalized)) list.push(normalized);
}

/* ── local catalogue index ────────────────────────────────── */

type LocalSearchDoc = {
  title: ApiTitle;
  /** Localised titles in both languages + the original title. */
  names: string[];
  /** Directors and cast — one full name per entry. */
  people: string[];
  genres: string[];
  year: string;
  rating: number;
};

export type LocalSearchIndex = {
  docs: LocalSearchDoc[];
  lang: Lang;
};

function buildLocalDoc(title: ApiTitle, lang: Lang): LocalSearchDoc {
  const names: string[] = [];
  pushNormalized(names, title.title?.ru);
  pushNormalized(names, title.title?.en);
  pushNormalized(names, title.original_title);
  pushNormalized(names, displayTitle(title, lang));

  const people: string[] = [];
  for (const director of title.directors ?? []) pushNormalized(people, director?.name);
  for (const person of title.cast ?? []) pushNormalized(people, person?.name);

  const genres: string[] = [];
  for (const genre of title.genres ?? []) {
    pushNormalized(genres, genre?.name?.ru);
    pushNormalized(genres, genre?.name?.en);
  }

  return {
    title,
    names,
    people,
    genres,
    year: title.year != null ? String(title.year) : "",
    rating: ratingOf(title) ?? 0,
  };
}

/** Build the searchable documents once per catalogue/language change. */
export function createLocalSearchIndex(catalog: ApiTitle[], lang: Lang): LocalSearchIndex {
  return {
    lang,
    docs: catalog.map((title) => buildLocalDoc(title, lang)),
  };
}

function editDistanceAtMost(a: string, b: string, max: number): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > max) return false;
  const row = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) row[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + cost);
      diagonal = above;
    }
  }
  return row[b.length] <= max;
}

/**
 * How well one query token matches a phrase (title / person / genre).
 * 1 = exact word, 0.82 = prefix, 0.55 = substring, 0.58/0.42 = typo.
 */
function tokenInPhrases(token: string, phrases: string[]): number {
  let best = 0;
  for (const phrase of phrases) {
    if (phrase === token) return 1;
    if (phrase.startsWith(token)) best = Math.max(best, 0.88);
    for (const word of phrase.split(" ")) {
      if (word === token) return 1;
      if (word.startsWith(token)) {
        best = Math.max(best, 0.82);
        continue;
      }
      if (token.length >= 4 && token.length < word.length && word.includes(token)) {
        best = Math.max(best, 0.55);
        continue;
      }
      if (token.length >= 4 && word.length >= 4) {
        const max = token.length >= 7 && word.length >= 7 ? 2 : 1;
        if (editDistanceAtMost(token, word, max)) best = Math.max(best, max === 1 ? 0.58 : 0.42);
      }
    }
  }
  return best;
}

function scoreDoc(doc: LocalSearchDoc, normalizedQuery: string, tokens: string[]): number {
  /* An exact / prefix / substring hit on a whole title outranks any token combo. */
  let wholeName = 0;
  for (const name of doc.names) {
    if (name === normalizedQuery) wholeName = Math.max(wholeName, 1000);
    else if (name.startsWith(normalizedQuery)) wholeName = Math.max(wholeName, 760);
    else if (normalizedQuery.length >= 3 && name.includes(normalizedQuery)) wholeName = Math.max(wholeName, 560);
  }

  let total = 0;
  for (const token of tokens) {
    let best = 0;

    const inNames = tokenInPhrases(token, doc.names);
    if (inNames > 0) best = Math.max(best, 300 * inNames);
    const inPeople = tokenInPhrases(token, doc.people);
    if (inPeople > 0) best = Math.max(best, 175 * inPeople);
    const inGenres = tokenInPhrases(token, doc.genres);
    if (inGenres > 0) best = Math.max(best, 120 * inGenres);

    if (/^\d{3,4}$/.test(token) && doc.year) {
      if (doc.year === token) best = Math.max(best, 240);
      else if (doc.year.startsWith(token)) best = Math.max(best, 130);
    }

    // Synopsis text is deliberately not searched: a single word from a description
    // ("дома" in «Орудия») used to pull unrelated films into the results.
    if (best <= 0) {
      // A whole-title substring may span a word boundary ("один дом" etc.).
      if (wholeName > 0) return wholeName;
      return 0;
    }
    total += best;
  }

  const tokenAverage = tokens.length ? total / tokens.length : 0;
  return Math.max(wholeName, tokenAverage) + wholeName * 0.25;
}

/** Instant, synchronous search over the full loaded catalogue. */
export function searchLocalIndex(index: LocalSearchIndex, query: string): ApiTitle[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return [];
  const tokens = normalizedQuery.split(" ").filter(Boolean);
  const hits: { title: ApiTitle; score: number; rating: number }[] = [];
  for (const doc of index.docs) {
    const score = scoreDoc(doc, normalizedQuery, tokens);
    if (score > 0) hits.push({ title: doc.title, score, rating: doc.rating });
  }
  hits.sort(
    (a, b) =>
      b.score - a.score ||
      b.rating - a.rating ||
      (b.title.year ?? 0) - (a.title.year ?? 0) ||
      displayTitle(a.title, index.lang).localeCompare(displayTitle(b.title, index.lang), "ru"),
  );
  return hits.map((hit) => hit.title);
}

/* ── TMDB online search ───────────────────────────────────── */

export type RemoteSearchHit = {
  kind: "movie" | "tv";
  tmdb_id: number;
  title: string;
  original_title?: string | null;
  year?: number | null;
  poster?: string | null;
  overview?: string | null;
};

export type RemoteSearchState = {
  hits: RemoteSearchHit[];
  busy: boolean;
  available: boolean;
  truncated: boolean;
};

const EMPTY_HITS: RemoteSearchHit[] = [];
const REMOTE_TTL_MS = 5 * 60 * 1000;
const REMOTE_CACHE_MAX = 80;

type RemoteCacheEntry = {
  items: RemoteSearchHit[];
  available: boolean;
  truncated: boolean;
  at: number;
};

const remoteCache = new Map<string, RemoteCacheEntry>();

function readRemoteCache(key: string): RemoteCacheEntry | null {
  const entry = remoteCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at >= REMOTE_TTL_MS) {
    remoteCache.delete(key);
    return null;
  }
  return entry;
}

function writeRemoteCache(key: string, entry: RemoteCacheEntry): void {
  remoteCache.set(key, entry);
  while (remoteCache.size > REMOTE_CACHE_MAX) {
    const oldest = remoteCache.keys().next().value as string | undefined;
    if (!oldest) break;
    remoteCache.delete(oldest);
  }
}

function sanitizeRemoteHits(raw: unknown): RemoteSearchHit[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: RemoteSearchHit[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const hit = item as Partial<RemoteSearchHit>;
    if (hit.kind !== "movie" && hit.kind !== "tv") continue;
    if (typeof hit.tmdb_id !== "number" || !Number.isFinite(hit.tmdb_id)) continue;
    const title = typeof hit.title === "string" ? hit.title.trim() : "";
    if (!title) continue;
    const key = `${hit.kind}:${hit.tmdb_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: hit.kind,
      tmdb_id: hit.tmdb_id,
      title,
      original_title: typeof hit.original_title === "string" ? hit.original_title : null,
      year: typeof hit.year === "number" && Number.isFinite(hit.year) ? hit.year : null,
      poster: typeof hit.poster === "string" ? hit.poster : null,
      overview: typeof hit.overview === "string" ? hit.overview : null,
    });
  }
  return out;
}

export function remoteHitToApiTitle(hit: RemoteSearchHit, lang: Lang): ApiTitle {
  const shown = (hit.title || hit.original_title || "").trim() || `TMDB #${hit.tmdb_id}`;
  const original = (hit.original_title || "").trim();
  const alternate = original && original !== shown ? original : shown;
  const isTv = hit.kind === "tv";
  return {
    id: `tmdb:${isTv ? "tv" : "movie"}:${hit.tmdb_id}`,
    kind: isTv ? "series" : "movie",
    title: lang === "ru" ? { ru: shown, en: alternate } : { en: shown, ru: alternate },
    original_title: original || null,
    year: hit.year ?? null,
    rating: null,
    genres: [],
    synopsis: hit.overview ? { ru: hit.overview, en: hit.overview } : null,
    poster_url: hit.poster || null,
    artwork: hit.poster ? { poster: hit.poster } : undefined,
  };
}

/* Remember remote hits so their detail/player pages can render even before (or without) a detail fetch. */
const rememberedTitles = new Map<string, ApiTitle>();

function rememberRemoteTitles(titles: ApiTitle[]): void {
  for (const title of titles) {
    rememberedTitles.delete(title.id);
    rememberedTitles.set(title.id, title);
  }
  while (rememberedTitles.size > 200) {
    const oldest = rememberedTitles.keys().next().value as string | undefined;
    if (!oldest) break;
    rememberedTitles.delete(oldest);
  }
}

export function getRememberedTitle(id: string): ApiTitle | undefined {
  return rememberedTitles.get(id);
}

type RemoteHookState = {
  key: string;
  hits: RemoteSearchHit[];
  busy: boolean;
  available: boolean;
  truncated: boolean;
};

/**
 * Online TMDB lookup with no artificial delay: each keystroke replaces the
 * previous request (abort + sequence guard), and the last 80 successful
 * answers stay cached in memory for five minutes.
 */
export function useRemoteSearch(query: string, lang: Lang): RemoteSearchState {
  const clean = query.replace(/\s+/g, " ").trim();
  const key = clean ? `${lang}:${clean.toLowerCase()}` : "";
  const [state, setState] = useState<RemoteHookState>({
    key: "",
    hits: EMPTY_HITS,
    busy: false,
    available: true,
    truncated: false,
  });
  const seq = useRef(0);

  useEffect(() => {
    const id = ++seq.current;
    if (!clean) {
      setState({ key: "", hits: EMPTY_HITS, busy: false, available: true, truncated: false });
      return;
    }

    const cached = readRemoteCache(key);
    if (cached) {
      rememberRemoteTitles(cached.items.map((hit) => remoteHitToApiTitle(hit, lang)));
      setState({
        key,
        hits: cached.items,
        busy: false,
        available: cached.available,
        truncated: cached.truncated,
      });
      return;
    }

    setState((prev) => ({ key, hits: EMPTY_HITS, busy: true, available: prev.available, truncated: false }));
    const ctrl = new AbortController();
    const url = `/api/discover/search?q=${encodeURIComponent(clean.slice(0, 100))}&limit=25&language=${lang}`;

    fetch(url, { signal: ctrl.signal, cache: "no-store", headers: { Accept: "application/json" } })
      .then(async (res) => {
        if (!res.ok) throw new Error(`http ${res.status}`);
        return (await res.json()) as { available?: boolean; items?: unknown; truncated?: boolean };
      })
      .then((data) => {
        if (ctrl.signal.aborted || seq.current !== id) return;
        const available = data?.available !== false;
        const items = available ? sanitizeRemoteHits(data?.items) : EMPTY_HITS;
        const truncated = Boolean(data?.truncated);
        if (available) writeRemoteCache(key, { items, available, truncated, at: Date.now() });
        rememberRemoteTitles(items.map((hit) => remoteHitToApiTitle(hit, lang)));
        setState({ key, hits: items, busy: false, available, truncated });
      })
      .catch(() => {
        if (ctrl.signal.aborted || seq.current !== id) return;
        setState({ key, hits: EMPTY_HITS, busy: false, available: false, truncated: false });
      });

    return () => ctrl.abort();
  }, [clean, key, lang]);

  if (!clean) return { hits: EMPTY_HITS, busy: false, available: state.available, truncated: false };
  if (state.key !== key) return { hits: EMPTY_HITS, busy: true, available: state.available, truncated: false };
  return { hits: state.hits, busy: state.busy, available: state.available, truncated: state.truncated };
}

export type RemoteResult = {
  key: string;
  title: ApiTitle;
};

function titleNames(title: ApiTitle): string[] {
  const names: string[] = [];
  pushNormalized(names, title.title?.ru);
  pushNormalized(names, title.title?.en);
  pushNormalized(names, title.original_title);
  return names;
}

/** Remove TMDB hits already present in the local results (by title + year). */
export function mergeRemoteHits(localTitles: ApiTitle[], remoteHits: RemoteSearchHit[], lang: Lang): RemoteResult[] {
  const byNameYear = new Set<string>();
  const byNameOnly = new Set<string>();
  const anyName = new Set<string>();
  for (const local of localTitles) {
    const year = local.year != null ? String(local.year) : "";
    for (const name of titleNames(local)) {
      byNameYear.add(`${name}|${year}`);
      anyName.add(name);
      if (!year) byNameOnly.add(name);
    }
  }

  const out: RemoteResult[] = [];
  for (const hit of remoteHits) {
    const year = hit.year != null ? String(hit.year) : "";
    const names = [normalizeSearchText(hit.title), normalizeSearchText(hit.original_title || "")].filter(Boolean);
    const duplicate = names.some(
      (name) =>
        byNameYear.has(`${name}|${year}`) ||
        (year !== "" && byNameYear.has(`${name}|`)) ||
        byNameOnly.has(name) ||
        (year === "" && anyName.has(name)),
    );
    if (duplicate) continue;
    out.push({
      key: `tmdb:${hit.kind}:${hit.tmdb_id}`,
      title: remoteHitToApiTitle(hit, lang),
    });
  }
  return out;
}

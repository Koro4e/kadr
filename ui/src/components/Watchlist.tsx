/* KADR · F1 (task-60): «Смотреть позже» + личные «Смотрел / Оценка 1–10».
 *
 * The API helpers here are the single source of truth for the wire format of
 * /api/watchlist and /api/ratings (see crates/sc-cli/src/watchlist_api.rs):
 *   GET    /api/watchlist           → { items: WatchlistItem[], total }
 *   PUT    /api/watchlist/{id}      → 200 { ok, entry, in_watchlist }
 *   DELETE /api/watchlist/{id}      → 200 { ok, removed, in_watchlist }
 *   GET    /api/ratings             → { items: PersonalRating[], total }
 *   PUT    /api/ratings/{id}        → 200 { ok, rating, watched, updated_at }
 *   DELETE /api/ratings/{id}        → 200 { ok, removed }
 *
 * This module is UI-agnostic (no React) so App.tsx can keep its own state in
 * one place; WatchlistUi.tsx holds the visible controls. */

export type WatchlistEntry = {
  title_id: string;
  added_at: string;
};

export type PersonalRating = {
  title_id: string;
  /** 1..10 or null (not rated). Never the TMDB score — that lives on the title. */
  rating: number | null;
  /** Manual «Смотрел» flag; playback progress never sets or clears it. */
  watched: boolean;
  updated_at: string;
};

export type WatchlistApiItem = WatchlistEntry & {
  title?: Record<string, unknown> | null;
};

/** Small abortable JSON fetch: resolves to parsed body; throws Error(message) on !ok. */
export async function watchlistFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body != null;
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: hasBody ? { "Content-Type": "application/json", ...(init?.headers || {}) } : init?.headers,
    });
  } catch {
    throw new Error("Сервер KADR недоступен");
  }
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    const error = new Error(data.error || `HTTP ${response.status}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return data as T;
}

export const personalPath = (titleId: string) => `/api/titles/${encodeURIComponent(titleId)}`;

/** Sends the full desired state of a title to the store (PUT is idempotent). */
export async function apiSetWatchlist(titleId: string, inList: boolean): Promise<{ added_at?: string; removed?: boolean }> {
  const url = `/api/watchlist/${encodeURIComponent(titleId)}`;
  if (inList) {
    const res = await watchlistFetch<{ ok: boolean; entry?: WatchlistEntry; added_at?: string }>(url, { method: "PUT" });
    return { added_at: res.entry?.added_at ?? res.added_at };
  }
  const res = await watchlistFetch<{ ok: boolean; removed?: boolean }>(url, { method: "DELETE" });
  return { removed: res.removed };
}

export async function apiPutRating(
  titleId: string,
  patch: { rating?: number | null; watched?: boolean },
): Promise<PersonalRating> {
  const res = await watchlistFetch<{ ok: boolean; title_id: string; rating: number | null; watched: boolean; updated_at: string }>(
    `/api/ratings/${encodeURIComponent(titleId)}`,
    { method: "PUT", body: JSON.stringify(patch) },
  );
  return { title_id: res.title_id ?? titleId, rating: res.rating ?? null, watched: Boolean(res.watched), updated_at: res.updated_at ?? "" };
}

export async function apiDeleteRating(titleId: string): Promise<{ removed: boolean }> {
  const res = await watchlistFetch<{ ok: boolean; removed?: boolean }>(`/api/ratings/${encodeURIComponent(titleId)}`, { method: "DELETE" });
  return { removed: Boolean(res.removed) };
}

/** GET /api/watchlist → bare entries. Tolerates both item shapes ({title_id, added_at} or {entry:{...}}). */
export async function fetchWatchlist(): Promise<WatchlistEntry[]> {
  type RawItem = Partial<WatchlistApiItem> & { entry?: Partial<WatchlistEntry> };
  const res = await watchlistFetch<{ items?: RawItem[] }>("/api/watchlist");
  const out: WatchlistEntry[] = [];
  for (const raw of res.items || []) {
    const entry = raw?.entry ?? raw;
    if (entry && typeof entry.title_id === "string") out.push({ title_id: entry.title_id, added_at: entry.added_at || "" });
  }
  return out;
}

export async function fetchRatings(): Promise<PersonalRating[]> {
  const res = await watchlistFetch<{ items?: PersonalRating[] }>("/api/ratings");
  return (res.items || [])
    .filter((row) => row && typeof row.title_id === "string")
    .map((row) => ({
      title_id: row.title_id,
      rating: typeof row.rating === "number" ? row.rating : null,
      watched: Boolean(row.watched),
      updated_at: row.updated_at || "",
    }));
}

/** `newestFirst`: watchlist is ordered by added_at DESC; rows without a timestamp go last. */
export function sortWatchlist(entries: WatchlistEntry[]): WatchlistEntry[] {
  return [...entries].sort((a, b) => (b.added_at || "").localeCompare(a.added_at || ""));
}

export function sortRatings(rows: PersonalRating[]): PersonalRating[] {
  return [...rows].sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
}

/** Human label for a 1..10 score: «8/10» (kept next to «TMDB 7.8» — never merged). */
export function personalScoreLabel(rating: number | null | undefined): string {
  return typeof rating === "number" && rating >= 1 && rating <= 10 ? `${rating}/10` : "";
}

/** IMDb id from external_ids (the backend stores it as `imdb`, e.g. "tt1375666"). */
export function imdbIdOf(externalIds: unknown): string | null {
  if (!externalIds || typeof externalIds !== "object") return null;
  const raw = (externalIds as { imdb?: unknown }).imdb;
  if (typeof raw !== "string") return null;
  const id = raw.trim();
  return /^tt\d{5,10}$/.test(id) ? id : null;
}

/** External link to the title's IMDb page, or null when there is no IMDb id. */
export function imdbUrlOf(externalIds: unknown): string | null {
  const id = imdbIdOf(externalIds);
  return id ? `https://www.imdb.com/title/${id}/` : null;
}

/** Date label for `added_at` in the watchlist shelf («Сегодня», «22 дек.»). */
export function addedLabel(iso: string, language: "ru" | "en", now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((today - day) / 86_400_000);
  if (diffDays < 0) return "";
  if (diffDays === 0) return language === "ru" ? "Сегодня" : "Today";
  if (diffDays === 1) return language === "ru" ? "Вчера" : "Yesterday";
  return new Intl.DateTimeFormat(language === "ru" ? "ru-RU" : "en-GB", {
    day: "numeric",
    month: "short",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(date);
}

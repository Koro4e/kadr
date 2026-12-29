import type { ApiProgress, ApiTitle, Lang, Settings } from "../../data";

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** Thin typed fetch wrapper for the KADR server. Adds JSON headers only when there is a body. */
export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: init?.body ? { "Content-Type": "application/json", ...(init.headers || {}) } : init?.headers,
    });
  } catch {
    throw new ApiError("Сервер KADR недоступен", 0);
  }
  const text = await response.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text.slice(0, 200) };
    }
  }
  if (!response.ok) {
    const error = (data as { error?: string; message?: string })?.error || (data as { message?: string })?.message || `HTTP ${response.status}`;
    throw new ApiError(error, response.status);
  }
  return data as T;
}

export function errorText(error: unknown, fallback = "Что-то пошло не так"): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return fallback;
}

/* ── settings ─────────────────────────────────────────────── */

export type ServerSettings = Settings & {
  schema_version?: number;
  theme?: string;
  reduced_motion?: boolean;
  density?: string;
  autoplay_next?: boolean;
  preferred_audio_language?: string;
  preferred_subtitle_language?: string;
  subtitle_size?: string;
  subtitle_background?: string;
  playback_speed?: number;
  skip_intro?: boolean;
  calendar_reminders?: boolean;
  plugin_lan_access?: string[];
  last_source_by_title?: Record<string, unknown>;
  [key: string]: unknown;
};

export function patchSettings(patch: Partial<ServerSettings>): Promise<ServerSettings> {
  return request<ServerSettings>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) });
}

export function putSettings(next: ServerSettings): Promise<ServerSettings> {
  return request<ServerSettings>("/api/settings", { method: "PUT", body: JSON.stringify(next) });
}

/* ── bootstrap & catalog ──────────────────────────────────── */

export type ContinueEntry = { progress: ApiProgress; title: ApiTitle };

export type PersonalRating = {
  title_id: string;
  rating: number | null;
  watched: boolean;
  updated_at: string;
};

export type BootstrapV2 = {
  api_ms?: number;
  demo?: boolean;
  host_platform?: string | null;
  catalog: ApiTitle[];
  catalog_total?: number;
  continue?: ContinueEntry[];
  favorites?: string[];
  watchlist?: string[];
  settings: ServerSettings;
  personal_ratings?: PersonalRating[];
  recent_searches?: string[];
  library_count?: number;
};

export function fetchBootstrap(): Promise<BootstrapV2> {
  return request<BootstrapV2>("/api/bootstrap");
}

export function fetchCatalog(params: { limit?: number; sort?: string; kind?: string } = {}): Promise<{ items: ApiTitle[]; total?: number }> {
  const q = new URLSearchParams();
  q.set("limit", String(params.limit ?? 500));
  if (params.sort) q.set("sort", params.sort);
  if (params.kind) q.set("kind", params.kind);
  return request<{ items: ApiTitle[]; total?: number }>(`/api/catalog?${q.toString()}`);
}

export function fetchContinue(): Promise<{ items?: ContinueEntry[]; continue?: ContinueEntry[] }> {
  return request<{ items?: ContinueEntry[]; continue?: ContinueEntry[] }>("/api/progress/continue");
}

/* ── title detail ─────────────────────────────────────────── */

export type ApiEpisode = {
  id: string;
  title_id?: string;
  season: number;
  episode: number;
  title?: { ru?: string | null; en?: string | null } | string | null;
  synopsis?: { ru?: string | null; en?: string | null } | string | null;
  air_date?: string | null;
  runtime_minutes?: number | null;
  still?: unknown;
  still_url?: string | null;
};

export type TitleDetail = { title: ApiTitle; episodes: ApiEpisode[]; progress: ApiProgress[] };

export function fetchTitle(id: string): Promise<TitleDetail> {
  return request<TitleDetail>(`/api/titles/${encodeURIComponent(id)}`);
}

export function fetchRelated(id: string): Promise<{ items: ApiTitle[] }> {
  return request<{ items: ApiTitle[] }>(`/api/titles/${encodeURIComponent(id)}/related`);
}

export type MediaPayload = {
  ok?: boolean;
  available?: boolean;
  provider?: string;
  reason?: string;
  cast?: { name: string; character?: string; profile_url?: string | null; profile?: unknown }[];
  images?: { backdrops?: string[]; posters?: string[] };
  trailer?: { key: string; site?: string; name?: string; language?: string; official?: boolean; type?: string; published_at?: string } | null;
  videos?: { key: string; site?: string; name?: string; type?: string; language?: string; official?: boolean }[];
};

export function fetchMedia(id: string): Promise<MediaPayload> {
  return request<MediaPayload>(`/api/titles/${encodeURIComponent(id)}/media`);
}

export type WatchProvider = { provider_id?: number; provider_name?: string; logo_path?: string | null; display_priority?: number };

export type WatchProvidersPayload = {
  available?: boolean;
  provider?: string;
  region?: string;
  link?: string;
  attribution?: string;
  attribution_text?: string;
  terms?: string;
  groups?: { flatrate?: WatchProvider[]; rent?: WatchProvider[]; buy?: WatchProvider[]; ads?: WatchProvider[]; free?: WatchProvider[] };
  total?: number;
  reason?: string;
};

export function fetchWatchProviders(id: string): Promise<WatchProvidersPayload> {
  return request<WatchProvidersPayload>(`/api/titles/${encodeURIComponent(id)}/watch-providers`);
}

/* ── discovery ────────────────────────────────────────────── */

export type DiscoverSection = "trending" | "movies" | "series" | "top_rated_movies" | "top_rated_series";

export function fetchDiscover(section: DiscoverSection, limit = 20): Promise<{ available?: boolean; items?: ApiTitle[]; reason?: string }> {
  return request(`/api/discover?section=${section}&limit=${limit}`);
}

export function fetchForYou(limit = 20): Promise<{ available?: boolean; items?: ApiTitle[]; reason?: string; based_on?: unknown }> {
  return request(`/api/recommendations/for-you?limit=${limit}`);
}

export function fetchHomeRails(): Promise<{ ok?: boolean; rails?: unknown[] }> {
  return request("/api/home/rails");
}

/* ── personal lists ───────────────────────────────────────── */

export function putFavorite(titleId: string): Promise<unknown> {
  return request(`/api/favorites/${encodeURIComponent(titleId)}`, { method: "PUT" });
}

export function deleteFavorite(titleId: string): Promise<unknown> {
  return request(`/api/favorites/${encodeURIComponent(titleId)}`, { method: "DELETE" });
}

export function putWatchlist(titleId: string): Promise<unknown> {
  return request(`/api/watchlist/${encodeURIComponent(titleId)}`, { method: "PUT" });
}

export function deleteWatchlist(titleId: string): Promise<unknown> {
  return request(`/api/watchlist/${encodeURIComponent(titleId)}`, { method: "DELETE" });
}

export function putRating(titleId: string, patch: { rating?: number | null; watched?: boolean }): Promise<PersonalRating> {
  return request<PersonalRating>(`/api/ratings/${encodeURIComponent(titleId)}`, { method: "PUT", body: JSON.stringify(patch) });
}

export function deleteRating(titleId: string): Promise<{ removed?: boolean }> {
  return request(`/api/ratings/${encodeURIComponent(titleId)}`, { method: "DELETE" });
}

export function fetchWatchlist(): Promise<{ ids?: string[]; items?: Array<{ title_id?: string; entry?: { title_id: string; added_at?: string } } & Record<string, unknown>> }> {
  return request("/api/watchlist");
}

export function fetchRatings(): Promise<{ items?: PersonalRating[] }> {
  return request("/api/ratings");
}

export function fetchFavorites(): Promise<{ ids?: string[]; items?: ApiTitle[] }> {
  return request("/api/favorites");
}

export function fetchSearchHistory(): Promise<{ items?: string[] }> {
  return request("/api/search/history");
}

/* ── progress ─────────────────────────────────────────────── */

export type ProgressPayload = {
  title_id: string;
  episode_id?: string | null;
  season?: number | null;
  episode?: number | null;
  position_secs: number;
  duration_secs: number;
  subtitle_offset_ms?: number;
};

export function putProgress(itemId: string, payload: ProgressPayload): Promise<ApiProgress> {
  return request<ApiProgress>(`/api/progress/${encodeURIComponent(itemId)}`, { method: "PUT", body: JSON.stringify(payload) });
}

export function deleteProgress(itemId: string): Promise<unknown> {
  return request(`/api/progress/${encodeURIComponent(itemId)}`, { method: "DELETE" });
}

export function itemIdFor(titleId: string, season?: number | null, episode?: number | null): string {
  if (season != null && episode != null) {
    return `${titleId}:s${String(season).padStart(2, "0")}e${String(episode).padStart(2, "0")}`;
  }
  return titleId;
}

/* ── calendar ─────────────────────────────────────────────── */

export type CalendarItem = {
  title_id: string;
  title?: { ru?: string | null; en?: string | null };
  original_title?: string;
  kind?: string;
  poster?: string | null;
  backdrop?: string | null;
  still?: string | null;
  air_date?: string;
  air_date_iso?: string;
  season?: number;
  episode?: number;
  episode_name?: string;
  overview?: string;
  runtime_minutes?: number;
  release_group?: string;
  status?: string;
  trackable?: boolean;
  tracked_by?: string;
  [key: string]: unknown;
};

export type CalendarPayload = {
  ok?: boolean;
  available?: boolean;
  days?: { date: string; count: number }[];
  items?: CalendarItem[];
  from?: string;
  to?: string;
  today?: string;
  total?: number;
  upcoming_titles?: number;
  reason?: string;
  timezone?: string;
};

export function fetchCalendar(from: string, to: string, today?: string): Promise<CalendarPayload> {
  const q = new URLSearchParams();
  if (today) q.set("today", today);
  q.set("from", from);
  q.set("to", to);
  return request<CalendarPayload>(`/api/calendar?${q.toString()}`);
}

export function refreshCalendar(): Promise<CalendarPayload> {
  return request<CalendarPayload>("/api/calendar/refresh", { method: "POST", body: "{}" });
}

/* ── data backup ──────────────────────────────────────────── */

export type ExportPayload = { ok?: boolean; backup?: Record<string, unknown> };

export function fetchExport(): Promise<ExportPayload> {
  return request<ExportPayload>("/api/export");
}

export function importBackup(backup: unknown): Promise<{ ok?: boolean; [key: string]: unknown }> {
  return request("/api/import", { method: "POST", body: JSON.stringify({ backup }) });
}

export function resetData(): Promise<{ ok?: boolean }> {
  return request("/api/reset", { method: "POST", body: "{}" });
}

/* ── remote / cast status ─────────────────────────────────── */

export type RemoteStatus = {
  devices?: unknown[];
  enabled?: boolean;
  has_state?: boolean;
  lan_url?: boolean;
  latest_seq?: number;
  max_devices?: number;
  pair_url?: string | null;
  lan_ip?: string | null;
  lan_host?: string | null;
  tv_url?: string | null;
  tv_ip_url?: string | null;
  mdns?: boolean;
  pairing?: { code?: string; url?: string } | null;
  player_active?: boolean;
  port?: number;
};

export function fetchRemoteStatus(): Promise<RemoteStatus> {
  return request<RemoteStatus>("/api/remote/status");
}

export function fetchCastStatus(): Promise<{ ok?: boolean; enabled?: boolean; gateway?: boolean; receivers?: unknown[] }> {
  return request("/api/cast/status");
}

/* ── localization helpers ─────────────────────────────────── */

export function langOf(settings: Pick<Settings, "language"> | null | undefined): Lang {
  return settings?.language === "en" ? "en" : "ru";
}

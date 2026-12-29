export type Lang = "ru" | "en";
export type ApiText = { ru?: string | null; en?: string | null };
export type ApiGenre = { name: ApiText };
export type ApiTitle = {
  id: string;
  kind: "movie" | "series";
  title: ApiText;
  original_title?: string | null;
  year?: number | null;
  end_year?: number | null;
  rating?: number | null;
  genres?: ApiGenre[];
  runtime_minutes?: number | null;
  seasons_count?: number | null;
  synopsis?: ApiText | null;
  directors?: { name: string }[];
  cast?: { name: string }[];
  artwork?: unknown;
  external_ids?: unknown;
  poster_url?: string | null;
  backdrop_url?: string | null;
  poster?: unknown;
  backdrop?: unknown;
};
export type ApiProgress = {
  item_id: string;
  title_id: string;
  episode_id?: string | null;
  season?: number | null;
  episode?: number | null;
  position_secs: number;
  duration_secs: number;
  updated_at?: string | null;
};
export type Settings = {
  language: Lang;
  resume_from_position: boolean;
  subtitles_enabled: boolean;
};
export type Bootstrap = {
  demo: boolean;
  host_platform?: string | null;
  catalog: ApiTitle[];
  continue: { progress: ApiProgress; title: ApiTitle }[];
  favorites: string[];
  settings: Settings;
  api_ms: number;
  library_count?: number;
  catalog_total?: number;
};
export type SourceRow = {
  id: string;
  label: string;
  detail: string;
  quality: string;
  protocol: string;
  playable: boolean;
};
export type SourcesResponse = { items: SourceRow[]; hint?: string };
export type ProgressMap = Record<string, ApiProgress>;

export const DEFAULT_SETTINGS: Settings = {
  language: "ru",
  resume_from_position: true,
  subtitles_enabled: false,
};

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: init?.body
      ? { "Content-Type": "application/json", ...init.headers }
      : init?.headers,
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export const pick = (text: ApiText | null | undefined, language: Lang): string =>
  (language === "ru" ? text?.ru || text?.en : text?.en || text?.ru) || "";

export const displayTitle = (title: ApiTitle, language: Lang): string =>
  pick(title.title, language) || title.id || "—";

export const ratingLabel = (rating: number | null | undefined): string =>
  rating != null && Number.isFinite(rating) ? rating.toFixed(1) : "—";

export const genreLabel = (genre: ApiGenre, language: Lang): string =>
  pick(genre.name, language);

export const genreKey = (genre: ApiGenre): string =>
  genre.name.en || genre.name.ru || "";

export const firstSentence = (text: string, limit = 170): string => {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const match = clean.match(/^.*?[.!?…](?=\s|$)/);
  const sentence = (match ? match[0] : clean).trim();
  if (sentence.length <= limit) return sentence;
  return `${sentence.slice(0, limit - 1).replace(/[\s,.;:—–-]+$/, "")}…`;
};

export const formatRuntime = (minutes: number | null | undefined, language: Lang): string => {
  if (!minutes || minutes <= 0) return "—";
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (language === "ru") {
    if (hours <= 0) return `${rest} мин`;
    return rest ? `${hours} ч ${rest} мин` : `${hours} ч`;
  }
  if (hours <= 0) return `${rest} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
};

export const formatSeasons = (count: number | null | undefined, language: Lang): string => {
  const n = count && count > 0 ? count : 1;
  if (language === "ru") {
    const mod10 = n % 10;
    const mod100 = n % 100;
    const word =
      mod10 === 1 && mod100 !== 11
        ? "сезон"
        : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)
          ? "сезона"
          : "сезонов";
    return `${n} ${word}`;
  }
  return `${n} ${n === 1 ? "season" : "seasons"}`;
};

export const formatTime = (seconds: number): string => {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

export const formatRemaining = (seconds: number, language: Lang): string => {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return language === "ru" ? `${minutes} мин осталось` : `${minutes} min left`;
};

export const episodeLabel = (progress: ApiProgress | undefined): string => {
  if (!progress) return "";
  if (progress.season != null && progress.episode != null) {
    return `S${progress.season} E${progress.episode}`;
  }
  return "";
};

export const progressRatio = (progress: ApiProgress | undefined): number => {
  if (!progress || !progress.duration_secs || progress.duration_secs <= 0) return 0;
  return Math.max(0, Math.min(1, progress.position_secs / progress.duration_secs));
};

export const catalogDuration = (title: ApiTitle | undefined): number =>
  title?.runtime_minutes && title.runtime_minutes > 0 ? title.runtime_minutes * 60 : 0;

import type { ApiTitle, Lang } from "./data";

export type RailEntry =
  | { source: "local"; index: number }
  | { source: "tmdb"; title: ApiTitle };

export type RailCard = {
  key: string;
  source: "local" | "tmdb";
  localIndex?: number;
  remote?: ApiTitle;
  title: string;
  originalTitle?: string;
  kind: "movie" | "series";
  year: string;
  rating: number | null;
  genres: string[];
  poster: string | null;
  backdrop: string | null;
  synopsis: string;
  meta: string;
  badge?: string;
  progressPct?: number | null;
  progressText?: string;
  remaining?: string;
  /** Polish · «осталось N мин / N сек» — вычисляется из duration и position (task-16д). */
  remainingText?: string;
  episode?: string;
  rank?: number;
  tmdbId?: number | null;
  /** Мета подтверждена TMDB (жанры/рейтинг или external_ids): можно судить о «новизне релиза». */
  enriched?: boolean;
};

export const kindWord = (kind: "movie" | "series", ru: boolean): string =>
  kind === "series" ? (ru ? "Сериал" : "Series") : ru ? "Фильм" : "Film";

export const genreNamesOf = (title: ApiTitle, lang: Lang): string[] => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const genre of title.genres ?? []) {
    if (!genre || !genre.name) continue;
    const label = (lang === "ru" ? genre.name.ru || genre.name.en : genre.name.en || genre.name.ru) || "";
    const key = label.trim().toLowerCase();
    if (!label || seen.has(key)) continue;
    seen.add(key);
    out.push(label);
  }
  return out;
};

export const ratingOf = (title: ApiTitle): number | null =>
  typeof title.rating === "number" && Number.isFinite(title.rating) && title.rating > 0
    ? title.rating
    : null;

export const normalizeGenreKey = (value: string): string => value.trim().toLowerCase();

/** task-81: дубль «fresh» («Недавно добавленные» без реализации) удалён — осталась честная сортировка «added» (added_desc). */
export type SortMode = "rating" | "year" | "title" | "added";

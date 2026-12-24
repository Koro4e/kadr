/**
 * KADR · поиск и доступность: чистые помощники для истории поиска и
 * альтернатив при нуле результатов. Никаких выдуманных фактов — только
 * реальные названия, жанры и оценки из локального каталога.
 */
import type { RailCard } from "./model";

export const SEARCH_HISTORY_KEY = "kadr.searchHistory.v1";
export const SEARCH_HISTORY_LIMIT = 5;

const cleanQuery = (value: string): string => value.replace(/\s+/g, " ").trim();

/** Оставляет до 5 непустых уникальных строк (без учёта регистра), новые — первыми. */
export function normalizeSearchHistory(raw: unknown, limit = SEARCH_HISTORY_LIMIT): string[] {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const value = cleanQuery(item).slice(0, 80);
    const key = value.toLocaleLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= limit) break;
  }
  return out;
}

export function readLocalSearchHistory(): string[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(SEARCH_HISTORY_KEY);
    return raw ? normalizeSearchHistory(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export function writeLocalSearchHistory(list: string[]): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(normalizeSearchHistory(list)));
  } catch {
    /* приватный режим / переполнение — история просто не сохранится */
  }
}

/**
 * Добавляет выполненный запрос в начало истории.
 * Если новый запрос — продолжение (префикс) прошлого или наоборот (пользователь
 * стирает буквы), прошлая запись заменяется, а не засоряет «Недавние запросы».
 */
export function rememberSearch(query: string, previous: string[]): string[] {
  const value = cleanQuery(query).slice(0, 80);
  const prev = normalizeSearchHistory(previous);
  if (!value) return prev;
  const lower = value.toLocaleLowerCase();
  const head = prev[0];
  const h = head ? head.toLocaleLowerCase() : "";
  const replacesHead = Boolean(head) && h !== lower && (lower.startsWith(h) || h.startsWith(lower));
  const rest = prev.filter((item) => {
    const key = item.toLocaleLowerCase();
    return key !== lower && !(replacesHead && key === h);
  });
  return [value, ...rest].slice(0, SEARCH_HISTORY_LIMIT);
}

/** Слить локальную историю (свежие записи первыми) с серверной из /api/bootstrap. */
export function mergeSearchHistory(local: unknown, server: unknown): string[] {
  return normalizeSearchHistory([
    ...normalizeSearchHistory(local),
    ...normalizeSearchHistory(server),
  ]);
}

export type SearchAlternative = { card: RailCard; reason: string };

/**
 * 2–3 альтернативы из локальной библиотеки, когда поиск ничего не нашёл.
 * Приоритет: жанр, название которого совпало с запросом (например «ужас» →
 * «Ужасы»), затем — высокие оценки каталога. Причина у каждой карточки реальная.
 */
export function searchAlternatives(params: {
  query: string;
  pool: RailCard[];
  lang: "ru" | "en";
  t: (en: string, ru: string) => string;
  count?: number;
}): SearchAlternative[] {
  const { query, pool, lang, t } = params;
  const count = params.count ?? 3;
  const q = cleanQuery(query).toLocaleLowerCase();
  const seen = new Set<string>();
  const out: SearchAlternative[] = [];
  const rating = (card: RailCard) => (typeof card.rating === "number" && card.rating > 0 ? card.rating : 0);
  const sortedPool = [...pool].sort((a, b) => rating(b) - rating(a));

  if (q.length >= 3) {
    const matchedGenres: string[] = [];
    for (const card of pool) {
      for (const genre of card.genres ?? []) {
        const g = genre.toLocaleLowerCase();
        if (g.length < 3) continue;
        if (g === q || g.startsWith(q) || q.startsWith(g)) {
          if (!matchedGenres.some((item) => item.toLocaleLowerCase() === g)) matchedGenres.push(genre);
        }
      }
    }
    for (const genre of matchedGenres) {
      for (const card of sortedPool) {
        if (out.length >= count) break;
        if (seen.has(card.key)) continue;
        if (!(card.genres ?? []).some((item) => item.toLocaleLowerCase() === genre.toLocaleLowerCase())) continue;
        if (!(card.localIndex != null ? card.localIndex >= 0 : card.source === "local")) continue;
        seen.add(card.key);
        out.push({
          card,
          reason: t(`Genre ${lang === "ru" ? "«" : "“"}${genre}${lang === "ru" ? "»" : "”"}`, `Жанр «${genre}»`),
        });
      }
      if (out.length >= count) break;
    }
  }

  for (const card of sortedPool) {
    if (out.length >= count) break;
    if (seen.has(card.key)) continue;
    if (!(card.localIndex != null ? card.localIndex >= 0 : card.source === "local")) continue;
    const r = rating(card);
    seen.add(card.key);
    out.push({
      card,
      reason: r > 0
        ? t(`Highly rated in the catalog · ${r.toFixed(1)}`, `Высокая оценка в каталоге · ${r.toFixed(1)}`)
        : t("From your local library", "Из вашей локальной библиотеки"),
    });
  }
  return out.slice(0, count);
}

/** Русские формы для «недавние запросы» и подобных подписей. */
export const pluralRu = (n: number, one: string, few: string, many: string): string => {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return many;
  if (last > 1 && last < 5) return few;
  if (last === 1) return one;
  return many;
};

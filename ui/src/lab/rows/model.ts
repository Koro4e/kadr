import type { LabTitle } from "../types";

export const plural = (n: number, forms: readonly [string, string, string]) => {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b === 1) return forms[0];
  if (b > 1 && b < 5) return forms[1];
  return forms[2];
};

export const capitalize = (value: string) => (value ? value[0].toUpperCase() + value.slice(1) : value);

export const scoreOf = (item: LabTitle) =>
  typeof item.rating === "number" ? item.rating.toFixed(1).replace(".", ",") : "—";

export const genreOf = (item: LabTitle) => capitalize(item.genres[0] ?? "кино");
export const kindOf = (item: LabTitle) => (item.kind === "series" ? "сериал" : "фильм");

export const runtimeLabel = (minutes: number) => {
  const safe = Math.max(0, Math.round(minutes));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  if (h === 0) return `${m} мин`;
  return m === 0 ? `${h} ч` : `${h} ч ${m} мин`;
};

export const remainingLabel = (minutes: number) => `осталось ${runtimeLabel(Math.max(1, minutes))}`;

export const pluralSeasons = (n: number) => `${n} ${plural(n, ["сезон", "сезона", "сезонов"])}`;
export const pluralTitles = (n: number) => `${n} ${plural(n, ["история", "истории", "историй"])}`;
export const pluralFiles = (n: number) => `${n} ${plural(n, ["файл", "файла", "файлов"])}`;
export const pluralMovies = (n: number) => `${n} ${plural(n, ["фильм", "фильма", "фильмов"])}`;
export const pluralSeries = (n: number) => `${n} ${plural(n, ["сериал", "сериала", "сериалов"])}`;

export const lengthOf = (item: LabTitle) =>
  item.kind === "series" ? pluralSeasons(item.seasons ?? 1) : runtimeLabel(item.runtime ?? 0);

export const clockLong = (minutes: number) => {
  const safe = Math.max(0, Math.round(minutes));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00`;
};

export const clockShort = (minutes: number) => {
  const safe = Math.max(0, Math.round(minutes));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:00` : `${String(m).padStart(2, "0")}:00`;
};

export const pick = (titles: LabTitle[], names: string[]) => {
  const map = new Map(titles.map((item) => [item.title, item]));
  return names.flatMap((name) => {
    const item = map.get(name);
    return item ? [item] : [];
  });
};

export type SortMode = "rating" | "year" | "title";
export type CatalogFilter = "all" | "movies" | "series" | "new" | "mine";

export const byRating = (items: LabTitle[]) =>
  [...items].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0) || a.title.localeCompare(b.title, "ru"));

export const byYear = (items: LabTitle[]) =>
  [...items].sort((a, b) => Number(b.year) - Number(a.year) || (b.rating ?? 0) - (a.rating ?? 0));

export const sortTitles = (items: LabTitle[], mode: SortMode) => {
  if (mode === "rating") return byRating(items);
  if (mode === "year") return byYear(items);
  return [...items].sort((a, b) => a.title.localeCompare(b.title, "ru"));
};

export const newestOf = (titles: LabTitle[], limit = 13) => byYear(titles).slice(0, limit);

export const libraryStats = (titles: LabTitle[]) => {
  const movies = titles.filter((item) => item.kind === "movie");
  const series = titles.filter((item) => item.kind === "series");
  const movieMinutes = movies.reduce((sum, item) => sum + (item.runtime ?? 0), 0);
  const seasons = series.reduce((sum, item) => sum + (item.seasons ?? 0), 0);
  return {
    total: titles.length,
    movies: movies.length,
    series: series.length,
    movieMinutes,
    hours: Math.round(movieMinutes / 60),
    seasons,
  };
};

export const popularNames = [
  "Во все тяжкие",
  "Интерстеллар",
  "Дюна: Часть вторая",
  "Аркейн",
  "Джокер",
  "Паразиты",
  "Тёмный рыцарь",
  "Оппенгеймер",
  "Бегущий по лезвию 2049",
  "Игра Престолов",
  "Побег из Шоушенка",
  "Лучше звоните Солу",
  "Очень странные дела",
  "Сёгун",
  "Криминальное чтиво",
  "Медведь",
  "Начало",
];

export const editorPickNames = [
  "Интерстеллар",
  "Побег из Шоушенка",
  "Тёмный рыцарь",
  "Ла-Ла Ленд",
  "Отель «Гранд Будапешт»",
  "Паразиты",
];

export const top10Names = [
  "Во все тяжкие",
  "Крёстный отец",
  "Побег из Шоушенка",
  "Аркейн",
  "Интерстеллар",
  "Тёмный рыцарь",
  "Лучше звоните Солу",
  "Паразиты",
  "Дюна: Часть вторая",
  "Чернобыль",
];

export const nightNames = [
  "Бегущий по лезвию 2049",
  "Тьма",
  "Чужой",
  "Джокер",
  "Остров проклятых",
  "Молчание ягнят",
  "Мистер Робот",
  "Начало",
];

export const familyNames = [
  "История игрушек",
  "Твоё имя",
  "Человек-паук: Через вселенные",
  "Назад в будущее",
  "Парк юрского периода",
  "Властелин колец: Братство кольца",
  "Отель «Гранд Будапешт»",
  "Форрест Гамп",
];

export const weekendNames = [
  "Форрест Гамп",
  "Назад в будущее",
  "Ла-Ла Ленд",
  "Отель «Гранд Будапешт»",
  "Топ Ган: Мэверик",
  "Всё везде и сразу",
  "Титаник",
  "Криминальное чтиво",
];

export const afterCreditsNames = [
  "Интерстеллар",
  "Побег из Шоушенка",
  "Зелёная миля",
  "Форрест Гамп",
  "Титаник",
  "Ла-Ла Ленд",
];

export const favoriteSeed = [
  "Интерстеллар",
  "Джокер",
  "Паразиты",
  "Тёмный рыцарь",
  "Сёгун",
  "Отель «Гранд Будапешт»",
  "Лучше звоните Солу",
];

export type Collection = {
  id: string;
  title: string;
  tagline: string;
  names: string[];
};

export const collections: Collection[] = [
  {
    id: "aftercredits",
    title: "После титров",
    tagline: "Шесть картин, которые не отпускают ещё несколько дней.",
    names: afterCreditsNames,
  },
  {
    id: "weekend",
    title: "Выходной",
    tagline: "Проверенное кино для долгого вечера без спешки.",
    names: weekendNames,
  },
  {
    id: "family",
    title: "Семейное",
    tagline: "Кино для общего вечера — от пикселей до больших приключений.",
    names: familyNames,
  },
  {
    id: "night",
    title: "Ночной сеанс",
    tagline: "Тёмные улицы, тихие тайны и свет экрана в темноте.",
    names: nightNames,
  },
];

export const collectionByName = (name: string) => collections.find((entry) => entry.title === name);

export type ResumeSeed = {
  name: string;
  progress: number;
  totalMin: number;
  remaining: number;
  season?: number;
  episode?: number;
};

export const resumeSeeds: ResumeSeed[] = [
  { name: "Во все тяжкие", progress: 55, totalMin: 47, remaining: 21, season: 3, episode: 7 },
  { name: "Аркейн", progress: 43, totalMin: 42, remaining: 24, season: 2, episode: 4 },
  { name: "Медведь", progress: 37, totalMin: 30, remaining: 19, season: 2, episode: 4 },
  { name: "Сёгун", progress: 53, totalMin: 58, remaining: 27, season: 1, episode: 6 },
  { name: "Чернобыль", progress: 71, totalMin: 62, remaining: 18, season: 1, episode: 3 },
  { name: "Очень странные дела", progress: 49, totalMin: 75, remaining: 38, season: 4, episode: 2 },
  { name: "Дюна: Часть вторая", progress: 28, totalMin: 166, remaining: 120 },
  { name: "Интерстеллар", progress: 81, totalMin: 169, remaining: 32 },
  { name: "Джокер", progress: 12, totalMin: 122, remaining: 107 },
  { name: "Паразиты", progress: 66, totalMin: 131, remaining: 45 },
];

export type ResumeEntry = ResumeSeed & { item: LabTitle };

export const resumeEntries = (titles: LabTitle[]): ResumeEntry[] => {
  const map = new Map(titles.map((item) => [item.title, item]));
  return resumeSeeds.flatMap((seed) => {
    const item = map.get(seed.name);
    return item ? [{ ...seed, item }] : [];
  });
};

export const resumeMeta = (entry: {
  item: LabTitle;
  remaining: number;
  season?: number;
  episode?: number;
}) =>
  entry.item.kind === "series"
    ? `Сезон ${entry.season ?? 1} · Серия ${entry.episode ?? 1} · ${remainingLabel(entry.remaining)}`
    : remainingLabel(entry.remaining);

export const episodeRuntime = (item: LabTitle, season: number, episode: number) => {
  const base = 42 + ((item.title.length * 3 + season * 5 + episode * 7) % 14);
  return base;
};

export const episodeName = (season: number, episode: number) =>
  season === 1 && episode === 1 ? "Пилот" : `Серия ${episode}`;

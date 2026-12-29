/**
 * Автоподбор онлайн-источника для прямого запуска плеера («Смотреть» / «Продолжить»):
 * поиск кандидатов (сначала кэш, затем свежий запрос), выбор закреплённого/лучшего playable
 * и resolve. Повторяет логику SourcesPanel, но без UI. Явный выбор пользователя из шита
 * «Выберите источник» передаётся как `preferred` — тогда играет только он.
 */
import type { SourceCandidate, SourceSearchMeta, SourcesSearchResponse } from "./plugins-api";
import type { OnlinePlayback } from "./OnlinePlayback";
import { prefetchStreamTarget, resolveStreamTarget, streamTargetFromCandidate, warmPlayback } from "./online-stream";
import { readSearchCache, searchSourcesCached, writeSearchCache } from "./sources-search-cache";

export type AutoOnlineResult =
  | { kind: "stream"; stream: OnlinePlayback }
  | { kind: "error"; message: string };

type Translate = (en: string, ru: string) => string;

export type AutoOnlineOptions = {
  title: string;
  originalTitle?: string;
  year?: string;
  titleId?: string;
  ru: boolean;
  t: Translate;
  /** Серия для сериалов: провайдеры с суффиксом `|s=…|e=…` (как в PlayerSources). */
  episode?: { season: number; episode: number };
  /** Тайтл — сериал: при выборе из нескольких серий без явной цели предпочитаем первую. */
  series?: boolean;
  /** Тип тайтла для квалификации источников (если известен явно). */
  kind?: "movie" | "series";
  /**
   * Явный выбор пользователя в шите «Выберите источник»: id кандидата и/или провайдер.
   * Если задан — воспроизводим только его (без перебора остальных); при ошибке отдаём error,
   * чтобы шит мог показать причину и предложить другой источник.
   */
  preferred?: PreferredSource;
};

export type PreferredSource = { candidateId?: string; provider?: string };

export function sourceMetaFor(opts: Pick<AutoOnlineOptions, "year" | "kind" | "series" | "originalTitle" | "titleId">): SourceSearchMeta {
  const yearRaw = (opts.year || "").trim();
  return {
    year: /^(18|19|20)\d{2}$/.test(yearRaw) ? yearRaw : undefined,
    kind: opts.kind ?? (opts.series ? "series" : undefined),
    originalTitle: opts.originalTitle || undefined,
    titleId: opts.titleId || undefined,
  };
}

// Провайдеры, чей резолвер понимает суффикс `|s=<сезон>|e=<серия>` (Collaps — в т.ч. для серых).
export const EPISODE_SUFFIX_PROVIDERS = new Set(["org.kadr.lordfilm", "org.kadr.kinobase", "org.kadr.collaps", "org.kadr.videohub"]);

export function normalizeQuery(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

export function pickStorageKey(titleId: string, title: string): string {
  return `kadr.sourcePick.${titleId || title}`;
}

export function readPinned(key: string): string | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { candidateId?: unknown };
    return parsed && typeof parsed.candidateId === "string" ? parsed.candidateId : null;
  } catch {
    return null;
  }
}

/** Запомнить явный выбор источника для тайтла — он станет приоритетным при следующем «Смотреть». */
export function pinCandidate(titleId: string | undefined, title: string, candidateId: string): void {
  try {
    window.localStorage.setItem(pickStorageKey(titleId || "", normalizeQuery(title)), JSON.stringify({ candidateId, at: Date.now() }));
  } catch {
    /* localStorage может быть недоступен */
  }
}

export function providerRank(provider: string): number {
  if (provider === "org.kadr.kinobase") return 0;
  if (provider === "org.kadr.lordfilm") return 1;
  // Collaps (серый балансер) — сразу после Kinobase/LordFilm, раньше прочих источников.
  if (provider === "org.kadr.collaps") return 2;
  // VideoHUB — после Collaps, раньше прочих.
  if (provider === "org.kadr.videohub") return 3;
  if (provider === "org.kadr.dailymotion") return 9;
  return 4;
}

function episodeRank(c: SourceCandidate, episode: { season: number; episode: number } | undefined, series: boolean): number {
  const raw = c.title || "";
  const m = /(\d{1,3})\s*сери/i.exec(raw) || /s\d+\s*e(\d{1,3})/i.exec(raw);
  if (!m) return 0;
  const n = Number(m[1]);
  if (episode) return n === episode.episode ? 0 : 2;
  if (series) return n === 1 ? 0 : 1;
  return 0;
}

/** Закреплённый пользователем источник — первым; дальше быстрые/надёжные провайдеры и нужная серия. */
export function rankCandidates(
  list: SourceCandidate[],
  pinned: string | null,
  episode: { season: number; episode: number } | undefined,
  series: boolean,
): SourceCandidate[] {
  const playable = list.filter((c) => c && c.playable);
  const head = pinned ? playable.filter((c) => c.id === pinned) : [];
  const rest = playable.filter((c) => !head.includes(c));
  rest.sort((a, b) => {
    const p = providerRank(a.provider) - providerRank(b.provider);
    if (p !== 0) return p;
    const e = episodeRank(a, episode, series) - episodeRank(b, episode, series);
    if (e !== 0) return e;
    return (b.score ?? 0) - (a.score ?? 0);
  });
  return [...head, ...rest];
}

/** Лучший кандидат выдачи (закреплённый → приоритет провайдера → серия → score). */
export function bestCandidate(
  list: SourceCandidate[],
  pinned: string | null,
  episode: { season: number; episode: number } | undefined,
  series: boolean,
): SourceCandidate | null {
  return rankCandidates(list, pinned, episode, series)[0] ?? null;
}

/**
 * Единственный источник, выбранный пользователем в шите: точное совпадение по id кандидата,
 * иначе первый playable этого провайдера (с учётом нужной серии/приоритета).
 */
export function pickChosenCandidate(
  list: SourceCandidate[],
  preferred: PreferredSource,
  episode: { season: number; episode: number } | undefined,
  series: boolean,
): SourceCandidate | null {
  const playable = (list || []).filter((c) => c && c.playable);
  if (preferred.candidateId) {
    const exact = playable.find((c) => c.id === preferred.candidateId);
    if (exact) return exact;
  }
  if (preferred.provider) {
    const same = playable.filter((c) => c.provider === preferred.provider);
    if (same.length) return rankCandidates(same, null, episode, series)[0] ?? null;
  }
  return null;
}

/** Поисковые запросы (заголовок и оригинал) — как в resolveOnlineStreams. */
export function onlineQueries(opts: Pick<AutoOnlineOptions, "title" | "originalTitle">): { title: string; original: string; queries: string[] } {
  const title = normalizeQuery(opts.title);
  const original = normalizeQuery(opts.originalTitle || "");
  const queries: string[] = [];
  if (title) queries.push(title);
  if (original && original.toLowerCase() !== title.toLowerCase()) queries.push(original);
  return { title, original, queries };
}

/**
 * Цель resolve для конкретного кандидата. Для сериалов и провайдеров, понимающих суффикс,
 * item_id получает `|s=<сезон>|e=<серия>` (Collaps/LordFilm/Kinobase), а сезон/серия кладутся
 * в target — плеер и OSD знают, что играет. Без серии (фильм) — как есть.
 */
export function targetForCandidate(
  candidate: SourceCandidate,
  opts: { title: string; titleId?: string },
  wantedEpisode: { season: number; episode: number } | undefined,
) {
  const keepEpisode = Boolean(wantedEpisode && EPISODE_SUFFIX_PROVIDERS.has(candidate.provider));
  const target = streamTargetFromCandidate(candidate, {
    title: keepEpisode && wantedEpisode ? `${opts.title} · S${wantedEpisode.season}E${wantedEpisode.episode}` : opts.title,
    titleId: opts.titleId || undefined,
  });
  if (keepEpisode && wantedEpisode) {
    target.itemId = `${candidate.item_id}|s=${wantedEpisode.season}|e=${wantedEpisode.episode}`;
    target.baseItemId = candidate.item_id;
    target.season = wantedEpisode.season;
    target.episode = wantedEpisode.episode;
  }
  return target;
}

const prefetchAt = new Map<string, number>();
const prefetchInflight = new Map<string, Promise<void>>();
const PREFETCH_MIN_INTERVAL_MS = 15_000;

/**
 * Фоновый прогрев первого потока при открытии страницы тайтла: поиск (или готовый
 * кэш) → resolve лучшего playable-кандидата → плейлисты и первые сегменты (warm=1).
 * К клику «Смотреть» resolve уже в кеше, а первый кадр берётся из горячего кеша
 * бэкенда без похода к CDN. Ошибки глотаются: прогрев необязателен.
 */
export function prefetchOnlineStream(opts: AutoOnlineOptions): void {
  const { title: cleanTitle, original: cleanOriginal } = onlineQueries(opts);
  if (!cleanTitle && !cleanOriginal) return;
  const meta = sourceMetaFor(opts);
  const wantedEpisode = opts.episode ?? (opts.series ? { season: 1, episode: 1 } : undefined);
  const key = `${opts.titleId || cleanTitle}|s${wantedEpisode?.season ?? 0}e${wantedEpisode?.episode ?? 0}`;
  const now = Date.now();
  const last = prefetchAt.get(key);
  if (last != null && now - last < PREFETCH_MIN_INTERVAL_MS) return;
  if (prefetchInflight.has(key)) return;
  prefetchAt.set(key, now);

  const task = (async () => {
    const queries: string[] = [];
    if (cleanTitle) queries.push(cleanTitle);
    if (cleanOriginal && cleanOriginal.toLowerCase() !== cleanTitle.toLowerCase()) queries.push(cleanOriginal);
    const pinned = readPinned(pickStorageKey(opts.titleId || "", cleanTitle));
    for (const q of queries) {
      let list = readSearchCache(q, meta);
      if (!list || !list.length) {
        try {
          const data = await searchSourcesCached(q, 1, meta);
          if (data.available === false || !Array.isArray(data.candidates) || !data.candidates.length) continue;
          writeSearchCache(q, meta, data.candidates);
          list = data.candidates;
        } catch {
          continue;
        }
      }
      const candidates = rankCandidates(list, pinned, wantedEpisode, Boolean(opts.series));
      // Пробуем лучший кандидат, при ошибке — следующий; успешный поток сразу греем.
      for (const candidate of candidates) {
        const target = targetForCandidate(candidate, { title: opts.title, titleId: opts.titleId }, wantedEpisode);
        const stream = await prefetchStreamTarget(target, opts.ru, opts.t);
        if (stream) {
          void warmPlayback(stream.playUrl, stream.startLevel);
          return;
        }
      }
    }
  })()
    .catch(() => {})
    .finally(() => {
      prefetchInflight.delete(key);
    });
  prefetchInflight.set(key, task);
}

/**
 * Ленивый поток кандидатов: каждый resolve-успех отдаётся вызывающему сразу, чтобы он мог
 * запустить поток и, если тот не начал грузиться, запросить следующий. В конце — один error.
 *
 * С `preferred` (выбор из шита) поток отдаёт ровно один результат: успешный поток выбранного
 * кандидата или ошибку с причиной — без тихого перебора чужих источников.
 */
export async function* resolveOnlineStreams(opts: AutoOnlineOptions): AsyncGenerator<AutoOnlineResult> {
  const { title, originalTitle, titleId, ru, t, episode, series, preferred } = opts;
  const meta = sourceMetaFor(opts);
  const cleanTitle = normalizeQuery(title);
  const cleanOriginal = normalizeQuery(originalTitle || "");
  const queries: string[] = [];
  if (cleanTitle) queries.push(cleanTitle);
  if (cleanOriginal && cleanOriginal.toLowerCase() !== cleanTitle.toLowerCase()) queries.push(cleanOriginal);
  const pinned = readPinned(pickStorageKey(titleId || "", cleanTitle));
  const seen = new Set<string>();
  let lastMessage = "";
  let yieldedStream = false;
  const wantedEpisode = episode ?? (series ? { season: 1, episode: 1 } : undefined);

  // Явный выбор пользователя: ищем только его (во всех запросах), ничего не перебираем.
  if (preferred && (preferred.candidateId || preferred.provider)) {
    let found: SourceCandidate | null = null;
    for (const q of queries) {
      const cached = readSearchCache(q, meta);
      if (cached && cached.length) {
        found = pickChosenCandidate(cached, preferred, wantedEpisode, Boolean(series));
        if (found) break;
      }
      try {
        const data: SourcesSearchResponse = await searchSourcesCached(q, 1, meta);
        if (data.available !== false && Array.isArray(data.candidates) && data.candidates.length) {
          writeSearchCache(q, meta, data.candidates);
          found = pickChosenCandidate(data.candidates, preferred, wantedEpisode, Boolean(series));
          if (found) break;
        }
      } catch {
        lastMessage = t("Could not search online sources.", "Не удалось выполнить поиск онлайн-источников.");
      }
    }
    if (!found) {
      yield {
        kind: "error",
        message: lastMessage || t("This source is no longer available. Pick another one.", "Этот источник больше недоступен. Выберите другой."),
      };
      return;
    }
    const target = targetForCandidate(found, { title, titleId: titleId || undefined }, wantedEpisode);
    let result;
    try {
      result = await resolveStreamTarget(target, ru, t);
    } catch {
      result = { kind: "error" as const, message: t("Could not open this source.", "Не удалось открыть этот источник.") };
    }
    if (result.kind === "stream") {
      yieldedStream = true;
      yield { kind: "stream", stream: result.stream };
    } else {
      yield {
        kind: "error",
        message: result.kind === "dash"
          ? t("DASH streams are not supported by the built-in player.", "DASH-потоки встроенный плеер не воспроизводит.")
          : result.message,
      };
    }
    return;
  }

  const tryList = async function* (list: SourceCandidate[]): AsyncGenerator<AutoOnlineResult> {
    const candidates = rankCandidates(list, pinned, episode, Boolean(series));
    for (const candidate of candidates) {
      const ckey = `${candidate.provider}|${candidate.id}`;
      if (seen.has(ckey)) continue;
      seen.add(ckey);
      // Для сериалов без известной серии на Kinobase/LordFilm/Collaps стартуем явно с S1E1:
      // тогда поток знает сезон/серию (подсветка в панели «Серии», метка в OSD).
      const target = targetForCandidate(candidate, { title, titleId: titleId || undefined }, wantedEpisode);
      const result = await resolveStreamTarget(target, ru, t);
      if (result.kind === "stream") {
        yieldedStream = true;
        yield { kind: "stream", stream: result.stream };
      } else {
        lastMessage = result.kind === "dash"
          ? t("DASH streams are not supported by the built-in player.", "DASH-потоки встроенный плеер не воспроизводит.")
          : result.message;
      }
    }
  };

  for (const q of queries) {
    const cached = readSearchCache(q, meta);
    if (cached && cached.length > 0) yield* tryList(cached);
    let fresh: SourceCandidate[] = [];
    let unavailable = false;
    try {
      const data: SourcesSearchResponse = await searchSourcesCached(q, 1, meta);
      if (data.available === false) {
        unavailable = true;
        lastMessage = t("Online sources are unavailable right now.", "Онлайн-источники сейчас недоступны.");
      } else {
        fresh = Array.isArray(data.candidates) ? data.candidates : [];
      }
    } catch {
      lastMessage = t("Could not search online sources.", "Не удалось выполнить поиск онлайн-источников.");
    }
    if (unavailable) continue;
    if (fresh.length > 0) {
      writeSearchCache(q, meta, fresh);
      yield* tryList(fresh);
    } else if (!lastMessage) {
      lastMessage = t("No online sources found for this title.", "Онлайн-источники для этого фильма не найдены.");
    }
  }
  yield {
    kind: "error",
    // «Источники не найдены» — только если поиск действительно ничего не дал.
    // Если потоки уже были выданы, но ни один не запустился, не подменяем причину
    // (отказ relay/ТВ, неподдерживаемая ссылка) сообщением об отсутствии источников.
    message: lastMessage || (yieldedStream
      ? t("None of the sources could be started. Try another one.", "Ни один из источников не удалось запустить. Попробуйте другой.")
      : t("No online sources found for this title.", "Онлайн-источники для этого фильма не найдены.")),
  };
}

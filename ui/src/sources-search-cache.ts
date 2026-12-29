import { cleanSourceMeta, searchSources, type SourceCandidate, type SourceSearchMeta, type SourcesSearchResponse } from "./plugins-api";

/* Кэш выдачи онлайн-источников в localStorage: прогретый или повторный запрос
   рисуется мгновенно (0 мс), свежий ответ сервера приходит фоном.
   Ключ включает квалификацию (тип/год/оригинальное название), иначе выдача
   старого фильма могла бы всплыть для нового сериала с тем же названием. */
const SEARCH_CACHE_PREFIX = "kadr.sources.search.v3:";
const SEARCH_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export function sourceMetaKey(meta?: SourceSearchMeta | null): string {
  const clean = cleanSourceMeta(meta);
  if (!clean) return "";
  return [
    clean.kind || "",
    clean.year || "",
    (clean.originalTitle || "").toLowerCase(),
    clean.titleId || "",
  ].join("|");
}

export function searchCacheKey(q: string, meta?: SourceSearchMeta | null): string {
  const tail = sourceMetaKey(meta);
  return SEARCH_CACHE_PREFIX + q.trim().toLowerCase() + (tail ? "|" + tail : "");
}

export function readSearchCache(q: string, meta?: SourceSearchMeta | null): SourceCandidate[] | null {
  try {
    if (typeof window === "undefined") return null;
    const key = searchCacheKey(q, meta);
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { at?: number; candidates?: SourceCandidate[] };
    if (!parsed || !Array.isArray(parsed.candidates) || !parsed.candidates.length) return null;
    if (typeof parsed.at !== "number" || Date.now() - parsed.at > SEARCH_CACHE_TTL_MS) {
      window.localStorage.removeItem(key);
      return null;
    }
    return parsed.candidates;
  } catch {
    return null;
  }
}

export function writeSearchCache(q: string, meta: SourceSearchMeta | null | undefined, candidates: SourceCandidate[]): void {
  if (!candidates.length) return;
  try {
    window.localStorage.setItem(searchCacheKey(q, meta), JSON.stringify({ at: Date.now(), candidates }));
  } catch {
    /* переполнение localStorage не должно ломать поиск */
  }
}

const inflight = new Map<string, Promise<SourcesSearchResponse>>();

/** Запросы первой страницы одного q+квалификации дедуплицируются (прогрев + панель). */
export function searchSourcesCached(q: string, pageNo = 1, meta?: SourceSearchMeta | null): Promise<SourcesSearchResponse> {
  if (pageNo !== 1) return searchSources(q, pageNo, {}, meta || undefined);
  const key = searchCacheKey(q, meta);
  const existing = inflight.get(key);
  if (existing) return existing;
  let entry: Promise<SourcesSearchResponse>;
  entry = searchSources(q, 1, {}, meta || undefined).finally(() => {
    if (inflight.get(key) === entry) inflight.delete(key);
  });
  inflight.set(key, entry);
  return entry;
}

/** Фоновый прогрев поиска при открытии страницы тайтла. */
export function prefetchSourcesSearch(qRaw: string, meta?: SourceSearchMeta | null): void {
  const q = qRaw.replace(/\s+/g, " ").trim();
  if (!q || typeof window === "undefined") return;
  if (readSearchCache(q, meta)) return;
  void searchSourcesCached(q, 1, meta)
    .then((data) => {
      if (data.available !== false && Array.isArray(data.candidates) && data.candidates.length) {
        writeSearchCache(q, meta, data.candidates);
      }
    })
    .catch(() => {
      /* фоновый прогрев: ошибки не показываем, панель повторит запрос сама */
    });
}

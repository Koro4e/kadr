import { useEffect, useSyncExternalStore } from "react";

/** Hash-based routes. All titles use encoded title ids (can contain ":"). */
export type Route =
  | { name: "home" }
  | { name: "catalog"; kind?: "movie" | "series" }
  | { name: "search" }
  | { name: "mine"; tab?: string }
  | { name: "tv" }
  | { name: "settings"; section?: string }
  | { name: "title"; id: string }
  | { name: "watch"; id: string; season?: number; episode?: number; position?: number; source?: string }
  | { name: "notfound"; raw: string };

export type ParsedHash = { path: string; query: URLSearchParams; raw: string };

let cachedRaw: string | null = null;
let cachedParsed: ParsedHash = { path: "/", query: new URLSearchParams(), raw: "" };

function readHash(): string {
  return typeof window === "undefined" ? "" : window.location.hash || "#/";
}

export function parseHash(raw: string): ParsedHash {
  if (raw === cachedRaw) return cachedParsed;
  const clean = raw.replace(/^#/, "") || "/";
  const qIndex = clean.indexOf("?");
  const pathPart = qIndex >= 0 ? clean.slice(0, qIndex) : clean;
  const queryPart = qIndex >= 0 ? clean.slice(qIndex + 1) : "";
  const path = "/" + pathPart.replace(/^\/+/, "").replace(/\/+$/, "");
  cachedParsed = { path: path === "/" ? "/" : path, query: new URLSearchParams(queryPart), raw };
  cachedRaw = raw;
  return cachedParsed;
}

export function parseRoute(raw: string): Route {
  const { path, query } = parseHash(raw);
  let malformed = false;
  const seg = path
    .split("/")
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        malformed = true;
        return s;
      }
    });
  // Сломанный percent-encoding — это битая ссылка, а не валидный id фильма:
  // отправляем такой маршрут в notfound (App Shell заменит его на главную).
  if (malformed) return { name: "notfound", raw: path };
  if (seg.length === 0) return { name: "home" };
  switch (seg[0]) {
    case "films":
      return { name: "catalog", kind: "movie" };
    case "series":
      return { name: "catalog", kind: "series" };
    case "catalog": {
      const k = query.get("kind");
      return { name: "catalog", kind: k === "movie" || k === "series" ? k : undefined };
    }
    case "search":
      return { name: "search" };
    case "mine":
      return { name: "mine", tab: query.get("tab") || undefined };
    case "tv":
      return { name: "tv" };
    case "settings":
      return { name: "settings", section: seg[1] || undefined };
    case "title":
      if (seg[1]) return { name: "title", id: seg[1] };
      break;
    case "watch": {
      if (seg[1]) {
        const season = numOrUndef(query.get("season"));
        const episode = numOrUndef(query.get("episode"));
        const position = numOrUndef(query.get("position"));
        const source = query.get("source") || undefined;
        return { name: "watch", id: seg[1], season, episode, position, source };
      }
      break;
    }
  }
  return { name: "notfound", raw: path };
}

function numOrUndef(value: string | null): number | undefined {
  if (value == null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function subscribe(cb: () => void): () => void {
  const onChange = () => {
    syncHistoryIndex();
    cb();
  };
  window.addEventListener("hashchange", onChange);
  window.addEventListener("popstate", onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
    window.removeEventListener("popstate", onChange);
  };
}

/**
 * Глубина истории приложения. history.length в WebView/новой вкладке включает
 * предыдущий документ (about:blank, внешнюю страницу), поэтому для кнопки
 * «Назад» нельзя опираться на него напрямую. Каждая запись, созданная внутри
 * приложения, помечается собственным индексом в history.state.
 */
const NAV_INDEX_KEY = "__kadrNavIndex";

let currentHistoryIndex = -1;

function readStampedIndex(state: unknown): number | null {
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  const value = (state as Record<string, unknown>)[NAV_INDEX_KEY];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function withStampedIndex(state: unknown, index: number): Record<string, unknown> {
  const next: Record<string, unknown> =
    state && typeof state === "object" && !Array.isArray(state) ? { ...(state as Record<string, unknown>) } : {};
  next[NAV_INDEX_KEY] = index;
  return next;
}

function writeStampedIndex(index: number, url?: string): void {
  try {
    window.history.replaceState(withStampedIndex(window.history.state, index), "", url ?? window.location.href);
    currentHistoryIndex = index;
  } catch {
    /* history.state недоступен — индекс не двигаем, сработает запасной маршрут к каталогу */
  }
}

/**
 * Вызывается при каждом изменении hash. Если новая запись ещё не помечена
 * (переход по обычной ссылке <a href="#/...">), она создана приложением поверх
 * последней известной и получает индекс на единицу больше. Первая запись в
 * чистом WebView/вкладке — корень цепочки (индекс 0), даже если history.length > 1.
 */
function syncHistoryIndex(): void {
  if (typeof window === "undefined") return;
  const stamped = readStampedIndex(window.history.state);
  if (stamped != null) {
    currentHistoryIndex = stamped;
    return;
  }
  writeStampedIndex(currentHistoryIndex < 0 ? 0 : currentHistoryIndex + 1);
}

/** Есть ли за текущим экраном другая страница именно этого приложения. */
export function canGoBackInApp(): boolean {
  if (typeof window === "undefined") return false;
  syncHistoryIndex();
  return currentHistoryIndex > 0;
}

/** Назад по внутренней истории, а на её корне — replace-переход на fallback. */
export function goBackOr(fallback: string): void {
  if (canGoBackInApp()) window.history.back();
  else navigate(fallback, { replace: true });
}

function getSnapshot(): string {
  return readHash();
}

/** Current parsed route + query. Re-renders only when the hash changes. */
export function useRoute(): { route: Route; query: URLSearchParams; raw: string } {
  if (typeof window !== "undefined") syncHistoryIndex();
  const raw = useSyncExternalStore(subscribe, getSnapshot, () => "#/");
  const parsed = parseHash(raw);
  return { route: parseRoute(raw), query: parsed.query, raw };
}

export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  const target = to.startsWith("#") ? to : `#${to.startsWith("/") ? "" : "/"}${to}`;
  if (opts.replace) {
    const url = `${window.location.pathname}${window.location.search}${target}`;
    // Замена экрана сохраняет глубину текущей записи и нашу пометку.
    writeStampedIndex(currentHistoryIndex < 0 ? 0 : currentHistoryIndex, url);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  } else if (window.location.hash !== target) {
    window.location.hash = target;
    syncHistoryIndex();
  }
}

/**
 * Тихая замена текущего адреса (без нового перехода) с сохранением пометки
 * истории: используется плеером при сбросе ?source=.
 */
export function replaceLocation(to: string): void {
  if (typeof window === "undefined") return;
  const target = to.startsWith("#") ? to : `#${to.startsWith("/") ? "" : "/"}${to}`;
  const url = `${window.location.pathname}${window.location.search}${target}`;
  try {
    writeStampedIndex(currentHistoryIndex < 0 ? 0 : currentHistoryIndex, url);
  } catch {
    /* noop */
  }
}

export function hrefFor(to: string): string {
  return to.startsWith("#") ? to : `#${to.startsWith("/") ? "" : "/"}${to}`;
}

export function titleHref(id: string): string {
  return `/title/${encodeURIComponent(id)}`;
}

export function watchHref(id: string, opts: { season?: number; episode?: number; position?: number; source?: string } = {}): string {
  const q = new URLSearchParams();
  if (opts.season != null) q.set("season", String(opts.season));
  if (opts.episode != null) q.set("episode", String(opts.episode));
  if (opts.position != null && opts.position > 5) q.set("position", String(Math.floor(opts.position)));
  // Провайдер выбранный в шите «Выберите источник» (виден в адресе и переживает перезагрузку вкладки).
  if (opts.source) q.set("source", opts.source);
  const qs = q.toString();
  return `/watch/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`;
}

/** Scroll to top whenever the path (not the query) changes. */
export function useScrollOnNavigate(raw: string): void {
  const pathKey = parseHash(raw).path;
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
  }, [pathKey]);
}

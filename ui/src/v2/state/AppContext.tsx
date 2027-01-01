import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ApiProgress, ApiTitle, Lang } from "../../data";
import { displayTitle } from "../../data";
import { useTvCast } from "../../cast/useTvCast";
import {
  buildOnlineCastLoad,
  castErrorText,
  castLoadTooLarge,
  fetchOnlineCastEpisodes,
  isCloudCastMode,
  probeCloudTvMedia,
  type CastEpisode,
  type CastLoad,
} from "../../cast/cast";
import { resolveOnlineStreams } from "../../online-autoplay";
import {
  deleteFavorite,
  deleteRating,
  deleteWatchlist,
  errorText,
  fetchBootstrap,
  fetchCatalog,
  fetchContinue,
  fetchTitle,
  patchSettings,
  putFavorite,
  putRating,
  putWatchlist,
  type ApiEpisode,
  type BootstrapV2,
  type ContinueEntry,
  type PersonalRating,
  type ServerSettings,
} from "../lib/api";
import { navigate, watchHref } from "../lib/router";
import { readPrefs, setOutputMode, usePrefs, type OutputMode } from "../lib/prefs";

/* ── public types ─────────────────────────────────────────── */

export type PlayOptions = {
  season?: number;
  episode?: number;
  position?: number;
  episodes?: ApiEpisode[];
  /** Явный источник из шита «Выберите источник»: играет только он (id кандидата/провайдер). */
  preferred?: { candidateId?: string; provider?: string };
};

export type TvPlayIntent = PlayOptions & { titleId: string; title?: ApiTitle };

export type TvCastStatus = {
  busy: boolean;
  titleId: string | null;
  error: string | null;
};

export type TvSheetReason = "mode" | "play" | "pair" | null;

type AppContextValue = {
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  catalog: ApiTitle[];
  catalogById: Map<string, ApiTitle>;
  catalogTotal: number;
  settings: ServerSettings;
  lang: Lang;
  ru: boolean;
  tr: (ruText: string, enText: string) => string;
  updateSettings: (patch: Partial<ServerSettings>) => Promise<void>;
  continueList: ContinueEntry[];
  refreshContinue: () => Promise<void>;
  favorites: Set<string>;
  personalTitleById: Map<string, ApiTitle>;
  toggleFavorite: (titleId: string) => Promise<void>;
  watchlistIds: Set<string>;
  toggleWatchlist: (titleId: string) => Promise<void>;
  ratings: Record<string, PersonalRating>;
  rateTitle: (titleId: string, patch: { rating?: number | null; watched?: boolean }) => Promise<void>;
  progress: ApiProgress[];
  refreshProgress: () => Promise<void>;
  resetLocalState: () => Promise<void>;
  output: OutputMode;
  setOutput: (mode: OutputMode) => void;
  cast: ReturnType<typeof useTvCast>;
  tvCastStatus: TvCastStatus;
  clearTvCastError: () => void;
  tvSheetOpen: boolean;
  tvSheetReason: TvSheetReason;
  openTvSheet: (reason?: TvSheetReason) => void;
  closeTvSheet: () => void;
  pendingTv: TvPlayIntent | null;
  setPendingTv: (intent: TvPlayIntent | null) => void;
  startPlay: (title: ApiTitle, opts?: PlayOptions) => void;
  startTvPlay: (intent: TvPlayIntent) => Promise<boolean>;
  toastMessage: string | null;
  toast: (message: string) => void;
};

const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside <AppProvider>");
  return ctx;
}

const FALLBACK_SETTINGS: ServerSettings = {
  language: "ru",
  resume_from_position: true,
  subtitles_enabled: true,
  autoplay_next: true,
  playback_speed: 1,
};

const EMPTY_LOAD: CastLoad = { item: { title: "" }, stream: { sources: [], kind: "mp4", protocol: "mp4" } };
void EMPTY_LOAD;

/** Identity of a TV play request: used to dedupe repeated taps/effects. */
function tvIntentKey(intent: TvPlayIntent): string {
  return [
    intent.titleId,
    intent.season ?? "",
    intent.episode ?? "",
    typeof intent.position === "number" ? Math.round(intent.position * 1000) : "",
    intent.preferred?.candidateId ?? "",
    intent.preferred?.provider ?? "",
  ].join("|");
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<ApiTitle[]>([]);
  const [catalogTotal, setCatalogTotal] = useState(0);
  const [settings, setSettings] = useState<ServerSettings>(FALLBACK_SETTINGS);
  const [continueList, setContinueList] = useState<ContinueEntry[]>([]);
  const [progress, setProgress] = useState<ApiProgress[]>([]);
  const [favorites, setFavorites] = useState<Set<string>>(new Set());
  const [watchlistIds, setWatchlistIds] = useState<Set<string>>(new Set());
  const [ratings, setRatings] = useState<Record<string, PersonalRating>>({});
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  const prefs = usePrefs();
  const output = prefs.output;
  const cast = useTvCast();
  const castRef = useRef(cast);
  castRef.current = cast;

  const [tvSheetOpen, setTvSheetOpen] = useState(false);
  const [tvSheetReason, setTvSheetReason] = useState<TvSheetReason>(null);
  const [pendingTv, setPendingTv] = useState<TvPlayIntent | null>(null);
  const [tvCastStatus, setTvCastStatus] = useState<TvCastStatus>({ busy: false, titleId: null, error: null });
  const tvRunRef = useRef(0);
  // Key + run id of the TV load currently being prepared, so the same queued
  // intent is never sent twice and stale runs cannot clear a newer busy state.
  const tvInFlightRef = useRef<{ key: string; runId: number } | null>(null);
  // `${receiverId}|${intentKey}` already attempted automatically. Reset only on
  // a new user action (retry), another receiver, or a successful launch.
  const tvAutoSentRef = useRef("");

  const lang: Lang = settings.language === "en" ? "en" : "ru";
  const ru = lang === "ru";
  const tr = useCallback((ruText: string, enText: string) => (lang === "ru" ? ruText : enText), [lang]);

  const toast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMessage(null), 3200);
  }, []);

  useEffect(() => () => {
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
  }, []);

  const catalogById = useMemo(() => {
    const map = new Map<string, ApiTitle>();
    for (const t of catalog) map.set(t.id, t);
    return map;
  }, [catalog]);

  /**
   * Titles that personal lists (favorites / later / ratings) refer to but the
   * local library does not contain: TMDB catalog-only titles or entries whose
   * title is temporarily missing. Filled lazily by id from `/api/titles/{id}`
   * so «Моё» can render the very same cards as the catalog.
   */
  const [personalTitles, setPersonalTitles] = useState<Record<string, ApiTitle>>({});
  const personalTitlesRef = useRef<Record<string, ApiTitle>>({});
  personalTitlesRef.current = personalTitles;
  const pendingTitleLoadsRef = useRef<Set<string>>(new Set());

  const loadPersonalTitle = useCallback(async (titleId: string) => {
    if (catalogById.has(titleId) || personalTitlesRef.current[titleId]) return;
    if (pendingTitleLoadsRef.current.has(titleId)) return;
    pendingTitleLoadsRef.current.add(titleId);
    try {
      const detail = await fetchTitle(titleId);
      if (detail?.title?.id) {
        setPersonalTitles((prev) => (prev[detail.title.id] ? prev : { ...prev, [detail.title.id]: detail.title }));
      }
    } catch {
      /* the title may be gone or the provider offline; the shelf simply skips it */
    } finally {
      pendingTitleLoadsRef.current.delete(titleId);
    }
  }, [catalogById]);

  /** Map id → title for every personal shelf: local catalog first, then resolved extras. */
  const personalTitleById = useMemo(() => {
    const map = new Map<string, ApiTitle>();
    for (const [id, title] of Object.entries(personalTitles)) map.set(id, title);
    for (const [id, title] of catalogById) map.set(id, title);
    return map;
  }, [catalogById, personalTitles]);

  useEffect(() => {
    const ids = new Set<string>([
      ...Array.from(favorites),
      ...Array.from(watchlistIds),
      ...Object.keys(ratings),
    ]);
    for (const id of ids) {
      if (!catalogById.has(id) && !personalTitlesRef.current[id]) void loadPersonalTitle(id);
    }
  }, [favorites, watchlistIds, ratings, catalogById, loadPersonalTitle]);

  const loadFullCatalog = useCallback(async (base?: ApiTitle[]) => {
    try {
      const res = await fetchCatalog({ limit: 500 });
      const items = Array.isArray(res.items) ? res.items : [];
      if (items.length) {
        setCatalog(items);
        setCatalogTotal(typeof res.total === "number" ? res.total : items.length);
        return;
      }
    } catch {
      /* fall through to bootstrap catalog */
    }
    if (base) {
      setCatalog(base);
      setCatalogTotal(base.length);
    }
  }, []);

  const refreshPersonal = useCallback(async () => {
    try {
      const [wl, rt] = await Promise.all([
        fetch("/api/watchlist").then((r) => (r.ok ? r.json() : null)),
        fetch("/api/ratings").then((r) => (r.ok ? r.json() : null)),
      ]);
      const wlIds: string[] = [];
      for (const raw of (wl?.items || []) as Array<Record<string, unknown>>) {
        const entry = (raw?.entry as Record<string, unknown> | undefined) || raw;
        if (typeof entry?.title_id === "string") wlIds.push(entry.title_id);
      }
      setWatchlistIds(new Set(wlIds));
      const map: Record<string, PersonalRating> = {};
      for (const row of (rt?.items || []) as PersonalRating[]) {
        if (row && typeof row.title_id === "string") map[row.title_id] = row;
      }
      setRatings(map);
    } catch {
      /* personal shelves degrade gracefully on older servers */
    }
  }, []);

  const refreshContinue = useCallback(async () => {
    try {
      const res = await fetchContinue();
      const raw = (res as unknown as { items?: unknown; continue?: unknown }).items ?? (res as unknown as { continue?: unknown }).continue;
      if (Array.isArray(raw)) {
        const list = raw.filter((e): e is ContinueEntry => Boolean(e && typeof e === "object" && "title" in e && "progress" in e));
        setContinueList(list);
        setProgress(list.map((e) => e.progress));
      }
    } catch {
      /* keep the bootstrap snapshot */
    }
  }, []);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const boot: BootstrapV2 = await fetchBootstrap();
      const baseCatalog = Array.isArray(boot.catalog) ? boot.catalog : [];
      setCatalog(baseCatalog);
      setCatalogTotal(boot.catalog_total ?? baseCatalog.length);
      setSettings({ ...FALLBACK_SETTINGS, ...boot.settings });
      setContinueList(Array.isArray(boot.continue) ? boot.continue : []);
      setProgress((Array.isArray(boot.continue) ? boot.continue : []).map((e) => e.progress));
      setFavorites(new Set(Array.isArray(boot.favorites) ? boot.favorites : []));
      setWatchlistIds(new Set(Array.isArray(boot.watchlist) ? (boot.watchlist as unknown[]).filter((x): x is string => typeof x === "string") : []));
      const rmap: Record<string, PersonalRating> = {};
      for (const row of boot.personal_ratings || []) {
        if (row && typeof row.title_id === "string") rmap[row.title_id] = row;
      }
      setRatings(rmap);
      void loadFullCatalog(baseCatalog);
      void refreshPersonal();
    } catch (e) {
      setError(errorText(e, "Не удалось загрузить данные KADR"));
    } finally {
      setLoading(false);
    }
  }, [loadFullCatalog, refreshPersonal]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // reflect reduced-motion preference on <html> for CSS
  useEffect(() => {
    document.documentElement.dataset.reducedMotion = settings.reduced_motion ? "true" : "false";
  }, [settings.reduced_motion]);

  const updateSettings = useCallback(async (patch: Partial<ServerSettings>) => {
    const before = settings;
    setSettings((prev) => ({ ...prev, ...patch }));
    try {
      const saved = await patchSettings(patch);
      if (saved && typeof saved === "object") setSettings((prev) => ({ ...FALLBACK_SETTINGS, ...prev, ...saved }));
    } catch (e) {
      setSettings(before);
      toast(errorText(e, "Не удалось сохранить настройку"));
      throw e;
    }
  }, [settings, toast]);

  const toggleFavorite = useCallback(async (titleId: string) => {
    const was = favorites.has(titleId);
    setFavorites((prev) => {
      const next = new Set(prev);
      if (was) next.delete(titleId);
      else next.add(titleId);
      return next;
    });
    try {
      if (was) await deleteFavorite(titleId);
      else {
        await putFavorite(titleId);
        if (!catalogById.has(titleId)) void loadPersonalTitle(titleId);
      }
      toast(was ? "Удалено из избранного" : "Добавлено в избранное");
    } catch (e) {
      setFavorites((prev) => {
        const next = new Set(prev);
        if (was) next.add(titleId);
        else next.delete(titleId);
        return next;
      });
      toast(errorText(e, "Не удалось обновить избранное"));
    }
  }, [favorites, toast, catalogById, loadPersonalTitle]);

  const toggleWatchlist = useCallback(async (titleId: string) => {
    const was = watchlistIds.has(titleId);
    setWatchlistIds((prev) => {
      const next = new Set(prev);
      if (was) next.delete(titleId);
      else next.add(titleId);
      return next;
    });
    try {
      if (was) await deleteWatchlist(titleId);
      else {
        await putWatchlist(titleId);
        if (!catalogById.has(titleId)) void loadPersonalTitle(titleId);
      }
      toast(was ? "Убрано из «Смотреть позже»" : "Добавлено в «Смотреть позже»");
    } catch (e) {
      setWatchlistIds((prev) => {
        const next = new Set(prev);
        if (was) next.add(titleId);
        else next.delete(titleId);
        return next;
      });
      toast(errorText(e, "Не удалось обновить список"));
    }
  }, [watchlistIds, toast, catalogById, loadPersonalTitle]);

  const rateTitle = useCallback(async (titleId: string, patch: { rating?: number | null; watched?: boolean }) => {
    const before = ratings[titleId];
    try {
      if (patch.rating === null && patch.watched === undefined) {
        await deleteRating(titleId);
        setRatings((prev) => {
          const next = { ...prev };
          delete next[titleId];
          return next;
        });
        return;
      }
      const res = await putRating(titleId, patch);
      setRatings((prev) => ({ ...prev, [titleId]: { ...res, title_id: titleId } }));
      if (!catalogById.has(titleId)) void loadPersonalTitle(titleId);
    } catch (e) {
      if (before) setRatings((prev) => ({ ...prev, [titleId]: before }));
      toast(errorText(e, "Не удалось сохранить оценку"));
    }
  }, [ratings, toast, catalogById, loadPersonalTitle]);

  const clearTvCastError = useCallback(() => setTvCastStatus((s) => (s.error ? { ...s, error: null } : s)), []);

  const openTvSheet = useCallback((reason: TvSheetReason = "mode") => {
    setTvSheetReason(reason);
    setTvSheetOpen(true);
    castRef.current.openLayer();
    // If exactly one LAN TV is waiting for a controller, pair with it while the
    // sheet is open and let the pending-film effect start playback right away.
    castRef.current.requestAutoClaim();
  }, []);

  const closeTvSheet = useCallback(() => {
    setTvSheetOpen(false);
    setTvSheetReason(null);
    castRef.current.closeLayer();
    castRef.current.cancelAutoClaim();
  }, []);

  /** Resolve the best online stream and send it to the linked TV. */
  const startTvPlay = useCallback(async (intent: TvPlayIntent): Promise<boolean> => {
    const c = castRef.current;
    const receiver = c.activeReceiver;
    if (!c.linked || !receiver || receiver.online === false) {
      setPendingTv(intent);
      openTvSheet("play");
      return false;
    }
    const key = `${receiver.id}|${tvIntentKey(intent)}`;
    if (tvInFlightRef.current && tvInFlightRef.current.key === key && tvInFlightRef.current.runId === tvRunRef.current) {
      // Same request is already being prepared: ignore the duplicate tap/effect.
      return false;
    }
    const runId = ++tvRunRef.current;
    tvInFlightRef.current = { key, runId };
    tvAutoSentRef.current = key;
    // Keep the intent while the stream is being prepared: if resolution or the
    // load fails the film stays queued and the TV tab offers «Повторить».
    setPendingTv(intent);
    setTvCastStatus({ busy: true, titleId: intent.titleId, error: null });
    navigate("/tv");

    let title = intent.title || catalogById.get(intent.titleId);
    let episodes = intent.episodes || [];
    try {
      if (!title || !episodes.length) {
        const detail = await fetchTitle(intent.titleId);
        title = title || detail.title;
        if (!episodes.length) episodes = detail.episodes || [];
      }
      if (!title) throw new Error("Фильм не найден в каталоге");
      const isSeries = title.kind === "series";
      const season = intent.season ?? (isSeries ? 1 : undefined);
      const episode = intent.episode ?? (isSeries ? 1 : undefined);
      const titleName = displayTitle(title, lang);
      const baseOpts = {
        title: titleName,
        originalTitle: title.original_title || undefined,
        year: title.year ? String(title.year) : undefined,
        titleId: title.id,
        ru,
        t: (en: string, ruText: string) => (ru ? ruText : en),
        episode: isSeries && season != null && episode != null ? { season, episode } : undefined,
        series: isSeries,
        kind: title.kind,
      };
      let preferred = intent.preferred;
      let lastError = "";
      // В облачном режиме выбранный источник может быть заблокирован CDN для relay.
      // Тогда один раз перезапускаем автоподбор (без preferred), чтобы найти рабочий.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let retryAuto = false;
        const streams = resolveOnlineStreams({ ...baseOpts, preferred });
        for await (const item of streams) {
        if (runId !== tvRunRef.current) return false;
        if (item.kind === "error") {
          // Конкретная причина (отказ relay, загрузки ТВ, пустой ответ движка) важнее
          // общего «источники не найдены» в конце потока кандидатов.
          lastError = lastError || item.message || lastError;
          break;
        }
        const stream = item.stream;
        const pluginId = stream.pluginId || "";
        let castEpisodes: CastEpisode[] = [];
        if (
          isSeries &&
          (pluginId === "org.kadr.lordfilm" || pluginId === "org.kadr.kinobase") &&
          stream.itemId
        ) {
          const ctrl = new AbortController();
          const timer = window.setTimeout(() => ctrl.abort(), 3500);
          try {
            const rows = await fetchOnlineCastEpisodes(pluginId, stream.itemId, ctrl.signal);
            castEpisodes = (rows || []).map((row) => ({
              season: row.season ?? 1,
              episode: row.episode ?? 1,
              title: row.title || undefined,
            }));
          } catch {
            castEpisodes = [];
          } finally {
            window.clearTimeout(timer);
          }
        }
        const epRow = isSeries ? episodes.find((e) => e.season === season && e.episode === episode) : undefined;
        const epTitle = epRow && epRow.title
          ? typeof epRow.title === "string"
            ? epRow.title
            : epRow.title[lang] || epRow.title.ru || epRow.title.en || ""
          : "";
        const subtitle = epTitle && !/^Серия\s+\d+$/i.test(epTitle) ? epTitle : undefined;
        let load = buildOnlineCastLoad(
          stream,
          {
            title: titleName,
            subtitle,
            year: title.year ? String(title.year) : undefined,
            titleId: title.id,
            kind: title.kind,
            sourceLabel: [stream.provider, stream.qualityText].filter(Boolean).join(" · ") || undefined,
          },
          { startPosition: intent.position, episodes: castEpisodes },
        );
        if (!load) {
          lastError = "Источник не дал ссылку для воспроизведения";
          continue;
        }
        if (castLoadTooLarge(load)) {
          load = buildOnlineCastLoad(
            stream,
            {
              title: titleName,
              subtitle,
              year: title.year ? String(title.year) : undefined,
              titleId: title.id,
              kind: title.kind,
              sourceLabel: [stream.provider, stream.qualityText].filter(Boolean).join(" · ") || undefined,
            },
            { startPosition: intent.position },
          );
        }
        if (!load) continue;
        if (isCloudCastMode()) {
          // Проверяем, что relay реально отдаёт поток (блокировки CDN для Cloudflare
          // видны только здесь: /load такой поток принимает, а ТВ потом не грузит его).
          const probe = await probeCloudTvMedia(load);
          if (runId !== tvRunRef.current) return false;
          if (!probe.ok) {
            lastError = ru
              ? `Источник не проходит через облачный ТВ (CDN ответил ${probe.status || "ошибка"}).`
              : `This source does not work through cloud TV (CDN responded ${probe.status || "error"}).`;
            if (preferred && attempt === 0) {
              retryAuto = true;
              break;
            }
            continue;
          }
        }
        const res = await c.loadFor(receiver.id, load);
        if (runId !== tvRunRef.current) return false;
        if (res.ok) {
          // load may arrive on a TV that stayed idle or paused (older receiver,
          // restored session): nudge it with an explicit play. Frames are sent
          // in order over the same socket, so play always follows load.
          await c.command({ command: "play" }, receiver.id);
          if (runId !== tvRunRef.current) return false;
          tvAutoSentRef.current = "";
          tvInFlightRef.current = null;
          setPendingTv(null);
          setTvCastStatus({ busy: false, titleId: intent.titleId, error: null });
          return true;
        }
        lastError = castErrorText(res.error || "", ru) || res.error || "Телевизор не принял поток";
        }
        if (retryAuto) {
          preferred = undefined;
          toast(ru ? "Выбранный источник не работает через облачный ТВ — пробуем другой." : "The chosen source does not work through cloud TV — trying another one.");
          continue;
        }
        break;
      }
      if (runId !== tvRunRef.current) return false;
      if (tvInFlightRef.current && tvInFlightRef.current.runId === runId) tvInFlightRef.current = null;
      setTvCastStatus({ busy: false, titleId: intent.titleId, error: lastError || "Не удалось найти онлайн-источник для этого фильма" });
      return false;
    } catch (e) {
      if (runId !== tvRunRef.current) return false;
      if (tvInFlightRef.current && tvInFlightRef.current.runId === runId) tvInFlightRef.current = null;
      setTvCastStatus({ busy: false, titleId: intent.titleId, error: errorText(e, "Не удалось отправить видео на телевизор") });
      return false;
    }
  }, [catalogById, lang, ru, openTvSheet, toast]);

  // A queued film starts as soon as a TV becomes linked AND online — after
  // one-tap auto pairing, after entering the code on the TV tab, or when an
  // offline TV reconnects. Runs at most once per receiver+intent automatically;
  // if it fails the intent stays queued and the remote/button offers a retry.
  useEffect(() => {
    const intent = pendingTv;
    if (!intent) return;
    const c = castRef.current;
    const rec = c.activeReceiver;
    if (!c.linked || !rec || rec.online === false) return;
    const key = `${rec.id}|${tvIntentKey(intent)}`;
    if (tvAutoSentRef.current === key) return;
    tvAutoSentRef.current = key;
    void startTvPlay(intent);
  }, [pendingTv, cast.linked, cast.activeReceiver?.id, cast.activeReceiver?.online, startTvPlay]);

  const startPlay = useCallback((title: ApiTitle, opts: PlayOptions = {}) => {
    const mode = readPrefs().output;
    if (mode === "tv") {
      void startTvPlay({ titleId: title.id, title, ...opts });
      return;
    }
    navigate(watchHref(title.id, { season: opts.season, episode: opts.episode, position: opts.position, source: opts.preferred?.provider }));
  }, [startTvPlay]);

  const setOutput = useCallback((mode: OutputMode) => {
    if (mode === "tv") {
      // Switching to TV while on /watch (e.g. "Смотреть на ТВ" in the player): rewrite
      // the current history entry to the TV remote so Back never returns to a dead player.
      const hash = window.location.hash || "";
      if (hash.startsWith("#/watch")) {
        navigate("/tv", { replace: true });
      }
    }
    setOutputMode(mode);
    if (mode === "device") {
      // Cancel any pending preparation so its late result can't resurrect a TV run.
      tvRunRef.current += 1;
      tvInFlightRef.current = null;
      tvAutoSentRef.current = "";
      setPendingTv(null);
      setTvCastStatus({ busy: false, titleId: null, error: null });
    } else {
      // Switching the output to TV should pick up a waiting LAN TV right away.
      // Explicit user gesture: allow auto-pairing again (fresh request), even
      // if this TV was recently released by the user.
      castRef.current.requestAutoClaimFresh();
    }
  }, []);

  const resetLocalState = useCallback(async () => {
    setContinueList([]);
    setProgress([]);
    setFavorites(new Set());
    setWatchlistIds(new Set());
    setRatings({});
    await reload();
  }, [reload]);

  const value = useMemo<AppContextValue>(() => ({
    loading,
    error,
    reload,
    catalog,
    catalogById,
    catalogTotal,
    settings,
    lang,
    ru,
    tr,
    updateSettings,
    continueList,
    refreshContinue,
    favorites,
    personalTitleById,
    toggleFavorite,
    watchlistIds,
    toggleWatchlist,
    ratings,
    rateTitle,
    progress,
    refreshProgress: refreshContinue,
    resetLocalState,
    output,
    setOutput,
    cast,
    tvCastStatus,
    clearTvCastError,
    tvSheetOpen,
    tvSheetReason,
    openTvSheet,
    closeTvSheet,
    pendingTv,
    setPendingTv,
    startPlay,
    startTvPlay,
    toastMessage,
    toast,
  }), [
    loading, error, reload, catalog, catalogById, catalogTotal, settings, lang, ru, tr, updateSettings,
    continueList, refreshContinue, favorites, personalTitleById, toggleFavorite, watchlistIds, toggleWatchlist, ratings, rateTitle,
    progress, resetLocalState, output, setOutput, cast, tvCastStatus, clearTvCastError, tvSheetOpen, tvSheetReason,
    openTvSheet, closeTvSheet, pendingTv, startPlay, startTvPlay, toastMessage, toast,
  ]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

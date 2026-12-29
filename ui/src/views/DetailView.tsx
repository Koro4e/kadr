import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Check, Clapperboard, Layers, Play, Plus, Star, WandSparkles, X } from "lucide-react";
import { PeopleSheet } from "../components/PeopleSheet";
import { TrailerGallery } from "../components/TrailerGallery";
import { TrailerModal } from "../components/TrailerModal";
import { usableBackdrops, useTitleMedia } from "../components/TrailerMedia";
import type { Lang } from "../data";
import type { RailCard } from "../model";
import { HeroBackdrop, PosterArt } from "../Artwork";
import { PosterCard } from "../components/Cards";
import { TmdbCredit } from "../components/Bits";
import { WatchProviders } from "../components/WatchProviders";
import { SourcesPanel, sourceQueryFor, type OnlinePlayback } from "../components/SourcesPanel";
import { prefetchSourcesSearch } from "../sources-search-cache";
import { prefetchOnlineStream } from "../online-autoplay";
import { AddToCollectionButton, TitleTagsBlock } from "../components/CollectionsDetail";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

export type DetailEpisode = {
  id: string;
  season: number | null;
  episode: number | null;
  code: string;
  title: string;
  facts: string;
  synopsis: string;
  still: string | null;
};

export type DetailFact = { label: string; value: string };

type RecommendationsState = {
  status: "idle" | "loading" | "ready" | "unavailable";
  items: RailCard[];
  note: string;
  /** Строка-причина для локальной подборки «Ещё из вашей библиотеки». */
  similarReason?: string;
  /** Строка-причина для TMDB-подборки (только реальные сигналы или нейтральная правда). */
  reason?: string;
};

type DetailViewProps = {
  t: (en: string, ru: string) => string;
  lang: Lang;
  ru: boolean;
  title: string;
  originalTitle: string;
  backdrop?: string | null;
  poster?: string | null;
  kind: "movie" | "series";
  rating: number | null;
  year: string;
  runtime: string;
  genres: string[];
  synopsis: string;
  isSaved: boolean;
  primaryLabel: string;
  onPrimary: () => void;
  onSave: () => void;
  onSource: () => void;
  /** Visible label next to the sources icon (the icon alone was cryptic). */
  sourceLabel?: string;
  onBack: () => void;
  progressPct: number;
  progressText: string;
  /** Метка сохранённого прогресса («S1 E5») для выбора сезона по умолчанию. */
  resumeEpisode?: string;
  /** Всего сезонов по данным каталога (список серий может быть загружен не полностью). */
  seriesSeasons?: number;
  tabs: { key: string; label: string }[];
  activeTab: string;
  onTab: (key: string) => void;
  aboutLabel: string;
  kindFact: string;
  director: string;
  cast: string;
  facts: DetailFact[];
  episodes: DetailEpisode[];
  episodesLoading: boolean;
  episodesFailed: boolean;
  similar: RailCard[];
  onOpenSimilar: (card: RailCard) => void;
  recommendations: RecommendationsState;
  onOpen: (card: RailCard) => void;
  onSetTab: (key: string) => void;
  onPlayEpisode?: (episode: DetailEpisode) => void;
  /** Catalog id used to look up legal watch offers (TMDB/JustWatch). */
  titleId?: string | null;
  /** TMDB-only catalogue title: full detail page, but no local-file actions. */
  catalogOnly?: boolean;
  /** Known external ids (imdb/tmdb/tvdb) for the "Уточнить метаданные" control. */
  externalIds?: unknown;
  /** Opens the manual TMDB match dialog. */
  onRefine?: () => void;
  /** True while the match dialog is open: the page underneath is inert. */
  inert?: boolean;
  /** task-52: открыть прямой онлайн-поток (MP4/WebM) в текущем плеере KADR. */
  onWatchOnline?: (stream: OnlinePlayback) => void;
  /** Opens another local title (filmography “In your library”). */
  onOpenTitle?: (titleId: string) => void;
  /** F1 (task-60): закладка «Смотреть позже» (отдельно от «В мой список» = избранное). */
  watchlistControl?: ReactNode;
  /** F1 (task-60): блок «Ваша оценка»: «Смотрел(а)» + звёзды 1–10. */
  ratingBlock?: ReactNode;
  /** task-65 (F6): бейдж «Новая серия» + дата следующего эпизода (только для будущих дат). */
  airingNote?: ReactNode;
};

/** «3 серии» / «3 episodes» — русские множественные формы без Intl-зависимостей. */
function episodesWord(n: number, ru: boolean): string {
  if (!ru) return n === 1 ? "episode" : "episodes";
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return "серия";
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "серии";
  return "серий";
}

function seasonsWord(n: number, ru: boolean): string {
  if (!ru) return n === 1 ? "season" : "seasons";
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return "сезон";
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "сезона";
  return "сезонов";
}

function EpisodeStill({ url, code, ru }: { url: string | null; code: string; ru: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  const numeric = /(?:E|Э|серия\s*|episode\s*)(\d+)\s*$/i.exec(code)?.[1];
  if (url && failed !== url) {
    return (
      <img
        className="ep-still-img nx-dv-ep-img"
        src={url}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setFailed(url)}
      />
    );
  }
  return (
    <span className="nx-dv-ep-fallback" aria-hidden="true">
      {numeric ? <b>{numeric.padStart(2, "0")}</b> : code ? <small>{code}</small> : <Clapperboard size={20} />}
      <small className="nx-dv-ep-fallback-word">{ru ? "Серия" : "Episode"}</small>
    </span>
  );
}

/** Episode titles that only repeat the number ("Серия 1") are not shown twice. */
function realEpisodeTitle(ep: DetailEpisode): string {
  const title = (ep.title || "").trim();
  if (!title || title === ep.code) return "";
  if (/^(серия|эпизод|episode|ep)\s*\d+$/i.test(title)) return "";
  return title;
}

export function DetailView(props: DetailViewProps) {
  const { t, lang, ru, activeTab } = props;
  // F3 (task-62): TMDB videos/images/cast ids for this title. The hook is
  // unconditional and returns empty data until (or unless) the API answers.
  const media = useTitleMedia(props.titleId);
  // Прогрев онлайн-поиска сразу при открытии страницы тайтла: к клику по
  // «Источники» выдача уже в кэше и рисуется мгновенно.
  const prefetchQuery = sourceQueryFor(props.title || "");
  const prefetchOriginalQuery = sourceQueryFor(props.originalTitle || "");
  const prefetchMeta = {
    year: props.year && /^(18|19|20)\d{2}$/.test(props.year.trim()) ? props.year.trim() : undefined,
    kind: props.kind === "series" ? ("series" as const) : props.kind === "movie" ? ("movie" as const) : undefined,
    originalTitle: prefetchOriginalQuery || undefined,
    titleId: props.titleId || undefined,
  };
  useEffect(() => {
    if (prefetchQuery) prefetchSourcesSearch(prefetchQuery, prefetchMeta);
    if (prefetchOriginalQuery && prefetchOriginalQuery.toLowerCase() !== prefetchQuery.toLowerCase()) {
      prefetchSourcesSearch(prefetchOriginalQuery, prefetchMeta);
    }
    // Первичный старт: пока пользователь читает страницу тайтла, заранее ищем
    // источник, резолвим лучший поток и греем его плейлисты/первые сегменты.
    const resume = /S(\d+)\s*E(\d+)/i.exec(props.resumeEpisode || "");
    const episode = resume ? { season: Number(resume[1]), episode: Number(resume[2]) } : undefined;
    prefetchOnlineStream({
      title: props.title || "",
      originalTitle: props.originalTitle || "",
      year: props.year && props.year !== "—" ? props.year : undefined,
      titleId: props.titleId || undefined,
      ru: props.ru,
      t: props.t,
      episode,
      series: props.kind === "series",
      kind: props.kind === "series" ? "series" : props.kind === "movie" ? "movie" : undefined,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefetchQuery, prefetchOriginalQuery, props.titleId, props.kind, props.resumeEpisode, props.ru]);
  const [trailerOpen, setTrailerOpen] = useState(false);
  const [episodeSeasonKey, setEpisodeSeasonKey] = useState<string | null>(null);
  useEffect(() => {
    setEpisodeSeasonKey(null);
  }, [props.titleId]);
  const [person, setPerson] = useState<{ id: number; name: string } | null>(null);
  // Битые фото TMDB: убираем <img> из разметки, чтобы остались инициалы.
  const [failedPhotos, setFailedPhotos] = useState<Set<string>>(() => new Set());
  // «Онлайн-источники» — панель, выезжающая справа поверх страницы тайтла.
  // Под ней остаётся последняя открытая вкладка (обычно «О сериале»/«Серии»).
  const sourcesOpen = activeTab === "sources";
  const fallbackTab = props.tabs.find((tab) => tab.key !== "sources")?.key ?? "about";
  const lastTabRef = useRef(fallbackTab);
  if (activeTab !== "sources" && props.tabs.some((tab) => tab.key === activeTab)) {
    lastTabRef.current = activeTab;
  }
  const bodyTabCandidate = sourcesOpen ? lastTabRef.current : activeTab;
  const bodyTab = props.tabs.some((tab) => tab.key === bodyTabCandidate) ? bodyTabCandidate : fallbackTab;
  const [drawerState, setDrawerState] = useState<"closed" | "open" | "closing">(sourcesOpen ? "open" : "closed");
  const drawerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (sourcesOpen) {
      setDrawerState("open");
      return;
    }
    setDrawerState((state) => (state === "open" ? "closing" : state));
  }, [sourcesOpen]);
  useEffect(() => {
    if (drawerState !== "closing") return;
    const timer = window.setTimeout(() => setDrawerState("closed"), 200);
    return () => window.clearTimeout(timer);
  }, [drawerState]);
  useEffect(() => {
    if (drawerState !== "open") return;
    // Пока панель открыта, страница под ней не скроллится и не ловит фокус.
    const pane = document.querySelector<HTMLElement>(".main-pane");
    const layer = document.querySelector<HTMLElement>(".detail-layer");
    pane?.style.setProperty("overflow-y", "hidden", "important");
    layer?.style.setProperty("overflow-y", "hidden", "important");
    const frame = window.requestAnimationFrame(() => drawerRef.current?.focus({ preventScroll: true }));
    return () => {
      window.cancelAnimationFrame(frame);
      pane?.style.removeProperty("overflow-y");
      layer?.style.removeProperty("overflow-y");
    };
  }, [drawerState]);
  useEffect(() => {
    if (drawerState !== "closing") return;
    const frame = window.requestAnimationFrame(() => document.getElementById("tab-sources")?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [drawerState]);
  useEffect(() => {
    if (drawerState !== "open") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        props.onTab(lastTabRef.current === "sources" ? fallbackTab : lastTabRef.current);
        return;
      }
      if (e.key !== "Tab") return;
      const root = drawerRef.current;
      if (!root) return;
      const items = Array.from(
        root.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'),
      ).filter((el) => el.getClientRects().length > 0);
      if (!items.length) return;
      e.preventDefault();
      const active = document.activeElement as HTMLElement | null;
      const at = active ? items.indexOf(active) : -1;
      const next = e.shiftKey
        ? at <= 0
          ? items[items.length - 1]
          : items[at - 1]
        : at < 0 || at >= items.length - 1
          ? items[0]
          : items[at + 1];
      next.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drawerState, props.onTab, fallbackTab]);
  const closeSources = () => {
    if (sourcesOpen) props.onTab(lastTabRef.current === "sources" ? fallbackTab : lastTabRef.current);
    else setDrawerState("closing");
  };
  // The detail layer becomes `inert` while the trailer is open, which blurs the
  // opener; keep our own ref so Esc can return focus to the «Трейлер» button.
  const trailerBtnRef = useRef<HTMLButtonElement | null>(null);
  const closeTrailer = () => {
    setTrailerOpen(false);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => trailerBtnRef.current?.focus());
    });
  };
  const trailer = media.available ? media.trailer ?? null : null;
  const stills = usableBackdrops(media, props.backdrop);
  // Prefer the gallery's first still as the hero image; Artwork falls back to
  // the plain poster when the TMDB image fails to load.
  const heroBackdrop = stills[0] || props.backdrop || null;
  const personIdByName = new Map<string, number>();
  const roleByName = new Map<string, string>();
  for (const c of media.cast ?? []) {
    if (!c || typeof c.name !== "string") continue;
    const key = c.name.trim();
    if (typeof c.tmdb_id === "number" && !personIdByName.has(key)) personIdByName.set(key, c.tmdb_id);
    if (c.character && c.character.trim() && !roleByName.has(key)) roleByName.set(key, c.character.trim());
  }
  const photoByName = new Map<string, string>();
  for (const c of media.cast ?? []) {
    if (!c || typeof c.name !== "string") continue;
    const key = c.name.trim();
    const path = typeof c.profile_path === "string" ? c.profile_path.trim() : "";
    if (path.startsWith("/") && !path.includes("..") && !photoByName.has(key)) {
      photoByName.set(key, `https://image.tmdb.org/t/p/w185${path}`);
    }
  }
  const initialsOf = (name: string) =>
    name
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => Array.from(part)[0]?.toUpperCase() ?? "")
      .join("");
  const pct = Math.round(Math.max(0, Math.min(100, props.progressPct)));
  const seasonGroups = new Map<string, DetailEpisode[]>();
  for (const ep of props.episodes) {
    const key = ep.season != null ? `S${ep.season}` : "other";
    const list = seasonGroups.get(key);
    if (list) list.push(ep);
    else seasonGroups.set(key, [ep]);
  }
  const seasonEntries = Array.from(seasonGroups.entries());
  const resumeSeasonKey = (() => {
    const match = /S(\d+)\s*E(\d+)/i.exec(props.resumeEpisode || "");
    return match ? `S${Number(match[1])}` : null;
  })();
  const activeEpisodeSeasonKey =
    episodeSeasonKey && seasonGroups.has(episodeSeasonKey)
      ? episodeSeasonKey
      : resumeSeasonKey && seasonGroups.has(resumeSeasonKey)
        ? resumeSeasonKey
        : seasonEntries[0]?.[0] ?? "other";
  const seasonLabelFor = (seasonKey: string) =>
    seasonKey === "other" ? t("Episodes", "Серии") : t("Season ", "Сезон ") + seasonKey.slice(1);
  const seasonNumbers = new Set<number>();
  for (const ep of props.episodes) if (ep.season != null) seasonNumbers.add(ep.season);
  const directorNames = (props.director || "")
    .split(/,\s*/)
    .map((name) => name.trim())
    .filter(Boolean);
  const castNames = (props.cast || "")
    .split(/,\s*/)
    .map((name) => name.trim())
    .filter(Boolean);
  const shownFacts = props.facts.filter((fact) => {
    const value = (fact.value || "").trim();
    return Boolean(value) && value !== "—";
  });
  const ratingText = props.rating != null ? props.rating.toFixed(1) : "";
  const clean = (v: string) => Boolean(v) && v.trim() !== "" && v.trim() !== "—";
  const heroGenres = props.genres.filter(clean).slice(0, 3);
  const sparseLocal = heroGenres.length === 0 && !ratingText;
  const kindWord = props.kind === "series" ? t("Series", "Сериал") : t("Film", "Фильм");
  const kindLower = props.kind === "series" ? t("series", "сериал") : t("film", "фильм");
  // Кикер-моно: «СЕРИАЛ · 5 СЕЗОНОВ» / «ФИЛЬМ · 2008» / «ФИЛЬМ · 148 МИН»
  const seasonsCount = props.seriesSeasons && props.seriesSeasons > 0 ? props.seriesSeasons : seasonNumbers.size;
  const kickerParts = [kindWord];
  if (clean(props.year)) kickerParts.push(props.year.trim());
  else if (props.kind === "series" && seasonsCount > 0) kickerParts.push(`${seasonsCount} ${seasonsWord(seasonsCount, ru)}`);
  else if (clean(props.runtime)) kickerParts.push(props.runtime.trim());
  const kicker = kickerParts.join(" · ");
  // Мета-строка: рейтинг отдельно (сигнальная звезда), затем год/длительность/жанры.
  const runtimeItems: string[] = [];
  if (props.kind === "series" && seasonsCount > 0) runtimeItems.push(`${seasonsCount} ${seasonsWord(seasonsCount, ru)}`);
  if (clean(props.runtime)) {
    const rt = props.runtime.trim();
    // для сериалов runtime уже содержит «N сезонов · M мин» — не дублируем сезоны
    if (props.kind === "series" && runtimeItems.length > 0) {
      if (/мин|min/i.test(rt)) {
        const mins = rt.split("·").map((s) => s.trim()).filter((s) => /мин|min/i.test(s));
        if (mins.length) runtimeItems.push(mins[0]);
      }
    } else runtimeItems.push(rt);
  }
  const metaItems: string[] = [];
  if (clean(props.year)) metaItems.push(props.year.trim());
  for (const item of runtimeItems) if (clean(item) && !metaItems.includes(item)) metaItems.push(item);
  for (const g of heroGenres) if (!metaItems.includes(g)) metaItems.push(g);
  const heroMeta = sparseLocal ? [kindLower, ...metaItems] : metaItems;
  const displayTitleFallback = t("Episode", "Серия");
  const sourceLabel = props.sourceLabel || t("Sources", "Источники");
  const aboutId = `dv-panel-${bodyTab}`;

  return (
    <div className="detail-layer nx-dv-layer" data-surface="hall" inert={props.inert || trailerOpen || undefined}>
      <section className="dv nx-dv" aria-labelledby="detail-title" inert={sourcesOpen || undefined}>
        {/* ── HERO: «афишная тумба» — кадр на всю ширину, тёплый уголь снизу/слева ── */}
        <header className="dv-hero nx-dv-hero">
          <div className="nx-dv-hero-media" aria-hidden="true">
            <HeroBackdrop key={heroBackdrop || "none"} backdrop={heroBackdrop} poster={props.poster} />
          </div>
          <span className="nx-dv-scrim" aria-hidden="true" />
          <div className="nx-dv-top">
            <button type="button" className="nx-dv-back" data-row={0} id="detailBack" onClick={props.onBack}>
              <ArrowLeft size={18} aria-hidden="true" />
              <span>{t("Back", "Назад")}</span>
            </button>
            <span className="nx-dv-top-right">
              {props.onRefine && (
                <button
                  type="button"
                  id="detailMatch"
                  className="nx-dv-match"
                  data-row={0}
                  onClick={props.onRefine}
                  aria-haspopup="dialog"
                  title={t("Refine title metadata with TMDB", "Уточнить метаданные по TMDB")}
                >
                  <WandSparkles size={17} aria-hidden="true" />
                  <span>{t("Refine metadata", "Уточнить метаданные")}</span>
                </button>
              )}
            </span>
          </div>

          <div className="nx-dv-hero-inner">
            <div className="nx-dv-hero-copy">
              <p className="nx-dv-kicker">{kicker}</p>
              <h1 id="detail-title">{props.title}</h1>
              {props.originalTitle && props.originalTitle !== props.title && (
                <p className="dv-original nx-dv-original">{props.originalTitle}</p>
              )}
              {(ratingText || heroMeta.length > 0) && (
                <ul className="dv-meta nx-dv-meta">
                  {ratingText && (
                    <li className="dv-rating nx-dv-rating">
                      <Star size={15} aria-hidden="true" fill="currentColor" strokeWidth={0} />
                      <span>{ratingText}</span>
                      <span className="nx-dv-sr"> {t("rating", "рейтинг")}</span>
                    </li>
                  )}
                  {heroMeta.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              )}
              {!props.catalogOnly && props.airingNote && <div className="nx-dv-airing">{props.airingNote}</div>}
              {props.synopsis ? (
                <p className="dv-synopsis nx-dv-synopsis">{props.synopsis}</p>
              ) : sparseLocal ? (
                <p className="dv-synopsis nx-dv-synopsis nx-dv-synopsis-empty">
                  {t("Description not loaded yet.", "Описание не загружено.")}
                </p>
              ) : null}

              <div className="nx-dv-actions" role="group" aria-label={t("Actions", "Действия")}>
                <button
                  id="primary"
                  type="button"
                  className="nx-btn nx-btn--solid nx-dv-btn nx-dv-primary"
                  data-row={1}
                  onClick={props.onPrimary}
                >
                  <Play size={18} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                  <span>{props.primaryLabel}</span>
                </button>
                {!props.catalogOnly && (
                  <>
                <button
                  id="detailSave"
                  type="button"
                  className="nx-btn nx-btn--ghost nx-dv-btn nx-dv-save"
                  data-row={1}
                  aria-pressed={props.isSaved}
                  onClick={props.onSave}
                >
                  {props.isSaved ? <Check size={18} aria-hidden="true" /> : <Plus size={18} aria-hidden="true" />}
                  <span>{props.isSaved ? t("In my list", "В моём списке") : t("In my list", "В мой список")}</span>
                </button>
                <button
                  id="detailSource"
                  type="button"
                  className="nx-btn nx-btn--quiet nx-dv-btn nx-dv-source-btn"
                  data-row={1}
                  aria-label={t("Choose source", "Выбрать источник")}
                  title={t("Choose source", "Выбрать источник")}
                  onClick={props.onSource}
                >
                  <Layers size={18} aria-hidden="true" />
                  <span>{sourceLabel}</span>
                </button>
                <AddToCollectionButton t={t} titleId={props.titleId ?? ""} titleName={props.title} dataRow={1} />
                  </>
                )}
                {trailer && (
                  <button
                    id="detailTrailer"
                    ref={trailerBtnRef}
                    type="button"
                    className="nx-btn nx-btn--quiet nx-dv-btn nx-dv-trailer-btn"
                    data-row={1}
                    aria-haspopup="dialog"
                    aria-expanded={trailerOpen}
                    onClick={() => setTrailerOpen(true)}
                    title={
                      trailer.official
                        ? trailer.name || t("Official trailer", "Официальный трейлер")
                        : t(
                            `${trailer.name || "Trailer"} — unofficial trailer uploaded by the TMDB community`,
                            `${trailer.name || "Трейлер"} — неофициальный ролик, загруженный сообществом TMDB`,
                          )
                    }
                  >
                    <Clapperboard size={18} aria-hidden="true" />
                    <span>{t("Trailer", "Трейлер")}</span>
                    {!trailer.official && (
                      <span className="nx-dv-unofficial">{t("unofficial", "неофиц.")}</span>
                    )}
                  </button>
                )}
                {!props.catalogOnly && props.watchlistControl}
              </div>

              {pct > 0 && (
                <div className="nx-dv-progress" aria-label={t("Watched", "Просмотрено")}>
                  <span className="nx-dv-progress-track" aria-hidden="true">
                    <i style={{ width: pct + "%" }} />
                  </span>
                  <span className="nx-dv-progress-text">
                    {props.progressText || `${t("Watched", "Просмотрено")} · ${pct}%`}
                  </span>
                </div>
              )}
            </div>

            {!props.catalogOnly && props.ratingBlock && <aside className="nx-dv-aside">{props.ratingBlock}</aside>}
          </div>
        </header>

        <div className="dv-sheet nx-dv-sheet">
          <div className="dv-tabs nx-dv-tabs" role="tablist" aria-label={t("Details", "Подробности")}>
            {props.tabs.map((tab) => {
              const active = activeTab === tab.key;
              return (
                <button
                  key={tab.key}
                  id={"tab-" + tab.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls={tab.key === "sources" ? "dv-sources-drawer" : `dv-panel-${tab.key}`}
                  aria-expanded={tab.key === "sources" ? active : undefined}
                  tabIndex={active ? 0 : -1}
                  data-row={2}
                  className={"dv-tab nx-dv-tab" + (active ? " is-active" : "")}
                  onClick={() => props.onTab(tab.key)}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {/* task-63 (F4): теги видны на любой вкладке деталки (включая серии с активной вкладкой «Серии»). */}
          {props.titleId && !props.catalogOnly ? (
            <div className="nx-dv-tags">
              <TitleTagsBlock key={"tags:" + props.titleId} t={t} titleId={props.titleId} />
            </div>
          ) : null}

          <div className="dv-body nx-dv-body" id={aboutId} role="tabpanel" aria-labelledby={`tab-${bodyTab}`} key={bodyTab}>
            {bodyTab === "about" && (
              <div className="nx-dv-about">
                <div className="dv-about-text nx-dv-about-text">
                  <div className="nx-dv-section-head">
                    <span className="nx-dv-label">{t("Dossier", "Досье")}</span>
                    <h2 className="dv-h2 nx-dv-h2">{props.aboutLabel}</h2>
                  </div>
                  {props.synopsis ? (
                    <p className="dv-about-synopsis nx-dv-about-synopsis">{props.synopsis}</p>
                  ) : sparseLocal ? (
                    <p className="dv-empty nx-dv-empty nx-dv-about-empty">
                      {t(
                        "Description not loaded yet. The file has no synopsis — match the title to TMDB to add one.",
                        "Описание не загружено. В метаданных файла нет синопсиса — уточните метаданные по TMDB, чтобы добавить его.",
                      )}
                    </p>
                  ) : (
                    <p className="dv-empty nx-dv-empty nx-dv-about-empty">
                      {t("The file's metadata contains no synopsis.", "В метаданных файла нет описания.")}
                    </p>
                  )}
                  {shownFacts.length > 0 && (
                    <dl className="dv-facts nx-dv-facts">
                      {shownFacts.map((fact) => (
                        <div
                          className={"dv-fact nx-dv-fact" + (fact.value.length > 46 ? " is-wide" : "")}
                          key={fact.label}
                        >
                          <dt>{fact.label}</dt>
                          <dd>{fact.value}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  {props.kind === "series" && !props.catalogOnly && (
                    <button
                      type="button"
                      className="nx-dv-episodes-cta"
                      onClick={() => props.onSetTab("episodes")}
                    >
                      <span>
                        {props.episodes.length > 0
                          ? t(
                              `${props.episodes.length} ${episodesWord(props.episodes.length, false)} listed`,
                              `${props.episodes.length} ${episodesWord(props.episodes.length, true)} — открыть список`,
                            )
                          : t("Open the episode list", "Открыть список серий")}
                      </span>
                      <span aria-hidden="true">→</span>
                    </button>
                  )}
                  <WatchProviders titleId={props.titleId} t={t} ru={ru} />
                </div>
                {props.poster && (
                  <aside className="nx-dv-poster-col">
                    <figure className="dv-poster nx-dv-poster">
                      <PosterArt poster={props.poster} title={props.title} year={props.year} kind={props.kind} lang={lang} />
                      <figcaption className="nx-dv-poster-cap">
                        <span>{props.title}</span>
                        {(clean(props.year) || clean(props.kindFact)) && (
                          <span>{[props.year, props.kindFact].filter(clean).join(" · ")}</span>
                        )}
                      </figcaption>
                    </figure>
                  </aside>
                )}
              </div>
            )}

            {bodyTab === "about" && stills.length > 0 && (
              <div className="nx-dv-stills">
                <TrailerGallery title={props.title} backdrops={stills} ru={ru} />
              </div>
            )}

            {bodyTab === "cast" && (
              <div className="dv-cast nx-dv-cast">
                <div className="nx-dv-section-head nx-dv-cast-head">
                  <span className="nx-dv-label">{t("Credits", "Титры")}</span>
                  <h2 className="dv-h2 nx-dv-h2">{t("Cast & crew", "Актёры и команда")}</h2>
                </div>
                {directorNames.length > 0 && (
                  <div className="nx-dv-crew nx-dv-crew--director">
                    <span className="nx-dv-label">{directorNames.length > 1 ? t("Directors", "Режиссёры") : t("Director", "Режиссёр")}</span>
                    <ul className="nx-dv-crew-list">
                      {directorNames.map((name, i) => (
                        <li key={name + i}>{name}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {castNames.length > 0 && (
                  <div className="nx-dv-cast-block">
                    <span className="nx-dv-label">{t("Cast", "В ролях")}</span>
                    <ul className="nx-dv-cast-list">
                      {castNames.map((name, index) => {
                        const personId = personIdByName.get(name);
                        const role = roleByName.get(name);
                        const photo = photoByName.get(name);
                        const initials = initialsOf(name);
                        const body = (
                          <>
                            <span className="nx-dv-cast-avatar" aria-hidden="true">
                              {photo && !failedPhotos.has(photo) && (
                                <img
                                  src={photo}
                                  alt=""
                                  loading="lazy"
                                  decoding="async"
                                  onError={() =>
                                    setFailedPhotos((prev) => {
                                      if (prev.has(photo)) return prev;
                                      const next = new Set(prev);
                                      next.add(photo);
                                      return next;
                                    })
                                  }
                                />
                              )}
                              <span className="nx-dv-cast-initials">{initials}</span>
                            </span>
                            <span className="nx-dv-cast-text">
                              <span className="nx-dv-cast-name">{name}</span>
                              {role && <span className="nx-dv-cast-role">{role}</span>}
                            </span>
                            {personId ? (
                              <span className="nx-dv-cast-arrow" aria-hidden="true">
                                →
                              </span>
                            ) : null}
                          </>
                        );
                        return (
                          <li key={name + index} className="nx-dv-cast-item">
                            {personId ? (
                              <button
                                type="button"
                                className="nx-dv-cast-link"
                                aria-haspopup="dialog"
                                onClick={() => setPerson({ id: personId, name })}
                                title={t(`Filmography: ${name}`, `Фильмография: ${name}`)}
                              >
                                {body}
                              </button>
                            ) : (
                              <div className="nx-dv-cast-plain">{body}</div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}
                {directorNames.length === 0 && castNames.length === 0 && (
                  <p className="dv-empty nx-dv-empty">
                    {t(
                      "The file's metadata contains no cast or crew details.",
                      "В метаданных файла нет сведений об актёрах и съёмочной группе.",
                    )}
                  </p>
                )}
              </div>
            )}

            {bodyTab === "episodes" && (
              <div className="dv-episodes nx-dv-episodes">
                <div className="nx-dv-section-head nx-dv-episodes-head">
                  <div>
                    <span className="nx-dv-label">{t("Series", "Сериал")}</span>
                    <h2 className="dv-h2 nx-dv-h2">{t("Episodes", "Серии")}</h2>
                  </div>
                  {props.episodes.length > 0 && (
                    <span className="nx-dv-count">
                      {props.episodes.length} {episodesWord(props.episodes.length, ru)}
                    </span>
                  )}
                </div>
                {!props.episodesLoading && !props.episodesFailed && seasonEntries.length > 1 && (
                  <div className="nx-dv-season-tabs" role="tablist" aria-label={t("Seasons", "Сезоны")}>
                    {seasonEntries.map(([seasonKey, list]) => {
                      const on = seasonKey === activeEpisodeSeasonKey;
                      return (
                        <button
                          key={seasonKey}
                          type="button"
                          role="tab"
                          aria-selected={on}
                          className={"nx-dv-season-tab" + (on ? " is-on" : "")}
                          onClick={() => setEpisodeSeasonKey(seasonKey)}
                        >
                          <span>{seasonLabelFor(seasonKey)}</span>
                          <span className="nx-dv-season-tab-count">{list.length}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
                {props.episodesLoading ? (
                  <div className="nx-dv-ep-skeleton-grid" aria-hidden="true">
                    {[0, 1, 2].map((i) => (
                      <span className="nx-dv-ep-skeleton" key={i}>
                        <i className="nx-dv-ep-skeleton-still" />
                        <i className="nx-dv-ep-skeleton-line is-short" />
                        <i className="nx-dv-ep-skeleton-line" />
                        <i className="nx-dv-ep-skeleton-line is-long" />
                      </span>
                    ))}
                  </div>
                ) : props.episodesFailed ? (
                  <div className="nx-dv-state" role="alert">
                    <p className="dv-empty nx-dv-empty">
                      {t(
                        "Could not load the episode list. Try reopening this title.",
                        "Не удалось загрузить список серий. Попробуйте открыть тайтл снова.",
                      )}
                    </p>
                    <button type="button" className="nx-btn nx-btn--ghost nx-dv-btn" onClick={props.onBack}>
                      <ArrowLeft size={18} aria-hidden="true" />
                      <span>{t("Back to the shelf", "Назад к полке")}</span>
                    </button>
                  </div>
                ) : props.episodes.length > 0 ? (
                  seasonEntries.filter(([seasonKey]) => seasonKey === activeEpisodeSeasonKey).map(([seasonKey, list]) => (
                    <section className="nx-dv-season" key={seasonKey} aria-label={
                      seasonKey === "other" ? t("Episodes", "Серии") : t("Season ", "Сезон ") + seasonKey.slice(1)
                    }>
                      <div className="nx-dv-season-head">
                        <h3 className="nx-dv-season-title">
                          {seasonKey === "other"
                            ? t("Episodes", "Серии")
                            : t("Season ", "Сезон ") + seasonKey.slice(1)}
                        </h3>
                        <span className="nx-dv-season-count">
                          {list.length} {episodesWord(list.length, ru)}
                        </span>
                      </div>
                      <div className="nx-dv-ep-list">
                        {list.map((ep, index) => {
                          const extraTitle = realEpisodeTitle(ep);
                          const titleText = extraTitle || ep.title || `${displayTitleFallback} ${ep.code}`;
                          const synopsisText = ep.synopsis && ep.synopsis !== ep.title ? ep.synopsis : "";
                          const playable = Boolean(props.onPlayEpisode);
                          return (
                            <article className={"nx-dv-ep" + (playable ? " is-playable" : "")} key={ep.id}>
                              <div className="ep-still nx-dv-ep-still">
                                <EpisodeStill url={ep.still} code={ep.code} ru={ru} />
                              </div>
                              <div className="ep-main nx-dv-ep-main">
                                <div className="ep-top nx-dv-ep-top">
                                  <span className="episode-code nx-dv-ep-code">{ep.code || t("Episode", "Серия")}</span>
                                  {ep.facts && <span className="episode-facts nx-dv-ep-facts">{ep.facts}</span>}
                                </div>
                                <h4 className="nx-dv-ep-title">{titleText}</h4>
                                {synopsisText && <p className="ep-synopsis nx-dv-ep-synopsis">{synopsisText}</p>}
                              </div>
                              {playable && (
                                <button
                                  type="button"
                                  className="ep-go nx-dv-ep-play"
                                  data-row={10 + index}
                                  aria-label={t(
                                    `Play ${ep.code || titleText || "episode"}`,
                                    `Смотреть ${ep.code || titleText || "серию"}`,
                                  )}
                                  onClick={() => props.onPlayEpisode?.(ep)}
                                >
                                  <Play size={18} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                                </button>
                              )}
                            </article>
                          );
                        })}
                      </div>
                    </section>
                  ))
                ) : (
                  <div className="nx-dv-state">
                    <p className="dv-empty nx-dv-empty">
                      {t(
                        "No episodes are listed for this series yet.",
                        "Для этого сериала пока нет списка серий.",
                      )}
                    </p>
                    <button type="button" className="nx-btn nx-btn--ghost nx-dv-btn" onClick={() => props.onSetTab("about")}>
                      <span>{t("About the series", "О сериале")}</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {bodyTab === "similar" && (
              <div className="dv-similar nx-dv-similar">
                {props.similar.length > 0 && (
                  <section
                    className="nx-dv-similar-group"
                    aria-labelledby="dv-similar-title"
                    aria-describedby={props.recommendations.similarReason ? "dv-similar-reason" : undefined}
                  >
                    <div className="nx-dv-group-head">
                      <div>
                        <span className="nx-dv-label">{t("From your shelves", "С ваших полок")}</span>
                        <h2 className="dv-h2 nx-dv-h2" id="dv-similar-title">
                          {t("More from your library", "Ещё из вашей библиотеки")}
                        </h2>
                      </div>
                      {props.recommendations.similarReason && (
                        <p className="nx-dv-subnote" id="dv-similar-reason">
                          {props.recommendations.similarReason}
                        </p>
                      )}
                    </div>
                    <div className="browse-grid dv-similar-grid nx-dv-grid">
                      {props.similar.slice(0, 12).map((card, index) => (
                        <PosterCard
                          key={card.key}
                          card={card}
                          dataRow={3 + Math.floor(index / 6)}
                          onOpen={props.onOpenSimilar}
                          lang={lang}
                          ru={ru}
                          id={"sim" + index}
                        />
                      ))}
                    </div>
                  </section>
                )}
                {props.recommendations.items.length > 0 && (
                  <section
                    className="nx-dv-similar-group"
                    aria-labelledby="dv-recs-title"
                    aria-describedby={props.recommendations.reason ? "dv-recs-reason" : undefined}
                  >
                    <div className="nx-dv-group-head">
                      <div>
                        <span className="nx-dv-label">TMDB</span>
                        <h2 className="dv-h2 nx-dv-h2" id="dv-recs-title">
                          {t("You may also like", "Рекомендуем для вас")}
                        </h2>
                      </div>
                      {props.recommendations.reason && (
                        <p className="nx-dv-subnote" id="dv-recs-reason">
                          {props.recommendations.reason}
                        </p>
                      )}
                    </div>
                    <div className="browse-grid dv-similar-grid nx-dv-grid">
                      {props.recommendations.items.map((card, index) => (
                        <PosterCard
                          key={card.key}
                          card={card}
                          dataRow={4 + Math.floor(index / 6)}
                          onOpen={props.onOpen}
                          lang={lang}
                          ru={ru}
                          id={"rec" + index}
                        />
                      ))}
                    </div>
                  </section>
                )}
                {props.similar.length === 0 && props.recommendations.items.length === 0 && (
                  <div className="nx-dv-state">
                    <p className="dv-empty nx-dv-empty">
                      {props.recommendations.status === "loading"
                        ? t("Looking for related titles…", "Ищем похожие тайтлы…")
                        : t(
                            "No similar titles yet. Add more films and series to your library to see matches here.",
                            "Похожих тайтлов пока нет. Добавьте больше фильмов и сериалов в библиотеку, чтобы увидеть совпадения.",
                          )}
                    </p>
                    <button type="button" className="nx-btn nx-btn--ghost nx-dv-btn" onClick={props.onBack}>
                      <ArrowLeft size={18} aria-hidden="true" />
                      <span>{t("Back to the shelf", "Назад к полке")}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="dv-credit nx-dv-credit">
            <TmdbCredit lang={lang} />
          </div>
        </div>
      </section>
      {drawerState !== "closed" && createPortal(
        <div className={`nx-dv-drawer-layer${drawerState === "open" ? " is-open" : " is-closing"}`}>
          <div className="nx-dv-drawer-scrim" aria-hidden="true" onClick={closeSources} />
          <aside
            id="dv-sources-drawer"
            ref={drawerRef}
            className="nx-dv-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby="dv-sources-drawer-title"
            tabIndex={-1}
          >
            <button
              type="button"
              className="nx-dv-drawer-close"
              data-row={0}
              onClick={closeSources}
              aria-label={t("Close", "Закрыть")}
            >
              <X size={19} aria-hidden="true" />
            </button>
            <div className="nx-dv-drawer-scroll">
              <SourcesPanel
                variant="detail"
                ru={ru}
                title={props.title}
                originalTitle={props.originalTitle}
                year={props.year}
                titleId={props.titleId}
                kind={props.kind}
                onWatch={props.onWatchOnline}
              />
            </div>
          </aside>
        </div>,
        document.body,
      )}
      {trailer && trailerOpen && (
        <TrailerModal trailer={trailer} title={props.title} ru={ru} onClose={closeTrailer} />
      )}
      {person && (
        <PeopleSheet
          tmdbId={person.id}
          fallbackName={person.name}
          ru={ru}
          onClose={() => setPerson(null)}
          onOpenLocal={props.onOpenTitle}
        />
      )}
    </div>
  );
}

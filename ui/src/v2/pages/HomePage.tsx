import { useEffect, useMemo, useRef, useState, type FocusEvent, type ReactNode } from "react";
import {
  ArrowRight,
  Bookmark,
  Clapperboard,
  Play,
  Tv,
} from "lucide-react";
import {
  displayTitle,
  episodeLabel,
  firstSentence,
  pick,
  type ApiProgress,
  type ApiTitle,
} from "../../data";
import { resolveArtwork } from "../../artworkUrls";
import { genreNamesOf, kindWord } from "../../model";
import { fetchDiscover, fetchForYou } from "../lib/api";
import { hrefFor, titleHref } from "../lib/router";
import { cn } from "../lib/cn";

import { useAmbient } from "../lib/ambient";
import { resolvedTheme, usePrefs } from "../lib/prefs";
import { useApp } from "../state/AppContext";
import { openSourcePicker, setPreferredSource } from "../lib/sourcePicker";
import { Button, EmptyState, Rating, Rail, Skeleton, TitleCard, WideCard } from "../components/ui";

/* ── constants & pure helpers ─────────────────────────────── */

const HERO_INTERVAL_MS = 9000;
const HERO_LIMIT = 5;
const RAIL_LIMIT = 14;
const SAVED_LIMIT = 20;
const DISCOVERY_TIMEOUT_MS = 9000;

type DiscoverResponse = { available?: boolean; items?: ApiTitle[]; reason?: string };

type Discovery = {
  trending: ApiTitle[];
  forYou: ApiTitle[];
  topMovies: ApiTitle[];
  topSeries: ApiTitle[];
};

const EMPTY_DISCOVERY: Discovery = { trending: [], forYou: [], topMovies: [], topSeries: [] };

function isTitle(value: unknown): value is ApiTitle {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  const title = item.title;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    (item.kind === "movie" || item.kind === "series") &&
    Boolean(title && typeof title === "object" && !Array.isArray(title))
  );
}

function uniqueTitles(list: readonly ApiTitle[]): ApiTitle[] {
  const seen = new Set<string>();
  const out: ApiTitle[] = [];
  for (const item of list) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/** Accept only a positive answer with a usable list; `available:false`, junk and errors all mean "no data". */
function readItems(res: DiscoverResponse | null): ApiTitle[] {
  if (!res || res.available === false || !Array.isArray(res.items)) return [];
  return uniqueTitles(res.items.filter(isTitle));
}

/** Resolve to null on failure or timeout — remote discovery must never block the home page. */
function softList(call: Promise<DiscoverResponse>, ms = DISCOVERY_TIMEOUT_MS): Promise<DiscoverResponse | null> {
  return new Promise((resolve) => {
    let done = false;
    let timer = 0;
    const finish = (value: DiscoverResponse | null) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      resolve(value);
    };
    timer = window.setTimeout(() => finish(null), ms);
    call.then(
      (res) => finish(res),
      () => finish(null),
    );
  });
}

const ratingOfTitle = (title: ApiTitle): number =>
  typeof title.rating === "number" && Number.isFinite(title.rating) ? title.rating : 0;

const byRatingDesc = (a: ApiTitle, b: ApiTitle): number => ratingOfTitle(b) - ratingOfTitle(a);

/** Resume options for a continue-list entry: keep the saved position; non-episodic titles stay non-episodic. */
function resumeOptions(progress: ApiProgress, kind: ApiTitle["kind"]) {
  const episodic = kind === "series";
  return {
    season: progress.season ?? (episodic ? 1 : undefined),
    episode: progress.episode ?? (episodic ? 1 : undefined),
    position: progress.position_secs,
  };
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);
  return reduced;
}

/* ── small presentational pieces ──────────────────────────── */

type MoreLink = { href: string; label: string };

function Shelf({
  title,
  more,
  variant,
  children,
}: {
  title: string;
  more?: MoreLink;
  variant?: "wide" | "feature";
  children: ReactNode;
}) {
  return (
    <Rail
      title={title}
      variant={variant}
      action={
        more ? (
          <a className="link-quiet home-more" href={more.href}>
            {more.label}
          </a>
        ) : undefined
      }
    >
      {children}
    </Rail>
  );
}

/** «1 ч 19 мин» — столько осталось досмотреть. */
function formatLeft(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h} ч` : "", m || !h ? `${m} мин` : ""].filter(Boolean).join(" ");
}

function HomeSkeleton() {
  return (
    <div className="home" role="status" aria-busy="true" aria-label="Загрузка главной страницы">
      <div className="hero hero--skeleton" aria-hidden="true">
        <div className="hero__content">
          <Skeleton className="home-sk home-sk--meta" />
          <Skeleton className="home-sk home-sk--title" />
          <Skeleton className="home-sk home-sk--title home-sk--short" />
          <Skeleton className="home-sk home-sk--line" />
          <Skeleton className="home-sk home-sk--btn" />
        </div>
      </div>
      <div className="home-rails" aria-hidden="true">
        <div className="rail">
          <div className="rail__head">
            <Skeleton className="home-sk home-sk--heading" />
          </div>
          <div className="rail__track">
            {Array.from({ length: 7 }).map((_, index) => (
              <Skeleton className="home-sk home-sk--poster" key={index} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── page ─────────────────────────────────────────────────── */

export default function HomePage() {
  const app = useApp();
  const {
    catalog,
    lang,
    ru,
    settings,
    output,
    continueList,
    watchlistIds,
    favorites,
    toggleWatchlist,
  } = app;

  /* remote discovery is an optional enrichment — the local catalog always works offline */
  const [discovery, setDiscovery] = useState<Discovery>(EMPTY_DISCOVERY);
  const [discovering, setDiscovering] = useState(true);

  useEffect(() => {
    let alive = true;
    void Promise.all([
      softList(fetchDiscover("trending", 20)),
      softList(fetchForYou(RAIL_LIMIT)),
      softList(fetchDiscover("top_rated_movies", RAIL_LIMIT)),
      softList(fetchDiscover("top_rated_series", RAIL_LIMIT)),
    ]).then(([trending, forYou, topMovies, topSeries]) => {
      if (!alive) return;
      setDiscovery({
        trending: readItems(trending),
        forYou: readItems(forYou),
        topMovies: readItems(topMovies),
        topSeries: readItems(topSeries),
      });
      setDiscovering(false);
    });
    return () => {
      alive = false;
    };
  }, []);

  /* ── hero line-up ─────────────────────────────────────── */

  const trendingHeroes = useMemo(
    () => discovery.trending.filter((t) => Boolean(resolveArtwork(t).backdrop)).slice(0, HERO_LIMIT),
    [discovery.trending],
  );

  const localHeroes = useMemo(() => {
    const out: ApiTitle[] = [];
    for (const title of catalog) {
      if (!resolveArtwork(title).backdrop) continue;
      out.push(title);
      if (out.length >= HERO_LIMIT) break;
    }
    return out;
  }, [catalog]);

  const heroPool = useMemo(() => {
    if (trendingHeroes.length) return trendingHeroes;
    if (localHeroes.length) return localHeroes;
    const source = discovery.trending.length ? discovery.trending : catalog;
    return [...source].sort(byRatingDesc).slice(0, HERO_LIMIT);
  }, [trendingHeroes, localHeroes, discovery.trending, catalog]);

  const heroCount = heroPool.length;
  const heroSig = useMemo(() => heroPool.map((t) => t.id).join("|"), [heroPool]);

  /* The selected slide belongs to the pool signature: when discovery swaps the fallback catalog
     heroes for trending ones, the carousel quietly starts from the first slide again. */
  const [heroSel, setHeroSel] = useState<{ sig: string; index: number }>({ sig: "", index: 0 });
  const heroIndex = heroSel.sig === heroSig && heroCount > 0 ? heroSel.index % heroCount : 0;
  const hero = heroCount > 0 ? heroPool[heroIndex] : null;

  const [heroPaused, setHeroPaused] = useState(false);
  /**
   * A modal sheet (source picker, TV pairing…) is open above the home page:
   * the carousel underneath must not advance while the viewer is choosing a
   * source for the film that is currently on screen.
   */
  const [sheetOpen, setSheetOpen] = useState(false);
  useEffect(() => {
    const check = () => setSheetOpen(Boolean(document.querySelector(".overlay--sheet")));
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  const osReducedMotion = usePrefersReducedMotion();
  const reducedMotion = settings.reduced_motion === true || osReducedMotion;

  const swipe = useRef<{ x: number; y: number } | null>(null);
  const goToHero = (index: number) => setHeroSel({ sig: heroSig, index });

  useEffect(() => {
    if (!hero || heroPaused || sheetOpen || reducedMotion || heroCount < 2) return;
    const timer = window.setTimeout(() => {
      setHeroSel((prev) => {
        const current = prev.sig === heroSig ? prev.index % heroCount : 0;
        return { sig: heroSig, index: (current + 1) % heroCount };
      });
    }, HERO_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [hero, heroPaused, sheetOpen, reducedMotion, heroCount, heroSig, heroIndex]);

  const handleHeroBlur = (event: FocusEvent<HTMLElement>) => {
    const next = event.relatedTarget as Node | null;
    if (!next || !event.currentTarget.contains(next)) setHeroPaused(false);
  };

  const [brokenHeroArt, setBrokenHeroArt] = useState<string | null>(null);
  const heroArt = hero ? resolveArtwork(hero) : { poster: null, backdrop: null };
  const heroImage = heroArt.backdrop ?? heroArt.poster;
  const heroHasBackdrop = Boolean(heroArt.backdrop);
  const heroShowArt = Boolean(heroImage) && brokenHeroArt !== heroImage;

  useAmbient(heroShowArt ? heroImage : null, resolvedTheme(usePrefs().theme));

  const heroTitle = hero ? displayTitle(hero, lang) : "";
  // Scale the wordmark by the longest unbreakable segment as well as total length.
  const posterTitle = heroTitle.replace(/: (\S+) (\S+)$/, ": $1\u00a0$2");
  let lineWidth = Math.max(1, posterTitle.length);
  for (let i = 0; i < posterTitle.length; i++) {
    if (posterTitle[i] === " ") lineWidth = Math.min(lineWidth, Math.max(i, posterTitle.length - i - 1));
  }
  const heroGenres = hero ? genreNamesOf(hero, lang).slice(0, 3) : [];
  const heroSynopsis = hero ? firstSentence(pick(hero.synopsis, lang), 260) : "";
  const heroRating = hero && typeof hero.rating === "number" && hero.rating > 0 ? hero.rating : null;

  const heroContinue = hero
    ? continueList.find((entry) => entry.title.id === hero.id || entry.progress.title_id === hero.id)
    : undefined;
  const heroEpisode = heroContinue ? episodeLabel(heroContinue.progress) : "";

  /** «Смотреть» на главной — тоже через шит «Выберите источник» (как на деталке). */
  const openHeroPicker = () => {
    if (!hero) return;
    const resume = heroContinue ? resumeOptions(heroContinue.progress, hero.kind) : null;
    const series = hero.kind === "series";
    setPreferredSource(hero.id, null);
    openSourcePicker({
      titleId: hero.id,
      title: displayTitle(hero, lang),
      apiTitle: hero,
      originalTitle: hero.original_title || undefined,
      year: hero.year ? String(hero.year) : undefined,
      series,
      episode: series ? { season: resume?.season ?? 1, episode: resume?.episode ?? 1 } : undefined,
      position: resume?.position,
      poster: resolveArtwork(hero).poster,
    });
  };

  const heroPlay = () => {
    if (!hero) return;
    openHeroPicker();
  };

  const tvOutput = output === "tv";
  const heroPlayLabel = tvOutput
    ? heroContinue
      ? "Продолжить на телевизоре"
      : "Смотреть на телевизоре"
    : heroContinue
      ? heroEpisode
        ? `Продолжить · ${heroEpisode}`
        : "Продолжить"
      : "Смотреть";

  const heroSaved = hero ? watchlistIds.has(hero.id) : false;
  const heroSaveLabel = heroSaved ? "Убрать из списка «Смотреть позже»" : "Смотреть позже";
  const pipRunning = !heroPaused && !reducedMotion;

  /* ── rails ────────────────────────────────────────────── */

  const featuredIds = useMemo(() => new Set(heroPool.map((t) => t.id)), [heroPool]);

  const trendingRail = useMemo(
    () => discovery.trending.filter((t) => !featuredIds.has(t.id)).slice(0, RAIL_LIMIT),
    [discovery.trending, featuredIds],
  );
  const forYouRail = useMemo(() => discovery.forYou.slice(0, RAIL_LIMIT), [discovery.forYou]);

  const moviesRail = useMemo(() => {
    if (discovery.topMovies.length) return discovery.topMovies.slice(0, RAIL_LIMIT);
    return catalog.filter((t) => t.kind === "movie").sort(byRatingDesc).slice(0, RAIL_LIMIT);
  }, [discovery.topMovies, catalog]);

  const seriesRail = useMemo(() => {
    if (discovery.topSeries.length) return discovery.topSeries.slice(0, RAIL_LIMIT);
    return catalog.filter((t) => t.kind === "series").sort(byRatingDesc).slice(0, RAIL_LIMIT);
  }, [discovery.topSeries, catalog]);

  /* one personal shelf avoids clutter: «Смотреть позже» first, «Избранное» as the fallback */
  const savedRail = useMemo(() => {
    if (watchlistIds.size) {
      const items = catalog.filter((t) => watchlistIds.has(t.id)).slice(0, SAVED_LIMIT);
      if (items.length) return { title: "Смотреть позже", items };
    }
    if (favorites.size) {
      const items = catalog.filter((t) => favorites.has(t.id)).slice(0, SAVED_LIMIT);
      if (items.length) return { title: "Избранное", items };
    }
    return null;
  }, [catalog, watchlistIds, favorites]);

  const hasDiscovery =
    discovery.trending.length > 0 ||
    discovery.forYou.length > 0 ||
    discovery.topMovies.length > 0 ||
    discovery.topSeries.length > 0;

  const renderCard = (title: ApiTitle) => (
    <TitleCard key={title.id} title={title} lang={lang} />
  );

  /* ── loading / empty states ───────────────────────────── */

  if (discovering && catalog.length === 0) {
    return <HomeSkeleton />;
  }

  if (!hero && !hasDiscovery) {
    return (
      <div className="page">
        <h1 className="sr-only">Главная</h1>
        <div>
          <EmptyState
            icon={<Clapperboard size={26} strokeWidth={1.4} aria-hidden="true" />}
            title="Каталог пока пуст"
            text="Подключите онлайн-источники или плагины в настройках — и здесь появятся фильмы, сериалы и подборки для вас."
            action={
              <a className="btn btn--primary" href="#/settings">
                Открыть настройки
              </a>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="home">
      {hero ? (
        <section
          className="hero on-image"
          aria-label="В центре внимания"
          onMouseEnter={() => setHeroPaused(true)}
          onMouseLeave={e => setHeroPaused(e.currentTarget.contains(document.activeElement))}
          onFocus={() => setHeroPaused(true)}
          onBlur={handleHeroBlur}
          onTouchStart={e => {
            const t = e.touches[0];
            swipe.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
          }}
          onTouchEnd={e => {
            const start = swipe.current;
            swipe.current = null;
            if (!start || heroCount < 2) return;
            const dx = e.changedTouches[0].clientX - start.x;
            const dy = e.changedTouches[0].clientY - start.y;
            if (Math.abs(dx) > Math.max(48, Math.abs(dy) * 1.6)) {
              goToHero((heroIndex + (dx < 0 ? 1 : -1) + heroCount) % heroCount);
            }
          }}
        >
          <div className="hero__media" aria-hidden="true">
            {heroShowArt && heroImage && <img className="hero__wash" src={heroImage} alt="" /> }
            {heroShowArt && heroImage ? (
              <img
                key={`${hero.id}:${heroImage}`}
                className={cn("hero__img", !heroHasBackdrop && "hero__img--soft")}
                src={heroImage}
                alt=""
                draggable={false}
                decoding="async"
                onError={() => setBrokenHeroArt(heroImage)}
              />
            ) : null}
            <span className="hero__scrim" />
          </div>

          <div className="hero__inner">
            <div className="hero__content">
              <div className="hero__index">
                <span key={hero.id} className="aperture" aria-hidden="true" />
                {trendingHeroes.length ? "В тренде" : "В центре внимания"}
                <span className="hero__number">{String(heroIndex + 1).padStart(2, "0")} / {String(heroCount).padStart(2, "0")}</span>
              </div>
              <h1 key={hero.id} className="hero__title"
                style={{ fontSize: `clamp(var(--min-title), ${Math.min(22, 120 / lineWidth)}cqi, var(--max-title))` }}>
                {posterTitle}
              </h1>
              <div className="hero__meta">
                {heroRating != null ? <Rating value={heroRating} /> : null}
                {hero.year ? <span>{hero.year}</span> : null}
                <span>{kindWord(hero.kind, ru)}</span>
                {heroGenres.length > 0 ? <span className="hero__genres">{heroGenres[0]}<span>{heroGenres.slice(1).map(g => `, ${g}`)}</span></span> : null}
              </div>

              {heroSynopsis ? <p className="hero__synopsis">{heroSynopsis}</p> : null}

              <div className="hero__actions">
                <Button variant="primary" size="lg" className="hero__play" onClick={heroPlay}>
                  {tvOutput ? (
                    <Tv size={20} strokeWidth={2} aria-hidden="true" />
                  ) : (
                    <Play size={19} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                  )}
                  <span>{heroPlayLabel}</span>
                </Button>
                <a className="btn btn--lg" href={hrefFor(titleHref(hero.id))}>
                  {hero.kind === "series" ? "О сериале" : "О фильме"}
                </a>
                <Button
                  size="lg"
                  iconOnly
                  className="hero__save"
                  onClick={() => void toggleWatchlist(hero.id)}
                  aria-pressed={heroSaved}
                  aria-label={heroSaveLabel}
                  title={heroSaveLabel}
                >
                  <Bookmark size={21} strokeWidth={1.9} fill={heroSaved ? "currentColor" : "none"} aria-hidden="true" />
                </Button>
              </div>
            </div>

            {heroCount > 1 ? (
              <div className="hero__frames" role="group" aria-label="Выбрать фильм">
                {heroPool.map((item, index) => {
                  const active = index === heroIndex;
                  const art = resolveArtwork(item);
                  const thumb = art.backdrop?.replace(/(image\.tmdb\.org\/t\/p\/)(?:w\d+|original)\//, "$1w300/") ?? art.poster;

                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={cn("hero__frame", active && "is-active")}
                      aria-label={`Показать: ${displayTitle(item, lang)}`}
                      aria-current={active ? "true" : undefined}
                      onFocus={e => { if (e.currentTarget.matches(":focus-visible")) goToHero(index); }}
                      onClick={e => {
                        goToHero(index);
                        if (e.detail === 0) e.currentTarget.closest(".hero")?.querySelector<HTMLElement>(".hero__play")?.focus();
                      }}
                    >
                      {thumb ? <img alt="" src={thumb} onError={e => { e.currentTarget.hidden = true; }} /> : null}
                      <span className="hero__ordinal" aria-hidden="true">0{index + 1}</span>
                      <span className="hero__frame-track" aria-hidden="true">
                        {active ? (
                          <span
                            key={`${heroSig}:${heroIndex}:${heroPaused ? "paused" : "live"}:${reducedMotion ? "still" : "run"}`}
                            className={cn("hero__frame-fill", pipRunning && "is-running")}
                          />
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </section>
      ) : (
        <h1 className="sr-only">Главная</h1>
      )}

      <div className={cn("home-rails", !hero && "home-rails--top")}>
        {continueList.length > 0 ? (
          <Shelf title="Продолжить просмотр" variant="wide" more={{ href: "#/mine", label: "Вся история" }}>
            {continueList.map((entry) => {
              const left = Math.max(0, Math.round(entry.progress.duration_secs - entry.progress.position_secs));
              return (
                <WideCard
                  key={entry.progress.item_id || `${entry.title.id}:${entry.progress.updated_at ?? ""}`}
                  title={entry.title}
                  lang={lang}
                  resume={{ progress: entry.progress, left: left > 0 ? formatLeft(left) : "Продолжить" }}
                  onOpen={() => {
                    const resume = resumeOptions(entry.progress, entry.title.kind);
                    const series = entry.title.kind === "series";
                    setPreferredSource(entry.title.id, null);
                    openSourcePicker({
                      titleId: entry.title.id,
                      title: displayTitle(entry.title, lang),
                      apiTitle: entry.title,
                      originalTitle: entry.title.original_title || undefined,
                      year: entry.title.year ? String(entry.title.year) : undefined,
                      series,
                      episode: series ? { season: resume.season ?? 1, episode: resume.episode ?? 1 } : undefined,
                      position: resume.position,
                      poster: resolveArtwork(entry.title).poster,
                    });
                  }}
                />
              );
            })}
          </Shelf>
        ) : null}

        {forYouRail.length > 0 ? (
          <Shelf title="Для вас" variant="feature">
            {forYouRail.map((title) => (
              <WideCard key={title.id} title={title} lang={lang} />
            ))}
          </Shelf>
        ) : null}

        {trendingRail.length > 0 ? (
          <Shelf title="Сейчас обсуждают" more={{ href: "#/catalog", label: "Каталог" }}>
            {trendingRail.map(renderCard)}
          </Shelf>
        ) : null}

        {moviesRail.length > 0 ? (
          <Shelf title="Фильмы" more={{ href: "#/films", label: "Все фильмы" }}>
            {moviesRail.map(renderCard)}
          </Shelf>
        ) : null}

        {seriesRail.length > 0 ? (
          <Shelf title="Сериалы" more={{ href: "#/series", label: "Все сериалы" }}>
            {seriesRail.map(renderCard)}
          </Shelf>
        ) : null}

        {savedRail ? (
          <Shelf title={savedRail.title} more={{ href: "#/mine", label: "Моё" }}>
            {savedRail.items.map(renderCard)}
          </Shelf>
        ) : null}
      </div>

      <footer className="home-foot">
        <a className="btn btn--lg" href="#/catalog">
          Открыть весь каталог
          <ArrowRight size={19} strokeWidth={2} aria-hidden="true" />
        </a>
      </footer>
    </div>
  );
}

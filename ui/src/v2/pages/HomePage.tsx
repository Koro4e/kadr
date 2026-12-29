import { useEffect, useMemo, useState, type FocusEvent, type ReactNode } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  Bookmark,
  BookmarkCheck,
  Clapperboard,
  Play,
  Tv,
} from "lucide-react";
import {
  displayTitle,
  episodeLabel,
  firstSentence,
  formatTime,
  pick,
  type ApiProgress,
  type ApiTitle,
} from "../../data";
import { resolveArtwork } from "../../artworkUrls";
import { genreNamesOf, kindWord } from "../../model";
import { fetchDiscover, fetchForYou } from "../lib/api";
import { hrefFor, titleHref } from "../lib/router";
import { cn } from "../lib/cn";
import { useApp } from "../state/AppContext";
import { openSourcePicker, setPreferredSource } from "../lib/sourcePicker";
import { Button, EmptyState, Rating, SectionHead, Skeleton, TitleCard } from "../components/ui";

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

function Shelf({ title, more, children }: { title: string; more?: MoreLink; children: ReactNode }) {
  return (
    <section className="rail home-rail">
      <SectionHead
        title={title}
        action={
          more ? (
            <a className="home-rail__more" href={more.href}>
              {more.label}
              <ArrowUpRight size={14} strokeWidth={1.8} aria-hidden="true" />
            </a>
          ) : undefined
        }
      />
      <div className="rail__track">{children}</div>
    </section>
  );
}

function HomeSkeleton() {
  return (
    <div className="page home" role="status" aria-busy="true" aria-label="Загрузка главной страницы">
      <div className="hero hero--skeleton" aria-hidden="true">
        <div className="hero__sk-copy">
          <Skeleton className="home-sk home-sk--eyebrow" />
          <Skeleton className="home-sk home-sk--title" />
          <Skeleton className="home-sk home-sk--title home-sk--title-short" />
          <Skeleton className="home-sk home-sk--meta" />
          <Skeleton className="home-sk home-sk--line" />
          <Skeleton className="home-sk home-sk--line home-sk--line-short" />
          <div className="home-sk__actions">
            <Skeleton className="home-sk home-sk--btn" />
            <Skeleton className="home-sk home-sk--btn home-sk--btn-ghost" />
          </div>
        </div>
      </div>
      <div className="home-rails" aria-hidden="true">
        {[0, 1].map((row) => (
          <div className="rail home-rail" key={row}>
            <div className="rail__head">
              <Skeleton className="home-sk home-sk--heading" />
            </div>
            <div className="rail__track home-sk__track">
              {Array.from({ length: 6 }).map((_, index) => (
                <div className="home-rail__item" key={index}>
                  <Skeleton className="home-sk home-sk--poster" />
                  <Skeleton className="home-sk home-sk--name" />
                  <Skeleton className="home-sk home-sk--sub" />
                </div>
              ))}
            </div>
          </div>
        ))}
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
  const osReducedMotion = usePrefersReducedMotion();
  const reducedMotion = settings.reduced_motion === true || osReducedMotion;

  const goToHero = (index: number) => setHeroSel({ sig: heroSig, index });

  useEffect(() => {
    if (!hero || heroPaused || reducedMotion || heroCount < 2) return;
    const timer = window.setTimeout(() => {
      setHeroSel((prev) => {
        const current = prev.sig === heroSig ? prev.index % heroCount : 0;
        return { sig: heroSig, index: (current + 1) % heroCount };
      });
    }, HERO_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [hero, heroPaused, reducedMotion, heroCount, heroSig, heroIndex]);

  const handleHeroBlur = (event: FocusEvent<HTMLElement>) => {
    const next = event.relatedTarget as Node | null;
    if (!next || !event.currentTarget.contains(next)) setHeroPaused(false);
  };

  const [brokenHeroArt, setBrokenHeroArt] = useState<string | null>(null);
  const heroArt = hero ? resolveArtwork(hero) : { poster: null, backdrop: null };
  const heroImage = heroArt.backdrop ?? heroArt.poster;
  const heroHasBackdrop = Boolean(heroArt.backdrop);
  const heroShowArt = Boolean(heroImage) && brokenHeroArt !== heroImage;

  const heroTitle = hero ? displayTitle(hero, lang) : "";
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
    <div className="home-rail__item" key={title.id}>
      <TitleCard title={title} lang={lang} />
    </div>
  );

  /* ── loading / empty states ───────────────────────────── */

  if (discovering && catalog.length === 0) {
    return <HomeSkeleton />;
  }

  if (!hero && !hasDiscovery) {
    return (
      <div className="page home">
        <h1 className="sr-only">Главная</h1>
        <div className="home-empty">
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
    <div className="page home">
      {hero ? (
        <section
          className="hero"
          aria-label="В центре внимания"
          onMouseEnter={() => setHeroPaused(true)}
          onMouseLeave={() => setHeroPaused(false)}
          onFocus={() => setHeroPaused(true)}
          onBlur={handleHeroBlur}
        >
          <div className="hero__media" aria-hidden="true">
            <span className="hero__glow" />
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

          <div className="hero__content" key={hero.id}>
            <p className="hero__eyebrow">
              <span className="hero__eyebrow-dot" aria-hidden="true" />
              В центре внимания
            </p>
            <h1 className="hero__title">{heroTitle}</h1>

            <div className="hero__meta">
              {hero.year ? (
                <>
                  <span>{hero.year}</span>
                  <span className="hero__meta-sep" aria-hidden="true" />
                </>
              ) : null}
              <span>{kindWord(hero.kind, ru)}</span>
              {heroGenres.length > 0 ? (
                <>
                  <span className="hero__meta-sep" aria-hidden="true" />
                  <span className="hero__genres">{heroGenres.join(" · ")}</span>
                </>
              ) : null}
              {heroRating != null ? (
                <>
                  <span className="hero__meta-sep" aria-hidden="true" />
                  <Rating value={heroRating} className="hero__rating" />
                </>
              ) : null}
            </div>

            {heroSynopsis ? <p className="hero__synopsis">{heroSynopsis}</p> : null}

            <div className="hero__actions">
              <Button variant="primary" size="lg" className="hero__play" onClick={heroPlay}>
                {tvOutput ? (
                  <Tv size={19} strokeWidth={1.7} aria-hidden="true" />
                ) : (
                  <Play size={18} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                )}
                <span>{heroPlayLabel}</span>
              </Button>
              <a className="btn btn--ghost btn--lg hero__more" href={hrefFor(titleHref(hero.id))}>
                Подробнее
                <ArrowRight size={17} strokeWidth={1.8} aria-hidden="true" />
              </a>
              <Button
                variant="ghost"
                size="lg"
                iconOnly
                className="hero__save"
                onClick={() => void toggleWatchlist(hero.id)}
                aria-pressed={heroSaved}
                aria-label={heroSaveLabel}
                title={heroSaveLabel}
              >
                {heroSaved ? (
                  <BookmarkCheck size={20} strokeWidth={1.7} aria-hidden="true" />
                ) : (
                  <Bookmark size={20} strokeWidth={1.7} aria-hidden="true" />
                )}
              </Button>
            </div>
          </div>

          {heroCount > 1 ? (
            <div className="hero__pips" role="group" aria-label="Выбрать фильм">
              {heroPool.map((item, index) => {
                const active = index === heroIndex;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={cn("hero__pip", active && "is-active")}
                    aria-label={`Показать: ${displayTitle(item, lang)}`}
                    aria-current={active ? "true" : undefined}
                    onClick={() => goToHero(index)}
                  >
                    <span className="hero__pip-index" aria-hidden="true">
                      {String(index + 1).padStart(2, "0")}
                    </span>
                    <span className="hero__pip-track" aria-hidden="true">
                      {active ? (
                        <span
                          key={`${heroSig}:${heroIndex}:${heroPaused ? "paused" : "live"}:${reducedMotion ? "still" : "run"}`}
                          className={cn("hero__pip-fill", pipRunning && "is-running")}
                        />
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </section>
      ) : (
        <h1 className="sr-only">Главная</h1>
      )}

      <div className="home-rails">
        {continueList.length > 0 ? (
          <Shelf title="Продолжить просмотр" more={{ href: "#/mine", label: "Моё" }}>
            {continueList.map((entry) => {
              const left = Math.max(0, Math.round(entry.progress.duration_secs - entry.progress.position_secs));
              const badge =
                left > 0 ? (
                  <span className="title-card__badge home-rail__time">{formatTime(left)}</span>
                ) : undefined;
              return (
                <div
                  className="home-rail__item"
                  key={entry.progress.item_id || `${entry.title.id}:${entry.progress.updated_at ?? ""}`}
                >
                  <TitleCard
                    title={entry.title}
                    lang={lang}
                    progress={entry.progress}
                    badge={badge}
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
                </div>
              );
            })}
          </Shelf>
        ) : null}

        {forYouRail.length > 0 ? (
          <Shelf title="Для вас" more={{ href: "#/catalog", label: "Каталог" }}>
            {forYouRail.map(renderCard)}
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
        <span className="home-foot__mark">
          <span className="home-foot__dot" aria-hidden="true" />
          КАДР · Тихое кино для долгого вечера
        </span>
        <a className="home-foot__link" href="#/catalog">
          Весь каталог
          <ArrowUpRight size={14} strokeWidth={1.8} aria-hidden="true" />
        </a>
      </footer>
    </div>
  );
}

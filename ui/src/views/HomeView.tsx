import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, ArrowUpRight, Check, FolderPlus, Info, Play, Plus, Tv } from "lucide-react";
import { formatRuntime, formatSeasons, type ApiTitle, type Lang } from "../data";
import type { RailCard } from "../model";
import { HeroBackdrop, PosterArt } from "../Artwork";
import { Rail } from "../components/Rail";
import { PosterCard, StillCard, TrendCard } from "../components/Cards";
import { TmdbCredit } from "../components/Bits";
import { MoodLauncher } from "../components/MoodPicker";
import { SmartRails, type HomeRail, type RailItem } from "../components/Rails";

export type HeroPick = { index: number; label: string; meta?: string };

export type RecommendBlock = {
  kicker: string;
  title: string;
  note?: string;
  /** Видимая строка-причина: почему эта подборка здесь (реальные данные). */
  reason?: string;
  items: RailCard[];
};

type HomeViewProps = {
  t: (en: string, ru: string) => string;
  lang: Lang;
  ru: boolean;
  hero: RailCard | null;
  heroPicks: HeroPick[];
  heroPickIndex: number;
  onPickHero: (index: number) => void;
  onHeroPlay: () => void;
  onHeroTv?: () => void;
  onHeroInfo: () => void;
  onHeroSave: () => void;
  heroSaved: boolean;
  heroPlayLabel: string;
  heroProgressPct: number;
  heroResumeText: string;
  continueItems: RailCard[];
  /** Строка-причина для «Продолжить просмотр» (последний просмотренный тайтл). */
  continueReason?: string;
  recommend: RecommendBlock | null;
  /** Источник рекомендаций ещё не определён: на месте полки стоят неинтерактивные заглушки. */
  recommendLoading?: boolean;
  /** Полка «Новое в библиотеке»: последние добавленные локальные тайтлы (до 12). */
  newTitles?: RailCard[];
  /** Умные полки (task-61): GET /api/home/rails — «Следующая серия», «Досмотреть», «Начать сериал», «Давно не смотрели». */
  rails?: HomeRail[];
  onRailActivate?: (item: RailItem) => void;
  trending: RailCard[];
  libraryMovies: RailCard[];
  librarySeries: RailCard[];
  onBrowse: (page: number) => void;
  onOpen: (card: RailCard) => void;
  onResume?: (card: RailCard) => void;
  onOpenSettings: () => void;
  /** KADR Android app: show phone video search instead of desktop folder copy. */
  androidHost?: boolean;
  onAndroidRescan?: () => void;
  scanBusy?: boolean;
  scanError?: string;
  scanMessage?: string;
  addTile: boolean;
  footerNote?: ReactNode;
  /** task-64 (F5): открыть модалку «Что посмотреть вечером». */
  onOpenMood?: () => void;
  /** task-64 (F5): «Случайный фильм» открывает тайтл. */
  onRandomTitle?: (title: ApiTitle) => void;
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Non-interactive placeholders shaped like PosterCard: reserve the picks shelf while its source loads. */
const GHOST_CARDS = Array.from({ length: 8 }, (_, index) => (
  <span key={index} className="nx-pcard nx-ghost" aria-hidden="true">
    <span className="pcard-art nx-pcard__art" />
    <span className="pcard-info nx-stub">
      <span className="nx-ghost__bar" />
      <span className="nx-ghost__bar nx-ghost__bar--short" />
    </span>
  </span>
));

export function HomeView(props: HomeViewProps) {
  const { t, lang, ru, hero, onOpen, onResume } = props;

  /* ── Кроссфейд героя (логика «Ателье» сохранена) ───────────────────────────
     При смене выбора старый кадр остаётся под новым как «уходящий» слой и гаснет
     (opacity, кривая --n-ease-curtain, см. home.css). Только opacity — без сдвига
     текста. При prefers-reduced-motion / html.kadr-reduced-motion новый кадр встаёт
     мгновенно, ghost не создаётся. */
  type HeroFrame = { key: string; backdrop: string | null; poster: string | null };
  const prevHero = useRef<HeroFrame | null>(null);
  const [ghost, setGhost] = useState<(HeroFrame & { n: number }) | null>(null);
  const ghostNo = useRef(0);
  // Мета-строка: если части не помещаются в одну линию (узкий экран, длинный жанр),
  // разделители-точки убираются, части встают по gap — без висящей «·».
  const metaRef = useRef<HTMLUListElement>(null);
  const [metaWrapped, setMetaWrapped] = useState(false);
  const heroKey = hero?.key ?? "";
  const heroBackdrop = hero?.backdrop ?? null;
  const heroPoster = hero?.poster ?? null;
  // Зависимости — только примитивы: посторонняя перерисовка HomeView не обрывает кроссфейд.
  useEffect(() => {
    const last = prevHero.current;
    const reduced =
      (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) ||
      document.documentElement.classList.contains("kadr-reduced-motion");
    if (!heroKey || reduced) {
      setGhost(null);
    } else if (last && last.key !== heroKey && (last.backdrop !== heroBackdrop || last.poster !== heroPoster)) {
      ghostNo.current += 1;
      setGhost({ ...last, n: ghostNo.current });
    }
    prevHero.current = heroKey ? { key: heroKey, backdrop: heroBackdrop, poster: heroPoster } : null;
  }, [heroKey, heroBackdrop, heroPoster]);

  const prevLabel = t("Scroll back", "Прокрутить назад");
  const nextLabel = t("Scroll forward", "Прокрутить вперёд");

  // data-row как раньше (пульт App).
  const continueRow = 2;
  const recommendRow = 3;
  const newRow = 4;
  const trendingRow = 5;
  const shelfRow = 5;
  const footRow = 7;

  const cardBase = { onOpen, lang, ru };
  const libraryMovies = props.libraryMovies;
  const librarySeries = props.librarySeries;

  /* Мета-строка героя: рейтинг TMDB, год, длительность (фильм) / число сезонов (сериал)
     и до двух жанров — только из собственных данных тайтла; пустые, прочерки и повторы
     отбрасываются. Длительность App уже отформатировал в heroPicks[].meta активного пункта. */
  const heroMeta = (() => {
    const parts: { key: string; label: string; className?: string }[] = [];
    const seen = new Set<string>();
    const placeholders = new Set(["", "—", "–", "-", "n/a", "null", "undefined"]);
    const push = (key: string, raw: string | null | undefined, className?: string) => {
      const label = (raw ?? "").replace(/\s+/g, " ").trim();
      const norm = label.toLowerCase();
      if (placeholders.has(norm) || seen.has(norm)) return;
      seen.add(norm);
      parts.push({ key, label, className });
    };
    if (hero) {
      if (hero.rating != null && Number.isFinite(hero.rating) && hero.rating > 0) {
        push("rating", hero.rating.toFixed(1), "hero-rating");
      }
      push("year", hero.year);
      const billMeta = props.heroPicks.find((pick) => pick.index === props.heroPickIndex)?.meta ?? "";
      if (hero.kind === "series") {
        // «5 сезонов» / «5 сезона» / «5 seasons»: кириллица не входит в \w, границу проверяем lookahead.
        const seasons = /(\d+)\s*(?:сезон|season)/i.exec(billMeta);
        const count = seasons ? Number(seasons[1]) : 0;
        if (count > 0) push("duration", formatSeasons(count, lang), "hero-duration");
      } else {
        // «2 ч 22 мин», «45 мин» (ru) и «2h 22m» / «45 min» (en).
        const runtime = /(?:(\d+)\s*(?:ч|h)\s*)?(\d+)\s*(?:мин|min|m)(?![a-zа-яё])/i.exec(billMeta);
        const minutes = runtime ? (Number(runtime[1]) || 0) * 60 + (Number(runtime[2]) || 0) : 0;
        if (minutes > 0) push("duration", formatRuntime(minutes, lang), "hero-duration");
      }
      // До двух уникальных жанров: дубли (в т.ч. отличающиеся регистром) не съедают второй слот.
      let genreCount = 0;
      for (const genre of hero.genres ?? []) {
        if (genreCount >= 2) break;
        const before = parts.length;
        push("genre:" + String(genre).toLowerCase(), genre);
        if (parts.length > before) genreCount++;
      }
    }
    return parts;
  })();
  const heroMetaKey = heroMeta.map((part) => part.label).join("|");
  useLayoutEffect(() => {
    const el = metaRef.current;
    if (!el) {
      setMetaWrapped(false);
      return;
    }
    const measure = () => {
      const items = Array.from(el.children) as HTMLElement[];
      if (items.length < 2) {
        setMetaWrapped(false);
        return;
      }
      // Меряем ЕСТЕСТВЕННУЮ однострочную раскладку (скрытый клон без .is-wrapped):
      // свёрнутый вариант уже без точек и потому может помещаться — живой DOM дал бы осцилляцию.
      const probe = el.cloneNode(true) as HTMLElement;
      probe.classList.remove("is-wrapped");
      probe.setAttribute("aria-hidden", "true");
      probe.style.position = "absolute";
      probe.style.left = "-9999px";
      probe.style.top = "0";
      probe.style.visibility = "hidden";
      probe.style.pointerEvents = "none";
      probe.style.display = "flex";
      probe.style.flexWrap = "wrap";
      probe.style.margin = "0";
      probe.style.padding = "0";
      const parent = el.parentElement;
      if (parent) {
        const ps = getComputedStyle(parent);
        const avail = parent.clientWidth - parseFloat(ps.paddingLeft || "0") - parseFloat(ps.paddingRight || "0");
        probe.style.width = Math.max(0, avail) + "px";
      } else {
        probe.style.width = "100%";
      }
      probe.style.maxWidth = "100%";
      parent?.appendChild(probe);
      let wraps = false;
      try {
        const probeItems = Array.from(probe.children) as HTMLElement[];
        if (probeItems.length >= 2) {
          const firstTop = probeItems[0].getBoundingClientRect().top;
          wraps = probeItems.some((item) => Math.abs(item.getBoundingClientRect().top - firstTop) > 2);
        }
      } finally {
        probe.remove();
      }
      setMetaWrapped(wraps);
    };
    measure();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(el);
    }
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [heroKey, heroMetaKey, hero?.title, hero?.originalTitle, hero?.synopsis]);

  /* ── Лента-перфорация: только реальные названия ───────────────────────────
     Первые 5–6 названий из trending → recommend.items → newTitles, без повторов. */
  const tickerTitles: string[] = (() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const sources: (RailCard[] | undefined)[] = [props.trending, props.recommend?.items, props.newTitles];
    for (const src of sources) {
      for (const card of src ?? []) {
        const name = (card.title ?? "").replace(/\s+/g, " ").trim();
        const norm = name.toLowerCase();
        if (!name || seen.has(norm)) continue;
        seen.add(norm);
        out.push(name);
        if (out.length >= 6) break;
      }
      if (out.length >= 6) break;
    }
    return out;
  })();

  // i18n-хелпер для кикеров глав.
  // In the Android app an empty library should stay clean: the "evening" picker
  // only makes sense once there is something to pick from.
  const hasSmart = Boolean(props.rails && props.rails.length > 0 && props.onRailActivate);
  const hasLocalLibrary = Boolean(
    props.hero || props.newTitles?.length || props.libraryMovies.length || props.librarySeries.length || hasSmart,
  );
  const hasMood = Boolean(props.onOpenMood && props.onRandomTitle && (!props.androidHost || hasLocalLibrary));
  const showRecSkeleton =
    Boolean(props.recommendLoading) && !(props.recommend && props.recommend.items.length > 0);

  return (
    <div className="home-view">
      {hero ? (
        <section
          className={"nx-hero" + (ghost ? " is-crossing" : "")}
          data-surface="hall"
          aria-labelledby="hero-title"
        >
          <div className="nx-hero__stage" aria-hidden="true">
            {ghost && (
              <div className="nx-hero__ghost" key={ghost.n} onAnimationEnd={() => setGhost(null)}>
                <HeroBackdrop key={ghost.key} backdrop={ghost.backdrop} poster={ghost.poster} />
              </div>
            )}
            <div className="nx-hero__frame" key={hero.key}>
              <HeroBackdrop backdrop={hero.backdrop} poster={hero.poster} />
            </div>
            <span className="nx-hero__scrim" data-nx="hero-scrim" />
          </div>

          <div className="nx-hero__inner">
            <div className="nx-hero__copy" key={hero.key + ":copy"}>
              <div className="nx-hero__kicker nx-rise" style={{ ["--i" as string]: 0 }}>
                <i aria-hidden="true" />
                <span>{t("Tonight at KADR", "Сегодня в зале")}</span>
              </div>
              <h1 className="nx-hero__title nx-rise" id="hero-title" style={{ ["--i" as string]: 1 }}>
                {hero.title}
              </h1>
              {hero.originalTitle && (
                <p className="nx-hero__original nx-rise" style={{ ["--i" as string]: 2 }}>
                  {hero.originalTitle}
                </p>
              )}
              {heroMeta.length > 0 && (
                <ul
                  className={"nx-hero__meta nx-rise" + (metaWrapped ? " is-wrapped" : "")}
                  ref={metaRef}
                  style={{ ["--i" as string]: 3 }}
                >
                  {heroMeta.map((part) => (
                    <li key={part.key} className={part.className}>
                      {part.label}
                    </li>
                  ))}
                </ul>
              )}
              {hero.synopsis && (
                <p className="nx-hero__synopsis nx-rise" style={{ ["--i" as string]: 4 }}>
                  {hero.synopsis}
                </p>
              )}
              <div className="nx-hero__actions nx-rise" data-row={1} style={{ ["--i" as string]: 5 }}>
                <button
                  type="button"
                  id="homePrimary"
                  data-row={1}
                  className="nx-btn nx-btn--solid nx-hero__play"
                  onClick={props.onHeroPlay}
                >
                  <Play size={17} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                  <span>{props.heroPlayLabel}</span>
                  <ArrowRight className="nx-hero__play-arrow" size={18} aria-hidden="true" />
                </button>
                {props.onHeroTv && (
                  <button
                    type="button"
                    id="heroTvBtn"
                    data-row={1}
                    className="nx-btn nx-btn--ghost"
                    onClick={props.onHeroTv}
                    aria-label={t("Watch on TV", "Смотреть на ТВ")}
                  >
                    <Tv size={17} aria-hidden="true" />
                    <span>{t("On TV", "На ТВ")}</span>
                  </button>
                )}
                <button
                  type="button"
                  data-row={1}
                  className="nx-btn nx-btn--ghost"
                  onClick={props.onHeroInfo}
                >
                  <Info size={17} aria-hidden="true" />
                  <span>{t("More info", "Подробнее")}</span>
                </button>
                <button
                  type="button"
                  data-row={1}
                  className="nx-btn nx-btn--quiet nx-hero__save"
                  aria-pressed={props.heroSaved}
                  onClick={props.onHeroSave}
                >
                  {props.heroSaved ? (
                    <Check size={17} aria-hidden="true" />
                  ) : (
                    <Plus size={17} aria-hidden="true" />
                  )}
                  <span>
                    {props.heroSaved ? t("In my list", "В моём списке") : t("My list", "В мой список")}
                  </span>
                </button>
              </div>
              {props.heroProgressPct > 0 && (
                <div className="nx-hero__progress nx-rise" style={{ ["--i" as string]: 6 }}>
                  <span className="nx-hero__progress-label">{props.heroResumeText}</span>
                  <span
                    className="nx-hero__progress-track"
                    role="progressbar"
                    aria-label={t("Watched", "Просмотрено")}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={props.heroProgressPct}
                  >
                    <i style={{ width: props.heroProgressPct + "%" }} />
                  </span>
                </div>
              )}
            </div>

            {props.heroPicks.length > 1 && (
              <div
                className="nx-hero__picks nx-rise"
                role="tablist"
                aria-label={t("In this issue", "В этом выпуске")}
                aria-orientation="vertical"
                style={{ ["--i" as string]: 6 }}
              >
                <div className="nx-hero__picks-head">
                  <span>{t("Programme", "Программа")}</span>
                  <span className="nx-hero__picks-count" aria-hidden="true">
                    {pad2(props.heroPicks.length)}
                  </span>
                </div>
                {props.heroPicks.map((pick, order) => {
                  const activePick = props.heroPickIndex === pick.index;
                  return (
                    <button
                      key={pick.index}
                      type="button"
                      role="tab"
                      aria-selected={activePick}
                      tabIndex={activePick ? 0 : -1}
                      data-row={1}
                      className={"nx-hero__pick" + (activePick ? " is-active" : "")}
                      onClick={() => props.onPickHero(pick.index)}
                    >
                      <span className="nx-hero__pick-no">{pad2(order + 1)}</span>
                      <span className="nx-hero__pick-copy">
                        <span className="nx-hero__pick-name">{pick.label}</span>
                        {pick.meta && <span className="nx-hero__pick-meta">{pick.meta}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      ) : (
        <section className="nx-hero nx-hero--plain" data-surface="hall" aria-labelledby="hero-title">
          <div className="nx-hero__stage" aria-hidden="true">
            <span className="nx-hero__curtain" />
            <span className="nx-hero__scrim" data-nx="hero-scrim" />
          </div>
          <div className="nx-hero__inner">
            <div className="nx-hero__copy">
              <div className="nx-hero__kicker nx-rise" style={{ ["--i" as string]: 0 }}>
                <i aria-hidden="true" />
                <span>KADR</span>
              </div>
              <h1 className="nx-hero__title nx-rise" id="hero-title" style={{ ["--i" as string]: 1 }}>
                {t("Your cinema starts here", "Ваш кинотеатр начинается здесь")}
              </h1>
              <p className="nx-hero__synopsis nx-rise" style={{ ["--i" as string]: 2 }}>
                {props.androidHost
                  ? t(
                      "KADR finds videos on this phone by itself. Tap the button and the catalog fills up.",
                      "KADR сам находит видео на этом телефоне. Нажмите кнопку — и каталог наполнится.",
                    )
                  : t(
                      "Point KADR at a folder of films and series. It will scan the files, collect posters and keep your place.",
                      "Укажите KADR папку с фильмами и сериалами. Он просканирует файлы, соберёт постеры и сохранит ваш прогресс.",
                    )}
              </p>
              <div className="nx-hero__actions nx-rise" data-row={1} style={{ ["--i" as string]: 3 }}>
                <button
                  type="button"
                  data-row={1}
                  className="nx-btn nx-btn--solid nx-hero__play"
                  id="homePrimary"
                  disabled={Boolean(props.androidHost && props.scanBusy)}
                  onClick={props.androidHost && props.onAndroidRescan ? props.onAndroidRescan : props.onOpenSettings}
                >
                  <FolderPlus size={17} aria-hidden="true" />
                  <span>
                    {props.androidHost
                      ? props.scanBusy
                        ? t("Searching…", "Ищем…")
                        : t("Find videos", "Найти видео")
                      : t("Add a folder", "Добавить папку")}
                  </span>
                  <ArrowRight className="nx-hero__play-arrow" size={18} aria-hidden="true" />
                </button>
              </div>
              {props.androidHost && props.scanError && (
                <p className="scan-error nx-hero__status" role="alert">{props.scanError}</p>
              )}
              {props.androidHost && props.scanMessage && (
                <p className="scan-ok nx-hero__status" role="status" aria-live="polite">{props.scanMessage}</p>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Лента-перфорация: реальные названия из программы; вторая копия — для бесшовности. */}
      {tickerTitles.length > 0 && (
        <div className="nx-ticker" role="marquee" aria-label={t("Now in the programme", "Сейчас в программе")}>
          <div className="nx-ticker__track">
            <span className="nx-ticker__group">
              <b className="nx-ticker__label">{t("NOW IN THE PROGRAMME", "СЕЙЧАС В ПРОГРАММЕ")}</b>
              {tickerTitles.map((title, i) => (
                <span className="nx-ticker__item" key={"a" + i}>
                  <i aria-hidden="true" />
                  {title}
                </span>
              ))}
            </span>
            <span className="nx-ticker__group" aria-hidden="true">
              <b className="nx-ticker__label">{t("NOW IN THE PROGRAMME", "СЕЙЧАС В ПРОГРАММЕ")}</b>
              {tickerTitles.map((title, i) => (
                <span className="nx-ticker__item" key={"b" + i}>
                  <i aria-hidden="true" />
                  {title}
                </span>
              ))}
            </span>
          </div>
        </div>
      )}

      <div className="nx-home-paper">
        {/* Глава 01 по факту показа: счётчик — CSS-функция chapterNo() в home.css. */}
        {props.continueItems.length > 0 && (
          <div className="nx-chapter nx-chapter--continue" data-nx-chapter style={{ ["--ch" as string]: "01" }}>
            <Rail
              id="continue"
              kicker={t("Keep going", "Продолжить")}
              title={t("Continue watching", "Продолжить просмотр")}
              prevLabel={prevLabel}
              nextLabel={nextLabel}
              className="rail-continue"
              reason={props.continueReason}
            >
              {props.continueItems.map((card, index) => (
                <StillCard
                  key={card.key}
                  {...cardBase}
                  card={card}
                  onResume={onResume}
                  dataRow={continueRow}
                  id={"continue-" + index}
                />
              ))}
            </Rail>
          </div>
        )}

        {hasSmart && (
          <div className="nx-chapter nx-chapter--smart" data-nx-chapter>
            <SmartRails
              rails={props.rails!}
              t={t}
              ru={ru}
              startRow={2.1}
              onActivate={props.onRailActivate!}
            />
          </div>
        )}

        {showRecSkeleton && (
          <div className="nx-chapter nx-chapter--recommend nx-chapter--pending" aria-busy="true">
            <Rail
              id="recommend"
              title={t("Recommended for you", "Рекомендуем для вас")}
              reason={t("Picking titles that fit your taste…", "Подбираем тайтлы под ваш вкус…")}
              prevLabel={prevLabel}
              nextLabel={nextLabel}
            >
              {GHOST_CARDS}
            </Rail>
          </div>
        )}

        {!showRecSkeleton && props.recommend && props.recommend.items.length > 0 && (
          <div className="nx-chapter nx-chapter--recommend" data-nx-chapter>
            <Rail
              id="recommend"
              kicker={props.recommend.kicker}
              title={props.recommend.title}
              note={props.recommend.note}
              reason={props.recommend.reason}
              prevLabel={prevLabel}
              nextLabel={nextLabel}
            >
              {props.recommend.items.map((card, index) => (
                <PosterCard
                  key={card.key}
                  {...cardBase}
                  card={card}
                  dataRow={recommendRow}
                  id={"recommend-" + index}
                />
              ))}
            </Rail>
          </div>
        )}

        {props.newTitles && props.newTitles.length > 0 && (
          <div className="nx-chapter nx-chapter--new" data-nx-chapter>
            <Rail
              id="new-in-library"
              kicker={t("Just added", "Пополнение")}
              title={t("New in the library", "Новое в библиотеке")}
              note={t(
                "What arrived on this computer most recently.",
                "То, что появилось в вашей библиотеке последним.",
              )}
              prevLabel={prevLabel}
              nextLabel={nextLabel}
              className="rail-new"
            >
              {props.newTitles.slice(0, 12).map((card, index) => (
                <PosterCard
                  key={card.key}
                  {...cardBase}
                  card={card}
                  dataRow={newRow}
                  id={"new-" + index}
                />
              ))}
            </Rail>
          </div>
        )}

        {(libraryMovies.length > 0 || librarySeries.length > 0) && (
          <section className="nx-chapter nx-chapter--collection" data-nx-chapter aria-labelledby="collection-title">
            <header className="nx-chapter__head">
              <div className="nx-chapter__heading">
                <span className="nx-chapter__kicker">{t("Your shelves", "Ваши полки")}</span>
                <h2 className="nx-chapter__title" id="collection-title">
                  {t("The collection", "Коллекция")}
                </h2>
                <p className="nx-chapter__note">
                  {t(
                    "Everything on this computer, sorted by format. Pick a hall.",
                    "Всё, что есть на этом компьютере, по формату. Выберите зал.",
                  )}
                </p>
              </div>
            </header>
            <div className="nx-tiles">
              {libraryMovies.length > 0 && (
                <button
                  type="button"
                  className="nx-tile nx-tile--films"
                  data-row={shelfRow}
                  onClick={() => props.onBrowse(1)}
                  aria-label={t(`All films — ${libraryMovies.length} titles`, `Все фильмы — ${libraryMovies.length} тайтлов`)}
                >
                  <span className="nx-tile__stack" aria-hidden="true">
                    {libraryMovies.slice(0, 3).map((card, index) => (
                      <span key={card.key} className={"nx-tile__poster nx-tile__poster--" + (index + 1)}>
                        <PosterArt poster={card.poster} title={card.title} year={card.year} kind={card.kind} lang={lang} />
                      </span>
                    ))}
                  </span>
                  <span className="nx-tile__copy">
                    <span className="nx-tile__kicker">{t("In the collection", "В коллекции")}</span>
                    <span className="nx-tile__title">
                      {t("Films", "Фильмы")}{" "}
                      <span className="nx-tile__count">{pad2(libraryMovies.length)}</span>
                    </span>
                    <span className="nx-tile__go">
                      {t("Open films", "К фильмам")}
                      <ArrowUpRight size={20} aria-hidden="true" />
                    </span>
                  </span>
                </button>
              )}
              {librarySeries.length > 0 && (
                <button
                  type="button"
                  className="nx-tile nx-tile--series"
                  data-row={shelfRow}
                  onClick={() => props.onBrowse(2)}
                  aria-label={t(`All series — ${librarySeries.length} titles`, `Все сериалы — ${librarySeries.length} сериалов`)}
                >
                  <span className="nx-tile__stack" aria-hidden="true">
                    {librarySeries.slice(0, 3).map((card, index) => (
                      <span key={card.key} className={"nx-tile__poster nx-tile__poster--" + (index + 1)}>
                        <PosterArt poster={card.poster} title={card.title} year={card.year} kind={card.kind} lang={lang} />
                      </span>
                    ))}
                  </span>
                  <span className="nx-tile__copy">
                    <span className="nx-tile__kicker">{t("In the collection", "В коллекции")}</span>
                    <span className="nx-tile__title">
                      {t("Series", "Сериалы")}{" "}
                      <span className="nx-tile__count">{pad2(librarySeries.length)}</span>
                    </span>
                    <span className="nx-tile__go">
                      {t("Open series", "К сериалам")}
                      <ArrowUpRight size={20} aria-hidden="true" />
                    </span>
                  </span>
                </button>
              )}
            </div>
          </section>
        )}

        {props.trending.length > 0 && (
          <div className="nx-chapter nx-chapter--trending" data-nx-chapter>
            <Rail
              id="trending"
              kicker={t("TMDB · This week", "TMDB · Неделя")}
              title={t("Now in the conversation", "Сейчас обсуждают")}
              prevLabel={prevLabel}
              nextLabel={nextLabel}
              className="rail-trend"
            >
              {props.trending.map((card, index) => (
                <TrendCard
                  key={card.key}
                  {...cardBase}
                  card={{ ...card, rank: index + 1 }}
                  dataRow={trendingRow}
                  id={"trend-" + index}
                />
              ))}
            </Rail>
          </div>
        )}

        {hasMood && (
          <section className="nx-mood" aria-label={t("Evening at KADR", "Вечер в KADR")}>
            <MoodLauncher onOpenMood={props.onOpenMood!} onOpenTitle={props.onRandomTitle!} t={t} lang={lang} />
          </section>
        )}
      </div>

      {props.footerNote}

      <footer className="nx-foot">
        <div className="nx-foot__inner">
          <div className="nx-foot__brand">
            <span className="nx-foot__mark" aria-hidden="true">
              KA<span>D</span>R
            </span>
            <p className="nx-foot__text">
              {props.androidHost
                ? t(
                    "A local-first cinema. Your files, your progress, your library — kept on this phone.",
                    "Локальный кинотеатр. Ваши файлы, ваш прогресс и ваша медиатека — на этом телефоне.",
                  )
                : t(
                    "A local-first cinema. Your files, your progress, your library — kept on this computer.",
                    "Локальный кинотеатр. Ваши файлы, ваш прогресс и ваша медиатека — на этом компьютере.",
                  )}
            </p>
          </div>
          <div className="nx-foot__side">
            {props.androidHost ? (
              <button
                type="button"
                className="nx-btn nx-btn--solid nx-foot__add"
                data-row={footRow}
                disabled={Boolean(props.scanBusy)}
                onClick={props.onAndroidRescan}
              >
                <FolderPlus size={17} aria-hidden="true" />
                <span>{props.scanBusy ? t("Searching…", "Ищем…") : t("Find videos", "Найти видео")}</span>
              </button>
            ) : (
              props.addTile && (
                <button type="button" className="nx-btn nx-btn--solid nx-foot__add" data-row={footRow} onClick={props.onOpenSettings}>
                  <FolderPlus size={17} aria-hidden="true" />
                  <span>{t("Add films", "Добавить фильмы")}</span>
                </button>
              )
            )}
            <TmdbCredit lang={lang} />
          </div>
        </div>
      </footer>
    </div>
  );
}

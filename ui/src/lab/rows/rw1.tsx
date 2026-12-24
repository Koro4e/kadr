import type { RefObject } from "react";
import { useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Bookmark, Check, ChevronRight, Pause, Play, Plus, Star, X } from "lucide-react";
import type { LabTitle, LabVariantProps } from "../types";
import { synopsisOf } from "../data";
import {
  byRating,
  clockLong,
  genreOf,
  kindOf,
  lengthOf,
  libraryStats,
  newestOf,
  pick,
  pluralFiles,
  pluralMovies,
  pluralSeasons,
  pluralSeries,
  pluralTitles,
  popularNames,
  resumeEntries,
  resumeMeta,
  runtimeLabel,
  scoreOf,
  type ResumeEntry,
} from "./model";
import { RailArrows } from "./RailArrows";
import {
  prefersReduced,
  scrollRootTop,
  scrollWithin,
  trapTab,
  useEmblaRail,
  useEscape,
  useFavorites,
  useOverlayFocus,
  useScrollLock,
} from "./rail";
import "./rw1.css";

const navItems: { label: string; target: string | null }[] = [
  { label: "Главная", target: null },
  { label: "Фильмы", target: "#rw1-films" },
  { label: "Сериалы", target: "#rw1-series" },
  { label: "Новинки", target: "#rw1-new" },
  { label: "Моё", target: "#rw1-mine" },
];

function Rw1ContinueCard({
  entry,
  onOpen,
  onPlay,
}: {
  entry: ResumeEntry;
  onOpen: (item: LabTitle) => void;
  onPlay: (item: LabTitle) => void;
}) {
  return (
    <article className="rw1-resume">
      <button
        type="button"
        className="rw1-resume__hit"
        onClick={() => onOpen(entry.item)}
        aria-label={`${entry.item.title}: открыть описание`}
      >
        <img
          className="rw1-resume__img"
          src={entry.item.backdrop ?? entry.item.poster}
          alt=""
          aria-hidden="true"
          loading="lazy"
        />
        <span className="rw1-resume__scrim" aria-hidden="true" />
        <span className="rw1-resume__base" aria-hidden="true">
          <span className="rw1-resume__title">{entry.item.title}</span>
          <span className="rw1-resume__meta">{resumeMeta(entry)}</span>
        </span>
        <span className="rw1-resume__reveal" aria-hidden="true">
          <span className="rw1-resume__r-title">{entry.item.title}</span>
          <span className="rw1-resume__r-meta">
            {entry.item.year} · {genreOf(entry.item)} · ★ {scoreOf(entry.item)}
          </span>
          <span className="rw1-resume__r-syn">{synopsisOf(entry.item, 146)}</span>
          <span className="rw1-resume__r-cue">
            Подробнее <ChevronRight size={14} aria-hidden="true" />
          </span>
        </span>
      </button>
      <div className="rw1-resume__bar" aria-hidden="true">
        <span style={{ width: `${entry.progress}%` }} />
      </div>
      <button
        type="button"
        className="rw1-resume__play"
        onClick={() => onPlay(entry.item)}
        aria-label={`Продолжить: ${entry.item.title}`}
      >
        <Play size={16} fill="currentColor" aria-hidden="true" />
      </button>
    </article>
  );
}

function Rw1ContinueRail({
  entries,
  onOpen,
  onPlay,
}: {
  entries: ResumeEntry[];
  onOpen: (item: LabTitle) => void;
  onPlay: (item: LabTitle) => void;
}) {
  const rail = useEmblaRail({ dragFree: true });
  return (
    <section className="rw1-sec" aria-labelledby="rw1-continue-title">
      <div className="rw1-head">
        <div className="rw1-head__copy">
          <h2 id="rw1-continue-title" className="rw1-head__title">
            Продолжить просмотр
          </h2>
          <p className="rw1-head__sub">Начатое ждёт на этом устройстве · {pluralTitles(entries.length)}</p>
        </div>
        <RailArrows
          className="rw1-arrows"
          label="Продолжить просмотр"
          canPrev={rail.canPrev}
          canNext={rail.canNext}
          onPrev={rail.prev}
          onNext={rail.next}
        />
      </div>
      <div className="rw1-rail" ref={rail.viewportRef}>
        <div className="rw1-track">
          {entries.map((entry) => (
            <Rw1ContinueCard key={entry.item.id} entry={entry} onOpen={onOpen} onPlay={onPlay} />
          ))}
        </div>
      </div>
    </section>
  );
}

function Rw1PosterCard({
  item,
  saved,
  onOpen,
  onToggle,
}: {
  item: LabTitle;
  saved: boolean;
  onOpen: (item: LabTitle) => void;
  onToggle: (name: string) => void;
}) {
  return (
    <article className={saved ? "rw1-poster-wrap is-saved" : "rw1-poster-wrap"}>
      <button
        type="button"
        className="rw1-poster"
        onClick={() => onOpen(item)}
        aria-label={`${item.title}: подробнее`}
      >
        <span className="rw1-poster__art">
          <img src={item.poster} alt="" aria-hidden="true" loading="lazy" />
          <span className="rw1-poster__rating" aria-hidden="true">
            <Star size={11} fill="currentColor" strokeWidth={0} />
            {scoreOf(item)}
          </span>
          <span className="rw1-poster__reveal" aria-hidden="true">
            <span className="rw1-poster__syn">{synopsisOf(item, 118)}</span>
            <span className="rw1-poster__cue">
              Подробнее <ChevronRight size={13} aria-hidden="true" />
            </span>
          </span>
        </span>
        <span className="rw1-poster__info" aria-hidden="true">
          <span className="rw1-poster__title">{item.title}</span>
          <span className="rw1-poster__meta">
            {item.year} · {genreOf(item)}
          </span>
        </span>
      </button>
      <button
        type="button"
        className="rw1-poster__book"
        onClick={() => onToggle(item.title)}
        aria-pressed={saved}
        aria-label={saved ? `Убрать из списка: ${item.title}` : `В список: ${item.title}`}
      >
        {saved ? <Check size={15} aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
      </button>
    </article>
  );
}

function Rw1PosterRail({
  id,
  title,
  sub,
  items,
  saved,
  onOpen,
  onToggle,
  empty,
  dragFree = false,
}: {
  id: string;
  title: string;
  sub: string;
  items: LabTitle[];
  saved: (name: string) => boolean;
  onOpen: (item: LabTitle) => void;
  onToggle: (name: string) => void;
  empty?: string;
  dragFree?: boolean;
}) {
  const rail = useEmblaRail({ dragFree });
  const headingId = `${id}-title`;
  return (
    <section className="rw1-sec" id={id} aria-labelledby={headingId}>
      <div className="rw1-head">
        <div className="rw1-head__copy">
          <h2 id={headingId} className="rw1-head__title">
            {title}
          </h2>
          <p className="rw1-head__sub">{sub}</p>
        </div>
        {items.length > 0 && (
          <RailArrows
            className="rw1-arrows"
            label={title}
            canPrev={rail.canPrev}
            canNext={rail.canNext}
            onPrev={rail.prev}
            onNext={rail.next}
          />
        )}
      </div>
      {items.length === 0 ? (
        <p className="rw1-empty">{empty ?? "Здесь пока ничего нет."}</p>
      ) : (
        <div className="rw1-rail" ref={rail.viewportRef}>
          <div className="rw1-track">
            {items.map((item) => (
              <Rw1PosterCard
                key={item.id}
                item={item}
                saved={saved(item.title)}
                onOpen={onOpen}
                onToggle={onToggle}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

type Rw1LookProps = {
  item: LabTitle;
  player: boolean;
  playing: boolean;
  entry?: ResumeEntry;
  saved: boolean;
  panelRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onPlay: () => void;
  onDescription: () => void;
  onTogglePlay: () => void;
  onToggleList: () => void;
};

function Rw1Look({
  item,
  player,
  playing,
  entry,
  saved,
  panelRef,
  onClose,
  onPlay,
  onDescription,
  onTogglePlay,
  onToggleList,
}: Rw1LookProps) {
  const reduce = prefersReduced();
  const isResuming = Boolean(entry && entry.progress > 0);
  const totalMin = entry?.totalMin ?? item.runtime ?? 0;
  const watched = entry ? Math.max(0, entry.totalMin - entry.remaining) : 0;
  const label = entry || item.runtime ? `${entry?.progress ?? 0}%` : "Новый просмотр";
  return (
    <motion.div
      className="rw1-look"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduce ? 0 : 0.22, ease: "easeOut" }}
    >
      <div className="rw1-look__scrim" aria-hidden="true" onClick={onClose} />
      <motion.div
        ref={panelRef}
        className="rw1-look__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rw1-look-title"
        tabIndex={-1}
        onKeyDown={trapTab}
        initial={{ x: reduce ? 0 : 64, opacity: reduce ? 0 : 1 }}
        animate={{ x: 0, opacity: 1 }}
        exit={{ x: reduce ? 0 : 48, opacity: 0 }}
        transition={{ duration: reduce ? 0 : 0.32, ease: [0.22, 0.8, 0.24, 1] }}
      >
        <button
          type="button"
          className="rw1-look__close"
          onClick={onClose}
          aria-label="Закрыть карточку"
          data-autofocus
        >
          <X size={18} aria-hidden="true" />
        </button>
        {!player ? (
          <div className="rw1-look__content">
            <div className="rw1-look__hero">
              <img src={item.backdrop ?? item.poster} alt="" aria-hidden="true" />
              <span className="rw1-look__hero-shade" aria-hidden="true" />
              <span className="rw1-look__kind">
                {kindOf(item)} · {item.year}
              </span>
            </div>
            <div className="rw1-look__body">
              <div className="rw1-look__title-row">
                <img className="rw1-look__thumb" src={item.poster} alt="" aria-hidden="true" />
                <div className="rw1-look__title-col">
                  <h2 id="rw1-look-title" className="rw1-look__title">
                    {item.title}
                  </h2>
                  <p className="rw1-look__orig">{item.original}</p>
                  <div className="rw1-look__chips">
                    <span className="rw1-look__chip rw1-look__chip--score">
                      <Star size={12} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                      {scoreOf(item)}
                    </span>
                    <span className="rw1-look__chip">{lengthOf(item)}</span>
                    <span className="rw1-look__chip">{genreOf(item)}</span>
                  </div>
                </div>
              </div>
              <p className="rw1-look__syn">{synopsisOf(item, 620)}</p>
              {entry && (
                <div className="rw1-look__resume">
                  <div className="rw1-look__resume-top">
                    <span>{resumeMeta(entry)}</span>
                    <span>{entry.progress}%</span>
                  </div>
                  <div className="rw1-look__resume-bar" aria-hidden="true">
                    <span style={{ width: `${entry.progress}%` }} />
                  </div>
                </div>
              )}
              <div className="rw1-look__actions">
                <button type="button" className="rw1-btn rw1-btn--primary" onClick={onPlay}>
                  <Play size={16} fill="currentColor" aria-hidden="true" />
                  {isResuming ? "Продолжить" : "Смотреть"}
                </button>
                <button
                  type="button"
                  className="rw1-btn rw1-btn--icon-ghost"
                  onClick={onToggleList}
                  aria-pressed={saved}
                >
                  {saved ? (
                    <Bookmark size={16} fill="currentColor" aria-hidden="true" />
                  ) : (
                    <Plus size={16} aria-hidden="true" />
                  )}
                  {saved ? "В списке" : "В список"}
                </button>
              </div>
              <p className="rw1-look__note">
                {pluralFiles(1)} из вашей локальной библиотеки · KADR ничего не загружает из сети.
              </p>
            </div>
          </div>
        ) : (
          <div className="rw1-look__player">
            <img
              className="rw1-look__p-bg"
              src={item.backdrop ?? item.poster}
              alt=""
              aria-hidden="true"
            />
            <span className="rw1-look__p-shade" aria-hidden="true" />
            <div className="rw1-look__p-inner">
              <p className="rw1-kicker">{playing ? "Идёт показ" : isResuming ? "Продолжим?" : "Готово к показу"}</p>
              <h2 id="rw1-look-title" className="rw1-look__p-title">
                {item.title}
              </h2>
              <p className="rw1-look__p-meta">{entry ? resumeMeta(entry) : `${kindOf(item)} · ${lengthOf(item)}`}</p>
              {(entry || item.runtime) && (
                <div className="rw1-look__p-progress">
                  <div
                    className="rw1-look__p-bar"
                    role="progressbar"
                    aria-label="Позиция просмотра"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={entry?.progress ?? 0}
                  >
                    <span style={{ width: `${entry?.progress ?? 0}%` }} />
                  </div>
                  <div className="rw1-look__p-times">
                    <span>{clockLong(watched)}</span>
                    <span>{label} · {clockLong(totalMin)}</span>
                  </div>
                </div>
              )}
              <div className="rw1-look__actions">
                <button type="button" className="rw1-btn rw1-btn--primary" onClick={onTogglePlay}>
                  {playing ? (
                    <Pause size={16} aria-hidden="true" />
                  ) : (
                    <Play size={16} fill="currentColor" aria-hidden="true" />
                  )}
                  {playing ? "Пауза" : "Продолжить"}
                </button>
                <button type="button" className="rw1-btn rw1-btn--ghost-dark" onClick={onDescription}>
                  К описанию
                </button>
                <button
                  type="button"
                  className="rw1-btn rw1-btn--icon-ghost rw1-btn--dark"
                  onClick={onToggleList}
                  aria-pressed={saved}
                >
                  {saved ? (
                    <Bookmark size={16} fill="currentColor" aria-hidden="true" />
                  ) : (
                    <Plus size={16} aria-hidden="true" />
                  )}
                  {saved ? "В списке" : "В список"}
                </button>
              </div>
              <p className="rw1-look__note rw1-look__note--dark">
                Демо-плеер: файл останется на устройстве, а показ откроется в приложении KADR.
              </p>
            </div>
          </div>
        )}
      </motion.div>
    </motion.div>
  );
}

export function Rw1({ titles }: LabVariantProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [look, setLook] = useState<{ item: LabTitle; player: boolean } | null>(null);
  const [playing, setPlaying] = useState(false);
  const { favorites, has, toggle } = useFavorites(titles);
  const stats = useMemo(() => libraryStats(titles), [titles]);
  const entries = useMemo(() => resumeEntries(titles), [titles]);
  const feature = useMemo(() => pick(titles, ["Дюна: Часть вторая"])[0] ?? titles[0], [titles]);
  const popular = useMemo(() => pick(titles, popularNames), [titles]);
  const fresh = useMemo(() => newestOf(titles, 13), [titles]);
  const movies = useMemo(() => byRating(titles.filter((item) => item.kind === "movie")), [titles]);
  const series = useMemo(() => byRating(titles.filter((item) => item.kind === "series")), [titles]);
  const mine = useMemo(() => pick(titles, favorites), [titles, favorites]);

  const openInfo = (item: LabTitle) => {
    setPlaying(false);
    setLook({ item, player: false });
  };
  const openPlayer = (item: LabTitle) => {
    setPlaying(true);
    setLook({ item, player: true });
  };
  const closeLook = () => {
    setLook(null);
    setPlaying(false);
  };

  useEscape(Boolean(look), closeLook);
  useScrollLock(rootRef, Boolean(look));
  useOverlayFocus(Boolean(look), panelRef);

  const jump = (target: string | null) => {
    if (target === null) {
      scrollRootTop(rootRef.current);
      return;
    }
    scrollWithin(rootRef.current, target, 72);
  };

  const currentEntry = look ? entries.find((entry) => entry.item.title === look.item.title) : undefined;

  return (
    <div className="rwv-root rwv-rw1" ref={rootRef}>
      <header className="rw1-top">
        <div className="rw1-top__inner">
          <button type="button" className="rw1-brand" onClick={() => jump(null)} aria-label="KADR — наверх">
            KA<span>D</span>R
          </button>
          <nav className="rw1-nav" aria-label="Разделы страницы">
            {navItems.map((item) => (
              <button
                key={item.label}
                type="button"
                className={item.target === null ? "rw1-nav__link is-current" : "rw1-nav__link"}
                onClick={() => jump(item.target)}
              >
                {item.label}
              </button>
            ))}
          </nav>
          <span className="rw1-status">
            <span className="rw1-status__dot" aria-hidden="true" />
            {pluralFiles(stats.total)} · локально
          </span>
        </div>
      </header>

      <section className="rw1-hero" aria-labelledby="rw1-hero-title">
        <img className="rw1-hero__bg" src={feature.backdrop ?? feature.poster} alt="" aria-hidden="true" />
        <div className="rw1-hero__shade" aria-hidden="true" />
        <div className="rw1-hero__inner">
          <p className="rw1-kicker">Новинка в библиотеке</p>
          <h1 id="rw1-hero-title" className="rw1-hero__title">
            {feature.title}
          </h1>
          <p className="rw1-hero__meta">
            <span className="rw1-hero__score">
              <Star size={13} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              {scoreOf(feature)}
            </span>
            <span>{feature.year}</span>
            <span>{kindOf(feature)}</span>
            <span>{genreOf(feature)}</span>
            <span>{lengthOf(feature)}</span>
          </p>
          <p className="rw1-hero__syn">{synopsisOf(feature, 176)}</p>
          <div className="rw1-hero__actions">
            <button type="button" className="rw1-btn rw1-btn--primary" onClick={() => openPlayer(feature)}>
              <Play size={16} fill="currentColor" aria-hidden="true" />
              Смотреть
            </button>
            <button type="button" className="rw1-btn rw1-btn--ghost" onClick={() => openInfo(feature)}>
              Подробнее
            </button>
          </div>
        </div>
      </section>

      <main className="rw1-main">
        <Rw1ContinueRail entries={entries} onOpen={openInfo} onPlay={openPlayer} />
        <Rw1PosterRail
          id="rw1-popular"
          title="Популярное"
          sub={`${pluralTitles(popular.length)} · чаще всего включают в KADR`}
          items={popular}
          saved={has}
          onOpen={openInfo}
          onToggle={toggle}
          dragFree
        />
        <Rw1PosterRail
          id="rw1-new"
          title="Новинки библиотеки"
          sub="Свежие поступления · 2022–2024"
          items={fresh}
          saved={has}
          onOpen={openInfo}
          onToggle={toggle}
        />
        <Rw1PosterRail
          id="rw1-films"
          title="Фильмы"
          sub={`${pluralMovies(stats.movies)} · ${runtimeLabel(stats.movieMinutes)} кино`}
          items={movies}
          saved={has}
          onOpen={openInfo}
          onToggle={toggle}
        />
        <Rw1PosterRail
          id="rw1-series"
          title="Сериалы"
          sub={`${pluralSeries(stats.series)} · ${pluralSeasons(stats.seasons)}`}
          items={series}
          saved={has}
          onOpen={openInfo}
          onToggle={toggle}
        />
        <Rw1PosterRail
          id="rw1-mine"
          title="Моё"
          sub={`${pluralTitles(mine.length)} в вашем списке`}
          items={mine}
          saved={has}
          onOpen={openInfo}
          onToggle={toggle}
          empty="В списке пока пусто. Откройте любой фильм и нажмите «В список» — он появится здесь."
        />
      </main>

      <footer className="rw1-foot">
        <div className="rw1-foot__left">
          <span className="rw1-foot__brand">
            KA<span>D</span>R
          </span>
          <span className="rw1-foot__note">
            {pluralTitles(stats.total)} · {pluralFiles(stats.total)} на этом устройстве
          </span>
        </div>
        <button type="button" className="rw1-btn rw1-btn--ghost rw1-btn--small" onClick={() => jump(null)}>
          Наверх
        </button>
      </footer>

      <AnimatePresence>
        {look && (
          <Rw1Look
            key="rw1-look"
            item={look.item}
            player={look.player}
            playing={playing}
            entry={currentEntry}
            saved={has(look.item.title)}
            panelRef={panelRef}
            onClose={closeLook}
            onPlay={() => {
              setPlaying(true);
              setLook((state) => (state ? { ...state, player: true } : state));
            }}
            onDescription={() => setLook((state) => (state ? { ...state, player: false } : state))}
            onTogglePlay={() => setPlaying((value) => !value)}
            onToggleList={() => toggle(look.item.title)}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

import { useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Bookmark, Check, Pause, Play, Star, X } from "lucide-react";
import type { LabTitle, LabVariantProps } from "../types";
import { synopsisOf } from "../data";
import {
  clockLong,
  clockShort,
  collections,
  collectionByName,
  episodeName,
  episodeRuntime,
  genreOf,
  kindOf,
  lengthOf,
  newestOf,
  pick,
  pluralFiles,
  pluralTitles,
  resumeEntries,
  resumeMeta,
  scoreOf,
  type ResumeEntry,
} from "./model";
import { RailArrows } from "./RailArrows";
import { prefersReduced, scrollRootTop, trapTab, useEmblaRail, useEscape, useFavorites, useOverlayFocus, useScrollLock } from "./rail";
import "./rw5.css";

type LibFilter = "all" | "movies" | "series" | "new" | "mine";

function Rw5Rail({
  label,
  items,
  current,
  onPlay,
  onFocus,
}: {
  label: string;
  items: LabTitle[];
  current: LabTitle | null;
  onPlay: (item: LabTitle) => void;
  onFocus: (item: LabTitle) => void;
}) {
  const rail = useEmblaRail();
  return (
    <section className="rw5-rail" aria-label={label}>
      <div className="rw5-rail__head">
        <h2 className="rw5-rail__title">{label}</h2>
        <RailArrows
          className="rw5-arrows"
          label={label}
          canPrev={rail.canPrev}
          canNext={rail.canNext}
          onPrev={rail.prev}
          onNext={rail.next}
        />
      </div>
      <div className="rw5-track" ref={rail.viewportRef}>
        {items.map((item) => {
          const isCurrent = current ? item.id === current.id : false;
          return (
            <article key={item.id} className={`rw5-card${isCurrent ? " is-current" : ""}`}>
              <button
                type="button"
                className="rw5-card__hit"
                onClick={() => onFocus(item)}
                aria-label={`${item.title}: сфокусировать на сценах продолжения`}
              >
                <span className="rw5-card__art">
                  <img src={item.poster} alt="" loading="lazy" aria-hidden="true" />
                  <span className="rw5-card__rating" aria-hidden="true">
                    <Star size={11} fill="currentColor" strokeWidth={0} /> {scoreOf(item)}
                  </span>
                  <span className="rw5-card__shade" aria-hidden="true" />
                </span>
              </button>
              <span className="rw5-card__name">{item.title}</span>
              <button
                type="button"
                className="rw5-card__play"
                onClick={() => onPlay(item)}
                aria-label={isCurrent ? `Продолжить просмотр: ${item.title}` : `Начать просмотр: ${item.title}`}
              >
                <Play size={13} fill="currentColor" aria-hidden="true" />
              </button>
            </article>
          );
        })}
      </div>
    </section>
  );
}

function EpisodeItem({
  item,
  season,
  index,
  progress,
  onClick,
}: {
  item: LabTitle;
  season: number;
  index: number;
  progress: number;
  onClick: (season: number, index: number, progress: number) => void;
}) {
  const done = progress >= 100;
  return (
    <button
      type="button"
      className={`rw5-episode${done ? " is-done" : ""}`}
      onClick={() => onClick(season, index, done ? 0 : Math.min(100, Math.round((index / 8) * 100)))}
    >
      <span className="rw5-episode__name">{episodeName(season, index)}</span>
      <span className="rw5-episode__meta">{clockShort(episodeRuntime(item, season, index))}</span>
      {done ? <Check size={12} fill="currentColor" aria-hidden="true" /> : null}
    </button>
  );
}

function Rw5Drawer({
  item,
  progress,
  playing,
  onPlay,
  onToggleBookmark,
  saved,
  onEpisode,
  onClose,
}: {
  item: LabTitle;
  progress: number;
  playing: boolean;
  onPlay: () => void;
  onToggleBookmark: () => void;
  saved: boolean;
  onEpisode: (season: number, index: number, progress: number) => void;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useEscape(true, onClose);
  useOverlayFocus(true, panelRef);
  const reduce = prefersReduced();
  const seasons = item.kind === "series" ? (item.seasons ?? 1) : 1;
  const series = item.kind === "series";
  const episodes = series ? Array.from({ length: 8 }, (_, i) => i + 1) : [];
  const [openSeason, setOpenSeason] = useState(1);
  const totalMinutes = item.kind === "series" ? 45 : (item.runtime ?? 0);
  const watchedMinutes = Math.round((progress / 100) * totalMinutes);
  const remaining = Math.max(0, totalMinutes - watchedMinutes);

  return (
    <motion.div
      className="rw5-drawer"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduce ? 0 : 0.2 }}
    >
      <div className="rw5-drawer__scrim" aria-hidden="true" onClick={onClose} />
      <motion.aside
        ref={panelRef}
        className="rw5-drawer__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rw5-drawer-title"
        tabIndex={-1}
        onKeyDownCapture={trapTab}
        initial={{ x: reduce ? 0 : 60 }}
        animate={{ x: 0 }}
        exit={{ x: reduce ? 0 : 48 }}
        transition={{ duration: reduce ? 0 : 0.3, ease: [0.22, 0.8, 0.24, 1] }}
      >
        <button type="button" className="rw5-drawer__close" onClick={onClose} aria-label="Закрыть" data-autofocus>
          <X size={18} aria-hidden="true" />
        </button>
        <div className="rw5-drawer__body">
          <div className="rw5-drawer__image">
            <img src={item.backdrop ?? item.poster} alt="" aria-hidden="true" />
            <span className="rw5-drawer__kind">{kindOf(item)} · {genreOf(item)}</span>
            {playing && (
              <span className="rw5-drawer__status">
                <span className="rw5-drawer__dot is-live" aria-hidden="true" /> Идёт показ · локальный файл
              </span>
            )}
          </div>
          <div className="rw5-drawer__info">
            <p className="rw5-drawer__kicker">Подробнее о продолжении</p>
            <h2 id="rw5-drawer-title" className="rw5-drawer__title">{item.title}</h2>
            <p className="rw5-drawer__orig">{item.original}</p>
            <p className="rw5-drawer__meta">
              {item.year} · {lengthOf(item)} · {series ? `${item.seasons} сезона` : "один фильм"} ·{" "}
              <span className="rw5-drawer__score">★ {scoreOf(item)}</span>
            </p>
            <p className="rw5-drawer__syn">{synopsisOf(item, 520)}</p>
            <div className="rw5-drawer__progress">
              <span className="rw5-progress__label">
                {resumeMeta({ item, remaining, season: openSeason, episode: 1 })}
              </span>
              <div className="rw5-progress__bar" aria-hidden="true">
                <span style={{ width: `${progress}%` }} />
              </div>
            </div>
            <div className="rw5-drawer__actions">
              <button type="button" className="rw5-drawer__play" onClick={onPlay}>
                {playing ? (
                  <Pause size={15} aria-hidden="true" />
                ) : (
                  <Play size={15} fill="currentColor" aria-hidden="true" />
                )}
                {playing ? "Пауза" : "Смотреть"}
              </button>
              <button type="button" className="rw5-drawer__book" onClick={onToggleBookmark} aria-pressed={saved}>
                {saved ? <Bookmark size={15} fill="currentColor" aria-hidden="true" /> : <Bookmark size={15} aria-hidden="true" />}
                {saved ? "В списке" : "В список"}
              </button>
            </div>
            {series && (
              <>
                <p className="rw5-drawer__kicker rw5-drawer__kicker--season">Сезоны</p>
                <div className="rw5-seasons">
                  {Array.from({ length: seasons }, (_, s) => s + 1).map((season) => (
                    <button
                      key={season}
                      type="button"
                      className="rw5-season"
                      aria-pressed={openSeason === season}
                      onClick={() => setOpenSeason(season)}
                    >
                      Сезон {season}
                    </button>
                  ))}
                </div>
                <p className="rw5-drawer__kicker rw5-drawer__kicker--episodes">Серии сезона {openSeason}</p>
                <div className="rw5-episodes">
                  {episodes.map((index) => (
                    <EpisodeItem
                      key={index}
                      item={item}
                      season={openSeason}
                      index={index}
                      progress={progress}
                      onClick={onEpisode}
                    />
                  ))}
                </div>
              </>
            )}
            <p className="rw5-drawer__note">
              Показ из локального файла библиотеки KADR · без рекламы и рекомендаций
            </p>
          </div>
        </div>
      </motion.aside>
    </motion.div>
  );
}

export function Rw5({ titles }: LabVariantProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { favorites, has, toggle } = useFavorites(titles);
  const entries = useMemo(() => resumeEntries(titles), [titles]);
  const fresh = useMemo(() => newestOf(titles, 13), [titles]);
  const night = collectionByName("Ночной сеанс") ?? collections[3];
  const nightList = useMemo(() => pick(titles, night.names), [titles, night]);

  const [currentName, setCurrentName] = useState(entries[0]?.item.title ?? titles[0]?.title ?? "");
  const [session, setSession] = useState<{ name: string; playing: boolean } | null>({
    name: entries[0]?.item.title ?? "",
    playing: false,
  });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [progressMap, setProgressMap] = useState<Record<string, number>>({});
  const [filter, setFilter] = useState<LibFilter>("all");

  const item = titles.find((title) => title.title === currentName) ?? entries[0]?.item ?? titles[0];
  const entryFromList = entries.find((candidateEntry) => candidateEntry.item.id === item.id);
  const entry: ResumeEntry = entryFromList ?? {
    item,
    progress: 0,
    totalMin: item.runtime ?? 45,
    remaining: item.runtime ?? 45,
    season: 1,
    episode: 1,
  };
  const saved = has(item.title);
  const progress = progressMap[item.title] ?? entry.progress;
  const playing = session ? session.name === item.title && session.playing : false;
  const totalMinutes = entry.totalMin;
  const watchedMinutes = Math.round((progress / 100) * totalMinutes);
  const remaining = Math.max(0, totalMinutes - watchedMinutes);

  const continueList = useMemo(
    () => entries.filter((candidate) => candidate.item.id !== item.id).slice(0, 9),
    [entries, item.id],
  );

  const library = useMemo(() => {
    if (filter === "movies") return titles.filter((candidate) => candidate.kind === "movie");
    if (filter === "series") return titles.filter((candidate) => candidate.kind === "series");
    if (filter === "new") return fresh;
    if (filter === "mine") return pick(titles, favorites);
    return titles;
  }, [titles, filter, fresh, favorites]);

  const chips = [
    { key: "all" as LibFilter, label: "Все", count: titles.length },
    {
      key: "movies" as LibFilter,
      label: "Фильмы",
      count: titles.filter((candidate) => candidate.kind === "movie").length,
    },
    {
      key: "series" as LibFilter,
      label: "Сериалы",
      count: titles.filter((candidate) => candidate.kind === "series").length,
    },
    { key: "new" as LibFilter, label: "Новинки", count: fresh.length },
    { key: "mine" as LibFilter, label: "В списке", count: favorites.length },
  ];

  useScrollLock(rootRef, drawerOpen);
  useEscape(drawerOpen, () => setDrawerOpen(false));

  const setCurrent = (candidate: LabTitle) => {
    setCurrentName(candidate.title);
    scrollRootTop(rootRef.current);
  };
  const playItem = (candidate: LabTitle) => {
    setCurrentName(candidate.title);
    setSession({ name: candidate.title, playing: true });
    scrollRootTop(rootRef.current);
  };
  const toggleSession = () => setSession((current) => {
    if (current && current.name === item.title) return { name: item.title, playing: !current.playing };
    return { name: item.title, playing: true };
  });
  const toggleBookmark = () => toggle(item.title);
  const handleEpisode = (_season: number, _index: number, progressValue: number) => {
    setProgressMap((previous) => ({ ...previous, [item.title]: progressValue }));
    setSession({ name: item.title, playing: true });
  };

  return (
    <div className="rwv-root rwv-rw5" ref={rootRef}>
      <header className="rw5-top">
        <div className="rw5-top__inner">
          <button type="button" className="rw5-brand" onClick={() => scrollRootTop(rootRef.current)}>
            KADR <span>возвращение</span>
          </button>
          <span className="rw5-top__status">{pluralTitles(titles.length)} · локально</span>
          <span className="rw5-top__count">В списке — {favorites.length}</span>
        </div>
      </header>

      <section className="rw5-hero" aria-label="Текущее продолжение">
        <div className="rw5-hero__inner">
          <div className="rw5-hero__info">
            <p className="rw5-kicker">Продолжаем просмотр</p>
            <h1 className="rw5-hero__title">{item.title}</h1>
            <p className="rw5-hero__meta">
              {item.year} · {kindOf(item)} · {lengthOf(item)} ·{" "}
              <span className="rw5-hero__score">★ {scoreOf(item)}</span>
            </p>
            <div className="rw5-clock">
              <span className="rw5-clock__pair">
                <span className="rw5-clock__time">{clockLong(watchedMinutes)}</span>
                <span className="rw5-clock__sep">/</span>
                <span className="rw5-clock__time">{clockLong(totalMinutes)}</span>
              </span>
              <span className="rw5-clock__sub">смотрено · всего хронометража</span>
            </div>
            <div className="rw5-progress">
              <div className="rw5-progress__bar" aria-hidden="true">
                <span style={{ width: `${progress}%` }} />
              </div>
              <div className="rw5-progress__foot">
                <span>{resumeMeta({ item, remaining, season: entry.season, episode: entry.episode })}</span>
                <span>на устройстве</span>
              </div>
            </div>
            <div className="rw5-hero__actions">
              <button type="button" className="rw5-hero__play" onClick={toggleSession}>
                {playing ? (
                  <Pause size={17} aria-hidden="true" />
                ) : (
                  <Play size={17} fill="currentColor" aria-hidden="true" />
                )}
                {playing ? "Пауза" : "Смотреть"}
              </button>
              <button type="button" className="rw5-hero__series" onClick={() => setDrawerOpen(true)}>
                Серии
              </button>
              <button type="button" className="rw5-hero__book" onClick={toggleBookmark} aria-pressed={saved}>
                {saved ? <Check size={16} aria-hidden="true" /> : <Bookmark size={16} aria-hidden="true" />}
                {saved ? "В списке" : "В список"}
              </button>
            </div>
            <p className="rw5-hero__note">
              {playing ? "Идёт показ · локальный файл · демо-режим" : "Готов к показу · локальный файл библиотеки"}
            </p>
          </div>
          <div className="rw5-hero__stage">
            <img src={item.backdrop ?? item.poster} alt="" aria-hidden="true" />
            <span className="rw5-hero__shade" aria-hidden="true" />
            {playing && (
              <span className="rw5-hero__status" role="status">
                <span className="rw5-status__dot is-live" aria-hidden="true" /> Идёт показ
              </span>
            )}
            <button
              type="button"
              className="rw5-hero__hit"
              onClick={toggleSession}
              aria-label={`${playing ? "Поставить на паузу" : "Начать показ"}: ${item.title}`}
            />
          </div>
        </div>
      </section>

      <Rw5Rail
        label="Продолжить просмотр"
        items={continueList.map((entryItem) => entryItem.item)}
        current={item}
        onPlay={playItem}
        onFocus={setCurrent}
      />

      <section className="rw5-lib" aria-label="Из вашей библиотеки">
        <div className="rw5-lib__head">
          <h2 className="rw5-lib__title">Из вашей библиотеки</h2>
          <div className="rw5-lib__chips" role="group" aria-label="Фильтр библиотеки">
            {chips.map((chip) => (
              <button
                key={chip.key}
                type="button"
                className="rw5-chip"
                aria-pressed={filter === chip.key}
                onClick={() => setFilter(chip.key)}
              >
                {chip.label} <span>{chip.count}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="rw5-rail" aria-label="Лента библиотеки">
          <div className="rw5-track" key={filter}>
            {library.map((candidate) => {
              const isCurrent = candidate.id === item.id;
              return (
                <article key={candidate.id} className={`rw5-card${isCurrent ? " is-current" : ""}`}>
                  <button
                    type="button"
                    className="rw5-card__hit"
                    onClick={() => setCurrent(candidate)}
                    aria-label={`${candidate.title}: сфокусировать на сценах продолжения`}
                  >
                    <span className="rw5-card__art">
                      <img src={candidate.poster} alt="" loading="lazy" aria-hidden="true" />
                      <span className="rw5-card__rating" aria-hidden="true">
                        <Star size={11} fill="currentColor" strokeWidth={0} /> {scoreOf(candidate)}
                      </span>
                      <span className="rw5-card__shade" aria-hidden="true" />
                    </span>
                  </button>
                  <span className="rw5-card__name">{candidate.title}</span>
                  <button
                    type="button"
                    className="rw5-card__play"
                    onClick={() => playItem(candidate)}
                    aria-label={`Смотреть: ${candidate.title}`}
                  >
                    <Play size={13} fill="currentColor" aria-hidden="true" />
                  </button>
                </article>
              );
            })}
          </div>
        </div>
      </section>

      <Rw5Rail
        label="Новинки"
        items={fresh}
        current={item}
        onPlay={() => toggleSession()}
        onFocus={setCurrent}
      />

      <section className="rw5-rail rw5-rail--glass" aria-label="Ночной сеанс">
        <div className="rw5-rail__head">
          <h2 className="rw5-rail__title">Ночной сеанс</h2>
        </div>
        <div className="rw5-track">
          {nightList.map((candidate) => (
            <article key={candidate.id} className="rw5-card rw5-card--glass">
              <button
                type="button"
                className="rw5-card__hit"
                onClick={() => setCurrent(candidate)}
                aria-label={`${candidate.title}: сфокусировать на сценах продолжения`}
              >
                <span className="rw5-card__art">
                  <img src={candidate.backdrop ?? candidate.poster} alt="" loading="lazy" aria-hidden="true" />
                  <span className="rw5-card__overlay">
                    <span className="rw5-card__glass-title">{candidate.title}</span>
                    <span className="rw5-card__glass-meta">
                      {candidate.year} · {genreOf(candidate)}
                    </span>
                  </span>
                  <span className="rw5-card__shade" aria-hidden="true" />
                </span>
              </button>
            </article>
          ))}
        </div>
      </section>

      <footer className="rw5-foot">
        <span>
          KADR · {pluralTitles(titles.length)} · {pluralFiles(titles.length)} на устройстве
        </span>
        <button type="button" className="rw5-foot__top" onClick={() => scrollRootTop(rootRef.current)}>
          Наверх
        </button>
      </footer>

      <AnimatePresence>
        {drawerOpen && (
          <Rw5Drawer
            key="rw5-drawer"
            item={item}
            progress={progress}
            playing={playing}
            onPlay={() => toggleSession()}
            onToggleBookmark={toggleBookmark}
            saved={saved}
            onEpisode={handleEpisode}
            onClose={() => setDrawerOpen(false)}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

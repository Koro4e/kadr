import { useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import NumberFlow from "@number-flow/react";
import { Bookmark, Check, Heart, Pause, Play, Plus, Star, X } from "lucide-react";
import type { LabTitle, LabVariantProps } from "../types";
import { synopsisOf } from "../data";
import {
  collections,
  collectionByName,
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
  resumeEntries,
  resumeMeta,
  scoreOf,
  sortTitles,
  type CatalogFilter,
  type Collection,
  type ResumeEntry,
  type SortMode,
} from "./model";
import {
  prefersReduced,
  scrollRootTop,
  scrollWithin,
  trapTab,
  useEscape,
  useFavorites,
  useOverlayFocus,
  useScrollLock,
} from "./rail";
import "./rw3.css";

type Filter = { kind: CatalogFilter } | { kind: "collection"; title: string };
type Look = { item: LabTitle; playing: boolean } | null;

function PosterTile({
  item,
  saved,
  area,
  onOpen,
  onToggle,
}: {
  item: LabTitle;
  saved: boolean;
  area: string;
  onOpen: (item: LabTitle) => void;
  onToggle: (name: string) => void;
}) {
  return (
    <article className={`rw3-tile rw3-tile--poster ${area}`}>
      <img className="rw3-tile__poster" src={item.poster} alt="" loading="lazy" />
      <span className="rw3-tile__pshade" aria-hidden="true" />
      <span className="rw3-tile__prating" aria-hidden="true">
        <Star size={11} fill="currentColor" strokeWidth={0} /> {scoreOf(item)}
      </span>
      <span className="rw3-tile__ptitle" aria-hidden="true">
        {item.title}
      </span>
      <button
        type="button"
        className="rw3-book"
        onClick={() => onToggle(item.title)}
        aria-pressed={saved}
        aria-label={saved ? `Убрать из списка: ${item.title}` : `В список: ${item.title}`}
      >
        {saved ? <Check size={15} aria-hidden="true" /> : <Plus size={15} aria-hidden="true" />}
      </button>
      <button
        type="button"
        className="rw3-hit"
        onClick={() => onOpen(item)}
        aria-label={`${item.title}: подробнее`}
      />
    </article>
  );
}

function ContinueTile({
  entry,
  area,
  big,
  onOpen,
  onPlay,
}: {
  entry: ResumeEntry;
  area: string;
  big?: boolean;
  onOpen: (item: LabTitle) => void;
  onPlay: (item: LabTitle) => void;
}) {
  return (
    <article className={`rw3-tile rw3-tile--continue ${area}${big ? " is-big" : ""}`}>
      <img className="rw3-tile__bg" src={entry.item.backdrop ?? entry.item.poster} alt="" loading="lazy" />
      <span className="rw3-tile__shade" aria-hidden="true" />
      <div className="rw3-tile__body">
        <p className="rw3-kicker">Продолжить просмотр</p>
        <h2 className="rw3-tile__big">{entry.item.title}</h2>
        <p className="rw3-tile__meta">{resumeMeta(entry)}</p>
        <div className="rw3-progress" aria-hidden="true">
          <span style={{ width: `${entry.progress}%` }} />
        </div>
        <span className="rw3-progress__num" aria-hidden="true">
          {entry.progress}%
        </span>
        <button type="button" className="rw3-btn rw3-btn--mint" onClick={() => onPlay(entry.item)}>
          <Play size={15} fill="currentColor" aria-hidden="true" />
          Продолжить
        </button>
      </div>
      <button
        type="button"
        className="rw3-hit"
        onClick={() => onOpen(entry.item)}
        aria-label={`${entry.item.title}: подробнее`}
      />
    </article>
  );
}

function CollectionTile({
  collection,
  count,
  area,
  variant,
  onOpen,
}: {
  collection: Collection;
  count: number;
  area: string;
  variant: "tall" | "wide" | "band";
  onOpen: (collection: Collection) => void;
}) {
  return (
    <button
      type="button"
      className={`rw3-tile rw3-tile--collection rw3-tile--${variant} ${area}`}
      onClick={() => onOpen(collection)}
    >
      <span className="rw3-tile__ctag">Подборка</span>
      <span className="rw3-tile__ctitle">{collection.title}</span>
      <span className="rw3-tile__cmeta">{collection.tagline}</span>
      <span className="rw3-tile__ccount">
        {pluralTitles(count)} · открыть <span aria-hidden="true">→</span>
      </span>
    </button>
  );
}

export function Rw3({ titles }: LabVariantProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState<Filter>({ kind: "all" });
  const [sort, setSort] = useState<SortMode>("rating");
  const [look, setLook] = useState<Look>(null);
  const { favorites, has, toggle } = useFavorites(titles);
  const stats = useMemo(() => libraryStats(titles), [titles]);
  const entries = useMemo(() => resumeEntries(titles), [titles]);
  const fresh = useMemo(() => newestOf(titles, 13), [titles]);
  const byName = useMemo(() => new Map(titles.map((item) => [item.title, item])), [titles]);
  const t1 = entries[0];
  const t3 = entries[2];
  const t7 = entries[1];
  const t16 = entries[4];
  const featured = byName.get("Дюна: Часть вторая") ?? titles[0];
  const editorial = byName.get("Побег из Шоушенка") ?? titles[0];
  const family = collectionByName("Семейное") ?? collections[2];
  const night = collectionByName("Ночной сеанс") ?? collections[3];
  const weekend = collectionByName("Выходной") ?? collections[1];

  const catalogue = useMemo(() => {
    let base: LabTitle[] = titles;
    if (filter.kind === "movies") base = titles.filter((item) => item.kind === "movie");
    else if (filter.kind === "series") base = titles.filter((item) => item.kind === "series");
    else if (filter.kind === "new") base = titles.filter((item) => Number(item.year) >= 2022);
    else if (filter.kind === "mine") base = pick(titles, favorites);
    else if (filter.kind === "collection") {
      const collection = collectionByName(filter.title);
      base = collection ? pick(titles, collection.names) : [];
    }
    return sortTitles(base, sort);
  }, [titles, filter, sort, favorites]);

  const filterTitle =
    filter.kind === "collection"
      ? `Подборка «${filter.title}»`
      : filter.kind === "mine"
        ? "Мой список"
        : filter.kind === "movies"
          ? "Фильмы"
          : filter.kind === "series"
            ? "Сериалы"
            : filter.kind === "new"
              ? "Новинки"
              : "Вся библиотека";

  useScrollLock(rootRef, Boolean(look));
  useEscape(Boolean(look), () => setLook(null));
  useOverlayFocus(Boolean(look), panelRef);

  const openInfo = (item: LabTitle) => setLook({ item, playing: false });
  const openPlay = (item: LabTitle) => setLook({ item, playing: true });
  const openCollection = (collection: Collection) => {
    setFilter({ kind: "collection", title: collection.title });
    setLook(null);
    scrollWithin(rootRef.current, "#rw3-catalogue", 20);
  };
  const scrollCatalogue = (next: Filter) => {
    setFilter(next);
    scrollWithin(rootRef.current, "#rw3-catalogue", 20);
  };

  const chips: { key: CatalogFilter; label: string; count: number }[] = [
    { key: "all", label: "Всё", count: stats.total },
    { key: "movies", label: "Фильмы", count: stats.movies },
    { key: "series", label: "Сериалы", count: stats.series },
    { key: "new", label: "Новинки", count: fresh.length },
    { key: "mine", label: "В списке", count: favorites.length },
  ];
  const activeKind = filter.kind;

  const lookEntry = look ? entries.find((entry) => entry.item.title === look.item.title) : undefined;
  const lookSaved = look ? has(look.item.title) : false;

  return (
    <div className="rwv-root rwv-rw3" ref={rootRef}>
      <header className="rw3-top">
        <div className="rw3-top__brand">
          KADR <span>локальная библиотека</span>
        </div>
        <h1 className="rw3-top__title">Что посмотрим сегодня?</h1>
        <span className="rw3-top__pill">{pluralTitles(stats.total)} · локально</span>
      </header>

      <section className="rw3-mosaic" aria-label="Мозаика вечера">
        {t1 && (
          <ContinueTile entry={t1} area="rw3-t1" big onOpen={openInfo} onPlay={openPlay} />
        )}

        <article className="rw3-tile rw3-tile--feature rw3-t2">
          <img className="rw3-tile__bg" src={featured.backdrop ?? featured.poster} alt="" loading="lazy" />
          <span className="rw3-tile__shade" aria-hidden="true" />
          <div className="rw3-tile__body">
            <p className="rw3-kicker">Новинка библиотеки</p>
            <h2 className="rw3-tile__big">{featured.title}</h2>
            <p className="rw3-tile__meta">
              {featured.year} · {kindOf(featured)} · {lengthOf(featured)} · ★ {scoreOf(featured)}
            </p>
          </div>
          <button
            type="button"
            className="rw3-hit"
            onClick={() => openInfo(featured)}
            aria-label={`${featured.title}: подробнее`}
          />
        </article>

        {t3 && (
          <article className="rw3-tile rw3-tile--mini rw3-t3">
            <img className="rw3-tile__bg" src={t3.item.backdrop ?? t3.item.poster} alt="" loading="lazy" />
            <span className="rw3-tile__shade" aria-hidden="true" />
            <div className="rw3-tile__body">
              <p className="rw3-kicker">Продолжить</p>
              <h3 className="rw3-tile__mid">{t3.item.title}</h3>
              <p className="rw3-tile__meta">
                Сезон {t3.season ?? 1} · Серия {t3.episode ?? 1} · осталось {t3.remaining} мин
              </p>
              <div className="rw3-progress rw3-progress--thin" aria-hidden="true">
                <span style={{ width: `${t3.progress}%` }} />
              </div>
            </div>
            <button
              type="button"
              className="rw3-play"
              onClick={() => openPlay(t3.item)}
              aria-label={`Продолжить: ${t3.item.title}`}
            >
              <Play size={15} fill="currentColor" aria-hidden="true" />
            </button>
            <button
              type="button"
              className="rw3-hit"
              onClick={() => openInfo(t3.item)}
              aria-label={`${t3.item.title}: подробнее`}
            />
          </article>
        )}

        <button
          type="button"
          className="rw3-tile rw3-tile--mine rw3-t4"
          onClick={() => scrollCatalogue({ kind: "mine" })}
        >
          <Heart size={21} strokeWidth={1.6} aria-hidden="true" />
          <span className="rw3-tile__mine-num">
            <NumberFlow value={favorites.length} locales="ru" />
            <em>{favorites.length === 1 ? "история" : "историй"} в списке</em>
          </span>
          <span className="rw3-tile__mine-link">Открыть →</span>
        </button>

        <PosterTile
          item={byName.get("Джокер") ?? titles[0]}
          saved={has("Джокер")}
          area="rw3-t5"
          onOpen={openInfo}
          onToggle={toggle}
        />

        <CollectionTile
          collection={family}
          count={family.names.length}
          area="rw3-t6"
          variant="tall"
          onOpen={openCollection}
        />

        {t7 && <ContinueTile entry={t7} area="rw3-t7" onOpen={openInfo} onPlay={openPlay} />}

        <PosterTile
          item={byName.get("Интерстеллар") ?? titles[1]}
          saved={has("Интерстеллар")}
          area="rw3-t8"
          onOpen={openInfo}
          onToggle={toggle}
        />

        <article className="rw3-tile rw3-tile--editorial rw3-t9">
          <img
            className="rw3-tile__bg"
            src={editorial.backdrop ?? editorial.poster}
            alt=""
            loading="lazy"
          />
          <span className="rw3-tile__shade" aria-hidden="true" />
          <div className="rw3-tile__body">
            <p className="rw3-kicker">Если не знаете, что включить</p>
            <h2 className="rw3-tile__big">{editorial.title}</h2>
            <p className="rw3-tile__meta">
              {editorial.year} · {genreOf(editorial)} · {lengthOf(editorial)} · ★ {scoreOf(editorial)}
            </p>
          </div>
          <button
            type="button"
            className="rw3-hit"
            onClick={() => openInfo(editorial)}
            aria-label={`${editorial.title}: подробнее`}
          />
        </article>

        <PosterTile
          item={byName.get("Бегущий по лезвию 2049") ?? titles[2]}
          saved={has("Бегущий по лезвию 2049")}
          area="rw3-t10"
          onOpen={openInfo}
          onToggle={toggle}
        />

        <article className="rw3-tile rw3-tile--stats rw3-t11">
          <p className="rw3-kicker">Библиотека</p>
          <p className="rw3-stats__num">
            <NumberFlow value={stats.total} locales="ru" />
            <span>тайтла</span>
          </p>
          <p className="rw3-stats__line">{pluralMovies(stats.movies)} · {stats.hours} часа</p>
          <p className="rw3-stats__line">
            {pluralSeries(stats.series)} · {pluralSeasons(stats.seasons)}
          </p>
          <div className="rw3-stats__bar" aria-hidden="true">
            <span style={{ width: `${(stats.movies / stats.total) * 100}%` }} />
          </div>
          <p className="rw3-stats__note">{pluralFiles(stats.total)} на устройстве</p>
        </article>

        <CollectionTile
          collection={night}
          count={night.names.length}
          area="rw3-t12"
          variant="wide"
          onOpen={openCollection}
        />

        <PosterTile
          item={byName.get("Тёмный рыцарь") ?? titles[3]}
          saved={has("Тёмный рыцарь")}
          area="rw3-t13"
          onOpen={openInfo}
          onToggle={toggle}
        />

        <PosterTile
          item={byName.get("Паразиты") ?? titles[4]}
          saved={has("Паразиты")}
          area="rw3-t14"
          onOpen={openInfo}
          onToggle={toggle}
        />

        <CollectionTile
          collection={weekend}
          count={weekend.names.length}
          area="rw3-t15"
          variant="band"
          onOpen={openCollection}
        />

        {t16 && (
          <article className="rw3-tile rw3-tile--mini rw3-t16">
            <img className="rw3-tile__bg" src={t16.item.backdrop ?? t16.item.poster} alt="" loading="lazy" />
            <span className="rw3-tile__shade" aria-hidden="true" />
            <div className="rw3-tile__body">
              <p className="rw3-kicker">Продолжить</p>
              <h3 className="rw3-tile__mid">{t16.item.title}</h3>
              <p className="rw3-tile__meta">
                Сезон {t16.season ?? 1} · Серия {t16.episode ?? 1} · {t16.remaining} мин
              </p>
              <div className="rw3-progress rw3-progress--thin" aria-hidden="true">
                <span style={{ width: `${t16.progress}%` }} />
              </div>
            </div>
            <button
              type="button"
              className="rw3-play"
              onClick={() => openPlay(t16.item)}
              aria-label={`Продолжить: ${t16.item.title}`}
            >
              <Play size={15} fill="currentColor" aria-hidden="true" />
            </button>
            <button
              type="button"
              className="rw3-hit"
              onClick={() => openInfo(t16.item)}
              aria-label={`${t16.item.title}: подробнее`}
            />
          </article>
        )}
      </section>

      <section className="rw3-cat" id="rw3-catalogue" aria-labelledby="rw3-cat-title">
        <div className="rw3-cat__head">
          <div>
            <p className="rw3-kicker">Каталог</p>
            <h2 id="rw3-cat-title" className="rw3-cat__title">
              {filterTitle}
            </h2>
            <p className="rw3-cat__count">
              Показано {catalogue.length} из {stats.total} · {pluralFiles(stats.total)} на диске
            </p>
          </div>
          <div className="rw3-sort" role="group" aria-label="Сортировка каталога">
            {(
              [
                ["rating", "По рейтингу"],
                ["year", "По году"],
                ["title", "А–Я"],
              ] as [SortMode, string][]
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className="rw3-sort__btn"
                aria-pressed={sort === value}
                onClick={() => setSort(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="rw3-chips" role="group" aria-label="Фильтр каталога">
          {filter.kind === "collection" && (
            <button type="button" className="rw3-chip is-collection" onClick={() => setFilter({ kind: "all" })}>
              Подборка «{filter.title}» <X size={13} aria-hidden="true" />
            </button>
          )}
          {chips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              className="rw3-chip"
              aria-pressed={activeKind === chip.key}
              onClick={() => setFilter({ kind: chip.key })}
            >
              {chip.label} <span>{chip.count}</span>
            </button>
          ))}
        </div>

        {catalogue.length === 0 ? (
          <p className="rw3-cat__empty">
            Здесь пока пусто. Добавьте что-нибудь в список — и оно появится в этой подборке.
          </p>
        ) : (
          <div className="rw3-grid">
            {catalogue.map((item) => (
              <article key={item.id} className="rw3-card">
                <button
                  type="button"
                  className="rw3-card__hit"
                  onClick={() => openInfo(item)}
                  aria-label={`${item.title}: подробнее`}
                >
                  <span className="rw3-card__art">
                    <img src={item.poster} alt="" loading="lazy" aria-hidden="true" />
                    <span className="rw3-card__rating" aria-hidden="true">
                      <Star size={11} fill="currentColor" strokeWidth={0} /> {scoreOf(item)}
                    </span>
                    <span className="rw3-card__shade" aria-hidden="true" />
                    <span className="rw3-card__name" aria-hidden="true">
                      {item.title}
                    </span>
                    <span className="rw3-card__meta" aria-hidden="true">
                      {item.year} · {genreOf(item)}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="rw3-card__book"
                  onClick={() => toggle(item.title)}
                  aria-pressed={has(item.title)}
                  aria-label={
                    has(item.title)
                      ? `Убрать из списка: ${item.title}`
                      : `В список: ${item.title}`
                  }
                >
                  {has(item.title) ? (
                    <Bookmark size={15} fill="currentColor" aria-hidden="true" />
                  ) : (
                    <Plus size={15} aria-hidden="true" />
                  )}
                </button>
              </article>
            ))}
          </div>
        )}
      </section>

      <footer className="rw3-foot">
        <span>KADR · {pluralTitles(stats.total)} · {pluralFiles(stats.total)} на этом устройстве</span>
        <button type="button" className="rw3-foot__top" onClick={() => scrollRootTop(rootRef.current)}>
          Наверх
        </button>
      </footer>

      <AnimatePresence>
        {look && (
          <motion.div
            className="rw3-look"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: prefersReduced() ? 0 : 0.2 }}
          >
            <div className="rw3-look__scrim" aria-hidden="true" onClick={() => setLook(null)} />
            <div className="rw3-look__panel">
              <motion.div
                ref={panelRef}
                className="rw3-look__box"
                role="dialog"
                aria-modal="true"
                aria-labelledby="rw3-look-title"
                tabIndex={-1}
                onKeyDown={trapTab}
                initial={{ opacity: 0, y: 18, scale: prefersReduced() ? 1 : 0.975 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 10, scale: prefersReduced() ? 1 : 0.985 }}
                transition={{ duration: prefersReduced() ? 0 : 0.28, ease: [0.22, 0.8, 0.24, 1] }}
              >
                <div className="rw3-look__hero">
                  <img src={look.item.backdrop ?? look.item.poster} alt="" aria-hidden="true" />
                  <span className="rw3-look__shade" aria-hidden="true" />
                  {look.playing && (
                    <span className="rw3-look__status">
                      {resumeMeta(lookEntry ?? { item: look.item, remaining: look.item.runtime ?? 0 })}
                    </span>
                  )}
                  <button
                    type="button"
                    className="rw3-look__close"
                    onClick={() => setLook(null)}
                    aria-label="Закрыть"
                    data-autofocus
                  >
                    <X size={18} aria-hidden="true" />
                  </button>
                </div>
                <div className="rw3-look__body">
                  <img className="rw3-look__poster" src={look.item.poster} alt="" aria-hidden="true" />
                  <div className="rw3-look__info">
                    <p className="rw3-kicker">
                      {kindOf(look.item)} · {genreOf(look.item)}
                    </p>
                    <h2 id="rw3-look-title" className="rw3-look__title">
                      {look.item.title}
                    </h2>
                    <p className="rw3-look__orig">{look.item.original}</p>
                    <p className="rw3-look__meta">
                      {look.item.year} · {lengthOf(look.item)} · <span>★ {scoreOf(look.item)}</span>
                    </p>
                    <p className="rw3-look__syn">{synopsisOf(look.item, 420)}</p>
                    {lookEntry && (
                      <div className="rw3-look__resume">
                        <span>{resumeMeta(lookEntry)}</span>
                        <div className="rw3-progress rw3-progress--thin" aria-hidden="true">
                          <span style={{ width: `${lookEntry.progress}%` }} />
                        </div>
                      </div>
                    )}
                    <div className="rw3-look__actions">
                      <button
                        type="button"
                        className="rw3-btn rw3-btn--mint"
                        onClick={() => setLook({ ...look, playing: !look.playing })}
                      >
                        {look.playing ? (
                          <Pause size={16} aria-hidden="true" />
                        ) : (
                          <Play size={16} fill="currentColor" aria-hidden="true" />
                        )}
                        {look.playing ? "Пауза" : lookEntry ? "Продолжить" : "Смотреть"}
                      </button>
                      <button
                        type="button"
                        className="rw3-btn rw3-btn--outline"
                        onClick={() => toggle(look.item.title)}
                        aria-pressed={lookSaved}
                      >
                        {lookSaved ? (
                          <Check size={16} aria-hidden="true" />
                        ) : (
                          <Plus size={16} aria-hidden="true" />
                        )}
                        {lookSaved ? "В списке" : "В список"}
                      </button>
                    </div>
                    <p className="rw3-look__note">
                      {look.playing ? "Идёт показ · локальный файл · демо-режим" : "Файл хранится только на этом устройстве"}
                    </p>
                  </div>
                </div>
              </motion.div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

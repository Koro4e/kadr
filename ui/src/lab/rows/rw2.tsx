import { useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Bookmark, Pause, Play, Plus, X } from "lucide-react";
import type { LabTitle, LabVariantProps } from "../types";
import { synopsisOf } from "../data";
import {
  collections,
  editorPickNames,
  genreOf,
  kindOf,
  lengthOf,
  pick,
  pluralMovies,
  pluralSeasons,
  pluralSeries,
  pluralTitles,
  scoreOf,
  sortTitles,
  top10Names,
  type Collection,
  type SortMode,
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
import "./rw2.css";

type Sheet = { type: "title"; item: LabTitle } | { type: "collection"; id: string } | null;
type Session = { name: string; playing: boolean } | null;

const nav = [
  { label: "Выбор редакции", target: "#rw2-picks" },
  { label: "Десятка", target: "#rw2-ten" },
  { label: "Подборки", target: "#rw2-collections" },
  { label: "Фильмы", target: "#rw2-films" },
  { label: "Сериалы", target: "#rw2-series" },
];

function useFocusGuard(panelRef: React.RefObject<HTMLDivElement | null>, onClose: () => void) {
  useEscape(true, onClose);
  useOverlayFocus(true, panelRef);
}

function Rw2Sheet({
  sheet,
  titles,
  favorites,
  session,
  onToggleFavorite,
  onClose,
  onOpenTitle,
  onOpenCollection,
  onToggleSession,
}: {
  sheet: Exclude<Sheet, null>;
  titles: LabTitle[];
  favorites: string[];
  session: Session;
  onToggleFavorite: (name: string) => void;
  onClose: () => void;
  onOpenTitle: (item: LabTitle) => void;
  onOpenCollection: (collection: Collection) => void;
  onToggleSession: (name: string) => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useFocusGuard(panelRef, onClose);
  const reduce = prefersReduced();
  const collection = sheet.type === "collection" ? collections.find((entry) => entry.id === sheet.id) : undefined;
  const item = sheet.type === "title" ? sheet.item : undefined;
  const collectionTitles = collection ? pick(titles, collection.names) : [];
  const saved = item ? favorites.includes(item.title) : false;
  const activeSession = item && session?.name === item.title ? session : null;
  const played = collectionTitles.slice(0, 3);

  return (
    <motion.div
      className="rw2-sheet"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduce ? 0 : 0.2 }}
    >
      <div className="rw2-sheet__scrim" aria-hidden="true" onClick={onClose} />
      <motion.aside
        ref={panelRef}
        className="rw2-sheet__panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rw2-sheet-title"
        tabIndex={-1}
        onKeyDown={trapTab}
        initial={{ x: reduce ? 0 : 72 }}
        animate={{ x: 0 }}
        exit={{ x: reduce ? 0 : 56 }}
        transition={{ duration: reduce ? 0 : 0.34, ease: [0.22, 0.8, 0.24, 1] }}
      >
        <button type="button" className="rw2-sheet__close" onClick={onClose} aria-label="Закрыть" data-autofocus>
          <X size={18} aria-hidden="true" />
        </button>
        {item && (
          <div className="rw2-sheet__body">
            <div className="rw2-sheet__still">
              <img src={item.backdrop ?? item.poster} alt="" aria-hidden="true" />
              {activeSession && (
                <span className="rw2-sheet__status">
                  {activeSession.playing ? "Идёт показ" : "Пауза"} · локальный файл
                </span>
              )}
            </div>
            <div className="rw2-sheet__inner">
              <p className="rw2-kicker">{kindOf(item)} · {genreOf(item)}</p>
              <h2 id="rw2-sheet-title" className="rw2-sheet__title">
                {item.title}
              </h2>
              <p className="rw2-sheet__orig">{item.original}</p>
              <div className="rw2-sheet__data">
                <div>
                  <span>Год</span>
                  <strong>{item.year}</strong>
                </div>
                <div>
                  <span>{item.kind === "series" ? "Сезоны" : "Хронометраж"}</span>
                  <strong>{lengthOf(item)}</strong>
                </div>
                <div>
                  <span>Оценка KADR</span>
                  <strong className="rw2-accent">★ {scoreOf(item)}</strong>
                </div>
              </div>
              <p className="rw2-sheet__syn">{synopsisOf(item, 620)}</p>
              <div className="rw2-sheet__actions">
                <button
                  type="button"
                  className="rw2-sheet__primary"
                  onClick={() => onToggleSession(item.title)}
                >
                  {activeSession?.playing ? (
                    <Pause size={16} aria-hidden="true" />
                  ) : (
                    <Play size={16} aria-hidden="true" />
                  )}
                  {activeSession?.playing ? "Пауза" : activeSession ? "Продолжить" : "Начать сеанс"}
                </button>
                <button
                  type="button"
                  className="rw2-sheet__secondary"
                  onClick={() => onToggleFavorite(item.title)}
                  aria-pressed={saved}
                >
                  {saved ? <Bookmark size={16} aria-hidden="true" /> : <Plus size={16} aria-hidden="true" />}
                  {saved ? "В списке" : "В список"}
                </button>
              </div>
              <p className="rw2-sheet__micro">Показ из локального файла · без рекламы и рекомендаций</p>
            </div>
          </div>
        )}
        {collection && (
          <div className="rw2-collection">
            <div className="rw2-collection__inner">
              <p className="rw2-kicker">Подборка редакции</p>
              <h2 id="rw2-sheet-title" className="rw2-sheet__title">
                {collection.title}
              </h2>
              <p className="rw2-collection__tagline">{collection.tagline}</p>
              <div className="rw2-collection__thumbs" aria-hidden="true">
                {played.map((entry, index) => (
                  <span key={entry.id} style={{ transform: `rotate(${(index - 1) * 4}deg)` }}>
                    <img src={entry.backdrop ?? entry.poster} alt="" />
                  </span>
                ))}
              </div>
              <div className="rw2-collection__list">
                {pick(titles, collection.names).map((entry, index) => (
                  <button
                    key={entry.id}
                    type="button"
                    className="rw2-collection__row"
                    onClick={() => onOpenTitle(entry)}
                  >
                    <span className="rw2-collection__num">{String(index + 1).padStart(2, "0")}</span>
                    <span className="rw2-collection__art">
                      <img src={entry.backdrop ?? entry.poster} alt="" aria-hidden="true" />
                    </span>
                    <span className="rw2-collection__copy">
                      <span className="rw2-collection__name">{entry.title}</span>
                      <span className="rw2-collection__meta">
                        {entry.year} · {genreOf(entry)} · {lengthOf(entry)}
                      </span>
                    </span>
                    <span className="rw2-collection__score">★ {scoreOf(entry)}</span>
                  </button>
                ))}
              </div>
              <button type="button" className="rw2-collection__back" onClick={() => onOpenCollection(collections[0])}>
                Смотреть все подборки
              </button>
            </div>
          </div>
        )}
      </motion.aside>
    </motion.div>
  );
}

function Rw2PickRail({ items, onOpen }: { items: LabTitle[]; onOpen: (item: LabTitle) => void }) {
  const rail = useEmblaRail();
  return (
    <div className="rw2-rail" ref={rail.viewportRef}>
      <div className="rw2-track rw2-track--picks">
        {items.map((item, index) => (
          <button key={item.id} type="button" className="rw2-pick" onClick={() => onOpen(item)}>
            <span className="rw2-pick__frame">
              <img src={item.backdrop ?? item.poster} alt="" loading="lazy" aria-hidden="true" />
            </span>
            <span className="rw2-pick__num">{String(index + 1).padStart(2, "0")}</span>
            <span className="rw2-pick__title">{item.title}</span>
            <span className="rw2-pick__stand">{synopsisOf(item, 118)}</span>
            <span className="rw2-pick__meta">
              {item.year} · {genreOf(item)} · ★ {scoreOf(item)}
            </span>
          </button>
        ))}
      </div>
      <div className="rw2-rail__arrows">
        <RailArrows
          className="rw2-arrows"
          label="Выбор редакции"
          canPrev={rail.canPrev}
          canNext={rail.canNext}
          onPrev={rail.prev}
          onNext={rail.next}
        />
      </div>
    </div>
  );
}

function Rw2TopRail({ items, onOpen }: { items: LabTitle[]; onOpen: (item: LabTitle) => void }) {
  const rail = useEmblaRail({ dragFree: true });
  return (
    <div className="rw2-rail rw2-rail--ten" ref={rail.viewportRef}>
      <div className="rw2-track rw2-track--ten">
        {items.map((item, index) => (
          <button key={item.id} type="button" className="rw2-ten" onClick={() => onOpen(item)}>
            <span className={index === 0 ? "rw2-ten__num is-top" : "rw2-ten__num"}>
              {String(index + 1).padStart(2, "0")}
            </span>
            <span className="rw2-ten__frame">
              <img src={item.backdrop ?? item.poster} alt="" loading="lazy" aria-hidden="true" />
            </span>
            <span className="rw2-ten__copy">
              <span className="rw2-ten__title">{item.title}</span>
              <span className="rw2-ten__meta">
                {item.year} · {kindOf(item)} · <em className="rw2-accent">★ {scoreOf(item)}</em>
              </span>
            </span>
          </button>
        ))}
      </div>
      <div className="rw2-rail__arrows">
        <RailArrows
          className="rw2-arrows"
          label="Десятка KADR"
          canPrev={rail.canPrev}
          canNext={rail.canNext}
          onPrev={rail.prev}
          onNext={rail.next}
        />
      </div>
    </div>
  );
}

function Rw2WideRail({
  items,
  onOpen,
  label,
}: {
  items: LabTitle[];
  onOpen: (item: LabTitle) => void;
  label: string;
}) {
  const rail = useEmblaRail();
  return (
    <div className="rw2-rail" ref={rail.viewportRef}>
      <div className="rw2-track rw2-track--wide">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className="rw2-wide"
            onClick={() => onOpen(item)}
            aria-label={`${item.title}: открыть статью`}
          >
            <span className="rw2-wide__frame">
              <img src={item.backdrop ?? item.poster} alt="" loading="lazy" aria-hidden="true" />
            </span>
            <span className="rw2-wide__title">{item.title}</span>
            <span className="rw2-wide__meta">
              {item.year} · {lengthOf(item)} · <em className="rw2-accent">★ {scoreOf(item)}</em>
            </span>
          </button>
        ))}
      </div>
      <div className="rw2-rail__arrows">
        <RailArrows
          className="rw2-arrows"
          label={label}
          canPrev={rail.canPrev}
          canNext={rail.canNext}
          onPrev={rail.prev}
          onNext={rail.next}
        />
      </div>
    </div>
  );
}

function Rw2CollectionRail({
  titles,
  onOpen,
}: {
  titles: LabTitle[];
  onOpen: (collection: Collection) => void;
}) {
  const rail = useEmblaRail();
  return (
    <div className="rw2-rail" ref={rail.viewportRef}>
      <div className="rw2-track rw2-track--collections">
        {collections.map((collection) => {
          const preview = pick(titles, collection.names).slice(0, 3);
          return (
            <button
              key={collection.id}
              type="button"
              className="rw2-tile"
              onClick={() => onOpen(collection)}
            >
              <span className="rw2-tile__tag">Подборка</span>
              <span className="rw2-tile__title">{collection.title}</span>
              <span className="rw2-tile__tagline">{collection.tagline}</span>
              <span className="rw2-tile__stack" aria-hidden="true">
                {preview.map((entry, index) => (
                  <span key={entry.id} className={`rw2-tile__shot rw2-tile__shot--${index}`}>
                    <img src={entry.backdrop ?? entry.poster} alt="" loading="lazy" />
                  </span>
                ))}
              </span>
              <span className="rw2-tile__foot">
                {pluralTitles(pick(titles, collection.names).length)} · открыть
              </span>
            </button>
          );
        })}
      </div>
      <div className="rw2-rail__arrows">
        <RailArrows
          className="rw2-arrows"
          label="Подборки редакции"
          canPrev={rail.canPrev}
          canNext={rail.canNext}
          onPrev={rail.prev}
          onNext={rail.next}
        />
      </div>
    </div>
  );
}

function Rw2ShelfHead({
  kicker,
  title,
  description,
  tools,
}: {
  kicker: string;
  title: string;
  description: ReactNode;
  tools?: ReactNode;
}) {
  return (
    <div className="rw2-head">
      <div className="rw2-head__copy">
        <p className="rw2-kicker">{kicker}</p>
        <h2 className="rw2-head__title">{title}</h2>
        <div className="rw2-head__desc">{description}</div>
      </div>
      {tools}
    </div>
  );
}

export function Rw2({ titles }: LabVariantProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [sheet, setSheet] = useState<Sheet>(null);
  const [sort, setSort] = useState<SortMode>("rating");
  const [session, setSession] = useState<Session>(null);
  const { favorites, toggle } = useFavorites(titles);

  const picks = useMemo(() => pick(titles, editorPickNames), [titles]);
  const ten = useMemo(() => pick(titles, top10Names), [titles]);
  const feature = useMemo(() => pick(titles, ["Интерстеллар"])[0] ?? titles[0], [titles]);
  const afterCredits = collections[0];
  const movies = useMemo(
    () => sortTitles(titles.filter((item) => item.kind === "movie"), sort),
    [titles, sort],
  );
  const series = useMemo(
    () => sortTitles(titles.filter((item) => item.kind === "series"), sort),
    [titles, sort],
  );

  useScrollLock(rootRef, Boolean(sheet));

  const openTitle = (item: LabTitle) => setSheet({ type: "title", item });
  const openCollection = (collection: Collection) => setSheet({ type: "collection", id: collection.id });
  const closeSheet = () => setSheet(null);
  const jump = (target: string) => scrollWithin(rootRef.current, target, 82);
  const toggleSession = (name: string) => {
    setSession((current) => {
      if (!current || current.name !== name) return { name, playing: true };
      return { name, playing: !current.playing };
    });
  };

  const sortButtons = (
    <div className="rw2-sort" role="group" aria-label="Сортировка фильмов">
      {(
        [
          ["rating", "По рейтингу"],
          ["year", "По году"],
          ["title", "По алфавиту"],
        ] as [SortMode, string][]
      ).map(([value, label]) => (
        <button
          key={value}
          type="button"
          className="rw2-sort__btn"
          aria-pressed={sort === value}
          onClick={() => setSort(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );

  return (
    <div className="rwv-root rwv-rw2" ref={rootRef}>
      <header className="rw2-top">
        <div className="rw2-top__inner">
          <button type="button" className="rw2-brand" onClick={() => scrollRootTop(rootRef.current)}>
            KADR<span>.</span>
            <em>Киножурнал</em>
          </button>
          <nav className="rw2-nav" aria-label="Разделы журнала">
            {nav.map((entry) => (
              <button key={entry.label} type="button" onClick={() => jump(entry.target)}>
                {entry.label}
              </button>
            ))}
          </nav>
          <div className="rw2-top__right">
            <span className="rw2-top__list">В списке — {favorites.length}</span>
            <span className="rw2-top__issue">Тетрадь № 12</span>
          </div>
        </div>
      </header>

      <section className="rw2-cover" aria-labelledby="rw2-cover-title">
        <div className="rw2-cover__lead">
          <p className="rw2-kicker">С главного кадра</p>
          <h1 id="rw2-cover-title" className="rw2-cover__title">
            Кино, которое остаётся после титров.
          </h1>
          <p className="rw2-cover__stand">
            Шесть картин, к которым хочется вернуться не за сюжетом, а за послевкусием: тихий свет,
            длинные планы и музыка, звучащая уже без экрана.
          </p>
          <div className="rw2-cover__row">
            <span className="rw2-cover__meta">
              Подборка редакции · {pluralTitles(afterCredits.names.length)}
            </span>
            <button type="button" className="rw2-cover__btn" onClick={() => openCollection(afterCredits)}>
              Открыть подборку →
            </button>
          </div>
        </div>
        <figure className="rw2-cover__plate">
          <button type="button" onClick={() => openTitle(feature)} aria-label={`${feature.title}: открыть статью`}>
            <img src={feature.backdrop ?? feature.poster} alt={`Кадр из фильма «${feature.title}»`} />
          </button>
          <figcaption>
            {feature.title} · {feature.year} · {lengthOf(feature)}
          </figcaption>
        </figure>
      </section>

      <section className="rw2-block" id="rw2-picks" aria-labelledby="rw2-picks-title">
        <Rw2ShelfHead
          kicker="01 · Отбор"
          title="Выбор редакции"
          description={<p>Шесть историй, которые мы ставим первыми, когда спрашивают «что посмотреть?».</p>}
        />
        <Rw2PickRail items={picks} onOpen={openTitle} />
      </section>

      <section className="rw2-block" id="rw2-ten" aria-labelledby="rw2-ten-title">
        <Rw2ShelfHead
          kicker="02 · Десятка"
          title="Десятка KADR"
          description={<p>Редакционный список, а не измеренная популярность: десять историй, с которых стоит начать.</p>}
        />
        <Rw2TopRail items={ten} onOpen={openTitle} />
      </section>

      <section className="rw2-block" id="rw2-collections" aria-labelledby="rw2-collections-title">
        <Rw2ShelfHead
          kicker="03 · Тетрадь"
          title="Подборки редакции"
          description={<p>Четыре настроения на вечер — от семейного стола до ночного окна.</p>}
        />
        <Rw2CollectionRail titles={titles} onOpen={openCollection} />
      </section>

      <section className="rw2-block" id="rw2-films" aria-labelledby="rw2-films-title">
        <Rw2ShelfHead
          kicker="04 · Архив"
          title="Все фильмы"
          description={<p>{pluralMovies(movies.length)} в локальной библиотеке. Сортировка меняет порядок, а не отбор.</p>}
          tools={sortButtons}
        />
        <div key={`films-${sort}`}>
          <Rw2WideRail items={movies} onOpen={openTitle} label="Все фильмы" />
        </div>
      </section>

      <section className="rw2-block" id="rw2-series" aria-labelledby="rw2-series-title">
        <Rw2ShelfHead
          kicker="05 · Архив"
          title="Все сериалы"
          description={<p>{pluralSeries(series.length)} · {pluralSeasons(series.reduce((sum, item) => sum + (item.seasons ?? 0), 0))} для долгих вечеров.</p>}
        />
        <div key={`series-${sort}`}>
          <Rw2WideRail items={series} onOpen={openTitle} label="Все сериалы" />
        </div>
      </section>

      <footer className="rw2-foot">
        <div>
          <span className="rw2-foot__brand">KADR</span>
          <span>Частная кинотеатральная библиотека · {pluralTitles(titles.length)} · {titles.length} локальных файлов</span>
        </div>
        <button type="button" className="rw2-foot__top" onClick={() => scrollRootTop(rootRef.current)}>
          Наверх
        </button>
      </footer>

      <AnimatePresence>
        {sheet && (
          <Rw2Sheet
            key="rw2-sheet"
            sheet={sheet}
            titles={titles}
            favorites={favorites}
            session={session}
            onToggleFavorite={toggle}
            onClose={closeSheet}
            onOpenTitle={openTitle}
            onOpenCollection={openCollection}
            onToggleSession={toggleSession}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

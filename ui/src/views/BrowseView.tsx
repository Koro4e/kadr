import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { ChevronDown, Play } from "lucide-react";
import type { ApiTitle, Lang } from "../data";
import type { RailCard } from "../model";
import { PosterCard, StillCard } from "../components/Cards";
import { TmdbCredit } from "../components/Bits";
import { CollectionsSection } from "../components/CollectionsPanel";
import { RandomMovieButton } from "../components/MoodPicker";

export type GenreChip = { name: string; count: number };

type BrowseViewProps = {
  t: (en: string, ru: string) => string;
  lang: Lang;
  ru: boolean;
  page: 1 | 2;
  heading: string;
  lead: string;
  cards: RailCard[];
  total: number;
  shelfTotal: number;
  genres: GenreChip[];
  selectedGenre: string | null;
  onPickGenre: (name: string | null) => void;
  sort: string;
  sortLabel: string;
  sortOptions: { value: string; label: string }[];
  onSort: (value: string) => void;
  sortValue: string;
  onOpen: (card: RailCard) => void;
  discovery: { title: string; note: string; cards: RailCard[] } | null;
  onShowAll: () => void;
  empty: { title: string; text: string; actionLabel?: string; onAction?: () => void } | null;
  openSelect: string | null;
  onOpenSelect: (id: string, index: number) => void;
  onCloseSelect: (id: string, refocus: boolean) => void;
  /** task-64 (F5): «Случайный фильм» — открыть случайный тайтл. */
  onRandomTitle?: (title: ApiTitle) => void;
};

/** One typographic "index" control instead of a wall of pill chips. */
function MenuSelect(props: {
  id: string;
  label: string;
  value: string;
  options: { value: string; label: string; count?: number }[];
  activeValue: string;
  onPick: (value: string) => void;
  dataRow: number;
  open: boolean;
  /** Open the listbox and focus the option at this index. */
  onOpen: (index: number) => void;
  /** Close without changing the value; refocus the trigger when asked. */
  onClose: (refocus: boolean) => void;
}) {
  const { open, options, activeValue, onOpen, onClose } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const activeIndex = Math.max(0, options.findIndex((option) => option.value === activeValue));
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) onClose(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open, onClose]);
  const focusOption = (index: number) => {
    const items = listRef.current?.querySelectorAll<HTMLElement>(".menu-select-opt");
    if (!items || items.length === 0) return;
    const n = items.length;
    const at = ((index % n) + n) % n;
    items[at].focus();
  };
  const commit = (value: string) => {
    props.onPick(value);
    onClose(true);
  };
  const onOptionKey = (e: ReactKeyboardEvent<HTMLLIElement>, value: string, index: number) => {
    const k = e.key;
    if (k === "ArrowDown" || k === "ArrowUp" || k === "Home" || k === "End" || k === "PageDown" || k === "PageUp") {
      e.preventDefault();
      e.stopPropagation();
      const n = options.length;
      if (k === "Home") return focusOption(0);
      if (k === "End") return focusOption(n - 1);
      const step = k === "PageDown" ? 6 : k === "PageUp" ? -6 : k === "ArrowDown" ? 1 : -1;
      const next = index + step;
      if (next < 0 || next >= n) {
        // Edge of the list: don't wrap — step out of the listbox into the page.
        // ↑ from the first option returns to its trigger; ↓ from the last option
        // goes to the first card of the shelf (a natural remote path).
        onClose(true);
        if (step > 0) {
          requestAnimationFrame(() => {
            const first = document.querySelector<HTMLElement>(".browse-view .browse-grid .pcard, .browse-view .empty-panel .btn, .browse-view .home-foot-add");
            if (first) {
              first.focus({ preventScroll: false });
              first.scrollIntoView({ block: "center", behavior: "smooth" });
            }
          });
        }
        return;
      }
      focusOption(next);
    } else if (k === "Enter" || k === " ") {
      e.preventDefault();
      e.stopPropagation();
      commit(value);
    } else if (k === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    } else if (k === "Tab") {
      onClose(false);
    }
  };
  return (
    <div className={"menu-select" + (open ? " is-open" : "")} ref={rootRef}>
      <button
        type="button"
        id={props.id}
        className="menu-select-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={props.id + "-list"}
        data-row={props.dataRow}
        onClick={() => {
          if (open) onClose(true);
          else {
            onOpen(activeIndex);
            requestAnimationFrame(() => focusOption(activeIndex));
          }
        }}
        onKeyDown={(e) => {
          // Enter / Space open the listbox; arrows belong to the page (↓ goes to the grid).
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            if (open) onClose(true);
            else {
              onOpen(activeIndex);
              requestAnimationFrame(() => focusOption(activeIndex));
            }
          } else if (e.key === "Escape" && open) {
            e.stopPropagation();
            onClose(true);
          }
        }}
      >
        <span className="menu-select-key">{props.label}</span>
        <span className="menu-select-val">{props.value}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </button>
      {open && (
        <ul
          className="menu-select-list"
          id={props.id + "-list"}
          role="listbox"
          aria-label={props.label}
          tabIndex={-1}
          ref={listRef}
        >
          {options.map((option, index) => {
            const active = option.value === props.activeValue;
            return (
              <li
                key={option.value}
                id={props.id + "-opt-" + index}
                role="option"
                aria-selected={active}
                tabIndex={-1}
                data-index={index}
                className={"menu-select-opt" + (active ? " is-active" : "")}
                // Pointer hover moves the roving focus, so a press commits exactly what is highlighted.
                onMouseMove={(e) => {
                  if (document.activeElement !== e.currentTarget) e.currentTarget.focus({ preventScroll: true });
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  commit(option.value);
                }}
                onKeyDown={(e) => onOptionKey(e, option.value, index)}
              >
                <span>{option.label}</span>
                {option.count != null && <span className="menu-select-count">{option.count}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function BrowseView(props: BrowseViewProps) {
  const { t, lang, ru, heading, cards, genres, discovery, empty } = props;

  return (
    <section className="browse-view nx-browse" aria-labelledby="browse-title">
      <header className="editorial-head editorial-compact">
        <div className="editorial-head-main">
          <h1 className="editorial-title" id="browse-title">
            {heading}
          </h1>
          <span className="editorial-count">
            {String(props.shelfTotal).padStart(2, "0")}
          </span>
        </div>
      </header>

      <div className="browse-toolbar" role="group" aria-label={t("Filters and sorting", "Фильтры и сортировка")}>
        <MenuSelect
          id="genreSelect"
          label={t("Genre", "Жанр")}
          value={props.selectedGenre ?? t("All genres", "Все жанры")}
          activeValue={props.selectedGenre ?? ""}
          options={[
            { value: "", label: t("All genres", "Все жанры"), count: props.shelfTotal },
            ...genres.map((genre) => ({
              value: genre.name,
              label: genre.name,
              count: genre.count,
            })),
          ]}
          onPick={(value) => props.onPickGenre(value || null)}
          dataRow={1}
          open={props.openSelect === "genreSelect"}
          onOpen={(index) => props.onOpenSelect("genreSelect", index)}
          onClose={(refocus) => props.onCloseSelect("genreSelect", refocus)}
        />
        {props.selectedGenre && (
          <button
            type="button"
            className="toolbar-chip"
            onClick={() => props.onPickGenre(null)}
            data-row={1}
            aria-label={t("Show all genres", "Показать все жанры")}
            title={t("Show all genres", "Показать все жанры")}
          >
            <i aria-hidden="true">×</i>
          </button>
        )}
        <MenuSelect
          id="sortSelect"
          label={t("Sort", "Сортировка")}
          value={props.sortLabel}
          activeValue={props.sort}
          options={props.sortOptions.map((option) => ({ value: option.value, label: option.label }))}
          onPick={(value) => props.onSort(value)}
          dataRow={1}
          open={props.openSelect === "sortSelect"}
          onOpen={(index) => props.onOpenSelect("sortSelect", index)}
          onClose={(refocus) => props.onCloseSelect("sortSelect", refocus)}
        />
        <span className="toolbar-result" aria-live="polite">
          {props.total === props.shelfTotal
            ? `${t("Found", "Найдено")}: ${props.total}`
            : `${props.total} / ${props.shelfTotal}`}
        </span>
      </div>

      {empty ? (
        <div className="empty-panel">
          <h2>{empty.title}</h2>
          <p>{empty.text}</p>
          {empty.actionLabel && empty.onAction && (
            <button type="button" className="btn btn-primary btn-lg" onClick={empty.onAction}>
              {empty.actionLabel}
            </button>
          )}
        </div>
      ) : cards.length > 0 ? (
        <div className="browse-grid">
          {cards.map((card, index) => (
            <PosterCard
              key={card.key}
              card={card}
              dataRow={2 + Math.floor(index / 6)}
              onOpen={props.onOpen}
              lang={lang}
              ru={ru}
              id={"browse-" + index}
            />
          ))}
        </div>
      ) : (
        <div className="empty-panel empty-panel-quiet">
          <h2>{t("Nothing matches these filters", "По этим фильтрам ничего нет")}</h2>
          <p>{t("Try another genre or show the whole shelf.", "Выберите другой жанр или покажите всю полку.")}</p>
          <button type="button" className="btn btn-primary btn-lg" onClick={props.onShowAll}>
            {t("Show everything", "Показать всё")}
          </button>
        </div>
      )}

      {discovery && discovery.cards.length > 0 && (
        <section className="page-discovery" aria-labelledby="page-discovery-title">
          <header className="rail-head">
            <div className="rail-heading">
              <span className="rail-kicker">TMDB</span>
              <h2 className="rail-title" id="page-discovery-title">
                {discovery.title}
              </h2>
              <p className="rail-note">{discovery.note}</p>
            </div>
          </header>
          <div className="browse-grid">
            {discovery.cards.map((card, index) => (
              <PosterCard
                key={card.key}
                card={card}
                dataRow={30 + Math.floor(index / 6)}
                onOpen={props.onOpen}
                lang={lang}
                ru={ru}
                id={"page-discovery-" + index}
              />
            ))}
          </div>
        </section>
      )}

      {/* task-64 (F5): «Случайный фильм» и на странице каталога. */}
      {props.onRandomTitle && (
        <div className="kcol-random-row" data-testid="browse-random-row">
          <RandomMovieButton onOpenTitle={props.onRandomTitle} t={t} lang={lang} />
        </div>
      )}

      {/* task-63 (F4): пользовательские коллекции и на странице «Фильмы». */}
      {props.page === 1 && <CollectionsSection t={t} lang={lang} ru={ru} onOpenCard={props.onOpen} />}

      <footer className="home-foot">
        <div className="home-foot-brand">
          <span className="home-foot-mark">
            KA<span>D</span>R
          </span>
          <p>
            {t(
              "Everything on this shelf lives on this computer.",
              "Всё на этой полке хранится на этом компьютере.",
            )}
          </p>
        </div>
        <TmdbCredit lang={lang} />
      </footer>
    </section>
  );
}

type MineViewProps = {
  t: (en: string, ru: string) => string;
  lang: Lang;
  ru: boolean;
  heading: string;
  lead: string;
  tabs: { key: string; label: string; count: number }[];
  activeTab: string;
  onTab: (key: string) => void;
  continueCards: RailCard[];
  favoriteCards: RailCard[];
  historyCards: RailCard[];
  onOpen: (card: RailCard) => void;
  onResume: (card: RailCard) => void;
  /** Polish · убрать тайтл из «Продолжить» (DELETE /api/progress/{id}); карточка исчезает из вкладки. */
  onRemoveContinue?: (card: RailCard) => void;
  emptyAction?: (key: string) => void;
  /** task-64 (F5): случайный выбор и в «Моём». */
  onRandomTitle?: (title: ApiTitle) => void;
  /** F1 (task-60): полка «Смотреть позже» (получает данные и обработчики из App.tsx). */
  watchlistShelf?: ReactNode;
  /** task-65 (F6): раздел «Расписание» (данные и обработчики из App.tsx). */
  calendar?: ReactNode;
};

export function MineView(props: MineViewProps) {
  const { t, lang, ru, activeTab } = props;
  const cards =
    activeTab === "continue"
      ? props.continueCards
      : activeTab === "favorites"
        ? props.favoriteCards
        : props.historyCards;
  // task-63 (F4): коллекции показываем на любой вкладке «Моего» (в т.ч. на новой «Смотреть позже»).
  const MineCollections = <CollectionsSection t={t} lang={lang} ru={ru} onOpenCard={props.onOpen} />;

  return (
    <section className="mine-view nx-mine" aria-labelledby="mine-title">
      <header className="editorial-head editorial-compact">
        <div className="editorial-head-main">
          <h1 className="editorial-title" id="mine-title">
            {props.heading}
          </h1>
        </div>
        <div className="mine-tabs" role="tablist" aria-label={t("My library", "Моя библиотека")}>
          {props.tabs.map((tab) => {
            const active = activeTab === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className={"mine-tab" + (active ? " is-active" : "")}
                data-row={1}
                onClick={() => props.onTab(tab.key)}
              >
                <span>{tab.label}</span>
                <span className="mine-count">{tab.count}</span>
              </button>
            );
          })}
        </div>
      </header>

      {activeTab === "watchlist" && props.watchlistShelf ? props.watchlistShelf : cards.length === 0 && !(props.calendar && activeTab === "continue") ? (
        <div className="empty-panel">
          <h2>
            {activeTab === "continue"
              ? t("Nothing in progress", "Сейчас ничего не продолжается")
              : activeTab === "favorites"
                ? t("Your list is empty", "В вашем списке пока пусто")
                : t("No history yet", "Истории пока нет")}
          </h2>
          <p>
            {activeTab === "continue"
              ? t(
                  "Start watching a title and KADR will remember your place here.",
                  "Начните смотреть тайтл, и KADR запомнит ваше место здесь.",
                )
              : activeTab === "favorites"
                ? t(
                    "Open any title and press “My list” to keep it for later.",
                    "Откройте любой тайтл и нажмите «В мой список», чтобы вернуться к нему позже.",
                  )
                : t(
                    "Everything you start watching will show up here, newest first.",
                    "Всё, что вы начнёте смотреть, появится здесь — сначала новые.",
                  )}
          </p>
          {props.emptyAction && (
            <button type="button" className="btn btn-primary btn-lg" onClick={() => props.emptyAction?.(activeTab)}>
              <Play size={17} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              {activeTab === "favorites"
                ? t("Browse films", "Перейти к фильмам")
                : t("Find something to watch", "Найти, что посмотреть")}
            </button>
          )}
        </div>
      ) : activeTab === "continue" ? (
        <div className="mine-continue-grid">
          {cards.map((card, index) => {
            const remove = props.onRemoveContinue;
            return (
              <div
                key={card.key}
                className="continue-item"
                onKeyDown={(event) => {
                  // Delete на сфокусированной карточке убирает её из «Продолжить».
                  // Enter/Space обрабатывает сама кнопка-карточка (открытие/продолжение); Backspace не трогаем — он листает назад.
                  if (!remove) return;
                  if (event.key === "Delete") {
                    event.preventDefault();
                    event.stopPropagation();
                    remove(card);
                  }
                }}
              >
                <StillCard card={card} dataRow={2 + Math.floor(index / 3)} onOpen={props.onResume} lang={lang} ru={ru} />
                {card.remainingText && (
                  <span className="continue-left" aria-hidden="true">
                    {card.remainingText}
                  </span>
                )}
                {remove && (
                  <button
                    type="button"
                    className="continue-remove"
                    data-row={2 + Math.floor(index / 3)}
                    aria-label={t(`Remove “${card.title}” from Continue`, `Убрать «${card.title}» из «Продолжить»`)}
                    title={t("Remove from Continue (Del)", "Убрать из «Продолжить» (Del)")}
                    aria-description={t(
                      `Removes the saved position for ${card.title}. Press Delete on the card for the same action.`,
                      `Удаляет сохранённую позицию «${card.title}». Клавиша Delete на карточке делает то же самое.`,
                    )}
                    onClick={(event) => {
                      event.stopPropagation();
                      remove(card);
                    }}
                  >
                    <span aria-hidden="true">×</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="browse-grid">
          {cards.map((card, index) => (
            <PosterCard
              key={card.key}
              card={card}
              dataRow={2 + Math.floor(index / 6)}
              onOpen={props.onOpen}
              lang={lang}
              ru={ru}
            />
          ))}
        </div>
      )}

      {/* «Расписание» — после полки «Продолжить»: первым экраном всегда кино. */}
      {props.calendar && activeTab === "continue" ? props.calendar : null}

      {/* task-64 (F5): «Случайный фильм» — в том числе из избранного. */}
      {props.onRandomTitle && (
        <div className="kcol-random-row" data-testid="mine-random-row">
          <RandomMovieButton onOpenTitle={props.onRandomTitle} t={t} lang={lang} />
          {props.favoriteCards.length > 0 && (
            <RandomMovieButton onOpenTitle={props.onRandomTitle} t={t} lang={lang} favoritesOnly label={t("Random from my list", "Случайный из избранного")} />
          )}
        </div>
      )}

      {/* task-63 (F4): раздел пользовательских коллекций в «Моём» (виден на любой вкладке). */}
      {MineCollections}

      <footer className="home-foot">
        <div className="home-foot-brand">
          <span className="home-foot-mark">
            KA<span>D</span>R
          </span>
          <p>
            {t(
              "Favorites and progress stay private.",
              "Избранное и прогресс остаются только у вас.",
            )}
          </p>
        </div>
        <TmdbCredit lang={lang} />
      </footer>
    </section>
  );
}


export { SearchView } from "./SearchView";

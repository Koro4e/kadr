import { ArrowUpRight, Clapperboard, Clock, CornerDownLeft, LoaderCircle, Search, X } from "lucide-react";
import type { RefObject } from "react";
import type { Lang } from "../data";
import type { RailCard } from "../model";
import { displayableImageUrl } from "../artworkUrls";
import { PosterCard } from "../components/Cards";

type SearchViewProps = {
  t: (en: string, ru: string) => string;
  lang: Lang;
  ru: boolean;
  query: string;
  onQuery: (value: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  loading: boolean;
  showSkeleton: boolean;
  error: string;
  total: number;
  results: RailCard[];
  /** Мгновенные совпадения: локальный каталог + TMDB без задержки на ввод. */
  liveResults: RailCard[];
  remoteBusy: boolean;
  remoteAvailable: boolean;
  committed: boolean;
  hasQuery: boolean;
  suggestions: RailCard[];
  suggestionsLabel: string;
  searchLabel: string;
  onRetry: () => void;
  onSubmitSearch: (value: string) => void;
  onOpen: (card: RailCard) => void;
  onClear: () => void;
  onSuggestion: (card: RailCard) => void;
  history: string[];
  onHistoryPick: (value: string) => void;
  onClearHistory: () => void;
  alternatives: { card: RailCard; reason: string }[];
  onPickAlternative: (card: RailCard) => void;
};

const normKey = (value: string) =>
  (value || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Склеиваем мгновенные совпадения с серверной выдачей без дублей. */
function mergeCards(instant: RailCard[], server: RailCard[]): RailCard[] {
  const localInstant = instant.filter((card) => card.source !== "tmdb");
  const localServer = server.filter((card) => card.source !== "tmdb");
  const remoteInstant = instant.filter((card) => card.source === "tmdb");
  const remoteServer = server.filter((card) => card.source === "tmdb");
  const keys = new Set<string>();
  const titleKeys = new Set<string>();
  const out: RailCard[] = [];
  for (const card of [...localInstant, ...remoteInstant, ...localServer, ...remoteServer]) {
    if (!card || keys.has(card.key)) continue;
    const titleKey = card.kind + "|" + normKey(card.title) + "|" + (card.year || "");
    if (titleKeys.has(titleKey)) continue;
    keys.add(card.key);
    titleKeys.add(titleKey);
    out.push(card);
  }
  return out;
}

function kindLabel(card: RailCard, t: (en: string, ru: string) => string): string {
  return card.kind === "series" ? t("Series", "Сериал") : t("Film", "Фильм");
}

export function SearchView(props: SearchViewProps) {
  const { t, query, loading, error, hasQuery, suggestions } = props;
  const q = query.trim();
  const busy = Boolean(q) && (loading || props.remoteBusy);
  const showResultsPage = props.committed && hasQuery;
  const cards = mergeCards(props.liveResults, props.results);
  const quickCards = cards.slice(0, 8);
  const resultCount = Math.max(cards.length, hasQuery && !loading ? props.total : 0);

  const submit = (value?: string) => {
    const next = (value ?? q).trim();
    if (!next) return;
    props.onSubmitSearch(next);
    const input = props.inputRef.current;
    const pane = input?.closest<HTMLElement>(".main-pane");
    if (pane) pane.scrollTo({ top: 0, behavior: "auto" });
    requestAnimationFrame(() => input?.focus({ preventScroll: true }));
  };

  const posterOf = (card: RailCard) => {
    const src = card.poster ? displayableImageUrl(card.poster) : null;
    return src ? <img src={src} alt="" loading="lazy" /> : <Clapperboard size={20} aria-hidden="true" />;
  };

  const alternatives = props.alternatives.length > 0 ? (
    <section
      className="kadr-search__alts"
      id="search-alternatives"
      aria-labelledby="search-alternatives-title"
    >
      <header className="kadr-search__alts-head">
        <span className="kadr-search__eyebrow">{t("While you decide", "Пока вы выбираете")}</span>
        <h2 className="kadr-search__alts-title" id="search-alternatives-title">
          {t("Perhaps you were looking for", "Возможно, вы искали")}
        </h2>
      </header>
      <div className="kadr-search__alts-grid">
        {props.alternatives.map((alt, index) => (
          <button
            key={alt.card.key}
            type="button"
            id={"search-alt-" + index}
            className="kadr-search__alt"
            data-row={2 + index}
            onClick={() => props.onPickAlternative(alt.card)}
            aria-label={`${alt.card.title}. ${alt.reason}`}
          >
            <span className="kadr-search__alt-art" aria-hidden="true">
              {posterOf(alt.card)}
            </span>
            <span className="kadr-search__alt-copy">
              <b>{alt.card.title}</b>
              <small>{alt.card.meta}</small>
              <span>{alt.reason}</span>
            </span>
            <ArrowUpRight size={16} aria-hidden="true" />
          </button>
        ))}
      </div>
    </section>
  ) : null;

  const emptyState = (
    <>
      <div className="kadr-search__empty">
        <span className="kadr-search__empty-icon" aria-hidden="true">
          <Search size={22} />
        </span>
        <h2>
          {t("Nothing found for", "По запросу")} «{q}» — {t("no matches", "ничего не найдено")}
        </h2>
        <p>
          {t(
            "Try a shorter title, the original name, or check the spelling. The library is searched instantly, then TMDB online.",
            "Попробуйте более короткое название, оригинальное имя или проверьте написание. Сначала ищется библиотека, затем TMDB онлайн.",
          )}
        </p>
        {!props.remoteAvailable && (
          <small>
            {t(
              "Online search is unavailable right now — showing catalogue matches only.",
              "Онлайн-поиск сейчас недоступен — показаны только совпадения каталога.",
            )}
          </small>
        )}
        <button type="button" className="kadr-search__ghost-btn" onClick={props.onClear} data-row={1}>
          {t("Clear search", "Очистить поиск")}
        </button>
      </div>
      {alternatives}
    </>
  );

  return (
    <section
      className={
        "search-view nx-search kadr-search" +
        (hasQuery ? " has-query" : " is-idle") +
        (showResultsPage ? " is-results" : " is-compose")
      }
      aria-labelledby="search-title"
    >
      <div className="kadr-search__mast">
        <span className="kadr-search__kicker">
          <i aria-hidden="true" />
          KADR · {t("Search", "Поиск")}
        </span>
        <h1 className="kadr-search__headline" id="search-title">
          {showResultsPage ? (
            <>
              {t("Results for", "Результаты по запросу")} <em>«{q}»</em>
            </>
          ) : hasQuery ? (
            t("Instant search", "Мгновенный поиск")
          ) : (
            t("What are we watching?", "Что будем смотреть?")
          )}
        </h1>
        {!hasQuery && (
          <p className="kadr-search__lead">
            {t(
              "Type a title, original name or genre. Matches appear immediately as you type — press Enter to open the full results page and keep refining the query.",
              "Введите название, оригинальное имя или жанр. Совпадения появляются сразу — нажмите Enter, чтобы открыть страницу результатов и продолжить уточнять запрос.",
            )}
          </p>
        )}
      </div>

      <form
        className="kadr-search__bar"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Search className="kadr-search__bar-icon" size={22} strokeWidth={1.8} aria-hidden="true" />
        <input
          ref={props.inputRef}
          data-row={1}
          id="query"
          className="kadr-search__input"
          type="search"
          inputMode="search"
          autoComplete="off"
          spellCheck={false}
          aria-label={props.searchLabel}
          aria-controls="kadr-search-results"
          aria-expanded={hasQuery}
          aria-autocomplete="list"
          aria-description={t(
            "Type a title. Matches appear instantly. Press Enter to open the results page where the query stays editable.",
            "Введите название. Совпадения появляются мгновенно. Нажмите Enter, чтобы открыть страницу результатов, где запрос можно изменить.",
          )}
          placeholder={t("Film, series, original name…", "Фильм, сериал, оригинальное название…")}
          value={query}
          onChange={(event) => props.onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submit();
            } else if (event.key === "Escape" && query) {
              event.preventDefault();
              event.stopPropagation();
              props.onClear();
            }
          }}
        />
        {busy && <LoaderCircle className="kadr-search__spin" size={18} aria-hidden="true" />}
        {query && (
          <button
            type="button"
            className="kadr-search__clear"
            data-row={1}
            onClick={props.onClear}
            aria-label={t("Clear search", "Очистить поиск")}
          >
            <X size={17} aria-hidden="true" />
          </button>
        )}
        {hasQuery && (
          <button
            type="submit"
            className="kadr-search__submit"
            data-row={1}
            aria-label={t("Show results", "Показать результаты")}
          >
            <span>{t("Search", "Найти")}</span>
            <CornerDownLeft size={15} aria-hidden="true" />
          </button>
        )}
      </form>

      <div className="kadr-search__under">
        <span className={"kadr-search__live" + (busy ? " is-busy" : "")} role="status" aria-live="polite" aria-atomic="true">
          <i aria-hidden="true" />
          {!q
            ? t("Instant library search + TMDB online", "Мгновенный поиск по библиотеке + TMDB онлайн")
            : busy
              ? t("Updating matches…", "Обновляем совпадения…")
              : showResultsPage
                ? `${resultCount} ${t("found", "найдено")}`
                : `${resultCount || cards.length} ${t("matches", "совпадений")}`}
        </span>
        {q && !showResultsPage && (
          <span className="kadr-search__enter-hint">
            <kbd>Enter</kbd>
            {t("open the results page", "откроет страницу результатов")}
          </span>
        )}
        {q && showResultsPage && (
          <span className="kadr-search__enter-hint">
            {t("Keep editing the query — results update live", "Меняйте запрос — результаты обновляются сразу")}
          </span>
        )}
      </div>

      {!hasQuery ? (
        <div className="kadr-search__stage">
          {props.history.length > 0 && (
            <section className="kadr-search__history" aria-labelledby="search-history-title">
              <div className="kadr-search__history-head">
                <h2 className="kadr-search__eyebrow" id="search-history-title">
                  {t("Recent searches", "Недавние запросы")}
                </h2>
                <button
                  type="button"
                  className="kadr-search__history-clear"
                  data-row={1}
                  onClick={props.onClearHistory}
                  aria-label={t("Clear search history", "Очистить историю поиска")}
                >
                  {t("Clear history", "Очистить историю")}
                </button>
              </div>
              <ul className="kadr-search__history-list" aria-label={t("Recent searches", "Недавние запросы")}>
                {props.history.map((item) => (
                  <li key={item}>
                    <button
                      type="button"
                      className="kadr-search__chip"
                      data-row={1}
                      onClick={() => props.onHistoryPick(item)}
                    >
                      <Clock size={14} aria-hidden="true" />
                      <span>{item}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {suggestions.length > 0 && (
            <section className="kadr-search__picks" aria-label={props.suggestionsLabel}>
              <div className="kadr-search__picks-head">
                <div>
                  <span className="kadr-search__eyebrow">{t("From your shelves", "С ваших полок")}</span>
                  <h2 className="kadr-search__picks-title">{props.suggestionsLabel}</h2>
                </div>
              </div>
              <div className="browse-grid kadr-search__grid">
                {suggestions.map((card, index) => (
                  <PosterCard
                    key={card.key}
                    card={card}
                    id={"search-start-" + index}
                    dataRow={2 + Math.floor(index / 6)}
                    onOpen={props.onSuggestion}
                    lang={props.lang}
                    ru={props.ru}
                  />
                ))}
              </div>
            </section>
          )}
        </div>
      ) : !showResultsPage ? (
        <div className="kadr-search__compose" id="kadr-search-results">
          {quickCards.length > 0 ? (
            <>
              <div className="kadr-search__section-head">
                <div>
                  <span className="kadr-search__eyebrow">{t("Instant matches", "Мгновенные совпадения")}</span>
                  <h2 className="kadr-search__section-title">
                    {t("Top matches for", "Лучшие совпадения по запросу")} «{q}»
                  </h2>
                </div>
                <span className="kadr-search__count">
                  {resultCount} {t("found", "найдено")}
                </span>
              </div>
              <div className="kadr-search__quick-list" role="list">
                {quickCards.map((card, index) => (
                  <button
                    key={card.key}
                    type="button"
                    role="listitem"
                    className="kadr-search__quick"
                    data-row={2 + index}
                    onClick={() => props.onOpen(card)}
                  >
                    <span className="kadr-search__quick-art" aria-hidden="true">
                      {posterOf(card)}
                    </span>
                    <span className="kadr-search__quick-copy">
                      <b>{card.title}</b>
                      <small>
                        {[card.year, kindLabel(card, t), card.genres?.[0] || ""].filter(Boolean).join(" · ")}
                        {card.originalTitle && card.originalTitle !== card.title ? " · " + card.originalTitle : ""}
                      </small>
                      {card.synopsis ? <span>{card.synopsis}</span> : null}
                    </span>
                    <span className="kadr-search__quick-side">
                      {card.rating != null && <span className="kadr-search__rating">{card.rating.toFixed(1)}</span>}
                      <span className={"kadr-search__source" + (card.source === "tmdb" ? " is-remote" : "")}>
                        {card.source === "tmdb" ? "TMDB" : t("In catalogue", "В каталоге")}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
              <div className="kadr-search__quick-foot">
                <span>
                  {t(
                    "Press Enter to open the results page — the query stays editable there.",
                    "Нажмите Enter, чтобы открыть страницу результатов — запрос там можно изменить.",
                  )}
                </span>
                <button type="button" className="kadr-search__cta" onClick={() => submit()}>
                  {t("All results", "Все результаты")}
                  <span className="kadr-search__kbd">Enter</span>
                </button>
              </div>
            </>
          ) : busy && !error ? (
            <div className="kadr-search__searching" role="status" aria-live="polite">
              <LoaderCircle className="kadr-search__spin" size={22} aria-hidden="true" />
              <div>
                <b>{t("Looking for matches…", "Ищем совпадения…")}</b>
                <span>{t("The library responds instantly, TMDB joins in a moment.", "Библиотека отвечает сразу, TMDB подключается через мгновение.")}</span>
              </div>
            </div>
          ) : error ? (
            <div className="kadr-search__empty" role="alert" aria-live="assertive">
              <h2>{t("Search did not finish", "Поиск не завершился")}</h2>
              <p>{error}</p>
              <button type="button" className="kadr-search__ghost-btn" onClick={props.onRetry} data-row={1}>
                {t("Try again", "Повторить")}
              </button>
            </div>
          ) : (
            emptyState
          )}
        </div>
      ) : (
        <div className="kadr-search__results" id="kadr-search-results">
          {error ? (
            <div className="kadr-search__empty" role="alert" aria-live="assertive">
              <h2>{t("Search did not finish", "Поиск не завершился")}</h2>
              <p>{error}</p>
              <button type="button" className="kadr-search__ghost-btn" onClick={props.onRetry} data-row={1}>
                {t("Try again", "Повторить")}
              </button>
            </div>
          ) : cards.length > 0 ? (
            <>
              <div className="kadr-search__section-head">
                <div>
                  <span className="kadr-search__eyebrow">{t("Matching titles", "Подходящие тайтлы")}</span>
                  <h2 className="kadr-search__section-title">
                    {t("Found", "Найдено")} · {resultCount}
                  </h2>
                </div>
                {props.remoteBusy && (
                  <span className="kadr-search__count is-busy">
                    <LoaderCircle className="kadr-search__spin" size={14} aria-hidden="true" />
                    {t("TMDB is still searching", "TMDB ещё ищет")}
                  </span>
                )}
              </div>
              <div className={"browse-grid kadr-search__grid" + (loading ? " is-refreshing" : "")}>
                {cards.map((card, index) => (
                  <PosterCard
                    key={card.key}
                    card={card}
                    id={"card" + index}
                    dataRow={2 + Math.floor(index / 6)}
                    onOpen={props.onOpen}
                    lang={props.lang}
                    ru={props.ru}
                  />
                ))}
              </div>
              {!props.remoteAvailable && (
                <p className="kadr-search__note">
                  {t(
                    "Online search is unavailable right now — showing catalogue matches only.",
                    "Онлайн-поиск сейчас недоступен — показаны только совпадения каталога.",
                  )}
                </p>
              )}
            </>
          ) : props.showSkeleton || busy ? (
            <div className="browse-grid kadr-search__grid kadr-search__skeleton" aria-hidden="true">
              {Array.from({ length: 8 }).map((_, index) => (
                <div className="skel-card" key={index}>
                  <span className="skel-art" />
                  <span className="skel-line" />
                  <span className="skel-line short" />
                </div>
              ))}
            </div>
          ) : (
            emptyState
          )}
        </div>
      )}
    </section>
  );
}

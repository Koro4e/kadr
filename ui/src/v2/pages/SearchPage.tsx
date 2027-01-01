import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { Clock, Search, SearchX, X } from "lucide-react";
import { displayTitle } from "../../data";
import { genreNamesOf, normalizeGenreKey, ratingOf } from "../../model";
import { Button, EmptyState, Skeleton, Spinner, TitleCard } from "../components/ui";
import { fetchSearchHistory } from "../lib/api";
import { cn } from "../lib/cn";
import {
  createLocalSearchIndex,
  mergeRemoteHits,
  searchLocalIndex,
  useRemoteSearch,
} from "../lib/search";
import { resolveArtwork } from "../../artworkUrls";
import { SpreadCard } from "./CatalogPage";
import { useApp } from "../state/AppContext";

const RECENT_KEY = "kadr.v2.recent";
const RECENT_LIMIT = 8;
const PICKS_LIMIT = 12;
const GENRES_LIMIT = 12;
const QUERY_MAX = 100;

const cleanTerm = (value: string): string => value.replace(/\s+/g, " ").trim();

function mergeRecent(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const clean = cleanTerm(value);
    const key = clean.toLowerCase().replace(/ё/g, "е");
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= RECENT_LIMIT) break;
  }
  return out;
}

function readLocalRecent(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? mergeRecent(parsed.filter((item): item is string => typeof item === "string"))
      : [];
  } catch {
    return [];
  }
}

function writeLocalRecent(items: string[]): void {
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(items.slice(0, RECENT_LIMIT)));
  } catch {
    /* localStorage may be unavailable — recent searches stay in memory */
  }
}

function capitalize(label: string): string {
  const clean = label.trim();
  if (!clean) return "";
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function focusOnDesktop(input: HTMLInputElement | null): void {
  if (!input || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  if (window.matchMedia("(min-width: 768px)").matches) {
    input.focus({ preventScroll: true });
  }
}

export default function SearchPage() {
  const app = useApp();
  const { catalog, lang, ru } = app;
  const inputRef = useRef<HTMLInputElement>(null);

  const [query, setQuery] = useState("");
  const [localRecent, setLocalRecent] = useState<string[]>(readLocalRecent);
  const [serverRecent, setServerRecent] = useState<string[]>([]);
  const recent = useMemo(() => mergeRecent([...localRecent, ...serverRecent]), [localRecent, serverRecent]);

  const normalizedQuery = cleanTerm(query);
  const hasQuery = normalizedQuery.length > 0;

  /* Desktop autofocus only: avoid popping the software keyboard on phones. */
  useEffect(() => {
    focusOnDesktop(inputRef.current);
  }, []);

  /* Server history joins the local recent list once on mount; failures are silent. */
  useEffect(() => {
    let alive = true;
    fetchSearchHistory()
      .then((res) => {
        if (!alive) return;
        const items = res && Array.isArray(res.items)
          ? res.items.filter((item): item is string => typeof item === "string")
          : [];
        if (items.length) setServerRecent(mergeRecent(items));
      })
      .catch(() => {
        /* History is a convenience — the page works without it. */
      });
    return () => {
      alive = false;
    };
  }, []);

  /* Local results are recalculated synchronously on every keystroke — no debounce. */
  const localIndex = useMemo(() => createLocalSearchIndex(catalog, lang), [catalog, lang]);
  const localResults = useMemo(() => searchLocalIndex(localIndex, normalizedQuery), [localIndex, normalizedQuery]);

  /* TMDB complements the local catalogue with every title it knows. */
  const remote = useRemoteSearch(normalizedQuery, lang);
  const remoteResults = useMemo(
    () => mergeRemoteHits(localResults, remote.hits, lang),
    [localResults, remote.hits, lang],
  );

  const total = localResults.length + remoteResults.length;
  const remoteBusy = remote.busy;
  const remoteAvailable = remote.available;
  const showLoader = hasQuery && total === 0 && remoteBusy;
  const showEmpty = hasQuery && total === 0 && !remoteBusy;

  const topGenres = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    for (const title of catalog) {
      const seenInTitle = new Set<string>();
      for (const name of genreNamesOf(title, lang)) {
        const key = normalizeGenreKey(name);
        if (!key || seenInTitle.has(key)) continue;
        seenInTitle.add(key);
        const prev = counts.get(key);
        if (prev) prev.count += 1;
        else counts.set(key, { label: name, count: 1 });
      }
    }
    return Array.from(counts.values())
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "ru"))
      .slice(0, GENRES_LIMIT)
      .map((entry) => capitalize(entry.label))
      .filter(Boolean);
  }, [catalog, lang]);

  const topRated = useMemo(() => {
    return catalog
      .filter((title) => (ratingOf(title) ?? 0) > 0)
      .slice()
      .sort((a, b) => {
        const diff = (ratingOf(b) ?? 0) - (ratingOf(a) ?? 0);
        if (diff !== 0) return diff;
        const byYear = (b.year ?? 0) - (a.year ?? 0);
        if (byYear !== 0) return byYear;
        return displayTitle(a, lang).localeCompare(displayTitle(b, lang), "ru");
      })
      .slice(0, PICKS_LIMIT);
  }, [catalog, lang]);

  const remember = (value: string) => {
    const clean = cleanTerm(value);
    if (!clean) return;
    setLocalRecent((prev) => {
      const next = mergeRecent([clean, ...prev]);
      writeLocalRecent(next);
      return next;
    });
  };

  const runSearch = (value: string) => {
    const clean = cleanTerm(value);
    if (!clean) return;
    setQuery(clean);
    remember(clean);
    focusOnDesktop(inputRef.current);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const clean = cleanTerm(query);
    if (!clean) return;
    setQuery(clean);
    remember(clean);
  };

  const handleChange = (value: string) => {
    setQuery(value.slice(0, QUERY_MAX));
  };

  const clearQuery = () => {
    setQuery("");
    window.requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };

  /* Полная подборка раскладывается в три ряда: кадр слева, постеры, кадр справа. */
  const picksHaveSpreads =
    topRated.length === PICKS_LIMIT &&
    [topRated[0], topRated[PICKS_LIMIT - 1]].every((title) => Boolean(title && resolveArtwork(title).backdrop));
  const isPickSpread = (i: number) => picksHaveSpreads && (i === 0 || i === PICKS_LIMIT - 1);

  const hasSuggestions = recent.length > 0 || topGenres.length > 0;

  return (
    <div className="page search-page">
      <header className="search-hero">
        <h1 className="sr-only">Поиск по каталогу и TMDB</h1>

        <form className="search-form" role="search" aria-label="Поиск по каталогу и TMDB" onSubmit={handleSubmit}>
          <label className="sr-only" htmlFor="v2-search-input">Поиск по каталогу и TMDB</label>
          <div className="search-field">
            <Search className="search-field__icon" size={34} strokeWidth={2.2} aria-hidden="true" />
            <input
              ref={inputRef}
              id="v2-search-input"
              className="search-field__input"
              type="search"
              name="q"
              value={query}
              onChange={(event) => handleChange(event.target.value)}
              placeholder="Что посмотрим?"
              maxLength={QUERY_MAX}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              enterKeyHint="search"
            />
            {query.length > 0 && (
              <button
                type="button"
                className="search-field__clear"
                aria-label="Очистить запрос"
                onClick={clearQuery}
              >
                <X size={22} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </div>
          <p className="search-lead">Название, актёр, режиссёр, год или жанр. Ищем сразу в каталоге и TMDB.</p>
        </form>
      </header>

      <div className="search-body">
        {!hasQuery ? (
          <div className="search-discovery">
            {hasSuggestions && (
              <div className={cn("search-suggest", recent.length === 0 && "search-suggest--single")}>
                {recent.length > 0 && (
                  <section className="search-block" aria-labelledby="search-recent-title">
                    <h2 className="search-block__title" id="search-recent-title">Недавние запросы</h2>
                    <div className="search-chips">
                      {recent.map((term) => (
                        <button
                          key={term}
                          type="button"
                          className="chip"
                          onClick={() => runSearch(term)}
                        >
                          <Clock size={14} strokeWidth={1.7} aria-hidden="true" />
                          <span>{term}</span>
                        </button>
                      ))}
                    </div>
                  </section>
                )}

                {topGenres.length > 0 && (
                  <section className="search-block" aria-labelledby="search-genres-title">
                    <h2 className="search-block__title" id="search-genres-title">Популярные жанры</h2>
                    <div className="search-index">
                      {topGenres.map((genre) => (
                        <button
                          key={genre}
                          type="button"
                          className="search-index__item"
                          onClick={() => runSearch(genre)}
                        >
                          <span>{genre}</span>
                        </button>
                      ))}
                    </div>
                  </section>
                )}
              </div>
            )}

            {topRated.length > 0 ? (
              <section className="search-picks" aria-labelledby="search-picks-title">
                <h2 className="search-picks__title" id="search-picks-title">Высокий рейтинг</h2>
                <div className="catalog-grid" role="list" aria-label="Фильмы и сериалы с высоким рейтингом">
                  {topRated.map((title, i) => (
                    <div
                      key={title.id}
                      className={cn("catalog-item", isPickSpread(i) && "catalog-item--spread")}
                      role="listitem"
                      style={{ "--i": Math.min(i, 12) } as CSSProperties}
                    >
                      {isPickSpread(i) ? <SpreadCard title={title} lang={lang} /> : <TitleCard title={title} lang={lang} />}
                    </div>
                  ))}
                </div>
              </section>
            ) : !hasSuggestions ? (
              <p className="search-quiet">
                {remoteAvailable === false
                  ? ru
                    ? "Каталог пока пуст. Начните вводить название — как только метаданные станут доступны, поиск по TMDB подключится."
                    : "The catalog is empty. Start typing a title — TMDB search will join in as soon as metadata is available."
                  : ru
                    ? "Каталог пока пуст, но поиск по TMDB уже работает — введите название фильма или сериала."
                    : "The catalog is empty, but TMDB search is already on — type a film or series title."}
              </p>
            ) : null}
          </div>
        ) : (
          <section className="search-results" aria-label="Результаты поиска" aria-busy={showLoader}>
            <div className="search-status" role="status" aria-live="polite" aria-atomic="true">
              {showLoader ? (
                <span className="search-status__busy">
                  <Spinner className="search-status__spinner" />
                  Ищем по каталогу и TMDB…
                </span>
              ) : (
                <>
                  <span className="search-status__count">
                    Найдено: <strong>{total}</strong>
                  </span>
                  <span className="search-status__query">по запросу «{normalizedQuery}»</span>
                  {localResults.length > 0 && remoteResults.length > 0 && (
                    <span className="search-status__split">
                      каталог {localResults.length} · TMDB {remoteResults.length}
                    </span>
                  )}
                  {remoteBusy ? (
                    <span className="search-status__busy">
                      <Spinner className="search-status__spinner" />
                      Дополняем из TMDB…
                    </span>
                  ) : !remoteAvailable ? (
                    <span className="search-status__note">онлайн-поиск TMDB недоступен</span>
                  ) : remote.truncated ? (
                    <span className="search-status__note">показаны первые результаты TMDB</span>
                  ) : null}
                </>
              )}
            </div>

            {showLoader ? (
              <div className="catalog-grid" aria-hidden="true">
                {Array.from({ length: 6 }, (_, i) => (
                  <div className="catalog-skel" key={i} style={{ "--i": i } as CSSProperties}>
                    <Skeleton className="catalog-skel__poster" />
                    <Skeleton className="catalog-skel__line" />
                    <Skeleton className="catalog-skel__line catalog-skel__line--sm" />
                  </div>
                ))}
              </div>
            ) : showEmpty ? (
              <EmptyState
                icon={<SearchX size={24} strokeWidth={1.5} />}
                title="Ничего не нашлось"
                text={
                  remoteAvailable
                    ? "Проверили локальный каталог и TMDB. Попробуйте другое название, имя актёра, режиссёра или жанр."
                    : "Онлайн-поиск TMDB сейчас недоступен — проверен только локальный каталог. Попробуйте другое название, имя актёра, режиссёра или жанр."
                }
                action={
                  <Button variant="primary" onClick={clearQuery}>
                    Сбросить запрос
                  </Button>
                }
              />
            ) : (
              <div
                className="catalog-grid"
                role="list"
                aria-label="Найденные фильмы и сериалы"
              >
                {localResults.map((title, i) => (
                  <div
                    key={title.id}
                    className="catalog-item"
                    role="listitem"
                    style={{ "--i": Math.min(i, 12) } as CSSProperties}
                  >
                    <TitleCard title={title} lang={lang} />
                  </div>
                ))}
                {remoteResults.map((entry, i) => (
                  <div
                    key={entry.key}
                    className="catalog-item"
                    role="listitem"
                    style={{ "--i": Math.min(localResults.length + i, 12) } as CSSProperties}
                  >
                    <TitleCard
                      title={entry.title}
                      lang={lang}
                      badge={<span className="title-card__badge title-card__badge--tmdb">TMDB</span>}
                    />
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}

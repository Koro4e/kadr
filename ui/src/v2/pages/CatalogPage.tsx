import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { ChevronDown, SlidersHorizontal, Star, X } from "lucide-react";
import { displayTitle, type ApiTitle, type Lang } from "../../data";
import { genreNamesOf, normalizeGenreKey, ratingOf, type SortMode } from "../../model";
import { resolveArtwork } from "../../artworkUrls";
import { useApp } from "../state/AppContext";
import { fetchDiscover } from "../lib/api";
import { hrefFor, navigate, titleHref } from "../lib/router";
import { Button, Chip, EmptyState, Segmented, Skeleton, TitleCard } from "../components/ui";

type KindFilter = "all" | "movie" | "series";

const PAGE_SIZE = 36;
const TMDB_LIMIT = 50;
const TMDB_TIMEOUT_MS = 10000;
const TMDB_SECTIONS = ["trending", "movies", "series", "top_rated_movies", "top_rated_series"] as const;

type DiscoverResponse = { available?: boolean; items?: ApiTitle[] };

function isTitle(value: unknown): value is ApiTitle {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    (item.kind === "movie" || item.kind === "series") &&
    Boolean(item.title && typeof item.title === "object" && !Array.isArray(item.title))
  );
}

/** Resolve to null on failure or timeout; a slow TMDB shelf never blocks the page. */
function softDiscover(section: (typeof TMDB_SECTIONS)[number]): Promise<DiscoverResponse | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: DiscoverResponse | null) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), TMDB_TIMEOUT_MS);
    fetchDiscover(section, TMDB_LIMIT).then(finish, () => finish(null));
  });
}

/** TMDB discovery shelves turned into one deduplicated catalogue. */
async function loadTmdbCatalog(): Promise<ApiTitle[]> {
  const pages = await Promise.all(TMDB_SECTIONS.map(softDiscover));
  const seen = new Set<string>();
  const out: ApiTitle[] = [];
  for (const page of pages) {
    if (!page || page.available === false || !Array.isArray(page.items)) continue;
    for (const item of page.items) {
      if (!isTitle(item) || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
};

const SORTS: { value: SortMode; label: string }[] = [
  { value: "rating", label: "По рейтингу" },
  { value: "year", label: "По году выхода" },
  { value: "title", label: "По названию" },
  { value: "added", label: "Недавно добавленные" },
];

function sortCatalog(items: ApiTitle[], mode: SortMode): ApiTitle[] {
  const out = items.slice();
  out.sort((a, b) => {
    if (mode === "rating") {
      const ra = ratingOf(a) ?? -1;
      const rb = ratingOf(b) ?? -1;
      if (rb !== ra) return rb - ra;
      return (b.year ?? 0) - (a.year ?? 0);
    }
    if (mode === "year") {
      if ((b.year ?? 0) !== (a.year ?? 0)) return (b.year ?? 0) - (a.year ?? 0);
      return (ratingOf(b) ?? -1) - (ratingOf(a) ?? -1);
    }
    if (mode === "added") {
      const aa = String((a as unknown as { added_at?: string }).added_at ?? "");
      const bb = String((b as unknown as { added_at?: string }).added_at ?? "");
      if (aa !== bb) return bb.localeCompare(aa);
      return (b.year ?? 0) - (a.year ?? 0);
    }
    return displayTitle(a, "ru").localeCompare(displayTitle(b, "ru"), "ru");
  });
  return out;
}

/** Большой кадр внутри сетки: задаёт ритм подборке, ведёт туда же, куда обычная карточка. */
export function SpreadCard({ title, lang }: { title: ApiTitle; lang: Lang }) {
  const art = resolveArtwork(title);
  const [failed, setFailed] = useState(false);
  const src = art.backdrop && !failed ? art.backdrop : art.poster;
  const name = displayTitle(title, lang);
  const rating = ratingOf(title);
  const genres = genreNamesOf(title, lang).slice(0, 2).join(", ");
  return (
    <a className="spread on-image" href={hrefFor(titleHref(title.id))} aria-label={name}>
      {src && <img className="spread__art" src={src} alt="" decoding="async" onError={() => setFailed(true)} />}
      <span className="spread__copy">
        <span className={name.length > 18 ? "spread__name is-long" : "spread__name"}>{name}</span>
        <span className="spread__meta">
          {rating ? (
            <span className="spread__score">
              <Star size={13} fill="currentColor" strokeWidth={0} aria-hidden="true" />
              {rating.toFixed(1).replace(".", ",")}
            </span>
          ) : null}
          {title.year ? <span>{title.year}</span> : null}
          {genres && <span className="spread__genres">{genres}</span>}
        </span>
      </span>
    </a>
  );
}

/** Второй разворот замыкает четвёртый ряд широкой сетки: 2 + 12 + 2 постера между кадрами. */
const TAIL_SPREAD = 17;

export default function CatalogPage({ initialKind }: { initialKind?: "movie" | "series" }) {
  const app = useApp();
  const { catalog, lang } = app;
  const kind: KindFilter = initialKind ?? "all";
  const [genre, setGenre] = useState<string | null>(null);
  const [sort, setSort] = useState<SortMode>("rating");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [tmdb, setTmdb] = useState<ApiTitle[]>([]);
  const [tmdbLoading, setTmdbLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setTmdbLoading(true);
    void loadTmdbCatalog().then((items) => {
      if (!alive) return;
      setTmdb(items);
      setTmdbLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [lang]);

  const allTitles = useMemo(() => {
    const seen = new Set<string>();
    const out: ApiTitle[] = [];
    for (const title of [...catalog, ...tmdb]) {
      if (seen.has(title.id)) continue;
      seen.add(title.id);
      out.push(title);
    }
    return out;
  }, [catalog, tmdb]);

  useEffect(() => {
    setLimit(PAGE_SIZE);
  }, [kind, genre, sort]);

  const genres = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of allTitles) {
      for (const name of genreNamesOf(t, lang)) {
        const key = normalizeGenreKey(name);
        if (!map.has(key)) map.set(key, name);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b, "ru"));
  }, [allTitles, lang]);

  const filtered = useMemo(() => {
    const byKind = kind === "all" ? allTitles : allTitles.filter((t) => t.kind === kind);
    if (!genre) return sortCatalog(byKind, sort);
    return sortCatalog(
      byKind.filter((t) => genreNamesOf(t, lang).some((g) => normalizeGenreKey(g) === genre)),
      sort,
    );
  }, [allTitles, kind, genre, sort, lang]);

  const kindCounts = useMemo(() => ({
    all: allTitles.length,
    movie: allTitles.filter((t) => t.kind === "movie").length,
    series: allTitles.filter((t) => t.kind === "series").length,
  }), [allTitles]);

  const title = kind === "movie" ? "Фильмы" : kind === "series" ? "Сериалы" : "Каталог";
  const shown = filtered.slice(0, limit);
  const rest = filtered.length - shown.length;
  const loading = (app.loading && catalog.length === 0) || (tmdbLoading && allTitles.length === 0);
  const hasSpreads = Boolean(shown[0] && resolveArtwork(shown[0]).backdrop);
  const isSpread = (t: ApiTitle, i: number) =>
    hasSpreads && (i === 0 || (i === TAIL_SPREAD && Boolean(resolveArtwork(t).backdrop)));
  const genreLabel = genre ? genres.find((g) => normalizeGenreKey(g) === genre) : undefined;
  const hasFilters = Boolean(genre) || sort !== "rating";

  const changeKind = (next: KindFilter) => {
    if (next === kind) return;
    navigate(next === "movie" ? "/films" : next === "series" ? "/series" : "/catalog");
  };

  const resetFilters = () => {
    setGenre(null);
    setSort("rating");
  };

  return (
    <div className="page catalog-page">
      <header className="catalog-head">
        <h1 className="page-title">
          {title}
          <span className="catalog-head__count" aria-live="polite" aria-label={`${filtered.length} ${plural(filtered.length, "название", "названия", "названий")}`}>
            {loading ? "" : filtered.length}
          </span>
        </h1>
        {genres.length > 0 && (
          <div className="catalog-genres" role="group" aria-label="Жанры">
            <Chip active={genre === null} onClick={() => setGenre(null)}>Все жанры</Chip>
            {genres.map((g) => {
              const key = normalizeGenreKey(g);
              return (
                <Chip key={key} active={genre === key} onClick={() => setGenre(genre === key ? null : key)}>
                  {g}
                </Chip>
              );
            })}
          </div>
        )}
      </header>

      <div className="catalog-controls">
        <div className="catalog-controls__row">
          <Segmented<KindFilter>
            ariaLabel="Тип"
            value={kind}
            onChange={changeKind}
            options={[
              { value: "all", label: <span>Все <em className="catalog-seg__count">{kindCounts.all}</em></span> },
              { value: "movie", label: <span>Фильмы <em className="catalog-seg__count">{kindCounts.movie}</em></span> },
              { value: "series", label: <span>Сериалы <em className="catalog-seg__count">{kindCounts.series}</em></span> },
            ]}
          />
          {genreLabel && (
            <button type="button" className="chip catalog-active" aria-label={`Сбросить жанр: ${genreLabel}`} onClick={() => setGenre(null)}>
              {genreLabel}
              <X size={15} aria-hidden="true" />
            </button>
          )}
          <label className="select-field catalog-sort">
            <SlidersHorizontal size={16} strokeWidth={1.6} aria-hidden="true" />
            <span className="sr-only">Сортировка</span>
            <select value={sort} onChange={(e) => setSort(e.target.value as SortMode)} aria-label="Сортировка">
              {SORTS.map((s) => (
                <option key={s.value} value={s.value}>{s.label}</option>
              ))}
            </select>
            <ChevronDown size={15} strokeWidth={1.7} aria-hidden="true" />
          </label>
        </div>
      </div>

      {loading ? (
        <div className="catalog-grid" aria-busy="true" aria-label="Загрузка каталога">
          {Array.from({ length: 12 }, (_, i) => (
            <div key={i} className="catalog-skel" style={{ "--i": i } as CSSProperties}>
              <Skeleton className="catalog-skel__poster" />
              <Skeleton className="catalog-skel__line" style={{ width: "72%" }} />
              <Skeleton className="catalog-skel__line catalog-skel__line--sm" style={{ width: "42%" }} />
            </div>
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<SlidersHorizontal size={22} strokeWidth={1.5} />}
          title={genre ? "В этом жанре пока ничего нет" : "Каталог пока пуст"}
          text={genre ? "Попробуйте выбрать другой жанр или сбросить фильтры." : "Не удалось загрузить подборки TMDB. Проверьте подключение к интернету и токен TMDB в настройках."}
          action={
            genre || hasFilters ? (
              <Button variant="soft" onClick={resetFilters}>Сбросить фильтры</Button>
            ) : (
              <Button variant="soft" onClick={() => navigate("/settings/sources")}>Настроить источники</Button>
            )
          }
        />
      ) : (
        <>
          <div className="catalog-grid">
            {shown.map((t, i) => (
              <div key={t.id} className={isSpread(t, i) ? "catalog-item catalog-item--spread" : "catalog-item"} style={{ "--i": Math.min(i, 18) } as CSSProperties}>
                {isSpread(t, i) ? <SpreadCard title={t} lang={lang} /> : <TitleCard title={t} lang={lang} />}
              </div>
            ))}
          </div>
          {rest > 0 && (
            <div className="catalog-more">
              <Button size="lg" onClick={() => setLimit((n) => n + PAGE_SIZE)}>
                Показать ещё
                <span className="catalog-more__rest">{rest}</span>
              </Button>
              <span className="catalog-more__hint">Показано {shown.length} из {filtered.length}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}

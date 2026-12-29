import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  Baby,
  Bookmark,
  CalendarDays,
  Check,
  ChevronRight,
  CircleAlert,
  Clapperboard,
  Clock,
  Eye,
  Film,
  Folder,
  Heart,
  Info,
  KeyRound,
  Lock,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Star,
  Trash2,
  X,
} from "lucide-react";
import {
  displayTitle,
  pick,
  progressRatio,
  formatRemaining,
  formatTime,
  formatRuntime,
  type ApiProgress,
  type ApiTitle,
} from "../../data";
import {
  errorText,
  fetchCalendar,
  refreshCalendar,
  type CalendarItem,
  type CalendarPayload,
  type ContinueEntry,
  type PersonalRating,
} from "../lib/api";
import { hrefFor, navigate, titleHref } from "../lib/router";
import { openSourcePicker, setPreferredSource } from "../lib/sourcePicker";
import { resolveArtwork } from "../../artworkUrls";
import { useApp } from "../state/AppContext";
import {
  Button,
  Chip,
  EmptyState,
  Poster,
  Sheet,
  Skeleton,
  Spinner,
  Switch,
  TitleCard,
} from "../components/ui";
import {
  addToCollection,
  createCollection,
  deleteCollection,
  fetchCollection,
  fetchCollections,
  findCollectionByName,
  itemsCountLabel,
  removeFromCollection,
  type CollectionInfo,
} from "../../components/collectionsApi";
import {
  KIDS_LOCK_MS,
  KIDS_MAX_ATTEMPTS,
  clearLockout,
  hashPin,
  isValidPin,
  newSalt,
  readKidsState,
  readLockout,
  samePinHash,
  writeKidsState,
  writeLockout,
  type KidsPersist,
} from "../../components/kidsPolicy";
import { cn } from "../lib/cn";

/* ── page model ───────────────────────────────────────────── */

const TABS: { key: TabKey; label: string }[] = [
  { key: "continue", label: "Продолжить" },
  { key: "watchlist", label: "Смотреть позже" },
  { key: "favorites", label: "Избранное" },
  { key: "ratings", label: "Оценки" },
  { key: "collections", label: "Коллекции" },
  { key: "calendar", label: "Календарь" },
  { key: "kids", label: "Дети" },
];

type TabKey = "continue" | "watchlist" | "favorites" | "ratings" | "collections" | "calendar" | "kids";

const TAB_SUBTITLES: Record<TabKey, string> = {
  continue: "Продолжайте смотреть, откладывайте на потом и собирайте своё",
  watchlist: "То, что вы отложили на потом. Этот список всегда под рукой.",
  favorites: "Картины, к которым хочется возвращаться.",
  ratings: "Ваши личные оценки и отмеченные просмотры — как дневник кино.",
  collections: "Подборки для особого вечера, настроения или целой истории просмотров.",
  calendar: "Ближайшие премьеры и новые серии — чтобы ничего не пропустить.",
  kids: "Спокойный просмотр только для детей — с PIN-кодом для выхода.",
};

function normalizeTab(tab: string | undefined): TabKey {
  return TABS.some((t) => t.key === tab) ? (tab as TabKey) : "continue";
}

function pluralRu(n: number, one: string, few: string, many: string): string {
  const mod100 = Math.abs(n) % 100;
  const mod10 = mod100 % 10;
  if (mod100 >= 11 && mod100 <= 14) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

function kindWord(title: ApiTitle): string {
  return title.kind === "series" ? "Сериал" : "Фильм";
}

/* ── date helpers (local calendar days, never UTC-shifted) ── */

const RU_DAY_MONTH = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long" });
const RU_WEEKDAY = new Intl.DateTimeFormat("ru-RU", { weekday: "long" });

function toIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function parseIsoDay(value: string | null | undefined): Date | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  return date;
}

function calendarDateKey(item: CalendarItem): string {
  const raw = item.air_date || item.air_date_iso || "";
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw);
  return match ? match[1] : "";
}

function calendarDayLabel(key: string, todayKey: string): string {
  const date = parseIsoDay(key);
  if (!date) return "Дата уточняется";
  const dayMonth = RU_DAY_MONTH.format(date);
  if (key === todayKey) return `Сегодня, ${dayMonth}`;
  const today = parseIsoDay(todayKey);
  if (today && key === toIsoDate(addDays(today, 1))) return `Завтра, ${dayMonth}`;
  const weekday = RU_WEEKDAY.format(date);
  return `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)}, ${dayMonth}`;
}

function formatUpdated(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const options: Intl.DateTimeFormatOptions = { day: "numeric", month: "long" };
  if (date.getFullYear() !== new Date().getFullYear()) options.year = "numeric";
  return new Intl.DateTimeFormat("ru-RU", options).format(date);
}

function getCalendarRange(daysAhead: number): { from: string; to: string; today: string } {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return { today: toIsoDate(start), from: toIsoDate(start), to: toIsoDate(addDays(start, daysAhead)) };
}

/* ── page ─────────────────────────────────────────────────── */

export default function MyPage({ tab }: { tab?: string }) {
  const app = useApp();
  const active = normalizeTab(tab);
  const [collectionsCount, setCollectionsCount] = useState<number | null>(null);

  const counts: Partial<Record<TabKey, number | null>> = {
    continue: app.continueList.length,
    watchlist: app.watchlistIds.size,
    favorites: app.favorites.size,
    ratings: Object.values(app.ratings).filter((r) => r.rating != null || r.watched).length,
    collections: collectionsCount,
  };

  return (
    <div className="page my-page">
      <header className="my-head">
        <p className="eyebrow">Личное</p>
        <h1 className="page-title my-title">Моё</h1>
        <p className="my-sub">{TAB_SUBTITLES[active]}</p>
      </header>

      <div className="scroll-row my-tabs" role="tablist" aria-label="Разделы личного">
        {TABS.map((item) => {
          const isActive = item.key === active;
          const count = counts[item.key];
          return (
            <Chip
              key={item.key}
              id={`my-tab-${item.key}`}
              className="my-tab"
              active={isActive}
              role="tab"
              aria-selected={isActive}
              aria-controls={`my-panel-${item.key}`}
              onClick={() => navigate(`/mine?tab=${item.key}`, { replace: true })}
            >
              <span>{item.label}</span>
              {count != null && (
                <span className="my-tab__count" aria-label={`${count} в разделе`}>
                  {count}
                </span>
              )}
            </Chip>
          );
        })}
      </div>

      <section
        className="my-panel"
        id={`my-panel-${active}`}
        role="tabpanel"
        aria-labelledby={`my-tab-${active}`}
      >
        {active === "continue" && <ContinueTab />}
        {active === "watchlist" && <WatchlistTab />}
        {active === "favorites" && <FavoritesTab />}
        {active === "ratings" && <RatingsTab />}
        {active === "collections" && <CollectionsTab onCountChange={setCollectionsCount} />}
        {active === "calendar" && <CalendarTab />}
        {active === "kids" && <KidsTab />}
      </section>
    </div>
  );
}

/* ── 1. Continue watching ─────────────────────────────────── */

function ContinueTab() {
  const app = useApp();
  const [refreshing, setRefreshing] = useState(false);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await app.refreshContinue();
    } catch (e) {
      app.toast(errorText(e, "Не удалось обновить список"));
    } finally {
      setRefreshing(false);
    }
  };

  if (app.continueList.length === 0) {
    return (
      <div className="my-empty-frame">
        <EmptyState
          icon={<Clapperboard size={26} strokeWidth={1.4} />}
          title="Вы ещё ничего не смотрели"
          text="Начните с любой картины из каталога — KADR запомнит серию и место, на котором вы остановились."
          action={
            <a className="btn btn--primary" href="#/catalog">
              Открыть каталог
            </a>
          }
        />
      </div>
    );
  }

  return (
    <>
      <div className="my-toolbar">
        <p className="my-toolbar__note">Можно продолжить с того же места.</p>
        <Button
          variant="ghost"
          size="sm"
          className="my-tool-btn"
          onClick={() => void handleRefresh()}
          disabled={refreshing}
        >
          <RefreshCw size={15} className={cn(refreshing && "is-spinning")} aria-hidden="true" />
          {refreshing ? "Обновляем…" : "Обновить"}
        </Button>
      </div>
      <div className="my-continue-grid">
        {app.continueList.map((entry, index) => (
          <ContinueCard
            key={`${entry.progress.title_id || entry.title.id}-${entry.progress.episode_id ?? ""}-${entry.progress.season ?? ""}-${entry.progress.episode ?? ""}-${index}`}
            entry={entry}
          />
        ))}
      </div>
    </>
  );
}

function ContinueCard({ entry }: { entry: ContinueEntry }) {
  const app = useApp();
  const { lang } = app;
  const progress: ApiProgress = entry.progress;
  const titleId = entry.title?.id || progress.title_id;
  const title = app.catalogById.get(titleId) ?? entry.title;
  if (!title) return null;

  const name = displayTitle(title, lang);
  const href = hrefFor(titleHref(titleId));
  const hasEpisode = progress.season != null && progress.episode != null;
  const episodeCode = hasEpisode ? `S${progress.season ?? 1} E${progress.episode}` : "";
  const ratio = progressRatio(progress);
  const percent = Math.round(ratio * 100);
  const hasDuration = Number.isFinite(progress.duration_secs) && progress.duration_secs > 0;
  const remaining = hasDuration ? Math.max(0, progress.duration_secs - Math.max(0, progress.position_secs)) : 0;

  const handlePlay = () => {
    // «Продолжить» из «Моё» — тоже через шит выбора источника (один тап по приоритетному — старт).
    const series = title.kind === "series";
    setPreferredSource(titleId, null);
    openSourcePicker({
      titleId,
      title: name,
      apiTitle: title,
      originalTitle: title.original_title || undefined,
      year: title.year ? String(title.year) : undefined,
      series,
      episode: series ? { season: progress.season ?? 1, episode: progress.episode ?? 1 } : undefined,
      position: progress.position_secs,
      poster: resolveArtwork(title).poster,
    });
  };

  return (
    <article className="my-continue-card">
      <a className="my-continue__poster" href={href} tabIndex={-1} aria-hidden="true">
        <Poster title={title} lang={lang} />
      </a>
      <div className="my-continue__body">
        <div className="my-continue__kicker">
          {hasEpisode && <span className="my-continue__ep">{episodeCode}</span>}
          <span>{kindWord(title)}</span>
          {title.year ? <span>· {title.year}</span> : null}
        </div>
        <h3 className="my-continue__name">
          <a href={href}>{name}</a>
        </h3>

        <div className="my-continue__progress">
          <div className="my-progress__row">
            <span>
              <strong className="my-progress__pct">{percent}%</strong> просмотрено
            </span>
            <span>{hasDuration ? formatRemaining(remaining, lang) : "Длительность неизвестна"}</span>
          </div>
          <div
            className="my-progress__track"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label={`Просмотрено ${percent}%`}
          >
            <span className="my-progress__fill" style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />
          </div>
          {hasDuration && (
            <div className="my-progress__times" aria-hidden="true">
              <span>{formatTime(Math.max(0, progress.position_secs))}</span>
              <span>{formatTime(progress.duration_secs)}</span>
            </div>
          )}
        </div>

        <div className="my-continue__actions">
          <Button variant="primary" className="my-continue__play" onClick={handlePlay}>
            <Play size={15} fill="currentColor" strokeWidth={0} aria-hidden="true" />
            Продолжить
          </Button>
          <a className="my-continue__details" href={href}>
            Подробнее
            <ChevronRight size={15} aria-hidden="true" />
          </a>
        </div>
      </div>
    </article>
  );
}

/* ── 2–3. Watchlist & favorites ───────────────────────────── */

function WatchlistTab() {
  const app = useApp();
  const titles = useMemo(
    () =>
      Array.from(app.watchlistIds)
        .map((id) => app.catalogById.get(id))
        .filter((title): title is ApiTitle => Boolean(title)),
    [app.watchlistIds, app.catalogById],
  );

  if (titles.length === 0) {
    return (
      <div className="my-empty-frame">
        <EmptyState
          icon={<Bookmark size={25} strokeWidth={1.4} />}
          title="Список пуст"
          text="Отмечайте фильмы и сериалы закладкой — они появятся здесь и дождутся своего вечера."
          action={
            <a className="btn btn--primary" href="#/catalog">
              Открыть каталог
            </a>
          }
        />
      </div>
    );
  }

  return (
    <div className="my-grid">
      {titles.map((title) => {
        const name = displayTitle(title, app.lang);
        return (
          <div className="my-shelf-card" key={title.id}>
            <TitleCard title={title} lang={app.lang} />
            <button
              type="button"
              className="my-remove"
              aria-label={`Убрать «${name}» из списка «Смотреть позже»`}
              title="Убрать из списка"
              onClick={() => {
                void app.toggleWatchlist(title.id);
              }}
            >
              <Bookmark size={17} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function FavoritesTab() {
  const app = useApp();
  const titles = useMemo(
    () =>
      Array.from(app.favorites)
        .map((id) => app.catalogById.get(id))
        .filter((title): title is ApiTitle => Boolean(title)),
    [app.favorites, app.catalogById],
  );

  if (titles.length === 0) {
    return (
      <div className="my-empty-frame">
        <EmptyState
          icon={<Heart size={25} strokeWidth={1.4} />}
          title="В избранном пока пусто"
          text="Нажмите на сердце на странице фильма — он появится здесь и будет всегда под рукой."
          action={
            <a className="btn btn--primary" href="#/catalog">
              Открыть каталог
            </a>
          }
        />
      </div>
    );
  }

  return (
    <div className="my-grid">
      {titles.map((title) => {
        const name = displayTitle(title, app.lang);
        return (
          <div className="my-shelf-card" key={title.id}>
            <TitleCard title={title} lang={app.lang} />
            <button
              type="button"
              className="my-remove my-remove--fav"
              aria-label={`Убрать «${name}» из избранного`}
              title="Убрать из избранного"
              onClick={() => {
                void app.toggleFavorite(title.id);
              }}
            >
              <Heart size={17} fill="currentColor" strokeWidth={0} aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/* ── 4. Ratings — a personal film diary ───────────────────── */

const SCORES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

function RatingsTab() {
  const app = useApp();
  const { lang, ratings, catalogById, rateTitle } = app;
  const [editId, setEditId] = useState<string | null>(null);
  const [sheetBusy, setSheetBusy] = useState(false);
  const [watchedBusyId, setWatchedBusyId] = useState<string | null>(null);
  const sheetBusyRef = useRef(false);
  sheetBusyRef.current = sheetBusy;

  const entries = useMemo(
    () =>
      Object.values(ratings)
        .filter((r) => r.rating != null || r.watched)
        .sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || "")),
    [ratings],
  );

  const rows = useMemo(
    () =>
      entries
        .map((rating) => ({ rating, title: catalogById.get(rating.title_id) }))
        .filter((row): row is { rating: PersonalRating; title: ApiTitle } => Boolean(row.title)),
    [entries, catalogById],
  );

  const editEntry = editId ? rows.find((row) => row.rating.title_id === editId) ?? null : null;
  const currentScore = editEntry?.rating.rating ?? null;

  const handleCloseSheet = useCallback(() => {
    if (!sheetBusyRef.current) setEditId(null);
  }, []);

  const submitRating = async (value: number | null) => {
    if (!editEntry || sheetBusy) return;
    const titleId = editEntry.rating.title_id;
    setSheetBusy(true);
    try {
      await rateTitle(titleId, { rating: value });
      setEditId(null);
    } finally {
      setSheetBusy(false);
    }
  };

  const toggleWatched = async (entry: PersonalRating) => {
    if (watchedBusyId) return;
    setWatchedBusyId(entry.title_id);
    try {
      await rateTitle(entry.title_id, { watched: !entry.watched });
    } finally {
      setWatchedBusyId(null);
    }
  };

  if (rows.length === 0) {
    return (
      <div className="my-empty-frame">
        <EmptyState
          icon={<Star size={25} strokeWidth={1.4} />}
          title="Вы ещё не оценивали фильмы"
          text="Ставьте оценки от 1 до 10 и отмечайте просмотренное — здесь появится ваш личный дневник кино."
          action={
            <a className="btn btn--primary" href="#/catalog">
              Открыть каталог
            </a>
          }
        />
      </div>
    );
  }

  return (
    <>
      <div className="my-toolbar">
        <p className="my-toolbar__note">Личный дневник: оценки и отметки о просмотре.</p>
      </div>

      <div className="my-rating-list">
        {rows.map(({ rating, title }) => {
          const name = displayTitle(title, lang);
          const href = hrefFor(titleHref(title.id));
          const meta = [title.year ? String(title.year) : "", kindWord(title)].filter(Boolean).join(" · ");
          const isWatchedBusy = watchedBusyId === rating.title_id;
          return (
            <article className="my-rating-row" key={rating.title_id}>
              <a className="my-rating-poster" href={href} tabIndex={-1} aria-hidden="true">
                <Poster title={title} lang={lang} />
              </a>
              <div className="my-rating-body">
                <div className="my-rating-top">
                  <div className="my-rating-info">
                    <h3 className="my-rating-name">
                      <a href={href}>{name}</a>
                    </h3>
                    <div className="my-rating-meta">
                      <span>{meta}</span>
                      {rating.watched && (
                        <span className="my-badge my-badge--done">
                          <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                          Просмотрено
                        </span>
                      )}
                    </div>
                  </div>
                  {rating.rating != null ? (
                    <div className="my-rating-score" aria-label={`Ваша оценка: ${rating.rating} из 10`}>
                      <span className="my-rating-score__num serif" aria-hidden="true">
                        {rating.rating}
                      </span>
                      <span className="my-rating-score__den" aria-hidden="true">
                        /10
                      </span>
                    </div>
                  ) : (
                    <span className="my-rating-score-empty">Без оценки</span>
                  )}
                </div>

                <div className="my-rating-actions">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={rating.rating != null ? `Изменить оценку: ${name}` : `Оценить: ${name}`}
                    onClick={() => setEditId(rating.title_id)}
                  >
                    {rating.rating != null ? (
                      <Pencil size={14} aria-hidden="true" />
                    ) : (
                      <Star size={14} aria-hidden="true" />
                    )}
                    {rating.rating != null ? "Изменить оценку" : "Оценить"}
                  </Button>
                  <Button
                    variant={rating.watched ? "soft" : "ghost"}
                    size="sm"
                    className={cn("my-watched-btn", rating.watched && "is-on")}
                    aria-pressed={rating.watched}
                    aria-label={rating.watched ? `Снять отметку о просмотре: ${name}` : `Отметить просмотр: ${name}`}
                    disabled={isWatchedBusy}
                    onClick={() => {
                      void toggleWatched(rating);
                    }}
                  >
                    {rating.watched ? (
                      <Check size={15} aria-hidden="true" />
                    ) : (
                      <Eye size={15} aria-hidden="true" />
                    )}
                    {rating.watched ? "Снять отметку" : "Отметить просмотр"}
                  </Button>
                </div>
              </div>
            </article>
          );
        })}
      </div>

      <Sheet open={Boolean(editEntry)} onClose={handleCloseSheet} title="Ваша оценка">
        {editEntry && (
          <div className="my-form">
            <div className="my-rate-film">
              <div className="my-rate-film__poster">
                <Poster title={editEntry.title} lang={lang} />
              </div>
              <div className="my-rate-film__copy">
                <div className="my-rate-film__name serif">{displayTitle(editEntry.title, lang)}</div>
                <div className="my-rate-film__meta">
                  {currentScore != null ? `Сейчас: ${currentScore} из 10` : "Оценка ещё не выставлена"}
                  {editEntry.rating.watched ? " · Просмотрено" : ""}
                </div>
              </div>
            </div>

            <div>
              <div className="my-score-grid" role="group" aria-label="Выберите оценку от 1 до 10">
                {SCORES.map((score) => (
                  <button
                    key={score}
                    type="button"
                    className={cn("my-score-btn", currentScore === score && "is-active")}
                    aria-pressed={currentScore === score}
                    aria-label={`${score} из 10`}
                    disabled={sheetBusy}
                    onClick={() => {
                      void submitRating(score);
                    }}
                  >
                    {score}
                  </button>
                ))}
              </div>
              <div className="my-score-legend" aria-hidden="true">
                <span>1 — не моё</span>
                <span>10 — шедевр</span>
              </div>
              {currentScore != null && (
                <p className="my-form__hint my-score-note">Убрать оценку — значит снять и отметку о просмотре.</p>
              )}
            </div>

            <div className="my-sheet-actions">
              <Button variant="ghost" onClick={handleCloseSheet} disabled={sheetBusy}>
                Отмена
              </Button>
              {currentScore != null && (
                <Button
                  variant="danger"
                  onClick={() => {
                    void submitRating(null);
                  }}
                  disabled={sheetBusy}
                >
                  {sheetBusy ? <Spinner className="my-btn-spinner" /> : <Trash2 size={15} aria-hidden="true" />}
                  Убрать оценку
                </Button>
              )}
            </div>
          </div>
        )}
      </Sheet>
    </>
  );
}

/* ── 5. Collections ───────────────────────────────────────── */

function CollectionsTab({ onCountChange }: { onCountChange: (count: number) => void }) {
  const app = useApp();
  const { lang, catalog, ru, toast } = app;

  const [collections, setCollections] = useState<CollectionInfo[]>([]);
  const [loading, setLoading] = useState(true);

  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createDescription, setCreateDescription] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const creatingRef = useRef(false);
  creatingRef.current = creating;
  const nameInputRef = useRef<HTMLInputElement>(null);

  const [deleteTarget, setDeleteTarget] = useState<CollectionInfo | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  deletingRef.current = deleting;

  const [openCollectionId, setOpenCollectionId] = useState<number | null>(null);
  const [detail, setDetail] = useState<{ collection: CollectionInfo; items: ApiTitle[]; missing_ids: string[] } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailSeq = useRef(0);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [addingId, setAddingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const pickerInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetchCollections()
      .then((list) => {
        if (alive) setCollections(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (alive) setCollections([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!loading) onCountChange(collections.length);
  }, [loading, collections.length, onCountChange]);

  useEffect(() => {
    if (!createOpen) return;
    const timer = window.setTimeout(() => nameInputRef.current?.focus(), 90);
    return () => window.clearTimeout(timer);
  }, [createOpen]);

  useEffect(() => {
    if (!pickerOpen) return;
    const timer = window.setTimeout(() => pickerInputRef.current?.focus(), 60);
    return () => window.clearTimeout(timer);
  }, [pickerOpen]);

  const closeCreateSheet = useCallback(() => {
    if (!creatingRef.current) setCreateOpen(false);
  }, []);

  const closeDeleteSheet = useCallback(() => {
    if (!deletingRef.current) setDeleteTarget(null);
  }, []);

  const openCreateSheet = () => {
    setCreateName("");
    setCreateDescription("");
    setCreateError("");
    setCreateOpen(true);
  };

  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (creating) return;
    const trimmed = createName.trim();
    if (!trimmed) {
      setCreateError("Введите название коллекции.");
      nameInputRef.current?.focus();
      return;
    }
    const clash = findCollectionByName(collections, trimmed);
    if (clash) {
      setCreateError(`Коллекция «${clash.name}» уже есть — выберите другое название.`);
      nameInputRef.current?.focus();
      return;
    }
    setCreating(true);
    setCreateError("");
    try {
      const created = await createCollection(trimmed, createDescription.trim() || undefined);
      setCollections((prev) => [...prev, created]);
      setCreateOpen(false);
      setCreateName("");
      setCreateDescription("");
      toast("Коллекция создана");
    } catch (err) {
      const message = errorText(err, "Не удалось создать коллекцию");
      setCreateError(message);
      toast(message);
    } finally {
      setCreating(false);
    }
  };

  const loadDetail = useCallback(async (id: number) => {
    const requestId = ++detailSeq.current;
    setDetailLoading(true);
    setDetailError(null);
    try {
      const res = await fetchCollection(id);
      if (detailSeq.current !== requestId) return;
      setDetail(res);
      setCollections((prev) => prev.map((c) => (c.id === res.collection.id ? res.collection : c)));
    } catch (e) {
      if (detailSeq.current !== requestId) return;
      setDetail(null);
      setDetailError(errorText(e, "Не удалось открыть коллекцию"));
    } finally {
      if (detailSeq.current === requestId) setDetailLoading(false);
    }
  }, []);

  const openCollection = (id: number) => {
    setOpenCollectionId(id);
    setDetail(null);
    setDetailError(null);
    setPickerOpen(false);
    setPickerQuery("");
    void loadDetail(id);
  };

  const closeDetail = useCallback(() => {
    detailSeq.current += 1;
    setOpenCollectionId(null);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(false);
    setPickerOpen(false);
    setPickerQuery("");
  }, []);

  const handleDeleteConfirm = async () => {
    if (!deleteTarget || deleting) return;
    const target = deleteTarget;
    setDeleting(true);
    try {
      await deleteCollection(target.id);
      setCollections((prev) => prev.filter((c) => c.id !== target.id));
      if (openCollectionId === target.id) closeDetail();
      setDeleteTarget(null);
      toast("Коллекция удалена");
    } catch (err) {
      toast(errorText(err, "Не удалось удалить коллекцию"));
    } finally {
      setDeleting(false);
    }
  };

  const existingIds = useMemo(() => new Set((detail?.items ?? []).map((t) => t.id)), [detail?.items]);

  const pickerResults = useMemo(() => {
    if (!detail) return [];
    const q = pickerQuery.trim().toLowerCase();
    const available = catalog.filter((t) => !existingIds.has(t.id));
    const matched = q
      ? available.filter((t) => `${displayTitle(t, lang)} ${t.original_title ?? ""}`.toLowerCase().includes(q))
      : available;
    return matched
      .slice()
      .sort((a, b) => displayTitle(a, lang).localeCompare(displayTitle(b, lang), "ru"))
      .slice(0, 20);
  }, [catalog, detail, existingIds, lang, pickerQuery]);

  const handleAdd = async (title: ApiTitle) => {
    if (!detail || addingId !== null) return;
    const collectionId = detail.collection.id;
    setAddingId(title.id);
    try {
      const res = await addToCollection(collectionId, title.id);
      setCollections((prev) => prev.map((c) => (c.id === res.collection.id ? res.collection : c)));
      if (res.added) {
        setDetail((prev) =>
          prev && prev.collection.id === collectionId
            ? { ...prev, collection: res.collection, items: [...prev.items, title] }
            : prev,
        );
        toast("Фильм добавлен в коллекцию");
      } else {
        toast("Этот фильм уже в коллекции");
      }
    } catch (err) {
      toast(errorText(err, "Не удалось добавить фильм в коллекцию"));
    } finally {
      setAddingId(null);
    }
  };

  const handleRemove = async (title: ApiTitle) => {
    if (!detail || removingId !== null) return;
    const collectionId = detail.collection.id;
    setRemovingId(title.id);
    try {
      await removeFromCollection(collectionId, title.id);
      setDetail((prev) => {
        if (!prev || prev.collection.id !== collectionId) return prev;
        return {
          ...prev,
          collection: {
            ...prev.collection,
            count: Math.max(0, prev.collection.count - 1),
            title_ids: prev.collection.title_ids.filter((id) => id !== title.id),
          },
          items: prev.items.filter((t) => t.id !== title.id),
        };
      });
      setCollections((prev) =>
        prev.map((c) =>
          c.id === collectionId
            ? {
                ...c,
                count: Math.max(0, c.count - 1),
                title_ids: c.title_ids.filter((id) => id !== title.id),
              }
            : c,
        ),
      );
      toast("Фильм убран из коллекции");
    } catch (err) {
      toast(errorText(err, "Не удалось убрать фильм из коллекции"));
    } finally {
      setRemovingId(null);
    }
  };

  let content: ReactNode;

  if (openCollectionId !== null) {
    const updatedLabel = detail ? formatUpdated(detail.collection.updated_at) : "";
    content = (
      <div className="my-coll-detail">
        <div className="my-coll-detail__bar">
          <button type="button" className="my-back" onClick={closeDetail}>
            <ArrowLeft size={16} strokeWidth={1.7} aria-hidden="true" />
            Все коллекции
          </button>
        </div>

        {!detail && detailLoading && (
          <div className="my-coll-detail__skeleton" role="status">
            <span className="sr-only">Загружаем коллекцию…</span>
            <Skeleton className="my-skel-line my-skel-line--xs" />
            <Skeleton className="my-skel-line my-skel-line--title" />
            <Skeleton className="my-skel-line my-skel-line--md" />
            <div className="my-grid my-grid--detail" aria-hidden="true">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="my-skel-poster" />
              ))}
            </div>
          </div>
        )}

        {!detail && !detailLoading && detailError && (
          <div className="my-info-card">
            <span className="my-info-card__icon" aria-hidden="true">
              <CircleAlert size={22} strokeWidth={1.5} />
            </span>
            <div className="my-info-card__body">
              <h2 className="my-info-card__title">Не удалось открыть коллекцию</h2>
              <p className="my-info-card__text">{detailError}</p>
              <div className="my-info-card__actions">
                <Button
                  variant="primary"
                  size="sm"
                  className="my-tool-btn"
                  onClick={() => void loadDetail(openCollectionId)}
                >
                  <RefreshCw size={15} aria-hidden="true" />
                  Попробовать снова
                </Button>
                <Button variant="ghost" size="sm" className="my-tool-btn" onClick={closeDetail}>
                  К списку
                </Button>
              </div>
            </div>
          </div>
        )}

        {detail && (
          <>
            <header className="my-coll-hero">
              <div className="my-coll-hero__copy">
                <p className="eyebrow">Коллекция</p>
                <h2 className="my-coll-hero__title">{detail.collection.name}</h2>
                {detail.collection.description && (
                  <p className="my-coll-hero__desc">{detail.collection.description}</p>
                )}
                <p className="my-coll-hero__meta">
                  <span className="my-coll-hero__count">
                    <Film size={14} strokeWidth={1.7} aria-hidden="true" />
                    {itemsCountLabel(detail.items.length, ru)}
                  </span>
                  {updatedLabel && (
                    <>
                      <span className="my-coll-hero__dot" aria-hidden="true">
                        ·
                      </span>
                      <span>Обновлена {updatedLabel}</span>
                    </>
                  )}
                  {detail.missing_ids.length > 0 && (
                    <>
                      <span className="my-coll-hero__dot" aria-hidden="true">
                        ·
                      </span>
                      <span>{detail.missing_ids.length} нет в каталоге</span>
                    </>
                  )}
                </p>
              </div>
              <div className="my-coll-hero__actions">
                <Button
                  variant="primary"
                  onClick={() => {
                    setPickerOpen(!pickerOpen);
                    setPickerQuery("");
                  }}
                  aria-expanded={pickerOpen}
                  aria-controls="my-coll-picker"
                >
                  <Plus size={16} aria-hidden="true" />
                  Добавить фильм
                </Button>
                <Button variant="ghost" onClick={() => setDeleteTarget(detail.collection)}>
                  <Trash2 size={16} aria-hidden="true" />
                  Удалить
                </Button>
              </div>
            </header>

            {pickerOpen && (
              <section className="my-picker" id="my-coll-picker" aria-label="Добавить фильм в коллекцию">
                <div className="my-picker__top">
                  <div>
                    <h3 className="my-picker__title serif">Добавить из каталога</h3>
                    <p className="my-picker__hint">Найдите фильм или сериал по названию.</p>
                  </div>
                  <button
                    type="button"
                    className="my-icon-btn"
                    aria-label="Закрыть добавление фильмов"
                    onClick={() => {
                      setPickerOpen(false);
                      setPickerQuery("");
                    }}
                  >
                    <X size={18} strokeWidth={1.7} aria-hidden="true" />
                  </button>
                </div>
                <div className="my-picker__search">
                  <Search size={16} strokeWidth={1.7} aria-hidden="true" />
                  <input
                    ref={pickerInputRef}
                    id="my-picker-search"
                    type="search"
                    className="my-picker__input"
                    placeholder="Название фильма или сериала"
                    aria-label="Поиск по каталогу"
                    value={pickerQuery}
                    onChange={(e) => setPickerQuery(e.target.value)}
                    autoComplete="off"
                  />
                </div>
                {pickerResults.length > 0 ? (
                  <ul className="my-picker__list">
                    {pickerResults.map((title) => {
                      const name = displayTitle(title, lang);
                      const meta = [title.year ? String(title.year) : "", kindWord(title)].filter(Boolean).join(" · ");
                      return (
                        <li key={title.id}>
                          <button
                            type="button"
                            className="my-picker__item"
                            onClick={() => void handleAdd(title)}
                            disabled={addingId !== null}
                          >
                            <span className="my-picker__item-main">
                              <span className="my-picker__item-name">{name}</span>
                              <span className="my-picker__item-meta">{meta}</span>
                            </span>
                            <span className="my-picker__item-icon" aria-hidden="true">
                              {addingId === title.id ? (
                                <Spinner className="my-btn-spinner" />
                              ) : (
                                <Plus size={16} strokeWidth={1.8} />
                              )}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="my-picker__empty">
                    {catalog.length === 0
                      ? "В каталоге пока нет фильмов для добавления."
                      : pickerQuery.trim()
                        ? "Ничего не найдено. Попробуйте другое название."
                        : "Все фильмы из каталога уже в этой коллекции."}
                  </p>
                )}
              </section>
            )}

            {detail.items.length > 0 ? (
              <div className="my-grid my-grid--detail">
                {detail.items.map((title) => {
                  const name = displayTitle(title, lang);
                  const isRemoving = removingId === title.id;
                  return (
                    <div className="my-shelf-card" key={title.id}>
                      <TitleCard title={title} lang={lang} />
                      <button
                        type="button"
                        className="my-remove"
                        aria-label={`Убрать «${name}» из коллекции`}
                        title="Убрать из коллекции"
                        disabled={isRemoving}
                        onClick={() => void handleRemove(title)}
                      >
                        {isRemoving ? (
                          <Spinner className="my-btn-spinner" />
                        ) : (
                          <X size={17} strokeWidth={1.8} aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="my-empty-frame">
                <EmptyState
                  icon={<Folder size={26} strokeWidth={1.4} />}
                  title="В коллекции пока пусто"
                  text="Добавьте фильмы или сериалы из каталога — они появятся здесь."
                  action={
                    <Button
                      variant="primary"
                      onClick={() => {
                        setPickerQuery("");
                        setPickerOpen(true);
                      }}
                    >
                      <Plus size={16} aria-hidden="true" />
                      Добавить фильм
                    </Button>
                  }
                />
              </div>
            )}
          </>
        )}
      </div>
    );
  } else if (loading) {
    content = (
      <>
        <span className="sr-only" role="status">
          Загружаем коллекции…
        </span>
        <div className="my-coll-grid" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <div className="my-coll-card my-coll-skel" key={i}>
              <Skeleton className="my-skel-line my-skel-line--xs" />
              <Skeleton className="my-skel-line my-skel-line--title" />
              <Skeleton className="my-skel-line my-skel-line--md" />
              <Skeleton className="my-skel-line my-skel-line--sm" />
            </div>
          ))}
        </div>
      </>
    );
  } else if (collections.length === 0) {
    content = (
      <div className="my-empty-frame">
        <EmptyState
          icon={<Folder size={26} strokeWidth={1.4} />}
          title="Коллекций пока нет"
          text="Собирайте подборки для вечера, пересмотров или целой истории — создайте первую коллекцию прямо здесь."
          action={
            <Button variant="primary" onClick={openCreateSheet}>
              <Plus size={16} aria-hidden="true" />
              Создать коллекцию
            </Button>
          }
        />
      </div>
    );
  } else {
    content = (
      <>
        <div className="my-toolbar">
          <p className="my-toolbar__note">Собирайте фильмы в подборки по настроению или случаю.</p>
          <Button variant="primary" size="sm" className="my-tool-btn" onClick={openCreateSheet}>
            <Plus size={16} aria-hidden="true" />
            Создать коллекцию
          </Button>
        </div>
        <div className="my-coll-grid">
          {collections.map((collection, index) => {
            const updatedLabel = formatUpdated(collection.updated_at);
            const count = collection.count ?? collection.title_ids?.length ?? 0;
            return (
              <article className="my-coll-card" key={collection.id}>
                <button type="button" className="my-coll-open" onClick={() => openCollection(collection.id)}>
                  <span className="my-coll-index mono" aria-hidden="true">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <span className="my-coll-name serif">{collection.name}</span>
                  {collection.description && <span className="my-coll-desc clamp-2">{collection.description}</span>}
                  <span className="my-coll-foot">
                    <span className="my-coll-meta">
                      <span className="my-coll-count">
                        <Film size={14} strokeWidth={1.7} aria-hidden="true" />
                        {itemsCountLabel(count, ru)}
                      </span>
                      {updatedLabel && <span className="my-coll-date">обновлена {updatedLabel}</span>}
                    </span>
                    <span className="my-coll-cta" aria-hidden="true">
                      Открыть
                      <ChevronRight size={15} strokeWidth={1.7} />
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="my-coll-del"
                  aria-label={`Удалить коллекцию «${collection.name}»`}
                  title="Удалить коллекцию"
                  onClick={() => setDeleteTarget(collection)}
                >
                  <Trash2 size={17} strokeWidth={1.6} aria-hidden="true" />
                </button>
              </article>
            );
          })}
        </div>
      </>
    );
  }

  return (
    <>
      {content}

      <Sheet open={createOpen} onClose={closeCreateSheet} title="Новая коллекция">
        <form className="my-form" onSubmit={handleCreate} noValidate>
          <div className="my-field">
            <label className="my-field__label" htmlFor="my-coll-name">
              Название
            </label>
            <input
              ref={nameInputRef}
              id="my-coll-name"
              className="field"
              type="text"
              value={createName}
              onChange={(e) => {
                setCreateName(e.target.value);
                if (createError) setCreateError("");
              }}
              placeholder="Например, «Тихие вечера»"
              maxLength={80}
              autoComplete="off"
              required
              aria-invalid={createError ? true : undefined}
              aria-describedby={createError ? "my-coll-error" : undefined}
            />
          </div>
          <div className="my-field">
            <label className="my-field__label" htmlFor="my-coll-desc">
              Описание <span className="my-field__optional">необязательно</span>
            </label>
            <textarea
              id="my-coll-desc"
              className="field"
              value={createDescription}
              onChange={(e) => setCreateDescription(e.target.value)}
              placeholder="Пара слов о настроении или поводе для этой подборки"
              maxLength={500}
              rows={4}
            />
            <span className="my-field__counter">{createDescription.length} / 500</span>
          </div>
          {createError && (
            <p className="my-form-error" id="my-coll-error" role="alert">
              <CircleAlert size={16} strokeWidth={1.7} aria-hidden="true" />
              <span>{createError}</span>
            </p>
          )}
          <div className="my-sheet-actions">
            <Button variant="ghost" onClick={closeCreateSheet} disabled={creating}>
              Отмена
            </Button>
            <Button type="submit" variant="primary" disabled={creating}>
              {creating ? (
                <>
                  <Spinner className="my-btn-spinner" />
                  Создаём…
                </>
              ) : (
                <>
                  <Plus size={16} aria-hidden="true" />
                  Создать
                </>
              )}
            </Button>
          </div>
        </form>
      </Sheet>

      <Sheet open={deleteTarget !== null} onClose={closeDeleteSheet} title="Удалить коллекцию?">
        <div className="my-form">
          <p className="my-confirm-text">
            Коллекция «{deleteTarget?.name}» и все отметки о фильмах в ней будут удалены. Фильмы останутся в каталоге.
          </p>
          <div className="my-sheet-actions">
            <Button variant="ghost" onClick={closeDeleteSheet} disabled={deleting}>
              Отмена
            </Button>
            <Button variant="danger" onClick={() => void handleDeleteConfirm()} disabled={deleting}>
              {deleting ? <Spinner className="my-btn-spinner" /> : <Trash2 size={15} aria-hidden="true" />}
              {deleting ? "Удаляем…" : "Удалить"}
            </Button>
          </div>
        </div>
      </Sheet>
    </>
  );
}

/* ── 6. Calendar ──────────────────────────────────────────── */

const CALENDAR_RANGES: { value: number; label: string }[] = [
  { value: 7, label: "7 дней" },
  { value: 14, label: "14 дней" },
  { value: 30, label: "30 дней" },
  { value: 60, label: "60 дней" },
];

function CalendarTab() {
  const app = useApp();
  const [daysAhead, setDaysAhead] = useState(14);
  const [payload, setPayload] = useState<CalendarPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);
  const daysAheadRef = useRef(daysAhead);
  daysAheadRef.current = daysAhead;

  const load = useCallback(
    async (silent = false, days = daysAhead) => {
      const requestId = ++requestSeq.current;
      if (!silent) setLoading(true);
      setError(null);
      const range = getCalendarRange(days);
      try {
        const res = await fetchCalendar(range.from, range.to, range.today);
        if (requestSeq.current !== requestId) return;
        setPayload(res);
      } catch (e) {
        if (requestSeq.current !== requestId) return;
        setPayload(null);
        setError(errorText(e, "Не удалось загрузить календарь"));
      } finally {
        if (requestSeq.current === requestId) setLoading(false);
      }
    },
    [daysAhead],
  );

  useEffect(() => {
    void load(false);
    return () => {
      requestSeq.current += 1;
    };
  }, [load]);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const res = await refreshCalendar();
      if (res && res.ok !== false && res.available !== false) app.toast("Календарь обновлён");
    } catch (e) {
      app.toast(errorText(e, "Не удалось обновить календарь"));
    }
    try {
      await load(true, daysAheadRef.current);
    } finally {
      setRefreshing(false);
    }
  };

  const busy = loading || refreshing;
  const range = getCalendarRange(daysAhead);
  const todayKey = payload?.today || range.today;
  const unavailable = Boolean(error) || (payload !== null && (payload.available === false || payload.ok === false));

  const validItems = useMemo(() => {
    const raw = Array.isArray(payload?.items) ? payload.items : [];
    return raw.filter(
      (item): item is CalendarItem & { title_id: string } =>
        typeof item.title_id === "string" && item.title_id.trim().length > 0,
    );
  }, [payload]);

  const groups = useMemo(() => {
    const map = new Map<string, CalendarItem[]>();
    for (const item of validItems) {
      const key = calendarDateKey(item);
      const list = map.get(key);
      if (list) list.push(item);
      else map.set(key, [item]);
    }
    return Array.from(map.entries())
      .map(([date, items]) => ({ date, items }))
      .sort((a, b) => {
        if (!a.date && !b.date) return 0;
        if (!a.date) return 1;
        if (!b.date) return -1;
        return a.date.localeCompare(b.date);
      });
  }, [validItems]);

  let body: ReactNode;

  if (loading || (refreshing && !payload)) {
    body = (
      <div className="my-cal-skeleton" role="status">
        <span className="sr-only">Загружаем календарь…</span>
        {[0, 1, 2].map((i) => (
          <div className="my-cal-skel-row" key={i} aria-hidden="true">
            <Skeleton className="my-cal-skel-thumb" />
            <div className="my-cal-skel-body">
              <Skeleton className="my-skel-line my-skel-line--lg" />
              <Skeleton className="my-skel-line my-skel-line--md" />
              <Skeleton className="my-skel-line my-skel-line--sm" />
            </div>
          </div>
        ))}
      </div>
    );
  } else if (unavailable) {
    body = (
      <div className="my-info-card">
        <span className="my-info-card__icon" aria-hidden="true">
          <CalendarDays size={22} strokeWidth={1.5} />
        </span>
        <div className="my-info-card__body">
          <h2 className="my-info-card__title">Календарь недоступен</h2>
          <p className="my-info-card__text">
            {error || payload?.reason || "Для календаря нужны онлайн-источники и доступ к TMDB."}
          </p>
          <p className="my-info-card__hint">
            Календарь собирает даты премьер и новых серий из онлайн-источников и TMDB. Проверьте подключение и попробуйте
            обновить данные.
          </p>
          <div className="my-info-card__actions">
            <Button variant="primary" size="sm" className="my-tool-btn" onClick={() => void handleRefresh()} disabled={busy}>
              <RefreshCw size={15} className={cn(refreshing && "is-spinning")} aria-hidden="true" />
              Обновить календарь
            </Button>
          </div>
        </div>
      </div>
    );
  } else if (validItems.length === 0) {
    body = (
      <div className="my-empty-frame">
        <EmptyState
          icon={<CalendarDays size={26} strokeWidth={1.4} />}
          title="Ближайших премьер нет"
          text="В выбранном периоде не ожидается новых серий и релизов. Загляните позже или выберите диапазон побольше."
          action={
            daysAhead < 60 ? (
              <Button variant="ghost" onClick={() => setDaysAhead(60)}>
                Показать на 60 дней
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  } else {
    const total = validItems.length;
    body = (
      <>
        <p className="my-cal-summary" role="status">
          Впереди — <strong>{total}</strong> {pluralRu(total, "событие", "события", "событий")}
        </p>
        <div className="my-cal-groups">
          {groups.map((group) => {
            const label = calendarDayLabel(group.date, todayKey);
            return (
              <section className="my-cal-day" key={group.date || "unknown"} aria-label={label}>
                <header className="my-cal-day__head">
                  <h3 className="my-cal-day__title serif">{label}</h3>
                  <span className="my-cal-day__rule" aria-hidden="true" />
                  <span className="my-cal-day__count" aria-label={`Событий: ${group.items.length}`}>
                    {group.items.length}
                  </span>
                </header>
                <ul className="my-cal-list">
                  {group.items.map((item, index) => (
                    <CalendarRow key={`${item.title_id}-${item.season ?? ""}-${item.episode ?? ""}-${index}`} item={item} todayKey={todayKey} />
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      </>
    );
  }

  return (
    <div className="my-cal">
      <div className="my-cal-bar">
        <div className="my-cal-range" role="group" aria-label="Период календаря">
          {CALENDAR_RANGES.map((option) => (
            <Chip
              key={option.value}
              active={daysAhead === option.value}
              onClick={() => setDaysAhead(option.value)}
            >
              {option.label}
            </Chip>
          ))}
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="my-tool-btn my-cal-refresh"
          onClick={() => void handleRefresh()}
          disabled={busy}
        >
          <RefreshCw size={15} className={cn(busy && "is-spinning")} aria-hidden="true" />
          {refreshing ? "Обновляем…" : "Обновить календарь"}
        </Button>
      </div>
      {body}
    </div>
  );
}

function CalendarThumb({ src }: { src: string | null }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!src || failed) {
    return (
      <div className="my-cal-thumb my-cal-thumb--fallback" aria-hidden="true">
        <Film size={20} strokeWidth={1.4} />
      </div>
    );
  }
  return (
    <div className="my-cal-thumb">
      <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
    </div>
  );
}

function CalendarRow({ item, todayKey }: { item: CalendarItem; todayKey: string }) {
  const app = useApp();
  const { lang, catalogById } = app;
  const titleId = item.title_id;
  const catalogTitle = catalogById.get(titleId);
  const itemTitle = lang === "ru" ? item.title?.ru || item.title?.en : item.title?.en || item.title?.ru;
  const name =
    itemTitle?.trim() ||
    item.original_title?.trim() ||
    (catalogTitle ? displayTitle(catalogTitle, lang) : "") ||
    titleId;
  const isEpisode = item.kind !== "movie" && item.season != null && item.episode != null;
  const code = isEpisode ? `S${item.season} E${item.episode}` : "Премьера";
  const episodeName = item.episode_name?.trim() || "";
  const overview =
    item.overview?.trim() || (catalogTitle ? pick(catalogTitle.synopsis, lang).trim() : "") || "";
  const dateNote = calendarDayLabel(calendarDateKey(item), todayKey);
  const runtime = item.runtime_minutes ? formatRuntime(item.runtime_minutes, lang) : "";
  const thumb = item.poster || item.still || item.backdrop || null;

  return (
    <li className="my-cal-item">
      <a
        className="my-cal-row"
        href={hrefFor(titleHref(titleId))}
        aria-label={`${name}: ${code}${episodeName ? ` — ${episodeName}` : ""}. Открыть страницу`}
      >
        <CalendarThumb src={thumb} />
        <div className="my-cal-row__body">
          <h4 className="my-cal-row__name">{name}</h4>
          <p className="my-cal-row__episode">
            <span className="my-cal-code">{code}</span>
            {episodeName && <span className="my-cal-row__epname">{episodeName}</span>}
          </p>
          {overview && <p className="my-cal-row__overview clamp-2">{overview}</p>}
          <p className="my-cal-row__note">
            <Clock size={13} strokeWidth={1.7} aria-hidden="true" />
            <span>{dateNote}</span>
            {runtime && (
              <>
                <span className="my-cal-row__sep" aria-hidden="true">
                  ·
                </span>
                <span>{runtime}</span>
              </>
            )}
          </p>
        </div>
        <ChevronRight className="my-cal-row__arrow" size={18} strokeWidth={1.6} aria-hidden="true" />
      </a>
    </li>
  );
}

/* ── 7. Kids mode ─────────────────────────────────────────── */

type KidsDialog =
  | { mode: "verify"; purpose: "disable" | "change" }
  | { mode: "set"; purpose: "enable" | "change" };

function KidsTab() {
  const app = useApp();
  const [kids, setKids] = useState<KidsPersist>(() => readKidsState());
  const [dialog, setDialog] = useState<KidsDialog | null>(null);

  const hasPin = Boolean(kids.pinHash && kids.salt);

  const persist = (next: KidsPersist) => {
    writeKidsState(next);
    setKids(next);
  };

  const closeDialog = useCallback(() => setDialog(null), []);

  const handleToggle = (next: boolean) => {
    if (next === kids.on) return;
    if (next) {
      if (hasPin) {
        persist({ ...kids, on: true });
        app.toast("Детский режим включён");
      } else {
        setDialog({ mode: "set", purpose: "enable" });
      }
      return;
    }
    if (!hasPin) {
      persist({ ...kids, on: false });
      app.toast("Детский режим выключен");
      return;
    }
    setDialog({ mode: "verify", purpose: "disable" });
  };

  const handleVerified = () => {
    if (!dialog) return;
    if (dialog.purpose === "disable") {
      persist({ ...kids, on: false });
      setDialog(null);
      app.toast("Детский режим выключен");
    } else if (dialog.purpose === "change") {
      setDialog({ mode: "set", purpose: "change" });
    }
  };

  const handleSetPin = async (pin: string) => {
    if (!dialog) return;
    try {
      const salt = newSalt();
      const pinHash = await hashPin(pin, salt);
      if (dialog.purpose === "enable") {
        persist({ ...kids, on: true, pinHash, salt });
        setDialog(null);
        app.toast("Детский режим включён");
      } else {
        persist({ ...kids, pinHash, salt });
        setDialog(null);
        app.toast(hasPin ? "PIN изменён" : "PIN установлен");
      }
    } catch (e) {
      app.toast(errorText(e, "Не удалось сохранить PIN"));
      throw e;
    }
  };

  const openChangePin = () => {
    if (hasPin) setDialog({ mode: "verify", purpose: "change" });
    else setDialog({ mode: "set", purpose: "change" });
  };

  const openDisable = () => {
    if (!kids.on) return;
    if (!hasPin) {
      persist({ ...kids, on: false });
      app.toast("Детский режим выключен");
      return;
    }
    setDialog({ mode: "verify", purpose: "disable" });
  };

  return (
    <>
      <div className={cn("my-kids-card", kids.on && "is-on")}>
        <div className="my-kids-main">
          <span className="my-kids-icon" aria-hidden="true">
            <Baby size={25} strokeWidth={1.5} />
          </span>
          <div className="my-kids-copy">
            <div className="my-kids-status-row">
              <span className={cn("my-kids-status", kids.on && "is-on")}>
                <span className="my-kids-status__dot" aria-hidden="true" />
                {kids.on ? "Включён" : "Выключен"}
              </span>
              <span className="my-kids-pin-flag">
                <ShieldCheck size={14} strokeWidth={1.7} aria-hidden="true" />
                {hasPin ? "PIN установлен" : "PIN не задан"}
              </span>
            </div>
            <h2 className="my-kids-title">Детский режим</h2>
            <p className="my-kids-desc">
              Детский режим скрывает фильмы с возрастным ограничением и включает простой PIN-код для выхода.
            </p>
          </div>
          <div className="my-kids-switch">
            <Switch checked={kids.on} onCheckedChange={handleToggle} label="Детский режим" />
            <span className="my-kids-switch__label" aria-hidden="true">
              {kids.on ? "Вкл" : "Выкл"}
            </span>
          </div>
        </div>

        <div className="my-kids-foot">
          <p className="my-kids-note">
            {hasPin
              ? "PIN хранится на этом устройстве в виде хэша и нужен для выхода из режима."
              : "Чтобы включить режим, придумайте PIN из четырёх цифр."}
          </p>
          <div className="my-kids-actions">
            <Button variant="ghost" onClick={openChangePin}>
              <KeyRound size={16} strokeWidth={1.7} aria-hidden="true" />
              {hasPin ? "Изменить PIN" : "Задать PIN"}
            </Button>
            <Button variant="ghost" onClick={openDisable} disabled={!kids.on}>
              <Lock size={16} strokeWidth={1.7} aria-hidden="true" />
              Выключить
            </Button>
          </div>
        </div>

        <p className="my-kids-disclaimer">
          <Info size={15} strokeWidth={1.7} aria-hidden="true" />
          <span>
            Настройка сохраняется на этом устройстве. Фильтрация каталога в новой версии интерфейса пока не подключена.
          </span>
        </p>
      </div>

      <KidsPinSheet
        dialog={dialog}
        hadPin={hasPin}
        pinHash={kids.pinHash}
        salt={kids.salt}
        onClose={closeDialog}
        onVerified={handleVerified}
        onSetPin={handleSetPin}
      />
    </>
  );
}

function KidsPinSheet({
  dialog,
  hadPin,
  pinHash,
  salt,
  onClose,
  onVerified,
  onSetPin,
}: {
  dialog: KidsDialog | null;
  hadPin: boolean;
  pinHash: string | null;
  salt: string | null;
  onClose: () => void;
  onVerified: () => void;
  onSetPin: (pin: string) => Promise<void>;
}) {
  const open = dialog !== null;
  const mode: "verify" | "set" = dialog?.mode ?? "verify";
  const purpose: "disable" | "change" | "enable" = dialog?.purpose ?? "disable";

  const [pin, setPin] = useState("");
  const [repeat, setRepeat] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const pinRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setPin("");
    setRepeat("");
    setError("");
    if (!open) return;
    const timer = window.setTimeout(() => pinRef.current?.focus(), 90);
    return () => window.clearTimeout(timer);
  }, [open, mode, purpose]);

  const closeSheet = useCallback(() => {
    if (!busyRef.current) onClose();
  }, [onClose]);

  let title = "Введите PIN";
  let lead = "Введите PIN-код родителя.";
  let submitLabel = "Продолжить";
  if (mode === "verify") {
    if (purpose === "disable") {
      title = "Выключить детский режим?";
      lead = "Введите PIN-код, чтобы выйти из детского режима.";
      submitLabel = "Выключить";
    } else {
      title = "Смена PIN";
      lead = "Сначала введите текущий PIN-код.";
      submitLabel = "Продолжить";
    }
  } else if (purpose === "enable") {
    title = "Придумайте PIN";
    lead = "Четыре цифры, которые будете знать только вы. Они понадобятся, чтобы выключить детский режим.";
    submitLabel = "Включить режим";
  } else if (hadPin) {
    title = "Новый PIN";
    lead = "Придумайте новый PIN из четырёх цифр и повторите его.";
    submitLabel = "Сохранить PIN";
  } else {
    title = "Задайте PIN";
    lead = "Придумайте PIN из четырёх цифр. Он понадобится, чтобы включать и выключать детский режим.";
    submitLabel = "Сохранить PIN";
  }

  const onlyDigits = (raw: string) => raw.replace(/\D/g, "").slice(0, 4);

  const verifyPin = async () => {
    if (!isValidPin(pin)) {
      setError("PIN должен состоять из четырёх цифр.");
      return;
    }
    if (!pinHash || !salt) {
      setError("PIN ещё не задан. Закройте окно и задайте PIN заново.");
      return;
    }
    const now = Date.now();
    const prev = readLockout();
    if (prev.until > now) {
      const seconds = Math.ceil((prev.until - now) / 1000);
      setError(`Слишком много попыток. Попробуйте снова через ${seconds} с.`);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const candidate = await hashPin(pin, salt);
      if (samePinHash(candidate, pinHash)) {
        clearLockout();
        onVerified();
        return;
      }
      const fails = (prev.until > 0 ? 0 : prev.fails) + 1;
      if (fails >= KIDS_MAX_ATTEMPTS) {
        const until = Date.now() + KIDS_LOCK_MS;
        writeLockout({ fails, until });
        setError(`Неверный PIN. Ввод приостановлен на ${Math.round(KIDS_LOCK_MS / 1000)} секунд.`);
      } else {
        writeLockout({ fails, until: 0 });
        setError(`Неверный PIN. Осталось попыток: ${KIDS_MAX_ATTEMPTS - fails}.`);
      }
      setPin("");
      window.setTimeout(() => pinRef.current?.focus(), 0);
    } catch {
      setError("Не удалось проверить PIN. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  };

  const savePin = async () => {
    if (!isValidPin(pin)) {
      setError("PIN должен состоять из четырёх цифр.");
      return;
    }
    if (pin !== repeat) {
      setError("PIN-коды не совпадают. Введите одинаковые цифры.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onSetPin(pin);
    } catch {
      setError("Не удалось сохранить PIN. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    if (mode === "verify") void verifyPin();
    else void savePin();
  };

  const submitDisabled = busy || pin.length !== 4 || (mode === "set" && repeat.length !== 4);

  return (
    <Sheet open={open} onClose={closeSheet} title={title}>
      {open && (
        <form className="my-form" onSubmit={handleSubmit} noValidate>
          <p className="my-form__lead">{lead}</p>

          <div className="my-field">
            <label className="my-field__label" htmlFor="my-kids-pin">
              PIN-код
            </label>
            <input
              ref={pinRef}
              id="my-kids-pin"
              className="field my-pin-input"
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              maxLength={4}
              placeholder="••••"
              value={pin}
              onChange={(e) => {
                setPin(onlyDigits(e.target.value));
                if (error) setError("");
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "my-kids-pin-error" : undefined}
            />
          </div>

          {mode === "set" && (
            <div className="my-field">
              <label className="my-field__label" htmlFor="my-kids-pin-repeat">
                Повторите PIN
              </label>
              <input
                id="my-kids-pin-repeat"
                className="field my-pin-input"
                type="password"
                inputMode="numeric"
                pattern="[0-9]*"
                autoComplete="off"
                maxLength={4}
                placeholder="••••"
                value={repeat}
                onChange={(e) => {
                  setRepeat(onlyDigits(e.target.value));
                  if (error) setError("");
                }}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "my-kids-pin-error" : undefined}
              />
            </div>
          )}

          {error && (
            <p className="my-form-error" id="my-kids-pin-error" role="alert">
              <CircleAlert size={16} strokeWidth={1.7} aria-hidden="true" />
              <span>{error}</span>
            </p>
          )}

          {mode === "verify" && (
            <p className="my-form__hint">
              После {KIDS_MAX_ATTEMPTS} неверных попыток ввод PIN приостанавливается на{" "}
              {Math.round(KIDS_LOCK_MS / 1000)} секунд.
            </p>
          )}

          <div className="my-sheet-actions">
            <Button variant="ghost" onClick={closeSheet} disabled={busy}>
              Отмена
            </Button>
            <Button type="submit" variant="primary" disabled={submitDisabled}>
              {busy ? (
                <Spinner className="my-btn-spinner" />
              ) : mode === "set" ? (
                <ShieldCheck size={16} strokeWidth={1.7} aria-hidden="true" />
              ) : (
                <Lock size={16} strokeWidth={1.7} aria-hidden="true" />
              )}
              {busy ? "Проверяем…" : submitLabel}
            </Button>
          </div>
        </form>
      )}
    </Sheet>
  );
}

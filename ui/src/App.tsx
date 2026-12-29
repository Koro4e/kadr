/// <reference types="vite/client" />
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { flushSync } from "react-dom";
import "./v9/kadr-v9-player-redesign.css";
import "./v9/kadr-v9-player-v10.css";
import { runSharedViewTransition, runViewTransition } from "./motion";
import SubtitleMenu from "./components/SubtitleMenu";
import TranscriptPanel from "./components/TranscriptPanel";
import {
  formatOffsetMs,
  parseVtt,
  trackKind,
  trackRowLabel,
  trackTypeBadge,
  type SubtitleCue,
} from "./components/subtitleUtils";
import { useDelayedFlag } from "./useDelayedFlag";
import {
  HooksStrip,
  StatsPanel,
  BookmarkList,
  paintStatsRows,
  type AbRange,
  type BookmarkItem as HookBookmark,
  type PlayerStatsSnapshot,
} from "./components/PlayerHooks";
import {
  Baby,
  Play,
  Pause,
  ArrowLeft,
  RotateCcw,
  RotateCw,
  Subtitles,
  Volume2,
  VolumeX,
  Layers,
  ListVideo,
  HardDrive,
  Globe,
  X,
  Settings,
  Smartphone,
  Maximize,
  Minimize,
  PictureInPicture,
  Cast,
  Gauge,
  FastForward,
  Rewind,
  Sun,
  Download,
  Upload,
  FolderOpen,
  Clapperboard,
  Home,
  Film,
  Tv,
  Puzzle,
  Search,
  LibraryBig,
  LoaderCircle,
  CornerDownLeft,
} from "lucide-react";
import { displayableImageUrl, resolveArtwork } from "./artworkUrls";
import { displayTitle, firstSentence } from "./data";
import { useDiscovery, useForYou, useRecommendations } from "./discovery";
import type { RailCard, SortMode } from "./model";
import { genreNamesOf, kindWord, ratingOf } from "./model";
import { parseTitleHints } from "./titleHints";
import { HomeView, type RecommendBlock } from "./views/HomeView";
import { NxTopbar } from "./next/NxTopbar";
import type { HomeRail, RailItem } from "./components/Rails";
import { BrowseView, MineView, SearchView } from "./views/BrowseView";
import { DetailView, type DetailEpisode, type DetailFact } from "./views/DetailView";
import { Onboarding, isOnboarded, markOnboarded } from "./components/Onboarding";
import { MatchDialog, type MatchTitle } from "./components/MatchDialog";
import { RemotePairing } from "./components/RemotePairing";
import { useTvCast } from "./cast/useTvCast";
import { TvCastLayer } from "./cast/TvCastLayer";
import {
  buildLocalCastDiv,
  buildLocalCastLoad,
  buildOnlineCastLoad,
  castLoadTooLarge,
  castStatusLabel,
  fetchOnlineCastEpisodes,
  type CastEpisode,
} from "./cast/cast";
import { V9Settings } from "./components/V9Settings";
import { useV9RemoteNav } from "./v9/v9-remote-nav";
import { useV9Search, type V9SearchHit, type V9LocalHit } from "./v9/v9-search";
import { useLanRemoteBridge, useRemoteEnabled } from "./remote";
import { KidsPinDialog, type KidsPrompt } from "./components/KidsPinDialog";
import { KidsModeBlocked } from "./components/KidsModeBlocked";
import { KidsSettingsGate } from "./components/KidsSettingsGate";
import { KidsSettingsSection } from "./components/KidsSettingsSection";
import {
  CalendarSection,
  CalendarToast,
  CalendarNote,
  useCalendarReminders,
  localDay,
  titleLabel,
  epCode,
  formatAirDate as formatCalendarDate,
  type AiringInfo,
  type CalendarItem,
  type CalendarPayload,
  type ReminderToast,
} from "./components/Calendar";
import { hashPin, kidsAllowed, newSalt, readKidsState, writeKidsState, type KidsState } from "./components/kidsPolicy";
import { QuickLook } from "./components/QuickLook";
import { PluginsView } from "./components/PluginsView";
import type { OnlinePlayback } from "./components/SourcesPanel";
import { resolveOnlineStreams } from "./online-autoplay";
import { isAdaptiveProtocol, mountOnlinePlayback, useOnlineDiagnostics, type OnlinePlaybackHandle } from "./OnlinePlayback";
import { ShortcutsHelp } from "./components/ShortcutsHelp";
import { PlayerParams } from "./components/PlayerParams";
import { PlayerSources } from "./components/PlayerSources";
import { PlayerEpisodes } from "./components/PlayerEpisodes";
import {
  EMPTY_TIMELINE,
  chapterAt,
  chapterJumpTarget,
  normalizeTimeline,
  SeekMarks,
  SeekPreviewLayer,
  type BufferedRange,
  type TimelineData,
} from "./components/PlayerTimeline";
import { MoodDialog, type MoodKey } from "./components/MoodPicker";
import {
  apiPutRating,
  apiSetWatchlist,
  addedLabel,
  fetchRatings,
  fetchWatchlist,
  imdbIdOf,
  sortRatings,
  sortWatchlist,
  type PersonalRating,
  type WatchlistEntry,
} from "./components/Watchlist";
import { PersonalRatingBlock, WatchlistToggle } from "./components/WatchlistUi";
import { WatchlistShelf, type WatchShelfItem } from "./components/WatchlistShelf";
import {
  readLocalSearchHistory,
  writeLocalSearchHistory,
  rememberSearch,
  mergeSearchHistory,
  searchAlternatives,
} from "./searchA11y";
import {
  applyPrefsToDocument,
  importSettingsPatch,
  loadPrefs,
  PLAYBACK_SPEEDS,
  prefsFromServer,
  prefsToPatch,
  publishPrefs,
  type KadrPrefs,
  type PlaybackSpeed,
  type ServerSettings,
  type SubtitleBackground,
  type SubtitleSize,
  normalizeSubtitleOffsetMs,
} from "./settingsPrefs";

type ApiText = { ru?: string | null; en?: string | null };
type ApiGenre = { name: ApiText };
type ApiTitle = {
  id: string;
  kind: "movie" | "series";
  title: ApiText;
  original_title?: string | null;
  year?: number | null;
  end_year?: number | null;
  rating?: number | null;
  genres?: ApiGenre[];
  runtime_minutes?: number | null;
  seasons_count?: number | null;
  synopsis?: ApiText | null;
  directors?: { name: string }[];
  cast?: { name: string }[];
  artwork?: unknown;
  poster_url?: string | null;
  backdrop_url?: string | null;
  poster?: unknown;
  backdrop?: unknown;
  external_ids?: unknown;
};
type ApiProgress = {
  item_id: string;
  title_id: string;
  episode_id?: string;
  season?: number;
  episode?: number;
  position_secs: number;
  duration_secs: number;
  watched?: boolean;
  updated_at?: string | null;
};
type ApiEpisode = {
  id: string;
  title_id?: string;
  season?: number | null;
  episode?: number | null;
  title?: ApiText | null;
  synopsis?: ApiText | null;
  runtime_minutes?: number | null;
  air_date?: string | null;
  still?: unknown;
};
type Bootstrap = {
  demo: boolean;
  /** "android" when the host runs inside the KADR phone app (auto video search). */
  host_platform?: string | null;
  catalog: ApiTitle[];
  recent_searches?: string[];
  continue: { progress: ApiProgress; title: ApiTitle }[];
  favorites: string[];
  settings: ServerSettings & {
    language: "ru" | "en";
    resume_from_position: boolean;
    subtitles_enabled: boolean;
    autoplay_next?: boolean;
  };
  library_count?: number;
  catalog_total?: number;
  /** F1 (task-60): «Смотреть позже», `added_at DESC`; may be absent on older backends. */
  watchlist?: WatchlistEntry[];
  /** F1 (task-60): личные «Смотрел / Оценка 1–10». */
  personal_ratings?: PersonalRating[];
  api_ms: number;
};

/** JS bridge injected by MainActivity into the Android WebView before the UI loads. */
function androidAppBridge(): { rescan?: () => void } | null {
  const bridge = (window as unknown as { KadrAndroid?: { rescan?: () => void } }).KadrAndroid;
  return bridge && typeof bridge === "object" ? bridge : null;
}

/** True inside the KADR Android app: host marker or, as a fallback, the native bridge. */
function isAndroidAppHost(data?: Bootstrap | null): boolean {
  return data?.host_platform === "android" || Boolean(androidAppBridge());
}

/** KADR · «Мои» tabs: continue / favorites / history + F1 «Смотреть позже». */
type MyTab = "continue" | "favorites" | "history" | "watchlist";
const MY_TABS: MyTab[] = ["continue", "favorites", "history", "watchlist"];
const isMyTab = (value: unknown): value is MyTab =>
  typeof value === "string" && (MY_TABS as string[]).includes(value);
type SourceRow = {
  id: string;
  label: string;
  detail: string;
  quality: string;
  protocol: string;
  playable: boolean;
  season?: number;
  episode?: number;
  /** Прямой онлайн-поток (после /api/sources/resolve): <video> берёт этот URL вместо /api/play/{id}. */
  streamUrl?: string;
  isOnline?: boolean;
};
type MediaRemotePlaybackLike = {
  prompt?: () => Promise<void>;
  watchAvailability?: (cb: (available: boolean) => void) => Promise<number>;
};
type SubtitleTrack = {
  id: string;
  language?: string;
  label: string;
  format: string;
  forced: boolean;
  sdh: boolean;
  /** task-69: semantic type from GET /api/play/{id}/subtitles: subtitles | captions (SDH/CC) | descriptions (AD) */
  type?: "subtitles" | "captions" | "descriptions" | string;
  source?: string;
  provider?: string;
};
type ScanResult = {
  scanned_files: number;
  imported_titles: number;
  imported_episodes: number;
  linked_files: number;
  catalog_total: number;
  metadata?: MetadataInfo | null;
};
type MetadataInfo = {
  available?: boolean;
  provider?: string | null;
  reason?: string | null;
  status?: string | null;
};
type FilmItem = [
  string, string, string, string, string, string, string, string,
  string, string, string, number, string, string, string, number,
  "movie" | "series", string, number, number,
  string | null, string | null, number | null, ApiGenre[], number | null, string[],
  /** Совпадение с TMDB (жанры/рейтинг уже настоящие) — для бейджа «Новинка». */
  boolean,
  /** F1: IMDb id из external_ids.imdb ("tt…") либо null — для ссылки на IMDb в «Смотреть позже». */
  string | null,
];

const api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(path, {
    ...init,
    headers: init?.body
      ? { "Content-Type": "application/json", ...init.headers }
      : init?.headers,
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
};
const pick = (text: ApiText | null | undefined, language: "ru" | "en") =>
  (language === "ru" ? text?.ru || text?.en : text?.en || text?.ru) || "";

const genreLabel = (genre: ApiGenre | null | undefined, language: "ru" | "en") =>
  genre ? pick(genre.name, language) : "";
const genreKey = (genre: ApiGenre | null | undefined) =>
  (genre?.name?.en || genre?.name?.ru || "").trim().toLowerCase();

function formatAirDate(value: string, language: "ru" | "en"): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!match) return value.trim();
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(date.getTime())) return value.trim();
  return new Intl.DateTimeFormat(language === "ru" ? "ru-RU" : "en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

function pluralRu(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}
const seasonWord = (count: number) => pluralRu(count, "сезон", "сезона", "сезонов");

type ErrorContext = "scan" | "sources" | "playback" | "search" | "boot" | "settings";

function localizeError(error: unknown, ru: boolean, context: ErrorContext): string {
  const raw = (
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : ""
  ).trim();
  const name = error instanceof Error ? error.name.toLowerCase() : "";
  const lower = raw.toLowerCase();
  const msg = (en: string, ruText: string) => (ru ? ruText : en);
  if (
    !raw ||
    lower === "failed to fetch" ||
    lower === "load failed" ||
    lower === "networkerror" ||
    lower.includes("networkerror")
  ) {
    return context === "boot"
      ? msg(
          "The local KADR server is unavailable. Check that it is running and try again.",
          "Локальный сервер KADR недоступен. Проверьте, что он запущен, и повторите попытку.",
        )
      : msg(
          "Cannot reach the local KADR server. Check your connection and try again.",
          "Нет связи с локальным сервером KADR. Проверьте подключение и повторите попытку.",
        );
  }
  if (lower.startsWith("demo mode is in-memory only")) {
    return msg(
      "Demo mode is in-memory only: folder scanning is unavailable. Restart KADR without --demo to connect real local folders.",
      "Демо-режим работает только в памяти: сканирование папок недоступно. Перезапустите KADR без флага --demo, чтобы подключить реальные локальные папки.",
    );
  }
  if (lower.startsWith("folder is not readable")) {
    return msg(
      `Could not open the folder. Check that the path exists and is readable. (${raw})`,
      "Не удалось открыть папку. Проверьте, что путь существует и доступен для чтения.",
    );
  }
  if (lower === "path is not a folder") {
    return msg("The specified path is not a folder.", "Указанный путь не является папкой.");
  }
  if (lower.startsWith("folder path is empty")) {
    return msg(
      "Enter the full path to a folder with video files.",
      "Укажите полный путь к папке с видеофайлами.",
    );
  }
  if (lower === "source name is too long") {
    return msg("The source name is too long.", "Слишком длинное имя источника.");
  }
  if (lower === "title not found") {
    return msg(
      "This title was not found in the catalog. Refresh the library and try again.",
      "Тайтл не найден в каталоге. Обновите библиотеку и попробуйте снова.",
    );
  }
  if (lower.includes("demo entries have no video files")) {
    return msg(
      "Demo entries are fictional and have no video files, so they cannot be played. Scan a real local folder in Settings to watch your own movies.",
      "Демо-записи вымышлены и не содержат видеофайлов, поэтому их нельзя воспроизвести. Просканируйте реальную локальную папку в настройках, чтобы смотреть свои фильмы.",
    );
  }
  if (lower === "video file is no longer available") {
    return msg(
      "The video file is no longer available. Check that it still exists and the drive is connected.",
      "Видеофайл больше недоступен. Проверьте, что он существует и диск подключён.",
    );
  }
  if (lower === "media source not found") {
    return msg(
      "The video source was not found. Reopen the source list and try another source.",
      "Источник видео не найден. Откройте список источников заново и выберите другой источник.",
    );
  }
  if (lower === "file type is not a supported video") {
    return msg(
      "This file type is not supported for playback.",
      "Этот тип файла не поддерживается для воспроизведения.",
    );
  }
  if (name === "notallowederror" || lower.includes("notallowederror") || lower.includes("not allowed")) {
    return msg(
      "The browser blocked playback. Press Play again.",
      "Браузер заблокировал воспроизведение. Нажмите «Пуск» ещё раз.",
    );
  }
  if (name === "notsupportederror" || lower.includes("notsupportederror") || lower.includes("not supported")) {
    return msg(
      "The browser cannot play this file format. MP4 (H.264/AAC) and WebM work best; MKV and AVI support depends on the browser.",
      "Браузер не может воспроизвести этот формат. Лучше всего работают MP4 (H.264/AAC) и WebM; поддержка MKV и AVI зависит от браузера.",
    );
  }
  if (name === "aborterror" || lower.includes("aborterror")) {
    return msg("Playback was interrupted. Try again.", "Воспроизведение было прервано. Попробуйте ещё раз.");
  }
  if (lower === "internal error") {
    return msg(
      "The local server hit an internal error. Please try again.",
      "На локальном сервере произошла внутренняя ошибка. Попробуйте ещё раз.",
    );
  }
  if (context === "playback") {
    return msg(`Could not start playback: ${raw}`, "Не удалось запустить воспроизведение. Попробуйте ещё раз.");
  }
  if (context === "search") {
    return msg(`Search failed: ${raw}`, "Не удалось выполнить поиск. Попробуйте ещё раз.");
  }
  return msg(`Request failed: ${raw}`, "Не удалось выполнить запрос. Попробуйте ещё раз.");
}

const filmOf = (title: ApiTitle, progress?: ApiProgress): FilmItem => {
  const rawEn = title.title?.en || title.title?.ru || "Untitled";
  const rawRu = title.title?.ru || title.title?.en || rawEn;
  const genres = Array.isArray(title.genres)
    ? title.genres.filter((genre): genre is ApiGenre => Boolean(genre && genre.name))
    : [];
  const first = genres[0]?.name;
  const second = genres[1]?.name;
  const hasEpisode = progress?.season != null && progress?.episode != null;
  const label = hasEpisode ? `S${progress!.season} E${progress!.episode}` : "";
  const season = progress?.season ?? 1;
  const episode = progress?.episode ?? 1;
  const itemId =
    progress?.item_id ||
    (title.kind === "series" ? `${title.id}:s${season}e${episode}` : title.id);
  const rating =
    typeof title.rating === "number" && Number.isFinite(title.rating) && title.rating > 0
      ? title.rating
      : null;
  const endYear =
    typeof title.end_year === "number" && Number.isFinite(title.end_year) ? title.end_year : null;
  const artwork = resolveArtwork(title);
  const people = (list: { name: string }[] | undefined) =>
    (Array.isArray(list) ? list : []).map((person) => person?.name).filter(Boolean).join(", ");
  // Жанры и рейтинг приходят только из TMDB-матча: у «сырого» локального
  // файла их нет, и год из имени файла не повод объявлять его новинкой.
  const enriched =
    genres.length > 0 || rating != null || Boolean(title.external_ids && Object.keys(title.external_ids).length > 0);
  // Unmatched local titles carry the file stem as their name
  // ("Big Buck Bunny 720 10s 1MB", "Some.Film.2010.1080p"): titleHints strips the
  // technical tail for display and derives a year hint instead of a bare "—".
  // Never applied to TMDB-enriched titles — their names are real metadata.
  const localStem = Boolean(title.id && title.id.startsWith("local-title:")) && !enriched;
  const hintEn = localStem ? parseTitleHints(rawEn) : null;
  const hintRu = localStem && title.title?.ru ? parseTitleHints(title.title.ru) : null;
  const en = hintEn?.noisy && hintEn.name ? hintEn.name : rawEn;
  const ru = hintRu?.noisy && hintRu.name ? hintRu.name : rawEn === rawRu ? en : rawRu;
  const hintedYear = !title.year && localStem && title.kind === "movie" ? hintEn?.year ?? null : null;
  return [
    en, ru,
    title.year ? String(title.year) : hintedYear ? String(hintedYear) : "—",
    rating != null ? rating.toFixed(1) : "—",
    pick(first, "en") || "—",
    pick(first, "ru") || "—",
    pick(second, "en") || "—",
    pick(second, "ru") || "—",
    pick(title.synopsis, "en"),
    pick(title.synopsis, "ru"),
    label,
    typeof title.runtime_minutes === "number" && title.runtime_minutes > 0 ? title.runtime_minutes : 0,
    title.id,
    people(title.directors),
    people(title.cast),
    typeof title.seasons_count === "number" && title.seasons_count > 0 ? title.seasons_count : 0,
    title.kind,
    itemId,
    season,
    episode,
    artwork.poster,
    artwork.backdrop,
    endYear,
    genres,
    rating,
    genres.map(genreKey).filter(Boolean),
    enriched,
    imdbIdOf(title.external_ids),
  ];
};

/** Детский режим (task-45): можно ли показывать тайтл. Жанры — en-ключи TMDB из film[25] (locale-независимо), рейтинг — оценка TMDB (film[24]). */
const kidsFilmAllowed = (film: FilmItem | undefined): boolean =>
  Boolean(film) && kidsAllowed(film![25] ?? [], film![24]);

const filmRichness = (film: FilmItem): number =>
  (film[20] ? 4 : 0) +
  (film[21] ? 4 : 0) +
  (film[8] || film[9] ? 2 : 0) +
  film[23].length +
  (film[24] != null ? 1 : 0) +
  (film[11] > 0 ? 1 : 0) +
  (film[15] > 0 ? 1 : 0) +
  (film[13] ? 1 : 0) +
  (film[14] ? 1 : 0) +
  (film[2] !== "—" ? 1 : 0) +
  (film[27] ? 1 : 0);

type DetailExtra = {
  id: string;
  episodes: ApiEpisode[];
  related: number[] | null;
  loading: boolean;
  failed: boolean;
};

/** F1 (task-60): local «Смотреть позже» + «Смотрел / Оценка 1–10» state.
 *  Lives in a ref (so rapid toggles/ratings see the latest list) mirrored to
 *  React state; the server stays the source of truth on reload. */
type PersonalState = {
  watchlist: WatchlistEntry[];
  ratings: PersonalRating[];
};
type PersonalPending = { watchlist?: boolean; rating?: boolean };
/** Что уже отправлено в полёте (по title_id) — блокирует повторный клик, пока запрос не вернулся. */
const personalInFlight = new Map<string, PersonalPending>();
const personalPendingOf = (id: string): PersonalPending => personalInFlight.get(id) || {};
const setPersonalPending = (id: string, patch: PersonalPending) => {
  personalInFlight.set(id, { ...personalPendingOf(id), ...patch });
};
const clearPersonalPending = (id: string, key: keyof PersonalPending) => {
  const next = { ...personalPendingOf(id) };
  delete next[key];
  if (next.watchlist || next.rating) personalInFlight.set(id, next);
  else personalInFlight.delete(id);
};

const time = (s: number) =>
  [Math.floor(s / 3600), Math.floor(s / 60) % 60, Math.floor(s) % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");

/** Polish · «Пропустить интро» (task-16б): таймингов интро в API нет, поэтому окно — первые 90 с. */
const INTRO_WINDOW = 90;
/**
 * Чистая логика кнопки «Пропустить интро» (вынесена для проверки без DOM):
 * только сериалы, только при включённой настройке skip_intro, пока до конца интро-окна осталось
 * больше 5 с (иначе перемотка вперёд бессмысленна / уже почти конец) и пока пользователь не сделал
 * выбор для этого источника. Возвращает секунду, на которую нужно перемотать, или null.
 */
export function skipIntroTarget(input: {
  enabled: boolean;
  isSeries: boolean;
  position: number;
  duration: number;
  taken?: "skip" | "dismiss" | null;
  /** Глава/метка конца интро с бэкенда, если когда-нибудь появится (секунды от начала). */
  chapterEnd?: number | null;
}): number | null {
  if (!input.enabled || !input.isSeries || input.taken) return null;
  const { position, duration } = input;
  if (!Number.isFinite(position) || position < 0.5) return null;
  if (position >= INTRO_WINDOW) return null;
  const hasDuration = Number.isFinite(duration) && duration > 0;
  if (hasDuration && duration - position <= 5) return null;
  const chapter = input.chapterEnd;
  const target =
    typeof chapter === "number" && Number.isFinite(chapter) && chapter > position + 3
      ? chapter
      : Math.max(position + 5, INTRO_WINDOW);
  return hasDuration ? Math.min(duration, target) : target;
}

/**
 * Polish · клавиатура для role="slider" настроек (скорость, размер и фон субтитров):
 * ←/↓ — предыдущее значение, →/↑ — следующее, Home/End — крайние, Enter/Space — как обычный
 * «циклический» клик по строке. preventDefault/stopPropagation, чтобы глобальный обработчик
 * стрелок «с пульта» (data-row) не перехватил клавиши и не увёл фокус с настройки.
 */
export function choiceSliderKey<T>(
  e: ReactKeyboardEvent<HTMLElement>,
  order: readonly T[],
  current: T,
  onPick: (value: T) => void,
): void {
  const k = e.key;
  const at = Math.max(0, order.indexOf(current));
  let next: number | null = null;
  if (k === "ArrowLeft" || k === "ArrowDown") next = Math.max(0, at - 1);
  else if (k === "ArrowRight" || k === "ArrowUp") next = Math.min(order.length - 1, at + 1);
  else if (k === "Home") next = 0;
  else if (k === "End") next = order.length - 1;
  else if (k === "Enter" || k === " ") {
    e.preventDefault();
    e.stopPropagation();
    onPick(order[(at + 1) % order.length]);
    return;
  } else return;
  e.preventDefault();
  e.stopPropagation();
  // Новое значение объявляется через aria-valuetext/aria-valuenow на сфокусированном слайдере.
  if (next !== null && next !== at) onPick(order[next]);
}

/** Polish · «осталось N мин / N сек» для карточек «Продолжить» (task-16д). */
export function remainingLabel(secondsLeft: number, ru: boolean): string {
  const s = Math.max(0, Math.round(secondsLeft));
  if (s < 60) return ru ? `осталось ${s} с` : `${s} s left`;
  const m = Math.max(1, Math.round(s / 60));
  return ru ? `осталось ${m} мин` : `${m} min left`;
}

/**
 * task-75 · Shared element (Motion 2026): арт карточки на полке, который «перетекает» в деталку.
 * Возвращает контейнер постера/кадра внутри активированной карточки (или null — тогда переход обычный).
 */
const SHARED_SHELF_ART = ".pcard-art, .scard-art, .tcard-art, .srail-art, .wl-card-art";
function sharedShelfArt(el: Element | null): HTMLElement | null {
  if (!el || !(el instanceof HTMLElement) || !el.isConnected) return null;
  try {
    if (!el.matches(".pcard, .scard, .tcard, .srail-card, .wl-card-open")) return null;
  } catch {
    return null;
  }
  const art = el.querySelector<HTMLElement>(SHARED_SHELF_ART);
  return art && art.getClientRects().length > 0 ? art : null;
}
/**
 * task-75 · Арт деталки, принимающий эстафету: постер в «О фильме», если он реально виден
 * (на ширине ≤820px .dv-poster скрыт), иначе — весь .dv-hero (шапка). Именно шапка, а не её
 * внутренний .scene: HeroBackdrop внутри имеет key={heroBackdrop} и перемонтируется, когда
 * асинхронно догружаются метаданные/фон, — замена именованного узла обрывала бы VT на полпути
 * (замерено на 390: finished через ~60 мс вместо 280). Сам .dv-hero стабилен и содержит и фон,
 * и заголовок: шапка «вырастает» из карточки (классический hero-морф).
 */
function sharedDetailArt(): HTMLElement | null {
  const layer = document.querySelector<HTMLElement>(".detail-layer");
  if (!layer) return null;
  const poster = layer.querySelector<HTMLElement>(".dv-poster");
  if (poster && poster.getClientRects().length > 0) return poster;
  const hero = layer.querySelector<HTMLElement>(".dv-hero");
  return hero && hero.getClientRects().length > 0 ? hero : null;
}

export default function App() {
  const [ru, setRu] = useState(false),
    [list, setList] = useState<number[]>([]),
    [history, setHistory] = useState<number[]>([]),
    [films, setFilms] = useState<FilmItem[]>([]),
    // F1 (task-60): «Смотреть позже» + личные «Смотрел / Оценка 1–10». Объявлены в безусловной зоне до ранних return'ов.
    [personal, setPersonal] = useState<PersonalState>({ watchlist: [], ratings: [] }),
    [personalBusy, setPersonalBusy] = useState<{ watchlist: boolean; rating: boolean }>({ watchlist: false, rating: false }),
    [personalError, setPersonalError] = useState<{ watchlist: string; rating: string }>({ watchlist: "", rating: "" }),
    [shelfRemovingId, setShelfRemovingId] = useState<string | null>(null),
    [shelfError, setShelfError] = useState(""),
    [demo, setDemo] = useState(false),
    [androidHost, setAndroidHost] = useState(false),
    [libraryFiles, setLibraryFiles] = useState(0),
    [loading, setLoading] = useState(true),
    [bootError, setBootError] = useState(""),
    [sourceRows, setSourceRows] = useState<SourceRow[]>([]),
    [, setSourceHint] = useState(""),
    [, setSourcesLoading] = useState(false),
    [subtitleTracks, setSubtitleTracks] = useState<SubtitleTrack[]>([]),
    [videoTime, setVideoTime] = useState(0),
    [videoDuration, setVideoDuration] = useState(0),
    [videoReady, setVideoReady] = useState(false),
    [playbackError, setPlaybackError] = useState(""),
    [resumeAt, setResumeAt] = useState(0),
    [playbackItem, setPlaybackItem] = useState(""),
    [folder, setFolder] = useState(""),
    [scanBusy, setScanBusy] = useState(false),
    [scanMessage, setScanMessage] = useState(""),
    [scanError, setScanError] = useState(""),
    [metadataStatus, setMetadataStatus] = useState<MetadataInfo | null>(null),
    [settingsError, setSettingsError] = useState(""),
    [prefs, setPrefsState] = useState<KadrPrefs>(() => loadPrefs()),
    [conn, setConn] = useState<"checking" | "ok" | "down">("ok"),
    [dataBusy, setDataBusy] = useState(false),
    [dataMessage, setDataMessage] = useState(""),
    [dataError, setDataError] = useState(""),
    [dataTone, setDataTone] = useState<"ok" | "error">("ok"),
    [confirmReset, setConfirmReset] = useState<null | "progress" | "all">(null),
    [searchIds, setSearchIds] = useState<number[]>([]),
    // Запрос, для которого получены searchIds: чужие (от прошлого запроса) результаты
    // не показываем даже один кадр, пока новый запрос ещё в пути.
    [searchIdsFor, setSearchIdsFor] = useState(""),
    // P7: «loading» для скелетона = debounce 250 мс истёк И запрос в полёте. Состояние поднимается
    // только в момент реального старта fetch (см. эффект поиска ниже), поэтому быстрый локальный ответ
    // вообще не показывает скелетон: 150 мс ожидания отсчитываются от старта запроса, а не от ввода.
    [searchLoading, setSearchLoading] = useState(false),
    // P7: всё ожидание с ввода = debounce + сеть; используется только для гейта скелетона/пустого
    // состояния, чтобы при быстром локальном ответе не мигала надпись «Ничего не найдено».
    [searchPending, setSearchPending] = useState(false),
    [searchCommitted, setSearchCommitted] = useState(false),
    [searchRetry, setSearchRetry] = useState(0),
    [skipShown, setSkipShown] = useState(false),
    [onboardOpen, setOnboardOpen] = useState(false),
    [matchOpen, setMatchOpen] = useState(false),
    [remoteOpen, setRemoteOpen] = useState(false),
    [v9Settings, setV9Settings] = useState(false),
    [v9RemoteTab, setV9RemoteTab] = useState<"general" | "remote" | undefined>(undefined),
    [v9Query, setV9Query] = useState(""),
    [v9SearchOpen, setV9SearchOpen] = useState(false),
    [openSelect, setOpenSelect] = useState<string | null>(null),
    [menuPinned, setMenuPinned] = useState(false),
    [searchError, setSearchError] = useState(""),
    [searchTotal, setSearchTotal] = useState(0),
    [detailExtra, setDetailExtra] = useState<DetailExtra>({
      id: "",
      episodes: [],
      related: null,
      loading: false,
      failed: false,
    }),
    [dataVersion, setDataVersion] = useState(0),
    // Порядок «недавно добавленных» из GET /api/catalog?sort=added_desc (id → ранг, меньше = новее).
    // null — сервер не ответил/не поддерживает сортировку: полку и сортировку не выдумываем.
    [addedOrder, setAddedOrder] = useState<string[] | null>(null);
  // Детский режим (task-45): «Только детское» + PIN родителя. localStorage kadr.kids (хэш PIN, не открытый текст).
  const [kidsState, setKidsState] = useState(() => readKidsState()),
    [kidsPrompt, setKidsPrompt] = useState<KidsPrompt | null>(null),
    // P3-фикс: в kids-режиме шит настроек открывается только после родительского PIN (гейт на весь шит).
    [kidsSettingsUnlocked, setKidsSettingsUnlocked] = useState(false),
    // P3-фикс: раздел «Плагины» (онлайн-источники) в kids-режиме тоже за PIN родителя; доступ — на один заход.
    [kidsPluginsUnlocked, setKidsPluginsUnlocked] = useState(false);
  // Живой снимок hls.js-сессии: качество и озвучки для шита «Параметры».
  const onlineDiag = useOnlineDiagnostics();

  // F1 (task-60): зеркало personal в ref для обработчиков (быстрые клики видят актуальный список).
  const personalRef = useRef<PersonalState>({ watchlist: [], ratings: [] });
  personalRef.current = personal;
  /** Последнее подтверждённое сервером (или запрошенное в очереди) состояние оценки по title_id. */
  const personalServerRef = useRef<Map<string, { rating: number | null; watched: boolean }>>(new Map());
  const personalRatingQueues = useRef<Map<string, Promise<void>>>(new Map());
  /** Применяет значение только если оно новее (по updated_at/added_at) — старый ответ не откатывает свежий клик. */
  const commitPersonal = (next: PersonalState) => {
    personalRef.current = next;
    setPersonal(next);
  };
  const replaceWatchlist = (watchlist: WatchlistEntry[]) => {
    commitPersonal({ ...personalRef.current, watchlist: sortWatchlist(watchlist) });
  };
  const replaceRating = (row: PersonalRating | null, titleId: string) => {
    const ratings = personalRef.current.ratings.filter((item) => item.title_id !== titleId);
    if (row) ratings.push(row);
    commitPersonal({ ...personalRef.current, ratings: sortRatings(ratings) });
  };
  const inWatchlist = (titleId: string | null | undefined) =>
    Boolean(titleId) && personal.watchlist.some((entry) => entry.title_id === titleId);
  const ratingFor = (titleId: string | null | undefined) =>
    (titleId && personal.ratings.find((row) => row.title_id === titleId)) || null;

  /** PUT/DELETE /api/watchlist/{id}. Оптимистично переключает список, при ошибке откатывает и пишет её в aria-live. */
  async function toggleWatchlist(titleId: string, force?: boolean) {
    if (!titleId || personalPendingOf(titleId).watchlist) return;
    const before = personalRef.current.watchlist;
    const was = before.some((entry) => entry.title_id === titleId);
    const next = typeof force === "boolean" ? force : !was;
    if (next === was) return;
    setPersonalPending(titleId, { watchlist: true });
    setPersonalBusy((old) => ({ ...old, watchlist: true }));
    setPersonalError((old) => ({ ...old, watchlist: "" }));
    if (next) replaceWatchlist([...before, { title_id: titleId, added_at: new Date().toISOString() }]);
    else replaceWatchlist(before.filter((entry) => entry.title_id !== titleId));
    try {
      const res = await apiSetWatchlist(titleId, next);
      const stillPending = Boolean(personalPendingOf(titleId).watchlist);
      if (stillPending && next) {
        // Сервер вернул канонический added_at — держим порядок как в GET /api/watchlist.
        replaceWatchlist(
          personalRef.current.watchlist.map((entry) =>
            entry.title_id === titleId && res.added_at ? { ...entry, added_at: res.added_at } : entry,
          ),
        );
      }
    } catch (error) {
      // Откат: возвращаем прежний список (только эту позицию, чужие изменения не трогаем).
      const current = personalRef.current.watchlist.filter((entry) => entry.title_id !== titleId);
      replaceWatchlist(next ? current : [...current, ...before.filter((entry) => entry.title_id === titleId)]);
      setPersonalError((old) => ({
        ...old,
        watchlist: t(
          `Could not update Watch later: ${error instanceof Error ? error.message : "network error"}`,
          `Не удалось обновить «Смотреть позже»: ${error instanceof Error ? error.message : "ошибка сети"}`,
        ),
      }));
    } finally {
      clearPersonalPending(titleId, "watchlist");
      setPersonalBusy((old) => ({ ...old, watchlist: hasPendingWatchlist() }));
    }
  }
  const hasPendingWatchlist = () => Array.from(personalInFlight.values()).some((pending) => pending.watchlist);
  const hasPendingRating = () => Array.from(personalInFlight.values()).some((pending) => pending.rating);

  /** PUT/DELETE /api/ratings/{id}. UI обновляется оптимистично сразу на каждый клик; запросы
   *  к серверу для одного тайтла идут строго по очереди, и в конце отправляется ПОСЛЕДНЕЕ
   *  желаемое состояние (rating/watched) — быстрые клики и стрелки не теряют оценки
   *  (раньше второй клик во время PUT отбрасывался, а пришедший позже ответ затирал UI).
   *  При ошибке сети показываем её в aria-live и возвращаем подтверждённое сервером состояние. */
  async function savePersonalRating(titleId: string, patch: { rating?: number | null; watched?: boolean }) {
    if (!titleId) return;
    const confirmed = personalServerRef.current.get(titleId) || { rating: null, watched: false };
    if (patch.rating !== undefined) confirmed.rating = patch.rating;
    if (patch.watched !== undefined) confirmed.watched = patch.watched;
    personalServerRef.current.set(titleId, confirmed);
    replaceRating(
      {
        title_id: titleId,
        rating: confirmed.rating,
        watched: confirmed.watched,
        updated_at: new Date().toISOString(),
      },
      titleId,
    );
    setPersonalError((old) => (old.rating ? { ...old, rating: "" } : old));
    const queues = personalRatingQueues.current;
    const previous = queues.get(titleId) || Promise.resolve();
    const job = previous.then(async () => {
      try {
        const saved = await apiPutRating(titleId, { rating: confirmed.rating as number | null, watched: confirmed.watched });
        if (queues.get(titleId) === job) replaceRating(saved, titleId);
      } catch (error) {
        setPersonalError((old) => ({
          ...old,
          rating: t(
            `Could not save your rating: ${error instanceof Error ? error.message : "network error"}`,
            `Не удалось сохранить оценку: ${error instanceof Error ? error.message : "ошибка сети"}`,
          ),
        }));
      }
    });
    queues.set(titleId, job);
    setPersonalBusy((old) => ({ ...old, rating: true }));
    try {
      await job;
    } finally {
      if (queues.get(titleId) === job) {
        queues.delete(titleId);
        setPersonalBusy((old) => ({ ...old, rating: hasPendingRating() }));
      }
    }
  }
  /** Убирает тайтл из «Смотреть позже» со сцены: карточка исчезает после успешного DELETE, при ошибке остаётся. */
  async function removeFromWatchlistShelf(titleId: string) {
    if (!titleId || shelfRemovingId || personalPendingOf(titleId).watchlist) return;
    setShelfRemovingId(titleId);
    setShelfError("");
    try {
      await apiSetWatchlist(titleId, false);
      replaceWatchlist(personalRef.current.watchlist.filter((entry) => entry.title_id !== titleId));
    } catch (error) {
      setShelfError(
        t(
          `Could not remove the title: ${error instanceof Error ? error.message : "network error"}`,
          `Не удалось убрать тайтл: ${error instanceof Error ? error.message : "ошибка сети"}`,
        ),
      );
    } finally {
      setShelfRemovingId(null);
    }
  }

  /** Тихий дозапрос состояния из отдельных GET'ов (bootstrap старого бэкенда без новых полей). */
  async function refreshPersonal() {
    try {
      const [watchlist, ratings] = await Promise.all([fetchWatchlist(), fetchRatings()]);
      personalServerRef.current = new Map(ratings.map((row) => [row.title_id, { rating: row.rating, watched: row.watched }]));
      commitPersonal({ watchlist: sortWatchlist(watchlist), ratings: sortRatings(ratings) });
    } catch {
      /* старый бэкенд без /api/watchlist: полки просто пусты, UI не падает */
    }
  }

  const t = (a: string, b: string) => (ru ? b : a),
    name = (i: number) => films[i]?.[ru ? 1 : 0] || "";
  // В детском режиме доступны только «детские» тайтлы (эвристика kidsAllowed — см. components/kidsPolicy.ts).
  const kidsActive = kidsState.on && Boolean(kidsState.pinHash);
  const ids = kidsActive
    ? films.map((_, i) => i).filter((i) => kidsFilmAllowed(films[i]))
    : films.map((_, i) => i);
  /** Актуальное значение детского режима для обработчиков/слушателей, живущих между рендерами. */
  const kidsRef = useRef(kidsActive);
  kidsRef.current = kidsActive;
  /** Применить состояние детского режима: React-state + localStorage + класс kadr-kids на <html>. */
  const commitKids = (next: KidsState) => {
    writeKidsState(next);
    setKidsState(next);
    document.documentElement.classList.toggle("kadr-kids", next.on && Boolean(next.pinHash));
  };
  /** Открыть модалку PIN. verify — проверить существующий PIN и выполнить onVerified; set — задать/сменить. */
  const askPin = (prompt: KidsPrompt) => {
    setKidsPrompt(prompt);
  };
  /** Короткая плашка-подтверждение внизу экрана (role=status). */
  const [kidsNotice, setKidsNotice] = useState("");
  const kidsNoticeTimer = useRef(0);
  const notifyKids = (text: string) => {
    setKidsNotice(text);
    window.clearTimeout(kidsNoticeTimer.current);
    kidsNoticeTimer.current = window.setTimeout(() => setKidsNotice(""), 6000);
  };
  /** Включить детский режим (PIN уже задан/проверен). */
  const activateKids = () => {
    setKidsPrompt(null);
    // Включение идёт из настроек (родитель уже за ними): текущая сессия настроек остаётся открытой,
    // а при следующем входе в настройки PIN-гейт сработает как обычно.
    setKidsSettingsUnlocked(true);
    setKidsPluginsUnlocked(false);
    setQuickLook(null);
    setMenuOpen(false);
    commitKids({ on: true, pinHash: kidsState.pinHash, salt: kidsState.salt });
    notifyKids(
      t(
        "Kids mode is on. Only “kids-friendly” titles are shown; the filter is a heuristic, not a parental rating.",
        "Детский режим включён. Показываются только «детские» тайтлы; фильтр эвристический, а не по возрастному рейтингу.",
      ),
    );
  };
  /** Переключатель «Только детское» в настройках. */
  /** Выйти из детского режима (вызывается только после успешной проверки PIN). */
  const leaveKids = () => {
    try {
      videoRef.current?.pause();
    } catch {}
    setKidsPrompt(null);
    setKidsSettingsUnlocked(false);
    setKidsPluginsUnlocked(false);
    setQuickLook(null);
    commitKids({ on: false, pinHash: kidsState.pinHash, salt: kidsState.salt });
    notifyKids(t("Kids mode is off. The whole library is available again.", "Детский режим выключен. Вся библиотека снова доступна."));
  };
  /** Кнопка «Родителям» на заглушке заблокированного тайтла: PIN → выйти из детского режима. */
  const askParentToExit = () => {
    askPin({ mode: "verify", reason: "exit", onVerified: leaveKids });
  };
  const toggleKids = () => {
    if (kidsActive) {
      askPin({ mode: "verify", reason: "exit", onVerified: leaveKids });
      return;
    }
    if (kidsState.pinHash && kidsState.salt) activateKids();
    else askPin({ mode: "set", reason: "enter" });
  };
  /** «Задать PIN» / «Сменить PIN» в настройках. */
  const changeKidsPin = () => {
    if (kidsActive) {
      askPin({ mode: "verify", reason: "change", onVerified: () => setKidsPrompt({ mode: "set", reason: "change" }) });
    } else {
      askPin({ mode: "set", reason: "change" });
    }
  };
  /** Открыть PIN-гейт настроек. Верный PIN разблокирует шит; отмена закрывает настройки (если они открыты) или просто отменяет приглашение. */
  const askSettingsParents = () => {
    askPin({
      mode: "verify",
      reason: "settings",
      onVerified: () => {
        setKidsSettingsUnlocked(true);
        setKidsPrompt(null);
        // Фокус — в первую строку настроек (гейт исчезает из DOM).
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            document.getElementById("setting0")?.focus({ preventScroll: true });
          });
        });
      },
    });
  };
  /** Войти в «Плагины»: в kids-режиме — только через PIN родителя (reason="plugins"). */
  const openPluginsPage = () => {
    if (!kidsActive) {
      go(5);
      return;
    }
    askPin({
      mode: "verify",
      reason: "plugins",
      onVerified: () => {
        setKidsPluginsUnlocked(true);
        setKidsPrompt(null);
        go(5);
      },
    });
  };
  /** PIN-диалог: новый PIN подтверждён. */
  const handlePinSet = (pin: string) => {
    // Режим включаем только если PIN задавали именно для включения «Только детское» из обычного режима.
    const turningOn = !kidsActive && kidsPrompt?.reason === "enter";
    const salt = newSalt();
    void hashPin(pin, salt).then((pinHash) => {
      setKidsPrompt(null);
      commitKids({ on: kidsActive || turningOn, pinHash, salt });
      if (turningOn) {
        // Родитель только что сам задал PIN, находясь в настройках: текущая сессия настроек остаётся открытой,
        // при следующем входе в настройки (или в «Плагины»/«Выйти из детского») PIN-гейт сработает как обычно.
        setKidsSettingsUnlocked(true);
        notifyKids(
          t(
            "PIN saved. Kids mode is on. Only “kids-friendly” titles are shown; the filter is a heuristic, not a parental rating.",
            "PIN сохранён. Детский режим включён. Показываются только «детские» тайтлы; фильтр эвристический, а не по возрастному рейтингу.",
          ),
        );
      } else {
        notifyKids(t("PIN updated.", "PIN обновлён."));
      }
    });
  };
  const record = (updater: (old: number[]) => number[]) => setHistory(updater);
  const save = (next: number[]) => setList(next);

  const [page, setPage] = useState(0),
    [id, choose] = useState(0),
    [slide, show] = useState(0),
    [query, search] = useState(""),
    [stack, route] = useState<string[]>([]),
    [source, setSrc] = useState(0),
    [nextCountdown, setNextCountdown] = useState<{ index: number; seconds: number; running: boolean } | null>(null),
    [volDragging, setVolDragging] = useState(false),
    [paused, pause] = useState(false),
    // task-52: плагины и онлайн-источники (прямой MP4/WebM в текущем плеере). Только простые состояния.
    [pluginsStream, setPluginsStream] = useState<{ id: string; url: string; hls?: boolean } | null>(null),
    [visible, osd] = useState(true),
    [muted, mute] = useState(false),
    [volume, setVolume] = useState(0.7),
    [subs, caption] = useState(0),
    [subsEnabled, setSubsEnabled] = useState(false),
    // task-69: OSD subtitle popover + transcript sheet. `subs` keeps its old meaning
    // (1-based index into subtitleTracks, 0 = off) so existing callers keep working;
    // `subsUserPicked` tells loadSubtitleTracks whether the user chose "Off" explicitly.
    [subsMenuOpen, setSubsMenuOpen] = useState(false),
    [transcriptOpen, setTranscriptOpen] = useState(false),
    [subCues, setSubCues] = useState<SubtitleCue[]>([]),
    [subCuesLoading, setSubCuesLoading] = useState(false),
    [subCuesError, setSubCuesError] = useState(""),
    [subCuesTrackId, setSubCuesTrackId] = useState(""),
    [auto, autoPlay] = useState(true),
    [detailTab, setDetailTab] = useState<"about" | "cast" | "episodes" | "similar" | "sources">("about"),
    [myTab, setMyTab] = useState<MyTab>("continue"),
    [topScrolled, setTopScrolled] = useState(false),
    [menuOpen, setMenuOpen] = useState(false);
  // KADR · поиск и доступность: история поиска (localStorage ∪ серверная) и оверлей «?».
  const [searchHistory, setSearchHistory] = useState<string[]>(() => readLocalSearchHistory());
  const [helpOpen, setHelpOpen] = useState(false);
  // task-64 (F5): «Что посмотреть вечером» — модалка из любой точки приложения.
  // Хук объявлен в безусловной зоне (до ранних return'ов loading/bootError/!films).
  const [moodDialog, setMoodDialog] = useState<{ open: boolean; initialMood?: MoodKey }>({ open: false });
  // Резолвер случайного тайтла с сервера (id API → индекс локального films).
  const [pendingRandom, setPendingRandom] = useState<{ id: string; attempts: number } | null>(null);
  // Резолв случайного/выбранного тайтла: id API ("local-title:…") → индекс films → деталка.
  useEffect(() => {
    if (!pendingRandom) return;
    const idx = films.findIndex((m) => m[12] === pendingRandom.id);
    if (idx >= 0) {
      setPendingRandom(null);
      open("detail", idx);
      return;
    }
    if (pendingRandom.attempts >= 12) {
      setPendingRandom(null);
      return;
    }
    const timer = window.setTimeout(
      () => setPendingRandom((p) => (p ? { ...p, attempts: p.attempts + 1 } : p)),
      250,
    );
    return () => window.clearTimeout(timer);
  }, [pendingRandom, films]);
  /** Открыть тайтл, пришедший из API (кандидат вечера или случайный фильм). */
  const openApiTitle = (title: ApiTitle) => {
    setMoodDialog({ open: false });
    setPendingRandom({ id: title.id, attempts: 0 });
  };
  /** v9: «Настройки» — полноценный раздел с категориями; опционально сразу вкладка «Пульт». */
  const openV9Settings = (tab?: "remote") => {
    setV9RemoteTab(tab);
    setV9Settings(true);
    setMenuOpen(false);
    requestAnimationFrame(() => {
      const el = document.getElementById(tab === "remote" ? "v9cat-remote" : "v9cat-general");
      el?.focus?.({ preventScroll: true });
    });
  };
  const closeV9Settings = () => {
    setV9Settings(false);
    requestAnimationFrame(() => {
      const side = document.getElementById("v9nav-settings");
      const target = side && side.getClientRects().length ? side : document.getElementById("topSettings");
      target?.focus?.({ preventScroll: true });
    });
  };
  const helpOriginRef = useRef<HTMLElement | null>(null);
  const openHelp = () => {
    const a = document.activeElement as HTMLElement | null;
    helpOriginRef.current = a && a !== document.body ? a : null;
    setHelpOpen(true);
  };
  /** LAN-пульт: закрытие карточки привязки возвращает фокус туда, откуда её открыли. */
  const remoteOriginRef = useRef<HTMLElement | null>(null);
  const openRemote = () => {
    const a = document.activeElement as HTMLElement | null;
    // Opened from the drawer's «Пульт» row: the drawer closes underneath, so the focus
    // to return to is its toggle on the page edge, not the now-hidden row.
    remoteOriginRef.current = a && a !== document.body && !a.closest("#sideDrawer") ? a : null;
    setRemoteOpen(true);
  };
  const closeRemote = () => {
    setRemoteOpen(false);
    window.requestAnimationFrame(() => {
      const o = remoteOriginRef.current;
      remoteOriginRef.current = null;
      if (o && o.isConnected) o.focus({ preventScroll: true });
      else if (document.activeElement === document.body) document.getElementById("menuToggle")?.focus?.();
    });
  };
  const closeHelp = () => {
    setHelpOpen(false);
    // Возврат фокуса после того, как .app-shell снят с inert.
    window.requestAnimationFrame(() => {
      const o = helpOriginRef.current;
      helpOriginRef.current = null;
      if (o && o.isConnected) o.focus({ preventScroll: true });
      else if (document.activeElement === document.body) document.getElementById("mainContent")?.focus?.();
    });
  };
  const searchHistoryRef = useRef<string[]>([]);
  const lastSavedSearch = useRef("");

  const [quickLook, setQuickLook] = useState<ApiTitle | null>(null),
    [browseSort, setBrowseSort] = useState<SortMode>("rating"),
    [browseGenre, setBrowseGenre] = useState<string | null>(null);

  const [keyboard, kb] = useState(false),
    [pulse, wake] = useState(0);

  /* Motion 2026 · OSD. Раньше onPointerMove звал wake() (setState → ререндер всего App)
     на каждое движение мыши: 60–120 ререндеров в секунду ради перезапуска одного таймера 3.5 с.
     Теперь таймер живёт в ref, сдвигается без ререндера, а показ OSD переключает только
     osd-состояние (лёгкая ветка). wake() остаётся для клавиш и кликов. */
  const osdTimer = useRef(0);
  const osdAwake = useRef(false);
  /** True while the OSD is visible because the user clicked the surface; also guards the wakeOsd race on that click. */
  const osdManualShowRef = useRef(false);
  /** pointerType of the last surface tap handled on pointerdown (touch/pen), so the following click does not toggle twice. */
  const surfaceTapRef = useRef("");
  /** Synced mirror of `visible` (true = OSD hidden) for handlers that run between renders. */
  const osdHiddenRef = useRef(!visible);
  osdHiddenRef.current = !visible;
  /** Timestamp until which OSD must stay visible regardless of pointer movement (manual show via surface click). */
  const osdHoldUntil = useRef(0);
  /* Polish · «Пропустить интро» (task-16б). Таймингов интро у бэкенда нет, поэтому кнопка живёт
     в OSD только у серий (isSeries), при включённой настройке skip_intro и в первые
     INTRO_WINDOW секунд воспроизведения. Ключ — id источника (<video key>), для которого интро
     уже пропущено: выбор запоминается до конца серии/перезапуска плеера. */
  const [introSkipped, setIntroSkipped] = useState<{ key: string; action: "skip" } | null>(null);
  const introSkippedRef = useRef<{ key: string; action: "skip" } | null>(null);
  const [skipNotice, setSkipNotice] = useState("");
  /** Polish · гасит синтетический click, который браузер шлёт после Enter/Space на role="slider" настройки. */
  const sliderKeyActedRef = useRef(false);
  const osdTick = () => {
    window.clearTimeout(osdTimer.current);
    // Пока видео не готово, OSD не прячем: иначе кнопка «Назад» перестаёт принимать клики.
    if (!videoReady) return;
    osdTimer.current = window.setTimeout(() => {
      osdTimer.current = 0;
      osdAwake.current = false;
      osd(false);
    }, 3500);
  };
  /** Движение мыши в плеере: показать OSD, если он скрыт, и перезапустить таймер 3.5 с без ререндера. */
  const wakeOsd = () => {
    if (osdManualShowRef.current) {
      // A click on the surface just asked to show the OSD; stray pointer movement must not re-hide it.
      osdManualShowRef.current = false;
      return;
    }
    if (Date.now() < osdHoldUntil.current) {
      // A click on the surface just asked to show the OSD; stray pointer movement must not re-hide it.
      if (playing && !paused && !end && osdAwake.current) osdTick();
      return;
    }
    if (!osdAwake.current) {
      osdAwake.current = true;
      osd(true);
    }
    if (playing && !paused && !end) osdTick();
  };

  const input = useRef<HTMLInputElement>(null),
    mainRef = useRef<HTMLDivElement>(null),
    savedScroll = useRef(0),
    videoRef = useRef<HTMLVideoElement>(null),
    savedAt = useRef(0),
    returnTo = useRef<HTMLElement[]>([]),
    historyRef = useRef<number[]>([]),
    sourceRequest = useRef(0),
    menuOrigin = useRef<HTMLElement | null>(null),
    menuOpenRef = useRef(false),
    menuPinnedRef = useRef(false),
    menuIdleTimer = useRef(0),
    hoverSuppress = useRef(false),
    lastPointer = useRef<{ x: number | null; y: number | null }>({ x: null, y: null }),
    hashFocusMemory = useRef<Record<string, string>>({}),
    hashReady = useRef(false),
    applyingHash = useRef(false),
    skipToRef = useRef<HTMLButtonElement | null>(null),
    lastHash = useRef("#/"),
    applyHashRef = useRef<() => void>(() => {}),
    prefsRef = useRef<KadrPrefs>(prefs),
    importRef = useRef<HTMLInputElement>(null),
    boardRef = useRef<HTMLDivElement>(null),
    subtitleRequest = useRef(0),
    subsUserPickedRef = useRef(false),
    subCuesRequest = useRef(0),
    subOffsetSaveTimer = useRef(0),
    subCuesTrackIdRef = useRef(""),
    searchRequest = useRef(0),
    startRequest = useRef(0),
    settingsRequest = useRef(0),
    playRequestRef = useRef(0),
    navIdxRef = useRef(0),
    replaceHashRef = useRef(false),
    filmsRef = useRef<FilmItem[]>([]),
    positionsRef = useRef<Map<string, ApiProgress>>(new Map()),
    favoriteIdsRef = useRef<Set<string>>(new Set()),
    subsEnabledRef = useRef(false);
  historyRef.current = history;
  subsEnabledRef.current = subsEnabled;
  prefsRef.current = prefs;

  /* ---- Player internals: progress persistence, autoplay-next, volume helpers ---- */
  const autoNextRef = useRef(true);
  const mutedRef = useRef(false);
  const volumeRef = useRef(0.7);
  const volumeWrapRef = useRef<HTMLDivElement>(null);
  const nextIndexRef = useRef(-1);
  const pendingPlayRef = useRef<{ titleId: string; episode?: { season: number; episode: number } } | null>(null);
  // Live index of the selected title: async flows (source load → autostart) run in an older closure.
  const idRef = useRef(0);
  idRef.current = id;
  // Smart home rails (task-61): GET /api/home/rails, reloaded when progress/favorites change (dataVersion).
  const [homeRails, setHomeRails] = useState<HomeRail[]>([]);
  // A card from a smart rail waiting to be opened once its title is in `films` (fresh closure).
  const [railIntent, setRailIntent] = useState<RailItem | null>(null);
  // task-65 (F6): «Расписание» + локальные напоминания о новых сериях (пока KADR открыт).
  // Объявлены в безусловной зоне хуков — до ранних return'ов.
  const [calendarRaw, setCalendarRaw] = useState<CalendarPayload | null>(null);
  const [calendarLoading, setCalendarLoading] = useState(false);
  const [calendarTick, setCalendarTick] = useState(0);
  const [calendarDayOverride, setCalendarDayOverride] = useState("");
  const calendarPollRef = useRef(0);
  const [calendarNow, setCalendarNow] = useState(() => localDay());
  const [calendarToast, setCalendarToast] = useState<ReminderToast | null>(null);
  const [airingInfo, setAiringInfo] = useState<{ id: string; info: AiringInfo } | null>(null);
  const railFetchRef = useRef<string | null>(null);
  const resolvingDeepLinkRef = useRef(false);
  const stackRef = useRef<string[]>([]);
  // Mirror of the current route stack for late callbacks (rAF / async) that must not act on a stale closure.
  stackRef.current = stack;
  // Player extras: native-event mirrors for Media Session handlers (set up once per source).
  const sourceRowsRef = useRef<SourceRow[]>([]);
  const sourceRef = useRef(0);
  const demoRef = useRef(false);
  const startNextRef = useRef<((i: number) => Promise<void> | void) | null>(null);
  const activeRowOverrideRef = useRef<SourceRow | null>(null);
  // task-52/53: онлайн-источник (прямой MP4/WebM или адаптивный HLS через hls.js). ref — синхронно для обработчиков; state — для перерисовки.
  const playingStreamRef = useRef<{ id: string; url: string; hls?: boolean } | null>(null);
  /** task-53: полный resolve-объект адаптивного потока (failover-кандидаты, startLevel, sid) для hls.js-сессии. */
  const onlineSpecRef = useRef<OnlinePlayback | null>(null);
  const [onlineSpecState, setOnlineSpecState] = useState<OnlinePlayback | null>(null);
  const onlineHandleRef = useRef<OnlinePlaybackHandle | null>(null);
  const onlineRuRef = useRef(ru);
  onlineRuRef.current = ru;
  // task-53: HLS/DASH-ветка. Для нативного MP4/WebM (onlineStream без hls) эффект ничего не делает —
  // прежний путь <video src={playUrl}> не затронут. Для HLS <video> монтируется без src, поток отдаёт hls.js (attachMedia).
  const hlsStreamKey = pluginsStream && pluginsStream.hls && pluginsStream.url ? `${pluginsStream.id}|${pluginsStream.url}` : "";
  useEffect(() => {
    const video = videoRef.current;
    const spec = onlineSpecRef.current;
    if (!hlsStreamKey || !video || !spec) return;
    let handle: OnlinePlaybackHandle | null = null;
    try {
      handle = mountOnlinePlayback(video, spec, {
        isRu: () => onlineRuRef.current,
        onError: (message) => setPlaybackError(message || ""),
        onReady: () => setVideoReady(true),
      });
      onlineHandleRef.current = handle;
    } catch (error) {
      setPlaybackError(error instanceof Error ? error.message : String(error));
    }
    return () => {
      try {
        handle?.destroy();
      } catch {
        /* noop */
      }
      if (onlineHandleRef.current === handle) onlineHandleRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hlsStreamKey]);
  const volDraggingRef = useRef(false);
  const lastProgressRef = useRef<{ itemId: string; position: number; duration: number; at: number }>({ itemId: "", position: 0, duration: 0, at: 0 });

  /* ---- Player extras (task-66/67/68): параметры, HUD, жесты, PiP/Cast ---- */
  // paramsOpen lives in a ref too: the keydown/hold effects are re-bound on every render, and a ref
  // never goes stale for OS-repeat events fired before React commits.
  const paramsOpenRef = useRef(false);
  const [paramsOpen, setParamsOpenState] = useState(false);
  const setParamsOpen = (open: boolean) => {
    paramsOpenRef.current = open;
    setParamsOpenState(open);
  };
  const sourcesOpenRef = useRef(false);
  const [sourcesOpen, setSourcesOpenState] = useState(false);
  const setSourcesOpen = (open: boolean) => {
    sourcesOpenRef.current = open;
    setSourcesOpenState(open);
  };
  const episodesOpenRef = useRef(false);
  const [episodesOpen, setEpisodesOpenState] = useState(false);
  const setEpisodesOpen = (open: boolean) => {
    episodesOpenRef.current = open;
    setEpisodesOpenState(open);
  };
  const [speedHud, setSpeedHud] = useState<{ id: number; text: string; sub: string } | null>(null);
  const speedHudTimer = useRef(0);
  const speedHudId = useRef(0);
  const [gestureHud, setGestureHud] = useState<{ id: number; kind: "seek" | "volume" | "brightness"; text: string; sub?: string; pct?: number } | null>(null);
  const gestureHudTimer = useRef(0);
  const gestureClearTimer = useRef(0);
  const gestureHudId = useRef(0);
  const [brightness, setBrightness] = useState(1);
  /* ---- task-70: timeline (chapters, intro/recap/credits segments, trickplay previews, credits teaser) ---- */
  const [timeline, setTimeline] = useState<TimelineData>(EMPTY_TIMELINE);
  const timelineRef = useRef(timeline);
  timelineRef.current = timeline;
  const seekTrackRef = useRef<HTMLButtonElement | null>(null);
  const [buffered, setBuffered] = useState<BufferedRange[]>([]);
  const [segmentNotice, setSegmentNotice] = useState("");
  const segmentNoticeTimer = useRef(0);
  const [chapterHud, setChapterHud] = useState("");
  const chapterHudTimer = useRef(0);
  const [creditsDone, setCreditsDone] = useState(false);
  const [nextEpTitles, setNextEpTitles] = useState<Record<string, string>>({});
  const nextEpTitleReq = useRef("");
  /* task-87: баннер следующей серии (`.kadr-next`) позиционируется над треком перемотки по реальной геометрии:
     `--pe-next-bottom` = расстояние от низа плеера до верха `.pe-seek-track` + зазор 10px; фокус при показе — на
     «Смотреть сейчас», при закрытии/отмене — обратно на Play/Pause. */
  const nextBannerRef = useRef<HTMLDivElement | null>(null);
  const nextBannerWasShownRef = useRef(false);
  const brightnessRef = useRef(1);
  brightnessRef.current = brightness;
  const [pipActive, setPipActive] = useState(false);
  const [fullscreenActive, setFullscreenActive] = useState(false);
  const [castAvailable, setCastAvailable] = useState(false);
  const gearRef = useRef<HTMLButtonElement | null>(null);
  const playerRef = useRef<HTMLElement | null>(null);
  const touchRef = useRef<{
    id: number;
    x: number;
    y: number;
    side: "left" | "right";
    mode: "tap" | "seek" | "volume" | "brightness" | "none";
    startTime: number;
    lastSeek: number;
    startVolume: number;
    startBright: number;
    moved: boolean;
  } | null>(null);
  const doubleTapRef = useRef<{ t: number; side: "left" | "right"; count: number; timer: number } | null>(null);
  const suppressClickRef = useRef(0);
  const holdSpeedRef = useRef<{ timer: number; rate: PlaybackSpeed } | null>(null);

  // Keep refs in sync with state so native/document listeners (pagehide, KeyM) read fresh values.
  mutedRef.current = muted;
  volumeRef.current = volume;
  // Детский режим (task-45): класс kadr-kids на <html> синхронизирован с состоянием (и сбрасывается, если PIN не задан).
  useEffect(() => {
    document.documentElement.classList.toggle("kadr-kids", kidsActive);
  }, [kidsActive]);
  // P3-фикс: доступ к настройкам в kids-режиме живёт только пока шит открыт; закрыли/ушли с вкладки — снова PIN.
  const settingsOpen = (stack[stack.length - 1] || "main") === "settingsSheet";
  useEffect(() => {
    if (!settingsOpen) setKidsSettingsUnlocked(false);
  }, [settingsOpen]);
  // v9 overlays: closed search returns focus to its sidebar opener; settings starts on its category.
  const v9SearchWasOpen = useRef(false);
  useEffect(() => {
    if (v9SearchOpen) {
      v9SearchWasOpen.current = true;
      return;
    }
    if (!v9SearchWasOpen.current) return;
    v9SearchWasOpen.current = false;
    const raf = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body) document.getElementById("v9nav--1")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [v9SearchOpen]);
  // v9 search overlay owns the keyboard while open: ↑/↓ cycle the field and the hits,
  // Enter opens the focused hit, Esc closes from anywhere, Tab stays inside the dialog.
  useEffect(() => {
    if (!v9SearchOpen) return;
    const onKey = (event: KeyboardEvent) => {
      const dialog = document.querySelector<HTMLElement>(".v9-search");
      if (!dialog) return;
      const k = event.key;
      const active = document.activeElement as HTMLElement | null;
      if (k === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setV9SearchOpen(false);
        setV9Query("");
        return;
      }
      if (k === "Tab") {
        const items = Array.from(dialog.querySelectorAll<HTMLElement>(`button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])`)).filter(
          (n) => n.getClientRects().length > 0,
        );
        if (!items.length) return;
        event.preventDefault();
        event.stopPropagation();
        const at = active ? items.indexOf(active) : -1;
        const next = at + (event.shiftKey ? -1 : 1);
        items[(next + items.length) % items.length]?.focus();
        return;
      }
      if (k === "ArrowDown" || k === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const field = document.getElementById("v9SearchInput") as HTMLInputElement | null;
        const hits = Array.from(dialog.querySelectorAll<HTMLElement>(".v9-search__hit"));
        if (!hits.length) return;
        const ring: HTMLElement[] = field ? [field, ...hits] : hits;
        const at = active ? ring.indexOf(active) : -1;
        if (at < 0) {
          ring[0]?.focus();
          return;
        }
        const next = ring[(at + (k === "ArrowDown" ? 1 : -1) + ring.length) % ring.length];
        next?.focus({ preventScroll: true });
        next?.scrollIntoView({ block: "nearest" });
        return;
      }
      if (k === "Enter" && active && active.classList.contains("v9-search__hit")) {
        event.preventDefault();
        event.stopPropagation();
        active.click();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [v9SearchOpen]);
  useEffect(() => {
    if (!v9Settings) return;
    const targetId = v9RemoteTab === "remote" ? "v9cat-remote" : "v9cat-general";
    const raf = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body || !active.closest(".v9-settings")) {
        document.getElementById(targetId)?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [v9Settings, v9RemoteTab]);
  // P3-фикс: «Плагины» (подключение онлайн-источников) в kids-режиме напрямую не открываются — как настройки,
  // они доступны только после родительского PIN; после ввода возвращаем на «Плагины».
  const kidsPluginsBlocked = (stack[stack.length - 1] || "main") === "main" && page === 5;
  useEffect(() => {
    // Ушли с «Плагинов» (или выключили kids) — доступ снова закрыт, следующий вход потребует PIN.
    if (!kidsPluginsBlocked) setKidsPluginsUnlocked(false);
  }, [kidsPluginsBlocked]);
  useEffect(() => {
    const readPrefs = (): boolean => {
      try {
        const raw = window.localStorage?.getItem("kadr.prefs");
        if (raw) {
          const parsed = JSON.parse(raw) as { autoplayNext?: unknown };
          if (typeof parsed?.autoplayNext === "boolean") return parsed.autoplayNext;
        }
      } catch {}
      return true;
    };
    const applyPrefs = () => {
      const value = readPrefs();
      autoNextRef.current = value;
    };
    applyPrefs();
    window.addEventListener("kadr:prefs", applyPrefs as EventListener);
    const onStorage = (event: StorageEvent) => {
      if (event.key === "kadr.prefs") applyPrefs();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("kadr:prefs", applyPrefs as EventListener);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const view = stack[stack.length - 1] || "main",
    playing = view === "player",
    home = page === 0,
    detail = view === "detail",
    active = stack.includes("detail") ? id : slide,
    selected = films[id],
    f = films[active] || selected,
    playlistDuration = selected ? selected[11] * 60 : 0,
    duration = videoDuration > 0 ? videoDuration : playlistDuration,
    pos = playing && videoReady ? videoTime : (history[id] ?? 0),
    end = duration > 0 && pos >= duration - 0.4;
  /* KADR · детский режим (task-45): рекомендации не запрашиваем для заблокированного тайтла,
     а на главной якоримся на разрешённом hero-тайтле, а не на произвольном films[slide]. */
  const kidsHomeIndex = ids.includes(slide) ? slide : (ids[0] ?? 0);
  const recTitleId = detail
    ? (kidsActive && f && !kidsFilmAllowed(f) ? null : (f?.[12] ?? null))
    : home
      ? (kidsActive ? (films[kidsHomeIndex]?.[12] ?? null) : (films[slide]?.[12] ?? null))
      : null;
  const discovery = useDiscovery();
  const recs = useRecommendations(recTitleId, dataVersion);
  const forYou = useForYou(`${dataVersion}:${page}`);
  /* KADR · детский режим (task-45): всё, что нельзя показывать/играть в Kids-режиме, блокируется здесь:
     заблокированная деталка (включая прямой deep-link) → заглушка, плеер → не монтируется. */
  // Заглушка показывается только когда открыта карточка/источники/плеер заблокированного тайтла,
  // а не на главной/списках (там films[active] может быть любым индексом — hero уже фильтруется отдельно).
  const kidsBlockedTitle = kidsActive && Boolean(f) && !kidsFilmAllowed(f) && (detail || stack.includes("player"));
  const kidsBlockedRoute = kidsActive && (
    kidsBlockedTitle ||
    stack.includes("player") ||
    Boolean(quickLook)
  );
  /** Выйти в детский каталог: закрыть слои, вернуть на главную (островок „детского“ не сбрасывает режим). */
  const kidsToCatalogue = () => {
    try {
      videoRef.current?.pause();
    } catch {}
    setQuickLook(null);
    setSourceRows([]);
    setSrc(0);
    route([]);
    setPage(0);
    const first = ids.includes(slide) ? slide : (ids[0] ?? 0);
    show(first);
    choose(first);
    requestAnimationFrame(() => document.getElementById("homePrimary")?.focus({ preventScroll: true }));
  };
  const activeSubtitle =
    subs > 0 && subs <= subtitleTracks.length ? subtitleTracks[subs - 1] : undefined;
  const subtitleLanguage = activeSubtitle
    ? (activeSubtitle.language || activeSubtitle.label || "SUB").toUpperCase()
    : "";
  const subtitlesActive = Boolean(subsEnabled && activeSubtitle);
  // task-69: offset in ms (positive = cues appear later). Stored in kadr.prefs (survives reload)
  // and mirrored to progress.subtitle_offset_ms while a title is playing.
  const subtitleOffsetMs = prefs.subtitleOffsetMs;
  const subOverlayRef = useRef<HTMLDivElement | null>(null);
  const subMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const transcriptBtnRef = useRef<HTMLButtonElement | null>(null);
  const subtitleOffsetRef = useRef(subtitleOffsetMs);
  subtitleOffsetRef.current = subtitleOffsetMs;
  // Forwards the rAF-computed active cue index to the transcript panel so its
  // aria-current follows the live <video> clock.
  const [subActiveIndex, setSubActiveIndex] = useState(-1);
  const subActiveIndexRef = useRef(-1);
  /* ---- task-71 (R14 «Для гиков»): playback statistics, A-B loop, time bookmarks ---- */
  const [abA, setAbA] = useState<number | null>(null);
  const [abB, setAbB] = useState<number | null>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const [bmOpen, setBmOpen] = useState(false);
  const [bmItems, setBmItems] = useState<HookBookmark[]>([]);
  const [bmLoading, setBmLoading] = useState(false);
  const [bmBusy, setBmBusy] = useState(false);
  const [bmError, setBmError] = useState("");
  const [hookNotice, setHookNotice] = useState("");
  const hookNoticeTimer = useRef(0);
  const abGuardRef = useRef(0);
  const abLoopCountRef = useRef(0);
  const statsTbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const statsPrevRef = useRef({ at: 0, frames: 0, fps: 0 });
  const bmToggleRef = useRef<HTMLButtonElement | null>(null);
  const statsToggleRef = useRef<HTMLButtonElement | null>(null);
  const bmBusyRef = useRef(false);
  const bmLoadedRef = useRef("");
  const bmTitleRef = useRef("");
  const bmRequestRef = useRef(0);
  const abRef = useRef<AbRange>({ aMs: null, bMs: null });
  abRef.current = { aMs: abA, bMs: abB };
  // title/source the live <video> belongs to (computed during render from current state)
  const hooksTargetNow = playbackTarget();
  const hooksSourceKey = playingStreamRef.current?.id ? `online:${playingStreamRef.current.id}` : sourceRows[source]?.id || hooksTargetNow?.itemId || "";
  const hooksTitleKey = hooksTargetNow?.titleId || "";
  const lang: "ru" | "en" = ru ? "ru" : "en";
  const genresOf = (index: number): string[] => {
    const list = films[index]?.[23] ?? [];
    return Array.from(new Set(list.map((genre) => genreLabel(genre, lang)).filter(Boolean)));
  };
  const genreKeysOf = (index: number): string[] => films[index]?.[25] ?? [];
  const seasonsText = (count: number): string =>
    ru
      ? `${count} ${seasonWord(count)}`
      : `${count} ${count === 1 ? "season" : "seasons"}`;
  const progressInfo = (index: number) => {
    const film = films[index];
    if (!film) return { pos: 0, total: 0, ratio: 0, left: 0 };
    const stored = positionsRef.current.get(film[12]);
    const pos = history[index] ?? 0;
    const storedTotal = stored?.duration_secs && stored.duration_secs > 0 ? stored.duration_secs : 0;
    const total = storedTotal || film[11] * 60;
    const ratio = pos > 0 && total > 0 ? Math.min(1, pos / total) : 0;
    return { pos, total, ratio, left: total > 0 ? Math.max(0, Math.ceil((total - pos) / 60)) : 0 };
  };
  const relatedFor = (focus: number, exclude: Set<number>): number[] => {
    const keys = new Set(genreKeysOf(focus));
    if (!keys.size) return [];
    return ids
      .filter((i) => i !== focus && !exclude.has(i))
      .map((i) => ({ i, shared: genreKeysOf(i).filter((key) => keys.has(key)).length }))
      .filter((entry) => entry.shared > 0)
      .sort(
        (a, b) =>
          b.shared - a.shared ||
          (films[b.i][24] ?? 0) - (films[a.i][24] ?? 0) ||
          Number(films[b.i][2]) - Number(films[a.i][2]) ||
          a.i - b.i,
      )
      .map((entry) => entry.i);
  };

  const navItems = [
    { label: t("Home", "Главная") },
    { label: t("Movies", "Фильмы") },
    { label: t("Series", "Сериалы") },
    { label: t("Mine", "Моё") },
    { label: t("Search", "Поиск") },
    { label: t("Plugins", "Плагины") },
  ];
  const ongoing = ids
    .filter((i) => {
      const { pos, total } = progressInfo(i);
      return pos > 0 && (total <= 0 || pos < total - 1);
    })
    .sort((a, b) => {
      const ua = positionsRef.current.get(films[a][12])?.updated_at || "";
      const ub = positionsRef.current.get(films[b][12])?.updated_at || "";
      if (ua !== ub) return ub.localeCompare(ua);
      return progressInfo(b).ratio - progressInfo(a).ratio;
    });

  const historyIds = ids
    .filter((i) => progressInfo(i).pos > 0)
    .sort((a, b) => {
      const ua = positionsRef.current.get(films[a][12])?.updated_at || "";
      const ub = positionsRef.current.get(films[b][12])?.updated_at || "";
      return ua !== ub ? ub.localeCompare(ua) : b - a;
    });
  const myTabs: [MyTab, string][] = [
    ["continue", t("Continue", "Продолжить")],
    ["favorites", t("Favorites", "Избранное")],
    ["watchlist", t("Watch later", "Смотреть позже")],
    ["history", t("History", "История")],
  ];
  const serverSearchMatches = page === 4 && searchIdsFor === query.trim();
  const results =
    page === 3
      ? myTab === "continue"
        ? ongoing
        : myTab === "favorites"
          ? (kidsActive ? list.filter((i) => ids.includes(i)) : list)
          : myTab === "watchlist"
            ? []
            : historyIds
      : page === 4
        ? serverSearchMatches
          ? (kidsActive ? searchIds.filter((i) => ids.includes(i)) : searchIds)
          : []
        : ids.filter((i) =>
            page === 1 ? films[i][16] === "movie" : films[i][16] === "series",
          );
  /** Избранное, видимое в текущем режиме: в детском — только разрешённые тайтлы. */
  const favoriteIndexes = kidsActive ? list.filter((i) => ids.includes(i)) : list;

  const [lanRemote, setLanRemote] = useRemoteEnabled();
  /** v9: навигация с телефонного пульта (nav_up/down/left/right/ok/back/home). */
  useV9RemoteNav(lanRemote);
  /** v9: глобальный поиск из левой панели — локальный каталог + TMDB. */
  const v9LocalHits = (() => {
    const out: V9LocalHit[] = [];
    for (const i of ids) {
      const m = films[i];
      if (!m) continue;
      out.push({
        source: "local",
        index: i,
        id: m[12],
        title: ru ? m[1] || m[0] : m[0] || m[1],
        original: m[0],
        kind: m[16],
        year: m[2] === "—" ? "" : m[2],
        rating: typeof m[24] === "number" ? m[24] : null,
        poster: m[20],
        genres: genresOf(i),
        synopsis: (ru ? m[9] : m[8]) || "",
      });
    }
    return out;
  })();
  const v9Search = useV9Search(
    v9SearchOpen ? v9Query : page === 4 ? query : "",
    v9LocalHits,
    ru ? "ru" : "en",
  );
  const v9OpenHit = (hit: V9SearchHit) => {
    if (hit.source === "local") {
      setV9SearchOpen(false);
      setV9Query("");
      open("detail", hit.index);
      return;
    }
    const remote: ApiTitle = {
      id: "tmdb:" + hit.kind + ":" + hit.tmdb_id,
      kind: hit.kind === "tv" ? "series" : "movie",
      title: { ru: hit.title, en: hit.title },
      original_title: hit.original_title || null,
      year: hit.year ?? null,
      rating: null,
      genres: [],
      synopsis: hit.overview ? { ru: hit.overview, en: hit.overview } : null,
    };
    setV9SearchOpen(false);
    openRemoteTitle(remote);
  };
  function focus(k: string) {
    // The target may mount a few frames later (sheet just opened, hash applied):
    // try across two frames so deep links and "Добавить папку" land reliably.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = document.getElementById(k);
        el?.focus({ preventScroll: k === "setting3" });
      });
    });
  }
  function focusContent() {
    requestAnimationFrame(() => {
      const target = page === 0
        ? document.getElementById("homePrimary")
        : page === 4
          ? document.getElementById("query")
          : mainRef.current?.querySelector<HTMLElement>("button[data-row], a[href][data-row], input[data-row], select[data-row], textarea[data-row], [tabindex][data-row]");
      target?.focus();
    });
  }
  // Pointer/keyboard modality sync: when a stale keyboard focus ring is still sitting on
  // one card (or hero button) and the mouse hovers a different card, move focus to the
  // hovered card. Otherwise two films look "selected" at once — one with the ring, one
  // lifted by hover. Never touches inputs, the search overlay or detail controls.
  useEffect(() => {
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType && event.pointerType !== "mouse") return;
      const target = event.target as Element | null;
      const card = target?.closest?.(".nx-card");
      if (!(card instanceof HTMLElement)) return;
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || active === card) return;
      if (!active.matches(":focus-visible")) return;
      if (active.closest("input, textarea, select, [contenteditable], .v9-search, .detail-layer, .sheet, dialog")) return;
      if (!active.closest(".main-pane")) return;
      // A scripted focus move inherits :focus-visible while the last input was a keyboard,
      // so a mouse hover would keep the keyboard ring. Blur first and ask for a pointer focus.
      active.blur();
      card.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
    };
    document.addEventListener("pointerover", onPointerOver, true);
    return () => document.removeEventListener("pointerover", onPointerOver, true);
  }, []);

  /* ---- Navigation panel ------------------------------------------------
     Two states share one surface:
       • preview (pointer only) — page keeps focus, stays interactive, is not
         modal; it folds away as soon as the pointer leaves the edge/panel.
       • open (click, remote, or a key pressed during preview) — persistent,
         modal, focus walks the panel and returns to where it came from.       */
  const EDGE_ZONE = 12;
  const clearMenuIdle = () => {
    if (menuIdleTimer.current) {
      window.clearTimeout(menuIdleTimer.current);
      menuIdleTimer.current = 0;
    }
  };
  const setPinned = (v: boolean) => {
    menuPinnedRef.current = v;
    setMenuPinned(v);
  };
  const setMenuState = (v: boolean) => {
    menuOpenRef.current = v;
    setMenuOpen(v);
  };
  const armPreviewIdle = () => {
    clearMenuIdle();
    menuIdleTimer.current = window.setTimeout(() => {
      menuIdleTimer.current = 0;
      // Resting in the edge zone without touching the panel: the preview folds away.
      const px = lastPointer.current.x;
      if (menuOpenRef.current && !menuPinnedRef.current && (px == null || px <= EDGE_ZONE)) dismissPreview();
    }, 800);
  };
  /** Fold a hover preview away without touching page focus. */
  function dismissPreview() {
    clearMenuIdle();
    setPinned(false);
    setMenuState(false);
    // Preview never takes focus; if anything of the layer had picked it up,
    // hand it back to where it was (never to <body>).
    const layer = document.getElementById("sideDrawer");
    if (layer && document.activeElement instanceof HTMLElement && layer.contains(document.activeElement)) {
      const origin = menuOrigin.current;
      if (origin && origin.isConnected) origin.focus({ preventScroll: true });
      else focus("menuToggle");
    }
  }
  /** Open as a persistent, modal menu and focus the current section. */
  /** task-40: посадить фокус в «Дымку» после её открытия/пина. Под reduced-motion слой
   *  становится видимым не синхронно (visibility-transition), и одиночный rAF-focus() молча
   *  теряется → activeElement остаётся BODY, первый ↓ попадает на крестик. Пробуем несколько
   *  кадров подряд, пока фокус не окажется внутри меню. Если пользователь уже перевёл фокус
   *  на другой элемент страницы сам — не перебиваем. */
  const focusDrawerWhenReady = (origin: HTMLElement | null) => {
    let left = 6;
    const step = () => {
      if (!menuOpenRef.current) return;
      const layer = document.getElementById("sideDrawer");
      if (!layer) return;
      const active = document.activeElement as HTMLElement | null;
      if (active && layer.contains(active)) return; // уже в меню (или пользователь выбрал сам)
      if (active && active !== document.body && active !== origin && !active.closest(".kadr-drawer-layer")) return; // пользователь сам ушёл на страницу
      const target = document.getElementById("nav" + page) || document.getElementById("nav0");
      if (target && target.isConnected && !target.closest("[inert]")) {
        try {
          target.focus({ preventScroll: true });
        } catch {
          /* слой ещё не participable — повторим на следующем кадре */
        }
      }
      if (left-- > 0) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  function openMenu() {
    clearMenuIdle();
    hoverSuppress.current = false;
    const origin = document.activeElement as HTMLElement | null;
    menuOrigin.current = origin && origin.id !== "menuToggle" ? origin : null;
    setPinned(true);
    setMenuState(true);
    focusDrawerWhenReady(origin);
  }
  /** Open as a preview because the pointer touched the edge zone. */
  function openMenuByHover() {
    if (hoverSuppress.current || menuOpenRef.current) return;
    if (playing || view !== "main" || detail || settingsSheet || quickLook) return;
    const active = document.activeElement as HTMLElement | null;
    if (!menuOpenRef.current) menuOrigin.current = active && active !== document.body ? active : null;
    setPinned(false);
    setMenuState(true);
    armPreviewIdle();
  }
  /** Close explicitly. Focus returns to the opener unless told otherwise. */
  function closeMenu(restoreFocus = true) {
    clearMenuIdle();
    setPinned(false);
    setMenuState(false);
    // An explicit close must not bounce straight back into a preview while the
    // pointer still rests in the edge zone; leaving the zone re-arms hover.
    hoverSuppress.current = restoreFocus && lastPointer.current.x != null && lastPointer.current.x <= EDGE_ZONE;
    if (!restoreFocus) return;
    const origin = menuOrigin.current;
    requestAnimationFrame(() => {
      // After a preview → key pin, the opener may be any page control that is
      // still on screen; give it focus back. When navigation just happened the
      // page has already focused its first control, which counts as restored.
      const active = document.activeElement as HTMLElement | null;
      const alreadyOnPage = active && active !== document.body && !active.closest("#sideDrawer") && !active.closest(".kadr-drawer-layer");
      if (origin && origin.isConnected) origin.focus({ preventScroll: true });
      else if (alreadyOnPage) return;
      else focus("menuToggle");
    });
  }
  /** Promote a hover preview into the real menu (pointer press or a remote key). */
  function pinMenu(_byPointer: boolean) {
    if (menuPinnedRef.current) return;
    clearMenuIdle();
    hoverSuppress.current = false;
    const origin = document.activeElement as HTMLElement | null;
    setPinned(true);
    // task-40: единая посадка фокуса для обоих путей (клик по потемневшему скриму превью или
    // клавиша из превью): нажатая кнопка панели сама получает фокус (шаг видит active внутри
    // меню и выходит), а при клике по пустому месту или клавише — фокус уходит на текущий пункт.
    focusDrawerWhenReady(origin);
  }
  /** Hover preview (not yet promoted to the persistent menu). */
  const isPreview = () => menuOpenRef.current && !menuPinnedRef.current;
  /* ---- Genre / sort listboxes: open, move with ↑/↓/Home/End, commit, cancel ---- */
  function openMenuSelect(id: string, activeIndex: number) {
    setOpenSelect(id);
    requestAnimationFrame(() => {
      const options = document.querySelectorAll<HTMLElement>("#" + id + "-list .menu-select-opt");
      options[Math.max(0, Math.min(options.length - 1, activeIndex))]?.focus();
    });
  }
  /** Remember which control opened the current page so browser Back returns focus there. */
  const rememberFocus = () => {
    const h = window.location.hash || "#/";
    const a = document.activeElement as HTMLElement | null;
    if (a && a.id) hashFocusMemory.current[h] = a.id;
  };
  function go(p: number) {
    if (p === 6) {
      savedScroll.current = 0;
      setMyTab("continue");
      p = 3;
    }
    rememberFocus();
    const wasPinned = menuPinnedRef.current;
    closeMenu(false);
    menuOrigin.current = null;
    hoverSuppress.current = wasPinned;
    const samePage = p === page && p === 3;
    const commit = () => {
      route([]);
      setQuickLook(null);
      if (p !== page) {
        setBrowseGenre(null);
        setBrowseSort("rating");
      }
      if (p !== 4) setSearchCommitted(false);
      savedScroll.current = 0;
      setTopScrolled(false);
      setPage(p);
    };
    // Motion 2026: смена страницы — View Transition (redesign.css, .main-pane → kadr-page).
    // Синхронный commit внутри startViewTransition: закрытие «Фолианта» и новый view попадают в один кадр.
    // При reduced-motion/без API runViewTransition просто вызовет commit без анимации.
    const settleScroll = () => {
      if (mainRef.current) mainRef.current.scrollTop = 0;
    };
    // task-35: фокус после перехода через «Дымку». Раньше он ставился одним rAF сразу после
    // commit — а фокус ещё сидел на закрывающейся кнопке «Фолианта» (или Chrome сбрасывал его на
    // <body> при снятии ::view-transition-снимков), и после перехода оставался BODY: следующее
    // ↓/Tab вело на skip-link/МЕНЮ. Теперь:
    //   • сажаем фокус на цель НОВОЙ страницы (query / homePrimary / первый data-row контрол main-pane),
    //     как только она появилась в DOM, и не считаем «посадкой» фокус внутри закрывающейся панели;
    //   • повторяем в rAF, пока фокус не окажется на странице (или не выйдет общий дедлайн);
    //   • после vt.finished запускаем ещё один проход — Chrome может сбросить фокус при снятии снимков;
    //   • если пользователь уже перевёл фокус на элемент страницы сам — не перебиваем.
    const inDrawer = (el: Element | null) => !!el && !!el.closest("#sideDrawer, .kadr-drawer-layer");
    const land = (tt: number) => {
      settleScroll();
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body && !inDrawer(active)) return;
      let target: HTMLElement | null = null;
      if (tt === 4) target = document.getElementById("query");
      else if (tt === 0) target = document.getElementById("homePrimary");
      else target = mainRef.current?.querySelector<HTMLElement>("button[data-row], a[href][data-row], input[data-row], select[data-row], textarea[data-row], [tabindex][data-row]") ?? null;
      if (target && target.isConnected && !target.closest("[inert]")) target.focus({ preventScroll: true });
    };
    const onPage = () => {
      const a = document.activeElement as HTMLElement | null;
      return !!a && a !== document.body && !inDrawer(a);
    };
    let vtDone = false;
    let rafId = 0;
    const deadline = performance.now() + 700;
    const tick = () => {
      land(p);
      // Пока VT идёт — каждый кадр проверяем снова: Chrome может вернуть фокус на <body> при
      // обновлении снимков, тогда следующий кадр посадит его обратно. После finished достаточно
      // одного подтверждающего кадра с фокусом на странице.
      if ((vtDone && onPage()) || performance.now() > deadline) return;
      rafId = requestAnimationFrame(tick);
    };
    const arm = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(tick);
    };
    if (samePage) {
      commit();
      vtDone = true;
      arm();
      return;
    }
    const vt = runViewTransition(() => flushSync(commit));
    arm();
    if (!vt.started) {
      // reduced-motion/без API/скрытая вкладка: мгновенная смена, посадка по rAF.
      vtDone = true;
      return;
    }
    vt.finished.then(() => {
      vtDone = true;
      // Chrome мог сбросить фокус на <body> в момент снятия снимков — посадка продолжится в кадрах tick().
      arm();
    });
  }
  function open(v: string, i = id) {
    // Детский режим (task-45): источники/плеер заблокированного тайтла не открываем — показываем заглушку.
    if (kidsRef.current && v === "player" && !kidsFilmAllowed(filmsRef.current[i])) {
      choose(i);
      route([...stack.filter((s) => s !== "player"), "detail"]);
      return;
    }
    rememberFocus();
    closeMenu(false);
    // Leaving the menu for a page: the opener must not pull focus back when the
    // navigation's own focus script runs.
    menuOrigin.current = null;
    setQuickLook(null);
    if (v === "player" && playingStreamRef.current) {
      // Повторный онлайн-поток не должен переиспользовать прошлый URL или начать локальный файл.
      if (pluginsStream) playingStreamRef.current = null;
      onlineSpecRef.current = null;
      setOnlineSpecState(null);
      setPluginsStream(null);
    }
    setSourcesOpen(false);
    setEpisodesOpen(false);
    if (v === "detail" || v === "player") choose(i);
    // A hit clicked inside the v9 search overlay unmounts with it: Back belongs on the sidebar search button.
    const openerEl = document.activeElement as HTMLElement | null;
    returnTo.current.push(
      openerEl && openerEl.closest(".v9-search") ? (document.getElementById("v9nav--1") || openerEl) : (openerEl as HTMLElement),
    );
    // P3-фикс: при входе в настройки в kids-режиме доступ закрыт до верного PIN (если уже разблокировали в этой сессии — оставляем).
    if (v === "settingsSheet" && kidsRef.current) setKidsSettingsUnlocked(false);
    // task-75: shared element только для входа «полка → деталка» (не для вложенных переходов и не при уже открытой деталке).
    const sharedArt = v === "detail" && view === "main" && !stack.includes("detail") ? sharedShelfArt(document.activeElement) : null;
    const commit = () => {
    route([...stack, v]);
    if (v === "detail" && films[i]) {
      savedScroll.current = mainRef.current?.scrollTop ?? 0;
      setDetailTab(films[i][16] === "series" ? "episodes" : "about");
      setTopScrolled(false);
      requestAnimationFrame(() => {
        if (mainRef.current) mainRef.current.scrollTop = 0;
        document.querySelector(".detail-layer")?.scrollTo(0, 0);
      });
    }
    // The opened layer renders on the next commit: move focus once it exists.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (v === "detail") {
          document.getElementById("primary")?.focus({ preventScroll: true });
          return;
        }
        if (v === "player") {
          // Онлайн-поток: фокус на кнопке «Назад» плеера, чтобы Enter не запустил локальный файл.
          document.getElementById(playingStreamRef.current ? "playerBack" : "pause")?.focus();
          return;
        }
        let target: HTMLElement | null = null;
        if (v === "settingsSheet") {
          // P3-фикс: в kids-режиме настройки за PIN-гейтом — фокус на кнопке гейта, а не на скрытой строке «Язык».
          target =
            document.getElementById("kidsSettingsUnlock") ||
            document.getElementById("setting0") ||
            document.getElementById("settingsclose");
        }
        target?.focus({ preventScroll: true });
      });
    });
    };
    if (sharedArt) {
      // Motion 2026 · task-75: выбранный постер/кадр «перетекает» в арт деталки (runSharedViewTransition:
      // имя kadr-share только у пары source→target и только на время перехода; без API/reduced — мгновенный commit).
      runSharedViewTransition({
        source: sharedArt,
        update: () => flushSync(commit),
        target: sharedDetailArt,
      });
      return;
    }
    commit();
  }
  /** Прямой запуск по «Смотреть»/«Продолжить»: плеер открывается сразу в состоянии загрузки; локальный файл —
   *  если он есть у тайтла, иначе автоматически подбирается и запускается онлайн-источник. Панель/лист выбора
   *  источников при обычном запуске не открываются — только по явному «Источники» / вкладке. */
  async function playTitle(index: number, opts: { episode?: { season: number; episode: number } } = {}) {
    const film = filmsRef.current[index];
    const titleId = film?.[12];
    if (!film || !titleId) return;
    if (kidsRef.current && !kidsFilmAllowed(film)) {
      open("detail", index);
      return;
    }
    show(index);
    const request = ++playRequestRef.current;
    try { videoRef.current?.pause(); } catch {}
    startRequest.current += 1;
    playingStreamRef.current = null;
    onlineSpecRef.current = null;
    setOnlineSpecState(null);
    setPluginsStream(null);
    setVideoTime(0);
    setVideoDuration(0);
    setVideoReady(false);
    setPlaybackError("");
    subtitleRequest.current += 1;
    setSubtitleTracks([]);
    caption(0);
    setNextCountdown(null);
    nextIndexRef.current = -1;
    setSourcesOpen(false);
    setEpisodesOpen(false);
    pause(false);
    osd(true);
    wake((p) => p + 1);
    open("player", index);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (request === playRequestRef.current) document.getElementById("playerBack")?.focus({ preventScroll: true });
      });
    });
    try {
      const data = await api<{ items: SourceRow[]; hint: string }>(
        `/api/titles/${encodeURIComponent(titleId)}/sources`,
      );
      if (request !== playRequestRef.current) return;
      const rows = Array.isArray(data.items) ? data.items : [];
      setSourceRows(rows);
      setSourceHint(data.hint ?? "");
      if (!demoRef.current) {
        const playable = rows.map((row, i) => ({ row, i })).filter((x) => x.row && x.row.playable);
        if (playable.length > 0) {
          const want = opts.episode;
          let chosen = want
            ? playable.find((x) => x.row.season === want.season && x.row.episode === want.episode)
            : playable.find((x) => x.row.season === film[18] && x.row.episode === film[19]);
          if (!chosen) chosen = playable[0];
          activeRowOverrideRef.current = null;
          setSrc(chosen.i);
          void startNext(chosen.i, rows);
          return;
        }
      }
    } catch {
      if (request !== playRequestRef.current) return;
    }
    startOnlineForFilm(film, request, titleId, opts.episode);
  }
  /** Автоподбор онлайн-источника для request-токена playTitle: плеер уже открыт в состоянии загрузки. */
  function startOnlineForFilm(
    film: FilmItem | undefined,
    request: number,
    titleId: string,
    episode?: { season: number; episode: number },
  ) {
    const title = film ? (ru ? film[1] : film[0]) || film[0] || film[1] || "" : "";
    const originalTitle = film ? (ru ? film[0] : film[1]) || "" : "";
    const targetEpisode =
      episode ??
      (film?.[16] === "series" && film[18] != null && film[19] != null
        ? { season: film[18], episode: film[19] }
        : undefined);
    void (async () => {
      try {
        for await (const result of resolveOnlineStreams({
          title,
          originalTitle,
          year: film && film[2] && film[2] !== "—" ? film[2] : undefined,
          titleId,
          ru,
          t,
          episode: targetEpisode,
          series: film?.[16] === "series",
          kind: film?.[16] === "series" ? "series" : film?.[16] === "movie" ? "movie" : undefined,
        })) {
          if (request !== playRequestRef.current) return;
          if (!stackRef.current.includes("player")) return;
          if (result.kind === "error") {
            setPlaybackError(result.message);
            return;
          }
          // ТВ-режим: телефон — только пульт, поток уходит на телевизор и локально не запускается.
          const tvMode = tvCastRef.current.armed && tvCastRef.current.linked;
          // Запускаем поток и ждём реального старта: если источник не грузится, пробуем следующий.
          const beforeSrc = videoRef.current?.currentSrc || "";
          watchOnline(result.stream);
          if (tvMode) return;
          const started = await waitForOnlineStart(request, beforeSrc);
          if (request !== playRequestRef.current) return;
          if (started) return;
          try {
            videoRef.current?.pause();
          } catch {}
        }
      } catch (error) {
        if (request !== playRequestRef.current) return;
        if (!stackRef.current.includes("player")) return;
        setPlaybackError(localizeError(error, ru, "playback"));
      }
    })();
  }
  /** Ждём, пока у <video> появится новый src и пойдёт время; иначе через timeoutMs пробуем другой источник. */
  function waitForOnlineStart(request: number, beforeSrc: string, timeoutMs = 5500): Promise<boolean> {
    return new Promise((resolve) => {
      const started = performance.now();
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        window.clearInterval(timer);
        resolve(ok);
      };
      const timer = window.setInterval(() => {
        if (request !== playRequestRef.current || !stackRef.current.includes("player")) {
          finish(false);
          return;
        }
        const v = videoRef.current;
        const srcChanged = !!v && !!v.currentSrc && v.currentSrc !== beforeSrc;
        if (v && srcChanged && v.readyState >= 2 && v.currentTime > 0.15) {
          finish(true);
          return;
        }
        if (performance.now() - started > timeoutMs) finish(false);
      }, 250);
    });
  }
  async function loadSources(titleId: string) {
    const request = ++sourceRequest.current;
    setSourcesLoading(true);
    setSourceRows([]);
    setSourceHint("");
    activeRowOverrideRef.current = null;
    setSrc(0);
    try {
      const data = await api<{ items: SourceRow[]; hint: string }>(
        `/api/titles/${encodeURIComponent(titleId)}/sources`,
      );
      if (request !== sourceRequest.current) return;
      setSourceRows(data.items);
      setSourceHint(data.hint);
      // Cold deep-link into the player: start the first playable row as soon as sources arrive.
      const pending = pendingPlayRef.current;
      const wantPendingEpisode = pending && "episode" in pending ? pending.episode : undefined;
      if (pending && pending.titleId === titleId && data.items.some((item) => item.playable) && !demo) {
        pendingPlayRef.current = null;
        // Smart rail «Следующая серия»: start the concrete SxxEyy the card promised.
        const want = wantPendingEpisode;
        let chosen = want ? data.items.findIndex((item) => item.season === want.season && item.episode === want.episode && item.playable) : -1;
        if (chosen < 0 && want) chosen = data.items.findIndex((item) => item.playable);
        if (chosen < 0) {
          chosen = data.items.findIndex((item) => item.playable);
          const picked = data.items[chosen];
          if (picked && picked.season != null && picked.episode != null) {
            // Requested episode is not among playable sources: remember the fallback so its progress is saved
            // under the right episode instead of the previous one still in sourceRows.
            activeRowOverrideRef.current = picked;
            setPlaybackItem(`${titleId}:s${String(picked.season).padStart(2, "0")}e${String(picked.episode).padStart(2, "0")}`);
          }
        }
        if (chosen >= 0) void startNext(chosen, data.items);
      } else if (pending && pending.titleId === titleId) {
        // Deep-link в плеер без локального файла: подбираем и запускаем онлайн-источник сами,
        // не открывая панель выбора источников.
        pendingPlayRef.current = null;
        const film = filmsRef.current.find((m) => m[12] === titleId);
        const token = ++playRequestRef.current;
        startOnlineForFilm(film, token, titleId, wantPendingEpisode);
      }
    } catch (error) {
      if (request !== sourceRequest.current) return;
      setSourceRows([]);
      setSourceHint(localizeError(error, ru, "sources"));
      const pendingFail = pendingPlayRef.current;
      if (pendingFail && pendingFail.titleId === titleId) {
        const wantFail = "episode" in pendingFail ? pendingFail.episode : undefined;
        pendingPlayRef.current = null;
        const film = filmsRef.current.find((m) => m[12] === titleId);
        const token = ++playRequestRef.current;
        startOnlineForFilm(film, token, titleId, wantFail);
      }
    } finally {
      if (request === sourceRequest.current) setSourcesLoading(false);
    }
  }
  async function loadSubtitleTracks(sourceId: string) {
    const request = ++subtitleRequest.current;
    try {
      const data = await api<{ items: SubtitleTrack[] }>(
        `/api/play/${encodeURIComponent(sourceId)}/subtitles`,
      );
      if (request !== subtitleRequest.current) return;
      // Broken sidecars are listed by the backend with ok:false; never render or fetch them.
      const tracks = (Array.isArray(data.items) ? data.items : []).filter(
        (track) => track && typeof track.id === "string" && track.id.length > 0 && (track as SubtitleTrack & { ok?: boolean }).ok !== false,
      );
      setSubtitleTracks(tracks);
      setSubCuesTrackId("");
      // Auto-enable subtitles on the first track when the user has never turned them off
      // manually; otherwise respect the choice stored in settings (subtitles_enabled).
      if (tracks.length > 0) {
        // Default track: first plain `subtitles` track (preferring the user's preferred
        // subtitle language), never an audio-description track silently.
        const preferred = (prefsRef.current as unknown as { preferredSubtitleLanguage?: string }).preferredSubtitleLanguage || "";
        const plain = tracks.filter((tr) => (tr.type || "subtitles") === "subtitles" && !tr.sdh);
        const pick = (plain.find((tr) => preferred && (tr.language || "").toLowerCase() === preferred.toLowerCase()) || plain[0] || tracks[0]);
        const defaultIndex = Math.max(1, tracks.indexOf(pick) + 1);
        if (subsEnabledRef.current) caption(defaultIndex);
        else if (!subsUserPickedRef.current) {
          subsEnabledRef.current = true;
          setSubsEnabled(true);
          caption(defaultIndex);
        } else caption(0);
      } else caption(0);
    } catch {
      if (request !== subtitleRequest.current) return;
      setSubtitleTracks([]);
      setSubCuesTrackId("");
      caption(0);
    }
  }

  /* ---- task-69: subtitles — track selection, sync offset, transcript cues ---- */
  /** Select a track (index 1..N) or null to turn subtitles off. Offset is kept across track changes. */
  function selectSubtitleTrack(trackId: string | null) {
    const index = trackId ? subtitleTracks.findIndex((tr) => tr.id === trackId) : -1;
    const next = index >= 0 ? index + 1 : 0;
    subsUserPickedRef.current = true;
    caption(next);
    const enabled = next > 0;
    setSubsEnabled(enabled);
    subsEnabledRef.current = enabled;
    void patchSettings({ subtitles_enabled: enabled });
    // Near the opened popover, move focus to the OSD CC button after picking "Off"
    // (the chosen option stays focusable for picking another track); Esc always returns focus.
    if (next > 0) {
      window.requestAnimationFrame(() => {
        const sel = document.querySelector<HTMLElement>(".kadr-subs-menu .kadr-sm-opt[aria-selected='true']");
        sel?.focus({ preventScroll: true });
      });
    }
  }
  /** Close the subtitle popover; restore focus to the OSD CC button unless told otherwise. */
  function closeSubsMenu(restoreFocus = true) {
    setSubsMenuOpen(false);
    if (restoreFocus) window.requestAnimationFrame(() => subMenuBtnRef.current?.focus({ preventScroll: true }));
  }
  function closeTranscript(restoreFocus = true) {
    setTranscriptOpen(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() => {
        const target = transcriptBtnRef.current && document.body.contains(transcriptBtnRef.current) ? transcriptBtnRef.current : subMenuBtnRef.current;
        target?.focus({ preventScroll: true });
      });
    }
  }
  function keepOsdAlive() {
    if (osdHiddenRef.current) {
      osdHiddenRef.current = false;
      osd(true);
    }
    osdAwake.current = true;
    osdManualShowRef.current = true;
    osdHoldUntil.current = Date.now() + 1800;
    if (playing) osdTick();
  }

  /* ---- task-71 (R14 «Для гиков»): stats, A-B loop, bookmarks -------------------------------- */
  const AB_MIN_MS = 300; // minimal loop length: guards against a≈b endless seeking
  const AB_COOLDOWN_MS = 250;
  function flashHookNotice(text: string) {
    setHookNotice(text);
    window.clearTimeout(hookNoticeTimer.current);
    hookNoticeTimer.current = window.setTimeout(() => setHookNotice(""), 2600);
  }
  /** Remember A (loop start) at the current position. */
  function markAb(which: "a" | "b") {
    const video = videoRef.current;
    const ms = Math.max(0, Math.round((video && Number.isFinite(video.currentTime) ? video.currentTime : videoTime) * 1000));
    abGuardRef.current = 0;
    if (which === "a") {
      if (abB != null && abB - ms < AB_MIN_MS) {
        setAbB(null);
        flashHookNotice(t(`A — ${formatHookClock(ms)}. B was cleared: it must stay at least 0.3 s after A`, `A — ${formatHookClock(ms)}. Точка B сброшена: она должна быть минимум на 0.3 с позже A`));
      } else {
        flashHookNotice(t(`A remembered — ${formatHookClock(ms)}`, `Точка A запомнена — ${formatHookClock(ms)}`));
      }
      setAbA(ms);
      return;
    }
    if (abA == null) {
      flashHookNotice(t("Set point A first (Shift+A) — it is the loop start", "Сначала задайте точку A (Shift+A) — это начало повтора"));
      return;
    }
    if (ms - abA < AB_MIN_MS) {
      flashHookNotice(t(`B is too close to A (${formatHookClock(abA)}): move at least 0.3 s forward`, `B слишком близко к A (${formatHookClock(abA)}): отступите минимум на 0.3 с вперёд`));
      return;
    }
    setAbB(ms);
    flashHookNotice(t(`B remembered — ${formatHookClock(ms)}. Loop A–B is on`, `Точка B запомнена — ${formatHookClock(ms)}. Повтор A–B включён`));
  }
  function resetAb() {
    abGuardRef.current = 0;
    setAbA(null);
    setAbB(null);
    flashHookNotice(t("A–B loop reset", "Повтор A–B сброшен"));
  }
  /** Toggle the statistics overlay (never moves focus; refresh is driven by an effect below). */
  function toggleStats() {
    // v10: статистика — отдельная поверхность; шит «Параметры» уступает ей кадр.
    if (!statsOpen) setParamsOpen(false);
    setStatsOpen((v) => !v);
  }
  /** Snapshot of everything the «Статистика» panel shows; null when the <video> is not mounted. */
  function samplePlayerStats(): PlayerStatsSnapshot | null {
    const video = videoRef.current;
    if (!video) return null;
    const src = video.currentSrc || video.src || "";
    const isLocal = /\/api\/play\//.test(src);
    let totalFrames: number | null = null;
    let droppedFrames: number | null = null;
    let corruptedFrames: number | null = null;
    if (typeof video.getVideoPlaybackQuality === "function") {
      try {
        const q = video.getVideoPlaybackQuality() as VideoPlaybackQuality & { corruptedVideoFrames?: number };
        totalFrames = q.totalVideoFrames;
        droppedFrames = q.droppedVideoFrames;
        corruptedFrames = q.corruptedVideoFrames ?? null;
      } catch {}
    }
    // fps: derive from the growth of totalVideoFrames between two samples while playing
    let fps = 0;
    const nowMs = performance.now();
    if (totalFrames != null) {
      const prev = statsPrevRef.current;
      const dt = (nowMs - prev.at) / 1000;
      if (prev.frames > 0 && totalFrames > prev.frames && dt > 0.25 && dt < 3 && !video.paused) {
        const inst = Math.min(240, (totalFrames - prev.frames) / dt);
        prev.fps = prev.fps > 0 ? prev.fps * 0.6 + inst * 0.4 : inst;
      }
      if (video.paused) prev.fps = 0;
      prev.at = nowMs;
      prev.frames = totalFrames;
      fps = Math.round(prev.fps * 100) / 100;
    }
    // hls.js instance (attached by a stream player as video.hls or window.__kadrHls); absent for local files
    type HlsLevel = { width?: number; height?: number; bitrate?: number };
    type HlsLike = { levels?: HlsLevel[]; currentLevel?: number; loadLevel?: number; autoLevelEnabled?: boolean };
    const hls: HlsLike | undefined =
      (video as HTMLVideoElement & { hls?: HlsLike }).hls ||
      (window as unknown as { __kadrHls?: HlsLike }).__kadrHls;
    let hlsLevel: number | null = null;
    let hlsLevels: number | null = null;
    let hlsWidth: number | null = null;
    let hlsHeight: number | null = null;
    let hlsBitrateKbps: number | null = null;
    let hlsAuto: boolean | null = null;
    let hlsMode: string | null = null;
    if (hls && Array.isArray(hls.levels) && hls.levels.length > 0) {
      const auto = hls.autoLevelEnabled ?? (hls.currentLevel == null || hls.currentLevel < 0);
      const idx = !auto && typeof hls.currentLevel === "number" ? hls.currentLevel : typeof hls.loadLevel === "number" ? hls.loadLevel : typeof hls.currentLevel === "number" ? hls.currentLevel : -1;
      hlsLevels = hls.levels.length;
      hlsAuto = auto;
      hlsLevel = idx >= 0 && idx < hls.levels.length ? idx : null;
      hlsMode = auto ? "auto" : "manual";
      const level = hlsLevel != null ? hls.levels[hlsLevel] : undefined;
      if (level) {
        hlsWidth = typeof level.width === "number" ? level.width : null;
        hlsHeight = typeof level.height === "number" ? level.height : null;
        hlsBitrateKbps = typeof level.bitrate === "number" ? Math.round(level.bitrate / 100) / 10 : null;
      }
    }
    // buffered ranges: seconds ahead/behind currentTime
    let ahead = 0;
    let back = 0;
    let rangeCount = 0;
    const ct = video.currentTime;
    try {
      const b = video.buffered;
      rangeCount = b.length;
      const any = b.length > 0;
      for (let i = 0; i < b.length; i++) {
        const s = b.start(i);
        const e = b.end(i);
        if (e > ct) ahead += e - Math.max(s, ct);
        if (s < ct) back += Math.min(e, ct) - s;
      }
      if (!any) ahead = 0;
    } catch {}
    // PerformanceResourceTiming of the media request(s): TTFB, response time, sizes, protocol
    let ttfbMs: number | null = null;
    let fetchMs: number | null = null;
    let transferBytes: number | null = null;
    let encodedBodyBytes: number | null = null;
    let protocol: string | null = null;
    try {
      const entries = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      const base = src.split(/[?#]/)[0];
      const media = entries.filter((e) => e.name && (e.name.split(/[?#]/)[0] === base || /\/api\/play\//.test(e.name) || /\.(m3u8|ts|mp4|webm)(\?|$)/i.test(e.name)));
      const primary = media.find((e) => e.name.split(/[?#]/)[0] === base) || media[0];
      if (primary) {
        if (primary.responseStart > 0 && primary.startTime > 0) ttfbMs = Math.max(0, primary.responseStart - primary.startTime);
        if (primary.responseEnd > 0 && primary.responseStart > 0) fetchMs = Math.max(0, primary.responseEnd - primary.responseStart);
        transferBytes = primary.transferSize > 0 ? primary.transferSize : null;
        encodedBodyBytes = primary.encodedBodySize > 0 ? primary.encodedBodySize : null;
        protocol = primary.nextHopProtocol || null;
      }
    } catch {}
    const totalBytes = encodedBodyBytes ?? transferBytes;
    const dur = Number.isFinite(video.duration) ? video.duration : 0;
    const aheadBytes = totalBytes != null && dur > 0 ? Math.round((totalBytes * ahead) / dur) : null;
    const backBytes = totalBytes != null && dur > 0 ? Math.round((totalBytes * back) / dur) : null;
    return {
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
      displayWidth: video.clientWidth || 0,
      displayHeight: video.clientHeight || 0,
      videoFps: fps,
      totalFrames,
      droppedFrames,
      corruptedFrames,
      hlsLevel,
      hlsLevels,
      hlsWidth,
      hlsHeight,
      hlsBitrateKbps,
      hlsAuto,
      hlsMode,
      bufferAheadSec: aboveZero(ahead),
      bufferBackSec: aboveZero(back),
      bufferAheadBytes: aheadBytes,
      bufferBackBytes: backBytes,
      bufferedRanges: rangeCount,
      playbackRate: Number.isFinite(video.playbackRate) ? video.playbackRate : 1,
      readyState: video.readyState,
      networkState: video.networkState,
      ttfbMs,
      fetchMs,
      transferBytes,
      encodedBodyBytes,
      protocol,
      sourceKind: isLocal ? "local" : "stream",
      currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
      duration: dur,
    };
  }
  function aboveZero(v: number): number {
    return Number.isFinite(v) && v > 0 ? v : 0;
  }
  function formatHookClock(ms: number): string {
    const total = Math.max(0, Math.round(ms));
    const m = Math.floor(total / 60000);
    const s = Math.floor((total % 60000) / 1000);
    const tenths = Math.floor((total % 1000) / 100);
    return `${m}:${String(s).padStart(2, "0")}.${tenths}`;
  }
  async function loadBookmarks(titleId: string) {
    const request = ++bmRequestRef.current;
    bmTitleRef.current = titleId;
    setBmLoading(true);
    setBmError("");
    try {
      const data = await api<{ items?: HookBookmark[] }>(`/api/titles/${encodeURIComponent(titleId)}/bookmarks`);
      if (request !== bmRequestRef.current) return;
      setBmItems(Array.isArray(data.items) ? data.items.filter((b) => b && typeof b.id === "number" && typeof b.time_ms === "number") : []);
    } catch (error) {
      if (request !== bmRequestRef.current) return;
      setBmItems([]);
      setBmError(error instanceof Error ? error.message : String(error));
    } finally {
      if (request === bmRequestRef.current) setBmLoading(false);
    }
  }
  /** «＋ Закладка»: POST the current position of the live video for the current title/source. */
  async function addBookmark() {
    if (bmBusyRef.current) return;
    const target = playbackTarget();
    const titleId = target?.titleId || hooksTitleKey || films[id]?.[12] || "";
    if (!titleId) {
      flashHookNotice(t("Could not detect the title for a bookmark", "Не удалось определить тайтл для закладки"));
      return;
    }
    const video = videoRef.current;
    const tMs = Math.max(0, Math.round((video && Number.isFinite(video.currentTime) ? video.currentTime : videoTime) * 1000));
    const streamId = playingStreamRef.current?.id;
    const sourceId = streamId ? `online:${streamId}` : sourceRows[source]?.id || target?.itemId || null;
    const episodeId = target?.episodeId || null;
    bmBusyRef.current = true;
    setBmBusy(true);
    try {
      const data = await api<{ bookmark?: HookBookmark }>(`/api/titles/${encodeURIComponent(titleId)}/bookmarks`, {
        method: "POST",
        body: JSON.stringify({ time_ms: tMs, source_id: sourceId, episode_id: episodeId }),
      });
      const saved = data.bookmark;
      if (saved && typeof saved.id === "number") {
        if (bmTitleRef.current === titleId || !bmTitleRef.current) {
          setBmItems((prev) => [...prev.filter((b) => b.id !== saved.id), saved].sort((a, b) => a.time_ms - b.time_ms || a.id - b.id));
        }
        setBmError("");
        flashHookNotice(t(`Bookmark saved — ${formatHookClock(saved.time_ms)}`, `Закладка добавлена — ${formatHookClock(saved.time_ms)}`));
      }
    } catch (error) {
      flashHookNotice(t(`Bookmark was not saved: ${error instanceof Error ? error.message : String(error)}`, `Закладка не сохранена: ${error instanceof Error ? error.message : String(error)}`));
    } finally {
      bmBusyRef.current = false;
      setBmBusy(false);
    }
  }
  async function deleteBookmark(id: number) {
    if (bmBusyRef.current) return;
    const titleId = bmTitleRef.current || hooksTitleKey;
    if (!titleId) return;
    bmBusyRef.current = true;
    setBmBusy(true);
    try {
      const data = await api<{ removed?: boolean }>(`/api/titles/${encodeURIComponent(titleId)}/bookmarks/${id}`, { method: "DELETE" });
      if (data && data.removed !== false) {
        setBmItems((prev) => prev.filter((b) => b.id !== id));
        setBmError("");
      }
    } catch (error) {
      setBmError(error instanceof Error ? error.message : String(error));
    } finally {
      bmBusyRef.current = false;
      setBmBusy(false);
    }
  }
  function toggleBookmarks() {
    // v10: список закладок — отдельная поверхность; шит «Параметры» уступает ему кадр.
    if (!bmOpen) setParamsOpen(false);
    setBmOpen((v) => !v);
  }
  function closeBookmarks(restoreFocus = true) {
    setBmOpen(false);
    if (restoreFocus) window.requestAnimationFrame(() => (bmToggleRef.current ?? gearRef.current)?.focus({ preventScroll: true }));
  }
  /** Change the subtitle offset in ms (clamped ±5000). Persists locally and to progress.subtitle_offset_ms. */
  function applySubtitleOffset(ms: number) {
    const next = normalizeSubtitleOffsetMs(ms);
    const current = prefsRef.current.subtitleOffsetMs ?? 0;
    if (next === current) return;
    updatePrefs({ subtitleOffsetMs: next });
    subtitleOffsetRef.current = next;
    // Mirror into the progress row of the title being watched (debounced).
    // Only when the row exists: PUT requires position_secs > 0, so a brand-new title at 0:00 is skipped.
    const target = view === "player" ? playbackTarget() : null;
    const video = videoRef.current;
    const now = video && Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const total = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : videoDuration || 0;
    if (target && now > 0.05 && total > 0.05) {
      window.clearTimeout(subOffsetSaveTimer.current);
      subOffsetSaveTimer.current = window.setTimeout(() => {
        const at = view === "player" && target ? target.itemId : "";
        if (!at) return;
        const itemId = playbackTarget()?.itemId;
        const v = videoRef.current;
        if (!itemId) return;
        const pos = v && Number.isFinite(v.currentTime) && v.currentTime > 0.05 ? v.currentTime : 0;
        const dur = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
        if (pos <= 0.05 || dur <= 0.05) return;
        const durationSecs = Math.max(1, Math.round(dur));
        const positionSecs = Math.max(0, Math.min(durationSecs, pos));
        lastProgressRef.current = { itemId, position: positionSecs, duration: durationSecs, at: Date.now() };
        void api<ApiProgress>(`/api/progress/${encodeURIComponent(itemId)}`, {
          method: "PUT",
          body: JSON.stringify({
            title_id: target.titleId,
            episode_id: target.episodeId,
            season: target.season,
            episode: target.episode,
            position_secs: positionSecs,
            duration_secs: durationSecs,
            subtitle_offset_ms: subtitleOffsetRef.current,
          }),
        }).catch(() => {});
      }, 450);
    }
  }
  /** Load cues of a track for the custom overlay + transcript. Parses the WebVTT we serve. */
  const loadSubtitleCues = async (sourceId: string, trackId: string) => {
    const request = ++subCuesRequest.current;
    subCuesTrackIdRef.current = trackId;
    setSubCuesTrackId(trackId);
    setSubCuesError("");
    if (!trackId) {
      setSubCues([]);
      setSubCuesLoading(false);
      return;
    }
    setSubCuesLoading(true);
    try {
      const response = await fetch(`/api/play/${encodeURIComponent(sourceId)}/subtitles/${encodeURIComponent(trackId)}`, { cache: "no-store" });
      if (request !== subCuesRequest.current) return;
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const data = (await response.json()) as { error?: string };
          if (data?.error) message = data.error;
        } catch {}
        throw new Error(message);
      }
      const text = await response.text();
      if (request !== subCuesRequest.current) return;
      const cues = parseVtt(text);
      setSubCues(cues);
      setSubCuesLoading(false);
    } catch (error) {
      if (request !== subCuesRequest.current) return;
      setSubCues([]);
      setSubCuesLoading(false);
      setSubCuesError(error instanceof Error ? error.message : String(error));
    }
  };
  function playbackTarget(index?: number) {
    const m = films[id];
    if (!m || !m[12]) return null;
    const titleId = m[12];
    const itemIdFor = (row: SourceRow) =>
      row.season != null && row.episode != null
        ? `${titleId}:s${String(row.season).padStart(2, "0")}e${String(row.episode).padStart(2, "0")}`
        : titleId;
    const row = index !== undefined ? sourceRows[index] : activeRowOverrideRef.current ?? sourceRows[source];
    if (row) {
      // The row that owns the live <video> is the single source of truth for the item id.
      // (playbackItem is React state and may lag behind after a title switch or reload.)
      if (row.season != null && row.episode != null) {
        const episodeId = itemIdFor(row);
        return { itemId: episodeId, titleId, episodeId, season: row.season, episode: row.episode };
      }
      return { itemId: titleId, titleId, episodeId: null, season: null, episode: null };
    }
    // Legacy fallback (no source row yet): only trust playbackItem when it belongs to this title.
    const validItem = playbackItem && (playbackItem === titleId || playbackItem.startsWith(titleId + ":")) ? playbackItem : titleId;
    const match = /^:s(\d+)e(\d+)$/.exec(validItem.slice(titleId.length));
    if (match) {
      return { itemId: validItem, titleId, episodeId: validItem, season: Number(match[1]), episode: Number(match[2]) };
    }
    // A series is stored per episode: a bare series title id would be rejected by the API (400),
    // and while sources are still loading we must not guess where the current episode belongs.
    if (m[16] === "series") return null;
    return { itemId: titleId, titleId, episodeId: null, season: null, episode: null };
  }
  function persistProgress(position: number, total = duration, opts: { keepalive?: boolean; force?: boolean } = {}) {
    // Онлайн-поток не пишем в локальный прогресс тайтла: позиция считалась бы от локального файла.
    if (playingStreamRef.current) return;
    const target = playbackTarget();
    if (!target) return;
    if (!Number.isFinite(position) || !Number.isFinite(total) || total <= 0) return;
    // Before playback has actually started (currentTime === 0) never overwrite a stored position with zero.
    if (position <= 0.05 && !opts.force) return;
    const durationSecs = Math.max(1, Math.round(total || 1));
    const positionSecs = Math.max(0, Math.min(durationSecs, position));
    const body = {
      title_id: target.titleId,
      episode_id: target.episodeId,
      season: target.season,
      episode: target.episode,
      position_secs: positionSecs,
      duration_secs: durationSecs,
      // task-69: the server keeps the remembered subtitle sync offset on the progress row.
      subtitle_offset_ms: subtitleOffsetRef.current,
    };
    lastProgressRef.current = { itemId: target.itemId, position: positionSecs, duration: durationSecs, at: Date.now() };
    void api<ApiProgress>(`/api/progress/${encodeURIComponent(target.itemId)}`, {
      method: "PUT",
      body: JSON.stringify(body),
      keepalive: opts.keepalive,
    }).catch(() => {});
  }
  /** Save the live position of the active <video>, but only once it has really begun / been sought (currentTime > 0). */
  function persistCurrent(opts: { keepalive?: boolean; force?: boolean } = {}) {
    if (view !== "player") return;
    if (playingStreamRef.current) return;
    const video = videoRef.current;
    if (!video) return;
    const total = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : videoDuration || 0;
    const now = video.currentTime;
    if (!Number.isFinite(now) || now <= 0.05) return;
    if (!Number.isFinite(total) || total <= 0) return;
    persistProgress(now, total, opts);
  }
  /** Last-chance save on tab close: navigator.sendBeacon (or keepalive fetch) so the request outlives the page. */
  function flushProgressBeacon() {
    if (view !== "player") return;
    if (playingStreamRef.current) return;
    const video = videoRef.current;
    if (!video) return;
    const target = playbackTarget();
    if (!target) return;
    const total = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : videoDuration || 0;
    const now = video.currentTime;
    if (!Number.isFinite(now) || now <= 0.05 || !Number.isFinite(total) || total <= 0) return;
    const durationSecs = Math.max(1, Math.round(total));
    const body = JSON.stringify({
      title_id: target.titleId,
      episode_id: target.episodeId,
      season: target.season,
      episode: target.episode,
      position_secs: Math.max(0, Math.min(durationSecs, now)),
      duration_secs: durationSecs,
      subtitle_offset_ms: subtitleOffsetRef.current,
    });
    const url = `/api/progress/${encodeURIComponent(target.itemId)}`;
    lastProgressRef.current = { itemId: target.itemId, position: Math.min(durationSecs, now), duration: durationSecs, at: Date.now() };
    // NOTE: navigator.sendBeacon always uses POST, while the API accepts only PUT here (POST → 405).
    // A keepalive fetch survives the unload and carries the right method + JSON body.
    try {
      void fetch(url, { method: "PUT", body, headers: { "Content-Type": "application/json" }, keepalive: true }).catch(() => {});
    } catch {}
  }
  /** Next playable row after `from` (by index order of sourceRows; episodes are sorted S/E by the backend). */
  function nextPlayableIndex(from: number) {
    if (playingStreamRef.current) return -1;
    for (let i = from + 1; i < sourceRows.length; i++) {
      if (sourceRows[i]?.playable && !demo) return i;
    }
    return -1;
  }
  function cancelNextCountdown() {
    nextIndexRef.current = -1;
    setNextCountdown(null);
    // task-87: «Отмена» — фокус возвращается на Play/Pause (кнопка остаётся видимой в конце серии).
    window.requestAnimationFrame(() => {
      if (document.querySelector(".player")) document.getElementById("pause")?.focus({ preventScroll: true });
    });
  }
  /** Surface tap/click: toggle only the OSD visibility (never playback). Works both from the visible OSD and the hidden state. */
  function toggleOsdFromSurface() {
    if (!playing) return;
    const nowVisible = !osdHiddenRef.current;
    if (nowVisible && !paused && !end && nextIndexRef.current < 0) {
      osdHiddenRef.current = true;
      osdManualShowRef.current = false;
      osdHoldUntil.current = 0;
      osdAwake.current = false;
      window.clearTimeout(osdTimer.current);
      osdTimer.current = 0;
      osd(false);
    } else {
      osdHiddenRef.current = false;
      osdAwake.current = true;
      osdManualShowRef.current = true;
      osd(true);
      osdHoldUntil.current = 0;
      osdTick();
    }
  }
  /** Apply an absolute volume (0..1) to state, ref and the live <video>; unmute when raising above zero. */
  function setVolumeLevel(next: number) {
    const value = Math.min(1, Math.max(0, Math.round(next * 100) / 100));
    volumeRef.current = value;
    setVolume(value);
    const video = videoRef.current;
    if (video) {
      try {
        video.volume = value;
        if (value > 0 && video.muted) {
          video.muted = false;
          mutedRef.current = false;
          mute(false);
        }
      } catch {}
    }
  }
  function toggleMute() {
    const video = videoRef.current;
    const next = !mutedRef.current;
    mutedRef.current = next;
    mute(next);
    if (video) {
      try {
        video.muted = next;
        if (!next && video.volume < 0.05) {
          video.volume = volumeRef.current >= 0.05 ? volumeRef.current : 0.7;
          setVolume(video.volume);
          volumeRef.current = video.volume;
        }
      } catch {}
    }
    osd(true);
    wake((p) => p + 1);
  }
  async function patchSettings(patch: Record<string, unknown>, language = ru) {
    const request = ++settingsRequest.current;
    setSettingsError("");
    try {
      await api("/api/settings", { method: "PUT", body: JSON.stringify(patch) });
      void request;
    } catch (error) {
      if (request === settingsRequest.current) setSettingsError(localizeError(error, language, "settings"));
    }
  }
  /* ---- Settings: playback / subtitle preferences (task-18) and Data (task-20) ---- */
  function updatePrefs(patch: Partial<KadrPrefs>) {
    const next = publishPrefs({ ...prefsRef.current, ...patch });
    setPrefsState(next);
    applyPrefsToDocument(next);
    const payload = prefsToPatch(patch);
    if (!Object.keys(payload).length) return;
    const request = ++settingsRequest.current;
    setSettingsError("");
    void api<ServerSettings>("/api/settings", { method: "PATCH", body: JSON.stringify(payload) })
      .then(() => setConn("ok"))
      .catch((error) => {
        // The local mirror already applied the change; older servers may reject
        // the newer keys (422) — keep the local value and only report real failures.
        const message = localizeError(error, ru, "settings");
        if (/422|unknown|field|invalid|недопуст/i.test(message)) return;
        if (request === settingsRequest.current) setSettingsError(message);
        setConn("down");
      });
  }
  // task-65 (F6): сервер — источник истины для calendar_reminders; локальный mirror — мгновенный отклик.
  // hydrate() применяет data.settings через applyServerSettings → prefsFromServer (calendar_reminders).
  function toggleCalendarReminders(next: boolean) {
    updatePrefs({ calendarReminders: next });
    if (!next) setCalendarToast(null);
  }
  function cyclePlaybackSpeed() {
    const order: PlaybackSpeed[] = PLAYBACK_SPEEDS;
    const idx = order.indexOf(prefsRef.current.playbackSpeed);
    updatePrefs({ playbackSpeed: order[(idx + 1) % order.length] });
  }
  /* ---- Player extras: скорость 0.25–2× (task-67) ---- */
  const speedHudStrings = {
    faster: ru ? "быстрее" : "faster",
    slower: ru ? "медленнее" : "slower",
    reset: ru ? "обычная скорость" : "normal speed",
  };
  function flashSpeedHud(rate: PlaybackSpeed, sub = "") {
    window.clearTimeout(speedHudTimer.current);
    speedHudId.current += 1;
    setSpeedHud({ id: speedHudId.current, text: `${ru ? "Скорость" : "Speed"}: ${String(rate).replace(".", ",")}×`, sub });
    speedHudTimer.current = window.setTimeout(() => setSpeedHud(null), 1200);
  }
  /** Set absolute playback speed. HUD is shown by the menu/keys; extended speeds stay local. */
  function setPlaybackSpeed(rate: PlaybackSpeed, { hud = true, sub = "" }: { hud?: boolean; sub?: string } = {}) {
    const next = PLAYBACK_SPEEDS.includes(rate) ? rate : (1 as PlaybackSpeed);
    if (prefsRef.current.playbackSpeed !== next) updatePrefs({ playbackSpeed: next });
    const video = videoRef.current;
    if (video) {
      try {
        video.preservesPitch = true;
        const legacy = video as HTMLVideoElement & { webkitPreservesPitch?: boolean; mozPreservesPitch?: boolean };
        if ("webkitPreservesPitch" in video) legacy.webkitPreservesPitch = true;
        if ("mozPreservesPitch" in video) legacy.mozPreservesPitch = true;
        video.defaultPlaybackRate = next;
        if (Math.abs(video.playbackRate - next) > 0.001) video.playbackRate = next;
      } catch {}
    }
    if (hud) flashSpeedHud(next, sub);
  }
  /** Step along the speed scale: dir +1 (faster, `]`) / -1 (slower, `[`). */
  function stepPlaybackSpeed(dir: 1 | -1) {
    if (holdSpeedRef.current && holdSpeedRef.current.rate !== prefsRef.current.playbackSpeed) {
      // A held < or > was released: the next tap steps from the restored resting rate.
      window.clearTimeout(holdSpeedRef.current.timer);
      holdSpeedRef.current = null;
    }
    const cur = prefsRef.current.playbackSpeed;
    const idx = PLAYBACK_SPEEDS.indexOf(cur);
    const next = PLAYBACK_SPEEDS[Math.min(PLAYBACK_SPEEDS.length - 1, Math.max(0, idx + dir))];
    setPlaybackSpeed(next, { sub: next === cur ? (dir > 0 ? t("maximum", "максимум") : t("minimum", "минимум")) : dir > 0 ? speedHudStrings.faster : speedHudStrings.slower });
  }
  /** Hold < or >: temporary speed 1.25→1.5→2× while held, restored on keyup/blur. */
  function releaseHoldSpeed(restore: boolean) {
    const hold = holdSpeedRef.current;
    if (!hold) return;
    window.clearTimeout(hold.timer);
    holdSpeedRef.current = null;
    if (restore) setPlaybackSpeed(hold.rate);
  }
  /** Backspace in the player: back to 1× with a HUD (task-67). */
  function stepBackspaceSpeedReset() {
    releaseHoldSpeed(false);
    setPlaybackSpeed(1, { sub: prefsRef.current.playbackSpeed === 1 ? t("already 1×", "уже 1×") : speedHudStrings.reset });
  }
  function startHoldSpeed(dir: 1 | -1) {
    if (holdSpeedRef.current) return;
    const rest = prefsRef.current.playbackSpeed;
    const hold = { timer: 0, rate: rest };
    const cycle = [1, 1.25, 1.5, 2] as PlaybackSpeed[];
    let step = 0;
    const apply = () => {
      if (!holdSpeedRef.current) return;
      if (dir > 0) {
        step = Math.min(cycle.length - 1, step + 1);
        setPlaybackSpeed(cycle[step], { hud: true, sub: `${ru ? "удержание" : "hold"} · ${ru ? "обычная" : "normal"} ${String(rest).replace(".", ",")}×` });
        if (step < cycle.length - 1) hold.timer = window.setTimeout(apply, 650);
      } else {
        step = Math.min(4, step + 1);
        const rate = Math.max(0.25, rest - 0.25 * step) as PlaybackSpeed;
        setPlaybackSpeed(rate, { hud: true, sub: `${ru ? "удержание" : "hold"} · ${ru ? "обычная" : "normal"} ${String(rest).replace(".", ",")}×` });
        if (rate > 0.25) hold.timer = window.setTimeout(apply, 650);
      }
    };
    holdSpeedRef.current = hold;
    apply();
  }
  /** Menu «Параметры» → Субтитры: explicit track choice (0 = выкл, 1..N — дорожка). */
  function chooseSubtitle(next: number) {
    const enabled = next > 0 && next <= subtitleTracks.length;
    subsUserPickedRef.current = true;
    caption(enabled ? next : 0);
    setSubsEnabled(enabled);
    subsEnabledRef.current = enabled;
    void patchSettings({ subtitles_enabled: enabled });
  }
  /* ---- Player extras: HUD + жесты (task-68) ---- */
  function flashGestureHud(hud: { kind: "seek" | "volume" | "brightness"; text: string; sub?: string; pct?: number }, ttl: number) {
    window.clearTimeout(gestureHudTimer.current);
    window.clearTimeout(gestureClearTimer.current);
    gestureHudId.current += 1;
    setGestureHud({ ...hud, id: gestureHudId.current });
    if (ttl > 0) gestureHudTimer.current = window.setTimeout(() => setGestureHud(null), ttl);
  }
  function clearGestureHud() {
    window.clearTimeout(gestureHudTimer.current);
    window.clearTimeout(gestureClearTimer.current);
    setGestureHud(null);
  }
  function setBrightnessLevel(next: number) {
    const value = Math.min(1, Math.max(0.3, Math.round(next * 100) / 100));
    brightnessRef.current = value;
    setBrightness(value);
    return value;
  }
  /** Double / multiple taps in the same half: ±10 s each, accumulating 10→20→30… within 600 ms. */
  function handleTap(e: React.PointerEvent<HTMLElement>) {
    const video = videoRef.current;
    if (!video || !videoReady || !playing) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const side: "left" | "right" = e.clientX - rect.left < rect.width / 2 ? "left" : "right";
    const now = performance.now();
    const prev = doubleTapRef.current;
    if (prev && prev.side === side && now - prev.t <= 320) {
      window.clearTimeout(prev.timer);
      prev.count += 1;
      prev.t = now;
      prev.timer = window.setTimeout(() => {
        if (doubleTapRef.current === prev) doubleTapRef.current = null;
      }, 320);
      // 2nd tap = 10 s, 3rd = 20 s, 4th = 30 s… (the first tap only opens the chain).
      const total = (prev.count - 1) * 10;
      const dir = side === "left" ? -1 : 1;
      const base = video.currentTime || 0;
      const target = Math.max(0, Math.min(Number.isFinite(video.duration) ? video.duration : base + dir * total, base + dir * total));
      seek(target);
      flashGestureHud(
        {
          kind: "seek",
          text: `${dir < 0 ? "−" : "+"}${total} ${ru ? "с" : "s"}`,
          sub: `${dir < 0 ? "rewind" : "forward"} · ${side === "left" ? "left" : "right"}`,
        },
        700,
      );
      return;
    }
    if (prev) window.clearTimeout(prev.timer);
    const entry = {
      t: now,
      side,
      count: 1,
      timer: window.setTimeout(() => {
        if (doubleTapRef.current === entry) {
          doubleTapRef.current = null;
          toggleOsdFromSurface();
        }
      }, 320),
    };
    doubleTapRef.current = entry;
  }
  function onSurfacePointerDown(e: React.PointerEvent<HTMLElement>) {
    if (e.pointerType === "mouse") return;
    // Only the video surface itself is a gesture zone: controls, OSD buttons and the params sheet keep their own input.
    const target = e.target as Element | null;
    if (target && target !== e.currentTarget && target.closest("button, a, input, [role='slider'], .player-chrome, .pp-scrim, .pe-hud, .kadr-next")) return;
    const video = videoRef.current;
    if (!video || !videoReady) return;
    if (touchRef.current) return; // a second finger never starts a new gesture
    const rect = e.currentTarget.getBoundingClientRect();
    const side: "left" | "right" = e.clientX - rect.left < rect.width / 2 ? "left" : "right";
    touchRef.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      side,
      mode: "tap",
      startTime: video.currentTime || 0,
      lastSeek: video.currentTime || 0,
      startVolume: mutedRef.current ? 0 : video.volume,
      startBright: brightnessRef.current,
      moved: false,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {}
  }
  function onSurfacePointerMove(e: React.PointerEvent<HTMLElement>) {
    const g = touchRef.current;
    if (!g || g.id !== e.pointerId) return;
    const video = videoRef.current;
    if (!video) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    if (!g.moved) {
      if (Math.hypot(dx, dy) < 12) return;
      g.moved = true;
      suppressClickRef.current = performance.now() + 400;
      if (doubleTapRef.current) {
        window.clearTimeout(doubleTapRef.current.timer);
        doubleTapRef.current = null;
      }
      if (Math.abs(dx) > Math.abs(dy)) g.mode = "seek";
      else g.mode = g.side === "right" ? "volume" : "brightness";
    }
    const rect = e.currentTarget.getBoundingClientRect();
    if (g.mode === "seek") {
      const total = Number.isFinite(video.duration) ? video.duration : duration;
      if (!total) return;
      // Full width of the surface = whole duration; a swipe across the whole screen = ±duration.
      const target = Math.max(0, Math.min(total, g.startTime + (dx / Math.max(1, rect.width)) * total));
      g.lastSeek = target;
      flashGestureHud(
        {
          kind: "seek",
          text: `${time(g.lastSeek)} → ${time(target)}`,
          sub: `${time(target)} / ${time(total)}`,
          pct: total > 0 ? Math.min(1, target / total) : 0,
        },
        0,
      );
    } else if (g.mode === "volume") {
      const value = Math.min(1, Math.max(0, g.startVolume - dy / Math.max(120, rect.height * 0.7)));
      setVolumeLevel(value);
      flashGestureHud(
        { kind: "volume", text: `${ru ? "Громкость" : "Volume"} ${Math.round((Number.isFinite(video.volume) ? video.volume : value) * 100)}%`, pct: value, sub: video.muted ? "muted" : "" },
        900,
      );
    } else if (g.mode === "brightness") {
      // Vertical drag up = brighter; software brightness only (CSS filter on the video, 0.3..1), never system level.
      // Drag up = brighter (dy negative → value grows).
      const value = setBrightnessLevel(g.startBright - dy / Math.max(120, rect.height * 0.7));
      flashGestureHud({ kind: "brightness", text: `${ru ? "Яркость" : "Brightness"} ${Math.round(value * 100)}%`, pct: (value - 0.3) / 0.7 }, 900);
    }
  }
  function finishGesture(e: React.PointerEvent<HTMLElement>, cancelled: boolean) {
    const g = touchRef.current;
    if (!g || g.id !== e.pointerId) return;
    touchRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    if (g.mode === "tap" && !cancelled) {
      suppressClickRef.current = performance.now() + 400;
      handleTap(e);
      return;
    }
    if (g.mode === "seek") {
      if (!cancelled) seek(g.lastSeek);
      window.clearTimeout(gestureClearTimer.current);
      gestureClearTimer.current = window.setTimeout(() => clearGestureHud(), 350);
    } else if (g.mode !== "none") {
      window.clearTimeout(gestureClearTimer.current);
      gestureClearTimer.current = window.setTimeout(() => clearGestureHud(), 450);
    }
  }
  /* ---- Player extras: PiP / Cast / fullscreen helper (task-68, R10) ---- */
  function enterFullscreen(videoEl: HTMLVideoElement | null, containerEl: HTMLElement | null) {
    const container = containerEl as (HTMLElement & { webkitRequestFullscreen?: () => void }) | null;
    if (document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement) return;
    if (container?.requestFullscreen) {
      void container.requestFullscreen().catch(() => {
        // iOS Safari on iPhone: Fullscreen API exists only on <video> (webkitEnterFullscreen).
        try {
          (videoEl as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null)?.webkitEnterFullscreen?.();
        } catch {}
      });
      return;
    }
    // iPhone Safari: no element.requestFullscreen — the native player's fullscreen is the fallback.
    try {
      (videoEl as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null)?.webkitEnterFullscreen?.();
    } catch {}
  }
  function exitFullscreen() {
    const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void };
    try {
      if (document.exitFullscreen) void document.exitFullscreen().catch(() => {});
      else doc.webkitExitFullscreen?.();
    } catch {}
  }
  async function togglePip() {
    const video = videoRef.current as (HTMLVideoElement & {
      webkitSetPresentationMode?: (mode: "picture-in-picture" | "inline") => void;
      webkitPresentationMode?: string;
      webkitSupportsPresentationMode?: (mode: string) => boolean;
    }) | null;
    if (!video) return;
    try {
      if (document.pictureInPictureElement === video && document.exitPictureInPicture) {
        await document.exitPictureInPicture();
        return;
      }
      if (document.pictureInPictureEnabled && typeof video.requestPictureInPicture === "function") {
        await video.requestPictureInPicture();
        return;
      }
      if (typeof video.webkitSetPresentationMode === "function") {
        video.webkitSetPresentationMode(video.webkitPresentationMode === "picture-in-picture" ? "inline" : "picture-in-picture");
      }
    } catch {}
  }
  async function promptCast() {
    const video = videoRef.current as (HTMLVideoElement & { remote?: { prompt?: () => Promise<void>; state?: string } }) | null;
    try {
      await video?.remote?.prompt?.();
    } catch {}
  }
  function cycleSubtitleSize() {
    const order: SubtitleSize[] = ["small", "medium", "large"];
    const idx = order.indexOf(prefsRef.current.subtitleSize);
    updatePrefs({ subtitleSize: order[(idx + 1) % order.length] });
  }
  function cycleSubtitleBackground() {
    const order: SubtitleBackground[] = ["none", "translucent", "solid"];
    const idx = order.indexOf(prefsRef.current.subtitleBackground);
    updatePrefs({ subtitleBackground: order[(idx + 1) % order.length] });
  }
  function applyServerSettings(settings: ServerSettings | null | undefined, base: KadrPrefs = prefsRef.current) {
    const next = publishPrefs(prefsFromServer(settings, base));
    setPrefsState(next);
    applyPrefsToDocument(next);
  }
  async function reloadBootstrap() {
    return api<Bootstrap>("/api/bootstrap").then((data) => {
      hydrate(data);
      void refreshAllTitles();
      setDataVersion((v) => v + 1);
      return data;
    });
  }
  async function retryConnection() {
    setConn("checking");
    try {
      await api<{ ok?: boolean }>("/api/health");
      setConn("ok");
      // Refresh the catalog quietly in the background; the indicator recovers first.
      void reloadBootstrap().catch(() => {});
      return true;
    } catch {
      setConn("down");
      return false;
    }
  }
  async function exportData() {
    if (dataBusy) return;
    setDataBusy(true);
    setDataError("");
    setDataMessage("");
    try {
      let backup: Record<string, unknown> | null = null;
      try {
        const resp = await api<{ ok?: boolean; backup?: Record<string, unknown> }>("/api/export");
        if (resp && resp.backup && typeof resp.backup === "object") backup = resp.backup;
      } catch {}
      if (!backup) {
        // Local fallback: assemble the same schema from endpoints every version has.
        const [fav, all, cont, settings] = await Promise.all([
          api<{ ids?: string[] }>("/api/favorites"),
          api<{ items?: ApiProgress[] }>("/api/progress").catch(() => ({ items: [] as ApiProgress[] })),
          api<{ items?: { title?: ApiTitle; progress?: ApiProgress }[] }>("/api/progress/continue").catch(() => ({ items: [] })),
          api<ServerSettings>("/api/settings").catch(() => null),
        ]);
        const seen = new Set<string>();
        const progress: ApiProgress[] = [];
        for (const p of [...(all.items || []), ...(cont.items || []).map((c) => c.progress).filter(Boolean)]) {
          if (p && p.item_id && !seen.has(p.item_id)) {
            seen.add(p.item_id);
            progress.push(p);
          }
        }
        backup = {
          schema: "kadr.backup.v1",
          app: "KADR",
          exported_at: new Date().toISOString(),
          favorites: Array.isArray(fav.ids) ? fav.ids : [],
          progress,
          settings: settings || {},
        };
      }
      const stamp = new Date().toISOString().slice(0, 10);
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `kadr-backup-${stamp}.json`;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 8000);
      const favCount = Array.isArray(backup.favorites) ? backup.favorites.length : 0;
      const progCount = Array.isArray(backup.progress) ? backup.progress.length : 0;
      setDataTone("ok");
      setDataMessage(
        t(
          `Exported: ${favCount} favorites, ${progCount} positions. The file was saved to Downloads.`,
          `Экспортировано: избранное — ${favCount}, позиции просмотра — ${progCount}. Файл сохранён в «Загрузки».`,
        ),
      );
    } catch (error) {
      setDataTone("error");
      setDataError(localizeError(error, ru, "settings"));
    } finally {
      setDataBusy(false);
    }
  }
  async function importData(file: File) {
    setDataError("");
    setDataMessage("");
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await file.text());
      } catch {
        throw new Error(
          t(
            "This is not a KADR backup: the file is not valid JSON.",
            "Это не резервная копия KADR: файл не является корректным JSON.",
          ),
        );
      }
      let backup = parsed as Record<string, unknown>;
      if (backup && typeof backup === "object" && backup.backup && typeof backup.backup === "object") {
        backup = backup.backup as Record<string, unknown>;
      }
      if (backup && backup.schema != null && backup.schema !== "kadr.backup.v1") {
        throw new Error(
          t(
            `Unsupported backup format: ${String(backup.schema)}.`,
            `Неподдерживаемый формат резервной копии: ${String(backup.schema)}.`,
          ),
        );
      }
      const hasFavorites = Array.isArray(backup?.favorites);
      const hasProgress = Array.isArray(backup?.progress);
      const hasSettings = backup?.settings != null && typeof backup.settings === "object";
      const hasSearch = Array.isArray(backup?.search_history);
      if (!hasFavorites && !hasProgress && !hasSettings && !hasSearch) {
        throw new Error(
          t(
            "Nothing to import: the file has no favorites, progress or settings.",
            "В файле нет данных для импорта: избранного, прогресса или настроек.",
          ),
        );
      }
      // A backup carries the full AppSettings; /api/import accepts only patch keys.
      const importBody: Record<string, unknown> = { ...backup };
      const patchFromBackup = importSettingsPatch(backup.settings);
      if (backup.settings != null) {
        if (Object.keys(patchFromBackup).length) importBody.settings = patchFromBackup;
        else delete importBody.settings;
      }
      if (backup.replace === undefined) importBody.replace = true;
      setDataBusy(true);
      let imported = false;
      try {
        const resp = await api<{
          ok?: boolean;
          favorites?: { imported?: number; skipped_unknown?: string[] };
          progress?: { imported?: number; removed?: number; failed?: number };
          settings?: { applied?: boolean };
        }>("/api/import", { method: "POST", body: JSON.stringify(importBody) });
        const favN = resp?.favorites?.imported ?? 0;
        const progN = resp?.progress?.imported ?? 0;
        const unknown = resp?.favorites?.skipped_unknown?.length ?? 0;
        await reloadBootstrap();
        imported = true;
        setDataTone("ok");
        setDataMessage(
          t(
            `Imported: favorites — ${favN}${unknown ? ` (skipped: ${unknown})` : ""}, positions — ${progN}. Settings applied.`,
            `Импортировано: избранное — ${favN}${unknown ? ` (пропущено неизвестных: ${unknown})` : ""}, позиции — ${progN}. Настройки применены.`,
          ),
        );
      } catch (apiError) {
        // Older backend: restore through the per-item endpoints.
        const message = apiError instanceof Error ? apiError.message : String(apiError);
        if (!/404|405|501/i.test(message)) throw apiError;
      }
      if (!imported) {
        const favIds: string[] = hasFavorites ? (backup.favorites as unknown[]).filter((x): x is string => typeof x === "string") : [];
        const prog: ApiProgress[] = hasProgress ? (backup.progress as ApiProgress[]).filter((p) => p && p.title_id) : [];
        const curFav = await api<{ ids?: string[] }>("/api/favorites").catch(() => ({ ids: [] as string[] }));
        let favDone = 0;
        for (const rawId of favIds) {
          const vid = typeof rawId === "string" ? rawId : (rawId as { title_id?: string; id?: string })?.title_id || (rawId as { id?: string })?.id;
          if (!vid) continue;
          try {
            await api(`/api/favorites/${encodeURIComponent(vid)}`, { method: "PUT" });
            favDone += 1;
          } catch {}
        }
        let progDone = 0;
        const seenItems = new Set<string>();
        for (const p of prog) {
          const itemId = p.item_id || p.title_id;
          if (!itemId || seenItems.has(itemId)) continue;
          seenItems.add(itemId);
          const body: Record<string, unknown> = {
            title_id: p.title_id,
            position_secs: p.position_secs,
            duration_secs: p.duration_secs,
          };
          if (p.episode_id != null) body.episode_id = p.episode_id;
          if (p.season != null) body.season = p.season;
          if (p.episode != null) body.episode = p.episode;
          try {
            await api(`/api/progress/${encodeURIComponent(itemId)}`, { method: "PUT", body: JSON.stringify(body) });
            progDone += 1;
          } catch {}
        }
        // Mirror the backup's "replace" semantics for positions the backup does not contain.
        const current = await api<{ items?: ApiProgress[] }>("/api/progress").catch(() => ({ items: [] as ApiProgress[] }));
        for (const old of current.items || []) {
          if (old.item_id && !seenItems.has(old.item_id)) {
            try {
              await api(`/api/progress/${encodeURIComponent(old.item_id)}`, { method: "DELETE" });
            } catch {}
          }
        }
        if (curFav.ids && Array.isArray(curFav.ids)) {
          for (const old of curFav.ids) {
            if (!favIds.includes(old)) {
              try {
                await api(`/api/favorites/${encodeURIComponent(old)}`, { method: "DELETE" });
              } catch {}
            }
          }
        }
        if (hasSettings && Object.keys(patchFromBackup).length) {
          try {
            await api<ServerSettings>("/api/settings", { method: "PATCH", body: JSON.stringify(patchFromBackup) });
          } catch {}
        }
        const bs = await reloadBootstrap();
        applyServerSettings(bs.settings, { ...prefsRef.current });
        setDataTone("ok");
        setDataMessage(
          t(
            `Imported: favorites — ${favDone}, positions — ${progDone}.`,
            `Импортировано: избранное — ${favDone}, позиции — ${progDone}.`,
          ),
        );
      } else {
        const bs = await api<Bootstrap>("/api/bootstrap");
        hydrate(bs);
        applyServerSettings(bs.settings, { ...prefsRef.current });
      }
    } catch (error) {
      setDataTone("error");
      setDataError(error instanceof Error ? error.message : String(error));
    } finally {
      setDataBusy(false);
      if (importRef.current) importRef.current.value = "";
    }
  }
  async function resetProgress() {
    if (dataBusy) return;
    setDataBusy(true);
    setDataError("");
    setDataMessage("");
    try {
      await api<{ ok?: boolean; removed?: number }>("/api/progress", { method: "DELETE" });
      setConfirmReset(null);
      const bs = await reloadBootstrap();
      applyServerSettings(bs.settings, { ...prefsRef.current });
      setDataTone("ok");
      setDataMessage(
        t(
          "Watch history and positions reset. Favorites and settings were kept.",
          "История просмотров и позиции сброшены. Избранное и настройки сохранены.",
        ),
      );
    } catch (error) {
      setDataTone("error");
      setDataError(localizeError(error, ru, "settings"));
    } finally {
      setDataBusy(false);
    }
  }
  function toggleLanguage() {
    const next = !ru;
    setRu(next);
    void patchSettings({ language: next ? "ru" : "en" }, next);
  }
  // task-69: the OSD CC button opens the subtitle popover (track list, SDH/CC/AD badges,
  // sync offset, transcript entry) instead of silently cycling tracks.
  function cycleSubtitles() {
    keepOsdAlive();
    setTranscriptOpen(false);
    setSubsMenuOpen((open) => !open);
  }
  function toggleSubtitlesPreference() {
    const next = !subsEnabledRef.current;
    subsUserPickedRef.current = true;
    setSubsMenuOpen(false);
    setSubsEnabled(next);
    subsEnabledRef.current = next;
    caption(next && subtitleTracks.length > 0 ? 1 : 0);
    void patchSettings({ subtitles_enabled: next });
  }
  function toggleAuto() {
    const next = !auto;
    autoPlay(next);
    void patchSettings({ resume_from_position: next });
  }
  async function toggleSaved(index = active) {
    const m = films[index];
    if (!m) return;
    const wasSaved = list.includes(index);
    const previous = list;
    if (wasSaved) favoriteIdsRef.current.delete(m[12]);
    else favoriteIdsRef.current.add(m[12]);
    save(wasSaved ? list.filter((item) => item !== index) : [...list, index]);
    try {
      await api(`/api/favorites/${encodeURIComponent(m[12])}`, {
        method: wasSaved ? "DELETE" : "PUT",
      });
    } catch {
      save(previous);
      if (wasSaved) favoriteIdsRef.current.add(m[12]);
      else favoriteIdsRef.current.delete(m[12]);
    }
  }
  /** The shelf can refresh while a detail layer is open, detaching the card that opened it.
   *  Fall back to the same film's new node (stable card key) instead of focusing a random control. */
  function reviveOpener(node: HTMLElement | null | undefined): HTMLElement | null {
    if (!node) return null;
    if (node.isConnected) return node;
    const key = node.dataset?.cardKey;
    if (!key) return null;
    try {
      return mainRef.current?.querySelector<HTMLElement>(`[data-card-key="${CSS.escape(key)}"]`) ?? null;
    } catch {
      return null;
    }
  }
  function back() {
    if (view === "player" && playingStreamRef.current) {
      // Онлайн-поток: останавливаем <video>, но позицию и titleId локального файла не трогаем.
      try { videoRef.current?.pause(); } catch {}
      onlineSpecRef.current = null;
      setOnlineSpecState(null);
      setSourcesOpen(false);
      setEpisodesOpen(false);
      setPluginsStream((old) => (old ? { ...old, url: "" } : old));
    }
    if (quickLook) {
      setQuickLook(null);
      return;
    }
    if (view === "main") {
      closeMenu(false);
      clearMenuIdle();
      focusContent();
      return;
    }
    // Pop one layer of the in-app stack. Persisting playback position happens in the
    // view/player effects, so dismissing the player never fires a progress write here.
    const from = view;
    rememberFocus();
    const nextStack = stack.slice(0, -1);
    const targetView = nextStack[nextStack.length - 1] || "main";
    if (from === "player") {
      // Closing the player (Esc / «Назад» / hardware Back): save the live position FIRST,
      // while the video still points at the current item and currentTime > 0.
      persistCurrent({ keepalive: true });
      nextIndexRef.current = -1;
      setNextCountdown(null);
      playRequestRef.current += 1;
      pendingPlayRef.current = null;
      try {
        videoRef.current?.pause();
      } catch {}
    }
    const sheetClosed = from === "settingsSheet";
    // task-75: обратный shared-переход «деталка → полка» — только для in-app «Назад», когда под деталкой
    // оказывается main-pane с той самой карточкой-открывателем (returnTo.pop()). Иначе (вложенная
    // деталка, источник и т.п.) стек снимается как раньше, без имён и без VT.
    const sharedBackArt = from === "detail" && targetView === "main" ? sharedDetailArt() : null;
    if (from === "player") {
      // In-app «Назад» из плеера — это шаг назад по истории браузера: возвращаемся на предыдущую
      // запись (главная/деталка/источники), не оставляя в истории дубль, из-за которого системный
      // «Назад» снова открывал плеер. Открыватель снимается в onPop; на холодном deep-link (idx=0)
      // — обычный route, но с replaceState, чтобы запись плеера не осталась в истории.
      const histState = window.history.state as { kadr?: string; idx?: number } | null;
      if (navIdxRef.current > 0 && histState && histState.kadr && typeof histState.idx === "number") {
        try {
          window.history.back();
          return;
        } catch {
          /* fall back to route(nextStack) */
        }
      }
      const playerOpener = reviveOpener(returnTo.current.pop());
      replaceHashRef.current = true;
      route(nextStack);
      // Player hides/replaces the page; once it unmounts, return focus to the card
      // or detail button that started playback (Chrome may drop it to <body>).
      const deadline = performance.now() + 600;
      const settle = () => {
        const active = document.activeElement as HTMLElement | null;
        if (active && active !== document.body && active !== document.documentElement && !active.closest(".player")) return true;
        const target = playerOpener?.isConnected
          ? playerOpener
          : targetView === "detail"
            ? document.getElementById("primary")
            : document.getElementById("homePrimary");
        target?.focus({ preventScroll: true });
        const now = document.activeElement as HTMLElement | null;
        return Boolean(now && now !== document.body && !now.closest(".player"));
      };
      const tick = () => {
        if (settle() || performance.now() > deadline) return;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      return;
    }
    const el = reviveOpener(returnTo.current.pop());
    let sharedBackRun: ReturnType<typeof runSharedViewTransition> | null = null;
    if (sharedBackArt) {
      const backTo = sharedShelfArt(el ?? null);
      if (backTo) {
        sharedBackRun = runSharedViewTransition({
          source: sharedBackArt,
          update: () => flushSync(() => route(nextStack)),
          // Карточка-открыватель уже в DOM (main-pane inert, но отрисован): имя вешаем на её арт после commit.
          target: () => backTo,
          direction: "back",
        });
      } else {
        route(nextStack);
      }
    } else {
      route(nextStack);
    }
    const landBack = () => {
      if (from === "detail" && mainRef.current) {
        mainRef.current.scrollTop = savedScroll.current;
        setTopScrolled(savedScroll.current > 12);
      }
      // A closed sheet leaves focus on a control of the page underneath: the
      // page's own primary/back control, never <body>.
      if (sheetClosed) {
        if (targetView === "detail") {
          const target = el?.isConnected ? el : document.getElementById("primary");
          target?.focus({ preventScroll: true });
          return;
        }
        if (el?.isConnected) {
          el.focus({ preventScroll: true });
          return;
        }
        if (home) {
          document.getElementById("homePrimary")?.focus({ preventScroll: true });
          return;
        }
        focusContent();
        return;
      }
      if (el?.isConnected) el.focus();
      else if (targetView === "detail") focus("primary");
      else if (home) focus("homePrimary");
      else focusContent();
    };
    // task-75: при обратном shared-VT Chrome сбрасывает фокус на <body> в момент снятия снимков
    // (та же история, что в go(), task-35). Поэтому, как в go(): садим фокус на карточку-открыватель
    // в rAF и повторяем в rAF, пока фокус не окажется на ней (или не истечёт дедлайн), а после finished —
    // ещё один подтверждающий кадр. Если пользователь сам увёл фокус с <body> на контрол — не перебиваем.
    const backHasVT = Boolean(sharedBackRun && sharedBackRun.started);
    let backVtDone = !backHasVT;
    let backRaf = 0;
    const backDeadline = performance.now() + 700;
    const onBackControl = () => {
      const a = document.activeElement;
      return !!a && a !== document.body && (!backHasVT || a === el);
    };
    const landTick = () => {
      // Пока VT идёт, Chrome держит фокус на <body> — каждый кадр возвращаем его на карточку-открыватель.
      // Если пользователь сам перевёл фокус на другой контрол — не перебиваем.
      if (!onBackControl()) landBack();
      if (backVtDone && onBackControl()) return;
      if (performance.now() > backDeadline) return;
      backRaf = requestAnimationFrame(landTick);
    };
    const armBack = () => {
      cancelAnimationFrame(backRaf);
      backRaf = requestAnimationFrame(landTick);
    };
    armBack();
    if (sharedBackRun && backHasVT) {
      sharedBackRun.finished.then(() => {
        backVtDone = true;
        armBack();
      });
    }
  }
  /** task-70: brief chapter-title HUD (top-left) while scrubbing/jumping between chapters. */
  function showChapterHud(title: string) {
    if (!title) return;
    window.clearTimeout(chapterHudTimer.current);
    setChapterHud(title);
    chapterHudTimer.current = window.setTimeout(() => setChapterHud(""), 1600);
  }
  function seek(s: number) {
    // Chapter title HUD when a seek lands in a different chapter than the playhead was in.
    const chs = timelineRef.current.chapters;
    if (chs.length && videoReady) {
      const before = chapterAt(chs, pos);
      const after = chapterAt(chs, Math.max(0, Math.min(duration || s, s)));
      if (after && after.title && after !== before) showChapterHud(after.title);
    }
    const next = Math.max(0, Math.min(duration || s, s));
    const video = videoRef.current;
    if (video && videoReady && Number.isFinite(video.duration) && video.duration > 0) {
      video.currentTime = Math.min(video.duration, next);
    }
    setVideoTime(next);
    if (playingStreamRef.current) return;
    record((old) => old.map((n, i) => (i === id ? next : n)));
    if (!playing || !videoReady) persistProgress(next);
  }
  async function start(i: number) {
    return startNext(i);
  }
  sourceRowsRef.current = sourceRows;
  sourceRef.current = source;
  demoRef.current = demo;
  startNextRef.current = startNext;
  async function startNext(i: number, rowsOverride?: SourceRow[], { fresh = false }: { fresh?: boolean } = {}) {
    const rows = rowsOverride ?? sourceRows;
    const row = rows[i];
    if (!row) return;
    if (kidsRef.current && !kidsFilmAllowed(filmsRef.current[id])) return;
    if (!row.playable || demo) {
      setSourceHint(
        demo
          ? t(
              "Demo entries are fictional and have no video files, so they cannot be played. Connect a real local folder in Settings to watch your own movies.",
              "Демо-записи вымышлены и не содержат видеофайлов, поэтому их нельзя воспроизвести. Подключите реальную локальную папку в настройках, чтобы смотреть свои фильмы.",
            )
          : t("This source has no readable video file.", "У этого источника нет доступного видеофайла."),
      );
      return;
    }
    if (tvCastRef.current.armed && tvCastRef.current.linked) {
      // ТВ-режим: видео идёт на телевизор, телефон остаётся пультом.
      try { videoRef.current?.pause(); } catch {}
      setCastExternalError("");
      setOnlineSpecState(null);
      castLocalRef.current = row;
      setSourcesOpen(false);
      setEpisodesOpen(false);
      setPlaybackError("");
      setVideoReady(false);
      setVideoTime(0);
      setVideoDuration(0);
      setNextCountdown(null);
      nextIndexRef.current = -1;
      const liveIndex = idRef.current;
      const m = filmsRef.current[liveIndex] ?? films[liveIndex];
      const itemId =
        m && row.season != null && row.episode != null
          ? `${m[12]}:s${String(row.season).padStart(2, "0")}e${String(row.episode).padStart(2, "0")}`
          : m?.[12] || "";
      activeRowOverrideRef.current = row;
      setPlaybackItem(itemId);
      setSrc(i);
      let resume = 0;
      if (auto && itemId && !fresh) {
        try {
          const data = await api<{ progress: ApiProgress | null }>(`/api/progress/${encodeURIComponent(itemId)}`);
          resume = data.progress?.position_secs ?? 0;
          if (data.progress?.watched) resume = 0;
        } catch {
          resume = 0;
        }
      }
      if (!stackRef.current.includes("player")) {
        returnTo.current.push(document.activeElement as HTMLElement);
      }
      route((old) => (old.includes("player") ? old : [...old, "player"]));
      const receiverId = tvCastRef.current.activeId;
      tvCastRef.current.openLayer();
      const ok = await castLocalToTv(receiverId, row, resume, rows);
      if (!ok) {
        setCastExternalError((prev) => prev || t("Could not send this source to the TV.", "Не удалось отправить этот источник на ТВ."));
      }
      return;
    }
    const request = ++startRequest.current;
    nextIndexRef.current = -1;
    setNextCountdown(null);
    // If we leave an episode that already played (e.g. autoplay next / "Смотреть сейчас"),
    // make sure its final position is stored against the OLD source before switching.
    if (view === "player") persistCurrent({ keepalive: true });
    setVideoTime(0);
    setVideoDuration(0);
    setVideoReady(false);
    setPlaybackError("");
    subtitleRequest.current += 1;
    setSubtitleTracks([]);
    caption(0);
    savedAt.current = 0;
    // Read the live selection and title from refs: this async flow may run in a closure from before
    // the card switched the active title (smart rail / cold deep-link).
    const liveIndex = idRef.current;
    const m = filmsRef.current[liveIndex] ?? films[liveIndex];
    const itemId =
      m && row.season != null && row.episode != null
        ? `${m[12]}:s${String(row.season).padStart(2, "0")}e${String(row.episode).padStart(2, "0")}`
        : m?.[12] || "";
    // Episode overrides: capture the row itself so playbackTarget()/JSX never race with state.
    activeRowOverrideRef.current = row;
    setPlaybackItem(itemId);
    let resume = 0;
    let progressOffsetMs: number | null = null;
    if (auto && itemId && !fresh) {
      try {
        const data = await api<{ progress: ApiProgress | null }>(
          `/api/progress/${encodeURIComponent(itemId)}`,
        );
        resume = data.progress?.position_secs ?? 0;
        if (data.progress?.watched) resume = 0;
        // task-69: restore the subtitle sync offset remembered in the server progress row
        // (local kadr.prefs stays authoritative when the row carries none / is 0).
        const stored = (data.progress as unknown as { subtitle_offset_ms?: number } | null)?.subtitle_offset_ms;
        if (typeof stored === "number" && Number.isFinite(stored) && stored !== 0) progressOffsetMs = normalizeSubtitleOffsetMs(stored);
      } catch {
        resume = 0;
      }
    }
    if (progressOffsetMs !== null) {
      prefsRef.current = publishPrefs({ ...prefsRef.current, subtitleOffsetMs: progressOffsetMs });
      subtitleOffsetRef.current = progressOffsetMs;
      setPrefsState((prev) => (prev.subtitleOffsetMs === progressOffsetMs ? prev : { ...prev, subtitleOffsetMs: progressOffsetMs }));
    }
    if (request !== startRequest.current) return;
    setResumeAt(resume);
    void loadSubtitleTracks(row.id);
    setSrc(i);
    pause(false);
    osd(true);
    wake((p) => p + 1);
    // Switch to the player layer without duplicating it (cold deep-link already put "player" on the stack).
    route((old) => (old.includes("player") ? old : [...old, "player"]));
    nextIndexRef.current = -1;
    setNextCountdown(null);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => document.getElementById("pause")?.focus({ preventScroll: true }));
    });
  }
  function toggle() {
    const video = videoRef.current;
    if (!video || !videoReady) return;
    // Онлайн-поток: обычно <video> уже играет сам (onCanPlay); здесь — двойной клик / клавиша в плеере.
    if (playingStreamRef.current) {
      if (end || video.ended) {
        video.currentTime = 0;
        setVideoTime(0);
        void video.play().catch(() => pause(true));
      } else if (video.paused) {
        void video.play().catch(() => pause(true));
      } else {
        video.pause();
      }
      return;
    }
    const reportPlayFailure = (error: unknown) => {
      setPlaybackError(localizeError(error, ru, "playback"));
      pause(true);
    };
    if (end || video.ended) {
      video.currentTime = 0;
      setVideoTime(0);
      void video.play().catch(reportPlayFailure);
      return;
    }
    if (video.paused) {
      void video.play().catch(reportPlayFailure);
    } else {
      persistCurrent();
      video.pause();
    }
  }
  function hydrate(data: Bootstrap) {
    subsUserPickedRef.current = false;
    const positions = new Map<string, ApiProgress>();
    for (const item of Array.isArray(data.continue) ? data.continue : []) {
      if (item?.title?.id && item.progress) positions.set(item.title.id, item.progress);
    }
    positionsRef.current = positions;
    const favorites = Array.isArray(data.favorites) ? data.favorites : [];
    favoriteIdsRef.current = new Set(favorites);
    const catalog = Array.isArray(data.catalog) ? data.catalog : [];
    const next = catalog.map((title) => filmOf(title, positions.get(title.id)));
    const nextHistory = next.map((film) => positions.get(film[12])?.position_secs ?? 0);
    const favoriteIndexes = next
      .map((film, index) => (favorites.includes(film[12]) ? index : -1))
      .filter((index) => index >= 0);
    filmsRef.current = next;
    historyRef.current = nextHistory;
    setDetailExtra({ id: "", episodes: [], related: null, loading: false, failed: false });
    setFilms(next);
    setHistory(nextHistory);
    setList(favoriteIndexes);
    // F1 (task-60): «Смотреть позже» и личные оценки. Новый бэкенд отдаёт их в bootstrap;
    // старый — silent fallback на отдельные GET (иначе полка просто пуста).
    if (Array.isArray(data.watchlist) || Array.isArray(data.personal_ratings)) {
      const ratings = sortRatings(Array.isArray(data.personal_ratings) ? data.personal_ratings : []);
      // Очередь оценок могла ещё не дойти до сервера: не затираем её локальное состояние значением из bootstrap.
      if (!hasPendingRating()) personalServerRef.current = new Map(ratings.map((row) => [row.title_id, { rating: row.rating, watched: row.watched }]));
      commitPersonal({
        watchlist: sortWatchlist(Array.isArray(data.watchlist) ? data.watchlist : []),
        ratings: hasPendingRating() ? personalRef.current.ratings : ratings,
      });
    } else {
      void refreshPersonal();
    }
    show(0);
    choose(0);
    setRu(data.settings.language === "ru");
    autoPlay(data.settings.resume_from_position);
    {
      const next = data.settings.autoplay_next !== false;
      autoNextRef.current = next;
    }
    applyServerSettings(data.settings, { ...prefsRef.current });
    const subtitlesEnabled = Boolean(data.settings.subtitles_enabled);
    setSubsEnabled(subtitlesEnabled);
    subsEnabledRef.current = subtitlesEnabled;
    subtitleRequest.current += 1;
    setSubtitleTracks([]);
    caption(0);
    searchRequest.current += 1;
    setSearchIds([]);
    setSearchError("");
    setSearchTotal(0);
    setSearchLoading(page === 4);
    setSearchPending(page === 4);
    // История поиска: серверная (/api/bootstrap → recent_searches) дополняет локальную.
    const mergedSearches = mergeSearchHistory(searchHistoryRef.current, data.recent_searches);
    searchHistoryRef.current = mergedSearches;
    setSearchHistory(mergedSearches);
    setDataVersion((version) => version + 1);
    settingsRequest.current += 1;
    setSettingsError("");
    setDemo(data.demo);
    setAndroidHost(isAndroidAppHost(data));
    setLibraryFiles(data.library_count ?? 0);
    setBootError("");
  }
  async function scanFolder() {
    const path = folder.trim();
    if (!path) {
      setScanError(t("Enter the full path to a folder with video files.", "Укажите полный путь к папке с видеофайлами."));
      setScanMessage("");
      return;
    }
    if (demo) {
      setScanError(
        t(
          "Demo mode is in-memory only: folder scanning is unavailable. Restart KADR without --demo to connect real local folders.",
          "Демо-режим работает только в памяти: сканирование папок недоступно. Перезапустите KADR без флага --demo, чтобы подключить реальные локальные папки.",
        ),
      );
      setScanMessage("");
      return;
    }
    setScanBusy(true);
    setScanError("");
    setScanMessage("");
    try {
      const result = await api<ScanResult>("/api/library/scan", {
        method: "POST",
        body: JSON.stringify({ path, name: "Local library" }),
      });
      const data = await api<Bootstrap>("/api/bootstrap");
      hydrate(data);
      void refreshAllTitles();
      if (result.metadata) setMetadataStatus(result.metadata);
      setScanMessage(
        result.scanned_files > 0
          ? t(
              `Imported ${result.imported_titles} titles and ${result.imported_episodes} episodes from ${result.scanned_files} files.`,
              `Импортировано: ${result.imported_titles} тайтлов, ${result.imported_episodes} серий, найдено файлов: ${result.scanned_files}.`,
            )
          : t("No supported video files were found in this folder.", "В этой папке не найдено поддерживаемых видеофайлов."),
      );
      setLoading(false);
    } catch (error) {
      setScanError(localizeError(error, ru, "scan"));
    } finally {
      setScanBusy(false);
    }
  }

  function androidRescan() {
    const bridge = androidAppBridge();
    if (!bridge || typeof bridge.rescan !== "function") {
      setScanError(t("Open the KADR app on this phone to search for videos.", "Откройте приложение KADR на этом телефоне, чтобы искать видео."));
      setScanMessage("");
      return;
    }
    if (scanBusy) return;
    setScanBusy(true);
    setScanError("");
    setScanMessage(t("Looking for videos on the phone…", "Ищем видео на телефоне…"));
    try {
      bridge.rescan();
    } catch {
      setScanBusy(false);
      setScanError(t("Could not start the video search.", "Не удалось запустить поиск видео."));
    }
  }

  function mergeSearchResults(titles: ApiTitle[]): number[] {
    const next = filmsRef.current.slice();
    const indexById = new Map<string, number>();
    next.forEach((film, index) => indexById.set(film[12], index));
    const added: { index: number; position: number }[] = [];
    let refreshed = false;
    const indexes: number[] = [];
    for (const title of titles) {
      if (!title?.id) continue;
      let index = indexById.get(title.id);
      if (index === undefined) {
        index = next.length;
        const progress = positionsRef.current.get(title.id);
        next.push(filmOf(title, progress));
        indexById.set(title.id, index);
        added.push({ index, position: progress?.position_secs ?? 0 });
      } else {
        const current = next[index];
        const progress = positionsRef.current.get(title.id);
        const incoming = filmOf(title, progress);
        if (!progress) incoming[10] = current[10];
        if (filmRichness(incoming) >= filmRichness(current)) {
          next[index] = incoming;
          refreshed = true;
        }
      }
      indexes.push(index);
    }
    if (added.length || refreshed) {
      filmsRef.current = next;
      setFilms(next);
    }
    if (added.length) {
      const updatedHistory = historyRef.current.slice();
      for (const item of added) {
        while (updatedHistory.length <= item.index) updatedHistory.push(0);
        updatedHistory[item.index] = item.position;
      }
      historyRef.current = updatedHistory;
      setHistory(updatedHistory);
      const newFavorites = added
        .filter((item) => favoriteIdsRef.current.has(next[item.index][12]))
        .map((item) => item.index);
      if (newFavorites.length) {
        setList((old) => {
          const updated = old.slice();
          for (const index of newFavorites) {
            if (!updated.includes(index)) updated.push(index);
          }
          return updated;
        });
      }
    }
    return indexes;
  }

  // TMDB-only title → the full detail page instead of the quick-look teaser.
  // The title joins the in-memory catalogue as a regular remote entry; the
  // backend serves `/api/titles/{id}` for `tmdb:movie:*` / `tmdb:tv:*` ids live
  // from TMDB (same payload shape as local library titles).
  function openRemoteTitle(remote: ApiTitle) {
    if (!/^tmdb:(movie|tv):\d+$/.test(remote.id)) {
      setQuickLook(remote);
      return;
    }
    const index = mergeSearchResults([remote])[0];
    if (index != null && index >= 0) open("detail", index);
    else setQuickLook(remote);
  }

  async function refreshAllTitles() {
    try {
      const data = await api<{ items?: ApiTitle[] }>("/api/catalog?limit=500");
      if (Array.isArray(data.items)) mergeSearchResults(data.items);
    } catch {}
  }

  // Settings prefs → <html> classes/variables, and cross-tab sync of "kadr.prefs".
  useEffect(() => {
    applyPrefsToDocument(prefsRef.current);
    const onPrefs = (event: Event) => {
      const detail = (event as CustomEvent<KadrPrefs>).detail;
      if (detail && typeof detail === "object") setPrefsState({ ...detail });
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== "kadr.prefs") return;
      const next = loadPrefs();
      prefsRef.current = next;
      setPrefsState(next);
      applyPrefsToDocument(next);
    };
    window.addEventListener("kadr:prefs", onPrefs as EventListener);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("kadr:prefs", onPrefs as EventListener);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  // Default playback speed: applied to the <video> element on load and whenever
  // the Settings sheet changes it (even while a video is playing).
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !(playing || videoReady)) return;
    try {
      // Portable speed (task-67): speed never alters pitch in any supported engine.
      const rate = prefs.playbackSpeed;
      const legacy = video as HTMLVideoElement & { webkitPreservesPitch?: boolean; mozPreservesPitch?: boolean };
      video.preservesPitch = true;
      if ("webkitPreservesPitch" in video) legacy.webkitPreservesPitch = true;
      if ("mozPreservesPitch" in video) legacy.mozPreservesPitch = true;
      video.defaultPlaybackRate = rate;
      if (Math.abs(video.playbackRate - rate) > 0.001) video.playbackRate = rate;
    } catch {}
  }, [prefs.playbackSpeed, videoReady, playing, playbackItem, source]);

  // Player extras: Media Session API (task-66 / R08). Metadata on source start/change; action handlers
  // play/pause/seek/prev/next; position state refreshed on ratechange/seeked/loadedmetadata/durationchange.
  useEffect(() => {
    const ms = (navigator as Navigator & { mediaSession?: MediaSession }).mediaSession;
    if (!ms || !playing) return;
    const film = filmsRef.current[id];
    const title = ru ? film?.[1] || film?.[0] || "" : film?.[0] || film?.[1] || "";
    const poster = film ? displayableImageUrl(film[20]) || displayableImageUrl(film[21]) : null;
    const rowNow = sourceRowsRef.current[sourceRef.current];
    const epNow = rowNow && rowNow.season != null && rowNow.episode != null ? `S${String(rowNow.season).padStart(2, "0")}E${String(rowNow.episode).padStart(2, "0")}` : "";
    const artworkSrc = poster ? new URL(poster, window.location.href).toString() : "";
    const artwork = artworkSrc
      ? [{ src: artworkSrc, sizes: "512x512", type: /\.png(\?|$)/i.test(artworkSrc) ? "image/png" : /\.webp(\?|$)/i.test(artworkSrc) ? "image/webp" : "image/jpeg" }]
      : [];
    try {
      if (typeof MediaMetadata !== "undefined") {
        const albumParts = [film && film[16] === "series" ? t("Series", "Сериал") : "", film && film[2] !== "—" ? film[2] : ""].filter(Boolean);
        ms.metadata = new MediaMetadata({
          title: epNow ? `${title} · ${epNow}` : title || "KADR",
          artist: epNow || (ru ? "Фильм" : "Movie"),
          album: albumParts.length ? `KADR · ${albumParts.join(" · ")}` : "KADR",
          artwork,
        });
      }
    } catch {}
    const seekBy = (delta: number) => {
      const video = videoRef.current;
      if (!video || !Number.isFinite(video.duration)) return;
      seek(Math.max(0, Math.min(video.duration, video.currentTime + delta)));
    };
    const setHandler = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {}
    };
    setHandler("play", () => {
      const video = videoRef.current;
      if (video && video.paused) void video.play().catch(() => {});
    });
    setHandler("pause", () => {
      videoRef.current?.pause();
    });
    setHandler("seekbackward", (details) => seekBy(-(details.seekOffset ?? 10)));
    setHandler("seekforward", (details) => seekBy(details.seekOffset ?? 10));
    setHandler("seekto", (details) => {
      if (typeof details.seekTime === "number") seek(details.seekTime);
    });
    const rowsNow = sourceRowsRef.current;
    let nextIdx = -1;
    let prevIdx = -1;
    if (!demoRef.current) {
      const cur = sourceRef.current;
      for (let i = cur + 1; i < rowsNow.length; i++) if (rowsNow[i]?.playable) { nextIdx = i; break; }
      for (let i = cur - 1; i >= 0; i--) if (rowsNow[i]?.playable) { prevIdx = i; break; }
    }
    setHandler("nexttrack", nextIdx >= 0 ? () => { void startNextRef.current?.(nextIdx); } : null);
    setHandler("previoustrack", prevIdx >= 0 ? () => { void startNextRef.current?.(prevIdx); } : null);
    setHandler("stop", null);

    const syncState = () => {
      const video = videoRef.current;
      if (!video) return;
      try {
        ms.playbackState = video.paused ? "paused" : "playing";
        const total = Number.isFinite(video.duration) ? video.duration : 0;
        if (total > 0 && typeof ms.setPositionState === "function") {
          const position = Math.max(0, Math.min(total, Number.isFinite(video.currentTime) ? video.currentTime : 0));
          const rate = video.playbackRate > 0 ? video.playbackRate : 1;
          ms.setPositionState({ duration: total, playbackRate: rate, position: Math.min(position, total) });
        }
      } catch {}
    };
    const video = videoRef.current;
    const onChange = () => syncState();
    video?.addEventListener("loadedmetadata", onChange);
    video?.addEventListener("durationchange", onChange);
    video?.addEventListener("seeked", onChange);
    video?.addEventListener("ratechange", onChange);
    video?.addEventListener("play", onChange);
    video?.addEventListener("pause", onChange);
    video?.addEventListener("playing", onChange);
    video?.addEventListener("ended", onChange);
    onChange();
    return () => {
      video?.removeEventListener("loadedmetadata", onChange);
      video?.removeEventListener("durationchange", onChange);
      video?.removeEventListener("seeked", onChange);
      video?.removeEventListener("ratechange", onChange);
      video?.removeEventListener("play", onChange);
      video?.removeEventListener("pause", onChange);
      video?.removeEventListener("playing", onChange);
      video?.removeEventListener("ended", onChange);
      for (const action of ["play", "pause", "seekbackward", "seekforward", "seekto", "nexttrack", "previoustrack", "stop"] as MediaSessionAction[]) setHandler(action, null);
      try {
        ms.playbackState = "none";
      } catch {}
    };
  }, [playing, id, ru, playbackItem, source, videoReady, demo, visible]);

  // Player extras: PiP availability (standard API or Safari presentation mode) and Remote Playback (Cast).
  useEffect(() => {
    const video = videoRef.current as (HTMLVideoElement & {
      webkitSupportsPresentationMode?: (mode: string) => boolean;
      webkitSetPresentationMode?: unknown;
      webkitPresentationMode?: string;
      remote?: MediaRemotePlaybackLike;
    }) | null;
    if (!video) {
      setPipActive(false);
      setCastAvailable(false);
      return;
    }
    const syncPip = () => {
      const doc = document as Document & { pictureInPictureElement?: Element | null; webkitPresentationMode?: string };
      setPipActive(doc.pictureInPictureElement === video || video.webkitPresentationMode === "picture-in-picture");
    };
    const enter = () => setPipActive(true);
    const leave = () => setPipActive(false);
    video.addEventListener("enterpictureinpicture", enter);
    video.addEventListener("leavepictureinpicture", leave);
    video.addEventListener("webkitpresentationmodechanged", syncPip);
    syncPip();
    try {
      const remote = video.remote;
      setCastAvailable(Boolean(remote && typeof remote.prompt === "function" && typeof remote.watchAvailability === "function"));
      if (remote && typeof remote.watchAvailability === "function") {
        void remote.watchAvailability?.(() => {}).catch(() => {});
      }
    } catch {
      setCastAvailable(false);
    }
    return () => {
      video.removeEventListener("enterpictureinpicture", enter);
      video.removeEventListener("leavepictureinpicture", leave);
      video.removeEventListener("webkitpresentationmodechanged", syncPip);
    };
  }, [playing, source, playbackItem, videoReady]);

  // Player extras: track real fullscreen state (standard + webkit prefix + iPhone native video fullscreen).
  useEffect(() => {
    const doc = document as Document & { webkitFullscreenElement?: Element | null; webkitFullscreenEnabled?: boolean };
    const sync = () => {
      const video = videoRef.current;
      setFullscreenActive(Boolean(document.fullscreenElement || doc.webkitFullscreenElement || (video && (video as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen)));
    };
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("webkitfullscreenchange", sync);
    sync();
    const video = videoRef.current;
    video?.addEventListener("webkitbeginfullscreen", sync);
    video?.addEventListener("webkitendfullscreen", sync);
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("webkitfullscreenchange", sync);
      video?.removeEventListener("webkitbeginfullscreen", sync);
      video?.removeEventListener("webkitendfullscreen", sync);
    };
  }, [playing, videoReady, source, playbackItem]);

  // Player extras: clear timers on unmount.
  useEffect(
    () => () => {
      window.clearTimeout(speedHudTimer.current);
      window.clearTimeout(gestureHudTimer.current);
      if (doubleTapRef.current) window.clearTimeout(doubleTapRef.current.timer);
      if (holdSpeedRef.current) window.clearTimeout(holdSpeedRef.current.timer);
    },
    [],
  );

  // Player extras: a programmatic source change resets transient player UI.
  useEffect(() => {
    setBrightness(1);
    brightnessRef.current = 1;
    setParamsOpen(false);
    setSpeedHud(null);
    setGestureHud(null);
    touchRef.current = null;
    if (doubleTapRef.current) window.clearTimeout(doubleTapRef.current.timer);
    doubleTapRef.current = null;
  }, [source, playbackItem]);

  // task-70: timeline of the active local source — chapters, intro/recap/credits segments and trickplay metadata.
  // Fetched when the player opens/switches the source; while trickplay is `pending` we poll briefly and then stop.
  const timelineSourceId = playing ? sourceRows[source]?.id || "" : "";
  const timelineReady = playing && videoReady;
  useEffect(() => {
    setTimeline(EMPTY_TIMELINE);
    setCreditsDone(false);
    setSegmentNotice("");
    setChapterHud("");
    setBuffered([]);
  }, [timelineSourceId]);
  useEffect(() => {
    if (!timelineSourceId || !timelineReady || demo) return;
    let alive = true;
    let timer = 0;
    let attempts = 0;
    const load = () => {
      if (!alive) return;
      attempts += 1;
      api<unknown>(`/api/play/${encodeURIComponent(timelineSourceId)}/timeline`)
        .then((raw) => {
          if (!alive) return;
          const data = normalizeTimeline(raw);
          setTimeline(data);
          if (data.trickplay?.status === "pending" && attempts < 12) timer = window.setTimeout(load, 1200);
        })
        .catch(() => {
          // Older server or demo source: the player simply works without timeline extras.
          if (alive && attempts < 2) timer = window.setTimeout(load, 1500);
        });
    };
    void load();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [timelineSourceId, timelineReady, demo]);

  // task-70: buffered-ahead ranges for the seek rail (updated on progress events; throttled to ~2/s).
  useEffect(() => {
    const video = videoRef.current;
    if (!playing || !video || !videoReady) return;
    let last = 0;
    const read = () => {
      const now = performance.now();
      if (now - last < 450) return;
      last = now;
      try {
        const ranges: BufferedRange[] = [];
        for (let i = 0; i < video.buffered.length; i++) ranges.push({ start: video.buffered.start(i), end: video.buffered.end(i) });
        setBuffered(ranges);
      } catch {
        setBuffered([]);
      }
    };
    read();
    const events = ["progress", "loadedmetadata", "durationchange", "seeked", "playing", "canplaythrough", "waiting"];
    events.forEach((name) => video.addEventListener(name, read));
    return () => events.forEach((name) => video.removeEventListener(name, read));
  }, [playing, videoReady, playbackItem, source]);

  // task-70: teardown timers for segment/chapter notices.
  useEffect(
    () => () => {
      window.clearTimeout(segmentNoticeTimer.current);
      window.clearTimeout(chapterHudTimer.current);
    },
    [],
  );

  // Local-server connection indicator (task-20): poll the health endpoint while
  // the page is alive, and immediately on browser offline/online events.
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const probe = async () => {
      try {
        await api<{ ok?: boolean }>("/api/health");
        if (alive) setConn("ok");
      } catch {
        if (alive) setConn("down");
      }
    };
    const tick = () => {
      void probe().finally(() => {
        if (alive) timer = window.setTimeout(tick, 12000);
      });
    };
    const onOnline = () => void probe();
    const onOffline = () => {
      if (alive) setConn("down");
    };
    void probe();
    timer = window.setTimeout(tick, 12000);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    const onKadrOffline = () => {
      if (alive) setConn("down");
    };
    window.addEventListener("kadr:offline", onKadrOffline);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("kadr:offline", onKadrOffline);
    };
  }, []);

  // Leaving the sheet drops the inline reset confirmation and stale status lines.
  useEffect(() => {
    if (view === "settingsSheet") return;
    setConfirmReset(null);
    setDataMessage("");
    setDataError("");
  }, [view]);

  // «Новое в библиотеке» и сортировка «Сначала новые»: реальный порядок добавления
  // с бэкенда (sort=added_desc). В ответе /api/catalog поля added_at нет — только порядок.
  useEffect(() => {
    let alive = true;
    void api<{ items?: { id?: string }[]; sort?: string }>("/api/catalog?sort=added_desc&limit=500")
      .then((data) => {
        if (!alive) return;
        const list = Array.isArray(data.items) ? data.items : [];
        setAddedOrder(data.sort === "added_desc" && list.length > 0 ? list.map((t) => String(t?.id ?? "")) : null);
      })
      .catch(() => {
        if (alive) setAddedOrder(null);
      });
    return () => {
      alive = false;
    };
  }, [dataVersion]);

  // Умные полки Главной (task-61): /api/home/rails пересчитывается при смене прогресса/избранного
  // (dataVersion) и по возврате фокуса на вкладку. Ошибка/старый бэкенд → полок нет, остальное живёт.
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const load = () => {
      void api<{ ok?: boolean; rails?: HomeRail[] }>("/api/home/rails")
        .then((data) => {
          if (!alive) return;
          setHomeRails(Array.isArray(data?.rails) ? data.rails : []);
        })
        .catch(() => {
          if (!alive) return;
          setHomeRails([]);
        });
    };
    timer = window.setTimeout(load, 120);
    const onFocus = () => {
      if (document.visibilityState === "visible") load();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [dataVersion]);

  // Клик по карточке умной полки (task-61): открываем её с актуальными обработчиками и массивом films.
  // Если тайтла нет в bootstrap-срезе (40 из 54), догружаем его /api/titles/{id} и повторяем попытку.
  useEffect(() => {
    if (!railIntent) return;
    const index = filmsRef.current.findIndex((film) => film[12] === railIntent.title_id);
    if (index < 0) {
      if (railFetchRef.current === railIntent.title_id) return;
      railFetchRef.current = railIntent.title_id;
      void api<{ title?: ApiTitle }>(`/api/titles/${encodeURIComponent(railIntent.title_id)}`)
        .then((data) => {
          if (!data?.title?.id) {
            setRailIntent(null);
            return;
          }
          mergeSearchResults([data.title]);
          setRailIntent((current) => (current ? { ...current } : current));
        })
        .catch(() => {
          railFetchRef.current = null;
          setRailIntent(null);
        });
      return;
    }
    railFetchRef.current = null;
    setRailIntent(null);
    launchRail(index, railIntent);
  }, [railIntent, films]);

  // task-65 (F6): локальные сутки для «Расписания» (клиентская дата, не UTC) и напоминаний.
  useEffect(() => {
    const tick = () => setCalendarNow(localDay());
    tick();
    const timer = window.setInterval(tick, 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const calendarToday = calendarDayOverride || calendarNow;
  // task-65: GET /api/calendar?today=&from=&to= — окно 30 дней по локальному календарю.
  useEffect(() => {
    let alive = true;
    const from = calendarToday;
    const fm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(from);
    const to = fm
      ? (() => {
          const d = new Date(Number(fm[1]), Number(fm[2]) - 1, Number(fm[3]) + 30);
          return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        })()
      : from;
    setCalendarLoading(true);
    void api<CalendarPayload>(
      `/api/calendar?today=${encodeURIComponent(from)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    )
      .then((data) => {
        if (!alive) return;
        setCalendarRaw(data && Array.isArray(data.items) ? data : { ok: true, items: [], total: 0, available: false, reason: "unavailable" });
        // With a TMDB key the first read returns the cache while a background pass
        // refreshes schedules; re-read once in a few seconds to pick up new dates.
        if (data?.available === true) {
          const now = Date.now();
          if (now - calendarPollRef.current > 20_000) {
            calendarPollRef.current = now;
            window.setTimeout(() => setCalendarTick((v) => v + 1), 6000);
          }
        }
      })
      .catch(() => {
        if (alive) setCalendarRaw({ ok: false, items: [], total: 0, available: false, reason: "offline", error: "offline" });
      })
      .finally(() => {
        if (alive) setCalendarLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [calendarToday, dataVersion, calendarTick]);
  const calendarItems = Array.isArray(calendarRaw?.items) ? (calendarRaw!.items as CalendarItem[]) : [];
  // task-65: тост-напоминание — только если настройка включена; выключена → ничего не показываем.
  useCalendarReminders({
    enabled: prefs.calendarReminders === true,
    today: calendarToday,
    items: calendarItems,
    loading: calendarLoading || calendarRaw === null,
    titleKey: ru ? "ru" : "en",
    onDue: (item) => {
      const name = titleLabel(item, ru, item.title_id);
      const dateLabel = formatCalendarDate(item.air_date, ru, calendarToday);
      const text = `${name} · ${epCode(item.season, item.episode)}${item.episode_name ? ` «${item.episode_name}»` : ""} · ${dateLabel}`;
      setCalendarToast({ key: `${item.title_id}:${item.season}:${item.episode}:${item.air_date}`, text, item });
    },
  });
  useEffect(() => {
    if (!calendarToast) return;
    const timer = window.setTimeout(() => setCalendarToast(null), 12_000);
    return () => window.clearTimeout(timer);
  }, [calendarToast]);
  // task-65: открыть карточку из «Расписания». Тайтла может не быть в bootstrap-срезе (40 из 54) —
  // тогда догружаем его целиком /api/titles/{id} и открываем деталку, когда он появится в `films`.
  function openCalendarTitle(item: CalendarItem) {
    setMoodDialog({ open: false });
    setPendingRandom({ id: item.title_id, attempts: 0 });
    if (filmsRef.current.some((film) => film[12] === item.title_id)) return;
    void api<{ title?: ApiTitle }>(`/api/titles/${encodeURIComponent(item.title_id)}`)
      .then((data) => {
        if (data?.title?.id) {
          mergeSearchResults([data.title]);
          setPendingRandom((p) => (p ? { ...p } : p));
        }
      })
      .catch(() => {});
  }
  // task-65: бейдж «Новая серия» на деталке (GET /api/titles/{id}/airing), только для открытого сериала.
  const detailKeyForAiring = detail ? filmsRef.current[id]?.[12] ?? "" : "";
  useEffect(() => {
    if (!detailKeyForAiring) {
      setAiringInfo(null);
      return;
    }
    let alive = true;
    setAiringInfo((cur) => (cur && cur.id === detailKeyForAiring ? cur : null));
    void api<AiringInfo>(`/api/titles/${encodeURIComponent(detailKeyForAiring)}/airing`)
      .then((data) => {
        if (alive && data && typeof data === "object") setAiringInfo({ id: detailKeyForAiring, info: data });
      })
      .catch(() => {
        if (alive) setAiringInfo(null);
      });
    return () => {
      alive = false;
    };
  }, [detailKeyForAiring, dataVersion, calendarTick]);

  useEffect(() => {
    const win = window as unknown as {
      __kadrOnMediaScan?: (added: number, scanned: number, error: string) => void;
    };
    win.__kadrOnMediaScan = (added, scanned, error) => {
      setScanBusy(false);
      if (error) {
        setScanMessage("");
        setScanError(
          error === "no_permission"
            ? t("Allow KADR to access videos in the phone settings and try again.", "Разрешите KADR доступ к видео в настройках телефона и попробуйте снова.")
            : error,
        );
        return;
      }
      if (added > 0) {
        setScanError("");
        setScanMessage(t(`Found new videos: ${added}. Refreshing…`, `Найдено новых видео: ${added}. Обновляем…`));
        window.setTimeout(() => window.location.reload(), 400);
        return;
      }
      setScanError("");
      setScanMessage(
        scanned > 0
          ? t("All videos found on the phone are already in the catalog.", "Все найденные на телефоне видео уже в каталоге.")
          : t(
              "No supported videos were found on the phone. Put a movie into Movies or Download and tap “Find videos”.",
              "Поддерживаемых видео на телефоне не найдено. Положите фильм в «Фильмы» или «Загрузки» и нажмите «Найти видео».",
            ),
      );
    };
    return () => { delete win.__kadrOnMediaScan; };
  }, [ru]);

  useEffect(() => {
    let alive = true;
    const started = performance.now();
    void api<Bootstrap>("/api/bootstrap")
      .then((data) => {
        if (!alive) return;
        hydrate(data);
        setLoading(false);
        void refreshAllTitles();
        // First run: an empty real library and no "seen" flag → short three-step welcome.
        // Any deep link (films/search/detail/settings…) means the visitor already knows the way.
        // A brand-new library has an empty catalog too (boot card) — the dialog sits on top of it.
        const hash = window.location.hash || "";
        const plainHome = !hash || hash === "#/" || hash === "#" || hash === "#/home";
        // In the Android app the native bridge is always present; never let a
        // desktop-style "Add a folder" welcome block the phone UI, even when an
        // older host build did not send host_platform.
        const inAndroidApp = isAndroidAppHost(data);
        if (inAndroidApp && !isOnboarded()) markOnboarded();
        if (plainHome && !data.demo && !inAndroidApp && (data.library_count ?? 0) === 0 && !isOnboarded()) {
          setOnboardOpen(true);
        }
        requestAnimationFrame(() => {
          focus("homePrimary");
          console.debug(`KADR bootstrap ${(performance.now() - started).toFixed(1)} ms`);
        });
      })
      .catch((error) => {
        if (!alive) return;
        setBootError(localizeError(error, ru, "boot"));
        setLoading(false);
      });
    return () => { alive = false; };
  }, []);

  /* ---- hash routes: #/, #/films, #/series, #/mine, #/search, #/plugins, #/settings,
          #/t/<titleId>/<about|episodes|cast|similar|source|play> ---- */
  const buildHash = (): string => {
    if (v9Settings) {
      // «Настройки» — полноценный раздел: адрес и история браузера должны его отражать,
      // чтобы «Назад» закрывал настройки, а F5 оставлял пользователя в них.
      const from = page === 1 ? "films" : page === 2 ? "series" : page === 3 ? "mine" : page === 4 ? "search" : "";
      const params = new URLSearchParams();
      if (from) params.set("from", from);
      if (v9RemoteTab === "remote") params.set("tab", "remote");
      const qs = params.toString();
      return "#/settings" + (qs ? "?" + qs : "");
    }
    const top = stack[stack.length - 1];
    const current = filmsRef.current[id]?.[12];
    if (top === "player" && current) {
      const from = page === 1 ? "films" : page === 2 ? "series" : page === 3 ? "mine" : page === 4 ? "search" : "";
      const query = from ? `?from=${from}${from === "mine" ? "&tab=" + myTab : ""}` : "";
      return `#/t/${encodeURIComponent(current)}/player${query}`;
    }
    if (current && stack.includes("detail")) {
      const layer = top === "player" || top === "settingsSheet" ? top : detailTab;
      const from = page === 1 ? "films" : page === 2 ? "series" : page === 3 ? "mine" : page === 4 ? "search" : "";
      const query = from ? `?from=${from}${from === "mine" ? "&tab=" + myTab : ""}` : "";
      return `#/t/${encodeURIComponent(current)}/${layer}${query}`;
    }
    if (top === "settingsSheet") {
      const from = page === 1 ? "films" : page === 2 ? "series" : page === 3 ? "mine" : page === 4 ? "search" : "";
      return from ? `#/settings?from=${from}` : "#/settings";
    }
    if (page === 1) return browseGenre || browseSort !== "rating" ? `#/films?genre=${encodeURIComponent(browseGenre ?? "")}&sort=${browseSort}` : "#/films";
    if (page === 2) return browseGenre || browseSort !== "rating" ? `#/series?genre=${encodeURIComponent(browseGenre ?? "")}&sort=${browseSort}` : "#/series";
    if (page === 3) return `#/mine/${myTab}`;
    if (page === 4) return "#/search";
    if (page === 5) return "#/plugins";
    return "#/";
  };

  const applyHash = () => {
    const raw = window.location.hash || "#/";
    applyingHash.current = true;
    try {
      const [pathPart, queryPart] = raw.replace(/^#/, "").split("?");
      const params = new URLSearchParams(queryPart || "");
      const parts = pathPart.split("/").filter(Boolean);
      if (parts[0] === "settings") {
        // The settings sheet sits over the home page; never leave another page's
        // heading underneath it (e.g. coming from #/search).
        const from = params.get("from");
        if (from === "films") setPage(1);
        else if (from === "series") setPage(2);
        else if (from === "mine") setPage(3);
        else if (from === "search") setPage(4);
        else setPage(0);
        // P3-фикс: прямой вход/возврат по #/settings в kids-режиме — снова через PIN-гейт.
        if (kidsRef.current) setKidsSettingsUnlocked(false);
        setV9RemoteTab(params.get("tab") === "remote" ? "remote" : undefined);
        setV9Settings(true);
        route([]);
        if (mainRef.current) mainRef.current.scrollTop = 0;
        return;
      }
      if (parts[0] === "t" && parts[1]) {
        const titleId = decodeURIComponent(parts[1]);
        const index = filmsRef.current.findIndex((film) => film[12] === titleId);
        const layer = parts[2] || "about";
        // Любой не-настроечный адрес закрывает открытый раздел «Настройки»
        // (Back из настроек, ручная смена hash, возврат по истории).
        if (layer !== "settingsSheet") setV9Settings(false);
        if (index < 0) {
          // Cold deep-link / reload into a title that is not in the bootstrap slice
          // (bootstrap carries 40 of 54 titles): fetch that one title, merge it into
          // films and re-apply this same hash — for every detail layer, not only the player.
          if (!resolvingDeepLinkRef.current) {
            resolvingDeepLinkRef.current = true;
            void api<{ title?: ApiTitle }>(`/api/titles/${encodeURIComponent(titleId)}`)
              .then((data) => {
                if (data?.title?.id) mergeSearchResults([data.title]);
              })
              .catch(() => {})
              .finally(() => {
                resolvingDeepLinkRef.current = false;
                // Unknown title id: a second attempt would loop forever — stay on home.
                if (filmsRef.current.some((film) => film[12] === titleId)) applyHashRef.current();
              });
          }
          return;
        }
        choose((old) => (old === index ? old : index));
        if (["about", "cast", "episodes", "similar", "sources"].includes(layer)) {
          setDetailTab(layer as "about" | "cast" | "episodes" | "similar" | "sources");
        } else if (layer === "source") {
          // Старые ссылки #/t/id/source ведут на деталку с открытой шторкой онлайн-источников.
          setDetailTab("sources");
        }
        const from = params.get("from");
        if (from === "series") setPage(2);
        else if (from === "films") setPage(1);
        else if (from === "mine") {
          setPage(3);
          const tab = params.get("tab");
          if (isMyTab(tab)) setMyTab(tab);
        } else if (from === "search") setPage(4);
        else setPage((p) => (p > 2 ? 0 : p));
        const base: string[] = layer === "play" || layer === "player" ? ["detail", "player"] : ["detail"];
        // KADR · детский режим (task-45): прямой deep-link (source/play/player) на заблокированный тайтл
        // не грузит источники и не запускает плеер — открываем только заглушку «Недоступно в детском режиме».
        const kidsLocked = kidsRef.current && !kidsFilmAllowed(filmsRef.current[index]);
        if (kidsLocked) {
          route(["detail"]);
          choose((old) => (old === index ? old : index));
          pendingPlayRef.current = null;
          return;
        }
        route(base);
        // Cold deep-link / reload into the player (#/t/{id}/player or legacy #/t/{id}/play):
        // sources are not loaded yet, so fetch them and start the first playable row once they arrive.
        if (layer === "player" || layer === "play") {
          // Reload while already playing the same title keeps the mounted <video>; any other entry starts fresh.
          const reloadInPlace = lastHash.current.startsWith(`#/t/${encodeURIComponent(titleId)}/${layer}`) && view === "player" && !!activeSource;
          if (!reloadInPlace) {
            pendingPlayRef.current = { titleId };
            void loadSources(titleId);
          }
        }
        if (layer === "about") focus("primary");
        // Cold deep-link straight into another tab: land keyboard focus on that tab
        // instead of leaving it on <body>.
        else if (["cast", "episodes", "similar", "sources"].includes(layer)) focus("tab-" + layer);
        return;
      }
      // list pages
      setV9Settings(false);
      setV9RemoteTab(undefined);
      setBrowseGenre(params.get("genre") ? decodeURIComponent(params.get("genre") as string) : null);
      const sort = params.get("sort");
    // task-81: «fresh» убран как дубль; старые ссылки ?sort=fresh приходят к работающему «Сначала новые» (added).
    setBrowseSort(sort === "year" || sort === "title" || sort === "added" ? sort : sort === "fresh" ? "added" : "rating");
      if (parts[0] === "films") setPage(1);
      else if (parts[0] === "series") setPage(2);
      else if (parts[0] === "mine" || parts[0] === "my") {
        setPage(3);
        const tab = parts[1];
        if (isMyTab(tab)) setMyTab(tab);
        else {
          // legacy / short links: #/my and #/mine land on the default first tab
          setMyTab("continue");
          const fixed = "#/mine/continue";
          lastHash.current = fixed;
          try { window.history.replaceState({ kadr: fixed, idx: navIdxRef.current }, "", fixed); } catch {}
        }
      } else if (parts[0] === "search") setPage(4);
      else if (parts[0] === "plugins") setPage(5);
      else if (parts[0] === "settings") { setV9RemoteTab(undefined); setV9Settings(true); }
      else setPage(0);
      pendingPlayRef.current = null;
      route((s) => s.filter((v) => v !== "detail" && v !== "source" && v !== "player" && v !== "settingsSheet"));
      if (mainRef.current) mainRef.current.scrollTop = 0;
      // Direct loads / hardware Back into a list page: put focus on the page's
      // entry control instead of leaving it on <body>.
      const firstEntry = parts[0];
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (firstEntry === "search") {
            document.getElementById("query")?.focus({ preventScroll: true });
            return;
          }
          if (firstEntry === "settings") {
            // P3-фикс: в kids-режиме фокус на кнопке PIN-гейта, а не на скрытой строке «Язык».
            (document.getElementById("kidsSettingsUnlock") || document.getElementById("setting0"))?.focus({ preventScroll: true });
            return;
          }
          const root = document.querySelector(".main-pane");
          if (!root || root.hasAttribute("inert")) return;
          const target =
            root.querySelector<HTMLElement>(".browse-view .pcard, .mine-view .pcard, .mine-view .scard") ||
            root.querySelector<HTMLElement>("button[data-row], [data-row]");
          target?.focus({ preventScroll: true });
        });
      });
    } finally {
      applyingHash.current = false;
    }
  };

  applyHashRef.current = applyHash;

  useEffect(() => {
    if (loading || bootError || !films.length) return;
    if (!hashReady.current) {
      hashReady.current = true;
      const bootState = window.history.state as { idx?: number } | null;
      if (bootState && typeof bootState.idx === "number") {
        navIdxRef.current = bootState.idx;
      } else {
        navIdxRef.current = 0;
        try {
          window.history.replaceState({ kadr: window.location.hash || "#/", idx: 0 }, "", window.location.href);
        } catch {}
      }
      let initialHash = window.location.hash;
      try {
        initialHash = window.location.hash ? decodeURIComponent(window.location.hash) : window.location.hash;
      } catch {}
      // Apply any non-root start hash right away; deep title links whose title is not in
      // films yet are resolved by applyHash itself (fetch title → merge → re-apply).
      if (initialHash && initialHash !== "#/" && initialHash.startsWith("#")) {
        applyHashRef.current();
        lastHash.current = window.location.hash;
        return;
      }
    }
    if (applyingHash.current) return;
    // Deep-link title not merged yet: keep the address bar as-is until applyHash has resolved it.
    if (resolvingDeepLinkRef.current || pendingPlayRef.current) return;
    const h = buildHash();
    if (h !== lastHash.current) {
      // Уход из «Настроек» (крестик, Esc, клик по разделу) заменяет запись истории,
      // а не плодит новую: «Назад» после этого возвращает туда, откуда настройки открыли.
      const leavingSettings = lastHash.current.startsWith("#/settings") && !h.startsWith("#/settings");
      lastHash.current = h;
      try {
        if (replaceHashRef.current || leavingSettings) {
          replaceHashRef.current = false;
          const cur = window.history.state as { idx?: number } | null;
          const idx = cur && typeof cur.idx === "number" ? cur.idx : navIdxRef.current;
          window.history.replaceState({ kadr: h, idx }, "", h);
          navIdxRef.current = idx;
        } else {
          const idx = navIdxRef.current + 1;
          window.history.pushState({ kadr: h, idx }, "", h);
          navIdxRef.current = idx;
        }
      } catch {}
    }
  }, [loading, bootError, films.length, page, stack, id, detailTab, browseGenre, browseSort, myTab, v9Settings, v9RemoteTab]);

  useEffect(() => {
    const onPop = () => {
      if (!hashReady.current) return;
      const popState = window.history.state as { idx?: number } | null;
      navIdxRef.current = popState && typeof popState.idx === "number" ? popState.idx : 0;
      const target = window.location.hash || "#/";
      const leavingPlayer =
        stackRef.current.includes("player") && !/^#\/t\/[^/]+\/(player|play)(\/|\?|$)/.test(target);
      if (leavingPlayer) {
        returnTo.current.pop();
        playRequestRef.current += 1;
        pendingPlayRef.current = null;
        try {
          videoRef.current?.pause();
        } catch {}
      }
      lastHash.current = target;
      applyHashRef.current();
      // Browser/hardware Back does not run our own focus code: restore focus to
      // where the user came from (the card that opened the detail page, the tab
      // button…) instead of leaving it on <body>.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          let el: HTMLElement | null = null;
          if (target.startsWith("#/t/")) el = document.getElementById("primary");
          else if (target.startsWith("#/settings")) el = document.getElementById("kidsSettingsUnlock") || document.getElementById("setting0") || document.getElementById("settingsclose");
          else if (target.startsWith("#/search")) el = document.getElementById("query");
          else {
            const remembered = hashFocusMemory.current[target];
            el = remembered ? document.getElementById(remembered) : null;
            if (!el || !el.isConnected) el = mainRef.current?.querySelector<HTMLElement>("button[data-row], a[href][data-row], input[data-row]") || document.getElementById("homePrimary");
          }
          if (el && el.isConnected && !el.closest("[inert]")) el.focus({ preventScroll: true });
        });
      });
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  /** Запомнить выполненные запросы: локально (сразу) и на сервере (/api/search/history). */
  const commitSearchHistory = (values: string[]) => {
    // Сохраняем уже накопленную историю: одиночный запрос (Enter в поиске)
    // добавляется к «Недавним», а не затирает их.
    const next = values.reduce<string[]>(
      (acc, value) => rememberSearch(value, acc),
      searchHistoryRef.current.slice(),
    );
    searchHistoryRef.current = next;
    setSearchHistory(next);
    writeLocalSearchHistory(next);
    // У бэкенда нет POST /api/search/history (405): сервер пишет запрос в историю
    // только при GET /api/catalog?q=… Поэтому для Enter/клика до истечения паузы
    // ввода делаем лёгкий GET с limit=1 — свежий запрос оказывается на сервере.
    const fresh = next[0];
    if (fresh && lastSavedSearch.current.toLocaleLowerCase() !== fresh.toLocaleLowerCase()) {
      lastSavedSearch.current = fresh;
      void fetch(`/api/catalog?q=${encodeURIComponent(fresh)}&limit=1`).catch(() => {});
    }
  };

  /** Enter в поиске (оверлей или страница): показать результаты, оставив запрос редактируемым. */
  const showSearchResults = (raw: string) => {
    const value = raw.trim();
    if (!value) return;
    search(value);
    setSearchCommitted(true);
    setSearchError("");
    setSearchPending(true);
    setSearchLoading(false);
    setSearchIds([]);
    setSearchTotal(0);
    setV9SearchOpen(false);
    setV9Query("");
    commitSearchHistory([value]);
    if (page === 4 && query.trim() === value) setSearchRetry((n) => n + 1);
    go(4);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const field = input.current || document.getElementById("query");
        field?.focus({ preventScroll: true });
      });
    });
  };

  useEffect(() => {
    if (page !== 4) {
      searchRequest.current += 1;
      setSearchLoading(false);
      setSearchPending(false);
      return;
    }
    const trimmed = query.trim();
    // Сервер сам пишет GET /api/catalog?q=… в историю; в локальную историю
    // запрос попадает, только когда поиск реально выполнен (пауза ввода 900 мс
    // или Enter), чтобы посимвольный набор не забивал список «Недавние».
    const request = ++searchRequest.current;
    let historyTimer: number | undefined;
    if (trimmed.length >= 2) {
      historyTimer = window.setTimeout(() => {
        if (searchRequest.current === request) {
          const next = rememberSearch(trimmed, searchHistoryRef.current);
          searchHistoryRef.current = next;
          setSearchHistory(next);
          writeLocalSearchHistory(next);
        }
      }, 900);
    }
    if (!trimmed) {
      setSearchError("");
      setSearchIds([]);
      setSearchTotal(0);
      setSearchLoading(false);
      setSearchPending(false);
      return () => {
        if (historyTimer !== undefined) window.clearTimeout(historyTimer);
      };
    }
    const controller = new AbortController();
    setSearchError("");
    // P7: пока идёт короткий debounce — это ещё не загрузка; скелетон не нужен,
    // мгновенные локальные совпадения уже на экране. loading=true — когда запрос реально в сети.
    setSearchLoading(false);
    setSearchPending(true);
    setSearchIds([]);
    setSearchTotal(0);
    const timer = setTimeout(() => {
      if (request !== searchRequest.current) return;
      setSearchLoading(true);
      void api<{ items: ApiTitle[]; total?: number; api_ms?: number }>(
        `/api/catalog?q=${encodeURIComponent(trimmed)}&limit=500`,
        { signal: controller.signal },
      )
        .then((data) => {
          if (request !== searchRequest.current) return;
          const items = Array.isArray(data.items) ? data.items : [];
          const indexes = mergeSearchResults(items);
          setSearchIds(indexes);
          setSearchIdsFor(trimmed);
          setSearchTotal(typeof data.total === "number" ? data.total : indexes.length);
          setSearchLoading(false);
          setSearchPending(false);
        })
        .catch((error) => {
          if (request !== searchRequest.current || controller.signal.aborted) return;
          setSearchIds([]);
          setSearchTotal(0);
          setSearchError(localizeError(error, ru, "search"));
          setSearchLoading(false);
          setSearchPending(false);
        });
    }, 90);
    return () => {
      clearTimeout(timer);
      if (historyTimer !== undefined) window.clearTimeout(historyTimer);
      controller.abort();
    };
  }, [page, query, dataVersion, ru, searchRetry]);

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      persistCurrent();
    }, 3000);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") persistCurrent({ keepalive: true });
    };
    const onPageHide = () => persistCurrent({ keepalive: true });
    const onBeforeUnload = () => flushProgressBeacon();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [playing, id, source, playbackItem]);

  /* Polish · «Пропустить интро»: уведомление «Интро пропущено · mm:ss» гаснет само, а смена серии
     или уход из плеера сбрасывают запомненный выбор (он живёт до конца текущего источника).
     Оба хука безусловны и стоят здесь, до ранних return'ов (иначе Rules of Hooks / React #310). */
  useEffect(() => {
    if (!skipNotice) return;
    const timer = window.setTimeout(() => setSkipNotice(""), 2400);
    return () => window.clearTimeout(timer);
  }, [skipNotice, pulse, playing]);
  const introKeyForReset = sourceRows[source]?.id || "";
  useEffect(() => {
    if (!playing || !introSkipped) return;
    if (introSkippedRef.current && introSkippedRef.current.key !== introKeyForReset) {
      introSkippedRef.current = null;
      setIntroSkipped(null);
    }
  }, [playing, introKeyForReset, introSkipped]);

  /* Next-episode countdown: ticks once a second while running; at 0 launches the queued row. */
  useEffect(() => {
    if (!nextCountdown?.running || !playing) return;
    const timer = window.setInterval(() => {
      setNextCountdown((cur) => (cur && cur.running ? { ...cur, seconds: Math.max(0, cur.seconds - 1) } : cur));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [nextCountdown?.running, nextCountdown?.index, playing]);

  useEffect(() => {
    if (!nextCountdown || nextCountdown.seconds > 0 || !playing) return;
    const target = nextIndexRef.current;
    nextIndexRef.current = -1;
    setNextCountdown(null);
    if (target >= 0) void startNext(target);
  }, [nextCountdown, playing]);

  // task-87: баннер «Следующая серия» не должен перекрывать трек/транспорт и перехватывать клики по перемотке.
  // Он bottom-якорный, а нижняя OSD-панель растёт вверх, когда видна строка «Пропустить интро/пересказ»; поэтому
  // смещение считается по фактическому положению трека (player.bottom − track.top + 10px) и обновляется через
  // ResizeObserver на панель/плеер + resize. Значение уходит в CSS-переменную `--pe-next-bottom` на самом баннере.
  const nextBannerShown = nextCountdown !== null;
  useLayoutEffect(() => {
    if (!nextBannerShown) return;
    const place = () => {
      const banner = nextBannerRef.current;
      const track = seekTrackRef.current;
      const player = playerRef.current;
      if (!banner || !track || !player) return;
      const tr = track.getBoundingClientRect();
      const pr = player.getBoundingClientRect();
      if (tr.height <= 0 || pr.height <= 0) return;
      let bottom = Math.max(0, Math.round(pr.bottom - tr.top)) + 10;
      // v9 OSD: the hooks tray and the «Пропустить интро» row float above the deck, so the next-episode
      // banner must clear them as well (otherwise the glass cards overlap when both are on screen).
      const floating = player.querySelectorAll<HTMLElement>(".player-bottom .kadr-hooks, .player-chrome .kadr-hooks, .pe-skip-row");
      floating.forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.width > 0) bottom = Math.max(bottom, Math.round(pr.bottom - r.top) + 12);
      });
      banner.style.setProperty("--pe-next-bottom", `${bottom}px`);
    };
    place();
    // next paint after fonts/layout settle (title fetch may reflow the card copy), and once more on the next frame.
    const raf = window.requestAnimationFrame(place);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(place);
      const player = playerRef.current;
      const bar = seekTrackRef.current?.closest(".player-bottom") as HTMLElement | null;
      const actions = seekTrackRef.current?.closest(".player-bottom")?.querySelector(".player-actions") as HTMLElement | null;
      if (player) ro.observe(player);
      if (bar) ro.observe(bar);
      if (actions) ro.observe(actions);
      if (seekTrackRef.current) ro.observe(seekTrackRef.current);
    }
    // The floating skip row mounts/unmounts as segments change; re-place the banner when it does.
    let mo: MutationObserver | null = null;
    const playerEl = playerRef.current;
    if (typeof MutationObserver !== "undefined" && playerEl) {
      mo = new MutationObserver(place);
      mo.observe(playerEl, { childList: true, subtree: true });
    }
    window.addEventListener("resize", place);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", place);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [nextBannerShown, nextCountdown?.index]);

  // task-87: клавиатура/пульт — при появлении баннера фокус переходит на «Смотреть сейчас» (основное действие),
  // а после закрытия баннера (Cancel, «Смотреть сейчас», автопереход) возвращается на Play/Pause. Переход
  // выполняется только на границе «показан ↔ скрыт», поэтому тики таймера не крадут фокус у пользователя.
  useLayoutEffect(() => {
    const shown = nextCountdown !== null;
    const was = nextBannerWasShownRef.current;
    if (shown && !was) {
      nextBannerWasShownRef.current = true;
      const raf = window.requestAnimationFrame(() => {
        const banner = nextBannerRef.current;
        if (!banner) return;
        const watch =
          banner.querySelector<HTMLButtonElement>("[data-next-action='watch']") ||
          banner.querySelector<HTMLButtonElement>(".kadr-next-actions .kadr-next-btn:not(.is-primary)") ||
          banner.querySelector<HTMLButtonElement>(".kadr-next-actions .kadr-next-btn");
        watch?.focus({ preventScroll: true });
      });
      return () => window.cancelAnimationFrame(raf);
    }
    if (!shown && was) {
      nextBannerWasShownRef.current = false;
      // после ухода из плеера `playing` уже false и #pause может не существовать — тогда фокус не трогаем
      const raf = window.requestAnimationFrame(() => {
        const play = document.getElementById("pause");
        if (play && document.querySelector(".player")) play.focus({ preventScroll: true });
      });
      return () => window.cancelAnimationFrame(raf);
    }
  }, [nextBannerShown, nextCountdown?.index]);

  // task-70 (R12): when a Credits segment is known and playback enters it, start the next-episode countdown
  // at the beginning of the credits (not only at `ended`). Layout effect so the card is in place before paint.
  useLayoutEffect(() => {
    if (!playing || !videoReady || creditsDone || !autoNextRef.current || demo) return;
    const credits = timeline.segments.find((s) => s.kind === "credits");
    if (!credits) return;
    const tNow = videoRef.current?.currentTime ?? pos;
    if (tNow * 1000 < credits.start_ms) return;
    const next = nextPlayableIndex(source);
    if (next < 0) return;
    if (nextIndexRef.current === next && nextIndexRef.current >= 0) return;
    nextIndexRef.current = next;
    setNextCountdown({ index: next, seconds: 8, running: true });
    setCreditsDone(true);
    wake((p) => p + 1);
  }, [playing, videoReady, creditsDone, pos, timeline, source, demo]);

  // task-70 (R12): teaser — look up the next episode's title (TMDb/local DB via /api/titles/{id}) once per
  // next index; a short-lived module cache avoids refetching when the card reopens. Never blocks playback.
  const nextRowForTeaser = nextCountdown ? sourceRows[nextCountdown.index] : undefined;
  const nextTeaserKey = nextRowForTeaser ? `${name(id)}|${nextRowForTeaser.season ?? ""}|${nextRowForTeaser.episode ?? ""}|${nextRowForTeaser.id}` : "";
  useEffect(() => {
    if (!nextTeaserKey || !nextRowForTeaser || nextRowForTeaser.episode == null) return;
    const cacheKey = `${films[id]?.[12] || id}:${nextRowForTeaser.season ?? ""}:${nextRowForTeaser.episode}`;
    if (nextEpTitles[cacheKey] || nextEpTitleReq.current === cacheKey) return;
    nextEpTitleReq.current = cacheKey;
    let alive = true;
    api<{ episodes?: { season?: number | null; episode?: number | null; title?: { ru?: string | null; en?: string | null } | null }[] }>(`/api/titles/${encodeURIComponent(films[id]?.[12] || "")}`)
      .then((data) => {
        if (!alive) return;
        const hit = (Array.isArray(data.episodes) ? data.episodes : []).find((ep) => ep && ep.season === nextRowForTeaser.season && ep.episode === nextRowForTeaser.episode);
        const ruTitle = hit?.title?.ru || "";
        const enTitle = hit?.title?.en || ruTitle;
        const label = ru ? ruTitle || enTitle : enTitle || ruTitle;
        if (label) setNextEpTitles((old) => ({ ...old, [cacheKey]: label }));
      })
      .catch(() => {})
      .finally(() => {
        if (nextEpTitleReq.current === cacheKey) nextEpTitleReq.current = "";
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextTeaserKey, ru]);
  // Warm the next episode's metadata (duration/size/still) while the user is still watching the current one.
  useEffect(() => {
    if (!playing || !timelineSourceId) return;
    const next = nextPlayableIndex(source);
    const row = next >= 0 ? sourceRows[next] : undefined;
    if (!row || row.isOnline || row.episode == null) return;
    const key = `${films[id]?.[12] || id}:${row.season ?? ""}:${row.episode}`;
    if (nextEpTitles[key]) return;
    const timer = window.setTimeout(() => {
      void api<{ items?: unknown[] }>(`/api/titles/${encodeURIComponent(films[id]?.[12] || "")}`)
        .then((data) => {
          const hit = (Array.isArray(data.items) ? data.items : []).find((ep) => {
            const e = ep as { season?: number | null; episode?: number | null; title?: { ru?: string | null; en?: string | null } | null };
            return e && e.season === row.season && e.episode === row.episode;
          }) as { title?: { ru?: string | null; en?: string | null } | null } | undefined;
          const label = (ru ? hit?.title?.ru || hit?.title?.en : hit?.title?.en || hit?.title?.ru) || "";
          if (label) setNextEpTitles((old) => ({ ...old, [key]: label }));
        })
        .catch(() => {});
    }, 1500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, timelineSourceId, source, ru]);

  // task-69: native <track> elements stay disabled while our own cue overlay renders the
  // active track (it honours the sync offset and shares the html[data-subtitle-*] hooks).
  // Native rendering remains the fallback when a track's cues cannot be loaded.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    Array.from(video.textTracks).forEach((track, index) => {
      const active = subtitleTracks.length > 0 && subs === index + 1;
      const nativeFallback = subCuesError !== "" || (subCues.length === 0 && !subCuesLoading && subCuesTrackId !== subtitleTracks[index]?.id);
      track.mode = active && nativeFallback ? "showing" : "disabled";
    });
  }, [subs, subtitleTracks, videoReady, subCues, subCuesError, subCuesLoading, subCuesTrackId]);

  useEffect(() => {
    if (subs > subtitleTracks.length) caption(0);
  }, [subs, subtitleTracks.length]);

  // task-69: whenever the active track changes (or the video starts), fetch its cues.
  const activeSubTrackId = subs > 0 && subs <= subtitleTracks.length ? subtitleTracks[subs - 1]?.id || "" : "";
  const activeSubSourceId = playing ? sourceRows[source]?.id || "" : "";
  useEffect(() => {
    if (!activeSubTrackId || !activeSubSourceId) {
      subCuesRequest.current += 1;
      subCuesTrackIdRef.current = "";
      setSubCuesTrackId("");
      setSubCues([]);
      setSubCuesLoading(false);
      setSubCuesError("");
      return;
    }
    if (subCuesTrackIdRef.current === activeSubTrackId && subCuesTrackId === activeSubTrackId) return;
    void loadSubtitleCues(activeSubSourceId, activeSubTrackId);
  }, [activeSubTrackId, activeSubSourceId]);

  // task-69: the cue overlay follows the live <video> clock via rAF (timeupdate fires only
  // 4–10 times per second, too coarse for a 0.1 s offset). The overlay text is written
  // imperatively; videoTick only bumps React state when the active cue index changes.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let lastText = "";
    let lastActive = -1;
    const tick = () => {
      raf = window.requestAnimationFrame(tick);
      const video = videoRef.current;
      if (!video) return;
      const tMs = video.currentTime * 1000 - subtitleOffsetRef.current;
      if (!activeSubTrackId || subCuesTrackIdRef.current !== activeSubTrackId || !subCues.length) {
        if (lastText !== "") {
          lastText = "";
          if (subOverlayRef.current) subOverlayRef.current.textContent = "";
        }
        if (lastActive !== -1) {
          lastActive = -1;
          subActiveIndexRef.current = -1;
          setSubActiveIndex(-1);
        }
        return;
      }
      let active = -1;
      let text = "";
      for (let i = 0; i < subCues.length; i++) {
        const cue = subCues[i];
        if (cue.startMs > tMs) break;
        if (cue.startMs <= tMs && tMs < cue.endMs) {
          active = i;
          text += (text ? "\n" : "") + cue.text;
        }
      }
      if (text !== lastText) {
        lastText = text;
        const el = subOverlayRef.current;
        if (el) el.textContent = text;
      }
      if (active !== lastActive) {
        lastActive = active;
        subActiveIndexRef.current = active;
        setSubActiveIndex(active);
      }
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [playing, activeSubTrackId, subCues, videoReady]);

  // task-69: Esc closes the transcript first, then the subtitle popover; focus returns to
  // the CC button. Capture phase so the player's global Escape handler does not close the player.
  useEffect(() => {
    if (!subsMenuOpen && !transcriptOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (transcriptOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeTranscript(true);
      } else if (subsMenuOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeSubsMenu(true);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [subsMenuOpen, transcriptOpen]);


  // task-71: A–B loop. A rAF watcher (finer than timeupdate) jumps back to A whenever the live
  // clock reaches B, for any playbackRate. Guards: B−A ≥ 0.3 s, a 250 ms cooldown between jumps
  // (no infinite seek storm if a seek cannot complete), paused/seeking/ended states are skipped,
  // and the loop is cleared when the source or the player changes.
  useEffect(() => {
    if (!playing || abA == null || abB == null) return;
    if (abB - abA < AB_MIN_MS) return;
    let raf = 0;
    const tick = () => {
      raf = window.requestAnimationFrame(tick);
      const video = videoRef.current;
      if (!video || video.paused || video.seeking || video.ended) return;
      const { aMs, bMs } = abRef.current;
      if (aMs == null || bMs == null || bMs - aMs < AB_MIN_MS) return;
      if (video.currentTime * 1000 >= bMs) {
        const now = Date.now();
        if (now - abGuardRef.current < AB_COOLDOWN_MS) return;
        abGuardRef.current = now;
        abLoopCountRef.current += 1;
        seek(aMs / 1000);
      }
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [playing, abA, abB, videoReady]);

  // task-71: leaving the player or switching the source clears A–B and closes the hooks UI.
  useEffect(() => {
    abGuardRef.current = 0;
    setAbA(null);
    setAbB(null);
  }, [hooksSourceKey]);
  useEffect(() => {
    if (!playing) {
      setAbA(null);
      setAbB(null);
      setBmOpen(false);
      setStatsOpen(false);
      setHookNotice("");
    }
  }, [playing]);

  // task-71: load the bookmarks of the current title from the server (persisted in SQLite).
  useEffect(() => {
    if (!playing || !hooksTitleKey) return;
    if (bmTitleRef.current !== hooksTitleKey) {
      setBmItems([]);
      setBmError("");
    }
    if (bmLoadedRef.current === hooksTitleKey) return;
    bmLoadedRef.current = hooksTitleKey;
    void loadBookmarks(hooksTitleKey);
  }, [playing, hooksTitleKey]);

  // task-71: statistics overlay refresh (~500 ms) — the rows are painted imperatively into the
  // tbody, so this never re-renders App and never touches focus.
  useEffect(() => {
    if (!playing || !statsOpen) return;
    let cancelled = false;
    const paint = () => {
      if (cancelled) return;
      const tbody = statsTbodyRef.current;
      if (!tbody) return;
      const snap = samplePlayerStats();
      if (snap) paintStatsRows(tbody, snap, ru);
    };
    paint();
    const timer = window.setInterval(paint, 500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [playing, statsOpen, ru, videoReady]);

  // task-71: Esc closes the bookmark list first, then the stats overlay — before the global
  // Escape (capture phase, same pattern as the subtitle popovers). Focus goes back to the toggle.
  useEffect(() => {
    if (!bmOpen && !statsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (bmOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeBookmarks(true);
      } else if (statsOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setStatsOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [bmOpen, statsOpen]);

  // task-69: close the popovers when leaving the player.
  useEffect(() => {
    if (!playing) {
      setSubsMenuOpen(false);
      setTranscriptOpen(false);
    }
  }, [playing]);

  useEffect(() => {
    focus("homePrimary");
  }, []);

  /**
   * Arrow-key movement for everything that is not the drawer or a menu list.
   * Grids (catalogue, "My" continue, suggestions) are traversed by visual rows
   * and columns, so the path stays right at 2/4/5/6/7 columns alike.
   */
  function applyContentArrow(el: HTMLElement | null, k: string) {
    const dir = k === "ArrowLeft" || k === "ArrowUp" ? -1 : 1;
    const root = (el && el.closest(".detail-layer, .sheet, .main-pane, .quicklook-layer, .ql-panel")) as HTMLElement | null;
    const scope: ParentNode = root || document;
    // v9 has a fixed sidebar instead of the legacy drawer: ← at the left edge lands on its page item.
    const openNavOrTopbar = () => {
      if (document.documentElement.classList.contains("v9")) {
        const navId = page === 4 ? "v9nav--1" : "v9nav-" + page;
        (document.getElementById(navId) || document.getElementById("v9nav-0"))?.focus();
        return;
      }
      openMenu();
    };
    const visible = (a: HTMLElement) => {
      const r = a.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const pane = root === mainRef.current ? mainRef.current : null;
    const reduceMotion = () =>
      document.documentElement.classList.contains("kadr-reduced-motion") ||
      (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    // Fixed masthead: top bar on desktop, bottom bar on mobile — focused rows stay clear of it.
    const scrollMargins = () => {
      const bar = document.querySelector<HTMLElement>(".v9-side");
      const br = bar?.getBoundingClientRect();
      let top = 10;
      let bottom = 14;
      if (br && br.width > 0 && br.height > 0) {
        if (br.top <= 8 && br.bottom <= 160) top = Math.round(br.bottom) + 12;
        else if (br.bottom >= window.innerHeight - 8 && br.top >= window.innerHeight - 160) bottom = Math.round(window.innerHeight - br.top) + 12;
      }
      return { top, bottom };
    };
    const sectionOf = (node: HTMLElement | null) => {
      if (!node) return null;
      return (
        node.closest<HTMLElement>(".nx-chapter, .nx-hero, .nx-mood, .nx-foot, .nx-dv-tabs, .browse-toolbar, .mine-tabs, .kcol-section") ||
        node
      );
    };
    // Vertical move: scroll just enough to keep the focused card visible. When the move
    // enters another section (a different shelf / category), bring that section's heading
    // and row to the top so the new context is readable.
    const moveFocusVertical = (target: HTMLElement, from: HTMLElement) => {
      if (!(pane && pane.contains(target))) {
        target.focus();
        return;
      }
      target.focus({ preventScroll: true });
      const behavior: ScrollBehavior = reduceMotion() ? "auto" : "smooth";
      const pr = pane.getBoundingClientRect();
      const { top: insetTop, bottom: insetBottom } = scrollMargins();
      const viewTop = pr.top + insetTop;
      const viewBottom = pr.bottom - insetBottom;
      const tr = target.getBoundingClientRect();
      const fromSection = sectionOf(from);
      const toSection = sectionOf(target);
      const sectionChanged =
        !!toSection && toSection !== fromSection && toSection.matches(".nx-chapter, .nx-hero, .nx-mood, .nx-foot, .kcol-section");
      const sr = sectionChanged && toSection ? toSection.getBoundingClientRect() : null;
      let delta = 0;
      if (sr && sr.height > 0 && sr.height <= viewBottom - viewTop) {
        delta = sr.top - viewTop;
      } else if (tr.bottom > viewBottom) {
        delta = tr.top >= viewTop ? tr.bottom - viewBottom : tr.top - viewTop;
      } else if (tr.top < viewTop) {
        delta = tr.top - viewTop;
      }
      if (Math.abs(delta) > 2) {
        const max = Math.max(0, pane.scrollHeight - pane.clientHeight);
        pane.scrollTo({ top: Math.max(0, Math.min(max, pane.scrollTop + delta)), behavior });
      }
    };
    // Horizontal move inside a visual row: the rail scrolls sideways natively.
    const moveFocusHorizontal = (target: HTMLElement) => {
      if (!(pane && pane.contains(target))) {
        target.focus();
        return;
      }
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest", inline: "nearest", behavior: reduceMotion() ? "auto" : "smooth" });
    };
    const items = Array.from(
      scope.querySelectorAll<HTMLElement>("[data-row]"),
    ).filter(
      (a) =>
        !a.closest("[inert]") &&
        a.matches("button, a[href], input, select, textarea, [tabindex]") &&
        visible(a),
    );
    if (!el) {
      items[0]?.focus();
      return;
    }
    const row = Number(el.dataset.row ?? el.closest<HTMLElement>("[data-row]")?.dataset.row);
    if (!Number.isFinite(row)) {
      items[0]?.focus();
      return;
    }
    const cx = (a: HTMLElement) => {
      const r = a.getBoundingClientRect();
      return r.left + r.width / 2;
    };
    // Tabs: left/right change the active tab (roving tabindex).
    const tablist = el.closest<HTMLElement>("[role='tablist']");
    if (tablist && el.getAttribute("role") === "tab") {
      if (k === "ArrowLeft" || k === "ArrowRight") {
        const tabs = Array.from(tablist.querySelectorAll<HTMLElement>("[role='tab']"));
        const at = tabs.indexOf(el);
        const next = tabs[at + dir];
        if (next) {
          next.focus();
          next.click();
        } else if (dir < 0 && at === 0 && view === "main" && !detail && !settingsSheet && !menuOpen && !tablist.closest(".dv-tabs")) {
          // ← from the first tab of a page (e.g. "Моё") opens the navigation sheet.
          openNavOrTopbar();
        }
        return;
      }
      if (k === "ArrowDown") {
        const below = items.filter((a) => Number(a.dataset.row) > row).sort((a, b) => Number(a.dataset.row) - Number(b.dataset.row))[0];
        const sameRow = below ? items.filter((a) => Number(a.dataset.row) === Number(below.dataset.row)) : [];
        // From a page tablist ↓ enters the first cell of the next row (leftmost),
        // so ← from that card comes straight back to the sheet.
        const target = tablist.closest(".mine-view") ? sameRow[0] : sameRow.sort((a, b) => Math.abs(cx(el) - cx(a)) - Math.abs(cx(el) - cx(b)))[0];
        if (target) {
          moveFocusVertical(target, el);
        } else if (root) {
          root.scrollBy({ top: 240, behavior: "smooth" });
        }
        return;
      }
      if (k === "ArrowUp") {
        const above = items.filter((a) => Number(a.dataset.row) < row && !a.closest("[role='tablist']"));
        if (above.length === 0 && root) root.scrollBy({ top: -240, behavior: "smooth" });
        return;
      }
    }
    // Visual grid traversal.
    const grid = el.closest<HTMLElement>(".browse-grid, .mine-continue-grid");
    if (grid && grid.contains(el)) {
      const cells = Array.from(grid.querySelectorAll<HTMLElement>("[data-row]")).filter(visible);
      const er = el.getBoundingClientRect();
      if (k === "ArrowLeft" || k === "ArrowRight") {
        const at = cells.indexOf(el);
        const next = cells[at + dir];
        if (next) moveFocusHorizontal(next);
        // Left from the very first tile of the page reaches for the navigation sheet.
        else if (at === 0 && dir < 0 && view === "main" && !detail && !settingsSheet && !menuOpen) openNavOrTopbar();
        return;
      }
      const rows = new Map<number, HTMLElement[]>();
      for (const c of cells) {
        const top = Math.round(c.getBoundingClientRect().top / 4) * 4;
        const list = rows.get(top) || [];
        list.push(c);
        rows.set(top, list);
      }
      const tops = Array.from(rows.keys()).sort((a, b) => a - b);
      const myTop = tops.reduce((best, t) => (Math.abs(t - er.top) < Math.abs(best - er.top) ? t : best), tops[0]);
      const neighbours = tops.filter((t) => (dir > 0 ? t > myTop + 4 : t < myTop - 4)).sort((a, b) => (dir > 0 ? a - b : b - a));
      const nextRow = neighbours[0] != null ? rows.get(neighbours[0]) : undefined;
      if (nextRow && nextRow.length) {
        const ex = er.left + er.width / 2;
        const pick = nextRow
          .slice()
          .sort((a, b) => {
            const ax = Math.abs(cx(a) - ex);
            const bx = Math.abs(cx(b) - ex);
            if (Math.abs(ax - bx) < 1) {
              // tie: keep the same column position where possible
              return cells.indexOf(a) - cells.indexOf(b);
            }
            return ax - bx;
          })[0];
        if (pick) {
          moveFocusVertical(pick, el);
          return;
        }
      }
      // No cell that way — keep scrolling so nothing below is unreachable from the remote.
      if (dir > 0) {
        const container = root?.classList.contains("detail-layer") ? root : (mainRef.current || root);
        if (container && container.scrollTop < container.scrollHeight - container.clientHeight - 4) {
          container.scrollBy({ top: 220, behavior: "smooth" });
        }
        return;
      }
      // ↑ from the top row: back to the page's own header controls (filters / tabs).
      const headerControl =
        grid.closest(".mine-view")
          ? document.querySelector<HTMLElement>(".mine-view .mine-tab.is-active")
          : grid.closest(".browse-view")
            ? document.querySelector<HTMLElement>(".browse-view .browse-toolbar .menu-select-btn, .browse-view .browse-toolbar .toolbar-chip, .browse-view .editorial-back")
            : null;
      if (headerControl) {
        headerControl.focus({ preventScroll: true });
        const pane = root === mainRef.current ? mainRef.current : root;
        if (pane) {
          const pr = pane.getBoundingClientRect();
          const hr = headerControl.getBoundingClientRect();
          if (hr.top < pr.top + 8) pane.scrollTo({ top: Math.max(0, pane.scrollTop + (hr.top - pr.top) - 24), behavior: "smooth" });
        }
        return;
      }
      if (grid.getBoundingClientRect().top < 60 && root === mainRef.current && mainRef.current) {
        mainRef.current.scrollBy({ top: -160, behavior: "smooth" });
      }
      return;
    }
    // Top-level controls (page actions, shelves, rails, tiles): move by what is actually
    // on screen, not by the numbered data-row slots. Container wrappers that merely hold
    // other focusable cards are not destinations.
    const navItems = items.filter((a) => !items.some((b) => b !== a && a.contains(b)));
    if (k === "ArrowLeft" || k === "ArrowRight") {
      const er = el.getBoundingClientRect();
      // The visual row the focused card sits in (rails, shelves, hero actions).
      const band = navItems
        .filter((a) => {
          if (a === el) return true;
          const r = a.getBoundingClientRect();
          const overlap = Math.min(r.bottom, er.bottom) - Math.max(r.top, er.top);
          return overlap > Math.min(r.height, er.height) * 0.5;
        })
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      const at = band.indexOf(el);
      const next = at >= 0 ? band[at + dir] : undefined;
      if (next) moveFocusHorizontal(next);
      else if (at === 0 && dir < 0 && view === "main" && !detail && !settingsSheet && !menuOpen) openNavOrTopbar();
      return;
    }
    const ex = cx(el);
    const er = el.getBoundingClientRect();
    // Vertical move: only to cards in a later/earlier visual row, preferring the ones
    // that overlap the focused card horizontally (same column). Side panels never pull
    // focus just because they happen to sit lower; numbered data-row slots are ignored.
    const candidates = navItems
      .filter((a) => a !== el)
      .map((a) => ({ a, r: a.getBoundingClientRect() }))
      .filter((c) => (dir > 0 ? c.r.top > er.top + 16 : c.r.top < er.top - 16));
    if (candidates.length) {
      const aligned = candidates.filter((c) => Math.min(c.r.right, er.right) - Math.max(c.r.left, er.left) > 0);
      const pool = (aligned.length ? aligned : candidates).slice();
      const rowDist = (c: { r: DOMRect }) => (dir > 0 ? c.r.top : -c.r.top);
      pool.sort((p, q) => rowDist(p) - rowDist(q));
      const nearestTop = pool[0].r.top;
      const row = pool.filter((c) => Math.abs(c.r.top - nearestTop) <= 24);
      const target = row.sort((p, q) => {
        const dx = Math.abs(cx(p.a) - ex);
        const dy = Math.abs(cx(q.a) - ex);
        if (Math.abs(dx - dy) < 2) return navItems.indexOf(p.a) - navItems.indexOf(q.a);
        return dx - dy;
      })[0];
      moveFocusVertical(target.a, el);
      return;
    }
    // Nothing (or nothing more) in that direction: move the view instead of trapping focus.
    if (root) {
      const moving = dir > 0 ? root.scrollTop < root.scrollHeight - root.clientHeight - 4 : root.scrollTop > 4;
      if (moving) root.scrollBy({ top: dir * 220, behavior: "smooth" });
    }
  }

  useEffect(() => {
    osd(true);
    if (playing && videoReady && !paused && !end) {
      window.clearTimeout(osdTimer.current);
      osdAwake.current = true;
      osdTimer.current = window.setTimeout(() => {
        osdTimer.current = 0;
        osdAwake.current = false;
        osdManualShowRef.current = false;
        osdHoldUntil.current = 0;
        osd(false);
      }, 3500);
      return () => {
        window.clearTimeout(osdTimer.current);
        osdTimer.current = 0;
      };
    }
    osdAwake.current = false;
  }, [pulse, playing, paused, end, videoReady]);

  // Document title and language follow the current screen (tab list, screen readers).
  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.lang = ru ? "ru" : "en";
    const screen = playing ? "" : v9Settings ? t("Settings", "Настройки") : detail ? name(id) : page === 1 ? t("Films", "Фильмы") : page === 2 ? t("Series", "Сериалы") : page === 3 ? t("My library", "Моё") : page === 4 ? t("Search", "Поиск") : page === 5 ? t("Plugins", "Плагины") : "";
    document.title = screen ? `${screen} — KADR` : "KADR — частный кинотеатр";
  }, [ru, page, detail, playing, id, films.length, lang, v9Settings]);

  useEffect(() => {
    function key(e: KeyboardEvent) {
      const k = e.key,
        el = document.activeElement as HTMLElement | null;
      // The first-run dialog is modal on its own: keyboard (Enter/Space on buttons,
      // arrows, Tab) belongs to the dialog; it handles Esc itself.
  if (onboardOpen) return;
  // ТВ-слой (привязка/пульт) сам владеет клавиатурой: хоткеи плеера молчат, пока он открыт.
  if (document.querySelector(".tvc-root")) return;
  // «Клавиши и пульт» — модальный оверлей: Esc / «?» / Tab обрабатывает сам ShortcutsHelp.
  if (helpOpen || matchOpen || remoteOpen) return;
  // task-64 (F5): «Что посмотреть вечером» — модалка сама обрабатывает Esc/Tab/стрелки.
  if (document.querySelector(".mood-layer")) return;
    // Детский режим (task-45): пока открыт диалог PIN, клавиатура принадлежит только ему.
    if (document.querySelector(".kids-pin-layer")) return;
    // Оверлей поиска v9 сам владеет клавиатурой (capture-слушатель выше: Tab/↑/↓/Esc/Enter),
    // а стрелки в поле должны свободно двигать каретку/выделение.
    if (el?.closest(".v9-search")) return;
      kb(true);
      wake((p) => p + 1);
      const typing = Boolean(
        el &&
          (el.tagName === "INPUT" ||
            el.tagName === "TEXTAREA" ||
            el.tagName === "SELECT" ||
            el.isContentEditable),
      );
      const modalLayer = Boolean(
        quickLook ||
          menuOpenRef.current ||
          document.querySelector(".sheet-layer, .kadr-drawer-layer.is-open, .quicklook-layer, .ob-layer"),
      );
      // «?» (Shift + /) — открыть памятку «Клавиши и пульт» с любого экрана, кроме полей ввода.
      if (false && k === "?" && !e.ctrlKey && !e.metaKey && !e.altKey && !typing) {
        e.preventDefault();
        openHelp();
        return;
      }
      // «/» — фокус в поле поиска с любого экрана; не мешает вводу текста и открытым шитам.
      if (
        k === "/" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !typing &&
        !modalLayer &&
        view !== "player"
      ) {
        e.preventDefault();
        if (page !== 4) go(4);
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const field = input.current || (document.getElementById("query") as HTMLInputElement | null);
            field?.focus({ preventScroll: true });
          });
        });
        return;
      }
      if (k === "Tab" && !menuOpen && view === "main" && !detail && !settingsSheet) {
        // First Tab on a page reveals the "skip to content" entry; the next Tab walks on.
        if (!skipShown) {
          setSkipShown(true);
          if (!e.shiftKey && (!el || el === document.body || el.id === "menuToggle")) {
            e.preventDefault();
            skipToRef.current?.focus();
            return;
          }
        }
      }
      if (menuOpen && (k === "Escape" || k === "Backspace")) {
        e.preventDefault();
        closeMenu();
        return;
      }
      if (menuOpen && isPreview()) {
        // A hover preview has no focus of its own. The first deliberate key
        // (Tab, Enter, Space, ↑, ↓) promotes it to the real menu and lands on
        // the current section; all other keys still belong to the page.
        const deliberate = k === "Tab" || k === "Enter" || k === " " || k === "ArrowDown" || k === "ArrowUp";
        if (!deliberate) return;
        e.preventDefault();
        pinMenu(false);
        return;
      }
      if (menuOpen && k === "Tab") {
        // Focus walks the panel explicitly and wraps (reverse on Shift+Tab).
        const items = Array.from(
          document.querySelectorAll<HTMLElement>("#sideDrawer button:not([disabled]), #sideDrawer [href], #sideDrawer [tabindex]:not([tabindex='-1'])"),
        ).filter((node) => node.offsetParent !== null);
        if (items.length) {
          e.preventDefault();
          const goNext = !e.shiftKey;
          const first = items[0];
          const last = items[items.length - 1];
          if (!el || !el.closest("#sideDrawer")) {
            // The panel is still mounting after a click: start from the current section.
            (document.getElementById("nav" + page) || first).focus({ preventScroll: true });
            return;
          }
          const at = items.indexOf(el);
          const next = at + (goNext ? 1 : -1);
          (next < 0 ? last : next >= items.length ? first : items[next]).focus({ preventScroll: true });
          return;
        }
      }
      // An open sheet handles its own Tab loop (onKeyDown on the dialog); skip
      // events it already consumed so focus doesn't advance twice.
      if (e.defaultPrevented) return;
      // TV/hardware Back key: behaves like the in-app Back button (closes overlays first).
      if (k === "GoBack" || k === "BrowserBack" || k === "XF86Back") {
        e.preventDefault();
        if (v9SearchOpen) {
          setV9SearchOpen(false);
          setV9Query("");
          return;
        }
        if (v9Settings) {
          closeV9Settings();
          return;
        }
        back();
        return;
      }
      if (menuOpen && k === "ArrowRight") {
        e.preventDefault();
        const inDrawer = Boolean(el && el.closest("#sideDrawer"));
        closeMenu(false);
        if (inDrawer) focusContent();
        return;
      }
      const editing =
        el === input.current ||
        (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable));
      // Settings: inline reset confirmation owns ↑↓/Esc while it is open.
      if (view === "settingsSheet" && confirmReset && el?.closest(".kadr-confirm")) {
        if (k === "Escape") {
          e.preventDefault();
          setConfirmReset(null);
          window.setTimeout(() => document.getElementById("settingReset")?.focus({ preventScroll: true }), 0);
          return;
        }
        if (k === "ArrowUp" || k === "ArrowDown" || k === "ArrowLeft" || k === "ArrowRight" || k === "Tab") {
          const btns = Array.from(el.closest(".kadr-confirm")!.querySelectorAll<HTMLElement>("button:not([disabled])"));
          const at = btns.indexOf(el);
          e.preventDefault();
          btns[(at + (k === "ArrowUp" || k === "ArrowLeft" || (k === "Tab" && e.shiftKey) ? -1 : 1) + btns.length) % btns.length]?.focus();
          return;
        }
      }
      if (view === "settingsSheet" && confirmReset && k === "Escape") {
        e.preventDefault();
        setConfirmReset(null);
        window.setTimeout(() => document.getElementById("settingReset")?.focus({ preventScroll: true }), 0);
        return;
      }
      if (playing && (paramsOpenRef.current || sourcesOpenRef.current || episodesOpenRef.current)) {
        // «Параметры» / «Источник» / «Серии» open: the sheet owns Esc/Tab/Backspace and its own controls.
        if (el && el.closest(".pp-panel")) return;
        if (k === "Escape") {
          e.preventDefault();
          if (paramsOpenRef.current) setParamsOpen(false);
          if (sourcesOpenRef.current) setSourcesOpen(false);
          if (episodesOpenRef.current) setEpisodesOpen(false);
        }
        return;
      }
      // task-69: an open subtitle popover / transcript owns Esc and keys inside it.
      if (subsMenuOpen || transcriptOpen || (el && el.closest(".kadr-transcript, .kadr-subs-menu"))) {
        if (el && el.closest(".kadr-transcript, .kadr-subs-menu")) return;
        if (k === "Escape" || k === "Tab") return;
        if (subsMenuOpen || transcriptOpen) return;
      }
      // task-71: on a focused hooks-strip / bookmark-list button Space/Enter activate it natively;
      // other shortcuts (Shift+A/B/X/K/I, J/L/K, M, F, Esc…) keep working from there.
      if (el && el.closest(".kadr-hooks, .kadr-bm") && (k === " " || k === "Enter")) return;
      // task-87: баннер следующей серии принимает клавиатуру/пульт: Space/Enter на его кнопках — нативный клик
      // (Watch now / Cancel), без перехвата глобальным toggle(); K по-прежнему play/pause.
      if (el && el.closest(".kadr-next") && (k === " " || k === "Enter")) return;
      if (playing && !typing) {
        // ---- Player keyboard (task-66, R07): YouTube-like table, works with hidden OR visible OSD.
        // TV/media keys: play-pause and stop toggle playback like Space/K.
        if (k === "MediaPlayPause" || k === "MediaStop") {
          e.preventDefault();
          toggle();
          return;
        }
        if (k === "Escape") {
          // Esc: leave fullscreen first (captureFullscreenExit), only then close the player.
          const fsEl = document.fullscreenElement || (document as Document & { webkitFullscreenElement?: Element }).webkitFullscreenElement;
          if (fsEl) {
            e.preventDefault();
            exitFullscreen();
            return;
          }
        }
        if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (k === "ArrowLeft" || k === "ArrowRight")) {
          // task-70: Ctrl+←/→ — previous/next chapter (YouTube-style), chapter name in the HUD.
          e.preventDefault();
          const chs = timelineRef.current.chapters;
          const jt = chapterJumpTarget(chs, pos, k === "ArrowRight" ? 1 : -1);
          if (jt !== null && videoReady) {
            seek(jt);
            const ch = chapterAt(chs, jt + 0.05);
            if (ch?.title) showChapterHud(ch.title);
          }
          return;
        }
        if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) {
          // Browser/OS shortcuts stay untouched; only bare keys belong to the player.
        } else if (k === " " || k === "k" || k === "K" || k === "к" || k === "К" || e.code === "KeyK") {
          // On a focused button, Space/Enter must activate that button (native), not toggle playback.
          if (el && el.closest(".player-chrome") && (k === " " || k === "Enter")) {
            // Let the button's own click run.
          } else {
            e.preventDefault();
            toggle();
            return;
          }
        } else if (k === "j" || k === "J" || k === "о" || k === "О" || e.code === "KeyJ") {
          e.preventDefault();
          if (videoReady) seek(pos - 10);
          return;
        } else if (k === "l" || k === "L" || k === "д" || k === "Д" || e.code === "KeyL") {
          e.preventDefault();
          if (videoReady) seek(pos + 10);
          return;
        } else if (k === "ArrowRight" || k === "ArrowLeft") {
          // ←/→ = ±5 s; sliders and OSD button groups keep their native arrow keys.
          if (el && el.closest("[role='slider'], .seek-track, .pp-scrim")) return;
          e.preventDefault();
          if (videoReady) seek(pos + (k === "ArrowRight" ? 5 : -5));
          return;
        } else if (k === "ArrowUp" || k === "ArrowDown") {
          // Volume ±0.05: any focused button (e.g. Play after opening a source) is fine; the volume
          // slider itself keeps its own handler, and the params sheet / next-episode card own their keys.
          if (el && el.closest("[role='slider'], .pp-scrim, .kadr-next, input, select, textarea, a[href]")) return;
          e.preventDefault();
          const video = videoRef.current;
          if (video) {
            const base = video.muted ? 0 : video.volume;
            const delta = k === "ArrowUp" ? 0.05 : -0.05;
            setVolumeLevel(Math.min(1, Math.max(0, Math.round((base + delta) * 100) / 100)));
            osd(true);
            wake((p) => p + 1);
          }
          return;
        } else if (k === "f" || k === "F" || k === "а" || k === "А" || e.code === "KeyF") {
          e.preventDefault();
          if (document.fullscreenElement) exitFullscreen();
          else enterFullscreen(videoRef.current, playerRef.current || document.documentElement);
          return;
        } else if (k === "m" || k === "M" || k === "ь" || k === "Ь" || e.code === "KeyM") {
          e.preventDefault();
          toggleMute();
          return;
        } else if (k === "c" || k === "C" || k === "с" || k === "С" || e.code === "KeyC") {
          e.preventDefault();
          // task-69: cycleSubtitles() now toggles the subtitle popover (track list, sync offset, transcript),
          // so C opens/closes it and the popover owns its own keys (Esc returns focus to the CC button).
          cycleSubtitles();

          return;
        } else if (e.shiftKey && (e.code === "KeyA" || e.code === "KeyB" || e.code === "KeyX" || e.code === "KeyD" || e.code === "KeyK" || e.code === "KeyI")) {
          // task-71 shortcuts: Shift+A / Shift+B / Shift+X — A–B loop; Shift+D (Shift+K alias) — bookmark; Shift+I — statistics.
          e.preventDefault();
          if (e.code === "KeyA") markAb("a");
          else if (e.code === "KeyB") markAb("b");
          else if (e.code === "KeyX") resetAb();
          else if (e.code === "KeyD" || e.code === "KeyK") void addBookmark();
          else if (e.code === "KeyI") toggleStats();
          return;
        } else if (k === "Home") {
          e.preventDefault();
          if (videoReady) seek(0);
          return;
        } else if (k === "End") {
          e.preventDefault();
          if (videoReady) seek(duration);
          return;
        } else if (/^[0-9]$/.test(k) && !e.shiftKey) {
          e.preventDefault();
          const total = videoRef.current && Number.isFinite(videoRef.current.duration) ? videoRef.current.duration : duration;
          if (videoReady && total > 0) {
            const target = (Number(k) / 10) * total;
            seek(target);
            flashGestureHud({ kind: "seek", text: `${k}0% → ${time(target)}`, sub: `${time(target)} / ${time(total)}` }, 900);
          }
          return;
        } else if (k === "," || k === "б" || k === "Б") {
          // Frame step −1/24 s (only while paused; otherwise the clock would swallow the step).
          e.preventDefault();
          const video = videoRef.current;
          if (video && video.paused && videoReady) {
            const target = Math.max(0, video.currentTime - 1 / 24);
            video.currentTime = target;
            setVideoTime(target);
            flashGestureHud({ kind: "seek", text: `−1 ${ru ? "кадр" : "frame"}`, sub: `${time(target)}` }, 900);
          } else if (video && !video.paused) {
            flashGestureHud({ kind: "seek", text: ru ? "Покадрово — на паузе" : "Frame step — pause first" }, 900);
          }
          return;
        } else if (k === "." || k === "ю" || k === "Ю") {
          e.preventDefault();
          const video = videoRef.current;
          if (video && video.paused && videoReady) {
            const target = Math.min(video.duration || Infinity, video.currentTime + 1 / 24);
            video.currentTime = target;
            setVideoTime(target);
            flashGestureHud({ kind: "seek", text: `+1 ${ru ? "кадр" : "frame"}`, sub: `${time(target)}` }, 900);
          } else if (video && !video.paused) {
            flashGestureHud({ kind: "seek", text: ru ? "Покадрово — на паузе" : "Frame step — pause first" }, 900);
          }
          return;
        } else if (k === "]" || k === "[" || k === "х" || k === "Х" || k === "ъ" || k === "Ъ") {
          e.preventDefault();
          stepPlaybackSpeed(k === "]" || k === "х" || k === "Х" ? 1 : -1);
          return;
        } else if ((k === "n" || k === "N" || k === "т" || k === "Т" || e.code === "KeyN") && e.shiftKey) {
          e.preventDefault();
          if (!demo) {
            const next = nextPlayableIndex(source);
            if (next >= 0) void startNext(next);
            else flashGestureHud({ kind: "seek", text: t("Last episode", "Последняя серия") }, 1000);
          }
          return;
        } else if ((k === "p" || k === "P" || k === "з" || k === "З" || e.code === "KeyP") && e.shiftKey) {
          e.preventDefault();
          if (!demo) {
            let prev = -1;
            for (let i = source - 1; i >= 0; i--) {
              if (sourceRows[i]?.playable) {
                prev = i;
                break;
              }
            }
            if (prev >= 0) void startNext(prev);
            else flashGestureHud({ kind: "seek", text: t("First episode", "Первая серия") }, 1000);
          }
          return;
        }
      }
      if (playing && !typing && k === "Backspace" && !paramsOpenRef.current && !sourcesOpenRef.current && !episodesOpenRef.current) {
        // Backspace in the player = reset speed to 1× (closing the player stays on Esc / the back button).
        e.preventDefault();
        stepBackspaceSpeedReset();
        return;
      }
      // F1 (task-60): Esc внутри шкалы «Ваша оценка» только убирает фокус со звёзд/ссылок
      // блока (оценка уже сохранена), а не закрывает деталку (back()).
      if (k === "Escape" && el && el.closest(".wl-block")) {
        e.preventDefault();
        el.blur();
        return;
      }
      if (k === "Escape" || (k === "Backspace" && !editing)) {
        e.preventDefault();
        back();
        return;
      }
      if (quickLook) return;
      // task-52: онлайн-поток в плеере — Space/Enter не должны запускать локальный play через toggle().
      if (playing && playingStreamRef.current) {
        const vEl = videoRef.current;
        if (vEl && k === " " && !(el && el.closest("button, [role=tab]"))) {
          e.preventDefault();
          if (end || vEl.ended) {
            vEl.currentTime = 0;
            setVideoTime(0);
            void vEl.play().catch(() => pause(true));
          } else if (vEl.paused) {
            void vEl.play().catch(() => pause(true));
          } else {
            vEl.pause();
          }
          return;
        }
        if (end && (k === " " || k === "Enter")) {
          e.preventDefault();
          back();
          return;
        }
        if (!visible && k === "Enter") {
          e.preventDefault();
          wakeOsd();
          return;
        }
        if (vEl && (k === "ArrowLeft" || k === "ArrowRight")) {
          e.preventDefault();
          const delta = k === "ArrowRight" ? 10 : -10;
          const target = Math.max(0, Math.min(Number.isFinite(vEl.duration) ? vEl.duration : Infinity, vEl.currentTime + delta));
          vEl.currentTime = target;
          setVideoTime(target);
          return;
        }
      }
      if (playing && (k === " " || (!visible && k === "Enter"))) {
        e.preventDefault();
        toggle();
        return;
      }
      // M / Shift+M (KeyM) — mute toggle in the player, unless focus is in a text field.
      if (
        playing &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !editing &&
        (e.code === "KeyM" || k === "m" || k === "M" || k === "м" || k === "М")
      ) {
        e.preventDefault();
        toggleMute();
        return;
      }
      if (playing && !visible && k.startsWith("Arrow")) {
        e.preventDefault();
        if (k === "ArrowRight" || k === "ArrowLeft") seek(pos + (k === "ArrowRight" ? 10 : -10));
        return;
      }
      if (playing && videoReady && el?.closest(".volume-wrap") && (k === "ArrowUp" || k === "ArrowDown")) {
        e.preventDefault();
        const base = videoRef.current?.muted ? 0 : videoRef.current?.volume ?? volumeRef.current;
        setVolumeLevel(Math.min(1, Math.max(0, Math.round((base + (k === "ArrowUp" ? 0.05 : -0.05)) * 100) / 100)));
        osd(true);
        return;
      }
      // A menu panel is an overlay: while it is open only its own controls take keys.
      if (el && el.closest("#sideDrawer")) {
        if (el.closest(".menu-select-list")) return; // the listbox handles its own keys
        if (!k.startsWith("Arrow")) return;
        e.preventDefault();
        const group = Array.from(document.querySelectorAll<HTMLElement>("#sideDrawer button:not([disabled])"));
        const at = group.indexOf(el);
        if (k === "ArrowRight") {
          closeMenu(false);
          focusContent();
          return;
        }
        if (k === "ArrowDown") group[Math.min(group.length - 1, at + 1)]?.focus();
        else if (k === "ArrowUp") {
          if (at > 0) group[at - 1].focus();
          // From the top item the next stop is the page underneath: close and
          // hand focus to the content the menu was opened from.
          else closeMenu();
        }
        return;
      }
      if (el && el.closest(".menu-select-list")) return;
      if (k === "PageDown" || k === "PageUp" || (k === "Home" && !editing) || (k === "End" && !editing)) {
        const pane = (el?.closest(".detail-layer, .sheet, .main-pane, .quicklook-layer, .ql-panel") as HTMLElement | null);
        const inputIsFocused = el === input.current || editing;
        if (pane && !(inputIsFocused && (k === "Home" || k === "End"))) {
          e.preventDefault();
          const step = Math.max(160, Math.round(pane.clientHeight * 0.82));
          if (k === "Home") pane.scrollTo({ top: 0, behavior: "auto" });
          else if (k === "End") pane.scrollTo({ top: pane.scrollHeight, behavior: "auto" });
          else pane.scrollBy({ top: k === "PageDown" ? step : -step, behavior: "auto" });
        }
        return;
      }
      // The search field owns its arrow keys while the caret is in it.
      if (el === input.current) {
        // From the search field: ↑ or ← at the very start of the query reaches the navigation sheet.
        if (k === "ArrowUp" || (k === "ArrowLeft" && (el as HTMLInputElement).selectionStart === 0 && (el as HTMLInputElement).selectionEnd === 0)) {
          e.preventDefault();
          if (document.documentElement.classList.contains("v9")) {
            const navId = page === 4 ? "v9nav--1" : "v9nav-" + page;
            (document.getElementById(navId) || document.getElementById("v9nav-0"))?.focus();
          } else openMenu();
          return;
        }
        if (k === "ArrowLeft" || k === "ArrowRight" || k === " ") return;
        // Enter в поле поиска обрабатывает сама SearchView (страница результатов),
        // не перехватываем его здесь и не открываем первый тайтл.
        if (k === "ArrowUp" || k === "ArrowDown" || k === "Enter") return;
      }
      // v9 topbar (.v9-side) is fixed beside the content: ↑/↓ walk its items, → enters the page.
      if (el && el.closest(".v9-side") && (k === "ArrowUp" || k === "ArrowDown" || k === "ArrowLeft" || k === "ArrowRight")) {
        e.preventDefault();
        const navAll = Array.from(document.querySelectorAll<HTMLElement>(".v9-side .v9-side__item"));
        if (k === "ArrowUp" || k === "ArrowDown") {
          if (!navAll.length) return;
          const at = navAll.indexOf(el);
          const nextAt = at < 0 ? 0 : (at + (k === "ArrowDown" ? 1 : -1) + navAll.length) % navAll.length;
          navAll[nextAt]?.focus();
        } else if (k === "ArrowRight") {
          if (v9Settings) {
            (document.querySelector<HTMLElement>(".v9-settings__item.is-active") || document.querySelector<HTMLElement>(".v9-settings__item"))?.focus();
          } else {
            focusContent();
          }
        }
        return;
      }
      if (k !== "ArrowUp" && k !== "ArrowDown" && k !== "ArrowLeft" && k !== "ArrowRight") return;
      e.preventDefault();
      applyContentArrow(el, k);
    }
    window.addEventListener("keydown", key);
    // Hold-to-seek-speed (task-67): `<` / `>` (Shift+, / Shift+.) temporarily cycle 1.25→1.5→2×, restored on release.
    const isHoldKey = (e: KeyboardEvent) => e.key === ">" || e.key === "<" || e.code === "Period" || e.code === "Comma";
    const keyUp = (e: KeyboardEvent) => {
      if (!isHoldKey(e)) return;
      releaseHoldSpeed(true);
    };
    const blur = () => releaseHoldSpeed(true);
    window.addEventListener("keydown", key);
    window.addEventListener("keyup", keyUp);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("keyup", keyUp);
      window.removeEventListener("blur", blur);
    };
  });

  // Player extras: `<` / `>` held down → temporary 1.25→1.5→2× (task-67); released → back to the resting speed.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (view !== "player" || paramsOpenRef.current || sourcesOpenRef.current || episodesOpenRef.current || helpOpen || matchOpen || remoteOpen || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector(".tvc-root")) return;
      // Modal overlays (help, PIN, sheets) own the keyboard: no hold-speed while they are open.
      if (document.querySelector(".shortcuts-layer, .kids-pin-layer, .ob-layer, .sheet-layer, .kadr-drawer-layer.is-open")) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      if (el && el.closest(".pp-panel, [role='slider'], .seek-track")) return;
      if (e.key === ">" || (e.code === "Period" && e.shiftKey)) {
        e.preventDefault();
        if (!e.repeat) startHoldSpeed(1);
      } else if (e.key === "<" || (e.code === "Comma" && e.shiftKey)) {
        e.preventDefault();
        if (!e.repeat) startHoldSpeed(-1);
      }
    };
    window.addEventListener("keydown", down);
    return () => window.removeEventListener("keydown", down);
  });

  useEffect(() => {
    if (!detail) return;
    const current = filmsRef.current[id];
    if (!current) return;
    // Детский режим (task-45): для заблокированного тайтла не грузим серии/похожие (не раскрываем метаданные).
    if (kidsRef.current && !kidsFilmAllowed(current)) {
      setDetailExtra({ id: current[12], episodes: [], related: null, loading: false, failed: false });
      return;
    }
    const titleId = current[12];
    let alive = true;
    setDetailExtra({ id: titleId, episodes: [], related: null, loading: true, failed: false });
    void (async () => {
      const [detailResult, relatedResult] = await Promise.allSettled([
        api<{ title?: ApiTitle; episodes?: ApiEpisode[] }>(
          `/api/titles/${encodeURIComponent(titleId)}`,
        ),
        api<{ items?: ApiTitle[] }>(
          `/api/titles/${encodeURIComponent(titleId)}/related?limit=12`,
        ),
      ]);
      if (!alive) return;
      let episodes: ApiEpisode[] = [];
      let failed = false;
      let refreshedTitle: ApiTitle | null = null;
      if (detailResult.status === "fulfilled") {
        const data = detailResult.value;
        episodes = Array.isArray(data.episodes)
          ? data.episodes.filter((ep) => Boolean(ep && typeof ep.id === "string"))
          : [];
        if (data.title && typeof data.title === "object" && data.title.id === titleId) {
          refreshedTitle = data.title;
        }
      } else {
        failed = true;
      }
      let related: number[] | null = null;
      if (relatedResult.status === "fulfilled") {
        const items = Array.isArray(relatedResult.value.items)
          ? relatedResult.value.items.filter((item) => item && typeof item.id === "string")
          : [];
        const indexes: number[] = [];
        for (const item of items) {
          if (item.id === titleId) continue;
          let index = filmsRef.current.findIndex((film) => film[12] === item.id);
          if (index < 0) index = mergeSearchResults([item])[0] ?? -1;
          if (index >= 0 && !indexes.includes(index)) indexes.push(index);
        }
        related = indexes;
      }
      if (!alive) return;
      if (refreshedTitle) {
        const index = filmsRef.current.findIndex((film) => film[12] === titleId);
        if (index >= 0) {
          const updated = filmsRef.current.map((film, i) =>
            i === index ? filmOf(refreshedTitle, positionsRef.current.get(titleId)) : film,
          );
          filmsRef.current = updated;
          setFilms(updated);
        }
      }
      setDetailExtra({ id: titleId, episodes, related, loading: false, failed });
    })();
    return () => {
      alive = false;
    };
  }, [detail, id, dataVersion]);

  useEffect(() => {
    if (view !== "settingsSheet") return;
    let alive = true;
    void api<{ metadata?: MetadataInfo }>("/api/health")
      .then((data) => {
        if (alive && data.metadata) setMetadataStatus(data.metadata);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [view]);

  useEffect(() => {
    let frame = 0, last = 0, prev = "";
    function poll(ms: number) {
      const pad = navigator.getGamepads?.()?.find(Boolean);
      if (pad) {
        const key = ["Enter", "Escape", "", "", "", "", "", "", "", "", "", "", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]
          .find((v, i) => v && pad.buttons[i]?.pressed) || "";
        if (key && (key !== prev || (key.startsWith("Arrow") && ms - last > 230))) {
          if (key === "Enter" && document.querySelector(".player-chrome:not([style*='opacity: 0']), .app-shell")) {
            (document.activeElement as HTMLElement | null)?.click();
          } else {
            window.dispatchEvent(new KeyboardEvent("keydown", { key }));
          }
          last = ms;
        }
        prev = key;
      }
      frame = requestAnimationFrame(poll);
    }
    frame = requestAnimationFrame(poll);
    return () => cancelAnimationFrame(frame);
  }, []);
  /* Motion 2026 (P7): скелетоны только после 150 мс реального ожидания — при быстром локальном
     ответе они не монтируются вовсе (нет мигания). Хуки вызываются безусловно, ДО ранних return'ов
     (loading / bootError / пустой каталог), иначе нарушается порядок хуков (React #310). */
  const showSearchSkeleton = useDelayedFlag(searchLoading, 150);
  // Раннее (безусловное) вычисление того же критерия extraLoading, что и ниже по коду:
  // деталка открыта, а данные доп-загрузки ещё не пришли для её id (id детали = f?.[12] || "").
  const extraEarlyCurrent = detailExtra.id === (f?.[12] || "") ? detailExtra : null;
  const extraLoadingEarly = Boolean(f) && detail && (!extraEarlyCurrent || extraEarlyCurrent.loading);
  const showEpisodesSkeleton = useDelayedFlag(extraLoadingEarly, 150);
  /* ---- LAN remote (task-37): the player side of the phone remote --------------------------
     Unconditional hook: the status probe only talks to loopback, and while the remote is off
     (the default) nothing is polled or published. Actions reuse the player's own handlers. */
  const remotePlay = () => {
    const v = videoRef.current;
    if (!v || !videoReady) return;
    if (v.ended) v.currentTime = 0;
    void v.play().catch(() => {});
  };
  const remotePause = () => {
    const v = videoRef.current;
    if (!v || v.paused) return;
    persistCurrent();
    v.pause();
  };
  useLanRemoteBridge(
    lanRemote,
    playing,
    {
      play: remotePlay,
      pause: remotePause,
      toggle: () => {
        // A remote toggle means «flip playback»: if it is already playing, pause it (the
        // player's own toggle() only sees the same state, but pause() here never triggers
        // a failed play() that would flash an error); otherwise go through toggle() so an
        // ended clip replays from the start and a blocked autoplay shows the player's hint.
        const v = videoRef.current;
        if (v && !v.paused) remotePause();
        else toggle();
      },
      seekTo: (s) => seek(s),
      step: (d) => seek(pos + d),
      next: () => {
        const n = nextPlayableIndex(source);
        if (n >= 0) void startNext(n);
      },
      prev: () => {
        for (let i = source - 1; i >= 0; i--) {
          if (sourceRows[i]?.playable && !demo) {
            void startNext(i);
            break;
          }
        }
      },
      stop: () => {
        remotePause();
        back();
      },
    },
    () => {
      const v = videoRef.current;
      const total = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : videoDuration;
      const now = v && Number.isFinite(v.currentTime) ? v.currentTime : videoTime;
      // Episode label first (S01E02), else the title's own tagline — mirrors the OSD subtitle.
      const ep =
        activeSource?.season != null && activeSource?.episode != null
          ? `S${String(activeSource.season).padStart(2, "0")}E${String(activeSource.episode).padStart(2, "0")}`
          : selected?.[10] || "";
      return {
        title: filmsRef.current[id]?.[ru ? 1 : 0] || null,
        subtitle: ep || null,
        playing: Boolean(v && !v.paused && !v.ended),
        position: now,
        duration: total,
      };
    },
  );
  /* ---- Android/TV cast (LAN-шлюз): привязка ТВ по коду, пульт и отправка load ---- */
  const [castExternalError, setCastExternalError] = useState("");
  const tvCast = useTvCast();
  const tvCastRef = useRef(tvCast);
  tvCastRef.current = tvCast;
  // Источник, отправленный на ТВ последним (хук — безусловно, до ранних return'ов).
  const castLocalRef = useRef<SourceRow | null>(null);
  useEffect(() => {
    if (!tvCast.layerOpen) setCastExternalError("");
  }, [tvCast.layerOpen]);
  /* ---- F1 (task-60): «Смотреть позже» и личные оценки — производные для рендера ---- */
  /** В детском режиме личные пометки и полку показываем только для разрешённых тайтлов. */
  const allowedPersonal = (titleId: string) => {
    if (!kidsActive) return true;
    return films.some((film, index) => film[12] === titleId && ids.includes(index));
  };
  // Полка может содержать тайтлы, не попавшие в первые 40 карточек bootstrap: догружаем их карточки (не чаще раза на id).
  const shelfRequestedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (loading || page !== 3 || myTab !== "watchlist") return;
    let alive = true;
    const missing = personalRef.current.watchlist
      .map((entry) => entry.title_id)
      .filter((titleId) => !shelfRequestedRef.current.has(titleId) && !filmsRef.current.some((film) => film[12] === titleId));
    if (!missing.length) return;
    for (const titleId of missing) shelfRequestedRef.current.add(titleId);
    void (async () => {
      for (const titleId of missing) {
        try {
          const res = await api<{ title?: ApiTitle }>(`/api/titles/${encodeURIComponent(titleId)}`);
          if (!alive) return;
          if (res?.title?.id) mergeSearchResults([res.title]);
        } catch {
          /* удалённый из каталога тайтл останется «осиротевшей» строкой с кнопкой «Убрать» */
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [loading, page, myTab, personal.watchlist]);
  if (loading) {
    return (
      <main className="boot-screen">
        <div className="boot-card">
          <div className="boot-mark">KA<span>D</span>R</div>
          <h1>{t("Loading your cinema", "Загружаем кинотеатр")}</h1>
          <p>{t("Local catalog, local files, one screen.", "Локальный каталог, локальные файлы, один экран.")}</p>
        </div>
      </main>
    );
  }
  if (bootError) {
    return (
      <main className="boot-screen">
        <div className="boot-card">
          <div className="boot-mark">KA<span>D</span>R</div>
          <h1>{t("Backend unavailable", "Бэкенд недоступен")}</h1>
          <p>{bootError}</p>
          <button onClick={() => window.location.reload()}>{t("Retry", "Повторить")}</button>
        </div>
      </main>
    );
  }
  const closeOnboardingEmpty = () => {
    markOnboarded();
    setOnboardOpen(false);
    requestAnimationFrame(() => {
      const field = document.querySelector<HTMLInputElement>(".boot-card .boot-scan input");
      if (field && (!document.activeElement || document.activeElement === document.body)) field.focus();
    });
  };
  if (!films.length && !androidHost) {
    // A brand-new library has an empty catalog: the empty-state card is the page
    // underneath, and the first-run dialog (if due — plain home, no "onboarded"
    // flag) sits on top of it. Without the overlay the card itself is the welcome.
    // In the Android app an empty catalog is NOT a blocking screen: the user can
    // always open films/search/plugins/settings and search for videos from there.
    return (
      <>
        {onboardOpen && (
          <Onboarding
            open={onboardOpen}
            ru={ru}
            onClose={closeOnboardingEmpty}
            onAddFolder={() => {
              markOnboarded();
              setOnboardOpen(false);
              // No catalog yet → the dialog's "Add a folder" is the boot card's
              // own scan form: focus its path field instead of opening settings.
              requestAnimationFrame(() => {
                const field = document.querySelector<HTMLInputElement>(".boot-card .boot-scan input");
                field?.focus();
                field?.scrollIntoView({ block: "center", behavior: "smooth" });
              });
            }}
            onBrowseCatalog={() => {
              markOnboarded();
              setOnboardOpen(false);
              window.location.reload();
            }}
          />
        )}
        <main className="boot-screen" inert={onboardOpen}>
          <div className="boot-card">
            <div className="boot-mark">KA<span>D</span>R</div>
            {androidHost ? (
              <>
                <h1>{t("No videos on this phone yet", "На телефоне пока нет видео")}</h1>
                <p>
                  {t(
                    "KADR finds videos in Movies, Download, DCIM and other folders on this phone by itself. Put a movie into a folder or into the gallery and tap “Find videos”.",
                    "KADR сам находит видео в папках «Фильмы», «Загрузки», DCIM и других на телефоне. Положите фильм в папку или в галерею и нажмите «Найти видео».",
                  )}
                </p>
                <div className="scan-form boot-scan">
                  <button type="button" id="androidRescan" onClick={() => void androidRescan()} disabled={scanBusy}>
                    {scanBusy ? t("Searching…", "Ищем…") : t("Find videos", "Найти видео")}
                  </button>
                </div>
                {scanError && <p className="scan-error">{scanError}</p>}
                {scanMessage && <p className="scan-ok" role="status" aria-live="polite">{scanMessage}</p>}
                <button className="boot-refresh" onClick={() => window.location.reload()}>{t("Refresh", "Обновить")}</button>
              </>
            ) : (
              <>
                <h1>{t("Catalog is empty", "Каталог пока пуст")}</h1>
                <p>{t("Point KADR at a folder with movies or series. Files stay on this computer.", "Укажите папку с фильмами или сериалами. Файлы остаются на этом компьютере.")}</p>
                <div className="scan-form boot-scan">
                  <input
                    value={folder}
                    onChange={(e) => { setFolder(e.target.value); setScanError(""); }}
                    placeholder={t("D:\\Movies", "D:\\Фильмы")}
                    aria-label={t("Folder path", "Путь к папке")}
                  />
                  <button onClick={() => void scanFolder()} disabled={scanBusy}>
                    {scanBusy ? t("Scanning…", "Сканируем…") : t("Scan folder", "Сканировать папку")}
                  </button>
                </div>
                {scanError && <p className="scan-error">{scanError}</p>}
                {scanMessage && <p className="scan-ok" role="status" aria-live="polite">{scanMessage}</p>}
                <button className="boot-refresh" onClick={() => window.location.reload()}>{t("Refresh", "Обновить")}</button>
              </>
            )}
          </div>
        </main>
      </>
    );
  }

  const rawSynopsis = f?.[ru ? 9 : 8] || "";
  const synopsis =
    rawSynopsis && rawSynopsis !== "—" && !/^(Описание пока не заполнено|No synopsis yet)/i.test(rawSynopsis)
      ? rawSynopsis
      : "";
  const yearFact = f?.[2] && f[2] !== "—" ? f[2] : "";
  const endYearFact = f?.[22] != null && String(f[22]) !== (f?.[2] || "") ? String(f[22]) : "";
  const rangeYear = yearFact && endYearFact ? `${yearFact}–${endYearFact}` : yearFact;
  const isSeries = f?.[16] === "series";
  const seasonsCount = f?.[15] || 0;
  const seasonsFact = isSeries && seasonsCount > 0 ? seasonsText(seasonsCount) : "";
  const runtimeMinutes = f?.[11] || 0;
  const runtimeFact = isSeries
    ? [seasonsFact, runtimeMinutes > 0 ? `${runtimeMinutes} ${t("min", "мин")}` : ""].filter(Boolean).join(" · ")
    : runtimeMinutes > 0
      ? `${runtimeMinutes} ${t("min", "мин")}`
      : "";
  const kindFact = isSeries ? t("Series", "Сериал") : t("Movie", "Фильм");
  const aboutLabel = isSeries ? t("About the series", "О сериале") : t("About the film", "О фильме");
  const directorFact = f?.[13] || "";
  const castFact = f?.[14] || "";
  const activeGenres = genresOf(active);
  const genreFact = activeGenres.join(", ");
  const titleCount = ids.length;
  const localRelated = f ? relatedFor(id, new Set<number>()) : [];
  const serverRelatedKnown = Boolean(f) && detailExtra.id === f?.[12] && Array.isArray(detailExtra.related);
  const related = serverRelatedKnown
    ? (detailExtra.related ?? []).filter((i) => i !== id && Boolean(films[i]))
    : localRelated;
  const detailKey = f?.[12] || "";
  const extraCurrent = detailExtra.id === detailKey ? detailExtra : null;
  /* Motion 2026 (P7): шоу скелетонов серий (showEpisodesSkeleton) вычисляется безусловно ВЫШЕ
     ранних return'ов (loading / bootError / пустой каталог) — иначе React #310 при переходе
     loading→true→false. Здесь остаются только производные данные. */
  const extraEpisodes = extraCurrent && !extraCurrent.loading ? extraCurrent.episodes : [];
  const extraFailed = Boolean(extraCurrent?.failed);
  const detailCatalogOnly = detailKey.startsWith("tmdb:");
  const tabs: ["about" | "cast" | "episodes" | "similar" | "sources", string][] = [
    ["about", aboutLabel],
    ["cast", t("Cast", "Актёры")],
  ];
  if (isSeries) tabs.push(["episodes", t("Episodes", "Серии")]);
  tabs.push(["sources", t("Online sources", "Онлайн-источники")]);
  tabs.push(["similar", t("More like this", "Похожее")]);
  // Онлайн-сериалы (TMDB) тоже получают вкладку «Серии»: API отдаёт список серий,
  // а выбор серии сразу запускает её в плеере (без панели источников).
  const detailHasEpisodes = !detailCatalogOnly || extraEpisodes.length > 0 || showEpisodesSkeleton;
  const detailTabs = detailHasEpisodes ? tabs : tabs.filter(([key]) => key !== "episodes");
  const activeTab = detailTabs.some(([key]) => key === detailTab) ? detailTab : "about";
  const tmdbCredit = (
    <p className="tmdb-credit">
      <a className="tmdb-credit-mark" href="https://www.themoviedb.org/" target="_blank" rel="noreferrer">
        TMDB
      </a>
      <span>
        {t(
          "This product uses the TMDB API but is not endorsed or certified by TMDB.",
          "Данные и изображения: TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB.",
        )}
      </span>
    </p>
  );
  const openSettings = (opts?: { focusFolder?: boolean }) => {
    // Phone layout and the Android app use the full settings screen: the old
    // desktop sheet clipped its controls at phone widths and had fewer sections.
    if (androidHost || window.matchMedia("(max-width: 880px)").matches) {
      openV9Settings();
      return;
    }
    returnTo.current.push(document.activeElement as HTMLElement);
    // P3-фикс: каждый вход в настройки в kids-режиме начинается с PIN-гейта (даже если прошлый сеанс был разблокирован).
    if (kidsRef.current) setKidsSettingsUnlocked(false);
    route([...stack.filter((s) => s !== "settingsSheet"), "settingsSheet"]);
    if (kidsRef.current) {
      // Гейт: фокус на кнопку «Ввести PIN родителя» (поля настроек ещё не отрисованы).
      focus("kidsSettingsUnlock");
    } else {
      // From onboarding step 2 the folder field is the next thing the user needs.
      focus(opts?.focusFolder ? "setting3" : "setting0");
    }
  };
  const closeOnboarding = () => {
    markOnboarded();
    setOnboardOpen(false);
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body) document.getElementById("homePrimary")?.focus();
    });
  };
  /* ---- «Уточнить метаданные»: manual TMDB match -------------------------- */
  const closeMatch = () => {
    setMatchOpen(false);
    requestAnimationFrame(() => document.getElementById("detailMatch")?.focus());
  };
  /** A successful match returns the full updated title: redraw the detail page and shelves from it. */
  const applyMatchedTitle = (updated: MatchTitle, info: { changed: boolean; already: boolean }) => {
    if (!updated || !updated.id) return;
    // The server's answer is authoritative for metadata — even when an explicit
    // re-match yields fewer fields than the previous one. Replace the tuple in
    // place and keep the local progress (position lives in positionsRef, not in the tuple).
    const index = filmsRef.current.findIndex((film) => film[12] === updated.id);
    if (index >= 0) {
      const current = filmsRef.current[index];
      const progress = positionsRef.current.get(updated.id);
      const incoming = filmOf(updated as unknown as ApiTitle, progress);
      if (!progress) incoming[10] = current[10];
      // Local-only bits the catalog payload doesn't repeat.
      const next = filmsRef.current.slice();
      next[index] = incoming;
      filmsRef.current = next;
      setFilms(next);
    }
    setDataVersion((version) => version + 1);
    // Watch offers / related / recommendations were cached for the old match.
    setDetailExtra((cur) => ({ ...cur, id: "", episodes: [], related: null, loading: true, failed: false }));
    void refreshAllTitles();
    if (info.changed) {
      setScanMessage(
        t("Metadata matched with TMDB.", "Метаданные сопоставлены с TMDB."),
      );
    }
  };
  const onboardingAddFolder = () => {
    markOnboarded();
    setOnboardOpen(false);
    openSettings({ focusFolder: true });
  };
  const onboardingBrowseCatalog = () => {
    markOnboarded();
    setOnboardOpen(false);
    go(1);
  };

  /** task-80: после удаления карточки из «Продолжить» фокус не должен падать в BODY.
   *  Приоритет: следующая карточка (тот же визуальный слот), иначе предыдущая, иначе активная вкладка «Продолжить»,
   *  иначе заголовок «Моё» / первая карточка. Пробуем несколько кадров: список перерисовывается после setState. */
  const restoreContinueFocus = (removedIndex: number, titleId: string) => {
    let tries = 0;
    const tick = () => {
      tries += 1;
      const mine = document.querySelector<HTMLElement>(".mine-view");
      const active = document.activeElement;
      // Пользователь уже сам перевёл фокус куда-то осмысленно — не перехватываем.
      if (!mine || (active && active !== document.body && mine.contains(active))) return;
      const items = Array.from(mine.querySelectorAll<HTMLElement>(".mine-continue-grid .continue-item"));
      const sameTitle = (el: HTMLElement) => (el.querySelector(".scard")?.getAttribute("aria-label") || "").startsWith(titleId + ",");
      const next = items[removedIndex] || items[removedIndex - 1] || null;
      const target =
        (next && next.querySelector<HTMLElement>(".scard")) ||
        items.map((el) => el.querySelector<HTMLElement>(".scard")).find((el): el is HTMLElement => !!el && !sameTitle(el)) ||
        mine.querySelector<HTMLElement>(".mine-tab.is-active") ||
        mine.querySelector<HTMLElement>(".mine-tab") ||
        document.getElementById("mine-title") ||
        mine.querySelector<HTMLElement>(".empty-panel .btn") ||
        mainRef.current ||
        null;
      if (target) {
        target.focus({ preventScroll: true });
        if (next && next === target) next.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      if (tries < 8 && (!target || document.activeElement === document.body)) window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  };
  /* Polish · «Убрать из Продолжить» (task-16д): DELETE /api/progress/{id}, где id — сохранённый
     item_id из bootstrap (episode-level для серий, title_id для фильмов), плюс локальное удаление
     записи и обнуление позиции, чтобы карточка исчезла без перезагрузки. При ошибке — откат. */
  const removeFromContinue = async (index: number) => {
    const film = filmsRef.current[index];
    if (!film) return;
    const titleId = film[12];
    const itemId = positionsRef.current.get(titleId)?.item_id || titleId;
    const before = new Map(positionsRef.current);
    positionsRef.current.delete(titleId);
    record((old) => old.map((n, i) => (i === index ? 0 : n)));
    restoreContinueFocus(index, titleId);
    try {
      await api(`/api/progress/${encodeURIComponent(itemId)}`, { method: "DELETE" });
    } catch (error) {
      positionsRef.current = before;
      const prev = before.get(titleId)?.position_secs ?? historyRef.current[index] ?? 0;
      record((old) => old.map((n, i) => (i === index ? prev : n)));
      setDataTone("error");
      setDataError(localizeError(error, ru, "settings"));
    }
  };
  /* Polish · «Пропустить интро» (task-16б). Окно — первые INTRO_WINDOW секунд серии. Кнопка живёт
     в OSD и прячется вместе с ним; после нажатия — перемотка на конец окна (или главу, если API
     когда-нибудь отдаст тайминг), воспроизведение продолжается, фокус остаётся на кнопке OSD. */
  const introKey = sourceRows[source]?.id || "";
  const introTaken = introSkipped && introSkipped.key === introKey ? introSkipped.action : null;
  const introTarget = playing
    ? skipIntroTarget({
        enabled: prefs.skipIntro,
        isSeries: selected?.[16] === "series",
        position: pos,
        duration,
        taken: introTaken,
      })
    : null;
  /* task-70: data-driven skip buttons. Segments come from /api/play/{id}/timeline (manual JSON sidecar,
     NFO or embedded chapters). When an Intro segment exists it replaces the heuristic above (no duplicate button);
     the heuristic stays as the fallback for files without segment data. */
  const timelineSegments = timeline.segments;
  const skipWindowMs = 2000;
  const posMs = Math.max(0, pos * 1000);
  const dataIntroSegment = timelineSegments.find((s) => s.kind === "intro" && !introTaken && posMs >= s.start_ms && posMs < s.end_ms - skipWindowMs && s.end_ms - s.start_ms > skipWindowMs) || null;
  const recapSegment = timelineSegments.find((s) => s.kind === "recap" && posMs >= s.start_ms && posMs < s.end_ms - skipWindowMs) || null;
  const previewSegment = timelineSegments.find((s) => s.kind === "preview" && posMs >= s.start_ms && posMs < s.end_ms - skipWindowMs) || null;
  const hasDataIntro = timelineSegments.some((s) => s.kind === "intro");
  const dataSkipEnabled = prefs.skipIntro || prefsRef.current.skipIntro;
  const heuristicIntroTarget = hasDataIntro ? null : introTarget;
  const activeSkip = dataIntroSegment
    ? { kind: "intro" as const, target: dataIntroSegment.end_ms / 1000, label: t("Skip intro", "Пропустить интро"), segment: dataIntroSegment }
    : recapSegment
      ? { kind: "recap" as const, target: recapSegment.end_ms / 1000, label: t("Skip recap", "Пропустить пересказ"), segment: recapSegment }
      : previewSegment
        ? { kind: "preview" as const, target: previewSegment.end_ms / 1000, label: t("Skip preview", "Пропустить превью"), segment: previewSegment }
        : null;
  const activeSkipVisible = Boolean(activeSkip && playing && videoReady && (activeSkip.kind !== "intro" || dataSkipEnabled));
  const activeSkipSeconds = activeSkip ? Math.round(activeSkip.target) : 0;
  const skipSegment = () => {
    if (!activeSkip) return;
    const video = videoRef.current;
    const total = Number.isFinite(video?.duration) ? video!.duration : duration;
    const target = Math.max(0, Math.min(total > 0 ? total : activeSkip.target, activeSkip.target));
    seek(target);
    if (activeSkip.kind === "intro" && introKey) {
      const done = { key: introKey, action: "skip" as const };
      introSkippedRef.current = done;
      setIntroSkipped(done);
    }
    setSegmentNotice(
      activeSkip.kind === "intro"
        ? t(`Intro skipped · ${time(target)}`, `Интро пропущено · ${time(target)}`)
        : t(`Recap skipped · ${time(target)}`, `Пересказ пропущен · ${time(target)}`),
    );
    window.clearTimeout(segmentNoticeTimer.current);
    segmentNoticeTimer.current = window.setTimeout(() => setSegmentNotice(""), 2400);
    if (video && video.paused && !video.ended) {
      void video.play().catch(() => {
        if (videoRef.current === video) pause(true);
      });
    }
    osd(true);
    wake((p) => p + 1);
    window.requestAnimationFrame(() => {
      document.getElementById("pause")?.focus({ preventScroll: true });
    });
  };
  const skipIntro = () => {
    if (introTarget === null || !introKey) return;
    const video = videoRef.current;
    const total = Number.isFinite(video?.duration) ? video!.duration : duration;
    const target = Math.min(total > 0 ? total : introTarget, introTarget);
    seek(target);
    const nextSkip = { key: introKey, action: "skip" as const };
    introSkippedRef.current = nextSkip;
    setIntroSkipped(nextSkip);
    setSkipNotice(t(`Intro skipped · ${time(target)}`, `Интро пропущено · ${time(target)}`));
    if (video && video.paused && !video.ended) {
      void video.play().catch(() => {
        if (videoRef.current === video) pause(true);
      });
    }
    osd(true);
    wake((p) => p + 1);
    // Фокус не теряется: после нажатия кнопка исчезает из OSD, поэтому возвращаем его на центр-кнопку Play.
    window.requestAnimationFrame(() => {
      document.getElementById("pause")?.focus({ preventScroll: true });
    });
  };
  // NB: эффекты интро-уведомления/сброса выбора живут выше, в безусловной зоне хуков (до ранних return'ов).
  const introSeconds = introTarget !== null ? Math.round(introTarget) : 0;

  const isSaved = list.includes(active);
  const activeProgress = progressInfo(active);
  const resume =
    activeProgress.pos > 0 &&
    (activeProgress.total <= 0 || activeProgress.pos < activeProgress.total - 1) &&
    auto;
  const playText = resume ? t("Resume", "Продолжить") : t("Play", "Смотреть");
  const playEpisode = (ep: DetailEpisode) => {
    if (ep.season == null || ep.episode == null) return;
    // «Серии» на деталке: сразу запускаем выбранную серию (локальный файл, иначе онлайн с S/E).
    void playTitle(id, { episode: { season: ep.season, episode: ep.episode } });
  };
  const activeSource = sourceRows[source];
  // task-71: bookmarks of the title that belong to the live source/episode (others shown dimmed in the list).
  const hooksSourceId = pluginsStream?.url ? `online:${pluginsStream.id}` : activeSource?.id || "";
  const visibleBookmarks = bmItems.filter((b) => !b.source_id || !hooksSourceId || b.source_id === hooksSourceId);
  /** task-52: активный прямой онлайн-поток (MP4/WebM). Пока он есть, <video> берёт его URL вместо /api/play. */
  const onlineStream = pluginsStream?.url ? pluginsStream : null;
  // Шит «Параметры»: качество и озвучки берутся из живого hls.js-снимка, только пока играет HLS-поток.
  const onlineHlsDiag = onlineStream?.hls && onlineDiag ? onlineDiag : null;
  const onlineAudioTracks = onlineHlsDiag
    ? onlineHlsDiag.audioTracks.map((track) => ({
        index: track.index,
        label: track.name.trim() || (track.lang ? track.lang.toUpperCase() : `${t("Track", "Дорожка")} ${track.index + 1}`),
      }))
    : [];
  const onlineQualityLevels = (() => {
    if (!onlineHlsDiag) return [] as { index: number; label: string; hint?: string }[];
    const seen = new Set<string>();
    const rows: { index: number; label: string; hint?: string; order: number }[] = [];
    for (const lvl of onlineHlsDiag.levels) {
      const height = Number(lvl.height) || 0;
      const kbps = Number(lvl.bitrateKbps) || 0;
      const key = height > 0 ? `h${height}` : lvl.name || `b${kbps}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const mbps = kbps > 0 ? `${(kbps / 1000).toFixed(1)} ${t("Mbps", "Мбит/с")}` : "";
      const label = height > 0 ? `${height}p` : lvl.name || mbps || t("Source", "Источник");
      rows.push({ index: lvl.index, label, hint: mbps || undefined, order: height > 0 ? height : kbps });
    }
    rows.sort((a, b) => b.order - a.order);
    return rows.map(({ index, label, hint }) => ({ index, label, hint }));
  })();
  // ---- Android/TV cast: отправка текущего/нового выбора на привязанный ТВ ----
  const castMeta = () => {
    // Live refs: startNext/startOnlineForFilm can run from a closure created before the title switched.
    const liveFilm = filmsRef.current[idRef.current] ?? f;
    const titleText = (ru ? liveFilm?.[1] : liveFilm?.[0]) || liveFilm?.[0] || liveFilm?.[1] || "KADR";
    const year = liveFilm?.[2];
    return {
      title: titleText,
      year: year && year !== "—" && year !== "-" ? year : undefined,
      titleId: liveFilm?.[12] || undefined,
      kind: (liveFilm?.[16] === "series" ? "series" : liveFilm?.[16] === "movie" ? "movie" : "") as "series" | "movie" | "",
    };
  };
  /** Облачный relay принимает только HTTPS-видео: показываем это понятным текстом. */
  const castLoadFailText = (err?: string): string => {
    if ((err || "").includes("cloud_https_only")) {
      return t(
        "KADR Cloud plays only HTTPS video (MP4/HLS). Local files and LAN streams are not reachable from the cloud — open an online source or switch «On TV» to LAN.",
        "Облако KADR воспроизводит только HTTPS-видео (MP4/HLS). Локальные файлы и LAN-потоки из облака недоступны — откройте онлайн-источник или переключите «На ТВ» на LAN.",
      );
    }
    return "";
  };
  const castOnlineToTv = async (receiverId: string, stream: OnlinePlayback, startPosition: number): Promise<boolean> => {
    const cast = tvCastRef.current;
    if (!receiverId || !stream || !stream.playUrl) return false;
    let episodes: CastEpisode[] = [];
    const pluginId = stream.pluginId || "";
    const pageUrl = stream.itemId || "";
    if ((pluginId === "org.kadr.lordfilm" || pluginId === "org.kadr.kinobase") && pageUrl) {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 3500);
      try {
        episodes = await fetchOnlineCastEpisodes(pluginId, pageUrl, ctrl.signal);
      } catch {
        episodes = [];
      } finally {
        window.clearTimeout(timer);
      }
    }
    let subtitle: string | undefined;
    if (stream.season != null && stream.episode != null && episodes.length) {
      const hit = episodes.find((e) => e.season === stream.season && e.episode === stream.episode);
      const title = (hit?.title || "").trim();
      if (title && !/^Серия \d+$/.test(title)) subtitle = title;
    }
    let load = buildOnlineCastLoad(stream, { ...castMeta(), subtitle }, { startPosition, episodes });
    if (!load) return false;
    if (castLoadTooLarge(load)) load = { ...load, episodes: undefined };
    if (castLoadTooLarge(load)) return false;
    const res = await cast.loadFor(receiverId, load);
    if (!res.ok) {
      const msg = castLoadFailText(res.error);
      if (msg) setCastExternalError(msg);
    }
    return res.ok;
  };
  const castLocalToTv = async (receiverId: string, row: SourceRow, startPosition: number, rowsOverride?: SourceRow[]): Promise<boolean> => {
    const cast = tvCastRef.current;
    if (!receiverId || !row || !row.playable) return false;
    let load = buildLocalCastLoad(row, castMeta(), {
      startPosition,
      episodes: buildLocalCastDiv(rowsOverride ?? sourceRowsRef.current, -1),
    });
    if (!load) return false;
    if (castLoadTooLarge(load)) load = { ...load, episodes: undefined };
    if (castLoadTooLarge(load)) return false;
    const res = await cast.loadFor(receiverId, load);
    if (!res.ok) {
      const msg = castLoadFailText(res.error);
      if (msg) setCastExternalError(msg);
    }
    return res.ok;
  };
  /** «На ТВ»: отправить то, что открыто в плеере (онлайн-поток или локальный источник), и включить пульт. */
  const castCurrentToTv = async (receiverId: string): Promise<boolean> => {
    const cast = tvCastRef.current;
    if (!cast || !receiverId) return false;
    setCastExternalError("");
    const v = videoRef.current;
    const pos = v && Number.isFinite(v.currentTime) && v.currentTime > 1 ? v.currentTime : 0;
    try {
      let ok = false;
      const stream = onlineSpecRef.current;
      if (stream && stream.playUrl) {
        ok = await castOnlineToTv(receiverId, stream, pos);
      } else {
        const row = cast.armed ? castLocalRef.current || activeSource : activeSource;
        if (row && row.playable) ok = await castLocalToTv(receiverId, row, pos);
      }
      if (ok) {
        try { videoRef.current?.pause(); } catch {}
        cast.arm(receiverId);
      }
      return ok;
    } catch {
      return false;
    }
  };
  const watchOnline = (stream: OnlinePlayback) => {
    if (!stream.playUrl) return;
    if (tvCastRef.current.armed && tvCastRef.current.linked) {
      // ТВ-режим: телефон — пульт. Локальное видео не запускаем, отправляем load на ТВ.
      try { videoRef.current?.pause(); } catch {}
      setCastExternalError("");
      onlineSpecRef.current = stream;
      setOnlineSpecState(stream);
      castLocalRef.current = null;
      setSourcesOpen(false);
      setEpisodesOpen(false);
      setPlaybackError("");
      setVideoReady(false);
      setVideoTime(0);
      setVideoDuration(0);
      setNextCountdown(null);
      nextIndexRef.current = -1;
      if (!stackRef.current.includes("player")) {
        returnTo.current.push(document.activeElement as HTMLElement);
      }
      route((old) => (old.includes("player") ? old : [...old, "player"]));
      const receiverId = tvCastRef.current.activeId;
      tvCastRef.current.openLayer();
      void castOnlineToTv(receiverId, stream, 0).then((ok) => {
        if (!ok) setCastExternalError((prev) => prev || t("Could not send this video to the TV.", "Не удалось отправить это видео на ТВ."));
      });
      return;
    }
    if (view === "player") {
      try { videoRef.current?.pause(); } catch {}
    }
    setVideoTime(0);
    setVideoDuration(0);
    setVideoReady(false);
    setPlaybackError("");
    setSubtitleTracks([]);
    caption(0);
    setNextCountdown(null);
    nextIndexRef.current = -1;
    const adaptive = isAdaptiveProtocol(stream.protocol);
    const entry = { id: `online:${stream.candidateId}`, url: stream.playUrl, hls: adaptive };
    onlineSpecRef.current = stream;
    setOnlineSpecState(stream);
    setSourcesOpen(false);
    setEpisodesOpen(false);
    playingStreamRef.current = entry;
    setPluginsStream(entry);
    setPlaybackItem(stream.titleId || entry.id);
    pause(false);
    osd(true);
    if (!stackRef.current.includes("player")) {
      returnTo.current.push(document.activeElement as HTMLElement);
    }
    route((old) => (old.includes("player") ? old : [...old, "player"]));
    requestAnimationFrame(() => {
      requestAnimationFrame(() => document.getElementById("playerBack")?.focus({ preventScroll: true }));
    });
  };
  const switchLocalInPlayer = (index: number) => {
    const row = sourceRows[index];
    if (!row || !row.playable) return;
    if (tvCastRef.current.armed && tvCastRef.current.linked) {
      // ТВ-режим: выбранный локальный источник уходит на ТВ, телефон остаётся пультом.
      try { videoRef.current?.pause(); } catch {}
      setCastExternalError("");
      setOnlineSpecState(null);
      castLocalRef.current = row;
      setPlaybackError("");
      setVideoReady(false);
      setSourcesOpen(false);
      setEpisodesOpen(false);
      const receiverId = tvCastRef.current.activeId;
      tvCastRef.current.openLayer();
      void castLocalToTv(receiverId, row, 0).then((ok) => {
        if (!ok) setCastExternalError((prev) => prev || t("Could not send this source to the TV.", "Не удалось отправить этот источник на ТВ."));
      });
      return;
    }
    if (playingStreamRef.current) {
      try { videoRef.current?.pause(); } catch {}
      playingStreamRef.current = null;
    }
    onlineSpecRef.current = null;
    setOnlineSpecState(null);
    setPluginsStream(null);
    void start(index);
  };
  // Серии можно выбирать для онлайн-сериалов LordFilm/Kinobase и для локальных сериалов со строками серий.
  const onlineEpisodeSource = (() => {
    const spec = onlineSpecState;
    const pluginId = spec?.pluginId || "";
    const pageUrl = spec?.itemId || "";
    if (!pageUrl || (pluginId !== "org.kadr.lordfilm" && pluginId !== "org.kadr.kinobase")) return null;
    return { pluginId, pageUrl, season: spec?.season, episode: spec?.episode };
  })();
  const hasLocalEpisodeRows = sourceRows.some((row) => row.season != null && row.episode != null);
  const isSeriesTitle = f?.[16] === "series";
  // Фильм в онлайн-плеере (Kinobase/LordFilm) не получает кнопку «Серии»: только сериалы
  // (или поток, уже разрешённый с номером сезона/серии).
  const canPickEpisodes =
    playing &&
    ((onlineEpisodeSource != null && (isSeriesTitle || onlineEpisodeSource.season != null)) ||
      (isSeriesTitle && hasLocalEpisodeRows));
  const sourceEpisodeLabel =
    activeSource?.season != null && activeSource?.episode != null
      ? `S${String(activeSource.season).padStart(2, "0")}E${String(activeSource.episode).padStart(2, "0")}`
      : "";
  const onlineEpisodeLabel =
    onlineEpisodeSource?.season != null && onlineEpisodeSource?.episode != null
      ? `S${onlineEpisodeSource.season} E${onlineEpisodeSource.episode}`
      : "";
  // Player extras: PiP button only when the standard API exists (or Safari's webkit presentation mode),
  // Cast only when the Remote Playback API is really exposed by this browser.
  const pipAvailable = Boolean(
    (typeof document !== "undefined" && document.pictureInPictureEnabled) ||
      (activeSource &&
        typeof HTMLVideoElement !== "undefined" &&
        (typeof HTMLVideoElement.prototype as unknown as { webkitSetPresentationMode?: unknown }).webkitSetPresentationMode === "function"),
  );
  const isFullscreen = fullscreenActive;

  const normText = (value: string): string =>
    value
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();

  const localCard = (i: number, opts: { rank?: number } = {}): RailCard | null => {
    const m = films[i];
    if (!m) return null;
    const info = progressInfo(i);
    const inProgress = info.pos > 0 && info.ratio > 0 && info.ratio < 1;
    const kind = m[16];
    const year = m[2] !== "—" ? m[2] : "";
    const genres = genresOf(i);
    const rawSynopsis = (ru ? m[9] : m[8]) || "";
    const resumeEpisode = kind === "series" && m[10] ? m[10] : "";
    const progressText = inProgress
      ? [resumeEpisode, `${Math.round(info.ratio * 100)}%`].filter(Boolean).join(" · ")
      : undefined;
    return {
      key: "local:" + m[12],
      source: "local",
      localIndex: i,
      title: name(i) || t("Untitled", "Без названия"),
      originalTitle:
        ru && m[0] && m[0] !== m[1] ? m[0] : !ru && m[1] && m[1] !== m[0] ? m[1] : undefined,
      kind,
      year,
      rating: typeof m[24] === "number" && Number.isFinite(m[24]) ? m[24] : null,
      genres,
      poster: m[20],
      backdrop: m[21],
      synopsis: rawSynopsis && rawSynopsis !== "—" ? firstSentence(rawSynopsis, 150) : "",
      meta: [year, kindWord(kind, ru), genres[0] ?? ""].filter(Boolean).join(" · "),
      progressPct: inProgress ? info.ratio * 100 : null,
      progressText,
      remaining:
        inProgress && info.left > 0
          ? `${info.left} ${t("min left", "мин осталось")}`
          : undefined,
      // Polish · «осталось N мин / N сек» из реальных duration (видео или сохранённой) и position.
      remainingText:
        inProgress && info.total > 0 && info.total - info.pos > 0.5
          ? remainingLabel(info.total - info.pos, ru)
          : undefined,
      episode: resumeEpisode || undefined,
      rank: opts.rank,
      // Бейдж «Новинка»: только по реальной TMDB-мете (жанры/рейтинг/external_ids).
      // У непробогащенного локального файла год из имени — эвристика, не релиз.
      enriched: m[26],
    };
  };

  const remoteCard = (title: ApiTitle): RailCard => {
    const art = resolveArtwork(title);
    const kind = title.kind;
    const year = title.year ? String(title.year) : "";
    const genres = genreNamesOf(title, lang);
    const synopsisText = pick(title.synopsis, lang);
    const display = displayTitle(title, lang);
    const tmdbMatch = /^tmdb:(?:movie|tv):(\d+)$/.exec(title.id);
    return {
      key: "tmdb:" + title.id,
      source: "tmdb",
      remote: title,
      title: display,
      originalTitle:
        title.original_title && title.original_title !== display ? title.original_title : undefined,
      kind,
      year,
      rating: ratingOf(title),
      genres,
      poster: art.poster,
      backdrop: art.backdrop,
      synopsis: synopsisText ? firstSentence(synopsisText, 150) : "",
      meta: [year, kindWord(kind, ru), genres[0] ?? ""].filter(Boolean).join(" · "),
      tmdbId: tmdbMatch ? Number(tmdbMatch[1]) : null,
    };
  };

  const localMatch = (remote: ApiTitle): number => {
    if (!/^tmdb:(?:movie|tv):/.test(remote.id)) return -1;
    const names = [remote.title?.en, remote.title?.ru, remote.original_title]
      .map((value) => normText(value || ""))
      .filter(Boolean);
    if (!names.length) return -1;
    return films.findIndex((m) => {
      if (m[16] !== remote.kind) return false;
      const own = [m[0], m[1]].map((value) => normText(value || "")).filter(Boolean);
      if (!names.some((value) => own.includes(value))) return false;
      return remote.year == null || m[2] === "—" || Number(m[2]) === remote.year;
    });
  };

  const openCard = (card: RailCard) => {
    if (kidsActive) {
      if (card.source === "local" && card.localIndex != null && !kidsFilmAllowed(filmsRef.current[card.localIndex])) return;
      if (card.source === "tmdb" && card.remote && !kidsRemoteOk(card.remote)) return;
    }
    if (card.source === "local" && card.localIndex != null) {
      open("detail", card.localIndex);
      return;
    }
    if (!card.remote) return;
    const match = localMatch(card.remote);
    if (match >= 0) open("detail", match);
    else openRemoteTitle(card.remote);
  };

  const detailEpisodes: DetailEpisode[] = extraEpisodes.map((ep) => {
    const code =
      ep.season != null || ep.episode != null
        ? [
            ep.season != null ? `S${String(ep.season).padStart(2, "0")}` : "",
            ep.episode != null ? `E${String(ep.episode).padStart(2, "0")}` : "",
          ]
            .filter(Boolean)
            .join(" ")
        : "";
    const airDate = typeof ep.air_date === "string" ? formatAirDate(ep.air_date, lang) : "";
    const minutes =
      typeof ep.runtime_minutes === "number" && ep.runtime_minutes > 0
        ? `${ep.runtime_minutes} ${t("min", "мин")}`
        : "";
    return {
      id: ep.id,
      season: ep.season ?? null,
      episode: ep.episode ?? null,
      code,
      title: pick(ep.title, lang),
      facts: [airDate, minutes].filter(Boolean).join(" · "),
      synopsis: pick(ep.synopsis, lang),
      still: displayableImageUrl(ep.still),
    };
  });

  // The facts strip carries what the hero does not: crew, genre, format. No
  // "Cast" line here (the cast has its own tab) and no bare "Type: Film".
  // Непробогащенный локальный тайтл (нет TMDB-жанров и рейтинга): в фактах —
  // только честные данные: тип, год, длительность (если есть), формат файла.
  const sparseLocal = Boolean(activeGenres.length === 0 && f?.[24] == null);
  const detailFacts: DetailFact[] = (sparseLocal
    ? [
        { label: t("Type", "Тип"), value: kindFact },
        { label: t("Year", "Год"), value: rangeYear },
        { label: t("Duration", "Длительность"), value: runtimeFact },
        { label: t("Format", "Формат"), value: t("Local file", "Локальный файл") },
      ]
    : [
    ...(isSeries
      ? [
          {
            label: t("Status", "Формат"),
            value: f?.[15]
              ? `${f[15]} ${ru ? "сез." : "season" + (f[15] === 1 ? "" : "s")}${f[13] ? ` · ${f[13]}` : ""}`
              : kindFact,
          },
        ]
      : [{ label: t("Runtime", "Длительность"), value: runtimeFact }]),
    { label: t("Genres", "Жанры"), value: genreFact },
    { label: t("Directed by", "Режиссура"), value: directorFact },
      ]).filter((fact) => Boolean(fact.value) && fact.value !== "—");

  const detailRecCards = recs.items.map(remoteCard);
  const similarCards = related
    .map((index) => localCard(index))
    .filter((card): card is RailCard => Boolean(card));
  const detailOriginal =
    f && ru && f[0] && f[0] !== f[1] ? f[0] : f && !ru && f[1] && f[1] !== f[0] ? f[1] : "";
  const detailProgressText = [
    isSeries && f?.[10] ? f[10] : "",
    activeProgress.left > 0 ? `${activeProgress.left} ${t("min left", "мин осталось")}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const detailRecommendations = {
    status: recs.status,
    items: kidsActive ? detailRecCards.filter((card) => kidsAllowed(card.genres, card.rating)) : detailRecCards,
    note: f
      ? t(
          `Selected by TMDB for “${name(active)}” — titles nearby in theme and genre.`,
          `Подобрано TMDB для «${name(active)}» — похожие по теме и жанру.`,
        )
      : "",
    // Причина TMDB-подборки: «вы смотрели / в вашем списке» — только если это правда
    // про сам открытый тайтл (реальный прогресс/избранное), иначе — нейтрально.
    reason: (() => {
      if (!f) return "";
      if (progressInfo(active).pos > 0) {
        return t(
          `Because you watched “${name(active)}” — similar titles by TMDB.`,
          `Потому что вы смотрели «${name(active)}» — похожее по данным TMDB.`,
        );
      }
      if (list.includes(active)) {
        return t(
          `Because “${name(active)}” is in your watchlist — similar titles by TMDB.`,
          `«${name(active)}» — в вашем списке на просмотр; похожее по данным TMDB.`,
        );
      }
      const own = genresOf(active).slice(0, 2);
      return own.length
        ? t(
            `Similar in theme and genre to “${name(active)}” (${own.map((g) => `“${g}”`).join(", ")}) — selected by TMDB.`,
            `Похожие на «${name(active)}» по жанрам: ${own.map((g) => `«${g}»`).join(", ")} — подборка TMDB.`,
          )
        : t(
            `Selected by TMDB for “${name(active)}” — titles nearby in theme and genre.`,
            `Подобрано TMDB для «${name(active)}» — похожие по теме и жанру.`,
          );
    })(),
    // Причина локальной подборки — только реальные данные: общий жанр текущего тайтла
    // с рекомендациями (или запасной вариант — высокая оценка).
    similarReason: (() => {
      if (!f) return "";
      const own = new Set(genresOf(active).map((g) => g.toLowerCase()));
      const shared: string[] = [];
      for (const card of similarCards) {
        for (const genre of card.genres ?? []) {
          if (own.has(genre.toLowerCase()) && !shared.some((g) => g.toLowerCase() === genre.toLowerCase())) {
            shared.push(genre);
          }
        }
      }
      if (shared.length > 0) {
        return t(
          `Similar to “${name(active)}” — same genres: ${shared.slice(0, 2).map((g) => `“${g}”`).join(", ")}.`,
          `Похоже на «${name(active)}» — общие жанры: ${shared.slice(0, 2).map((g) => `«${g}»`).join(", ")}.`,
        );
      }
      return t("Highly rated titles from your library.", "Высокая оценка среди тайтлов вашей библиотеки.");
    })(),
  };

  const topRanked = [...ids].sort(
    (a, b) =>
      (films[b][24] ?? 0) - (films[a][24] ?? 0) ||
      Number(films[b][2] || 0) - Number(films[a][2] || 0) ||
      a - b,
  );
  const pickIds = (() => {
    if (titleCount === 0) return [] as number[];
    const want = Math.min(3, titleCount);
    const chosen: number[] = [];
    // KADR · детский режим (task-45): hero строится только из доступных (отфильтрованных ids) тайтлов.
    const heroNow = kidsActive ? (ids.includes(slide) ? slide : ids[0]) : (films[slide] ? slide : 0);
    if (kidsActive || films[heroNow]) chosen.push(heroNow);
    // Each remaining slot answers a different question — a film and a series —
    // so the three bills of the evening are not look-alikes.
    const add = (match: (m: FilmItem, i: number) => boolean) => {
      const found = topRanked.find((i) => !chosen.includes(i) && match(films[i], i));
      if (found != null) chosen.push(found);
    };
    add((m, i) => m[16] === "movie" && Boolean(m[21]) && i !== heroNow);
    add((m, i) => m[16] === "series" && Boolean(m[21]) && i !== heroNow);
  // Добор до трёх: только те, кого ещё нет в chosen (иначе в kids-режиме, где add() не находит сериал,
  // topRanked[0] == heroNow пушился повторно и heroPicks получал два элемента с одним key={pick.index}).
  for (const i of topRanked) if (chosen.length < want && !chosen.includes(i)) chosen.push(i);
    return chosen.slice(0, want);
  })();
  // KADR · детский режим (task-45): в kids-режиме слайд hero может указывать на заблокированный тайтл —
  // его НЕ подменяем в pickIds (иначе ids[0] попал бы в список дважды и heroPicks получил бы дублирующийся
  // key={pick.index}); ниже heroIndex сам берёт разрешённый pickIds[0]. Взрослый режим — как раньше.
  if (!kidsActive && titleCount > 0 && !pickIds.includes(slide)) pickIds[pickIds.length - 1] = slide;
// KADR · детский режим (task-45): в Kids-режиме слайд hero всегда указывает на разрешённый тайтл.
  const heroIndex = pickIds.includes(slide) ? slide : (pickIds[0] ?? 0);
  const heroPicks = pickIds.map((index) => {
    const film = films[index];
    const mins = film?.[11] ?? 0;
    const meta = [
      film?.[2] && film[2] !== "—" ? film[2] : "",
      film?.[16] === "series"
        ? film[15] > 0
          ? seasonsText(film[15])
          : t("Series", "Сериал")
        : mins > 0
          ? `${Math.floor(mins / 60)} ч ${mins % 60} мин`.replace(/^0 ч /, "")
          : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return { index, label: name(index), meta };
  });
  const heroCard = kidsActive && titleCount === 0 ? null : localCard(heroIndex, { rank: Math.max(1, pickIds.indexOf(heroIndex) + 1) });
  const heroInfo = progressInfo(heroIndex);
  const heroInProgress = heroInfo.pos > 0 && heroInfo.ratio > 0 && heroInfo.ratio < 1;
  const heroProgressPct = heroInProgress ? Math.round(Math.min(100, Math.max(0, heroInfo.ratio * 100))) : 0;
  const heroResumeText = heroInProgress
    ? [
        films[heroIndex]?.[16] === "series" ? films[heroIndex]?.[10] : "",
        heroInfo.left > 0 ? `${heroInfo.left} ${t("min left", "мин осталось")}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const heroPlayLabel = heroInProgress && auto ? t("Resume", "Продолжить") : t("Watch", "Смотреть");
  const heroSaved = list.includes(heroIndex);

  const continueItems = ongoing
    .slice(0, 10)
    .map((index) => localCard(index))
    .filter((card): card is RailCard => Boolean(card));
  // Smart home rails (task-61): card click → detail / concrete episode in the player.
  // Films «Досмотреть» resume (or open the detail if there is no parent resume handler); series «Начать» open the detail.
  const onRailActivate = (item: RailItem) => {
    setRailIntent(item);
  };
  const launchRail = (index: number, item: RailItem) => {
    if (demActiveGuard()) return;
    if (item.action === "start") {
      show(index);
      open("detail", index);
      return;
    }
    const target = item.episode;
    if (target && item.kind === "series") {
      if (item.action === "episode") {
        // Start the concrete SxxEyy: local/online sources are matched by season/episode once loaded.
        void playTitle(index, { episode: { season: target.season, episode: target.episode } });
        return;
      }
      // Resume a saved episode position in the player.
      void playTitle(index);
      return;
    }
    if (item.action === "resume" && item.kind === "movie") {
      void playTitle(index);
      return;
    }
    if (item.action === "episode") {
      // next_up card without episode metadata (should not happen): never offer a random episode.
      show(index);
      open("detail", index);
      return;
    }
    show(index);
    open("detail", index);
  };
  const demActiveGuard = (): boolean => {
    const film = filmsRef.current[idRef.current];
    if (kidsActive && !kidsFilmAllowed(film)) return true;
    return view !== "main" || Boolean(quickLook);
  };
  const continueUsed = new Set<number>(ongoing.slice(0, 10));
  // Причина для «Продолжить просмотр» — последний по времени просмотренный тайтл
  // из реального прогресса (updated_at), а не случайно выбранный hero.
  const lastWatchedIndex = ongoing[0] ?? historyIds[0] ?? null;
  const lastWatchedName = lastWatchedIndex != null ? name(lastWatchedIndex) : "";
  const continueReason = lastWatchedName
    ? t(
        `The last title you watched was “${lastWatchedName}”.`,
        `Последний раз вы смотрели «${lastWatchedName}».`,
      )
    : "";

  // ── Правдивые причины рекомендаций (task-43) ──────────────────────────────
  // Редакционный hero-слайд — НЕ действие пользователя. «Вы смотрели / вас
  // заинтересовало» допустимы только для тайтла с реальным прогрессом
  // (position_secs > 0) или в избранном; в остальном — нейтральная правда.
  const addedRank = new Map<string, number>();
  (addedOrder ?? []).forEach((titleId, position) => {
    if (!addedRank.has(titleId)) addedRank.set(titleId, position);
  });
  // «Новое в библиотеке»: реальный порядок добавления с бэкенда, только локальные
  // тайтлы, которые есть в текущем каталоге. Мало тайтлов (< 8) — полку не показываем.
  const newInLibrary: RailCard[] =
    addedRank.size > 0 && ids.length >= 8
      ? (addedOrder ?? [])
          .map((titleId) => ids.find((i) => films[i]?.[12] === titleId))
          .filter((i): i is number => i != null)
          .slice(0, 12)
          .map((i) => localCard(i))
          .filter((card): card is RailCard => Boolean(card))
      : [];
  // Явная история просмотров: позиция > 0 у тайтла, который сейчас НЕ продолжается
  // (досмотренный до конца). ongoing/historyIds уже отсортированы по updated_at.
  const finishedIds = historyIds.filter((i) => !ongoing.slice(0, 10).includes(i));
  const recentWatchedIndex = lastWatchedIndex ?? finishedIds[0] ?? null;
  const savedIndex = list.find((i) => (kidsActive ? ids.includes(i) : films[i] || i === slide)) ?? null;
  const signalIndex = recentWatchedIndex ?? savedIndex;
  const signalName = signalIndex != null ? heroPicks.find((p) => p.index === signalIndex)?.label || name(signalIndex) : "";
  // Жанровый вкус — только из тайтлов, которые пользователь реально смотрел.
  const watchedGenreKeys = new Set<string>();
  const watchedIndexes = [...ongoing.slice(0, 10), ...finishedIds];
  for (const i of watchedIndexes) for (const key of genreKeysOf(i)) watchedGenreKeys.add(key);
  const watchedGenres: string[] = [];
  for (const i of watchedIndexes) {
    for (const genre of films[i]?.[23] ?? []) {
      const label = genreLabel(genre, lang);
      if (label && watchedGenreKeys.has(genreKey(genre)) && !watchedGenres.includes(label)) watchedGenres.push(label);
    }
  }
  const heroGenres = genresOf(heroIndex).slice(0, 2);

  /** Причина для рекомендаций-от-якоря (hero на Главной / сам тайтл в деталке). */
  const recReasonFrom = (anchorIndex: number | null, anchorGenres: string[]): string => {
    const anchorName = anchorIndex != null ? name(anchorIndex) : heroCard?.title ?? "";
    const genres = anchorGenres.filter(Boolean).slice(0, 2);
    if (anchorIndex != null && progressInfo(anchorIndex).pos > 0) {
      return t(
        `Because you were watching “${anchorName}” — similar titles${genres.length ? ` in the genres ${genres.map((g) => `“${g}”`).join(", ")}` : " by TMDB"}.`,
        `Потому что вы смотрели «${anchorName}» — похожие по жанрам: ${genres.length ? genres.map((g) => `«${g}»`).join(", ") : "подборка TMDB"}.`,
      );
    }
    if (anchorIndex != null && list.includes(anchorIndex)) {
      return t(
        `Because “${anchorName}” is in your watchlist${genres.length ? ` — similar in the genres ${genres.map((g) => `“${g}”`).join(", ")}` : " — similar titles by TMDB"}.`,
        `«${anchorName}» — в вашем списке на просмотр${genres.length ? `; похожие по жанрам: ${genres.map((g) => `«${g}»`).join(", ")}` : ", подборка TMDB"}.`,
      );
    }
    if (genres.length) {
      return t(
        `Similar in the genres ${genres.map((g) => `“${g}”`).join(", ")} — matched by TMDB.`,
        `Похожие по жанрам: ${genres.map((g) => `«${g}»`).join(", ")} — подборка TMDB.`,
      );
    }
    return t("Rated highly by TMDB viewers — for your library.", "Высоко оценено зрителями TMDB — для вашей библиотеки.");
  };

  const libraryMovies = ids
    .filter((i) => i !== heroIndex && films[i]?.[16] === "movie" && !continueUsed.has(i))
    .map((index) => localCard(index))
    .filter((card): card is RailCard => Boolean(card));
  const librarySeries = ids
    .filter((i) => i !== heroIndex && films[i]?.[16] === "series" && !continueUsed.has(i))
    .map((index) => localCard(index))
    .filter((card): card is RailCard => Boolean(card));

  const heroGenreKeys = new Set(genreKeysOf(heroIndex));
  // KADR · детский режим (task-45): TMDB-рекомендации/тренды фильтруются по той же эвристике, что и локальный каталог.
  // Personal shelf first: when the viewer has signals (ratings, favourites,
  // watchlist, history) the backend blends TMDB picks around those titles.
  // Not tied to `detail`: the shelf under an open detail layer must stay the same list,
  // otherwise the opener card is detached and Back loses / misplaces focus.
  const personalRecsActive = forYou.items.length > 0;
  const recSourceItems = personalRecsActive ? forYou.items : recs.items;
  const recCards = (kidsActive
    ? recSourceItems.filter((title) => kidsAllowed((title.genres ?? []).map((g) => g?.name?.en || g?.name?.ru || ""), ratingOf(title)))
    : recSourceItems
  ).map(remoteCard);
  // TMDB-рекомендации якорятся на hero-тайтле, но формулировка «вы смотрели /
  // вас заинтересовало» появляется, только если у него реально есть прогресс/избранное.
  const forYouNames = forYou.basedOn.slice(0, 2).map((row) => `«${row.title}»`).join(", ");
  const forYouQueriesRu = forYou.queries.slice(0, 2).map((q) => `«${q}»`).join(", ");
  const forYouQueriesEn = forYou.queries.slice(0, 2).map((q) => `“${q}”`).join(", ");
  const forYouGenresRu = forYou.genres.slice(0, 2).map((g) => g.ru || g.en).join(", ");
  const heroRecReason = personalRecsActive
    ? forYou.queries.length
      ? t(
          `Personal picks: because you searched for ${forYouQueriesEn}${forYouNames ? `, plus more like ${forYou.basedOn.slice(0, 2).map((row) => `“${row.title}”`).join(", ")}` : ""}.`,
          `Подобрано под вас: вы искали ${forYouQueriesRu}${forYouNames ? `, ещё похожее на ${forYouNames}` : ""}${forYouGenresRu ? ` · любимые жанры: ${forYouGenresRu}` : ""}.`,
        )
      : forYouNames
      ? t(
          `Personal picks: more like ${forYou.basedOn.slice(0, 2).map((row) => `“${row.title}”`).join(", ")} — based on your ratings, saved titles, search and watch history.`,
          `Подобрано под вас: похожее на ${forYouNames} — по вашим оценкам, избранному, поиску и истории просмотров.`,
        )
      : t(
          "Personal picks based on your ratings, saved titles, search and watch history.",
          "Подобрано под вас — по вашим оценкам, избранному, поиску и истории просмотров.",
        )
    : recReasonFrom(heroIndex, heroGenres);
  // Своя подборка из библиотеки: сначала из того, что пользователь реально смотрел
  // (жанровый вкус), затем — похожее на текущий hero («выбор редакции»), затем топ.
  const tasteRanked = watchedGenreKeys.size
    ? ids
        .filter((i) => i !== heroIndex && genreKeysOf(i).some((key) => watchedGenreKeys.has(key)))
        .sort(
          (a, b) =>
            genreKeysOf(b).filter((key) => watchedGenreKeys.has(key)).length -
              genreKeysOf(a).filter((key) => watchedGenreKeys.has(key)).length ||
            (films[b][24] ?? 0) - (films[a][24] ?? 0),
        )
    : [];
  const heroRanked = (watch: Iterable<string>): number[] => {
    const keys = new Set([...heroGenreKeys, ...watch]);
    if (!keys.size) return [];
    return ids
      .filter((i) => i !== heroIndex && genreKeysOf(i).some((key) => keys.has(key)))
      .sort((a, b) => (films[b][24] ?? 0) - (films[a][24] ?? 0));
  };
  const tasteRankedKeys = new Set(tasteRanked);
  const heroGenreOnly = heroRanked(watchedGenreKeys).filter((i) => !tasteRankedKeys.has(i));
  const freshOrder = [
    ...tasteRanked,
    ...heroGenreOnly,
    ...topRanked.filter((i) => i !== heroIndex && !tasteRankedKeys.has(i) && !heroGenreOnly.includes(i)),
  ];
  const freshCards = freshOrder
    .slice(0, 8)
    .map((index) => localCard(index))
    .filter((card): card is RailCard => Boolean(card));
  const hasTaste = watchedGenreKeys.size > 0 && tasteRanked.length > 0;
  const hasEditorialGenres = heroGenreKeys.size > 0 && heroGenreOnly.length > 0;
  const freshReason = hasTaste
    ? t(
        `Your watch history suggests: ${watchedGenres.slice(0, 2).map((g) => `“${g}”`).join(", ")} — more like what you watched.`,
        `По истории просмотров: ${watchedGenres.slice(0, 2).map((g) => `«${g}»`).join(", ")} — похожее на то, что вы смотрели.`,
      )
    : hasEditorialGenres
      ? t(
          `Similar to “${heroCard?.title ?? ""}” in the genres ${heroGenres.map((g) => `“${g}”`).join(", ")} — editors’ choice.`,
          `Похожее на «${heroCard?.title ?? ""}» по жанрам: ${heroGenres.map((g) => `«${g}»`).join(", ")} — выбор редакции.`,
        )
      : signalName
        ? t(
            `More like what you watched or saved: “${signalName}”.`,
            `Похожее на то, что вы смотрели или сохранили: «${signalName}».`,
          )
        : t("Top-rated titles in your library.", "Высокие оценки среди тайтлов вашей библиотеки.");
  const recommendBlock: RecommendBlock | null = recCards.length > 0
    ? {
        kicker: "TMDB",
        title: t("Recommended for you", "Рекомендуем для вас"),
        note: undefined,
        items: recCards,
        reason: heroRecReason,
      }
    : freshCards.length >= 2
      ? {
          kicker: t("From your library", "Из вашей библиотеки"),
          title: hasTaste
            ? t("More like what you watched", "Похожее на то, что вы смотрели")
            : hasEditorialGenres && heroCard
              ? t(`More like “${heroCard.title}”`, `Похожее на «${heroCard.title}»`)
              : t("Highlights from your library", "Лучшее в вашей библиотеке"),
          note: hasTaste
            ? t("Picked from your watch history.", "Подобрано из истории ваших просмотров.")
            : hasEditorialGenres
              ? t("Picked by our editors.", "Подобрано редакцией.")
              : t("Ranked by audience rating.", "Отсортировано по оценке."),
          reason: freshReason,
          items: freshCards,
        }
      : null;

  // The picks shelf is chosen once its source has settled (personal picks, hero-based
  // TMDB list, or library highlights). Until then a same-height ghost shelf holds the
  // place, so cards never swap or jump under the pointer/focus after load.
  const recsSettled: boolean =
    forYou.settled &&
    // "idle" means there is nothing to anchor recommendations to (empty library):
    // that is a settled state too, otherwise the ghost shelf stays forever.
    (personalRecsActive || recs.status !== "loading");

  const remoteSeen = new Set<string>();
  /** KADR · детский режим (task-45): удалённые подборки TMDB без жанров в ответе не пропускаем в детей. */
  const kidsRemoteOk = (title: ApiTitle): boolean =>
    kidsAllowed(
      (title.genres ?? []).map((genres) => genres?.name?.en || genres?.name?.ru || ""),
      ratingOf(title),
    );
  const takeRemote = (list: ApiTitle[], limit = 12, seen: Set<string> = remoteSeen): RailCard[] => {
    const out: RailCard[] = [];
    for (const title of list) {
      if (kidsActive && !kidsRemoteOk(title)) continue;
      if (seen.has(title.id)) continue;
      seen.add(title.id);
      out.push(remoteCard(title));
      if (out.length >= limit) break;
    }
    return out;
  };
  recCards.forEach((card) => {
    if (card.remote) remoteSeen.add(card.remote.id);
  });
  const trendingCards = takeRemote(discovery.trending, 12);

  // Мгновенные живые совпадения для поиска: локальный каталог (без задержки) + TMDB.
  /** TMDB-ответ приходит на языке UI: в ru — ru-название + оригинал, в en — en-название. */
  const v9RemoteTitle = (hit: Extract<V9SearchHit, { source: "tmdb" }>) =>
    ru
      ? { ru: hit.title, en: hit.original_title || hit.title }
      : { ru: hit.title, en: hit.title };
  const v9RemoteOf = (hit: Extract<V9SearchHit, { source: "tmdb" }>): ApiTitle => ({
    id: "tmdb:" + hit.kind + ":" + hit.tmdb_id,
    kind: hit.kind === "tv" ? "series" : "movie",
    title: v9RemoteTitle(hit),
    original_title: hit.original_title || null,
    year: hit.year ?? null,
    rating: null,
    genres: [],
    synopsis: hit.overview ? { ru: hit.overview, en: hit.overview } : null,
  });
  // В детском режиме удалённые совпадения TMDB не показываем (та же политика, что у подборок).
  const v9VisibleHits = v9Search.hits.filter(
    (hit) => hit.source === "local" || !kidsActive || kidsRemoteOk(v9RemoteOf(hit)),
  );
  const v9LiveCards: RailCard[] =
    page === 4
      ? v9VisibleHits
          .map((hit) => {
            if (hit.source === "local") return localCard(hit.index);
            const card = remoteCard(v9RemoteOf(hit));
            return hit.poster ? { ...card, poster: hit.poster } : card;
          })
          .filter((card): card is RailCard => Boolean(card))
      : [];

  const sortPage = (list: number[]): number[] => {
    const copy = [...list];
    // Ранг «сначала новые» из /api/catalog?sort=added_desc: меньше индекс — позже добавлен.
    const addedRank = new Map<string, number>();
    (addedOrder ?? []).forEach((titleId, position) => {
      if (!addedRank.has(titleId)) addedRank.set(titleId, position);
    });
    const addedPos = (index: number): number => {
      const rank = addedRank.get(films[index]?.[12] ?? "");
      return rank == null ? Number.MAX_SAFE_INTEGER : rank;
    };
    if (browseSort === "rating") {
      copy.sort(
        (a, b) =>
          (films[b][24] ?? 0) - (films[a][24] ?? 0) ||
          Number(films[b][2] || 0) - Number(films[a][2] || 0) ||
          a - b,
      );
    } else if (browseSort === "year") {
      copy.sort(
        (a, b) => Number(films[b][2] || 0) - Number(films[a][2] || 0) || a - b,
      );
    } else if (browseSort === "title") {
      copy.sort((a, b) => name(a).localeCompare(name(b), ru ? "ru" : "en"));
    } else if (browseSort === "added" && addedRank.size > 0) {
      // «Сначала новые»: порядок реального добавления; тайтлы вне списка — в конце,
      // среди них свежие по году выше.
      copy.sort(
        (a, b) =>
          addedPos(a) - addedPos(b) ||
          Number(films[b][2] || 0) - Number(films[a][2] || 0) ||
          a - b,
      );
    } else if (browseSort === "added") {
      // Сервер не отдал порядок добавления — не притворяемся: свежие релизы по году.
      copy.sort(
        (a, b) => Number(films[b][2] || 0) - Number(films[a][2] || 0) || a - b,
      );
    } else {
      copy.sort((a, b) => b - a);
    }
    return copy;
  };
  const pageShelf = page === 1 ? ids.filter((i) => films[i]?.[16] === "movie") : page === 2 ? ids.filter((i) => films[i]?.[16] === "series") : [];
  const pageGenreBuckets = new Map<string, { name: string; count: number }>();
  for (const i of pageShelf) {
    const seen = new Set<string>();
    for (const genre of films[i]?.[23] ?? []) {
      const label = genreLabel(genre, lang);
      if (!label || seen.has(label)) continue;
      seen.add(label);
      const entry = pageGenreBuckets.get(label) ?? { name: label, count: 0 };
      entry.count += 1;
      pageGenreBuckets.set(label, entry);
    }
  }
  const pageGenres = [...pageGenreBuckets.values()].sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
  const pageFiltered = browseGenre
    ? pageShelf.filter((i) =>
        (films[i]?.[23] ?? []).some((genre) => genreLabel(genre, lang) === browseGenre),
      )
    : pageShelf;
  const pageCards = sortPage(pageFiltered)
    .map((index) => localCard(index))
    .filter((card): card is RailCard => Boolean(card));
  const sortOptions = [
    { value: "rating", label: t("Rating", "По оценке") },
    { value: "year", label: t("Year", "По году") },
    { value: "title", label: t("Title", "По названию") },
    { value: "added", label: t("Newest first", "Сначала новые") },
  ];
  const sortLabel = sortOptions.find((option) => option.value === browseSort)?.label ?? sortOptions[0].label;
  const pageDiscoveryList = page === 1 ? discovery.movies : discovery.series;
  // Личные рекомендации важнее общей ленты TMDB: сначала «Подобрано под вас»
  // (по оценкам, избранному, поиску и истории), затем — добор из TMDB.
  const pageKind = page === 1 ? "movie" : "series";
  // Личные подборки идут мимо remoteSeen: на «Фильмах»/«Сериалах» этот блок —
  // единственное место, где они видны, и вычитать их из верхней полки главной нельзя.
  const personalPageCards = takeRemote(
    forYou.items.filter((title) => title.kind === pageKind),
    14,
    new Set<string>(),
  );
  const pageDiscoveryCards =
    personalPageCards.length > 0
      ? personalPageCards
      : pageDiscoveryList
          .filter((title) => !kidsActive || kidsRemoteOk(title))
          .map(remoteCard)
          .filter((card, index, list) => list.findIndex((other) => other.key === card.key) === index)
          .slice(0, 14);
  const personalPageReason = forYou.queries.length
    ? t(
        `Because you searched for ${forYou.queries.slice(0, 2).map((q) => `“${q}”`).join(", ")}${forYou.genres.length ? ` · genres: ${forYou.genres.slice(0, 2).map((g) => g.en || g.ru).join(", ")}` : ""}.`,
        `Потому что вы искали ${forYou.queries.slice(0, 2).map((q) => `«${q}»`).join(", ")}${forYou.genres.length ? ` · жанры: ${forYou.genres.slice(0, 2).map((g) => g.ru || g.en).join(", ")}` : ""}.`,
      )
    : forYou.basedOn.length
      ? t(
          `More like ${forYou.basedOn.slice(0, 2).map((row) => `“${row.title}”`).join(", ")} — based on your ratings, saved titles, search and watch history.`,
          `Похожее на ${forYou.basedOn.slice(0, 2).map((row) => `«${row.title}»`).join(", ")} — по вашим оценкам, избранному, поиску и истории просмотров.`,
        )
      : t(
          "Based on your ratings, saved titles, search and watch history.",
          "По вашим оценкам, избранному, поиску и истории просмотров.",
        );
  const pageDiscovery =
    pageDiscoveryCards.length > 0
      ? personalPageCards.length > 0
        ? {
            title: t("Picked for you", "Подобрано под вас"),
            note: personalPageReason,
            cards: pageDiscoveryCards,
          }
        : {
            title: t("Also on TMDB", "Ещё в каталоге TMDB"),
            note: t(
              "Titles from TMDB that are not required to be in your library.",
              "Тайтлы из каталога TMDB; их может не быть в вашей библиотеке.",
            ),
            cards: pageDiscoveryCards,
          }
      : null;

  const settingsSheet = view === "settingsSheet";
  /** P3-фикс: в kids-режиме содержимое настроек не рендерится, пока родитель не ввёл PIN (гейт на весь шит). */
  const kidsSettingsGate = settingsSheet && kidsActive && !kidsSettingsUnlocked;
  /* Settings sheet rows: data-row is sequential in DOM order so ↑↓ walk every control. */
  const settingRows = {
    close: 0,
    language: 1,
    motion: 2,
    subtitles: 3,
    resume: 4,
    autoplay: 5,
    skipIntro: 6,
    speed: 7,
    subtitleSize: 8,
    subtitleBg: 9,
    folder: 10,
    addFolder: 11,
    scan: 12,
    exportData: 13,
    importData: 14,
    resetData: 15,
    kids: 16,
    calendarReminders: 18,
  };
  /** Карточки полки «Смотреть позже» в порядке сервера (added_at DESC). Тайтлы вне bootstrap-среза подгружаются поштучно. */
  // NOTE: lazy builder — localCard is declared later in this render (TDZ), so build only at use site.
  const buildWatchlistShelfItems = (): WatchShelfItem[] => personal.watchlist
    .filter((entry) => allowedPersonal(entry.title_id))
    .map((entry) => {
      const index = films.findIndex((film) => film[12] === entry.title_id);
      const card = index >= 0 ? localCard(index) : null;
      const film = index >= 0 ? films[index] : null;
      return {
        titleId: entry.title_id,
        addedAt: entry.added_at,
        card: card && card.title ? { ...card, key: "watchlist:" + entry.title_id } : null,
        // filmOf уже проверил external_ids.imdb и положил в film[27] готовый id "tt…" либо null.
        imdbId: film?.[27] ?? null,
        addedLabel: addedLabel(entry.added_at, lang),
        personal: ratingFor(entry.title_id),
      };
    });

  const onOff = (v: boolean) => (v ? t("On", "Вкл") : t("Off", "Выкл"));
  const speedLabel = (s: PlaybackSpeed) => `${String(s).replace(".", ",")}×`;
  const sizeLabel = (s: SubtitleSize) => ({ small: t("Small", "Маленький"), medium: t("Medium", "Средний"), large: t("Large", "Крупный") })[s];
  const bgLabel = (b: SubtitleBackground) =>
    ({ none: t("None", "Без фона"), translucent: t("Translucent", "Полупрозрачный"), solid: t("Solid", "Плотный") })[b];

  /* KADR wave «Афиша и Зал»: поверхность (бумага/зал) — производная от экрана и слоёв.
     Зал = деталка и плеер; главная ставит data-surface="hall" только на свой герой,
     а всё остальное (каталог, поиск, «Моё», настройки, плагины) живёт на бумаге. */
  const nxHall = Boolean(playing) || Boolean(detail);

  return (
    <main
      lang={ru ? "ru" : "en"}
      data-surface={nxHall ? "hall" : "paper"}
      className={`${keyboard ? "keys" : ""} ${playing ? "is-playing" : ""}`}
      onPointerDown={() => { kb(false); if (skipShown) setSkipShown(false); }}
      onPointerMove={(e) => {
        // Motion 2026: движение мыши в плеере больше не дёргает setState (wake → ререндер всего App)
        // на каждый пиксель: при видимом OSD лишь перезапускается таймер 3.5 с в ref, скрытый OSD
        // просыпается одним setState как и раньше. Клавиши/клик по-прежнему идут через wake().
        if (playing) wakeOsd();
        if (e.pointerType !== "mouse" && e.pointerType !== "pen") return;
        lastPointer.current = { x: e.clientX, y: e.clientY };
        // Re-arm hover after an explicit close: once the cursor is clearly away
        // from the left edge again, resting at the edge may preview once more.
        if (hoverSuppress.current && e.clientX > EDGE_ZONE + 4) hoverSuppress.current = false;
      }}
    >
      {!playing && (
        <>
          {onboardOpen && (
            <Onboarding
              open={onboardOpen}
              ru={ru}
              onClose={closeOnboarding}
              onAddFolder={onboardingAddFolder}
              onBrowseCatalog={onboardingBrowseCatalog}
            />
          )}
          {/* task-64 (F5): «Что посмотреть вечером» — модалка поверх любого экрана. */}
          <MoodDialog
            open={moodDialog.open}
            initialMood={moodDialog.initialMood}
            onClose={() => setMoodDialog({ open: false })}
            onOpenTitle={openApiTitle}
            t={t}
            lang={lang}
          />
          {false && helpOpen && <ShortcutsHelp t={t} onClose={closeHelp} />}
          {matchOpen && detail && f && (
            <MatchDialog
              titleId={f[12]}
              title={name(active)}
              kind={f[16] === "series" ? "series" : "movie"}
              lang={lang}
              t={t}
              onClose={closeMatch}
              onMatched={applyMatchedTitle}
            />
          )}
          {remoteOpen && <RemotePairing t={t} onClose={closeRemote} onEnabled={setLanRemote} />}
          {v9SearchOpen && !playing && (
            <div
              className="v9-search"
              role="dialog"
              aria-modal="true"
              aria-label={t("Search", "Поиск")}
              onMouseDown={(e) => { if (e.target === e.currentTarget) { setV9SearchOpen(false); setV9Query(""); } }}
            >
              <div className="v9-search__panel">
                <div className="v9-search__bar">
                  <Search size={20} aria-hidden="true" />
                  <input
                    id="v9SearchInput"
                    className="v9-search__input"
                    autoFocus
                    value={v9Query}
                    onChange={(e) => setV9Query(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setV9SearchOpen(false); setV9Query(""); }
                      if (e.key === "Enter") { e.preventDefault(); showSearchResults(v9Query); }
                    }}
                    placeholder={t("Films, series, original titles…", "Фильмы, сериалы, оригинальные названия…")}
                    aria-label={t("Search", "Поиск")}
                    aria-controls="v9-search-results"
                    aria-expanded={v9Query.trim().length > 0}
                    aria-autocomplete="list"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  {v9Search.remoteBusy && <LoaderCircle className="v9-spin v9-search__spin" size={18} aria-hidden="true" />}
                  <button type="button" className="v9-iconbtn" onClick={() => { setV9SearchOpen(false); setV9Query(""); }} aria-label={t("Close", "Закрыть")}>
                    <X size={18} aria-hidden="true" />
                  </button>
                </div>
                {v9Query.trim().length < 1 ? (
                  <div className="v9-search__hint">
                    <span className="v9-search__kicker">KADR · SEARCH</span>
                    <b>{t("Find anything", "Найдите что угодно")}</b>
                    <p>{t("Start typing — catalogue matches appear instantly, then TMDB online. Press Enter to open the full results page and keep refining there.", "Начните вводить — каталог отвечает мгновенно, затем подключается TMDB. Нажмите Enter, чтобы открыть страницу результатов и продолжить уточнять запрос там.")}</p>
                    {!kidsActive && searchHistory.length > 0 && (
                      <div className="v9-search__recent" aria-label={t("Recent searches", "Недавние запросы")}>
                        {searchHistory.slice(0, 5).map((item) => (
                          <button
                            key={item}
                            type="button"
                            className="v9-search__recent-chip"
                            onClick={() => {
                              setV9Query(item);
                              requestAnimationFrame(() => document.getElementById("v9SearchInput")?.focus());
                            }}
                          >
                            {item}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="v9-search__results" id="v9-search-results" role="listbox" aria-label={t("Results", "Результаты")}>
                      {v9VisibleHits.length === 0 && v9Search.remoteBusy && (
                        <div className="v9-search__empty is-loading">
                          <LoaderCircle className="v9-spin" size={20} aria-hidden="true" />
                          <b>{t("Looking for matches…", "Ищем совпадения…")}</b>
                          <span>{t("The catalogue responds instantly, TMDB joins in a moment.", "Каталог отвечает сразу, TMDB подключается через мгновение.")}</span>
                        </div>
                      )}
                      {v9VisibleHits.length === 0 && !v9Search.remoteBusy && (
                        <div className="v9-search__empty">
                          <b>{t("Nothing found", "Ничего не найдено")}</b>
                          <span>{t("Check the spelling or try the original title.", "Проверьте написание или попробуйте оригинальное название.")}</span>
                          {!v9Search.remoteAvailable && <small>{t("Online search is unavailable right now — only the local catalogue is shown.", "Онлайн-поиск сейчас недоступен — показан только локальный каталог.")}</small>}
                        </div>
                      )}
                      {v9VisibleHits.map((hit) => (
                        <button
                          key={hit.source === "local" ? "l:" + hit.id : "t:" + hit.kind + hit.tmdb_id}
                          type="button"
                          role="option"
                          aria-selected={false}
                          className="v9-search__hit"
                          onClick={() => v9OpenHit(hit)}
                        >
                          <span className="v9-search__poster">
                            {hit.poster
                              ? <img src={displayableImageUrl(hit.poster) || ""} alt="" loading="lazy" />
                              : <Clapperboard size={22} aria-hidden="true" />}
                          </span>
                          <span className="v9-search__copy">
                            <b>{hit.title}</b>
                            <small>
                              {[hit.kind === "series" || hit.kind === "tv" ? t("Series", "Сериал") : t("Film", "Фильм"), hit.year || ""].filter(Boolean).join(" · ")}
                              {hit.original_title && hit.original_title !== hit.title ? " · " + hit.original_title : ""}
                            </small>
                            {((("overview" in hit) && hit.overview) || (("synopsis" in hit) && hit.synopsis)) ? <span className="v9-search__desc">{firstSentence(String((("overview" in hit) && hit.overview) || (("synopsis" in hit) && hit.synopsis) || ""), 150)}</span> : null}
                          </span>
                          <span className={"v9-search__badge" + (hit.source === "tmdb" ? " is-remote" : "")}>
                            {hit.source === "tmdb" ? "TMDB" : t("In catalogue", "В каталоге")}
                          </span>
                        </button>
                      ))}
                    </div>
                    <div className="v9-search__foot">
                      <span className="v9-search__foot-hint">
                        <kbd>Enter</kbd>
                        {t("open the results page — the query stays editable", "откроет страницу результатов — запрос можно изменить")}
                      </span>
                      <button type="button" className="v9-search__all" onClick={() => showSearchResults(v9Query)}>
                        {t("All results", "Все результаты")}
                        <CornerDownLeft size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Экран для скринридеров: смена раздела/открытие деталки/плеера объявляется вежливо. */}
          <div className="sr-only" id="kadr-live-screen" role="status" aria-live="polite" aria-atomic="true">
            {playing
              ? t(`Player: ${name(id)}`, `Плеер: ${name(id)}`)
              : detail
                ? t(`Title: ${name(id)}`, `Карточка: ${name(id)}`)
                : page === 1
                  ? t("Screen: Movies", "Экран: Фильмы")
                  : page === 2
                    ? t("Screen: Series", "Экран: Сериалы")
                    : page === 3
                      ? t("Screen: My library", "Экран: Моё")
                      : page === 4
                        ? t("Screen: Search", "Экран: Поиск")
                        : page === 5
                          ? t("Screen: Plugins", "Экран: Плагины")
                        : t("Screen: Home", "Экран: Главная")}
          </div>
          {/* P3-фикс: при открытом PIN-диалоге фоновый app-shell inert — фокус не уходит из модалки. */}
          <div className="app-shell" inert={Boolean(quickLook) || onboardOpen || helpOpen || remoteOpen || v9SearchOpen || Boolean(kidsPrompt)}>
            {/* v9 · закреплённая левая панель с капсулой (концепт 7 v8) */}
            {!playing && (
              <aside className="v9-side" aria-label={t("Navigation", "Навигация")}>
                <a
                  className="v9-side__brand"
                  href="#/"
                  onClick={(e) => { e.preventDefault(); setV9Settings(false); go(0); }}
                  aria-label={"KADR — " + t("home", "на главную")}
                >
                  <i className="v9-side__mark" aria-hidden="true" />
                  <span className="v9-side__brandtext">
                    <b>КАДР</b>
                    <span className="v9-side__tag">{t("private cinema", "частный кинотеатр")}</span>
                  </span>
                </a>
                <div className="v9-side__group">
                  <div className="v9-side__cap">{t("Cinema", "Кино")}</div>
                  {[
                    { p: 0, icon: <Home size={18} strokeWidth={1.6} aria-hidden="true" />, label: t("Home", "Главная") },
                    { p: 1, icon: <Film size={18} strokeWidth={1.6} aria-hidden="true" />, label: t("Movies", "Фильмы") },
                    { p: 2, icon: <Tv size={18} strokeWidth={1.6} aria-hidden="true" />, label: t("Series", "Сериалы") },
                    { p: 3, icon: <LibraryBig size={18} strokeWidth={1.6} aria-hidden="true" />, label: t("Library", "Библиотека") },
                    { p: 5, icon: <Puzzle size={18} strokeWidth={1.6} aria-hidden="true" />, label: t("Plugins", "Плагины") },
                    { p: -1, icon: <Search size={18} strokeWidth={1.6} aria-hidden="true" />, label: t("Search", "Поиск") },
                  ].map((item) => (
                    <button
                      key={item.label}
                      id={"v9nav-" + item.p}
                      type="button"
                      className={"v9-side__item" + (!v9Settings && !v9SearchOpen && item.p >= 0 && page === item.p ? " is-active" : "")}
                      aria-label={item.label}
                      title={item.label}
                      aria-current={!v9Settings && !v9SearchOpen && item.p >= 0 && page === item.p ? "page" : undefined}
                      onClick={() => {
                        if (item.p === -1) {
                          setV9Settings(false);
                          setV9SearchOpen(true);
                          requestAnimationFrame(() => document.getElementById("v9SearchInput")?.focus());
                          return;
                        }
                        setV9Settings(false);
                        setV9SearchOpen(false);
                        if (item.p === 5 && kidsActive) openPluginsPage();
                        else go(item.p);
                      }}
                    >
                      <span className="v9-side__icon" aria-hidden="true">{item.icon}</span>
                      <span className="v9-side__label">{item.label}</span>
                    </button>
                  ))}
                </div>
                <div className="v9-side__group v9-side__group--sys">
                  <div className="v9-side__cap">{t("System", "Система")}</div>
                  <button
                    id="v9nav-settings"
                    type="button"
                    className={"v9-side__item" + (v9Settings ? " is-active" : "")}
                    aria-label={t("Settings", "Настройки")}
                    title={t("Settings", "Настройки")}
                    aria-current={v9Settings ? "page" : undefined}
                    onClick={() => openV9Settings()}
                  >
                    <span className="v9-side__icon" aria-hidden="true"><Settings size={18} strokeWidth={1.6} /></span>
                    <span className="v9-side__label">{t("Settings", "Настройки")}</span>
                  </button>
                  <button
                    id="v9nav-remote"
                    type="button"
                    className="v9-side__item"
                    aria-label={t("Remote", "Пульт")}
                    title={t("Remote", "Пульт")}
                    onClick={() => openV9Settings("remote")}
                  >
                    <span className="v9-side__icon" aria-hidden="true"><Smartphone size={18} strokeWidth={1.6} /></span>
                    <span className="v9-side__label">{t("Remote", "Пульт")}</span>
                  </button>
                </div>
                <div className="v9-side__sp" />
                <div className="v9-side__foot">
                  <span className={"v9-side__dot" + (conn === "ok" ? " is-on" : "")} aria-hidden="true" />
                  <div>
                    <b>{conn === "ok" ? t("Server online", "Сервер онлайн") : t("Server offline", "Сервер недоступен")}</b>
                    <small>{titleCount} {ru ? pluralRu(titleCount, "тайтл", "тайтла", "тайтлов") : titleCount === 1 ? "title" : "titles"} · KADR-NAS</small>
                  </div>
                </div>
              </aside>
            )}

            {/* KADR · детский режим (task-45): тихий бейдж в шапке. Видим в Kids-режиме на основном экране. */}
            {kidsActive && (
              <div
                className="kids-badge"
                role="status"
                aria-label={t("Kids mode is on: only kids-friendly titles are shown", "Детский режим включён: показываются только детские тайтлы")}
              >
                <Baby size={14} strokeWidth={1.9} aria-hidden="true" />
                <span>{t("Kids mode", "Детский режим")}</span>
              </div>
            )}
            {settingsSheet && <div className="kadr-conn-slot" aria-hidden="true" onClick={back} />}
            <div
              className={"kadr-conn" + (conn === "ok" ? " is-local" : " is-down")}
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              <span className="kadr-conn-dot" aria-hidden="true" />
              {conn === "ok" ? (
                <span className="kadr-conn-text">
                  <span className="kadr-conn-prefix">{t("Connection", "Связь")}: </span>
                  {t("locally", "локально")}
                </span>
              ) : (
                <>
                  <span className="kadr-conn-text">
                    {conn === "down" ? t("No connection to the local server", "Нет связи с локальным сервером") : t("Checking connection…", "Проверяем связь…")}
                  </span>
                  {conn === "down" && (
                    <button type="button" className="kadr-conn-retry" onClick={() => void retryConnection()}>
                      {t("Retry", "Повторить")}
                    </button>
                  )}
                </>
              )}
            </div>
            {view === "main" && (
              <>
                <button
                  ref={skipToRef}
                  type="button"
                  className="my-skip"
                  tabIndex={skipShown ? 0 : -1}
                  aria-hidden={!skipShown}
                  onClick={() => {
                    setSkipShown(false);
                    const target =
                      (document.getElementById("homePrimary") ||
                        document.getElementById("query") ||
                        document.querySelector<HTMLElement>(".browse-view .pcard, .mine-view .pcard, .mine-view .scard, .browse-view .menu-select-btn")) as HTMLElement | null;
                    if (target) {
                      target.focus({ preventScroll: false });
                    }
                  }}
                >
                  {t("Skip to content", "Перейти к содержанию")}
                </button>
                <button
                  id="menuToggle"
                  type="button"
                  className="kadr-edge-toggle"
                  aria-haspopup="dialog"
                  aria-controls="sideDrawer"
                  aria-expanded={menuOpen}
                  tabIndex={menuOpen ? -1 : 0}
                  aria-label={menuOpen ? t("Close menu", "Закрыть меню") : t("Open menu", "Открыть меню")}
                  onClick={() => (menuOpen ? closeMenu() : openMenu())}
                >
                  <span className="kadr-edge-glyph" aria-hidden="true"><i /><i /></span>
                  <span className="kadr-edge-word" aria-hidden="true">{t("Menu", "Меню")}</span>
                </button>

                {/* Invisible edge zone: resting the pointer at the extreme left opens the preview. */}
                {view === "main" && !detail && (
                  <div
                    className="kadr-drawer-sense"
                    aria-hidden="true"
                    onPointerEnter={(e) => {
                      if (e.pointerType !== "mouse") return;
                      lastPointer.current = { x: e.clientX, y: e.clientY };
                      if (hoverSuppress.current) return;
                      if (!menuOpenRef.current) openMenuByHover();
                    }}
                    onPointerMove={(e) => {
                      if (e.pointerType !== "mouse") return;
                      lastPointer.current = { x: e.clientX, y: e.clientY };
                      if (hoverSuppress.current) return;
                      if (!menuOpenRef.current) openMenuByHover();
                    }}
                    onPointerLeave={(e) => {
                      if (e.pointerType !== "mouse") return;
                      // The cursor moved past the 12px edge strip. If it is still
                      // inside the sliding panel, the panel's own pointermove /
                      // pointerleave take over; otherwise the preview folds now.
                      lastPointer.current = { x: null, y: null };
                      if (menuOpenRef.current && !menuPinnedRef.current) {
                        const rect = document.getElementById("sideDrawer")?.getBoundingClientRect();
                        const overPanel = Boolean(rect && e.clientX >= rect.left && e.clientX <= rect.right);
                        if (!overPanel) dismissPreview();
                      }
                      hoverSuppress.current = false;
                    }}
                  />
                )}

                <div
                  className={"kadr-drawer-layer " + (menuOpen ? (menuPinned ? "is-open is-pinned" : "is-open is-preview") : "")}
                  inert={!menuOpen}
                  onClick={() => {
                    // Click on the scrim: previews simply fold, the persistent menu returns focus.
                    if (menuPinnedRef.current) closeMenu();
                    else dismissPreview();
                  }}
                >
                  <aside
                    id="sideDrawer"
                    className="kadr-drawer v9-old-drawer"
                    role="dialog"
                    aria-modal={menuPinned ? true : undefined}
                    aria-label={t("Menu", "Меню")}
                    onPointerMove={(e) => {
                      if (e.pointerType !== "mouse") return;
                      lastPointer.current = { x: e.clientX, y: e.clientY };
                      // Pointer is on the panel: keep a preview alive for as long as it stays here.
                      if (isPreview()) clearMenuIdle();
                    }}
                    onPointerLeave={(e) => {
                      if (e.pointerType !== "mouse") return;
                      lastPointer.current = { x: null, y: null };
                      // Pointer left the panel: a preview folds away, a pinned menu stays.
                      if (isPreview()) dismissPreview();
                    }}
                    onMouseDown={(e) => {
                      // Pressing empty space in the sheet must not blur the page control
                      // that still owns focus (the preview is not modal yet).
                      const t = e.target instanceof Element ? e.target : null;
                      if (!t || !t.closest("button, a, input, textarea, select, [tabindex]")) e.preventDefault();
                    }}
                    onPointerDown={(e) => {
                      // Only a press on a control makes the preview persistent;
                      // pressing empty panel space does nothing (it will fold on leave).
                      const target = e.target instanceof Element ? e.target.closest("button, a, [role='button']") : null;
                      if (target && isPreview()) pinMenu(true);
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="kadr-drawer-head">
                      <span className="kadr-word" aria-hidden="true">KA<span>D</span>R</span>
                      <button
                        type="button"
                        data-row="9"
                        className="kadr-drawer-close"
                        onClick={() => closeMenu()}
                        aria-label={t("Close menu", "Закрыть меню")}
                      >
                        <X aria-hidden="true" />
                      </button>
                    </div>
                    <span className="kadr-drawer-caption" aria-hidden="true">{t("Navigation", "Навигация")}</span>
                    <nav className="kadr-drawer-nav" aria-label={t("Main navigation", "Навигация")}>
                      {navItems.map((item, p) => (
                        <button
                          key={p}
                          id={"nav" + p}
                          type="button"
                          data-row={10 + p}
                          className={"kadr-drawer-link " + (page === p ? "is-active" : "")}
                          aria-current={page === p ? "page" : undefined}
                          onClick={() => {
                            // P3-фикс: «Плагины» в kids-режиме требуют PIN родителя.
                            if (p === 5 && kidsActive) {
                              closeMenu(false);
                              openPluginsPage();
                            }
                            else go(p);
                          }}
                        >
                          <span className="kadr-drawer-no" aria-hidden="true">{String(p + 1).padStart(2, "0")}</span>
                          <span className="kadr-drawer-label">{item.label}</span>
                        </button>
                      ))}
                    </nav>
                    <div className="kadr-drawer-foot">
                      {kidsActive && (
                        <button
                          id="topKidsExit"
                          type="button"
                          className="kadr-drawer-link kadr-drawer-settings kids-drawer-exit"
                          onClick={() => {
                            closeMenu(false);
                            askParentToExit();
                          }}
                        >
                          <Baby className="kadr-drawer-icon" size={16} strokeWidth={1.6} aria-hidden="true" />
                          <span className="kadr-drawer-label">{t("Exit kids mode", "Выйти из детского режима")}</span>
                        </button>
                      )}
                      <button
                        id="topSettings"
                        type="button"
                        data-row={16}
                        className="kadr-drawer-link kadr-drawer-settings"
                        onClick={() => {
                          setMenuOpen(false);
                          document.getElementById("menuToggle")?.focus();
                          openSettings();
                        }}
                      >
                        <Settings className="kadr-drawer-icon" size={16} strokeWidth={1.6} aria-hidden="true" />
                        <span className="kadr-drawer-label">{t("Settings", "Настройки")}</span>
                      </button>
                      <button
                        id="topTvCast"
                        type="button"
                        hidden={kidsActive}
                        className="kadr-drawer-link kadr-drawer-settings"
                        onClick={() => {
                          closeMenu(false);
                          tvCast.openLayer();
                        }}
                        aria-label={t("Watch on TV", "Смотреть на ТВ")}
                      >
                        <Tv className="kadr-drawer-icon" size={16} strokeWidth={1.6} aria-hidden="true" />
                        <span className="kadr-drawer-label">{t("On TV", "На ТВ")}</span>
                        {tvCast.armed && tvCast.linked && <span className="kadr-drawer-remote-dot" aria-hidden="true" title={t("TV mode is on", "Режим ТВ включён")} />}
                      </button>
                      <button
                        id="topRemote"
                        type="button"
                        hidden={kidsActive}
                        className="kadr-drawer-link kadr-drawer-settings kadr-drawer-remote"
                        onClick={() => {
                          // Remember the control that opened the card: once the drawer closes,
                          // returning there is the same as returning to the drawer toggle.
                          remoteOriginRef.current = document.getElementById("menuToggle");
                          closeMenu(false);
                          openRemote();
                        }}
                        aria-label={t("Phone remote", "Пульт в телефоне")}
                      >
                        <Smartphone className="kadr-drawer-icon" size={16} strokeWidth={1.6} aria-hidden="true" />
                        <span className="kadr-drawer-label">{t("Remote", "Пульт")}</span>
                        {lanRemote && <span className="kadr-drawer-remote-dot" aria-hidden="true" title={t("Remote is on", "Пульт включён")} />}
                      </button>
                      <span
                        className={"kadr-drawer-status " + (demo ? "is-demo" : "")}
                        title={
                          demo
                            ? t("Demo catalog: entries are fictional and have no video files.", "Демо-каталог: записи вымышлены, видеофайлов нет.")
                            : t(`${titleCount} titles, ${libraryFiles} local files`, `${titleCount} тайтлов, ${libraryFiles} локальных файлов`)
                        }
                      >
                        <span className="kadr-drawer-dot" aria-hidden="true" />
                        {demo
                          ? t("Demo · no video files", "Демо · без видеофайлов")
                          : `${titleCount} ${ru ? pluralRu(titleCount, "тайтл", "тайтла", "тайтлов") : titleCount === 1 ? "title" : "titles"} · ${t("on this computer", "на этом компьютере")}`}
                      </span>
                    </div>
                  </aside>
                </div>
              </>
            )}

            <div
              ref={mainRef}
              className={"main-pane" + (home && !detail ? " home-pane" : "")}
              inert={detail || settingsSheet || (menuOpen && menuPinned)}
              onScroll={(e) => {
                const next = e.currentTarget.scrollTop > 12;
                if (next !== topScrolled) setTopScrolled(next);
              }}
            >
              {v9Settings ? (
                <V9Settings
                  t={t}
                  ru={ru}
                  initialTab={v9RemoteTab}
                  onClose={closeV9Settings}
                  onEnabled={setLanRemote}
                  onLanguage={toggleLanguage}
                  onMotion={() => updatePrefs({ reducedMotion: !prefs.reducedMotion })}
                  navLayout={prefs.navLayout}
                  onNavLayout={(layout) => updatePrefs({ navLayout: layout })}
                  onResume={toggleAuto}
                  onAutoplay={() => updatePrefs({ autoplayNext: !prefs.autoplayNext })}
                  onSkipIntro={() => updatePrefs({ skipIntro: !prefs.skipIntro })}
                  onSpeed={(s) => updatePrefs({ playbackSpeed: s })}
                  onSubs={() => { void patchSettings({ subtitles_enabled: !subsEnabled }); }}
                  onSubSize={(s) => updatePrefs({ subtitleSize: s })}
                  onSubBg={(b) => updatePrefs({ subtitleBackground: b })}
                  onSubOffset={(d) => updatePrefs({ subtitleOffsetMs: normalizeSubtitleOffsetMs(prefs.subtitleOffsetMs + d) })}
                  onReminders={() => toggleCalendarReminders(!prefs.calendarReminders)}
                  prefs={{
                    reducedMotion: prefs.reducedMotion,
                    resume: auto,
                    autoplayNext: prefs.autoplayNext,
                    skipIntro: prefs.skipIntro,
                    playbackSpeed: prefs.playbackSpeed,
                    subsEnabled,
                    subtitleSize: prefs.subtitleSize,
                    subtitleBackground: prefs.subtitleBackground,
                    subtitleOffsetMs: prefs.subtitleOffsetMs,
                    calendarReminders: prefs.calendarReminders,
                  }}
                  titleCount={titleCount}
                  libraryFiles={libraryFiles}
                  demo={demo}
                  androidHost={androidHost}
                  onAndroidRescan={() => { if (!scanBusy) void androidRescan(); }}
                  folder={folder}
                  scanBusy={scanBusy}
                  scanError={scanError}
                  scanMessage={scanMessage}
                  onFolder={(v) => { setFolder(v); setScanError(""); setDataMessage(""); }}
                  onScan={() => { if (!scanBusy) void scanFolder(); }}
                  dataBusy={dataBusy}
                  dataMessage={dataMessage}
                  dataError={dataError}
                  onExport={() => void exportData()}
                  onImport={() => importRef.current?.click()}
                  onReset={() => {
                    setDataError("");
                    setDataMessage("");
                    setConfirmReset("progress");
                    window.setTimeout(() => boardRef.current?.querySelector<HTMLElement>(".kadr-btn-danger-solid")?.focus({ preventScroll: true }), 0);
                  }}
                  kids={
                    <KidsSettingsSection
                      t={t}
                      kidsOn={kidsActive}
                      hasPin={Boolean(kidsState.pinHash)}
                      onToggle={toggleKids}
                      onChangePin={changeKidsPin}
                    />
                  }
                  credit={<>{tmdbCredit}</>}
                />
              ) : (
              <>
              {/* KADR «Афиша и Зал»: шапка-программа поверх всех основных экранов (кроме плеера). */}
              {!playing && !v9Settings && (
                <NxTopbar
                  page={page}
                  nav={navItems}
                  onNav={(p) => {
                    if (p === 5 && kidsActive) openPluginsPage();
                    else go(p);
                  }}
                  onMenu={() => (menuOpen ? closeMenu() : openMenu())}
                  onSettings={() => openSettings()}
                  onSearchFocus={() => {
                    requestAnimationFrame(() => (document.getElementById("query") as HTMLInputElement | null)?.focus());
                  }}
                  kidsActive={kidsActive}
                  onHall={Boolean(home)}
                  titleCount={films.length}
                  ru={ru}
                />
              )}
              {home ? (
                <HomeView
                  t={t}
                  lang={lang}
                  ru={ru}
                  hero={heroCard}
                  heroPicks={heroPicks}
                  heroPickIndex={heroIndex}
                  onPickHero={(index) => {
                    show(index);
                    if (hashReady.current) {
                      // Keep the address in sync with the featured title — but only while the user is
                      // actually on Home. A deep-link to a title/player is still being resolved at this
                      // moment; rewriting the hash to "#/" here used to kick cold links back to Home.
                      requestAnimationFrame(() => {
                        const h = "#/";
                        const onHome = !stackRef.current.some((layer) => layer === "detail" || layer === "player" || layer === "source" || layer === "settingsSheet");
                        if (!onHome || resolvingDeepLinkRef.current || pendingPlayRef.current) return;
                        if (window.location.hash !== h) {
                          lastHash.current = h;
                          try { window.history.replaceState({ kadr: h }, "", h); } catch {}
                        }
                      });
                    }
                  }}
                  onHeroPlay={() => void playTitle(heroIndex)}
                  onHeroTv={() => tvCast.openLayer()}
                  onHeroInfo={() => open("detail", heroIndex)}
                  onHeroSave={() => toggleSaved(heroIndex)}
                  heroSaved={heroSaved}
                  heroPlayLabel={heroPlayLabel}
                  heroProgressPct={heroProgressPct}
                  heroResumeText={heroResumeText}
                  onOpenMood={() => setMoodDialog({ open: true })}
                  onRandomTitle={openApiTitle}
                  continueItems={continueItems}
                  continueReason={continueReason}
                  recommend={recsSettled ? recommendBlock : null}
                  recommendLoading={!recsSettled}
                  newTitles={newInLibrary}
                  rails={kidsActive && titleCount === 0 ? [] : homeRails}
                  onRailActivate={onRailActivate}
                  trending={trendingCards}
                  libraryMovies={libraryMovies}
                  librarySeries={librarySeries}
                  onBrowse={(next) => go(next)}
                  onOpen={openCard}
                  onResume={(card) => {
                    if (card.localIndex == null) return;
                    void playTitle(card.localIndex);
                  }}
                  onOpenSettings={() => openSettings()}
                  androidHost={androidHost}
                  onAndroidRescan={() => { if (!scanBusy) void androidRescan(); }}
                  scanBusy={scanBusy}
                  scanError={scanError}
                  scanMessage={scanMessage}
                  addTile={!demo}
                />
              ) : page === 4 ? (
                <SearchView
                  t={t}
                  lang={lang}
                  ru={ru}
                  query={query}
                  onQuery={(value) => {
                    search(value);
                    setSearchError("");
                    // P7: ввод — это ещё не загрузка; loading поднимет эффект при реальном старте fetch.
                    if (value.trim().length > 0) setSearchPending(true);
                    else {
                      setSearchCommitted(false);
                      setSearchLoading(false);
                      setSearchPending(false);
                    }
                  }}
                  inputRef={input}
                  loading={searchPending}
                  showSkeleton={showSearchSkeleton}
                  error={searchError}
                  total={kidsActive ? results.length : serverSearchMatches ? searchTotal : results.length}
                  results={query.trim().length > 0
                    ? results
                        .map((index) => localCard(index))
                        .filter((card): card is RailCard => Boolean(card))
                    : []}
                  liveResults={v9LiveCards}
                  remoteBusy={v9Search.remoteBusy}
                  remoteAvailable={v9Search.remoteAvailable}
                  committed={searchCommitted}
                  onRetry={() => {
                    setSearchRetry((n) => n + 1);
                    setSearchError("");
                  }}
                  hasQuery={query.trim().length > 0}
                  suggestions={topRanked
                    .slice(0, 7)
                    .map((index) => localCard(index))
                    .filter((card): card is RailCard => Boolean(card))}
                  onSubmitSearch={(value) => {
                    const next = value.trim();
                    if (!next) return;
                    setSearchCommitted(true);
                    setSearchError("");
                    commitSearchHistory([next]);
                    // Enter по тому же запросу после ошибки сервера должен реально
                    // повторить запрос, а не просто стереть сообщение об ошибке.
                    if (searchError) setSearchRetry((n) => n + 1);
                    requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
                  }}
                  onOpen={openCard}
                  onClear={() => {
                    search("");
                    setSearchCommitted(false);
                    setSearchError("");
                    setSearchLoading(false);
                    setSearchPending(false);
                    focus("query");
                  }}
                  onSuggestion={openCard}
                  suggestionsLabel={t("Highest rated on your shelves", "Лучшее на ваших полках")}
                  searchLabel={t("Film or series title", "Фильм или сериал")}
                  history={kidsActive ? [] : searchHistory}
                  onHistoryPick={(value) => {
                    search(value);
                    setSearchCommitted(true);
                    setSearchError("");
                    setSearchPending(true);
                    commitSearchHistory([value]);
                    focus("query");
                  }}
                  onClearHistory={() => {
                    searchHistoryRef.current = [];
                    setSearchHistory([]);
                    writeLocalSearchHistory([]);
                    void api("/api/search/history", { method: "DELETE" }).catch(() => {});
                  }}
                  alternatives={query.trim().length > 0
                    ? searchAlternatives({
                        query,
                        pool: ids
                          .map((index) => localCard(index))
                          .filter((card): card is RailCard => Boolean(card)),
                        lang,
                        t,
                      })
                    : []}
                  onPickAlternative={(card) => {
                    if (card.localIndex != null) open("detail", card.localIndex);
                    else openCard(card);
                  }}
                />
                ) : page === 5 ? (
                  kidsActive && !kidsPluginsUnlocked ? (
                    <KidsSettingsGate
                      t={t}
                      variant="page"
                      onUnlock={openPluginsPage}
                      onBack={() => go(0)}
                    />
                  ) : (
                    <PluginsView ru={ru} />
                  )
                ) : page === 3 ? (
                <MineView
                  t={t}
                  lang={lang}
                  ru={ru}
                  heading={t("My library", "Моё")}
                  lead={t(
                    "Progress, favorites and history stay on this computer.",
                    "Прогресс, избранное и история остаются на этом компьютере.",
                  )}
                  tabs={myTabs.map(([key, label]) => ({
                    key,
                    label,
                    count:
                      key === "continue"
                        ? ongoing.length
                        : key === "favorites"
                          ? favoriteIndexes.length
                          : key === "watchlist"
                            ? personal.watchlist.length
                            : historyIds.length,
                  }))}
                  activeTab={myTab}
                  onTab={(key) => {
                    if (isMyTab(key)) setMyTab(key);
                    setShelfError("");
                  }}
                  watchlistShelf={
                    <WatchlistShelf
                      t={t}
                      lang={lang}
                      ru={ru}
                      items={buildWatchlistShelfItems()}
                      removingId={shelfRemovingId}
                      error={shelfError}
                      onOpen={openCard}
                      onRemove={(titleId) => void removeFromWatchlistShelf(titleId)}
                      onBrowse={() => go(1)}
                    />
                  }
                  onRandomTitle={openApiTitle}
                  continueCards={ongoing
                    .map((index) => localCard(index))
                    .filter((card): card is RailCard => Boolean(card))}
                  favoriteCards={favoriteIndexes
                    .map((index) => localCard(index))
                    .filter((card): card is RailCard => Boolean(card))}
                  historyCards={historyIds
                    .map((index) => localCard(index))
                    .filter((card): card is RailCard => Boolean(card))}
                  onOpen={openCard}
                  onResume={(card) => {
                    if (card.localIndex == null) return;
                    void playTitle(card.localIndex);
                  }}
                  onRemoveContinue={(card) => {
                    if (card.localIndex != null) void removeFromContinue(card.localIndex);
                  }}
                  emptyAction={() => go(1)}
                  calendar={
                    kidsActive ? undefined : (
                      <CalendarSection
                        items={calendarItems}
                        today={calendarToday}
                        ru={ru}
                        loading={calendarLoading && calendarRaw === null}
                        available={calendarRaw?.available === true}
                        reason={calendarRaw?.reason ?? null}
                        reminders={prefs.calendarReminders === true}
                        onOpen={(item) => {
                          setCalendarToast(null);
                          openCalendarTitle(item);
                        }}
                        onRemind={(on) => toggleCalendarReminders(on)}
                        onDayChange={(day) => setCalendarDayOverride(day)}
                        onRefresh={() => {
                          // Принудительно просим бэкенд обновить расписание у провайдера, затем перечитываем.
                          void api<CalendarPayload>("/api/calendar/refresh", { method: "POST", body: JSON.stringify({}) })
                            .catch(() => null)
                            .finally(() => setCalendarTick((v) => v + 1));
                        }}
                      />
                    )
                  }
                />
              ) : (
                <BrowseView
                  t={t}
                  lang={lang}
                  ru={ru}
                  page={page === 2 ? 2 : 1}
                  heading={page === 1 ? t("Films", "Фильмы") : t("Series", "Сериалы")}
                  lead={
                    page === 1
                      ? t(
                          "Every feature film in your library, on one shelf.",
                          "Все полнометражные фильмы вашей библиотеки на одной полке.",
                        )
                      : t(
                          "Every series in your library, season by season.",
                          "Все сериалы вашей библиотеки, сезон за сезоном.",
                        )
                  }
                  cards={pageCards}
                  total={pageCards.length}
                  shelfTotal={pageShelf.length}
                  genres={pageGenres}
                  selectedGenre={browseGenre}
                  onPickGenre={setBrowseGenre}
                  sort={browseSort}
                  sortLabel={sortLabel}
                  sortOptions={sortOptions}
                  onSort={(value) => setBrowseSort(value as SortMode)}
                  sortValue={browseSort}
                  onOpen={openCard}
                  onRandomTitle={openApiTitle}
                  discovery={pageDiscovery}
                  onShowAll={() => setBrowseGenre(null)}
                  openSelect={openSelect}
                  onOpenSelect={(id, index) => openMenuSelect(id, index)}
                  onCloseSelect={(id, refocus) => {
                    setOpenSelect((cur) => (cur === id ? null : cur));
                    if (refocus) requestAnimationFrame(() => document.getElementById(id)?.focus());
                  }}
                  empty={
                    pageShelf.length === 0
                      ? {
                          title:
                            page === 1
                              ? t("No films on this shelf yet", "На этой полке пока нет фильмов")
                              : t("No series on this shelf yet", "На этой полке пока нет сериалов"),
                          text: androidHost
                            ? t(
                                "KADR searches for videos on this phone by itself — tap to look for new ones.",
                                "KADR сам ищет видео на этом телефоне — нажмите, чтобы поискать новые.",
                              )
                            : t(
                                "Scan a folder with your video files and the shelf fills itself.",
                                "Просканируйте папку с видеофайлами, и полка наполнится сама.",
                              ),
                          actionLabel: androidHost
                            ? t("Find videos on the phone", "Найти видео на телефоне")
                            : t("Add a folder", "Добавить папку"),
                          onAction: androidHost ? () => { if (!scanBusy) void androidRescan(); } : openSettings,
                        }
                      : null
                  }
                />
              )}
              </>
              )}
            </div>
          </div>

          {detail && f && !kidsBlockedTitle ? (
            <DetailView
              t={t}
              lang={lang}
              ru={ru}
              title={name(active)}
              originalTitle={detailOriginal}
              backdrop={f[21]}
              poster={f[20]}
              kind={f[16] === "series" ? "series" : "movie"}
              rating={typeof f[24] === "number" ? f[24] : null}
              year={rangeYear}
              runtime={runtimeFact}
              genres={activeGenres}
              synopsis={synopsis}
              isSaved={isSaved}
              primaryLabel={playText}
              onPrimary={() => void playTitle(id)}
              onSave={() => toggleSaved(id)}
              onSource={() => setDetailTab("sources")}
              sourceLabel={t("Sources", "Источники")}
              onBack={back}
              progressPct={resume ? activeProgress.ratio * 100 : 0}
              progressText={resume ? detailProgressText : ""}
              resumeEpisode={f?.[16] === "series" ? f?.[10] || "" : ""}
              seriesSeasons={f?.[16] === "series" ? f?.[15] || 0 : 0}
              tabs={detailTabs.map(([key, label]) => ({ key, label }))}
              activeTab={activeTab}
              onTab={(key) => setDetailTab(key as "about" | "cast" | "episodes" | "similar" | "sources")}
              aboutLabel={aboutLabel}
              kindFact={kindFact}
              director={directorFact}
              cast={castFact}
              facts={detailFacts}
              episodes={detailEpisodes}
              episodesLoading={showEpisodesSkeleton}
              episodesFailed={extraFailed}
              similar={similarCards}
              onOpenSimilar={openCard}
              recommendations={detailRecommendations}
              onOpen={openCard}
              onSetTab={(key) => setDetailTab(key as "about" | "cast" | "episodes" | "similar" | "sources")}
              onPlayEpisode={(ep) => void playEpisode(ep)}
              titleId={detailKey}
              catalogOnly={detailCatalogOnly}
              onRefine={detailCatalogOnly ? undefined : () => setMatchOpen(true)}
              onWatchOnline={watchOnline}
              inert={matchOpen}
              onOpenTitle={(targetId) => {
                const targetIndex = filmsRef.current.findIndex((film) => film[12] === targetId);
                if (targetIndex >= 0) open("detail", targetIndex);
              }}
              watchlistControl={
                <WatchlistToggle
                  t={t}
                  inList={inWatchlist(detailKey) && allowedPersonal(detailKey)}
                  busy={personalBusy.watchlist}
                  error={personalError.watchlist}
                  onToggle={() => void toggleWatchlist(detailKey)}
                />
              }
              airingNote={
                airingInfo && airingInfo.id === detailKey && airingInfo.info?.has_new_episode ? (
                  <CalendarNote airing={airingInfo.info} t={t} today={calendarToday} ru={ru} />
                ) : undefined
              }
              ratingBlock={
                <PersonalRatingBlock
                  t={t}
                  titleId={detailKey}
                  personal={allowedPersonal(detailKey) ? ratingFor(detailKey) : null}
                  tmdbRating={typeof f[24] === "number" && Number.isFinite(f[24]) && f[24] > 0 ? f[24] : null}
                  busy={personalBusy.rating}
                  error={personalError.rating}
                  onWatched={(watched) => void savePersonalRating(detailKey, { watched })}
                  onRate={(rating) => void savePersonalRating(detailKey, { rating })}
                />
              }
            />
          ) : null}

          {quickLook ? (
            <QuickLook item={quickLook} onClose={() => setQuickLook(null)} lang={lang} />
          ) : null}

          {settingsSheet && (
            <div className="sheet-layer" onMouseDown={(e) => { if (e.target === e.currentTarget) back(); }}>
              <aside ref={boardRef} className="sheet sheet-settings my-settings" role="dialog" aria-modal="true" aria-labelledby="sheet-title-settings">
                <div className="sheet-top">
                  <div>
                    <div className="sheet-kicker">KADR</div>
                    <h2 id="sheet-title-settings">{t("Settings", "Настройки")}</h2>
                  </div>
                  <button id="settingsclose" data-row={0} className="close-btn my-close" aria-label={t("Close", "Закрыть")} onClick={back}>
                    <X />
                  </button>
                </div>
                {kidsSettingsGate ? (
                  <KidsSettingsGate t={t} onUnlock={askSettingsParents} onBack={back} />
                ) : (
                <div className="sheet-body my-settings-body">
                  <div className="my-grp kadr-grp" role="group" aria-label={t("Interface", "Интерфейс")}>
                    <div className="kadr-grp-title" aria-hidden="true">{t("Interface", "Интерфейс")}</div>
                    <button type="button" id="setting0" data-row={settingRows.language} className="my-row my-row-action" onClick={toggleLanguage}>
                      <span className="my-row-label">{t("Language", "Язык")}</span>
                      <span className="my-row-value">{t("English", "Русский")}</span>
                    </button>
                    <button
                      type="button"
                      id="settingMotion"
                      role="switch"
                      aria-checked={prefs.reducedMotion}
                      aria-label={t("Reduce motion", "Уменьшить движение")}
                      data-row={settingRows.motion}
                      className={"my-row my-row-action kadr-row kadr-switch-row" + (prefs.reducedMotion ? " is-on" : "")}
                      onClick={() => updatePrefs({ reducedMotion: !prefs.reducedMotion })}
                    >
                      <span className="my-row-label">{t("Reduce motion", "Уменьшить движение")}</span>
                      <span className="kadr-switch-state my-row-value">{onOff(prefs.reducedMotion)}</span>
                      <span className="kadr-switch" aria-hidden="true"><i /></span>
                    </button>
                  </div>
                  <div className="my-grp kadr-grp" role="group" aria-label={t("Playback", "Воспроизведение")}>
                    <div className="kadr-grp-title" aria-hidden="true">{t("Playback", "Воспроизведение")}</div>
                    <button
                      type="button"
                      id="setting2"
                      role="switch"
                      aria-checked={auto}
                      aria-label={t("Remember where I stopped", "Запоминать место просмотра")}
                      data-row={settingRows.resume}
                      className={"my-row my-row-action kadr-row kadr-switch-row" + (auto ? " is-on" : "")}
                      onClick={toggleAuto}
                    >
                      <span className="my-row-label">{t("Remember where I stopped", "Запоминать место просмотра")}</span>
                      <span className="kadr-switch-state my-row-value">{onOff(auto)}</span>
                      <span className="kadr-switch" aria-hidden="true"><i /></span>
                    </button>
                    <button
                      type="button"
                      id="settingAutoplay"
                      role="switch"
                      aria-checked={prefs.autoplayNext}
                      aria-label={t("Autoplay next episode", "Автозапуск следующей серии")}
                      data-row={settingRows.autoplay}
                      className={"my-row my-row-action kadr-row kadr-switch-row" + (prefs.autoplayNext ? " is-on" : "")}
                      onClick={() => updatePrefs({ autoplayNext: !prefs.autoplayNext })}
                    >
                      <span className="my-row-label">{t("Autoplay next episode", "Автозапуск следующей серии")}</span>
                      <span className="kadr-switch-state my-row-value">{onOff(prefs.autoplayNext)}</span>
                      <span className="kadr-switch" aria-hidden="true"><i /></span>
                    </button>
                    <button
                      type="button"
                      id="settingSkipIntro"
                      role="switch"
                      aria-checked={prefs.skipIntro}
                      aria-label={t("Skip intro", "Пропускать интро")}
                      data-row={settingRows.skipIntro}
                      className={"my-row my-row-action kadr-row kadr-switch-row" + (prefs.skipIntro ? " is-on" : "")}
                      onClick={() => updatePrefs({ skipIntro: !prefs.skipIntro })}
                    >
                      <span className="my-row-label">{t("Skip intro", "Пропускать интро")}</span>
                      <span className="kadr-switch-state my-row-value">{onOff(prefs.skipIntro)}</span>
                      <span className="kadr-switch" aria-hidden="true"><i /></span>
                    </button>
                    <button
                      type="button"
                      id="settingSpeed"
                      role="slider"
                      tabIndex={0}
                      aria-orientation="horizontal"
                      aria-valuemin={0}
                      aria-valuemax={2}
                      aria-valuenow={Math.max(0, ([1, 1.25, 1.5] as PlaybackSpeed[]).indexOf(prefs.playbackSpeed))}
                      aria-valuetext={speedLabel(prefs.playbackSpeed)}
                      aria-description={t("Arrow keys change the value", "Стрелки ← → меняют значение")}
                      data-row={settingRows.speed}
                      className="my-row my-row-action kadr-row kadr-choice-row"
                      aria-label={t("Default speed", "Скорость по умолчанию")}
                      onClick={() => {
                        if (sliderKeyActedRef.current) return;
                        cyclePlaybackSpeed();
                      }}
                      onKeyDown={(e) => {
                        // Enter/Space обрабатывает choiceSliderKey (не даём синтетическому клику продублировать шаг).
                        sliderKeyActedRef.current = e.key === "Enter" || e.key === " ";
                        choiceSliderKey(e, [1, 1.25, 1.5] as PlaybackSpeed[], prefs.playbackSpeed, (v) => updatePrefs({ playbackSpeed: v }));
                        window.setTimeout(() => { sliderKeyActedRef.current = false; }, 0);
                      }}
                    >
                      <span className="my-row-label">{t("Default speed", "Скорость по умолчанию")}</span>
                      <span className="kadr-choice" role="group" aria-label={t("Speed", "Скорость")}>
                        {([1, 1.25, 1.5] as PlaybackSpeed[]).map((s) => (
                          <span key={s} className={"kadr-choice-opt" + (prefs.playbackSpeed === s ? " is-on" : "")} aria-hidden="true">{speedLabel(s)}</span>
                        ))}
                      </span>
                      <span className="my-row-value kadr-choice-value">{speedLabel(prefs.playbackSpeed)}</span>
                    </button>
                    <button
                      type="button"
                      id="setting1"
                      role="switch"
                      aria-checked={subsEnabled}
                      aria-label={t("Subtitles", "Субтитры")}
                      data-row={settingRows.subtitles}
                      className={"my-row my-row-action kadr-row kadr-switch-row" + (subsEnabled ? " is-on" : "")}
                      onClick={toggleSubtitlesPreference}
                    >
                      <span className="my-row-label">{t("Subtitles", "Субтитры")}</span>
                      <span className="kadr-switch-state my-row-value">{onOff(subsEnabled)}</span>
                      <span className="kadr-switch" aria-hidden="true"><i /></span>
                    </button>
                  </div>
                  <div className="my-grp kadr-grp" role="group" aria-label={t("Captions", "Субтитры")}>
                    <div className="kadr-grp-title" aria-hidden="true">{t("Captions", "Субтитры")}</div>
                    <button
                      type="button"
                      id="settingSubSize"
                      role="slider"
                      tabIndex={0}
                      aria-orientation="horizontal"
                      aria-valuemin={0}
                      aria-valuemax={2}
                      aria-valuenow={Math.max(0, (["small", "medium", "large"] as SubtitleSize[]).indexOf(prefs.subtitleSize))}
                      aria-valuetext={sizeLabel(prefs.subtitleSize)}
                      aria-description={t("Arrow keys change the value", "Стрелки ← → меняют значение")}
                      data-row={settingRows.subtitleSize}
                      className="my-row my-row-action kadr-row kadr-choice-row"
                      aria-label={t("Caption size", "Размер субтитров")}
                      onClick={() => {
                        if (sliderKeyActedRef.current) return;
                        cycleSubtitleSize();
                      }}
                      onKeyDown={(e) => {
                        sliderKeyActedRef.current = e.key === "Enter" || e.key === " ";
                        choiceSliderKey(e, ["small", "medium", "large"] as SubtitleSize[], prefs.subtitleSize, (v) => updatePrefs({ subtitleSize: v }));
                        window.setTimeout(() => { sliderKeyActedRef.current = false; }, 0);
                      }}
                    >
                      <span className="my-row-label">{t("Caption size", "Размер субтитров")}</span>
                      <span className="kadr-choice" role="group" aria-label={t("Size", "Размер")}>
                        {(["small", "medium", "large"] as SubtitleSize[]).map((s) => (
                          <span key={s} className={"kadr-choice-opt" + (prefs.subtitleSize === s ? " is-on" : "")} aria-hidden="true">{s === "small" ? "S" : s === "medium" ? "M" : "L"}</span>
                        ))}
                      </span>
                      <span className="my-row-value kadr-choice-value">{sizeLabel(prefs.subtitleSize)}</span>
                    </button>
                    <button
                      type="button"
                      id="settingSubBg"
                      role="slider"
                      tabIndex={0}
                      aria-orientation="horizontal"
                      aria-valuemin={0}
                      aria-valuemax={2}
                      aria-valuenow={Math.max(0, (["none", "translucent", "solid"] as SubtitleBackground[]).indexOf(prefs.subtitleBackground))}
                      aria-valuetext={bgLabel(prefs.subtitleBackground)}
                      aria-description={t("Arrow keys change the value", "Стрелки ← → меняют значение")}
                      data-row={settingRows.subtitleBg}
                      className="my-row my-row-action kadr-row kadr-choice-row"
                      aria-label={t("Caption background", "Фон субтитров")}
                      onClick={() => {
                        if (sliderKeyActedRef.current) return;
                        cycleSubtitleBackground();
                      }}
                      onKeyDown={(e) => {
                        sliderKeyActedRef.current = e.key === "Enter" || e.key === " ";
                        choiceSliderKey(e, ["none", "translucent", "solid"] as SubtitleBackground[], prefs.subtitleBackground, (v) => updatePrefs({ subtitleBackground: v }));
                        window.setTimeout(() => { sliderKeyActedRef.current = false; }, 0);
                      }}
                    >
                      <span className="my-row-label">{t("Caption background", "Фон субтитров")}</span>
                      <span className="kadr-choice" role="group" aria-label={t("Background", "Фон")}>
                        {(["none", "translucent", "solid"] as SubtitleBackground[]).map((b) => (
                          <span key={b} className={"kadr-choice-opt kadr-choice-swatch" + (prefs.subtitleBackground === b ? " is-on" : "")} data-bg={b} aria-hidden="true" />
                        ))}
                      </span>
                      <span className="my-row-value kadr-choice-value">{bgLabel(prefs.subtitleBackground)}</span>
                    </button>
                    <p className="kadr-caption-preview" aria-hidden="true">
                      <span>{t("Example: the film begins", "Пример: сеанс начинается")}</span>
                    </p>
                    <p className="my-hint">
                      {t("Captions and their style are applied in the player.", "Размер и фон субтитров применяются в плеере.")}
                    </p>
                  </div>
                  {settingsError && <p className="scan-error" role="alert">{settingsError}</p>}
                  <div className="my-grp kadr-grp" role="group" aria-label={t("Library", "Библиотека")}>
                    <div className="kadr-grp-title" aria-hidden="true">{t("Library", "Библиотека")}</div>
                    <div className="my-row my-row-stack kadr-lib-head">
                      <span className="my-row-label">
                        {androidHost ? t("Videos on the phone", "Видео на телефоне") : t("Add a folder", "Добавить папку")}
                      </span>
                      <span className="kadr-lib-count">
                        {libraryFiles > 0
                          ? `${libraryFiles} ${ru ? pluralRu(libraryFiles, "файл", "файла", "файлов") : libraryFiles === 1 ? "file" : "files"}`
                          : t("no video files yet", "видеофайлов пока нет")}
                      </span>
                    </div>
                    {androidHost ? (
                      <>
                        <div className="kadr-scan-actions">
                          <button
                            type="button"
                            id="settingAddFolder"
                            data-row={settingRows.addFolder}
                            className="kadr-btn kadr-btn-primary"
                            onClick={() => void androidRescan()}
                            disabled={scanBusy}
                          >
                            <FolderOpen size={15} aria-hidden="true" />
                            {scanBusy ? t("Searching…", "Ищем…") : t("Find videos on the phone", "Найти видео на телефоне")}
                          </button>
                        </div>
                        <p className="my-hint">
                          {t(
                            "KADR finds videos in Movies, Download, DCIM and other folders on this phone by itself. Files are read in place and never moved.",
                            "KADR сам находит видео в папках «Фильмы», «Загрузки», DCIM и других на телефоне. Файлы читаются на месте и не перемещаются.",
                          )}
                        </p>
                      </>
                    ) : demo ? (
                      <p className="my-hint">
                        {t(
                          "Demo mode keeps everything in memory: scanning real folders is off.",
                          "Демо-режим работает только в памяти: сканирование реальных папок недоступно.",
                        )}
                      </p>
                    ) : (
                      <>
                        <div className="scan-form my-scan kadr-scan">
                          <input
                            id="setting3"
                            data-row={settingRows.folder}
                            value={folder}
                            onChange={(e) => { setFolder(e.target.value); setScanError(""); setDataMessage(""); }}
                            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (!scanBusy) void scanFolder(); } }}
                            placeholder={t("D:\\Movies", "D:\\Фильмы")}
                            aria-label={t("Folder path", "Путь к папке")}
                          />
                          <div className="kadr-scan-actions">
                            <button
                              type="button"
                              id="settingAddFolder"
                              data-row={settingRows.addFolder}
                              className="kadr-btn kadr-btn-primary"
                              onClick={() => void scanFolder()}
                              disabled={scanBusy}
                            >
                              <FolderOpen size={15} aria-hidden="true" />
                              {scanBusy ? t("Scanning…", "Сканируем…") : t("Add folder", "Добавить папку")}
                            </button>
                            <button
                              type="button"
                              id="setting4"
                              data-row={settingRows.scan}
                              className="kadr-btn kadr-btn-ghost"
                              onClick={() => void scanFolder()}
                              disabled={scanBusy}
                            >
                              {t("Rescan", "Сканировать")}
                            </button>
                          </div>
                        </div>
                        <p className="my-hint">
                          {t(
                            "Point to a folder with movies or series and press “Scan”. Files are read in place and never moved.",
                            "Укажите папку с фильмами или сериалами и нажмите «Сканировать». Файлы читаются на месте и не перемещаются.",
                          )}
                        </p>
                      </>
                    )}
                    {scanError && <p className="scan-error" role="alert">{scanError}</p>}
                    {scanMessage && <p className="scan-ok" role="status">{scanMessage}</p>}
                    <p className="my-hint kadr-tmdb-note">
                      {t(
                        "Descriptions, posters and the TMDB catalog are loaded from the internet: requests go to TMDB. Playback, favorites and positions stay local.",
                        "Описания, постеры и каталог TMDB подгружаются из интернета: запросы к TMDB идут в сеть. Воспроизведение, избранное и позиции остаются локальными.",
                      )}
                    </p>
                    {metadataStatus && metadataStatus.available === false && (
                      <p className="my-hint my-hint-warn metadata-note">
                        {metadataStatus.reason === "missing_credential"
                          ? t(
                              "TMDB metadata is off: no API key is configured, so posters and descriptions stay empty.",
                              "Метаданные TMDB выключены: не задан ключ API — постеры и описания останутся пустыми.",
                            )
                          : metadataStatus.reason === "invalid_credential"
                            ? t(
                                "TMDB metadata is off: the API key was rejected.",
                                "Метаданные TMDB выключены: ключ API отклонён.",
                              )
                            : t(
                                "TMDB metadata is unavailable right now. Local files still work.",
                                "Метаданные TMDB сейчас недоступны. Локальные файлы работают.",
                              )}
                        {metadataStatus.reason === "missing_credential" && (
                          <span className="my-hint-sub">{t("Set TMDB_API_KEY on the server and restart.", "Задайте TMDB_API_KEY на сервере и перезапустите.")}</span>
                        )}
                      </p>
                    )}
                  </div>
                  <div className="my-grp kadr-grp kadr-data" role="group" aria-label={t("Data", "Данные")}>
                    <div className="kadr-grp-title" aria-hidden="true">{t("Data", "Данные")}</div>
                    <div className="kadr-data-lede kadr-data-trust">
                      <HardDrive size={16} aria-hidden="true" />
                      <p>
                        {t(
                          "Stored only on this computer: favorites, history, watch positions, settings. Your movie folder is not copied or changed.",
                          "Хранится только на этом компьютере: избранное, история, позиции просмотра, настройки. Папка с фильмами не копируется и не изменяется.",
                        )}
                      </p>
                    </div>
                    <p className="kadr-data-lede">
                      <Globe size={15} aria-hidden="true" />
                      <span>
                        {t(
                          "We do not collect analytics and never send your files anywhere. TMDB descriptions and posters are fetched from the internet.",
                          "Мы не собираем аналитику и не отправляем ваши файлы никуда. Описания и постеры TMDB загружаются из сети.",
                        )}
                      </span>
                    </p>
                    <div className="kadr-data-actions">
                      <button
                        type="button"
                        id="settingExport"
                        data-row={settingRows.exportData}
                        className="kadr-btn kadr-btn-ghost"
                        onClick={() => void exportData()}
                        disabled={dataBusy}
                      >
                        <Download size={15} aria-hidden="true" />
                        {t("Export data", "Экспортировать данные")}
                      </button>
                      <button
                        type="button"
                        id="settingImport"
                        data-row={settingRows.importData}
                        className="kadr-btn kadr-btn-ghost"
                        onClick={() => importRef.current?.click()}
                        disabled={dataBusy}
                      >
                        <Upload size={15} aria-hidden="true" />
                        {t("Import", "Импортировать")}
                      </button>
                      <input
                        ref={importRef}
                        type="file"
                        accept="application/json,.json"
                        className="kadr-file-input"
                        tabIndex={-1}
                        aria-hidden="true"
                        aria-label={t("Import data from a JSON file", "Импортировать данные из JSON-файла")}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) void importData(file);
                        }}
                      />
                    </div>
                    <p className="my-hint">
                      {t(
                        "The export is a JSON backup of favorites, history, positions and settings. Importing replaces the current lists with the backup.",
                        "Экспорт — JSON-копия избранного, истории, позиций и настроек. Импорт заменяет текущие списки данными из копии.",
                      )}
                    </p>
                    {dataError && <p className="kadr-data-msg is-error" role="alert">{dataError}</p>}
                    {dataMessage && (
                      <p
                        ref={(node) => {
                          if (node && dataTone === "ok" && node.dataset.focused !== dataMessage) {
                            node.dataset.focused = dataMessage;
                            node.focus({ preventScroll: false });
                          }
                        }}
                        className={"kadr-data-msg is-" + dataTone}
                        role="status"
                        tabIndex={-1}
                      >
                        {dataMessage}
                      </p>
                    )}
                    <div className="kadr-danger-zone">
                      {confirmReset ? (
                        <div className="kadr-confirm" role="alertdialog" aria-modal="false" aria-labelledby="kadr-confirm-title" aria-describedby="kadr-confirm-desc">
                          <div id="kadr-confirm-title" className="kadr-confirm-title">
                            {t("Reset watch progress?", "Сбросить прогресс просмотра?")}
                          </div>
                          <p id="kadr-confirm-desc" className="kadr-confirm-text">
                            {t(
                              "All watch positions and watch history will be deleted. Favorites and settings stay. This cannot be undone.",
                              "Все позиции и история просмотров будут удалены. Избранное и настройки останутся. Это действие нельзя отменить.",
                            )}
                          </p>
                          <div className="kadr-confirm-actions">
                            <button
                              type="button"
                              className="kadr-btn kadr-btn-danger-solid"
                              disabled={dataBusy}
                              onClick={() => void resetProgress()}
                            >
                              {dataBusy ? t("Resetting…", "Сбрасываем…") : t("Yes, reset progress", "Да, сбросить прогресс")}
                            </button>
                            <button
                              type="button"
                              className="kadr-btn kadr-btn-ghost"
                              disabled={dataBusy}
                              onClick={() => {
                                setConfirmReset(null);
                                window.setTimeout(() => document.getElementById("settingReset")?.focus({ preventScroll: true }), 0);
                              }}
                            >
                              {t("Cancel", "Отмена")}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          id="settingReset"
                          data-row={settingRows.resetData}
                          className="kadr-btn kadr-btn-danger"
                          onClick={() => {
                            setDataError("");
                            setDataMessage("");
                            setConfirmReset("progress");
                            window.setTimeout(() => boardRef.current?.querySelector<HTMLElement>(".kadr-btn-danger-solid")?.focus({ preventScroll: true }), 0);
                          }}
                        >
                          <RotateCcw size={15} aria-hidden="true" />
                          {t("Reset watch progress", "Сбросить прогресс просмотра")}
                        </button>
                      )}
                    </div>
                  </div>
                  {/* KADR · детский режим (task-45): переключатель «Только детское» + PIN родителя. */}
                  <KidsSettingsSection
                    t={t}
                    kidsOn={kidsActive}
                    hasPin={Boolean(kidsState.pinHash)}
                    onToggle={toggleKids}
                    onChangePin={changeKidsPin}
                  />
                  {/* KADR · task-65 (F6): локальные напоминания о новых сериях (по умолчанию выключены). */}
                  <div className="my-grp kadr-grp" role="group" aria-label={t("Reminders", "Напоминания")}>
                    <div className="kadr-grp-title" aria-hidden="true">{t("Reminders", "Напоминания")}</div>
                    <button
                      type="button"
                      id="settingCalendarReminders"
                      role="switch"
                      aria-checked={prefs.calendarReminders === true}
                      aria-label={t("New episode reminders", "Напоминать о новых сериях")}
                      data-row={settingRows.calendarReminders}
                      className={"my-row my-row-action kadr-row kadr-switch-row" + (prefs.calendarReminders ? " is-on" : "")}
                      onClick={() => toggleCalendarReminders(!prefs.calendarReminders)}
                    >
                      <span className="my-row-label">{t("New episode reminders", "Напоминать о новых сериях")}</span>
                      <span className="kadr-switch-state my-row-value">{onOff(prefs.calendarReminders)}</span>
                      <span className="kadr-switch" aria-hidden="true"><i /></span>
                    </button>
                    <p className="my-row-hint" style={{ margin: "6px 2px 0", fontSize: 12, opacity: 0.65 }}>
                      {t("Local only: a toast while KADR is open, on the episode's air date. No push notifications.", "Только локально: тост, пока KADR открыт, в день выхода серии. Без push-уведомлений.")}
                    </p>
                  </div>
                  <div className="my-about">
                    <div className="my-about-line">
                      <span>{t("KADR — private cinema", "KADR — частный кинотеатр")}</span>
                      <span>{demo ? t("demo catalog", "демо-каталог") : t("stored on this computer", "на этом компьютере")}</span>
                    </div>
                    <div className="sheet-credit">{tmdbCredit}</div>
                  </div>
                </div>
                )}
              </aside>
            </div>
          )}
          {kidsNotice && (
            <div className="kids-toast" role="status" aria-live="polite" aria-atomic="true">
              {kidsNotice}
            </div>
          )}
          {calendarToast && !kidsActive && (
            <CalendarToast
              toast={calendarToast}
              ru={ru}
              onOpen={() => {
                const pending = calendarToast;
                setCalendarToast(null);
                openCalendarTitle(pending.item);
              }}
              onDismiss={() => setCalendarToast(null)}
            />
          )}
        </>
      )}
      {tvCast.layerOpen && (
        <TvCastLayer
          ru={ru}
          androidHost={androidHost}
          loaded={tvCast.loaded}
          enabled={tvCast.enabled}
          receivers={tvCast.receivers}
          activeReceiver={tvCast.activeReceiver}
          linked={tvCast.linked}
          armed={tvCast.armed}
          cloud={tvCast.cloud}
          onToggleCloud={tvCast.setCloudMode}
          canPickEpisodes={canPickEpisodes}
          externalError={castExternalError}
          onClose={tvCast.closeLayer}
          onRefresh={() => void tvCast.refresh()}
          onSelect={tvCast.select}
          onClaimCode={tvCast.claimByCode}
          onCastCurrent={castCurrentToTv}
          onCommand={tvCast.command}
          onClearPending={tvCast.clearPending}
          onRequest={(kind) => {
            if (!["next", "prev", "episode", "episodes"].includes(kind)) return false;
            if (!canPickEpisodes) return false;
            tvCast.closeLayer();
            setParamsOpen(false);
            setSubsMenuOpen(false);
            setTranscriptOpen(false);
            setStatsOpen(false);
            setBmOpen(false);
            setSourcesOpen(false);
            setEpisodesOpen(true);
            return true;
          }}
          onRelease={tvCast.release}
          onForget={tvCast.forget}
          onStop={tvCast.stop}
          onOpenEpisodes={() => {
            if (!canPickEpisodes) return;
            tvCast.closeLayer();
            setParamsOpen(false);
            setSubsMenuOpen(false);
            setTranscriptOpen(false);
            setStatsOpen(false);
            setBmOpen(false);
            setSourcesOpen(false);
            setEpisodesOpen(true);
          }}
          onOpenSources={() => {
            tvCast.closeLayer();
            setParamsOpen(false);
            setSubsMenuOpen(false);
            setTranscriptOpen(false);
            setStatsOpen(false);
            setBmOpen(false);
            setEpisodesOpen(false);
            setSourcesOpen(true);
          }}
        />
      )}
      {tvCast.armed && tvCast.linked && !tvCast.layerOpen && (
        <button
          type="button"
          id="tvCastFab"
          className={"tv-cast-fab" + (tvCast.activeReceiver && !tvCast.activeReceiver.online ? " is-bad" : "")}
          onClick={() => tvCast.openLayer()}
          aria-label={t("Open TV remote", "Открыть пульт ТВ")}
          title={t("Open TV remote", "Открыть пульт ТВ")}
        >
          <span className="tv-cast-fab-dot" aria-hidden="true" />
          <Tv size={17} />
          <span>{t("On TV", "На ТВ")}</span>
          <span className="tv-cast-fab-sub">
            {tvCast.activeReceiver?.pending_request
              ? t("needs your pick", "нужен выбор")
              : castStatusLabel(tvCast.activeReceiver?.state?.status, ru)}
          </span>
        </button>
      )}

      {kidsActive && kidsBlockedRoute && (
        <KidsModeBlocked t={t} onBack={kidsToCatalogue} onAskParent={askParentToExit} />
      )}
      {kidsPrompt && (
        <KidsPinDialog
          key={`${kidsPrompt.mode}:${kidsPrompt.reason ?? "default"}`}
          mode={kidsPrompt.mode}
          reason={kidsPrompt.reason}
          t={t}
          ru={ru}
          pinHash={kidsState.pinHash}
          salt={kidsState.salt}
          onCancel={() => {
            // P3-фикс: отмена PIN-гейта настроек (Esc/крестик/подложка/«Отмена») закрывает шит, а не оставляет его под гейтом.
            const wasSettingsGate = kidsPrompt.reason === "settings";
            setKidsPrompt(null);
            if (wasSettingsGate && stackRef.current.includes("settingsSheet")) back();
          }}
          onVerified={() => {
            const next = kidsPrompt.onVerified;
            if (!next) {
              setKidsPrompt(null);
              return;
            }
            next();
          }}
          onPinSet={handlePinSet}
        />
      )}
      {playing && selected && (
        <section
          ref={playerRef}
          className={"player " + (visible ? "" : "osd-hidden")}
          onPointerDown={(e) => {
            onSurfacePointerDown(e);
          }}
          onPointerMove={(e) => {
            if (e.pointerType !== "mouse") onSurfacePointerMove(e);
          }}
          onPointerUp={(e) => {
            if (e.pointerType !== "mouse") finishGesture(e, false);
          }}
          onPointerCancel={(e) => {
            if (e.pointerType !== "mouse") finishGesture(e, true);
          }}
          onClick={() => {
            if (performance.now() < suppressClickRef.current) return;
            // A click on the video surface only shows/hides the OSD (never pauses).
            // Pause stays on the play button, Space, or double-click/ESC-free keys.
            surfaceTapRef.current = "";
            toggleOsdFromSurface();
          }}
          onDoubleClick={() => {
            // Touch double-tap is handled by the gesture code above; never let it also toggle fullscreen.
            if (performance.now() < suppressClickRef.current) return;
            if (paused || end) toggle();
            else if (!document.fullscreenElement) enterFullscreen(videoRef.current, playerRef.current || document.documentElement);
          }}
        >
          {(onlineStream || activeSource) && (
            <video
              key={onlineStream ? onlineStream.id + (onlineStream.hls ? ":hls" : "") : activeSource!.id}
              ref={videoRef}
              className="player-video"
              style={brightness < 0.999 ? { filter: `brightness(${brightness})` } : undefined}
              src={onlineStream ? (onlineStream.hls ? undefined : onlineStream.url) : `/api/play/${encodeURIComponent(activeSource!.id)}`}
              muted={muted}
              playsInline
              preload="auto"
              onVolumeChange={(e) => {
                const v = e.currentTarget.volume;
                if (Number.isFinite(v)) setVolume(Math.min(1, Math.max(0, v)));
                mute(e.currentTarget.muted);
              }}
              onLoadedMetadata={(e) => {
                const video = e.currentTarget;
                const total = Number.isFinite(video.duration) ? video.duration : 0;
                // Apply the React default volume (70%) to the element so state and <video> agree on first play.
                try {
                  if (Math.abs(video.volume - volumeRef.current) > 0.001) video.volume = volumeRef.current;
                  video.muted = mutedRef.current;
                } catch {}
                setVideoDuration(total);
                setVideoReady(true);
                const start = !onlineStream && auto && resumeAt > 0 && resumeAt < total - 0.5 ? resumeAt : 0;
                if (start > 0) video.currentTime = start;
                setVideoTime(start);
              }}
              onCanPlay={(e) => {
                if (!playbackError && !paused) {
                  void e.currentTarget.play().catch((error) => {
                    // AbortError is expected when a resume seek or a second play() interrupts the first one.
                    const nm = (error as { name?: string })?.name;
                    if (nm === "AbortError") return;
                    // task-53: для HLS до готовности MSE движок может отклонить play() с NotSupportedError — это не ошибка, hls.js сам запустит воспроизведение.
                    if (onlineStream?.hls && nm === "NotSupportedError") return;
                    setPlaybackError(localizeError(error, ru, "playback"));
                    pause(true);
                  });
                }
              }}
              onDurationChange={(e) => {
                // task-53: длительность HLS известна после MANIFEST_PARSED/LEVEL_LOADED — показываем её в OSD, пока hls.js её не отдал через video.
                if (onlineStream?.hls) {
                  const d = e.currentTarget.duration;
                  if (Number.isFinite(d) && d > 0) setVideoDuration(d);
                }
              }}
              onTimeUpdate={(e) => {
                const now = e.currentTarget.currentTime;
                setVideoTime(now);
                if (!playingStreamRef.current && Math.abs(now - (historyRef.current[id] ?? 0)) >= 1) {
                  record((old) => old.map((n, i) => (i === id ? now : n)));
                }
              }}
              onPlay={() => pause(false)}
              onPause={(e) => {
                if (!e.currentTarget.ended) pause(true);
              }}
              onEnded={(e) => {
                pause(true);
                osd(true);
                const total = e.currentTarget.duration || duration;
                setVideoTime(total);
                if (onlineStream) return;
                persistProgress(total, total, { force: true });
                // Autoplay next episode: only when the preference is on and there is a next playable row.
                if (autoNextRef.current && !demo && !onlineStream) {
                  const next = nextPlayableIndex(source);
                  if (next >= 0) {
                    nextIndexRef.current = next;
                    setNextCountdown({ index: next, seconds: 5, running: true });
                    setCreditsDone(true);
                    wake((p) => p + 1);
                  }
                }
              }}
              onError={(e) => {
                const code = e.currentTarget.error?.code;
                if (onlineStream?.hls) return; // task-53: фатальные ошибки HLS приходят из Hls.Events.ERROR (recover/recoverMediaError/failover)
                if (onlineStream) {
                  // Онлайн-поток: не подменяем ошибку формулировкой про локальный файл на диске.
                  setPlaybackError(
                    code === 4
                      ? t(
                          "The browser cannot play this online stream. Choose another MP4/WebM candidate or a local file.",
                          "Браузер не может воспроизвести этот онлайн-поток. Выберите другого кандидата MP4/WebM или локальный файл.",
                        )
                      : t(
                          "Could not load the online stream. The source may be unavailable or blocked (CORS). Try another candidate or a local file.",
                          "Не удалось загрузить онлайн-поток. Источник может быть недоступен или заблокирован (CORS). Попробуйте другого кандидата или локальный файл.",
                        ),
                  );
                  setVideoReady(false);
                  pause(true);
                  return;
                }
                setPlaybackError(
                  code === 1
                    ? t(
                        "Playback was interrupted. Try again.",
                        "Воспроизведение было прервано. Попробуйте ещё раз.",
                      )
                    : code === 2
                    ? t(
                        "Could not load the video file. Check that it still exists on disk and the drive is connected.",
                        "Не удалось загрузить видеофайл. Проверьте, что он существует на диске и диск подключён.",
                      )
                    : code === 4
                      ? t(
                          "The browser cannot play this file format. MP4 (H.264/AAC) and WebM work best; MKV and AVI support depends on the browser.",
                          "Браузер не может воспроизвести этот формат. Лучше всего работают MP4 (H.264/AAC) и WebM; поддержка MKV и AVI зависит от браузера.",
                        )
                      : t(
                          "The browser cannot decode this file. MP4 (H.264/AAC) and WebM work best; MKV and AVI support depends on the browser.",
                          "Браузер не может декодировать этот файл. Лучше всего работают MP4 (H.264/AAC) и WebM; поддержка MKV и AVI зависит от браузера.",
                        ),
                );
                setVideoReady(false);
                pause(true);
              }}
            >
              {subtitleTracks.map((track, index) => (
                <track
                  key={track.id}
                  kind={trackKind(track)}
                  src={`/api/play/${encodeURIComponent(activeSource.id)}/subtitles/${encodeURIComponent(track.id)}`}
                  srcLang={(track.language || "und").toLowerCase()}
                  label={track.label || track.language || `Subtitle ${index + 1}`}
                  default={subs === index + 1}
                />
              ))}
            </video>
          )}
          {/* task-69: own cue overlay (honours the ±ms sync offset; styled by html[data-subtitle-*]).
              Its text is written imperatively from the rAF loop; the element stays mounted. */}
          <div
            className={
              "kadr-subs-layer" +
              (activeSubTrackId && subCuesTrackId === activeSubTrackId && subCues.length > 0 ? " is-ready" : "")
            }
            aria-hidden="true"
            data-testid="kadr-subtitle-overlay"
            data-offset-ms={subtitleOffsetMs}
          >
            <div className="kadr-subs-text" ref={subOverlayRef} />
          </div>
          {playbackError && (
            <div className="player-error" role="alert" aria-live="assertive">
              <b>{t("Playback failed", "Не удалось воспроизвести")}</b>
              <p>{playbackError}</p>
            </div>
          )}
          {!videoReady && !playbackError && (
            <div className="player-loading" role="status" aria-live="polite">{t("Opening video…", "Открываем видео…")}</div>
          )}
          {/* task-70: chapter title while scrubbing / jumping between chapters (top-left, does not use the centre HUD region). */}
          {chapterHud ? (
            <div className="pe-chapter-hud" role="status" aria-live="polite" aria-atomic="true">
              <span>{chapterHud}</span>
            </div>
          ) : null}
          {/* Player extras HUD (task-67/68): one polite live region for speed, seek/volume/brightness/subtitle feedback. */}
          <div className="pe-hud-live" role="status" aria-live="polite" aria-atomic="true">
            {speedHud ? (
              <div className="pe-hud" key={`speed-${speedHud.id}`}>
                <Gauge aria-hidden="true" />
                <span>{speedHud.text}</span>
                {speedHud.sub ? <span className="pe-hud-sub">{speedHud.sub}</span> : null}
              </div>
            ) : gestureHud ? (
              <div className="pe-hud" key={`gesture-${gestureHud.id}`}>
                {gestureHud.kind === "volume" ? <Volume2 aria-hidden="true" /> : gestureHud.kind === "brightness" ? <Sun aria-hidden="true" /> : gestureHud.text.startsWith("−") ? <Rewind aria-hidden="true" /> : <FastForward aria-hidden="true" />}
                <span>{gestureHud.text}</span>
                {gestureHud.sub ? <span className="pe-hud-sub">{gestureHud.sub}</span> : null}
              </div>
            ) : null}
          </div>
          <div className="player-chrome my-osd">
            <div className="player-top my-osd-top" onClick={(e) => e.stopPropagation()}>
              <button className="player-back my-osd-icon" data-row={0} id="playerBack" aria-label={t("Back", "Назад")} aria-keyshortcuts="Escape" title={t("Back (Esc)", "Назад (Esc)")} onClick={back}>
                <ArrowLeft />
              </button>
              <div className="player-title-top">
                <span className="my-osd-name">{name(id)}</span>
                {(sourceEpisodeLabel || onlineEpisodeLabel || selected[10]) && (
                  <span className="my-osd-sub">{sourceEpisodeLabel || onlineEpisodeLabel || selected[10]}</span>
                )}
              </div>
              <div className="player-badge">
                {(onlineStream ? [onlineStream.hls ? t("Online stream · HLS", "Онлайн-поток · HLS") : t("Online stream", "Онлайн-поток")] : [activeSource?.quality !== "unknown" ? activeSource?.quality : "", sourceEpisodeLabel ? "" : t("Local file", "Локальный файл")])
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </div>

            <div className="player-center my-osd-center" onClick={(e) => e.stopPropagation()}>
              <button className="player-skip my-osd-skip" data-row={1} aria-label={t("Back 10 seconds", "Назад на 10 секунд")} aria-keyshortcuts="J" title={t("Back 10 seconds (J)", "Назад на 10 секунд (J)")} onClick={() => seek(pos - 10)}>
                <RotateCcw />
                <span>10</span>
              </button>
              <button className="player-play my-osd-play" data-row={1} id="pause" aria-label={t("Play / Pause", "Пуск / Пауза")} aria-keyshortcuts="K Space" title={t("Play / Pause (K, Space)", "Пуск / Пауза (K, пробел)")} onClick={toggle}>
                {paused || end ? <Play /> : <Pause className="player-pause-icon" />}
              </button>
              <button className="player-skip my-osd-skip" data-row={1} aria-label={t("Forward 10 seconds", "Вперёд на 10 секунд")} aria-keyshortcuts="L" title={t("Forward 10 seconds (L)", "Вперёд на 10 секунд (L)")} onClick={() => seek(pos + 10)}>
                <RotateCw />
                <span>10</span>
              </button>
            </div>

            <div className="player-bottom my-osd-bottom" onClick={(e) => e.stopPropagation()}>
              {/* v10: «Для гиков» (A–B, закладки, статистика) переехали в шит
                  «Параметры» — OSD держит только транспорт, громкость и 4 иконки. */}
              <div className="player-seek my-seek pe-seek">
                <span className="my-seek-time">{time(pos)}</span>
                <button
                  ref={seekTrackRef}
                  type="button"
                  className="seek-track my-seek-track pe-seek-track"
                  aria-label={timeline.chapters.length ? t(`Seek · ${timeline.chapters.length} chapters (Ctrl+←/→)`, `Перемотка · глав: ${timeline.chapters.length} (Ctrl+←/→)`) : t("Seek", "Перемотка")}
                  aria-keyshortcuts="Control+ArrowLeft Control+ArrowRight Home End"
                  title={t("Seek — chapters ▲ · Ctrl+←/→ previous/next chapter", "Перемотка — метки глав ▲ · Ctrl+←/→ предыдущая/следующая глава")}
                  data-row={2}
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    seek(Math.round(((e.clientX - r.left) / r.width) * duration));
                  }}
                >
                  <span className="pe-buffer-layer" aria-hidden="true">
                    {duration > 0
                      ? (() => {
                          const total = duration;
                          const buf = buffered
                            .filter((b) => b.end > pos)
                            .map((b) => ({ start: Math.max(pos, b.start), end: Math.min(total, b.end) }))
                            .filter((b) => b.end > b.start);
                          return buf.map((b, i) => (
                            <i key={i} className="pe-buffer-seg" style={{ left: `${(b.start / total) * 100}%`, width: `${Math.max(0.15, ((b.end - b.start) / total) * 100)}%` }} />
                          ));
                        })()
                      : null}
                  </span>
                  <div className="seek-rail my-seek-rail">
                    {/* Motion 2026: прогресс — через transform: scaleX (composited), не через width (layout на каждом timeupdate) */}
                    <div className="seek-fill my-seek-fill" style={{ transform: `scaleX(${duration ? Math.min(1, Math.max(0, pos / duration)) : 0})` }} />
                    <SeekMarks chapters={timeline.chapters} duration={duration} />
                    {/* Ручка вынесена из масштабируемой полосы и остаётся круглой */}
                    <span className="my-seek-knob" style={{ left: `${duration ? Math.min(100, Math.max(0, (pos / duration) * 100)) : 0}%` }} aria-hidden="true" />
                    {/* task-71: A–B band + flags and bookmark markers on the timeline (percent of duration) */}
                    {duration > 0 && abA != null && (
                      <span className="kadr-ab-flag is-a" data-ab-flag="a" style={{ left: `${Math.min(100, Math.max(0, (abA / 1000 / duration) * 100))}%` }} aria-hidden="true">A</span>
                    )}
                    {duration > 0 && abB != null && (
                      <span className="kadr-ab-flag is-b" data-ab-flag="b" style={{ left: `${Math.min(100, Math.max(0, (abB / 1000 / duration) * 100))}%` }} aria-hidden="true">B</span>
                    )}
                    {duration > 0 && abA != null && abB != null && abB > abA && (
                      <span
                        className="kadr-ab-zone"
                        data-ab-zone="true"
                        data-ab-start={abA}
                        data-ab-end={abB}
                        style={{ left: `${Math.min(100, Math.max(0, (abA / 1000 / duration) * 100))}%`, width: `${Math.min(100, Math.max(0, ((abB - abA) / 1000 / duration) * 100))}%` }}
                        aria-hidden="true"
                      />
                    )}
                    {duration > 0 && visibleBookmarks.filter((b) => b.time_ms / 1000 <= duration).map((bm) => {
                      const pct = Math.min(100, Math.max(0, (bm.time_ms / 1000 / duration) * 100));
                      const near = Math.abs(bm.time_ms - pos * 1000) <= 1500;
                      return (
                        <span
                          key={bm.id}
                          role="button"
                          tabIndex={0}
                          className={"kadr-seek-mark" + (near ? " is-near" : "")}
                          style={{ left: `${pct}%` }}
                          data-bookmark-id={bm.id}
                          data-bookmark-ms={bm.time_ms}
                          title={t(`Bookmark ${formatHookClock(bm.time_ms)}${bm.note ? " — " + bm.note : ""} · click to jump`, `Закладка ${formatHookClock(bm.time_ms)}${bm.note ? " — " + bm.note : ""} · клик — перейти`)}
                          aria-label={t(`Jump to bookmark ${formatHookClock(bm.time_ms)}`, `Перейти к закладке ${formatHookClock(bm.time_ms)}`)}
                          onClick={(e) => {
                            e.stopPropagation();
                            seek(bm.time_ms / 1000);
                            keepOsdAlive();
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              e.stopPropagation();
                              seek(bm.time_ms / 1000);
                              keepOsdAlive();
                            }
                          }}
                        />
                      );
                    })}
                  </div>
                </button>
                <span className="my-seek-time">{time(duration)}</span>
                {timeline.chapters.length > 0 && duration > 0 && (
                  <span className="pe-chapter-strip" aria-hidden="true">
                    {timeline.chapters
                      .filter((ch) => ch.start_ms < duration * 1000)
                      .map((ch) => (
                        <i key={ch.start_ms} className="pe-chapter-tick" style={{ left: `${(ch.start_ms / (duration * 1000)) * 100}%` }}>
                          {ch.title}
                        </i>
                      ))}
                  </span>
                )}
                <SeekPreviewLayer
                  trackRef={seekTrackRef}
                  duration={duration}
                  pos={pos}
                  chapters={timeline.chapters}
                  trickplay={timeline.trickplay}
                  buffered={buffered}
                />
              </div>

              {/* Polish · «Пропустить интро» (task-16б): отдельная строка над панелью действий, не перекрывает центр-кнопки. */}
              {(activeSkipVisible || heuristicIntroTarget !== null || skipNotice !== "" || segmentNotice !== "") && (
                <div className="polish-osd-row pe-skip-row" onClick={(e) => e.stopPropagation()}>
                  {activeSkipVisible && activeSkip ? (
                    <button
                      type="button"
                      id={activeSkip.kind === "intro" ? "skipIntro" : activeSkip.kind === "recap" ? "skipRecap" : "skipPreview"}
                      className="polish-skip-intro pe-skip-segment"
                      data-segment={activeSkip.kind}
                      data-row={3}
                      aria-label={t(`${activeSkip.label} — go to ${Math.floor(activeSkipSeconds / 60)}:${String(activeSkipSeconds % 60).padStart(2, "0")}`, `${activeSkip.label} — перейти к ${Math.floor(activeSkipSeconds / 60)}:${String(activeSkipSeconds % 60).padStart(2, "0")}`)}
                      aria-description={
                        activeSkip.kind === "intro"
                          ? t("Skips the marked intro segment. The choice is remembered for this episode.", "Пропускает размеченный сегмент интро. Выбор запоминается для этой серии.")
                          : t("Skips the marked segment of this episode.", "Пропускает размеченный сегмент этой серии.")
                      }
                      onClick={skipSegment}
                    >
                      <span>{activeSkip.label}</span>
                      <kbd aria-hidden="true">{Math.floor(activeSkipSeconds / 60)}:{String(activeSkipSeconds % 60).padStart(2, "0")}</kbd>
                    </button>
                  ) : heuristicIntroTarget !== null ? (
                    <button
                      type="button"
                      id="skipIntro"
                      className="polish-skip-intro"
                      data-row={3}
                      aria-label={t(
                        `Skip intro — go to ${Math.floor(introSeconds / 60)}:${String(introSeconds % 60).padStart(2, "0")}`,
                        `Пропустить интро — перейти к ${Math.floor(introSeconds / 60)}:${String(introSeconds % 60).padStart(2, "0")}`,
                      )}
                      aria-description={t(
                        "Skips the first part of the episode to the marked point. The choice is remembered for this episode.",
                        "Пропускает начало серии до отмеченной минуты. Выбор запоминается для этой серии.",
                      )}
                      onClick={skipIntro}
                    >
                      <span>{t("Skip intro", "Пропустить интро")}</span>
                      <kbd aria-hidden="true">{Math.floor(introSeconds / 60)}:{String(introSeconds % 60).padStart(2, "0")}</kbd>
                    </button>
                  ) : null}
                  <span className="polish-skip-notice" role="status" aria-live="polite">
                    {segmentNotice || skipNotice}
                  </span>
                </div>
              )}

              <div className="player-actions my-osd-actions">
                <div className="player-actions-left">
                  <div className="volume-wrap my-vol">
                    <button className="transport-btn my-osd-btn" data-row={3} aria-label={t("Mute", "Звук")} aria-keyshortcuts="M" title={t("Mute (M)", "Звук (M)")} onClick={() => mute(!muted)}>
                      {muted ? <VolumeX /> : <Volume2 />}
                    </button>
                    <div
                      className={"volume-bar my-vol-bar" + (volDragging ? " is-dragging" : "")}
                      ref={volumeWrapRef}
                      role="slider"
                      tabIndex={0}
                      aria-label={t("Volume", "Громкость")}
                      aria-orientation="horizontal"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round((muted ? 0 : Math.min(1, Math.max(0, volume))) * 100)}
                      data-row={3}
                      title={t("Volume — drag, click, mouse wheel or ↑/↓", "Громкость — тяните, кликните, колесо мыши или ↑/↓")}
                      onPointerDown={(e) => {
                        if (e.button !== 0 && e.pointerType === "mouse") return;
                        e.stopPropagation();
                        e.preventDefault();
                        const el = e.currentTarget;
                        volDraggingRef.current = true;
                        setVolDragging(true);
                        osd(true);
                        wake((p) => p + 1);
                        // Native window listeners: pointer capture does not retarget synthetic input in all builds,
                        // and the OSD may auto-hide (pointer-events: none) while a long drag is in progress.
                        const move = (ev: PointerEvent) => {
                          if (!volDraggingRef.current) return;
                          const rect = el.getBoundingClientRect();
                          if (rect.width <= 0) return;
                          setVolumeLevel(Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width)));
                        };
                        const end = () => {
                          volDraggingRef.current = false;
                          setVolDragging(false);
                          window.removeEventListener("pointermove", move, true);
                          window.removeEventListener("pointerup", end, true);
                          window.removeEventListener("pointercancel", end, true);
                          window.removeEventListener("blur", end);
                          try {
                            if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
                          } catch {}
                        };
                        window.addEventListener("pointermove", move, true);
                        window.addEventListener("pointerup", end, true);
                        window.addEventListener("pointercancel", end, true);
                        window.addEventListener("blur", end);
                        try {
                          el.setPointerCapture(e.pointerId);
                        } catch {}
                        const rect = el.getBoundingClientRect();
                        const ratio = rect.width > 0 ? Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) : 0;
                        setVolumeLevel(ratio);
                      }}
                      onWheel={(e) => {
                        const step = e.deltaY < 0 ? 0.05 : -0.05;
                        const base = videoRef.current?.muted ? 0 : videoRef.current?.volume ?? volumeRef.current;
                        setVolumeLevel(Math.min(1, Math.max(0, Math.round((base + step) * 100) / 100)));
                        osd(true);
                        wake((p) => p + 1);
                      }}
                      onKeyDown={(e) => {
                        const key = e.key;
                        if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(key)) return;
                        e.preventDefault();
                        e.stopPropagation();
                        const current = videoRef.current?.muted ? 0 : videoRef.current?.volume ?? volumeRef.current;
                        const delta = key === "ArrowUp" || key === "ArrowRight" || key === "PageUp" ? 0.05 : -0.05;
                        setVolumeLevel(key === "Home" ? 0 : key === "End" ? 1 : Math.min(1, Math.max(0, Math.round((current + delta) * 100) / 100)));
                        osd(true);
                        wake((p) => p + 1);
                      }}
                    >
                      <i style={{ transform: `scaleX(${muted ? 0 : Math.min(1, Math.max(0, volume))})` }} />
                      <span
                        className="my-vol-knob"
                        aria-hidden="true"
                        style={{ left: `calc(8px + (100% - 16px) * ${muted ? 0 : Math.min(1, Math.max(0, volume))})` }}
                      />
                    </div>
                  </div>
                </div>

                <div className="player-actions-right my-osd-right">
                  <button
                    type="button"
                    id="tvCastBtn"
                    className={"player-label-btn my-osd-pill tv-cast-osd-btn" + (tvCast.armed || tvCast.layerOpen ? " is-active" : "")}
                    data-row={3}
                    aria-label={t("Watch on TV", "Смотреть на ТВ")}
                    aria-haspopup="dialog"
                    aria-expanded={tvCast.layerOpen}
                    title={t("Watch on TV — cast to a TV on your network", "Смотреть на ТВ — показ на телевизоре в вашей сети")}
                    onClick={() => {
                      if (tvCast.layerOpen) tvCast.closeLayer();
                      else tvCast.openLayer();
                      keepOsdAlive();
                    }}
                  >
                    <Tv />
                    <span>{t("On TV", "На ТВ")}</span>
                  </button>
                  <button
                    type="button"
                    id="playerSourceBtn"
                    className={"player-label-btn my-osd-pill my-src-btn" + (sourcesOpen ? " is-active" : "")}
                    data-row={3}
                    aria-label={t("Source", "Источник")}
                    aria-haspopup="dialog"
                    aria-expanded={sourcesOpen}
                    title={t("Source — switch local or online source on the fly", "Источник — переключить локальный или онлайн-источник на ходу")}
                    onClick={() => {
                      const next = !sourcesOpenRef.current;
                      if (next) {
                        setParamsOpen(false);
                        setSubsMenuOpen(false);
                        setTranscriptOpen(false);
                        setStatsOpen(false);
                        setBmOpen(false);
                        setEpisodesOpen(false);
                      }
                      setSourcesOpen(next);
                      keepOsdAlive();
                    }}
                  >
                    <Layers />
                    <span>{t("Source", "Источник")}</span>
                  </button>
                  {canPickEpisodes && (
                    <button
                      type="button"
                      id="playerEpisodesBtn"
                      className={"player-label-btn my-osd-pill" + (episodesOpen ? " is-active" : "")}
                      data-row={3}
                      aria-label={t("Episodes", "Серии")}
                      aria-haspopup="dialog"
                      aria-expanded={episodesOpen}
                      title={t("Episodes — pick a season and episode", "Серии — выбрать сезон и серию")}
                      onClick={() => {
                        const next = !episodesOpenRef.current;
                        if (next) {
                          setParamsOpen(false);
                          setSubsMenuOpen(false);
                          setTranscriptOpen(false);
                          setStatsOpen(false);
                          setBmOpen(false);
                          setSourcesOpen(false);
                        }
                        setEpisodesOpen(next);
                        keepOsdAlive();
                      }}
                    >
                      <ListVideo />
                      <span>{t("Episodes", "Серии")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    ref={subMenuBtnRef}
                    id="playerSubsBtn"
                    className={"player-label-btn my-osd-pill" + (subtitlesActive ? " is-active" : "") + (subsMenuOpen ? " is-open" : "")}
                    data-row={3}
                    aria-haspopup="dialog"
                    aria-expanded={subsMenuOpen}
                    aria-controls="kadr-subs-menu"
                    aria-pressed={subtitlesActive}
                    aria-keyshortcuts="C"
                    title={t("Subtitles and sync — list of tracks, offset, transcript (C)", "Субтитры и синхронизация — список дорожек, сдвиг, текст (C)")}
                    aria-label={
                      subtitlesActive
                        ? t(`Subtitles: ${activeSubtitle ? trackRowLabel(activeSubtitle, ru) : ""}. Open subtitle menu`, `Субтитры: ${activeSubtitle ? trackRowLabel(activeSubtitle, ru) : ""}. Открыть меню субтитров`)
                        : t("Subtitles are off. Open subtitle menu", "Субтитры выключены. Открыть меню субтитров")
                    }
                    onClick={() => {
                      if (paramsOpen) setParamsOpen(false);
                      cycleSubtitles();
                    }}
                  >
                    <Subtitles />
                    <span>{activeSubtitle ? (trackTypeBadge(activeSubtitle) ? trackRowLabel(activeSubtitle, ru) : subtitleLanguage) : t("Subtitles", "Субтитры")}</span>
                  </button>
                  {subtitleOffsetMs !== 0 && (
                    <span className="kadr-subs-offset-chip" title={t("Subtitle sync offset", "Сдвиг субтитров")} aria-label={t(`Sync ${formatOffsetMs(subtitleOffsetMs, ru)}`, `Сдвиг ${formatOffsetMs(subtitleOffsetMs, ru)}`)}>
                      {formatOffsetMs(subtitleOffsetMs, true)}
                    </span>
                  )}
                  <button
                    type="button"
                    className={"transport-btn my-osd-btn pe-osd-btn pe-gear" + (paramsOpen ? " is-active" : "")}
                    ref={gearRef}
                    data-row="pp-gear"
                    id="playerParamsBtn"
                    aria-label={t("Player options", "Параметры")}
                    aria-haspopup="dialog"
                    aria-expanded={paramsOpen}
                    aria-keyshortcuts="Backspace"
                    title={t("Player options — speed, quality, audio, subtitles", "Параметры — скорость, качество, аудио, субтитры")}
                    onClick={() => {
                        const next = !paramsOpenRef.current;
                        if (next) {
                          setSubsMenuOpen(false);
                          setTranscriptOpen(false);
                          setStatsOpen(false);
                          setBmOpen(false);
                          setSourcesOpen(false);
                          setEpisodesOpen(false);
                        }
                        setParamsOpen(next);
                      }}
                  >
                    <Settings />
                  </button>
                  <button
                    type="button"
                    className={"transport-btn my-osd-btn pe-osd-btn" + (pipActive ? " is-active" : "")}
                    data-row={3}
                    aria-label={pipActive ? t("Exit picture-in-picture", "Закрыть картинку в картинке") : t("Picture-in-picture", "Картинка в картинке")}
                    aria-pressed={pipActive}
                    title={t("Picture-in-picture", "Картинка в картинке")}
                    hidden={!pipAvailable}
                    onClick={() => void togglePip()}
                  >
                    <PictureInPicture />
                  </button>
                  <button
                    type="button"
                    className="transport-btn my-osd-btn pe-osd-btn"
                    data-row={3}
                    aria-label={t("Cast", "Трансляция на устройство")}
                    title={t("Cast", "Трансляция на устройство")}
                    hidden={!castAvailable}
                    onClick={() => void promptCast()}
                  >
                    <Cast />
                  </button>
                  <button
                    type="button"
                    className="transport-btn my-osd-btn pe-osd-btn"
                    data-row={3}
                    id="playerFullscreenBtn"
                    aria-label={isFullscreen ? t("Exit fullscreen", "Выйти из полноэкранного режима") : t("Fullscreen", "Полный экран")}
                    aria-keyshortcuts="F"
                    title={t("Fullscreen (F)", "Полный экран (F)")}
                    onClick={() => {
                      if (isFullscreen) exitFullscreen();
                      else enterFullscreen(videoRef.current, playerRef.current || document.documentElement);
                    }}
                  >
                    {isFullscreen ? <Minimize /> : <Maximize />}
                  </button>
                </div>
              </div>
            </div>
          </div>
          {/* task-71: overlays outside .player-chrome so they stay visible/usable while the OSD is hidden:
              stats (never pointer-interactive), the bookmark list, and a compact persistent A–B chip. */}
          {playing && (
            <>
              {(abA != null || abB != null) && (
                /* compact mirror of the loop; CSS shows it only while the OSD (and the strip) is hidden */
                <span className="kadr-ab-chip" data-testid="kadr-ab-chip" aria-hidden="true">
                  <span className="kadr-ab-chip-a">A {abA != null ? formatHookClock(abA) : "—"}</span>
                  <span className="kadr-ab-chip-arrow">⇄</span>
                  <span className="kadr-ab-chip-b">B {abB != null ? formatHookClock(abB) : "—"}</span>
                </span>
              )}
              <StatsPanel
                open={statsOpen}
                ru={ru}
                t={t}
                sample={samplePlayerStats}
                rowsRef={statsTbodyRef}
                onClose={() => {
                  setStatsOpen(false);
                  window.requestAnimationFrame(() => (statsToggleRef.current ?? gearRef.current)?.focus({ preventScroll: true }));
                }}
                onInteract={keepOsdAlive}
              />
              <BookmarkList
                open={bmOpen}
                ru={ru}
                t={t}
                items={bmItems}
                loading={bmLoading}
                busy={bmBusy}
                error={bmError}
                currentMs={Math.round((playing ? (videoRef.current?.currentTime ?? videoTime) : videoTime) * 1000)}
                durationSec={duration}
                currentSource={hooksSourceId}
                onSeek={(ms) => {
                  seek(ms / 1000);
                  keepOsdAlive();
                }}
                onDelete={(id) => void deleteBookmark(id)}
                onClose={closeBookmarks}
                onInteract={keepOsdAlive}
              />
            </>
          )}
          {paramsOpen && (
            <PlayerParams
              t={t}
              open={paramsOpen}
              onClose={() => {
                setParamsOpen(false);
                // The sheet is unmounted together with its state: return focus to the gear here.
                window.requestAnimationFrame(() => gearRef.current?.focus({ preventScroll: true }));
              }}
              ru={ru}
              speed={prefs.playbackSpeed}
              onSpeed={(s) => setPlaybackSpeed(s)}
              subtitleTracks={subtitleTracks}
              subs={subs}
              subtitlesActive={subtitlesActive}
              onSubtitle={chooseSubtitle}
              qualityLevels={onlineQualityLevels}
              activeQuality={onlineHlsDiag ? onlineHlsDiag.manualLevel : null}
              onQuality={(index) => onlineHandleRef.current?.setManualLevel(index)}
              audioTracks={onlineAudioTracks}
              activeAudio={onlineHlsDiag ? onlineHlsDiag.audioTrackIndex : -1}
              onAudio={(index) => onlineHandleRef.current?.setAudioTrack(index)}
              online={Boolean(onlineStream)}
              gearRef={gearRef}
              tools={
                <HooksStrip
                  ru={ru}
                  t={t}
                  ab={{ aMs: abA, bMs: abB }}
                  notice={hookNotice}
                  statsOpen={statsOpen}
                  bookmarksCount={visibleBookmarks.length}
                  bookmarksOpen={bmOpen}
                  bookmarksToggleRef={bmToggleRef}
                  statsToggleRef={statsToggleRef}
                  onMarkA={() => markAb("a")}
                  onMarkB={() => markAb("b")}
                  onResetAb={resetAb}
                  onAddBookmark={() => void addBookmark()}
                  onToggleBookmarks={toggleBookmarks}
                  onToggleStats={toggleStats}
                  onInteract={keepOsdAlive}
                />
              }
            />
          )}
          {playing && sourcesOpen && (
            <PlayerSources
              t={t}
              ru={ru}
              open={sourcesOpen}
              onClose={() => {
                setSourcesOpen(false);
                window.requestAnimationFrame(() => document.getElementById("playerSourceBtn")?.focus({ preventScroll: true }));
              }}
              title={name(id)}
              originalTitle={detailOriginal}
              year={f?.[2] && f[2] !== "—" ? f[2] : undefined}
              kind={f?.[16] === "series" ? "series" : f?.[16] === "movie" ? "movie" : undefined}
              titleId={f?.[12] || ""}
              localRows={sourceRows}
              localIndex={source}
              onlineActive={Boolean(onlineStream)}
              activeCandidateId={onlineSpecState?.candidateId}
              activeItemId={onlineEpisodeSource?.pageUrl}
              season={onlineEpisodeSource?.season}
              episode={onlineEpisodeSource?.episode}
              onPickLocal={switchLocalInPlayer}
              onWatch={watchOnline}
            />
          )}
          {playing && canPickEpisodes && (
            <PlayerEpisodes
              t={t}
              ru={ru}
              open={episodesOpen}
              onClose={() => {
                setEpisodesOpen(false);
                window.requestAnimationFrame(() => document.getElementById("playerEpisodesBtn")?.focus({ preventScroll: true }));
              }}
              title={name(id)}
              titleId={f?.[12] || ""}
              pluginId={onlineEpisodeSource?.pluginId}
              pageUrl={onlineEpisodeSource?.pageUrl}
              currentSeason={onlineEpisodeSource?.season}
              currentEpisode={onlineEpisodeSource?.episode}
              localRows={sourceRows.map((row, index) => ({
                rowIndex: index,
                season: row.season,
                episode: row.episode,
                label: row.label,
                playable: row.playable,
              }))}
              activeLocalRow={onlineStream ? undefined : source}
              onPickLocal={switchLocalInPlayer}
              onWatch={watchOnline}
            />
          )}
          {subsMenuOpen && playing && (
            <SubtitleMenu
              open={subsMenuOpen}
              ru={ru}
              tracks={subtitleTracks}
              activeTrackId={activeSubtitle ? activeSubtitle.id : null}
              offsetMs={subtitleOffsetMs}
              onSelect={(id) => selectSubtitleTrack(id)}
              onOffsetChange={applySubtitleOffset}
              onOpenTranscript={() => {
                setSubsMenuOpen(false);
                keepOsdAlive();
                setTranscriptOpen(true);
              }}
              onClose={closeSubsMenu}
              onInteract={keepOsdAlive}
            />
          )}
          {transcriptOpen && playing && (
            <TranscriptPanel
              open={transcriptOpen}
              ru={ru}
              cues={subCues}
              loading={subCuesLoading}
              error={subCuesError}
              tracks={subtitleTracks}
              activeTrackId={activeSubTrackId || null}
              currentTimeSec={videoTime}
              liveActiveIndex={subActiveIndex}
              offsetMs={subtitleOffsetMs}
              getTime={() => videoRef.current?.currentTime ?? videoTime}
              onSeek={(startMs, offset) => {
                const video = videoRef.current;
                const total = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : duration || 0;
                const target = Math.max(0, Math.min(total > 0 ? total : Number.MAX_SAFE_INTEGER, startMs / 1000 + offset / 1000));
                if (video && videoReady) {
                  try {
                    video.currentTime = target;
                  } catch {}
                }
                setVideoTime(target);
                record((old) => old.map((n, i) => (i === id ? target : n)));
                if (playing && videoReady) persistProgress(target, total || duration);
                // keep the line under the offset-corrected position visible after the jump
                setSubActiveIndex(subActiveIndexRef.current);
              }}
              onSelectTrack={(trackId) => {
                selectSubtitleTrack(trackId === "__auto__" ? null : trackId);
                keepOsdAlive();
              }}
              onClose={closeTranscript}
              onInteract={keepOsdAlive}
            />
          )}
          {nextCountdown && nextIndexRef.current >= 0 && (
            <div
              ref={nextBannerRef}
              className="kadr-next pe-next-banner"
              role="region"
              aria-label={t("Next episode", "Следующая серия")}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onPointerMove={(e) => e.stopPropagation()}
              onFocus={(e) => {
                // task-87: с пульта/клавиатуры действия баннера — нативные Space/Enter по кнопкам; фокус удерживает OSD.
                if ((e.target as HTMLElement | null)?.closest(".kadr-next-btn")) keepOsdAlive();
              }}
              onKeyDown={(e) => {
                // Стрелки/Home/End внутри баннера принадлежат его кнопкам: ↑↓←→ и Home/End переключают фокус между
                // «Смотреть сейчас» и «Отмена» (глобальный volume-обработчик эти клавиши для .kadr-next игнорирует),
                // Space/Enter активируют кнопку нативно (глобальный toggle() их не перехватывает).
                if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
                  e.preventDefault();
                  e.stopPropagation();
                  const btns = Array.from((e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>(".kadr-next-btn"));
                  if (!btns.length) return;
                  const at = btns.indexOf(document.activeElement as HTMLButtonElement);
                  const next = e.key === "Home" ? 0 : e.key === "End" ? btns.length - 1 : at < 0 ? 0 : (at + (e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1) + btns.length) % btns.length;
                  btns[next]?.focus({ preventScroll: true });
                }
              }}
            >
              <div className="kadr-next-copy pe-next-copy">
                <div className="kadr-next-label" aria-live="polite" aria-atomic="true">
                  {t(
                    `Next episode in ${nextCountdown.seconds} s`,
                    `Следующая серия через ${nextCountdown.seconds} с`,
                  )}
                </div>
                <div className="pe-next-kicker">
                  {t("Up next", "Далее")}
                  {nextRowForTeaser?.season != null && nextRowForTeaser?.episode != null
                    ? ` · S${String(nextRowForTeaser.season).padStart(2, "0")}E${String(nextRowForTeaser.episode).padStart(2, "0")}`
                    : ""}
                </div>
                <div className="kadr-next-title pe-next-title">
                  {name(id)}
                  {nextRowForTeaser?.episode != null ? (
                    <span className="pe-next-ep">
                      {" "}
                      · E{String(nextRowForTeaser.episode).padStart(2, "0")}
                      {nextEpTitles[`${films[id]?.[12] || id}:${nextRowForTeaser.season ?? ""}:${nextRowForTeaser.episode}`]
                        ? ` — ${nextEpTitles[`${films[id]?.[12] || id}:${nextRowForTeaser.season ?? ""}:${nextRowForTeaser.episode}`]}`
                        : nextRowForTeaser.label
                          ? ` — ${nextRowForTeaser.label.replace(/\.[a-z0-9]{2,4}$/i, "")}`
                          : ""}
                    </span>
                  ) : null}
                </div>
                {nextRowForTeaser?.detail ? (
                  <div className="pe-next-meta">
                    {nextRowForTeaser.detail}
                    {nextRowForTeaser.quality && nextRowForTeaser.quality !== "unknown" ? ` · ${nextRowForTeaser.quality}` : ""}
                  </div>
                ) : null}
              </div>
              <div className="kadr-next-actions">
                <button
                  type="button"
                  data-next-action="watch"
                  data-row={86}
                  className="kadr-next-btn kadr-next-watch"
                  onClick={() => {
                    const at = nextIndexRef.current;
                    nextIndexRef.current = -1;
                    setNextCountdown(null);
                    if (at >= 0) start(at);
                  }}
                >
                  {t("Watch now", "Смотреть сейчас")}
                </button>
                <button
                  type="button"
                  data-next-action="cancel"
                  data-row={87}
                  className="kadr-next-btn is-primary kadr-next-cancel"
                  onClick={cancelNextCountdown}
                >
                  {t("Cancel", "Отмена")}
                </button>
              </div>
              <div className="kadr-next-timer" aria-hidden="true">
                <i key={nextCountdown.running ? "run" : "hold"} style={{ animationDuration: `${Math.max(0.1, nextCountdown.seconds)}s`, animationPlayState: nextCountdown.running ? "running" : "paused" }} />
              </div>
            </div>
          )}
        </section>
      )}
      {/* Player extras (task-66): the «?» help overlay also works inside the player, not only on pages. */}
      {false && helpOpen && playing && <ShortcutsHelp t={t} onClose={closeHelp} />}
    </main>
  );
}

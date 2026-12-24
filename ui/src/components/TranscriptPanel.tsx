// KADR · task-69: transcript ("Текст") side sheet — every cue of the selected
// track with its timecode; instant case-insensitive / ё-е aware search with
// highlighted matches, click a line to seek to its start, the current line is
// marked with aria-current="true" and kept in view. Long tracks are windowed
// (only the visible slice + overscan is rendered).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  filterIndexedCues,
  formatTimecode,
  highlightParts,
  indexCues,
  trackKind,
  trackRowLabel,
  type SubtitleCue,
} from "./subtitleUtils";

type Props = {
  open: boolean;
  ru: boolean;
  /** Loaded cues of the selected track (empty while loading / when there are none) */
  cues: readonly SubtitleCue[];
  loading: boolean;
  error: string;
  tracks: { id: string; label?: string; language?: string; type?: string; sdh?: boolean; forced?: boolean }[];
  activeTrackId: string | null;
  /** Raw video position in seconds (offset is NOT applied here) */
  currentTimeSec: number;
  /** Active cue index from the player rAF loop (-1 = none); preferred over local polling */
  liveActiveIndex?: number;
  offsetMs: number;
  onSeek: (startMs: number, offsetMs: number) => void;
  onSelectTrack: (trackId: string) => void;
  /** Read the live <video> time for precise seeks; falls back to currentTimeSec */
  getTime?: () => number;
  onClose: (restoreFocus?: boolean) => void;
  onInteract?: () => void;
};

const OVERSCAN = 8;

/** Binary search: first cue whose start is after `tMs` (cues sorted by startMs). */
function upperBound(cues: readonly { startMs: number; endMs: number }[], tMs: number): number {
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].startMs <= tMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index of the cue active at video time `tMs` (offset applied), or -1. */
function activeCueIndex(cues: readonly { startMs: number; endMs: number }[], tMs: number, offsetMs: number): number {
  const t = tMs - offsetMs;
  const end = upperBound(cues, t);
  for (let i = end - 1; i >= 0 && i >= end - 6; i--) {
    if (cues[i].endMs > t) {
      // nearest active cue to `end`
      return i;
    }
  }
  return -1;
}

export default function TranscriptPanel({
  open,
  ru,
  cues,
  loading,
  error,
  tracks,
  activeTrackId,
  currentTimeSec,
  liveActiveIndex,
  offsetMs,
  onSeek,
  onSelectTrack,
  getTime,
  onClose,
  onInteract,
}: Props) {
  const t = (en: string, ruText: string) => (ru ? ruText : en);
  const [query, setQuery] = useState("");
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(420);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const userScrolledRef = useRef(false);
  const lastScrolledActiveRef = useRef(-1);
  const measureRaf = useRef(0);

  const indexed = useMemo(() => indexCues(cues), [cues]);
  const filtered = useMemo(() => filterIndexedCues(indexed, query), [indexed, query]);
  const hasQuery = query.trim().length > 0;

  // Active line: derived from the position props immediately, then followed at rAF
  // precision from the live <video> clock while the sheet is open. State only changes
  // when the active cue index changes, so playback never re-renders the list at 60 fps.
  const liveTimeMs = Math.max(0, currentTimeSec * 1000);
  const propActiveIndex = useMemo(() => activeCueIndex(indexed, liveTimeMs, offsetMs), [indexed, liveTimeMs, offsetMs]);
  const [rafActiveIndex, setRafActiveIndex] = useState<number | null>(null);
  const getTimeRef = useRef(getTime);
  getTimeRef.current = getTime;
  const timeFallbackRef = useRef(currentTimeSec);
  timeFallbackRef.current = currentTimeSec;
  useEffect(() => {
    setRafActiveIndex(null);
  }, [indexed, offsetMs, activeTrackId]);
  const externalLive = typeof liveActiveIndex === "number" && liveActiveIndex >= -1;
  useEffect(() => {
    if (!open || !indexed.length || externalLive) return;
    let raf = 0;
    let last = Number.NaN;
    const tick = () => {
      raf = window.requestAnimationFrame(tick);
      const sec = getTimeRef.current ? getTimeRef.current() : timeFallbackRef.current;
      const idx = activeCueIndex(indexed, Math.max(0, sec * 1000), offsetMs);
      if (idx !== last) {
        last = idx;
        setRafActiveIndex(idx);
      }
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [open, indexed, offsetMs, activeTrackId, externalLive]);
  const activeIndex = open && externalLive ? (liveActiveIndex as number) : open && rafActiveIndex !== null ? rafActiveIndex : propActiveIndex;
  const activeCue = activeIndex >= 0 ? indexed[activeIndex] : null;

  // Fixed-height rows so the window can be computed without measuring each row.
  const ROW_H = 64;
  const activeViewPos = activeIndex >= 0 && !hasQuery ? filtered.findIndex((c) => c.index === activeIndex) : -1;

  // Reset the search query whenever the sheet closes or the track changes.
  useEffect(() => {
    if (!open) {
      setQuery("");
      userScrolledRef.current = false;
      lastScrolledActiveRef.current = -1;
    }
  }, [open, activeTrackId]);

  // Focus: search field on open; return focus to the invoking element on close (handled by App).
  useEffect(() => {
    if (!open) return;
    const id = window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 30);
    return () => window.clearTimeout(id);
  }, [open]);

  // Track viewport height.
  useLayoutEffect(() => {
    if (!open) return;
    const el = listRef.current;
    if (!el) return;
    const update = () => setViewH(el.clientHeight || 420);
    update();
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(update);
      ro.observe(el);
    }
    window.addEventListener("resize", update);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [open]);

  // Keep the current cue in view while playing (unless the user scrolled away or is searching).
  useEffect(() => {
    if (!open || hasQuery) return;
    const el = listRef.current;
    if (!el || activeViewPos < 0) return;
    if (lastScrolledActiveRef.current === activeIndex && !userScrolledRef.current) return;
    lastScrolledActiveRef.current = activeIndex;
    userScrolledRef.current = false;
    const top = activeViewPos * ROW_H;
    const viewTop = el.scrollTop;
    const bottom = viewTop + el.clientHeight;
    if (top < viewTop + 24 || top + ROW_H > bottom - 24) {
      el.scrollTo({ top: Math.max(0, top - el.clientHeight / 2 + ROW_H / 2), behavior: "auto" });
    }
  }, [open, hasQuery, activeIndex, activeViewPos]);

  // Opening with a search-less list: start at the active line.
  useEffect(() => {
    if (!open || hasQuery) return;
    const el = listRef.current;
    if (!el || activeViewPos < 0) return;
    userScrolledRef.current = false;
    lastScrolledActiveRef.current = -1;
    el.scrollTop = Math.max(0, activeViewPos * ROW_H - Math.round(el.clientHeight / 2) + ROW_H / 2);
    setScrollTop(el.scrollTop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, indexed]);

  const onListScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    userScrolledRef.current = true;
    if (measureRaf.current) return;
    measureRaf.current = window.requestAnimationFrame(() => {
      measureRaf.current = 0;
      setScrollTop(el.scrollTop);
    });
  }, []);
  useEffect(() => () => {
    if (measureRaf.current) window.cancelAnimationFrame(measureRaf.current);
  }, []);

  // Click on a line: seek so that the cue is visible WITH the current offset,
  // i.e. video time = cue.start + offset (offset>0 → subtitles later).
  const seekToCue = useCallback(
    (startMs: number) => {
      onSeek(startMs, offsetMs);
      const el = listRef.current;
      if (el) el.focus({ preventScroll: true });
    },
    [offsetMs, onSeek],
  );

  // Enter in the search box jumps to the first match.
  const onInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (query) {
        setQuery("");
      } else {
        onClose(true);
      }
    } else if (e.key === "Enter") {
      const first = filtered[0];
      if (first) {
        e.preventDefault();
        seekToCue(first.startMs);
      }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      listRef.current?.focus({ preventScroll: true });
    }
  };

  const onPanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    } else if (e.key === "Tab") {
      // simple focus trap between close button, search input and the list
      const root = listRef.current?.closest(".kadr-transcript") as HTMLElement | null;
      if (!root) return;
      const focusables = Array.from(root.querySelectorAll<HTMLElement>("button:not(:disabled), input, [tabindex='0']")).filter(
        (el) => el.offsetParent !== null,
      );
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const cur = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (cur === first || !root.contains(cur))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && cur === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End"].includes(e.key)) {
      const el = listRef.current;
      if (!el) return;
      const delta = e.key === "ArrowDown" ? ROW_H : e.key === "ArrowUp" ? -ROW_H : e.key === "PageDown" ? (el.clientHeight - ROW_H) : e.key === "PageUp" ? -(el.clientHeight - ROW_H) : 0;
      if (delta === 0 || e.key === "Home" || e.key === "End") {
        e.preventDefault();
        el.scrollTop = e.key === "Home" ? 0 : el.scrollHeight;
      } else {
        e.preventDefault();
        el.scrollTop = el.scrollTop + delta;
      }
      setScrollTop(el.scrollTop);
    } else if (e.key === "/" && document.activeElement !== inputRef.current) {
      e.preventDefault();
      inputRef.current?.focus();
    }
  };

  if (!open) return null;
  const total = filtered.length;
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const endIdx = Math.min(total, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);
  const slice = filtered.slice(startIdx, endIdx);
  const activeTrack = activeTrackId ? tracks.find((tr) => tr.id === activeTrackId) : undefined;
  const activeMatches = activeCue && filtered.some((c) => c.index === activeCue.index);
  const trimmed = query.trim();

  return (
    <aside
      className="kadr-transcript"
      role="dialog"
      aria-modal="false"
      aria-labelledby="kadr-tr-title"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        e.stopPropagation();
        onInteract?.();
      }}
      onPointerMove={(e) => {
        e.stopPropagation();
        onInteract?.();
      }}
      onKeyDown={onPanelKeyDown}
    >
      <header className="kadr-tr-head">
        <div className="kadr-tr-headtext">
          <span className="kadr-tr-kicker">{t("Subtitles", "Субтитры")}</span>
          <h2 className="kadr-tr-title" id="kadr-tr-title">
            {t("Transcript", "Текст")}
          </h2>
        </div>
        <button
          type="button"
          className="kadr-tr-close"
          ref={closeRef}
          aria-label={t("Close transcript", "Закрыть панель текста")}
          onClick={() => onClose(true)}
        >
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
            <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
          </svg>
        </button>
      </header>

      {tracks.length === 0 ? (
        <div className="kadr-tr-state">
          <div className="kadr-tr-state-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.5">
              <rect x="3" y="5" width="18" height="14" rx="3" />
              <path d="M7 10h4M13 10h4M7 14h2M11 14h6" strokeLinecap="round" />
            </svg>
          </div>
          <b>{t("No subtitle tracks", "Нет дорожек субтитров")}</b>
          <p>
            {t(
              "This video has no sidecar subtitles. Put an .srt, .vtt or .ass file with the same name next to the video and refresh.",
              "У этого видео нет субтитров рядом с файлом. Положите .srt, .vtt или .ass с тем же именем, что у видео, и обновите.",
            )}
          </p>
        </div>
      ) : (
        <>
          <div className="kadr-tr-controls">
            <div className="kadr-tr-trackrow">
              <label className="kadr-tr-selectwrap">
                <span className="kadr-tr-visually-hidden">{t("Track", "Дорожка")}</span>
                <select
                  className="kadr-tr-select"
                  value={
                    activeTrackId && tracks.some((tr) => tr.id === activeTrackId)
                      ? activeTrackId
                      : "__auto__"
                  }
                  onChange={(e) => onSelectTrack(e.target.value)}
                >
                  {!(activeTrackId && tracks.some((tr) => tr.id === activeTrackId)) && (
                    <option value="__auto__">{activeTrackId ? t("Selected track is unavailable", "Выбранная дорожка недоступна") : t("Subtitles off — pick a track", "Субтитры выключены — выберите дорожку")}</option>
                  )}
                  {tracks.map((tr) => (
                    <option key={tr.id} value={tr.id}>
                      {trackRowLabel(tr, ru)}
                      {tr.type ? ` · ${trackKind(tr)}` : ""}
                    </option>
                  ))}
                </select>
              </label>
              {activeTrack?.type && (
                <span className={"kadr-tr-type is-" + activeTrack.type} title={t("Track type", "Тип дорожки")}>
                  {trackKind(activeTrack)}
                </span>
              )}
            </div>
            <div className="kadr-tr-search">
              <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false" className="kadr-tr-search-icon">
                <circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
                <path d="M10.6 10.6L14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
              <input
                ref={inputRef}
                type="search"
                className="kadr-tr-input"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  const el = listRef.current;
                  if (el) el.scrollTop = 0;
                  setScrollTop(0);
                }}
                onKeyDown={onInputKeyDown}
                placeholder={t("Search lines…  (ё = е, case-insensitive)", "Поиск по репликам…  (ё = е, без учёта регистра)")}
                aria-label={t("Search transcript", "Поиск по тексту субтитров")}
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="go"
              />
              {query && (
                <button
                  type="button"
                  className="kadr-tr-clear"
                  aria-label={t("Clear search", "Очистить поиск")}
                  onClick={() => {
                    setQuery("");
                    inputRef.current?.focus();
                  }}
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">
                    <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                  </svg>
                </button>
              )}
            </div>
            <div className="kadr-tr-stats" role="status" aria-live="polite">
              {loading ? (
                <span>{t("Loading transcript…", "Загружаем текст…")}</span>
              ) : hasQuery ? (
                total > 0 ? (
                  <span className="kadr-tr-found">
                    {ru
                      ? `Найдено: ${total} ${pluralRu(total, ["реплика", "реплики", "реплик"])}${total > filtered.length ? "" : ""}`
                      : `${total} ${total === 1 ? "match" : "matches"}`}
                    {activeMatches && (
                      <button
                        type="button"
                        className="kadr-tr-now-btn"
                        onClick={() => {
                          if (activeCue) seekToCue(activeCue.startMs);
                        }}
                      >
                        {t("Current line", "Текущая реплика")}
                      </button>
                    )}
                  </span>
                ) : (
                  <span className="kadr-tr-none">
                    {t("No lines match “{q}”", "Ничего не найдено по запросу «{q}»").replace("{q}", trimmed)}
                  </span>
                )
              ) : cues.length > 0 ? (
                <span>
                  {ru
                    ? `${cues.length} ${pluralRu(cues.length, ["реплика", "реплики", "реплик"])} · нажмите, чтобы перейти`
                    : `${cues.length} ${cues.length === 1 ? "line" : "lines"} · click to jump`}
                </span>
              ) : null}
            </div>
          </div>

          {error ? (
            <div className="kadr-tr-state is-error" role="alert">
              <b>{t("Could not load the transcript", "Не удалось загрузить текст")}</b>
              <p>{error}</p>
            </div>
          ) : loading && cues.length === 0 ? (
            <div className="kadr-tr-state" role="status">
              <b>{t("Loading transcript…", "Загружаем текст…")}</b>
            </div>
          ) : cues.length === 0 ? (
            <div className="kadr-tr-state">
              <b>{t("This track has no lines", "В этой дорожке нет реплик")}</b>
              <p>{t("Select another subtitle track or choose a different file.", "Выберите другую дорожку субтитров или другой файл.")}</p>
            </div>
          ) : total === 0 ? (
            <div className="kadr-tr-state">
              <b>{t("Nothing found", "Ничего не найдено")}</b>
              <p>
                {t(
                  "Try another word or part of a phrase — search ignores case and treats ё as е.",
                  "Попробуйте другое слово или часть фразы — поиск не учитывает регистр и считает ё буквой е.",
                )}
              </p>
              <button type="button" className="kadr-tr-reset-search" onClick={() => { setQuery(""); inputRef.current?.focus(); }}>
                {t("Clear search", "Очистить поиск")}
              </button>
            </div>
          ) : (
            <div
              className="kadr-tr-list"
              ref={listRef}
              role="list"
              aria-label={t("Subtitle lines", "Реплики субтитров")}
              tabIndex={0}
              onScroll={onListScroll}
              onKeyDown={onListKeyDown}
              data-total={total}
            >
              <div className="kadr-tr-spacer" style={{ height: total * ROW_H }}>
                {slice.map((cue, i) => {
                  const pos = startIdx + i;
                  const isActive = activeIndex === cue.index;
                  const parts = hasQuery ? highlightParts(cue.text, trimmed) : [{ text: cue.text, hit: false }];
                  return (
                    <div
                      key={cue.index}
                      role="listitem"
                      className={"kadr-tr-row" + (isActive ? " is-active" : "")}
                      style={{ top: pos * ROW_H }}
                      data-cue-index={cue.index}
                    >
                      <button
                        type="button"
                        className="kadr-tr-line"
                        aria-current={isActive ? "true" : undefined}
                        aria-label={`${formatTimecode(cue.startMs)} — ${cue.text.replace(/\n/g, " ")}`}
                        title={t("Jump to this line", "Перейти к этой реплике")}
                        onClick={() => seekToCue(cue.startMs)}
                      >
                        <span className="kadr-tr-time">{formatTimecode(cue.startMs)}</span>
                        <span className="kadr-tr-text">
                          {parts.map((p, pi) =>
                            p.hit ? (
                              <mark key={pi} className="kadr-tr-hit">
                                {p.text}
                              </mark>
                            ) : (
                              <span key={pi}>{p.text}</span>
                            ),
                          )}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
      {tracks.length > 0 && (
        <footer className="kadr-tr-foot">
          <span>{t("↑↓ PgUp PgDn — scroll", "↑↓ PgUp PgDn — прокрутка")}</span>
          <span>Enter — {t("jump to first match", "к первой находке")}</span>
          <span>Esc — {t("close", "закрыть")}</span>
        </footer>
      )}
    </aside>
  );
}

function pluralRu(n: number, forms: [string, string, string]): string {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b > 1 && b < 5) return forms[1];
  if (b === 1) return forms[0];
  return forms[2];
}

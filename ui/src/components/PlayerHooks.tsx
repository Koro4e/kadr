// KADR · task-71 (R14 «Для гиков»): developer statistics panel and the A-B loop /
// bookmark control strip shown in the player. Pure presentation components: the
// live data is read imperatively by App.tsx (rAF ~500 ms for stats, the endless
// loop guard for A-B) so 60 fps playback never re-renders this file.
import { useEffect, useRef, useState, type RefObject } from "react";

/* ------------------------------------------------------------------ */
/* Statistics («Статистика»)                                           */
/* ------------------------------------------------------------------ */

export type PlayerStatsSnapshot = {
  width: number;
  height: number;
  /** videoWidth / videoHeight and the displayed element box, px */
  displayWidth: number;
  displayHeight: number;
  videoFps: number;
  /** getVideoPlaybackQuality() — null when unsupported */
  totalFrames: number | null;
  droppedFrames: number | null;
  corruptedFrames: number | null;
  /** hls.js current level (null for local files / when no hls instance is attached) */
  hlsLevel: number | null;
  hlsLevels: number | null;
  hlsWidth: number | null;
  hlsHeight: number | null;
  hlsBitrateKbps: number | null;
  hlsAuto: boolean | null;
  hlsMode: string | null;
  /** seconds ahead of currentTime present in video.buffered; -1 when nothing buffered there */
  bufferAheadSec: number;
  bufferBackSec: number;
  bufferAheadBytes: number | null;
  bufferBackBytes: number | null;
  bufferedRanges: number;
  playbackRate: number;
  readyState: number;
  networkState: number;
  /** PerformanceResourceTiming of the media request: responseStart (first byte) / duration, ms */
  ttfbMs: number | null;
  fetchMs: number | null;
  transferBytes: number | null;
  encodedBodyBytes: number | null;
  protocol: string | null;
  sourceKind: "local" | "stream";
  currentTime: number;
  duration: number;
};

type StatsProps = {
  open: boolean;
  ru: boolean;
  t: (en: string, ru: string) => string;
  /** returns null while the video element is not mounted yet */
  sample: () => PlayerStatsSnapshot | null;
  /** imperative sinks rendered by this panel */
  rowsRef?: RefObject<HTMLTableSectionElement | null>;
  onClose: () => void;
  onInteract?: () => void;
};

const fmtBytes = (bytes: number | null | undefined, ru: boolean): string => {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} ${ru ? "Б" : "B"}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} ${ru ? "КБ" : "KB"}`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} ${ru ? "МБ" : "MB"}`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ${ru ? "ГБ" : "GB"}`;
};

const fmtMs = (ms: number | null | undefined, ru: boolean): string => {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ${ru ? "мс" : "ms"}`;
  return `${(ms / 1000).toFixed(2)} ${ru ? "с" : "s"}`;
};

const fmtSecs = (s: number): string => {
  if (!Number.isFinite(s) || s < 0) return "—";
  if (s >= 60) return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  return s.toFixed(1);
};

const fmtTime = (sec: number, ru: boolean): string => {
  if (!Number.isFinite(sec)) return "—";
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  return `${m}:${s.toFixed(1).padStart(4, "0")} ${ru ? "с" : "s"}`;
};

const READY: Array<[string, string]> = [
  ["0", "HAVE_NOTHING"],
  ["1", "HAVE_METADATA"],
  ["2", "HAVE_CURRENT_DATA"],
  ["3", "HAVE_FUTURE_DATA"],
  ["4", "HAVE_ENOUGH_DATA"],
];
const NETWORK: Array<[string, string]> = [
  ["0", "NETWORK_EMPTY"],
  ["1", "NETWORK_IDLE"],
  ["2", "NETWORK_LOADING"],
  ["3", "NETWORK_NO_SOURCE"],
];

export type StatsRow = [key: string, label: string, value: string, tag?: string];

export function buildStatsRows(s: PlayerStatsSnapshot, ru: boolean): StatsRow[] {
  const rows: StatsRow[] = [];
  rows.push(["res", ru ? "Разрешение кадра" : "Frame size", s.width > 0 && s.height > 0 ? `${s.width}×${s.height}` : "—"]);
  rows.push(["display", ru ? "Показ на экране" : "Displayed at", s.displayWidth > 0 ? `${Math.round(s.displayWidth)}×${Math.round(s.displayHeight)} px` : "—"]);
  rows.push(["fps", ru ? "Частота кадров" : "Frame rate", s.videoFps > 0 ? `${s.videoFps.toFixed(2)} fps` : "—"]);
  if (s.totalFrames != null) {
    const dropped = s.droppedFrames ?? 0;
    const pct = s.totalFrames > 0 ? `${((dropped / s.totalFrames) * 100).toFixed(1)}%` : "—";
    rows.push(["frames", ru ? "Кадры: всего / пропущено" : "Frames total / dropped", `${s.totalFrames} / ${dropped} (${pct})`, "frames"]);
    rows.push(["corrupt", ru ? "Повреждённые кадры" : "Corrupted frames", `${s.corruptedFrames ?? 0}`]);
  } else {
    rows.push(["frames", ru ? "Кадры: всего / пропущено" : "Frames total / dropped", ru ? "нет данных (браузер не поддерживает getVideoPlaybackQuality)" : "not available (getVideoPlaybackQuality unsupported)"]);
  }
  rows.push(["time", ru ? "Позиция / длительность" : "Position / duration", `${fmtTime(s.currentTime, ru)} / ${fmtTime(s.duration, ru)}`]);
  rows.push(["rate", ru ? "Скорость воспроизведения" : "Playback rate", `${s.playbackRate.toFixed(2)}×`]);
  rows.push(["ready", ru ? "Готовность (readyState)" : "Ready state", `${s.readyState} · ${READY[s.readyState]?.[1] ?? "?"}`]);
  rows.push(["network", ru ? "Сеть (networkState)" : "Network state", `${s.networkState} · ${NETWORK[s.networkState]?.[1] ?? "?"}`]);
  if (s.hlsLevel != null && s.hlsLevels != null) {
    rows.push([
      "hls",
      ru ? "HLS-уровень" : "HLS level",
      `${s.hlsLevel + 1}/${s.hlsLevels}${s.hlsAuto != null ? ` · ${ru ? (s.hlsAuto ? "авто" : "вручную") : s.hlsAuto ? "auto" : "manual"}` : ""}${s.hlsMode ? ` · ${s.hlsMode}` : ""}`,
      "hls",
    ]);
    rows.push(["hlsres", ru ? "Разрешение уровня" : "Level resolution", s.hlsWidth && s.hlsHeight ? `${s.hlsWidth}×${s.hlsHeight}` : "—"]);
    rows.push(["hlsrate", ru ? "Битрейт уровня" : "Level bitrate", s.hlsBitrateKbps != null ? `${Math.round(s.hlsBitrateKbps)} ${ru ? "кбит/с" : "kbps"}` : "—"]);
  } else {
    rows.push(["hls", ru ? "HLS-уровень" : "HLS level", ru ? "нет (локальный файл или поток не через hls.js)" : "none (local file or non-hls.js stream)"]);
  }
  rows.push(["ahead", ru ? "Буфер вперёд" : "Forward buffer", s.bufferAheadSec < 0 ? "—" : `${fmtSecs(s.bufferAheadSec)} ${ru ? "с" : "s"}`, "buffer"]);
  rows.push(["back", ru ? "Буфер назад (back-buffer)" : "Back buffer", `${fmtSecs(Math.max(0, s.bufferBackSec))} ${ru ? "с" : "s"}`]);
  rows.push(["aheadmb", ru ? "Объём буфера вперёд" : "Forward buffer size", s.bufferAheadBytes != null ? fmtBytes(s.bufferAheadBytes, ru) : "—", "bytes"]);
  rows.push(["backmb", ru ? "Объём буфера назад" : "Back buffer size", s.bufferBackBytes != null ? fmtBytes(s.bufferBackBytes, ru) : "—"]);
  rows.push(["ranges", ru ? "Диапазонов в буфере" : "Buffered ranges", `${s.bufferedRanges}`]);
  rows.push(["ttfb", ru ? "TTFB (первый байт медиа)" : "TTFB (media first byte)", s.ttfbMs != null ? fmtMs(s.ttfbMs, ru) : "—", "ttfb"]);
  rows.push(["fetch", ru ? "Загрузка ответа" : "Response fetch", s.fetchMs != null ? fmtMs(s.fetchMs, ru) : "—"]);
  rows.push(["proto", ru ? "Протокол / источник" : "Protocol / source", `${s.protocol ? s.protocol.toUpperCase() : "—"} · ${s.sourceKind === "local" ? (ru ? "локальный файл" : "local file") : ru ? "поток" : "stream"}`]);
  rows.push(["transfer", ru ? "Передано / тело ответа" : "Transferred / encoded body", s.transferBytes != null || s.encodedBodyBytes != null ? `${fmtBytes(s.transferBytes, ru)} / ${fmtBytes(s.encodedBodyBytes, ru)}` : "—"]);
  return rows;
}

const CloseGlyph = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>
);

/** Non-interactive-by-default statistics overlay (aria-live off, pointer-events none so it never steals focus/clicks). */
export function StatsPanel({ open, ru, t, rowsRef, onClose, onInteract }: StatsProps) {
  if (!open) return null;
  return (
    <aside
      id="kadr-stats-panel"
      className="kadr-stats"
      lang={ru ? "ru" : "en"}
      role="region"
      aria-label={t("Playback statistics", "Статистика воспроизведения")}
      aria-live="off"
      data-testid="kadr-stats"
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => { e.stopPropagation(); onInteract?.(); }}
      onPointerMove={(e) => { e.stopPropagation(); onInteract?.(); }}
    >
      <div className="kadr-stats-head">
        <span className="kadr-stats-title">{t("Statistics", "Статистика")}</span>
        <span className="kadr-stats-badge">{t("for geeks", "для гиков")}</span>
        <button type="button" className="kadr-stats-close" aria-label={t("Close statistics", "Закрыть статистику")} onClick={onClose}>
          <CloseGlyph />
        </button>
      </div>
      <div className="kadr-stats-body">
        <table className="kadr-stats-table">
          <tbody ref={rowsRef} data-testid="kadr-stats-rows" />
        </table>
      </div>
      <p className="kadr-stats-caption">
        {t("Refreshed every 500 ms from the live <video> element", "Обновляется каждые 500 мс из живого элемента <video>")}
      </p>
    </aside>
  );
}

/** Writes the snapshot into the stats table DOM without React re-rendering the whole App. */
export function paintStatsRows(tbody: HTMLTableSectionElement, s: PlayerStatsSnapshot, ru: boolean) {
  const rows = buildStatsRows(s, ru);
  const existing = tbody.children;
  if (existing.length !== rows.length) {
    tbody.textContent = "";
    for (const [key, label] of rows) {
      const tr = document.createElement("tr");
      tr.dataset.k = key;
      const th = document.createElement("th");
      th.scope = "row";
      th.textContent = label;
      const td = document.createElement("td");
      tr.append(th, td);
      tbody.append(tr);
    }
  }
  rows.forEach(([, , value], i) => {
    const td = tbody.children[i]?.lastElementChild;
    if (td && td.textContent !== value) td.textContent = value;
  });
}

/* ------------------------------------------------------------------ */
/* A-B loop + bookmarks strip (top-right of the OSD)                   */
/* ------------------------------------------------------------------ */

export type AbRange = { aMs: number | null; bMs: number | null };

type StripProps = {
  ru: boolean;
  t: (en: string, ru: string) => string;
  ab: AbRange;
  /** toast line, e.g. "Метка A — 0:12.4" */
  notice: string;
  statsOpen: boolean;
  bookmarksCount: number;
  bookmarksOpen: boolean;
  bookmarksToggleRef?: RefObject<HTMLButtonElement | null>;
  statsToggleRef?: RefObject<HTMLButtonElement | null>;
  onMarkA: () => void;
  onMarkB: () => void;
  onResetAb: () => void;
  onAddBookmark: () => void;
  onToggleBookmarks: () => void;
  onToggleStats: () => void;
  onInteract?: () => void;
};

export function HooksStrip({
  ru,
  t,
  ab,
  notice,
  statsOpen,
  bookmarksCount,
  bookmarksOpen,
  bookmarksToggleRef,
  statsToggleRef,
  onMarkA,
  onMarkB,
  onResetAb,
  onAddBookmark,
  onToggleBookmarks,
  onToggleStats,
  onInteract,
}: StripProps) {
  const loopMs = ab.aMs != null && ab.bMs != null ? ab.bMs - ab.aMs : 0;
  const stop = (e: React.SyntheticEvent) => { e.stopPropagation(); onInteract?.(); };
  return (
    <div
      className="kadr-hooks"
      lang={ru ? "ru" : "en"}
      role="toolbar"
      aria-label={t("For geeks: A-B loop and bookmarks", "Для гиков: повтор A–B и закладки")}
      data-testid="kadr-hooks"
      onClick={stop}
      onDoubleClick={stop}
      onPointerDown={stop}
      onPointerMove={(e) => { e.stopPropagation(); onInteract?.(); }}
    >
      <div className="kadr-hooks-group" role="group" aria-label={t("A-B repeat", "Повтор A–B")}>
        <span className="kadr-hooks-label">{t("A–B", "A–B")}</span>
        <button
          type="button"
          className={"kadr-hooks-btn" + (ab.aMs != null ? " is-set-a" : "")}
          data-ab="a"
          aria-pressed={ab.aMs != null}
          aria-label={ab.aMs != null ? t(`Point A is set at ${(ab.aMs / 1000).toFixed(1)} s. Press to move it to the current time`, `Точка A задана на ${(ab.aMs / 1000).toFixed(1)} с. Нажмите, чтобы перенести её на текущее время`) : t("Remember A — start of the loop", "Запомнить A — начало повтора")}
          title={t("Remember A (Shift+A) — loop start", "Запомнить A (Shift+A) — начало повтора")}
          onClick={onMarkA}
        >
          <span className="kadr-hooks-dot is-a" aria-hidden="true" />
          <span className="kadr-hooks-btn-name">A</span>
          <span className="kadr-hooks-btn-val">{ab.aMs != null ? fmtMark(ab.aMs) : "—"}</span>
        </button>
        <button
          type="button"
          className={"kadr-hooks-btn" + (ab.bMs != null ? " is-set-b" : "")}
          data-ab="b"
          aria-pressed={ab.bMs != null}
          aria-label={ab.bMs != null ? t(`Point B is set at ${(ab.bMs / 1000).toFixed(1)} s. Press to move it to the current time`, `Точка B задана на ${(ab.bMs / 1000).toFixed(1)} с. Нажмите, чтобы перенести её на текущее время`) : t("Remember B — end of the loop; playback jumps back to A", "Запомнить B — конец повтора; по достижении плеер вернётся к A")}
          title={t("Remember B (Shift+B) — loop end", "Запомнить B (Shift+B) — конец повтора")}
          onClick={onMarkB}
        >
          <span className="kadr-hooks-dot is-b" aria-hidden="true" />
          <span className="kadr-hooks-btn-name">B</span>
          <span className="kadr-hooks-btn-val">{ab.bMs != null ? fmtMark(ab.bMs) : "—"}</span>
        </button>
        <button
          type="button"
          className="kadr-hooks-btn is-reset"
          data-ab="reset"
          disabled={ab.aMs == null && ab.bMs == null}
          aria-label={t("Reset A-B loop", "Сбросить повтор A–B")}
          title={t("Reset A-B (Shift+X)", "Сбросить A–B (Shift+X)")}
          onClick={onResetAb}
        >
          {t("Reset", "Сброс")}
        </button>
        {ab.aMs != null && ab.bMs != null && (
          <span className="kadr-hooks-loop" data-loop-ms={loopMs} title={t("Loop length", "Длина петли")}>
            ↻ {fmtMark(loopMs)}
          </span>
        )}
      </div>
      <span className="kadr-hooks-sep" aria-hidden="true" />
      <button
        type="button"
        className="kadr-hooks-btn is-accent"
        data-hook="bookmark-add"
        aria-label={t("Add bookmark at the current time (Shift+D)", "Добавить закладку на текущее время (Shift+D)")}
        title={t("Bookmark at the current time (Shift+D)", "Закладка на текущее время (Shift+D)")}
        onClick={onAddBookmark}
      >
        <span aria-hidden="true" className="kadr-hooks-plus">＋</span>
        <span className="kadr-hooks-btn-label">{t("Bookmark", "Закладка")}</span>
      </button>
      <button
        type="button"
        ref={bookmarksToggleRef}
        className={"kadr-hooks-btn" + (bookmarksOpen ? " is-open" : "")}
        data-hook="bookmarks-toggle"
        aria-expanded={bookmarksOpen}
        aria-controls="kadr-bookmarks"
        aria-label={t(`Bookmarks: ${bookmarksCount}. Show the list`, `Закладки: ${bookmarksCount}. Показать список`)}
        title={t("Show the bookmark list", "Показать список закладок")}
        onClick={onToggleBookmarks}
      >
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
          <path d="M4 2.5h8a.5.5 0 01.5.5v10.2L8 10.4l-4.5 2.8V3a.5.5 0 01.5-.5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        </svg>
        <span>{t("Bookmarks", "Закладки")}</span>
        <span className="kadr-hooks-count">{bookmarksCount}</span>
      </button>
      <button
        type="button"
        ref={statsToggleRef}
        className={"kadr-hooks-btn" + (statsOpen ? " is-open" : "")}
        data-hook="stats-toggle"
        aria-pressed={statsOpen}
        aria-controls="kadr-stats-panel"
        aria-keyshortcuts="Shift+I"
        aria-label={statsOpen ? t("Hide playback statistics", "Скрыть статистику воспроизведения") : t("Show playback statistics", "Показать статистику воспроизведения")}
        title={t("Playback statistics (Shift+I) — resolution, frames, buffer, TTFB, HLS level", "Статистика воспроизведения (Shift+I) — разрешение, кадры, буфер, TTFB, HLS-уровень")}
        onClick={onToggleStats}
      >
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
          <path d="M2.5 13V8.5M6.2 13V5.5M9.8 13V7.5M13.5 13V3" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
        <span>{t("Stats", "Статистика")}</span>
      </button>
      <span className="kadr-hooks-notice" role="status" aria-live="polite">{notice}</span>
    </div>
  );
}

/** Compact clock for A/B marks: m:ss.t */
export function fmtMark(ms: number): string {
  const total = Math.max(0, ms);
  const m = Math.floor(total / 60000);
  const s = (total % 60000) / 1000;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

/* ------------------------------------------------------------------ */
/* Bookmarks list («Закладки»)                                         */
/* ------------------------------------------------------------------ */

export type BookmarkItem = {
  id: number;
  title_id?: string;
  source_id?: string | null;
  episode_id?: string | null;
  time_ms: number;
  note?: string | null;
  created_at?: string;
};

type BookmarkListProps = {
  open: boolean;
  ru: boolean;
  t: (en: string, ru: string) => string;
  items: BookmarkItem[];
  loading: boolean;
  busy: boolean;
  error: string;
  currentMs: number;
  durationSec: number;
  /** source/episode of the live player: bookmarks of other episodes are shown dimmed as foreign */
  currentSource: string;
  onSeek: (timeMs: number) => void;
  onDelete: (id: number) => void;
  onClose: (restoreFocus?: boolean) => void;
  onInteract?: () => void;
};

export function BookmarkList({
  open,
  ru,
  t,
  items,
  loading,
  busy,
  error,
  currentMs,
  durationSec,
  currentSource,
  onSeek,
  onDelete,
  onClose,
  onInteract,
}: BookmarkListProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [confirmId, setConfirmId] = useState<number | null>(null);
  useEffect(() => {
    if (!open) { setConfirmId(null); return; }
    const id = window.requestAnimationFrame(() => {
      panelRef.current?.querySelector<HTMLElement>(".kadr-bm-line")?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(id);
  }, [open]);
  if (!open) return null;
  const sorted = items.slice().sort((a, b) => a.time_ms - b.time_ms || a.id - b.id);
  const stop = (e: React.SyntheticEvent) => { e.stopPropagation(); onInteract?.(); };
  return (
    <div
      className="kadr-bm"
      id="kadr-bookmarks"
      lang={ru ? "ru" : "en"}
      role="dialog"
      aria-modal="false"
      aria-labelledby="kadr-bm-title"
      ref={panelRef}
      data-testid="kadr-bookmarks"
      onClick={stop}
      onDoubleClick={stop}
      onPointerDown={stop}
      onPointerMove={(e) => { e.stopPropagation(); onInteract?.(); }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose(true);
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          const lines = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(".kadr-bm-line, .kadr-bm-del:not(:disabled)") ?? []);
          const cur = lines.indexOf(document.activeElement as HTMLElement);
          if (cur >= 0) {
            e.preventDefault();
            e.stopPropagation();
            lines[(cur + (e.key === "ArrowDown" ? 1 : -1) + lines.length) % lines.length]?.focus();
          }
        }
      }}
    >
      <header className="kadr-bm-head">
        <div className="kadr-bm-headtext">
          <span className="kadr-bm-kicker">{t("Timeline", "Таймлайн")}</span>
          <h3 className="kadr-bm-title" id="kadr-bm-title">
            {t("Bookmarks", "Закладки")}
            <span className="kadr-bm-total">{sorted.length}</span>
          </h3>
        </div>
        <button
          type="button"
          className="kadr-bm-close"
          aria-label={t("Close bookmarks", "Закрыть список закладок")}
          onClick={() => onClose(true)}
        >
          <CloseGlyph />
        </button>
      </header>
      {error && (
        <p className="kadr-bm-error" role="alert">{error}</p>
      )}
      {loading && sorted.length === 0 ? (
        <p className="kadr-bm-empty">{t("Loading bookmarks…", "Загружаем закладки…")}</p>
      ) : sorted.length === 0 ? (
        <div className="kadr-bm-empty">
          <b>{t("No bookmarks yet", "Закладок пока нет")}</b>
          <p>
            {t(
              "Press “＋ Bookmark” on the current frame (or Shift+D) — the moment is saved on the server with a timecode and a marker on the seek bar.",
              "Нажмите «＋ Закладка» на нужном кадре (или Shift+D) — момент сохранится на сервере с таймкодом и меткой на шкале перемотки.",
            )}
          </p>
        </div>
      ) : (
        <ul className="kadr-bm-list" role="list">
          {sorted.map((bm) => {
            const foreign = Boolean(currentSource && bm.source_id && bm.source_id !== currentSource);
            const near = Math.abs(bm.time_ms - currentMs) <= 1500;
            const pct = durationSec > 0 ? Math.max(0, Math.min(100, (bm.time_ms / (durationSec * 1000)) * 100)) : null;
            const confirming = confirmId === bm.id;
            return (
              <li key={bm.id} className={"kadr-bm-item" + (near ? " is-near" : "") + (foreign ? " is-foreign" : "")} data-bm-id={bm.id} data-bm-ms={bm.time_ms}>
                <button
                  type="button"
                  className="kadr-bm-line"
                  aria-label={t(
                    `Go to bookmark ${fmtMark(bm.time_ms)}${bm.note ? " — " + bm.note : ""}${foreign ? " (another episode)" : ""}`,
                    `Перейти к закладке ${fmtMark(bm.time_ms)}${bm.note ? " — " + bm.note : ""}${foreign ? " (другая серия)" : ""}`,
                  )}
                  title={t("Jump to this bookmark", "Перейти к закладке")}
                  onClick={() => onSeek(bm.time_ms)}
                >
                  <span className="kadr-bm-marker" aria-hidden="true" />
                  <span className="kadr-bm-main">
                    <span className="kadr-bm-time">{fmtMark(bm.time_ms)}</span>
                    {bm.note ? (
                      <span className="kadr-bm-note">{bm.note}</span>
                    ) : (
                      <span className="kadr-bm-note is-empty">{t("Bookmark", "Закладка")}</span>
                    )}
                  </span>
                  <span className="kadr-bm-meta">
                    {foreign
                      ? t("another episode", "другая серия")
                      : pct != null
                        ? `${Math.round(pct)}%`
                        : ""}
                  </span>
                </button>
                <button
                  type="button"
                  className={"kadr-bm-del" + (confirming ? " is-confirm" : "")}
                  disabled={busy}
                  aria-label={confirming ? t("Press again to delete the bookmark", "Нажмите ещё раз, чтобы удалить закладку") : t(`Delete bookmark ${fmtMark(bm.time_ms)}`, `Удалить закладку ${fmtMark(bm.time_ms)}`)}
                  title={confirming ? t("Press again to delete", "Нажмите ещё раз для удаления") : t("Delete bookmark", "Удалить закладку")}
                  onClick={() => {
                    if (confirming) {
                      setConfirmId(null);
                      onDelete(bm.id);
                    } else {
                      setConfirmId(bm.id);
                    }
                  }}
                >
                  {confirming ? t("Delete?", "Удалить?") : <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d="M3.5 4.5h9M6.3 4.5V3.2h3.4v1.3M4.6 4.5l.6 8.3h5.6l.6-8.3M6.7 7v3.6M9.3 7v3.6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <footer className="kadr-bm-foot">
        <span>{t("Click a timecode to jump", "Клик по таймкоду — переход")}</span>
        <span>{t("Shift+D adds a bookmark", "Shift+D — добавить закладку")}</span>
      </footer>
    </div>
  );
}

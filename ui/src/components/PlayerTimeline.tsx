// KADR · player timeline extras (task-70 / R11–R13): chapter marks on the seek rail,
// preview bubble (trickplay sprite tile or just the timecode), buffered-ahead bar and
// chapter title HUD. Fetching lives in App.tsx; this file is presentation + tiny helpers.
import { useEffect, useRef, useState, type RefObject } from "react";

export type TimelineChapter = { start_ms: number; title: string; end_ms?: number | null };
export type TimelineSegment = { kind: string; start_ms: number; end_ms: number; source: string; title?: string | null };
export type TrickplayTile = { sheet: number; start_ms: number; end_ms: number; x: number; y: number; w: number; h: number };
export type TrickplayInfo = {
  status: "ready" | "pending" | "unavailable" | string;
  vtt_url?: string;
  sheets?: string[];
  tiles?: TrickplayTile[];
  reason?: string | null;
  tile_w?: number;
  tile_h?: number;
  cols?: number;
  rows?: number;
};
export type BufferedRange = { start: number; end: number };

export function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  const r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

/** Buffered ranges clipped to [pos, duration] — the "ahead of playhead" portion of video.buffered. */
export function bufferedAhead(ranges: BufferedRange[], pos: number, duration: number): BufferedRange[] {
  const total = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const out: BufferedRange[] = [];
  for (const r of ranges) {
    if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end <= pos) continue;
    const start = Math.max(pos, r.start);
    const end = total > 0 ? Math.min(total, r.end) : r.end;
    if (end <= start) continue;
    const last = out[out.length - 1];
    if (last && start <= last.end + 0.25) last.end = Math.max(last.end, end);
    else out.push({ start, end });
  }
  return out;
}

/** Chapter containing `pos` (or null when pos is before the first chapter). */
export function chapterAt(chapters: TimelineChapter[], pos: number): TimelineChapter | null {
  let cur: TimelineChapter | null = null;
  for (const ch of chapters) {
    if (ch.start_ms / 1000 <= pos + 0.001) cur = ch;
    else break;
  }
  return cur;
}

/** Next / previous chapter start from `pos` (seconds), for Ctrl+→ / Ctrl+←. */
export function chapterJumpTarget(chapters: TimelineChapter[], pos: number, dir: 1 | -1): number | null {
  if (!chapters.length) return null;
  if (dir > 0) {
    for (const ch of chapters) {
      const t = ch.start_ms / 1000;
      if (t > pos + 0.4) return t;
    }
    return null;
  }
  let target: number | null = null;
  for (const ch of chapters) {
    const t = ch.start_ms / 1000;
    if (t < pos - 0.4) target = t;
    else break;
  }
  return target ?? 0;
}

export const PREVIEW_W = 186;

export type PreviewGeometry = { spriteUrl: string; tile: TrickplayTile; bgX: number; bgY: number; bgW: number; bgH: number };

/** Geometry of the sprite tile that covers `time` seconds; null until trickplay is ready. */
export function previewFor(info: TrickplayInfo | null, time: number): PreviewGeometry | null {
  if (!info || info.status !== "ready" || !info.tiles?.length || !info.sheets?.length) return null;
  const tiles = info.tiles;
  let tile = tiles.find((t) => time * 1000 >= t.start_ms && time * 1000 < t.end_ms);
  if (!tile) tile = time * 1000 >= tiles[tiles.length - 1].start_ms ? tiles[tiles.length - 1] : tiles[0];
  const src = info.sheets[tile.sheet];
  if (!src || !tile.w || !tile.h) return null;
  // The server sprite is a 5×5 grid of 160×90 tiles (800×450 px) scaled to the preview width. A partial last sheet
  // has fewer tiles, but because we anchor with background-position (tile offset × scale) the empty area is never
  // shown; the element's own overflow:hidden clips the rest. So no data-dependent row math is needed here.
  const scale = PREVIEW_W / tile.w;
  return {
    spriteUrl: src,
    tile,
    bgX: -tile.x * scale,
    bgY: -tile.y * scale,
    bgW: tile.w * 5 * scale,
    bgH: tile.h * 5 * scale,
  };
}

/** Chapter marks rendered inside the seek track (percentage positions). */
export function SeekMarks({ chapters, duration }: { chapters: TimelineChapter[]; duration: number }) {
  if (!chapters.length || !(duration > 0)) return null;
  const total = duration * 1000;
  const marks = chapters.filter((c) => c.start_ms > 0 && c.start_ms < total);
  if (!marks.length) return null;
  return (
    <span className="pe-chapters" aria-hidden="true">
      {marks.map((c) => (
        <i key={c.start_ms} className="pe-chapter-mark" style={{ left: `${(c.start_ms / total) * 100}%` }} />
      ))}
    </span>
  );
}

type LayerProps = {
  trackRef: RefObject<HTMLElement | null>;
  duration: number;
  pos: number;
  chapters: TimelineChapter[];
  trickplay: TrickplayInfo | null;
  buffered: BufferedRange[];
  /** Text for the bubble's chapter line while nothing is hovered (keyboard scrubbing). */
  keyboardHint?: string;
};

type Hover = { anchorX: number; parentLeft: number; time: number; keyboard?: boolean };
/** Anchor X (viewport px) clamped so a PREVIEW_W-wide bubble stays inside the track, the viewport and the player; when the track is narrower than the bubble it is centred. */
function anchorFor(trackLeft: number, trackWidth: number, parentLeft: number, clientX: number): { anchorX: number; parentLeft: number } {
    const half = PREVIEW_W / 2 + 6;
    const viewW = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : trackLeft + trackWidth;
    const min = Math.max(trackLeft, 0) + half;
    const max = Math.min(trackLeft + trackWidth, viewW) - half;
    const anchorX = max > min ? Math.min(Math.max(clientX, min), max) : (min + max) / 2;
    return { anchorX, parentLeft };
}

/**
 * Self-contained preview layer: pointer/focus listeners live here so hover never re-renders App.
 * Delay ~150 ms before the first bubble; afterwards it follows the cursor (rAF-throttled).
 * Position is clamped to the track bounds so the bubble never overflows the player edge.
 */
export function SeekPreviewLayer({ trackRef, duration, pos, chapters, trickplay, buffered, keyboardHint = "" }: LayerProps) {
  const [hover, setHover] = useState<Hover | null>(null);
  const dataRef = useRef({ duration, pos, chapters, trickplay, buffered });
  dataRef.current = { duration, pos, chapters, trickplay, buffered };
  const hoverRef = useRef<Hover | null>(null);
  hoverRef.current = hover;
  const timer = useRef(0);
  const raf = useRef(0);
  const pending = useRef<Hover | null>(null);

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const flush = () => {
      raf.current = 0;
      if (pending.current) setHover(pending.current);
    };
    const queue = (h: Hover) => {
      pending.current = h;
      if (!raf.current) raf.current = window.requestAnimationFrame(flush);
    };
    const fromEvent = (clientX: number): Hover | null => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0) return null;
      const ratio = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
      const total = dataRef.current.duration > 0 ? dataRef.current.duration : 0;
      const parentLeft = el.parentElement?.getBoundingClientRect().left ?? r.left;
      const { anchorX } = anchorFor(r.left, r.width, parentLeft, clientX);
      return { anchorX, parentLeft, time: ratio * total };
    };
    const arm = (h: Hover) => {
      if (hoverRef.current && !hoverRef.current.keyboard) {
        queue(h);
        return;
      }
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => queue(h), 150);
    };
    const onMove = (e: PointerEvent) => {
      // Touch has its own gesture scrubber; the preview bubble is for mouse/pen hover.
      if (e.pointerType === "touch") return;
      const h = fromEvent(e.clientX);
      if (h) arm(h);
    };
    const onLeave = () => {
      window.clearTimeout(timer.current);
      pending.current = null;
      setHover(null);
    };
    const onFocus = () => {
      const total = dataRef.current.duration > 0 ? dataRef.current.duration : 0;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || total <= 0) return;
      const ratio = Math.min(1, Math.max(0, dataRef.current.pos / total));
      const { anchorX, parentLeft } = anchorFor(r.left, r.width, el.parentElement?.getBoundingClientRect().left ?? r.left, r.left + ratio * r.width);
      setHover({ anchorX, parentLeft, time: ratio * total, keyboard: true });
    };
    const onBlur = () => onLeave();
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerleave", onLeave);
    el.addEventListener("pointercancel", onLeave);
    el.addEventListener("focus", onFocus);
    el.addEventListener("blur", onBlur);
    return () => {
      window.clearTimeout(timer.current);
      if (raf.current) window.cancelAnimationFrame(raf.current);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", onLeave);
      el.removeEventListener("pointercancel", onLeave);
      el.removeEventListener("focus", onFocus);
      el.removeEventListener("blur", onBlur);
    };
  }, [trackRef]);

  // The keyboard-scrub hint (chapter name) also opens the timecode bubble when nothing is hovered.
  const keyboard = !hover && keyboardHint ? true : false;
  const time = hover ? hover.time : pos;
  const preview = previewFor(trickplay, time);
  const chap = chapterAt(chapters, time);
  // The buffered-ahead bar itself is rendered by App inside `.pe-seek-track` (so it lines up with the rail, not with
  // the timecode labels); this layer only positions the preview bubble relative to `.pe-seek`.
  // Bubble anchor: viewport px relative to the preview layer's positioned parent (.pe-seek, position:relative);
  // already clamped to the track/viewport by anchorFor(), so a 186px bubble never overflows a 390px screen.
  const anchorPx = hover ? hover.anchorX - hover.parentLeft : 0;

  return (
    <>
      {hover || keyboard ? (
        <span className={"pe-seek-preview" + (preview ? " has-sprite" : "") + (hover?.keyboard ? " is-keyboard" : "")} role="presentation" aria-hidden="true">
          <span className="pe-preview-anchor" style={{ left: `${anchorPx}px` }}>
            {preview ? (
              <span
                className="pe-preview-tile"
                style={{
                  backgroundImage: `url("${preview.spriteUrl}")`,
                  backgroundPosition: `${preview.bgX}px ${preview.bgY}px`,
                  backgroundSize: `${preview.bgW}px ${preview.bgH}px`,
                }}
              />
            ) : (
              <span className="pe-preview-tile pe-preview-empty">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                  <rect x="3" y="5" width="18" height="14" rx="2.5" />
                  <path d="M10 9.2v5.6l4.6-2.8z" fill="currentColor" stroke="none" />
                </svg>
                <em>{trickplay?.status === "pending" ? "…" : "—"}</em>
              </span>
            )}
            <span className="pe-preview-meta">
              <b>{fmtClock(time)}</b>
              {(hover ? chap?.title : keyboardHint || chap?.title) ? <i>{hover ? chap?.title : keyboardHint || chap?.title}</i> : null}
            </span>
          </span>
        </span>
      ) : null}
    </>
  );
}

/** Chapter title HUD (top-left) shown briefly when jumping between chapters or seeking to a digit. */
export function ChapterHud({ title }: { title: string }) {
  if (!title) return null;
  return (
    <div className="pe-chapter-hud" role="status" aria-live="polite">
      <span>{title}</span>
    </div>
  );
}

export type TimelineData = { chapters: TimelineChapter[]; segments: TimelineSegment[]; trickplay: TrickplayInfo | null };
export const EMPTY_TIMELINE: TimelineData = { chapters: [], segments: [], trickplay: null };

/** Runtime shape guard for GET /api/play/{id}/timeline (older servers return 404 → empty). */
export function normalizeTimeline(raw: unknown): TimelineData {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const chapters: TimelineChapter[] = Array.isArray(src.chapters)
    ? (src.chapters as unknown[])
        .map((c) => c as Record<string, unknown>)
        .filter((c) => c && typeof c.start_ms === "number" && Number.isFinite(c.start_ms))
        .map((c) => ({ start_ms: Math.max(0, c.start_ms as number), title: typeof c.title === "string" ? c.title : "", end_ms: typeof c.end_ms === "number" ? c.end_ms : null }))
        .sort((a, b) => a.start_ms - b.start_ms)
    : [];
  const segments: TimelineSegment[] = Array.isArray(src.segments)
    ? (src.segments as unknown[])
        .map((s) => s as Record<string, unknown>)
        .filter((s) => s && typeof s.kind === "string" && typeof s.start_ms === "number" && typeof s.end_ms === "number" && (s.end_ms as number) > (s.start_ms as number))
        .map((s) => ({ kind: String(s.kind), start_ms: s.start_ms as number, end_ms: s.end_ms as number, source: typeof s.source === "string" ? s.source : "", title: typeof s.title === "string" ? s.title : null }))
    : [];
  let trickplay: TrickplayInfo | null = null;
  if (src.trickplay && typeof src.trickplay === "object") {
    const t = src.trickplay as Record<string, unknown>;
    trickplay = {
      status: typeof t.status === "string" ? t.status : "unavailable",
      vtt_url: typeof t.vtt_url === "string" ? t.vtt_url : undefined,
      sheets: Array.isArray(t.sheets) ? (t.sheets as unknown[]).filter((x): x is string => typeof x === "string") : [],
      tiles: Array.isArray(t.tiles) ? (t.tiles as unknown[]).map((x) => x as TrickplayTile).filter((x) => x && typeof x.sheet === "number" && typeof x.start_ms === "number") : [],
      reason: typeof t.reason === "string" ? t.reason : null,
      tile_w: typeof t.tile_w === "number" ? t.tile_w : undefined,
      tile_h: typeof t.tile_h === "number" ? t.tile_h : undefined,
      cols: typeof t.cols === "number" ? t.cols : undefined,
      rows: typeof t.rows === "number" ? t.rows : undefined,
    };
  }
  return { chapters, segments, trickplay };
}

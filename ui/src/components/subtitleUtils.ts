// KADR · task-69 subtitle helpers shared by SubtitleMenu, TranscriptPanel and the
// player overlay: cue parsing, active-cue lookup with sync offset, search with
// `ё`→`е` folding and highlight ranges. No React / DOM dependencies.

export type SubtitleCue = { startMs: number; endMs: number; text: string };
export type SubtitleUiType = "subtitles" | "captions" | "descriptions";

/** Offset semantics: positive = subtitles appear LATER (shift right along the timeline). */
export function effectiveCueTime(videoTimeSec: number, offsetMs: number): number {
  return videoTimeSec - offsetMs / 1000;
}

/** Index of the cue displayed at `videoTimeSec` (with offset applied), or -1. */
export function findActiveCueIndex(
  cues: readonly SubtitleCue[],
  videoTimeSec: number,
  offsetMs: number,
): number {
  if (!Number.isFinite(videoTimeSec)) return -1;
  const t = effectiveCueTime(videoTimeSec, offsetMs) * 1000;
  // Last cue whose start has been reached wins when several overlap (top-most cue).
  let best = -1;
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (cue.startMs <= t && t < cue.endMs) best = i;
    if (cue.startMs > t && best >= 0) break;
  }
  return best;
}

/** All cues active at `videoTimeSec` (overlapping cues are stacked like native rendering). */
export function activeCuesAt(
  cues: readonly SubtitleCue[],
  videoTimeSec: number,
  offsetMs: number,
): SubtitleCue[] {
  if (!Number.isFinite(videoTimeSec)) return [];
  const t = effectiveCueTime(videoTimeSec, offsetMs) * 1000;
  const out: SubtitleCue[] = [];
  for (const cue of cues) {
    if (cue.startMs > t) break;
    if (cue.startMs <= t && t < cue.endMs) out.push(cue);
  }
  return out;
}

/** Normalized search form: lowercase, ё→е, whitespace runs collapsed, trimmed. */
export function normalizeSubtitleSearch(input: string): string {
  return input.toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
}

/** Parse the normalized WebVTT we serve (`WEBVTT` header, `HH:MM:SS.mmm --> ...`, blank-line separated). */
export function parseVtt(text: string): SubtitleCue[] {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const blocks = source.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    let timing = -1;
    for (let i = 0; i < lines.length && i < 2; i++) {
      if (lines[i].includes("-->")) {
        timing = i;
        break;
      }
    }
    if (timing < 0) continue;
    const m = /(\d+):(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d+):(\d{2}):(\d{2})[.,](\d{1,3})/.exec(lines[timing]);
    if (!m) continue;
    const toMs = (h: string, mi: string, s: string, frac: string) =>
      (Number(h) * 3600 + Number(mi) * 60 + Number(s)) * 1000 + Number(frac.padEnd(3, "0"));
    const startMs = toMs(m[1], m[2], m[3], m[4]);
    const endMs = toMs(m[5], m[6], m[7], m[8]);
    if (!(endMs > startMs)) continue;
    const raw = decodeVttEntities(lines.slice(timing + 1).join("\n").trim());
    if (!raw) continue;
    cues.push({ startMs, endMs, text: raw });
  }
  return cues;
}

function decodeVttEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, "\u00a0")
    .replace(/&lrm;/g, "\u200e")
    .replace(/&rlm;/g, "\u200f")
    .replace(/&amp;/g, "&");
}

export type HighlightPart = { text: string; hit: boolean };

/**
 * Split `text` into highlighted / plain segments for every (possibly overlapping)
 * case-insensitive occurrence of `query` in `text` (folded ё→е, whitespace
 * runs treated as one space). Offsets always index the original text.
 */
export function highlightParts(text: string, query: string): HighlightPart[] {
  const needle = normalizeSubtitleSearch(query);
  if (!needle || !text) return [{ text, hit: false }];
  // normalized haystack + mapping to original offsets
  let hay = "";
  const map: { normEnd: number; origStart: number; origEnd: number }[] = [];
  let prevSpace = false;
  for (let i = 0; i < text.length; ) {
    const ch = text.codePointAt(i)!;
    const width = ch > 0xffff ? 2 : 1;
    const s = text.slice(i, i + width);
    const isWs = /\s/.test(s);
    if (isWs) {
      if (!(prevSpace || hay === "")) {
        prevSpace = true;
        hay += " ";
        map.push({ normEnd: hay.length, origStart: i, origEnd: i + width });
      }
    } else {
      prevSpace = false;
      hay += s.toLowerCase().replace(/ё/g, "е");
      map.push({ normEnd: hay.length, origStart: i, origEnd: i + width });
    }
    i += width;
  }
  while (hay.endsWith(" ")) {
    hay = hay.slice(0, -1);
    map.pop();
  }
  const ranges: Array<[number, number]> = [];
  let from = 0;
  while (from <= hay.length - needle.length) {
    const pos = hay.indexOf(needle, from);
    if (pos < 0) break;
    const start = pos;
    const end = pos + needle.length;
    let first = 0;
    while (first < map.length && map[first].normEnd <= start) first++;
    let last = first;
    while (last < map.length && map[last].normEnd <= end) last++;
    if (first < map.length && first < last) ranges.push([map[first].origStart, map[last - 1].origEnd]);
    from = pos + 1;
  }
  if (!ranges.length) return [{ text, hit: false }];
  // merge overlapping ranges
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const top = merged[merged.length - 1];
    if (top && r[0] <= top[1]) top[1] = Math.max(top[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) parts.push({ text: text.slice(cursor, s), hit: false });
    parts.push({ text: text.slice(s, e), hit: true });
    cursor = e;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
  return parts;
}

export type IndexedCue = SubtitleCue & { index: number; norm: string };

export function indexCues(cues: readonly SubtitleCue[]): IndexedCue[] {
  return cues.map((cue, index) => ({ ...cue, index, norm: normalizeSubtitleSearch(cue.text) }));
}

/** Filter indexed cues by normalized query; empty query returns everything. */
export function filterIndexedCues(indexed: readonly IndexedCue[], query: string): IndexedCue[] {
  const needle = normalizeSubtitleSearch(query);
  if (!needle) return indexed.slice();
  return indexed.filter((cue) => cue.norm.includes(needle));
}

/** mm:ss / h:mm:ss timecode (with optional tenths). */
export function formatTimecode(ms: number, withTenths = false): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const tenths = Math.floor((total % 1000) / 100);
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  const ss = String(s).padStart(2, "0");
  const base = `${h > 0 ? `${h}:` : ""}${mm}:${ss}`;
  return withTenths ? `${base}.${tenths}` : base;
}

/** Offset label for the menu: "0 мс", "+300 мс", "−200 мс" (true minus sign). */
export function formatOffsetMs(ms: number, ru: boolean): string {
  if (!ms) return ru ? "0 мс" : "0 ms";
  const sign = ms > 0 ? "+" : "−";
  return `${sign}${Math.abs(ms)} ${ru ? "мс" : "ms"}`;
}

/** Type label for track rows: "SDH", "CC", "AD" or "" (plain subtitles). */
export function trackTypeBadge(track: {
  type?: string;
  sdh?: boolean;
  label?: string;
  language?: string;
}): "SDH" | "CC" | "AD" | "" {
  const label = (track.label || "").toLowerCase();
  if (track.type === "descriptions") return "AD";
  if (track.type === "captions") {
    if (track.sdh || /\bsdh\b/.test(label)) return "SDH";
    return "CC";
  }
  if (track.type === "subtitles" || track.type === undefined) {
    // legacy servers without `type`: fall back to flags in the label
    if (track.sdh || /\bsdh\b/.test(label)) return "SDH";
    if (/\bcc\b|hearing impaired|для слабослышащих/.test(label)) return "CC";
    if (/audio description|тифлокомментар/.test(label)) return "AD";
  }
  return "";
}

/** Language code for the row: explicit language, else label's first token, else "SUB". */
export function trackLanguage(track: { language?: string; label?: string }): string {
  const lang = (track.language || "").trim();
  if (lang) return lang.toUpperCase();
  const first = (track.label || "").split(/[·|/(]/)[0].trim();
  return (first || "SUB").toUpperCase();
}

/** Human language name for a code (RU/EN interface), fallback to the code itself. */
export function languageName(code: string, ru: boolean): string {
  const base = (code || "").toLowerCase().split("-")[0];
  const names: Record<string, [string, string]> = {
    ru: ["Russian", "Русский"],
    en: ["English", "Английский"],
    uk: ["Ukrainian", "Украинский"],
    de: ["German", "Немецкий"],
    fr: ["French", "Французский"],
    es: ["Spanish", "Испанский"],
    it: ["Italian", "Итальянский"],
    ja: ["Japanese", "Японский"],
    ko: ["Korean", "Корейский"],
    zh: ["Chinese", "Китайский"],
    und: ["Unknown", "Неизвестный"],
  };
  const hit = names[base];
  return hit ? hit[ru ? 1 : 0] : code.toUpperCase();
}

/** Display label of a track: "RU · SDH", "EN · CC", "RU" (forced → "RU · Forced"). */
export function trackRowLabel(track: {
  type?: string;
  sdh?: boolean;
  label?: string;
  language?: string;
  forced?: boolean;
}, ru: boolean): string {
  const lang = trackLanguage(track);
  const badge = trackTypeBadge(track);
  const forced = track.forced ? (ru ? " · принудительные" : " · Forced") : "";
  return badge ? `${lang} · ${badge}${forced}` : `${lang}${forced}`;
}

/** CSS `kind` for a native <track>: HTML maps SDH/CC to "captions" and AD to "descriptions". */
export function trackKind(track: { type?: string; sdh?: boolean }): SubtitleUiType {
  if (track.type === "captions" || track.type === "descriptions" || track.type === "subtitles") return track.type;
  return "subtitles";
}

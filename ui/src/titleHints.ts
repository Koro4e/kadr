/**
 * titleHints — best-effort title cleanup for local titles that have no TMDB match yet.
 *
 * Scanned files that never matched TMDB arrive as a raw file stem
 * ("Big_Buck_Bunny_720_10s_1MB", "Some.Movie.2010.1080p.BluRay.x264"). The API then has
 * no year / genre / rating, and the UI shows the technical noise as the movie name.
 *
 * This module only DERIVES hints from a display string; it never invents metadata.
 * It is pure and dependency-free so it can be unit-tested with plain Node.
 */

export type TitleHints = {
  /** Cleaned, human-looking name (never empty: falls back to the trimmed input). */
  name: string;
  /** Release year when one is encoded in the name (1900..currentYear+1), else null. */
  year: number | null;
  /** Short technical marks worth showing instead of the raw noise: "720p", "1 MB", "10 с". */
  marks: string[];
  /** The input looked like a file/release name rather than a clean title. */
  noisy: boolean;
};

const EXTENSIONS = /\.(mp4|m4v|mkv|avi|mov|webm|wmv|mpg|mpeg|ts|m2ts|flv|ogv)$/i;

// Technical tokens that carry no meaning for a viewer and are not a part of a title.
const TECH_RE =
  /\b(480p|576p|720p?|1080p?|1440p|2160p|4320p|4k|8k|uhd|fullhd|hdrip|hdtv|hd|[bh]drip|bluray|blu-ray|bdremux|remux|webrip|web-dl|webdl|web|dvdrip|dvdscr|dvd|xvid|divx|x264|x265|h\.?264|h\.?265|hevc|avc|10bit|8bit|hdr10\+?|hdr|dovi|dv|truehd|dts(-hd)?|dts|aac(\d\.\d|\d\s\d)?|ac3|eac3|ddp?\d(?:\.\d|\s\d)|flac|atmos|proper|repack|extended|unrated|remastered|imax|multi|dual|yts|yify|rarbg|eztv|nxb|ntb|fgt|galaxyrg|extremlymtd|subtitled|subbed|dubbed|rus|eng|mkv)\b/i;

const YEAR_RE = /(?:^|[\s._\-([{])((?:19|20)\d{2})(?=$|[\s._\-)\]}])/g;
const SIZE_RE = /\b(\d+(?:[.,]\d+)?)\s?(kb|mb|gb|tb)\b/i;
const DURATION_RE = /(?:^|[\s._\-])(\d{1,3})\s?(s|sec|secs|seconds|m|min|mins|minutes|h|hr|hrs|hours)(?=$|[\s._\-])/i;

/** Replace separators used in release names (dots/underscores) with spaces, keeping existing spaces. */
function humanizeSeparators(input: string): string {
  const trimmed = input.trim();
  // Scene-style "Some.Movie.Name" (several dots, no spaces between words) -> spaces.
  if ((trimmed.match(/\./g) || []).length >= 2 && !/\s/.test(trimmed)) {
    return trimmed.replace(/[._]+/g, " ").replace(/\s+/g, " ");
  }
  return trimmed.replace(/_+/g, " ").replace(/\s+/g, " ");
}

/** Remove bracketed technical groups like [1080p], (x264), {YTS} when they carry no title words. */
function stripTechBrackets(input: string): string {
  return input.replace(/[[({][^[\](){}]{0,40}[\])}]/g, (group) => {
    const inner = group.slice(1, -1).trim();
    if (!inner) return " ";
    // keep bracketed groups that contain a year only if it is the only year candidate — handled by year extraction later
    if (/^(?:19|20)\d{2}$/.test(inner)) return " ";
    if (TECH_RE.test(inner) || /^[a-z0-9.+-]{2,12}$/i.test(inner) && /(?:x264|x265|hevc|aac|dts|web|blu|yts|rarbg)/i.test(inner)) return " ";
    // bracketed ordinary words like "(US)" or "[Director's Cut]" -> keep as words
    return " " + inner + " ";
  });
}

function extractYear(input: string, maxYear: number): { year: number | null; rest: string } {
  let year: number | null = null;
  const rest = input.replace(YEAR_RE, (match, y) => {
    const n = Number(y);
    if (n >= 1900 && n <= maxYear) {
      // Prefer the last plausible year in the string (release names put year near the end).
      year = n;
      return match.replace(y, " ");
    }
    return match;
  });
  return { year, rest };
}

/**
 * Parse hints from a raw title / file stem.
 * @param raw  title string as delivered by the API or scan
 * @param now  current year (injectable for tests)
 */
export function parseTitleHints(raw: string, now: number = new Date().getFullYear()): TitleHints {
  const original = (raw || "").trim();
  if (!original) return { name: "", year: null, marks: [], noisy: false };
  const maxYear = now + 1;
  let s = original.replace(EXTENSIONS, "");
  const noisy = EXTENSIONS.test(original) || /[._]/.test(s) && /\d/.test(s) || TECH_RE.test(s) || SIZE_RE.test(s) || DURATION_RE.test(s);
  if (!noisy) {
    // Still try to pull a trailing year like "Some Film (2019)" / "Some Film 2019".
    const y = /^(.+?)\s*[([\-–—]?\s*((?:19|20)\d{2})\s*[)\]]?\s*$/.exec(original);
    if (y) {
      const n = Number(y[2]);
      if (n >= 1900 && n <= maxYear) return { name: y[1].trim(), year: n, marks: [], noisy: false };
    }
    return { name: original, year: null, marks: [], noisy: false };
  }
  s = humanizeSeparators(s);
  // A year in brackets ("Inception (2010)", "Parasite [2019] [1080p]") is taken before brackets are stripped.
  const bracketYear = /[[({]\s*((?:19|20)\d{2})\s*[\])}]/.exec(s);
  const yearFromBrackets = bracketYear ? Number(bracketYear[1]) : null;
  // Technical marks to keep (short, helpful)
  const marks: string[] = [];
  const res = /\b(4320p|2160p|1440p|1080p?|720p?|480p)\b/i.exec(s);
  if (res) {
    const r = res[1].toLowerCase();
    marks.push(r.endsWith("p") ? r : r + "p");
  }
  const dur = DURATION_RE.exec(s);
  if (dur) {
    const n = Number(dur[1]);
    const unit = dur[2].toLowerCase();
    if (/^s/.test(unit) && n > 0 && n < 3600) marks.push(`${n} с`);
    else if (/^(h|hr)/.test(unit)) marks.push(`${n} ч`);
    else if (n > 0 && n < 600) marks.push(`${n} мин`);
  }
  const size = SIZE_RE.exec(s);
  if (size) marks.push(`${size[1].replace(",", ".")} ${size[2].toUpperCase()}`);

  // Remove the parts we've turned into marks, then bracketed technical groups, then tech tokens.
  s = stripTechBrackets(s);
  if (res) s = s.replace(new RegExp("\\b" + res[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "gi"), " ");
  if (dur) s = s.replace(new RegExp("\\b" + dur[1] + "\\s?(?:" + dur[2] + ")\\b", "i"), " ");
  if (size) s = s.replace(new RegExp("\\b" + size[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s?" + size[2] + "\\b", "i"), " ");
  // Strip tech tokens repeatedly (x264, BluRay, DTS-HD, ...).
  for (let guard = 0; guard < 8; guard++) {
    const before = s;
    s = s.replace(TECH_RE, " ");
    if (s === before) break;
  }
  // Trailing release group after a dash: "… x264-GROUP" / "… - GROUP". Only when the name looked noisy.
  s = s.replace(/\s*-\s*[A-Za-z0-9]{2,20}\s*$/, " ");
  const y = extractYear(s, maxYear);
  if (y.year == null && yearFromBrackets != null && yearFromBrackets >= 1900 && yearFromBrackets <= maxYear) y.year = yearFromBrackets;
  s = y.rest;
  s = s
    .replace(/[\s._\-–—/,:;]+$/g, "")
    .replace(/^[\s._\-–—/,:;]+/g, "")
    .replace(/\s{2,}/g, " ")
    // dangling brackets left after token removal
    .replace(/\(\s*\)|\[\s*\]|\{\s*\}/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  // If everything was technical noise, keep the humanized original (better than empty).
  const name = s.length >= 1 ? s : humanizeSeparators(original.replace(EXTENSIONS, ""));
  return { name, year: y.year, marks: stripMarks(marks), noisy: true };
}

function stripMarks(marks: string[]): string[] {
  return [...new Set(marks)];
}

// KADR · playback / subtitle preferences shared by Settings and the Player.
// Source of truth on the server is /api/settings; this module keeps an
// immediate localStorage mirror ("kadr.prefs") so switches react at once and
// the player keeps working until the backend exposes the newer fields.
export type SubtitleSize = "small" | "medium" | "large";
export type SubtitleBackground = "none" | "translucent" | "solid";
export type PlaybackSpeed = 0.25 | 0.5 | 0.75 | 1 | 1.25 | 1.5 | 1.75 | 2;
/** Navigation layout: fixed masthead ("top") or TV-friendly left rail ("side"). */
export type NavLayout = "top" | "side";
/** Full player speed scale (task-67 / R02): 0.25× … 2×, ascending. */
export const PLAYBACK_SPEEDS: PlaybackSpeed[] = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
/** Speeds the current server (`sc-core` PlaybackSpeed) accepts in PATCH /api/settings.
 *  Anything else is kept in the local "kadr.prefs" mirror only and never sent
 *  (the backend answers 422 for e.g. 0.5 / 2.0 until its schema is widened). */
export const SERVER_SPEEDS: PlaybackSpeed[] = [1, 1.25, 1.5];
export function isServerSpeed(speed: PlaybackSpeed): boolean {
  return SERVER_SPEEDS.includes(speed);
}

export type KadrPrefs = {
  autoplayNext: boolean;
  skipIntro: boolean;
  reducedMotion: boolean;
  playbackSpeed: PlaybackSpeed;
  subtitleSize: SubtitleSize;
  subtitleBackground: SubtitleBackground;
  /** task-69: subtitle sync shift in milliseconds; positive = cues appear later. Range ±5000, step 100. */
  subtitleOffsetMs: number;
  /** task-65 (F6): локальные напоминания о новых сериях, пока KADR открыт. По умолчанию выключены. */
  calendarReminders: boolean;
  /** Раскладка навигации: локальная настройка (на сервер не уходит), по умолчанию — боковой рельс под ТВ. */
  navLayout: NavLayout;
};

export const PREFS_KEY = "kadr.prefs";
export const PREFS_EVENT = "kadr:prefs";
export const SUBTITLE_OFFSET_STEP_MS = 100;
export const SUBTITLE_OFFSET_MAX_MS = 5000;
export const PREFS_DEFAULTS: KadrPrefs = {
  autoplayNext: true,
  skipIntro: false,
  reducedMotion: false,
  playbackSpeed: 1,
  subtitleSize: "medium",
  subtitleBackground: "translucent",
  subtitleOffsetMs: 0,
  calendarReminders: false,
  navLayout: "side",
};

export function normalizeNavLayout(value: unknown, fallback: NavLayout = PREFS_DEFAULTS.navLayout): NavLayout {
  return value === "top" || value === "side" ? value : fallback;
}

/** Clamp an arbitrary offset to ±5000 ms and snap it to whole milliseconds (NaN → 0). */
export function normalizeSubtitleOffsetMs(value: unknown): number {
  const n = typeof value === "string" ? Number(value.replace(",", ".")) : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-SUBTITLE_OFFSET_MAX_MS, Math.min(SUBTITLE_OFFSET_MAX_MS, Math.round(n)));
}

/** Server settings fragment (AppSettings / SettingsPatch keys). */
export type ServerSettings = {
  language?: "ru" | "en";
  theme?: string;
  reduced_motion?: boolean;
  autoplay_next?: boolean;
  resume_from_position?: boolean;
  subtitles_enabled?: boolean;
  preferred_audio_language?: string | null;
  preferred_subtitle_language?: string | null;
  subtitle_size?: SubtitleSize;
  subtitle_background?: SubtitleBackground;
  subtitle_offset_ms?: number;
  playback_speed?: number;
  skip_intro?: boolean;
  calendar_reminders?: boolean;
};

const SIZES: SubtitleSize[] = ["small", "medium", "large"];
const BACKGROUNDS: SubtitleBackground[] = ["none", "translucent", "solid"];

export function normalizeSpeed(value: unknown, fallback: PlaybackSpeed = 1): PlaybackSpeed {
  const n = typeof value === "string" ? Number(value.replace(",", ".")) : Number(value);
  return PLAYBACK_SPEEDS.find((s) => Math.abs(s - n) < 0.001) ?? fallback;
}
export function normalizeSize(value: unknown, fallback: SubtitleSize = "medium"): SubtitleSize {
  return SIZES.includes(value as SubtitleSize) ? (value as SubtitleSize) : fallback;
}
export function normalizeBackground(value: unknown, fallback: SubtitleBackground = "translucent"): SubtitleBackground {
  return BACKGROUNDS.includes(value as SubtitleBackground) ? (value as SubtitleBackground) : fallback;
}

/** Accepts both camelCase (localStorage) and snake_case (server) keys. */
export function prefsFromServer(settings: ServerSettings | null | undefined, base: KadrPrefs = PREFS_DEFAULTS): KadrPrefs {
  const s = settings || {};
  return {
    autoplayNext: typeof s.autoplay_next === "boolean" ? s.autoplay_next : base.autoplayNext,
    skipIntro: typeof s.skip_intro === "boolean" ? s.skip_intro : base.skipIntro,
    reducedMotion: typeof s.reduced_motion === "boolean" ? s.reduced_motion : base.reducedMotion,
    // A speed outside the server's 1 | 1.25 | 1.5 set (e.g. 0.5×) only lives in the local
    // mirror: the server always reports its own default and must not overwrite it.
    playbackSpeed:
      !isServerSpeed(base.playbackSpeed)
        ? base.playbackSpeed
        : s.playback_speed != null
          ? normalizeSpeed(s.playback_speed, base.playbackSpeed)
          : base.playbackSpeed,
    subtitleSize: s.subtitle_size != null ? normalizeSize(s.subtitle_size, base.subtitleSize) : base.subtitleSize,
    subtitleBackground: s.subtitle_background != null ? normalizeBackground(s.subtitle_background, base.subtitleBackground) : base.subtitleBackground,
    // The server settings schema has no subtitle_offset_ms (it lives on progress rows);
    // keep the locally remembered value unless a server payload carries one explicitly.
    subtitleOffsetMs:
      s.subtitle_offset_ms != null ? normalizeSubtitleOffsetMs(s.subtitle_offset_ms) : base.subtitleOffsetMs,
    calendarReminders:
      typeof s.calendar_reminders === "boolean" ? s.calendar_reminders : base.calendarReminders,
    navLayout: normalizeNavLayout(base.navLayout),
  };
}

export function loadPrefs(): KadrPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...PREFS_DEFAULTS };
    const p = JSON.parse(raw) as Record<string, unknown>;
    return {
      autoplayNext: typeof p.autoplayNext === "boolean" ? p.autoplayNext : PREFS_DEFAULTS.autoplayNext,
      skipIntro: typeof p.skipIntro === "boolean" ? p.skipIntro : PREFS_DEFAULTS.skipIntro,
      reducedMotion: typeof p.reducedMotion === "boolean" ? p.reducedMotion : PREFS_DEFAULTS.reducedMotion,
      playbackSpeed: normalizeSpeed(p.playbackSpeed, PREFS_DEFAULTS.playbackSpeed),
      subtitleSize: normalizeSize(p.subtitleSize, PREFS_DEFAULTS.subtitleSize),
      subtitleBackground: normalizeBackground(p.subtitleBackground, PREFS_DEFAULTS.subtitleBackground),
      subtitleOffsetMs: normalizeSubtitleOffsetMs(p.subtitleOffsetMs),
      calendarReminders: typeof p.calendarReminders === "boolean" ? p.calendarReminders : PREFS_DEFAULTS.calendarReminders,
      navLayout: normalizeNavLayout(p.navLayout),
    };
  } catch {
    return { ...PREFS_DEFAULTS };
  }
}

/** localStorage mirror + a window event the player listens to. */
export function publishPrefs(prefs: KadrPrefs): KadrPrefs {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {}
  (window as unknown as { __kadrPrefs?: KadrPrefs }).__kadrPrefs = prefs;
  try {
    window.dispatchEvent(new CustomEvent<KadrPrefs>(PREFS_EVENT, { detail: prefs }));
  } catch {}
  return prefs;
}

/** Server patch for a single local preference change. */
export function prefsToPatch(patch: Partial<KadrPrefs>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (patch.autoplayNext !== undefined) out.autoplay_next = patch.autoplayNext;
  if (patch.skipIntro !== undefined) out.skip_intro = patch.skipIntro;
  if (patch.reducedMotion !== undefined) out.reduced_motion = patch.reducedMotion;
  // Only values the backend accepts are sent; extended 0.25–2× speeds stay local.
  if (patch.playbackSpeed !== undefined && isServerSpeed(patch.playbackSpeed)) out.playback_speed = patch.playbackSpeed;
  if (patch.subtitleSize !== undefined) out.subtitle_size = patch.subtitleSize;
  if (patch.subtitleBackground !== undefined) out.subtitle_background = patch.subtitleBackground;
  if (patch.calendarReminders !== undefined) out.calendar_reminders = patch.calendarReminders;
  // subtitleOffsetMs is intentionally NOT sent in PATCH /api/settings: the server keeps
  // it on progress rows (subtitle_offset_ms), and updatePrefs treats an empty patch as
  // local-only (localStorage mirror + kadr:prefs event).
  return out;
}

/** SettingsPatch keys accepted by POST /api/import and PATCH /api/settings.
 *  The export contains a full AppSettings (with read-only last_source_by_title,
 *  plugin_lan_access, schema_version, density…), which the strict patch parser
 *  rejects — so a backup's settings are narrowed to what a patch may change. */
const PATCH_KEYS = [
  "language",
  "theme",
  "reduced_motion",
  "autoplay_next",
  "resume_from_position",
  "preferred_audio_language",
  "preferred_subtitle_language",
  "subtitles_enabled",
  "subtitle_size",
  "subtitle_background",
  "playback_speed",
  "skip_intro",
  "calendar_reminders",
] as const;

export function importSettingsPatch(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!value || typeof value !== "object") return out;
  const src = value as Record<string, unknown>;
  for (const key of PATCH_KEYS) {
    const v = src[key];
    if (v === undefined) continue;
    if ((key === "preferred_audio_language" || key === "preferred_subtitle_language") && v !== null && typeof v !== "string") continue;
    out[key] = v;
  }
  if (typeof out.playback_speed === "number") out.playback_speed = normalizeSpeed(out.playback_speed, 1);
  if (out.subtitle_size !== undefined) out.subtitle_size = normalizeSize(out.subtitle_size);
  if (out.subtitle_background !== undefined) out.subtitle_background = normalizeBackground(out.subtitle_background);
  return out;
}

/** CSS hooks: html class for motion, CSS custom properties for captions and rate. */
export function applyPrefsToDocument(prefs: KadrPrefs) {
  const root = document.documentElement;
  root.classList.toggle("kadr-reduced-motion", prefs.reducedMotion);
  root.classList.toggle("kadr-nav-side", prefs.navLayout === "side");
  root.dataset.navLayout = prefs.navLayout;
  root.dataset.speed = String(prefs.playbackSpeed);
  root.dataset.subtitleSize = prefs.subtitleSize;
  root.dataset.subtitleBg = prefs.subtitleBackground;
}

/** Per-row data model of the Settings sheet: data-row values 1..N by document order. */
export type SettingsRow = { id: string; row: number };

/**
 * KADR · детский режим (task-45): эвристика «только детское» и локальное хранилище PIN.
 * Документация эвристики — в шапке kidsAllowed() и в showcase/design-review/kids/report.md.
 */

/** Коды жанров TMDB (en-названия), которые считаем «не только детскими». */
export const KIDS_BLOCKED_GENRES: readonly string[] = [
  // en (TMDB)
  "horror", "thriller", "crime", "action", "war", "drama", "mystery", "romance",
  // ru (на случай, если у тайтла нет en-названия жанра)
  "ужасы", "триллер", "криминал", "боевик", "военное", "драма", "детектив", "мелодрама",
];

/** Жанры-«якоря»: без хотя бы одного из них тайтл не считается детским. */
export const KIDS_ANCHOR_GENRES: readonly string[] = [
  // en (TMDB): Animation, Family, Adventure, Comedy, Fantasy, Sci-Fi, Documentary, Music
  "animation", "family", "adventure", "comedy", "fantasy", "sci-fi", "science fiction", "documentary", "music",
  // ru
  "мультфильм", "семейное", "приключения", "комедия", "фэнтези", "фантастика", "документальное", "музыка",
];

/**
 * Эвристика KADR «Только детское» (v1, без certification/adult от TMDB — в /api/catalog их нет):
 * 1) adult-флаг (если когда-нибудь появится) → запрещено;
 * 2) в списке жанров есть любой из KIDS_BLOCKED_GENRES (Ужасы/Триллер/Криминал/Боевик/Война/
 *    Драма/Детектив/Мелодрама) → запрещено. Драма исключается целиком: без возрастного
 *    сертификата «детская драма» неотличима от взрослой;
 * 3) рейтинг TMDB (это оценка зрителей, НЕ возрастной ценз): если ≥ 9.2 — запрещаем как
 *    потенциально тяжёлое кино для детей;
 * 4) должен быть хотя бы один «якорный» детский жанр (мультфильм/семейное/приключения/комедия/
 *    фэнтези/фантастика/документальное/музыка);
 * 5) жанры неизвестны (пусто/только служебные) → запрещено: fail-closed, «серые» тайтлы не
 *    должны просачиваться в детский каталог.
 * Это не полноценный родительский контроль по рейтингам: эвристика намеренно строгая.
 */
export function kidsAllowed(genres: ReadonlyArray<string | null | undefined>, rating?: number | null): boolean {
  const keys = genres
    .map((g) => (g || "").trim().toLowerCase())
    .filter(Boolean);
  if (keys.length === 0) return false;
  if (keys.some((k) => KIDS_BLOCKED_GENRES.includes(k))) return false;
  if (typeof rating === "number" && Number.isFinite(rating) && rating >= 9.2) return false;
  return keys.some((k) => KIDS_ANCHOR_GENRES.includes(k));
}

/** Можно ли показывать в детском режиме элемент каталога (жанры из en-ключей + рейтинг). */
export function kidsAllowedFor(genres: ReadonlyArray<string | null | undefined>, rating?: number | null): boolean {
  return kidsAllowed(genres, rating);
}

/* ─────────────────────────────── PIN ─────────────────────────────── */

export type KidsState = KidsPersist;

export type KidsPersist = {
  /** Включён ли детский режим. */
  on: boolean;
  /** HEX SHA-256(соль + ":" + PIN). Пусто — PIN ещё не установлен. */
  pinHash: string | null;
  salt: string | null;
};

const STORAGE_KEY = "kadr.kids";
const LOCKOUT_KEY = "kadr.kids.lockout";
const SALT = "kadr-kids-v1:";
export const KIDS_MAX_ATTEMPTS = 5;
export const KIDS_LOCK_MS = 30_000;

const DEFAULT_STATE: KidsPersist = { on: false, pinHash: null, salt: null };

export function readKidsState(): KidsPersist {
  try {
    const raw = window.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_STATE };
    const parsed = JSON.parse(raw) as Partial<KidsPersist>;
    return {
      on: parsed.on === true && typeof parsed.pinHash === "string" && parsed.pinHash.length > 0,
      pinHash: typeof parsed.pinHash === "string" && parsed.pinHash.length > 0 ? parsed.pinHash : null,
      salt: typeof parsed.salt === "string" && parsed.salt.length > 0 ? parsed.salt : null,
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

export function writeKidsState(state: KidsPersist): void {
  try {
    window.localStorage?.setItem(STORAGE_KEY, JSON.stringify({ v: 1, ...state }));
  } catch {
    /* приватный режим / переполнение — состояние останется только в памяти */
  }
}

export function isValidPin(pin: string): boolean {
  return /^\d{4}$/.test(pin);
}

/** Генерирует случайную соль (hex), если WebCrypto недоступен — берём random + время. */
export function newSalt(): string {
  try {
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }
}

const enc = new TextEncoder();

export async function hashPin(pin: string, salt: string): Promise<string> {
  const data = enc.encode(SALT + salt + ":" + pin);
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  // Fallback без WebCrypto (незащищённый контекст): детерминированный нерозовый хэш (FNV-1a x4).
  // Внимание: это не криптостойкость; в реальном браузере / localhost всегда доступен WebCrypto.
  const out: number[] = [];
  for (let round = 0; round < 4; round++) {
    let h = 0x811c9dc5 ^ round;
    for (let i = 0; i < data.length; i++) {
      h ^= data[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out.push(h);
  }
  return out.map((v) => v.toString(16).padStart(8, "0")).join("");
}

export function samePinHash(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ─────────────────────────────── Lockout ─────────────────────────────── */

export type Lockout = { fails: number; until: number };

export function readLockout(): Lockout {
  try {
    const raw = window.localStorage?.getItem(LOCKOUT_KEY);
    if (!raw) return { fails: 0, until: 0 };
    const parsed = JSON.parse(raw) as Partial<Lockout>;
    return {
      fails: typeof parsed.fails === "number" && parsed.fails > 0 ? Math.floor(parsed.fails) : 0,
      until: typeof parsed.until === "number" && parsed.until > 0 ? parsed.until : 0,
    };
  } catch {
    return { fails: 0, until: 0 };
  }
}

export function writeLockout(lockout: Lockout): void {
  try {
    window.localStorage?.setItem(LOCKOUT_KEY, JSON.stringify(lockout));
  } catch {}
}

export function clearLockout(): void {
  writeLockout({ fails: 0, until: 0 });
}

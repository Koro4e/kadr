export type ArtworkUrls = {
  poster: string | null;
  backdrop: string | null;
};

type LooseRecord = Record<string, unknown>;

const asRecord = (value: unknown): LooseRecord | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as LooseRecord) : null;

export function displayableImageUrl(value: unknown, depth = 0): string | null {
  if (depth > 4) return null;
  if (typeof value === "string") {
    const url = value.trim();
    if (!url) return null;
    if (/^https?:\/\//i.test(url)) return url;
    if (url.startsWith("//") && url.length > 2) return `https:${url}`;
    if (url.startsWith("/") && !url.startsWith("/\\")) return url;
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const url = displayableImageUrl(item, depth + 1);
      if (url) return url;
    }
    return null;
  }
  const record = asRecord(value);
  if (!record) return null;
  if ("remote" in record) return displayableImageUrl(record.remote, depth + 1);
  if ("local" in record) return null;
  for (const key of ["url", "src", "href", "asset", "original", "large", "medium", "small"]) {
    if (key in record) {
      const url = displayableImageUrl(record[key], depth + 1);
      if (url) return url;
    }
  }
  return null;
}

const POSTER_KEYS = ["poster", "poster_url", "posterUrl", "poster_src", "posterSrc", "poster_image", "posterImage"];
const BACKDROP_KEYS = ["backdrop", "backdrop_url", "backdropUrl", "backdrop_src", "backdropSrc", "backdrop_image", "backdropImage"];

function firstUrl(sources: (LooseRecord | null)[], keys: string[]): string | null {
  for (const source of sources) {
    if (!source) continue;
    for (const key of keys) {
      if (key in source) {
        const url = displayableImageUrl(source[key]);
        if (url) return url;
      }
    }
  }
  return null;
}

export function resolveArtwork(title: unknown): ArtworkUrls {
  const record = asRecord(title);
  if (!record) return { poster: null, backdrop: null };
  const sources = [asRecord(record.artwork), asRecord(record.images), record];
  return {
    poster: firstUrl(sources, POSTER_KEYS),
    backdrop: firstUrl(sources, BACKDROP_KEYS),
  };
}

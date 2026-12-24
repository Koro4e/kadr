// KADR · task-63 (F4): typed API client + helpers for collections & tags.
// All endpoints live in crates/sc-cli/src/collections_api.rs.
import { api, displayTitle, firstSentence, pick, type ApiTitle, type Lang } from "../data";
import { resolveArtwork } from "../artworkUrls";
import { genreNamesOf, kindWord, ratingOf, type RailCard } from "../model";

export type CollectionInfo = {
  id: number;
  name: string;
  description?: string | null;
  created_at: string;
  updated_at: string;
  count: number;
  title_ids: string[];
};

export type TagUsage = { name: string; count: number };

/**
 * Duplicate-name rule for collections: names are compared case-insensitively
 * (trim + lower + collapse spaces), mirroring how tags are normalized.
 * The same name twice would make the "add to collection" checkboxes ambiguous.
 */
export const collectionNameKey = (name: string): string =>
  name.trim().replace(/\s+/g, " ").toLowerCase();

/** Returns the existing collection whose name collides with `name`, if any. */
export const findCollectionByName = (
  collections: readonly Pick<CollectionInfo, "id" | "name">[],
  name: string,
  exceptId?: number,
): Pick<CollectionInfo, "id" | "name"> | undefined => {
  const key = collectionNameKey(name);
  if (!key) return undefined;
  return collections.find((c) => c.id !== exceptId && collectionNameKey(c.name) === key);
};

/** Custom event: fired after any collection create/delete/item change so lists refetch. */
export const COLLECTIONS_CHANGED_EVENT = "kadr:collections-changed";
export const notifyCollectionsChanged = (): void => {
  try {
    window.dispatchEvent(new Event(COLLECTIONS_CHANGED_EVENT));
  } catch {}
};

export const fetchCollections = async (): Promise<CollectionInfo[]> => {
  const res = await api<{ ok: boolean; collections?: CollectionInfo[] }>("/api/collections");
  return Array.isArray(res.collections) ? res.collections : [];
};

export const createCollection = async (name: string, description?: string): Promise<CollectionInfo> => {
  const res = await api<{ ok: boolean; collection: CollectionInfo }>("/api/collections", {
    method: "POST",
    body: JSON.stringify(description ? { name, description } : { name }),
  });
  notifyCollectionsChanged();
  return res.collection;
};

export const patchCollection = async (
  id: number,
  patch: { name?: string; description?: string | null },
): Promise<CollectionInfo> => {
  const res = await api<{ ok: boolean; collection: CollectionInfo }>(`/api/collections/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  notifyCollectionsChanged();
  return res.collection;
};

export const deleteCollection = async (id: number): Promise<void> => {
  await api(`/api/collections/${id}`, { method: "DELETE" });
  notifyCollectionsChanged();
};

export const fetchCollection = async (
  id: number,
): Promise<{ collection: CollectionInfo; items: ApiTitle[]; missing_ids: string[] }> => {
  const res = await api<{ ok: boolean; collection: CollectionInfo; items?: ApiTitle[]; missing_ids?: string[] }>(
    `/api/collections/${id}`,
  );
  return { collection: res.collection, items: res.items ?? [], missing_ids: res.missing_ids ?? [] };
};

export const addToCollection = async (
  id: number,
  titleId: string,
): Promise<{ added: boolean; collection: CollectionInfo }> => {
  const res = await api<{ ok: boolean; added: boolean; collection: CollectionInfo }>(
    `/api/collections/${id}/items/${encodeURIComponent(titleId)}`,
    { method: "PUT" },
  );
  notifyCollectionsChanged();
  return { added: Boolean(res.added), collection: res.collection };
};

export const removeFromCollection = async (id: number, titleId: string): Promise<void> => {
  await api(`/api/collections/${id}/items/${encodeURIComponent(titleId)}`, { method: "DELETE" });
  notifyCollectionsChanged();
};

export const fetchTags = async (): Promise<TagUsage[]> => {
  const res = await api<{ ok: boolean; tags?: TagUsage[] }>("/api/tags");
  return Array.isArray(res.tags) ? res.tags : [];
};

export const fetchTitleTags = async (titleId: string): Promise<string[]> => {
  const res = await api<{ ok: boolean; tags?: string[] }>(`/api/titles/${encodeURIComponent(titleId)}/tags`);
  return Array.isArray(res.tags) ? res.tags : [];
};

export const saveTitleTags = async (titleId: string, tags: string[]): Promise<string[]> => {
  const res = await api<{ ok: boolean; tags?: string[] }>(`/api/titles/${encodeURIComponent(titleId)}/tags`, {
    method: "PUT",
    body: JSON.stringify({ tags }),
  });
  return Array.isArray(res.tags) ? res.tags : tags;
};

/**
 * Splits a raw tag input ("семья, Новый год;  на вечер") into trimmed
 * non-empty tokens. Lowercasing is done by the server (single source of truth).
 */
export const splitTagInput = (raw: string): string[] =>
  raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** RailCard adapter for PosterCard from an API title (collection items, mood picks). */
export const cardFromApiTitle = (title: ApiTitle, lang: Lang, ru: boolean): RailCard => {
  const art = resolveArtwork(title);
  const kind: "movie" | "series" = title.kind === "series" ? "series" : "movie";
  const name = displayTitle(title, lang) || "—";
  const genres = genreNamesOf(title, lang);
  const rating = ratingOf(title);
  const synopsis = firstSentence(pick(title.synopsis, lang) || "", 140);
  return {
    key: "local:" + title.id,
    source: "local",
    title: name,
    kind,
    year: title.year ? String(title.year) : "",
    rating,
    genres,
    poster: art.poster,
    backdrop: art.backdrop,
    synopsis,
    meta: [title.year ? String(title.year) : "", kindWord(kind, ru), genres[0] ?? ""].filter(Boolean).join(" · "),
    enriched: rating != null || genres.length > 0,
  };
};

/** Formats the item count with correct Russian pluralisation. */
export const itemsCountLabel = (n: number, ru: boolean): string => {
  if (!ru) return `${n} ${n === 1 ? "title" : "titles"}`;
  const mod10 = n % 10;
  const mod100 = n % 100;
  const word = mod10 === 1 && mod100 !== 11 ? "тайтл" : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? "тайтла" : "тайтлов";
  return `${n} ${word}`;
};

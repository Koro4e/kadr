// KADR · task-63 (F4): «Коллекции» — секция в «Моём»/«Фильмах».
// Список коллекций с обложками-коллажами и счётчиком, создание, переименование,
// удаление с подтверждением, просмотр состава (сетка PosterCard) и тег-фильтр.
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Pencil, Plus, Trash2, X } from "lucide-react";
import type { ApiTitle, Lang } from "../data";
import type { RailCard } from "../model";
import { PosterArt } from "../Artwork";
import { PosterCard } from "./Cards";
import {
  cardFromApiTitle,
  createCollection,
  deleteCollection,
  fetchCollection,
  fetchCollections,
  findCollectionByName,
  itemsCountLabel,
  patchCollection,
  removeFromCollection,
  type CollectionInfo,
} from "./collectionsApi";

type TFunc = (en: string, ru: string) => string;

type Props = {
  t: TFunc;
  lang: Lang;
  ru: boolean;
  onOpenCard: (card: RailCard) => void;
  /** Notify parent that collections changed (optional, e.g. to refresh tags). */
  compact?: boolean;
  idPrefix?: string;
};

const MAX_NAME = 80;

export function CollectionsSection({ t, lang, ru, onOpenCard }: Props) {
  const baseId = useId();
  const [collections, setCollections] = useState<CollectionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [status, setStatus] = useState("");
  const [statusIsError, setStatusIsError] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  // Refs mirror the latest list/selection so async callbacks (the
  // `kadr:collections-changed` refetch) never act on stale closures.
  const collectionsRef = useRef<CollectionInfo[]>([]);
  const selectedIdRef = useRef<number | null>(null);
  const coversSeq = useRef<Record<number, number>>({});
  const detailSeq = useRef(0);
  const [detail, setDetail] = useState<{ collection: CollectionInfo; items: ApiTitle[]; missing: string[] } | null>(null);
  // Covers for the card collages: collection id → first titles (loaded lazily
  // after the list so cards show real posters without N+1 on every render).
  const [covers, setCovers] = useState<Record<number, ApiTitle[]>>({});
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const renameRef = useRef<HTMLInputElement>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const sectionRef = useRef<HTMLElement>(null);

  const loadList = useCallback(async () => {
    try {
      const list = await fetchCollections();
      collectionsRef.current = list;
      setCollections(list);
      setError("");
      // Covers: first 3 titles of each non-empty collection. Drop covers of
      // deleted/emptied collections and ignore out-of-order responses (a slow
      // earlier fetch must not overwrite the newer collage).
      const alive = new Set(list.filter((c) => c.title_ids.length > 0).map((c) => c.id));
      setCovers((prev) => {
        const next: Record<number, ApiTitle[]> = {};
        for (const key of Object.keys(prev)) {
          const id = Number(key);
          if (alive.has(id)) next[id] = prev[id];
        }
        return next;
      });
      for (const c of list.slice(0, 24)) {
        if (c.title_ids.length === 0) continue;
        const seq = (coversSeq.current[c.id] ?? 0) + 1;
        coversSeq.current[c.id] = seq;
        void fetchCollection(c.id)
          .then((res) => {
            if (coversSeq.current[c.id] !== seq) return;
            setCovers((prev) => ({ ...prev, [c.id]: res.items.slice(0, 3) }));
          })
          .catch(() => {});
      }
      // If the title was added from the detail page while this section stayed
      // mounted in the SPA, the open collection's composition must refresh too.
      const selected = selectedIdRef.current;
      if (selected != null) {
        const fresh = list.find((c) => c.id === selected);
        if (!fresh) {
          selectedIdRef.current = null;
          setSelectedId(null);
          setDetail(null);
          setConfirmDelete(false);
        } else {
          const seq = ++detailSeq.current;
          void fetchCollection(selected)
            .then((res) => {
              if (detailSeq.current !== seq || selectedIdRef.current !== selected) return;
              setDetail({ collection: res.collection, items: res.items, missing: res.missing_ids });
              setCollections((prev) => prev.map((c) => (c.id === selected ? res.collection : c)));
            })
            .catch(() => {});
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
    // A title may be added/removed from a collection in the detail view; refresh
    // counters/covers when the user comes back (custom event + tab focus).
    const onChange = () => {
      // The list may legitimately shrink below the open detail (deleted elsewhere).
      void loadList();
    };
    window.addEventListener("kadr:collections-changed", onChange);
    window.addEventListener("focus", onChange);
    return () => {
      window.removeEventListener("kadr:collections-changed", onChange);
      window.removeEventListener("focus", onChange);
    };
  }, [loadList]);

  const openCollection = useCallback(
    async (id: number, focusHeading = false) => {
      const seq = ++detailSeq.current;
      selectedIdRef.current = id;
      setSelectedId(id);
      setRenaming(false);
      setConfirmDelete(false);
      setDetailError("");
      setDetailLoading(true);
      try {
        const res = await fetchCollection(id);
        if (detailSeq.current !== seq) return; // a newer open/toggle won the race
        setDetail({ collection: res.collection, items: res.items, missing: res.missing_ids });
        setCovers((prev) => ({ ...prev, [id]: res.items.slice(0, 3) }));
        // Keep the list's counters/names in sync with the fresh payload.
        setCollections((prev) => prev.map((c) => (c.id === id ? res.collection : c)));
        if (focusHeading) requestAnimationFrame(() => detailHeadingRef.current?.focus());
      } catch (e) {
        if (detailSeq.current !== seq) return;
        setDetailError(e instanceof Error ? e.message : String(e));
      } finally {
        setDetailLoading(false);
      }
    },
    [],
  );

  const onCreate = async () => {
    const name = newName.trim();
    if (!name) {
      setCreateError(t("Give the collection a name.", "Дайте коллекции название."));
      return;
    }
    if (name.length > MAX_NAME) {
      setCreateError(t(`At most ${MAX_NAME} characters.`, `Не длиннее ${MAX_NAME} символов.`));
      return;
    }
    // P3: no duplicate collections. The list may be stale (another tab), so
    // re-check against the server before creating.
    const existing = findCollectionByName(collectionsRef.current, name);
    if (existing) {
      const message = t(
        `A collection named “${existing.name}” already exists — open it below or choose another name.`,
        `Коллекция «${existing.name}» уже есть — откройте её ниже или выберите другое название.`,
      );
      setCreateError(message);
      setStatusIsError(true);
      setStatus(message);
      sectionRef.current?.querySelector<HTMLElement>(`[data-testid="collection-card-${existing.id}"]`)?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (creating) return;
    setCreating(true);
    setCreateError("");
    try {
      let fresh: CollectionInfo[] = [];
      try {
        fresh = await fetchCollections();
        collectionsRef.current = fresh;
        setCollections(fresh);
      } catch {
        /* offline list refresh is best-effort: fall through to POST */
      }
      const duplicate = findCollectionByName(fresh, name);
      if (duplicate) {
        const message = t(
          `A collection named “${duplicate.name}” already exists — open it below or choose another name.`,
          `Коллекция «${duplicate.name}» уже есть — откройте её ниже или выберите другое название.`,
        );
        setCreateError(message);
        setStatusIsError(true);
        setStatus(message);
        return;
      }
      const created = await createCollection(name);
      collectionsRef.current = [created, ...collectionsRef.current.filter((c) => c.id !== created.id)];
      setCollections((prev) => [created, ...prev]);
      setNewName("");
      setStatusIsError(false);
      setStatus(t(`Collection “${created.name}” created.`, `Коллекция «${created.name}» создана.`));
      // Open the fresh collection right away so titles can be added.
      void openCollection(created.id, true);
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreating(false);
    }
  };

  const startRename = () => {
    if (!detail) return;
    setRenameValue(detail.collection.name);
    setRenaming(true);
    setConfirmDelete(false);
    requestAnimationFrame(() => {
      renameRef.current?.focus();
      renameRef.current?.select();
    });
  };

  const commitRename = async () => {
    if (!detail) return;
    const name = renameValue.trim();
    if (!name) {
      setDetailError(t("The name must not be empty.", "Название не может быть пустым."));
      return;
    }
    if (name === detail.collection.name) {
      setRenaming(false);
      return;
    }
    const clash = findCollectionByName(collectionsRef.current, name, detail.collection.id);
    if (clash) {
      const message = t(
        `A collection named “${clash.name}” already exists — choose another name.`,
        `Коллекция «${clash.name}» уже есть — выберите другое название.`,
      );
      setDetailError(message);
      setStatusIsError(true);
      setStatus(message);
      renameRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      const updated = await patchCollection(detail.collection.id, { name });
      collectionsRef.current = collectionsRef.current.map((c) => (c.id === updated.id ? updated : c));
      setDetail({ ...detail, collection: updated });
      setCollections((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setRenaming(false);
      setStatusIsError(false);
      setStatus(t("Renamed.", "Переименовано."));
      requestAnimationFrame(() => detailHeadingRef.current?.focus());
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const commitDelete = async () => {
    if (!detail) return;
    setBusy(true);
    try {
      const id = detail.collection.id;
      const name = detail.collection.name;
      await deleteCollection(id);
      detailSeq.current += 1;
      selectedIdRef.current = null;
      collectionsRef.current = collectionsRef.current.filter((c) => c.id !== id);
      setCollections((prev) => prev.filter((c) => c.id !== id));
      setDetail(null);
      setSelectedId(null);
      setConfirmDelete(false);
      setStatusIsError(false);
      setStatus(t(`Collection “${name}” deleted. The titles stay in your library.`, `Коллекция «${name}» удалена. Тайтлы остались в библиотеке.`));
      requestAnimationFrame(() => sectionRef.current?.querySelector<HTMLElement>(".kcol-card-open")?.focus());
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const removeItem = async (titleId: string, titleName: string) => {
    if (!detail) return;
    setBusy(true);
    try {
      await removeFromCollection(detail.collection.id, titleId);
      const items = detail.items.filter((it) => it.id !== titleId);
      const collection = { ...detail.collection, title_ids: detail.collection.title_ids.filter((id) => id !== titleId), count: items.length };
      setDetail({ ...detail, collection, items });
      setCollections((prev) => prev.map((c) => (c.id === collection.id ? collection : c)));
      setStatusIsError(false);
      setStatus(t(`“${titleName}” removed from the collection.`, `«${titleName}» убрано из коллекции.`));
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const onRenameKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void commitRename();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setRenaming(false);
      setDetailError("");
      requestAnimationFrame(() => detailHeadingRef.current?.focus());
    }
  };

  const cardFromId = useCallback(
    (title: ApiTitle) => cardFromApiTitle(title, lang, ru),
    [lang, ru],
  );

  return (
    <section
      ref={sectionRef}
      className="kcol-section"
      aria-labelledby={`${baseId}-title`}
      data-testid="collections-section"
    >
      <header className="kcol-head">
        <div>
          <span className="kcol-kicker">{t("Your own shelves", "Свои полки")}</span>
          <h2 className="kcol-title" id={`${baseId}-title`}>
            {t("Collections", "Коллекции")}
          </h2>
          <p className="kcol-lead">
            {t(
              "Group titles by occasion, director or mood. Collections live only on this computer.",
              "Собирайте фильмы по поводу, режиссёру или настроению. Коллекции хранятся только на этом компьютере.",
            )}
          </p>
        </div>
        <form
          className="kcol-new"
          onSubmit={(e) => {
            e.preventDefault();
            void onCreate();
          }}
        >
          <label htmlFor={`${baseId}-new`} className="sr-only" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>
            {t("New collection name", "Название новой коллекции")}
          </label>
          <input
            id={`${baseId}-new`}
            className="kcol-input"
            type="text"
            value={newName}
            maxLength={MAX_NAME}
            placeholder={t("E.g. New Year’s Eve", "Например, «Новогоднее»")}
            onChange={(e) => {
              setNewName(e.target.value);
              if (createError) setCreateError("");
            }}
            aria-invalid={createError ? true : undefined}
            aria-describedby={createError ? `${baseId}-create-err` : undefined}
            data-testid="collections-new-name"
          />
          <button type="submit" className="kcol-btn is-primary" disabled={creating} data-testid="collections-create">
            <Plus size={15} aria-hidden="true" />
            {creating ? t("Creating…", "Создаём…") : t("Create", "Создать")}
          </button>
        </form>
      </header>
      {createError && (
        <p className="kcol-error" id={`${baseId}-create-err`} role="alert">
          {createError}
        </p>
      )}

      {loading ? (
        <p className="kcol-status" role="status">
          {t("Loading collections…", "Загружаем коллекции…")}
        </p>
      ) : error ? (
        <p className="kcol-status is-error" role="alert">
          {t("Could not load collections: ", "Не удалось загрузить коллекции: ")}
          {error}
        </p>
      ) : collections.length === 0 ? (
        <div className="kcol-empty" data-testid="collections-empty">
          <span className="kcol-empty-title">{t("Gather your first evening", "Соберите свой первый вечер")}</span>
          <span className="kcol-empty-text">
            {t(
              "Create a collection above — say, “New Year’s Eve” — then open any title and press “Add to collection”.",
              "Создайте коллекцию выше — например, «Новогоднее», — затем откройте любой тайтл и нажмите «В коллекцию».",
            )}
          </span>
        </div>
      ) : (
        <ul className="kcol-grid" style={{ listStyle: "none", padding: 0 }} aria-label={t("Collections", "Коллекции")}>
          {collections.map((c) => {
            const selected = selectedId === c.id;
            const faces = c.title_ids.slice(0, 3);
            return (
              <li key={c.id} className="kcol-item-wrap">
                <div className={"kcol-card" + (selected ? " is-selected" : "")}>
                  <button
                    type="button"
                    className="kcol-card-open"
                    aria-pressed={selected}
                    aria-describedby={`${baseId}-count-${c.id}`}
                    onClick={() => {
                      if (selected) {
                        detailSeq.current += 1;
                        selectedIdRef.current = null;
                        setSelectedId(null);
                        setDetail(null);
                      } else {
                        void openCollection(c.id, true);
                      }
                    }}
                    data-testid={`collection-card-${c.id}`}
                  >
                    {faces.length > 0 ? (
                      <span className={"kcol-collage" + (faces.length === 1 ? " is-single" : "")} aria-hidden="true">
                        {faces.map((titleId) => {
                          const it = (detail?.collection.id === c.id ? detail.items : covers[c.id])?.find((x) => x.id === titleId);
                          const idx = c.title_ids.indexOf(titleId);
                          const orderCls = idx === 0 ? " is-first" : idx === 1 ? " is-second" : " is-third";
                          return (
                            <span key={titleId} className={"kcol-face" + orderCls}>
                              {it ? <PosterArt poster={cardFromId(it).poster} title={it.title?.ru || it.title?.en || ""} kind={it.kind} lang={lang} /> : <span style={{ display: "block", width: "100%", height: "100%", background: "var(--raised)" }} />}
                            </span>
                          );
                        })}
                      </span>
                    ) : (
                      <span className="kcol-collage is-empty" aria-hidden="true">
                        <span className="kcol-empty-mark" />
                      </span>
                    )}
                    <span className="kcol-copy">
                      <span className="kcol-name">{c.name}</span>
                      {c.description && <span className="kcol-desc">{c.description}</span>}
                      {/* P3: у пустой коллекции ровно одна подпись — «Пусто — добавьте тайтлы» — вместо
                          дублирования её в мозаике и в счётчике «0 тайтлов» ниже. */}
                      {c.count === 0 ? (
                        <span className="kcol-count kcol-count-empty" id={`${baseId}-count-${c.id}`}>
                          {t("Empty — add titles", "Пусто — добавьте тайтлы")}
                        </span>
                      ) : (
                        <span className="kcol-count" id={`${baseId}-count-${c.id}`}>
                          {itemsCountLabel(c.count, ru)}
                        </span>
                      )}
                    </span>
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className={"kcol-status" + (error || statusIsError ? " is-error" : "")} role="status" aria-live="polite" data-testid="collections-status">
        {status}
      </div>

      {selectedId != null && (
        <div className="kcol-detail" aria-busy={detailLoading || undefined} data-testid="collection-detail">
          {detailLoading && !detail?.collection.id ? (
            <p className="kcol-status">{t("Loading the collection…", "Загружаем коллекцию…")}</p>
          ) : detailError && !detail ? (
            <p className="kcol-status is-error" role="alert">{detailError}</p>
          ) : detail ? (
            <>
              <div className="kcol-detail-head">
                <div style={{ minWidth: 0, flex: "1 1 300px" }}>
                  {renaming ? (
                    <form
                      className="kcol-rename-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void commitRename();
                      }}
                    >
                      <label htmlFor={`${baseId}-rename`} className="kcol-tags-label">
                        {t("Collection name", "Название коллекции")}
                      </label>
                      <input
                        ref={renameRef}
                        id={`${baseId}-rename`}
                        className="kcol-input"
                        type="text"
                        value={renameValue}
                        maxLength={MAX_NAME}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onKeyDown={onRenameKey}
                        data-testid="collection-rename-input"
                      />
                      <button type="submit" className="kcol-btn is-primary" disabled={busy}> {t("Save", "Сохранить")}</button>
                      <button
                        type="button"
                        className="kcol-btn"
                        onClick={() => {
                          setRenaming(false);
                          setDetailError("");
                          requestAnimationFrame(() => detailHeadingRef.current?.focus());
                        }}
                      >
                        {t("Cancel", "Отмена")}
                      </button>
                    </form>
                  ) : (
                    <>
                      <span className="kcol-kicker">{itemsCountLabel(detail.items.length, ru)}</span>
                      <h3 className="kcol-detail-title" tabIndex={-1} ref={detailHeadingRef} data-testid="collection-detail-title">
                        {detail.collection.name}
                      </h3>
                    </>
                  )}
                </div>
                {!renaming && (
                  <div className="kcol-detail-actions">
                    {confirmDelete ? (
                      <div className="kcol-confirm" role="group" aria-label={t("Delete confirmation", "Подтверждение удаления")}>
                        <span>
                          {t(
                            `Delete “${detail.collection.name}”? The titles stay in your library.`,
                            `Удалить «${detail.collection.name}»? Тайтлы останутся в библиотеке.`,
                          )}
                        </span>
                        <button type="button" className="kcol-btn is-danger is-solid" disabled={busy} onClick={() => void commitDelete()} data-testid="collection-delete-confirm">
                          {t("Delete", "Удалить")}
                        </button>
                        <button
                          type="button"
                          className="kcol-btn"
                          onClick={() => {
                            setConfirmDelete(false);
                            requestAnimationFrame(() => detailHeadingRef.current?.focus());
                          }}
                          data-testid="collection-delete-cancel"
                        >
                          {t("Keep", "Оставить")}
                        </button>
                      </div>
                    ) : (
                      <>
                        <button type="button" className="kcol-btn" onClick={startRename} data-testid="collection-rename">
                          <Pencil size={14} aria-hidden="true" />
                          {t("Rename", "Переименовать")}
                        </button>
                        <button type="button" className="kcol-btn is-danger" onClick={() => setConfirmDelete(true)} data-testid="collection-delete">
                          <Trash2 size={14} aria-hidden="true" />
                          {t("Delete", "Удалить")}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
              {detailError && (
                <p className="kcol-status is-error" role="alert">
                  {detailError}
                </p>
              )}
              {detail.items.length === 0 ? (
                <p className="kcol-item-empty">
                  {t(
                    "This collection is empty. Open any title and press “Add to collection”.",
                    "В коллекции пока пусто. Откройте любой тайтл и нажмите «В коллекцию».",
                  )}
                </p>
              ) : (
                <>
                  <div className="browse-grid" style={{ marginTop: 18 }} data-testid="collection-items">
                    {detail.items.map((item, index) => {
                      const card = cardFromId(item);
                      const titleName = card.title;
                      return (
                        <div key={item.id} className="kcol-item-wrap">
                          <PosterCard
                            card={card}
                            dataRow={2 + Math.floor(index / 6)}
                            onOpen={(c) => onOpenCard(c)}
                            lang={lang}
                            ru={ru}
                            id={`${baseId}-item-${index}`}
                          />
                          <div className="kcol-item-tools">
                            <button
                              type="button"
                              className="kcol-icon is-remove"
                              aria-label={t(`Remove “${titleName}” from this collection`, `Убрать «${titleName}» из коллекции`)}
                              title={t("Remove from collection", "Убрать из коллекции")}
                              disabled={busy}
                              onClick={() => void removeItem(item.id, titleName)}
                              data-testid={`collection-item-remove-${item.id}`}
                            >
                              <X size={15} aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
              {detail.missing.length > 0 && (
                <p className="kcol-status">
                  {t(
                    `${detail.missing.length} title(s) are not in the library right now and are hidden.`,
                    `${detail.missing.length} тайтл(ов) сейчас нет в библиотеке — они скрыты.`,
                  )}
                </p>
              )}
            </>
          ) : null}
        </div>
      )}
    </section>
  );
}

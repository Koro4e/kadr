// KADR · task-63 (F4): «В коллекцию» (попап-чекбоксы + «Добавить в новую…»)
// и чипы тегов (добавить/удалить) на деталке тайтла.
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check, FolderPlus, Plus, Tag, X } from "lucide-react";
import {
  addToCollection,
  createCollection,
  fetchCollections,
  fetchTags,
  fetchTitleTags,
  findCollectionByName,
  removeFromCollection,
  saveTitleTags,
  splitTagInput,
  type CollectionInfo,
  type TagUsage,
} from "./collectionsApi";

type TFunc = (en: string, ru: string) => string;

type Props = {
  t: TFunc;
  /** Title id as known by the API (e.g. "local-title:984f4ee721cf17e5"). */
  titleId: string;
  /** Display name for aria-labels only. */
  titleName: string;
  dataRow?: number;
};

const MAX_TAG = 40;

/**
 * «В коллекцию»: кнопка с aria-haspopup="dialog"/aria-expanded, попап со
 * списком коллекций и чекбоксами (role=checkbox, Space/Enter переключают),
 * плюс inline-форма «Добавить в новую…». Esc/клик вне закрывают попап.
 */
export function AddToCollectionButton({ t, titleId, titleName, dataRow = 1 }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [collections, setCollections] = useState<CollectionInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [msg, setMsg] = useState("");
  const [msgError, setMsgError] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  // Latest server list, kept in a ref so rapid submits in createAndAdd never
  // race on a stale closure.
  const collectionsRef = useRef<CollectionInfo[]>([]);
  const creatingRef = useRef(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const newInputRef = useRef<HTMLInputElement>(null);

  const close = useCallback((refocus = true) => {
    setOpen(false);
    if (refocus) requestAnimationFrame(() => buttonRef.current?.focus());
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const list = await fetchCollections();
      collectionsRef.current = list;
      setCollections(list);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  // Reset when the detail page switches to another title.
  useEffect(() => {
    setOpen(false);
    setMsg("");
    setMsgError(false);
  }, [titleId]);

  // The collections may change elsewhere (another tab, the collections panel
  // on «Моё»): keep an open popover in sync without touching the user's focus.
  useEffect(() => {
    if (!open) return;
    const refresh = () => {
      void fetchCollections()
        .then((list) => {
          collectionsRef.current = list;
          setCollections(list);
        })
        .catch(() => {});
    };
    window.addEventListener("kadr:collections-changed", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("kadr:collections-changed", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [open]);

  const toggle = () => {
    if (open) {
      close();
      return;
    }
    setOpen(true);
    setMsg("");
    setMsgError(false);
    void load();
    requestAnimationFrame(() => popRef.current?.querySelector<HTMLElement>("[role='checkbox']")?.focus());
  };

  // Outside click + Escape while the popover is open.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        close(true);
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  const containsTitle = (c: CollectionInfo) => c.title_ids.includes(titleId);

  const toggleMembership = async (c: CollectionInfo) => {
    setBusyId(c.id);
    setMsg("");
    setMsgError(false);
    try {
      if (containsTitle(c)) {
        await removeFromCollection(c.id, titleId);
        setCollections((prev) =>
          prev.map((x) => (x.id === c.id ? { ...x, title_ids: x.title_ids.filter((tid) => tid !== titleId), count: Math.max(0, x.count - 1) } : x)),
        );
        setMsg(t(`Removed from “${c.name}”.`, `Убрано из «${c.name}».`));
      } else {
        const res = await addToCollection(c.id, titleId);
        setCollections((prev) => prev.map((x) => (x.id === c.id ? res.collection : x)));
        setMsg(t(`Added to “${c.name}”.`, `Добавлено в «${c.name}».`));
      }
    } catch (e) {
      setMsgError(true);
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const onCheckboxKey = (e: ReactKeyboardEvent<HTMLElement>, c: CollectionInfo) => {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      if (busyId == null) void toggleMembership(c);
    }
  };

  const createAndAdd = async () => {
    const name = newName.trim();
    if (!name) {
      setMsgError(true);
      setMsg(t("Enter a name for the new collection.", "Введите название новой коллекции."));
      newInputRef.current?.focus();
      return;
    }
    if (creatingRef.current) return;
    // P3: adding a title to an existing collection with the same name is a
    // toggle, not a reason to create a duplicate. Re-check against fresh data.
    let existing = findCollectionByName(collectionsRef.current, name);
    if (!existing) {
      try {
        const fresh = await fetchCollections();
        collectionsRef.current = fresh;
        setCollections(fresh);
        existing = findCollectionByName(fresh, name);
      } catch {
        /* fall through: POST will surface any real error */
      }
    }
    if (existing) {
      if (containsTitle(existing as CollectionInfo)) {
        setMsgError(true);
        setMsg(t(`“${existing.name}” already exists and already contains this title.`, `Коллекция «${existing.name}» уже есть, и этот тайтл в ней уже лежит.`));
      } else {
        const target = existing;
        setBusyId(target.id);
        try {
          const res = await addToCollection(target.id, titleId);
          setCollections((prev) => prev.map((x) => (x.id === target.id ? res.collection : x)));
          setNewName("");
          setMsgError(false);
          setMsg(t(`“${target.name}” already exists — the title was added to it instead of creating a duplicate.`, `Коллекция «${target.name}» уже есть — тайтл добавлен в неё, дубликат не создан.`));
        } catch (e) {
          setMsgError(true);
          setMsg(e instanceof Error ? e.message : String(e));
        } finally {
          setBusyId(null);
        }
      }
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    setMsg("");
    setMsgError(false);
    try {
      const created = await createCollection(name);
      await addToCollection(created.id, titleId);
      const res = await fetchCollections();
      collectionsRef.current = res;
      setCollections(res);
      setNewName("");
      setMsg(t(`Created “${created.name}” and added the title.`, `Коллекция «${created.name}» создана, тайтл добавлен.`));
    } catch (e) {
      setMsgError(true);
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const inCount = collections.filter((c) => containsTitle(c)).length;

  return (
    <div className="kcol-pop-wrap" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        id="detailCollection"
        className="btn btn-ghost btn-lg dv-collection-btn"
        data-row={dataRow}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? `${id}-pop` : undefined}
        aria-label={t(`Add “${titleName}” to a collection`, `Добавить «${titleName}» в коллекцию`)}
        onClick={toggle}
        data-testid="detail-collection-btn"
      >
        <FolderPlus size={17} aria-hidden="true" />
        <span>{t("To collection", "В коллекцию")}</span>
        {inCount > 0 && (
          <span className="dv-collection-count" aria-hidden="true" data-testid="detail-collection-count">
            {inCount}
          </span>
        )}
      </button>
      {open && (
        <div
          ref={popRef}
          id={`${id}-pop`}
          className="kcol-pop"
          role="dialog"
          aria-modal="false"
          aria-label={t("Collections", "Коллекции")}
          data-testid="collection-popover"
        >
          <p className="kcol-pop-title">{t("Add to collection", "В коллекцию")}</p>
          {loading ? (
            <p className="kcol-pop-hint" role="status">{t("Loading…", "Загружаем…")}</p>
          ) : loadError ? (
            <p className="kcol-pop-hint" role="alert" style={{ color: "#ffb3a8" }}>
              {t("Could not load collections: ", "Не удалось загрузить коллекции: ")}
              {loadError}
            </p>
          ) : collections.length === 0 ? (
            <p className="kcol-pop-hint" data-testid="collection-pop-empty">
              {t(
                "No collections yet. Create the first one below — the title will be added right away.",
                "Коллекций пока нет. Создайте первую ниже — тайтл сразу попадёт в неё.",
              )}
            </p>
          ) : (
            <ul className="kcol-pop-list" role="group" aria-label={t("Choose collections", "Выберите коллекции")}>
              {collections.map((c) => {
                const checked = containsTitle(c);
                return (
                  <li key={c.id}>
                    <div
                      role="checkbox"
                      tabIndex={0}
                      aria-checked={checked}
                      aria-label={`${c.name} — ${t("in collection", "в коллекции")}`}
                      aria-disabled={busyId === c.id || undefined}
                      className="kcol-check"
                      onClick={() => {
                        if (busyId == null) void toggleMembership(c);
                      }}
                      onKeyDown={(e) => onCheckboxKey(e, c)}
                      data-testid={`collection-check-${c.id}`}
                      data-checked={checked ? "true" : "false"}
                    >
                      <span className="kcol-check-box" aria-hidden="true">
                        {checked ? <Check size={13} strokeWidth={3} /> : null}
                      </span>
                      <span className="kcol-check-name">{c.name}</span>
                      <span className="kcol-check-count">{checked ? c.count : ""}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <form
            className="kcol-new-inline"
            onSubmit={(e) => {
              e.preventDefault();
              void createAndAdd();
            }}
          >
            <label htmlFor={`${id}-new`} className="kcol-pop-title" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>
              {t("New collection name", "Название новой коллекции")}
            </label>
            <input
              ref={newInputRef}
              id={`${id}-new`}
              className="kcol-input"
              type="text"
              value={newName}
              maxLength={80}
              placeholder={t("New collection…", "Новая коллекция…")}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  close(true);
                }
              }}
              data-testid="collection-new-inline-input"
            />
            <button type="submit" className="kcol-btn is-primary" disabled={creating} data-testid="collection-new-inline-btn">
              <Plus size={14} aria-hidden="true" />
              {creating ? "…" : t("Create", "Создать")}
            </button>
          </form>
          <p className="kcol-pop-hint" role="status" aria-live="polite" style={msgError ? { color: "#ffb3a8" } : undefined} data-testid="collection-pop-msg">
            {msg || t("Space or Enter toggles a collection, Esc closes the list.", "Пробел или Enter переключает коллекцию, Esc закрывает список.")}
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * Теги тайтла на деталке: чипы с «×» для удаления + поле добавления
 * (можно ввести несколько через запятую). Нормализацию делает сервер.
 */
export function TitleTagsBlock({ t, titleId }: { t: TFunc; titleId: string }) {
  const id = useId();
  const [tags, setTags] = useState<string[]>([]);
  const [allTags, setAllTags] = useState<TagUsage[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [msgError, setMsgError] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const [own, all] = await Promise.all([fetchTitleTags(titleId), fetchTags().catch(() => [] as TagUsage[])]);
      if (!mounted.current) return;
      setTags(own);
      setAllTags(all);
      setMsgError(false);
    } catch (e) {
      if (!mounted.current) return;
      setMsgError(true);
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [titleId]);

  useEffect(() => {
    setDraft("");
    setMsg("");
    void reload();
  }, [reload]);

  const persist = async (nextRaw: string[], okMessage: string) => {
    setBusy(true);
    setMsg("");
    setMsgError(false);
    try {
      const saved = await saveTitleTags(titleId, nextRaw);
      if (!mounted.current) return;
      setTags(saved);
      setMsg(okMessage);
      fetchTags()
        .then((all) => mounted.current && setAllTags(all))
        .catch(() => {});
    } catch (e) {
      if (!mounted.current) return;
      setMsgError(true);
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const addTags = async () => {
    const parts = splitTagInput(draft);
    const tooLong = parts.some((p) => p.length > MAX_TAG);
    if (parts.length === 0) {
      setMsgError(true);
      setMsg(t("Type a tag first, e.g. “date night”.", "Сначала введите тег, например «на вечер»."));
      return;
    }
    if (tooLong) {
      setMsgError(true);
      setMsg(t(`A tag can be at most ${MAX_TAG} characters long.`, `Тег не длиннее ${MAX_TAG} символов.`));
      return;
    }
    const lower = (s: string) => s.trim().toLowerCase();
    const merged = [...tags];
    for (const p of parts) {
      const v = lower(p);
      if (v && !merged.some((x) => lower(x) === v)) merged.push(v);
    }
    if (merged.length > 32) {
      setMsgError(true);
      setMsg(t("At most 32 tags per title.", "Не более 32 тегов на тайтл."));
      return;
    }
    setDraft("");
    await persist(merged, t("Tags saved.", "Теги сохранены."));
  };

  const removeTag = async (tag: string) => {
    if (busy) return;
    await persist(
      tags.filter((x) => x !== tag),
      t(`Tag “${tag}” removed.`, `Тег «${tag}» убран.`),
    );
  };

  // Quick-add suggestions: existing tags from the library that this title doesn't have yet.
  const suggestions = allTags
    .filter((u) => !tags.some((x) => x.toLowerCase() === u.name.toLowerCase()))
    .slice(0, 8);

  return (
    <div className="kcol-tags-block" data-testid="title-tags-block">
      <p className="kcol-tags-label" id={`${id}-label`}>
        {t("Tags", "Теги")}
      </p>
      <div className="kcol-tags-row" aria-live="polite" data-testid="title-tags-chips">
        {loading && tags.length === 0 ? (
          <span className="kcol-tag-msg">{t("Loading tags…", "Загружаем теги…")}</span>
        ) : tags.length === 0 ? (
          <span className="kcol-chip is-muted" data-testid="title-tags-empty">
            <Tag size={12} aria-hidden="true" />
            {t("No tags yet", "Тегов пока нет")}
          </span>
        ) : (
          tags.map((tag) => (
            <span key={tag} className="kcol-chip" data-testid={`title-tag-${tag}`}>
              <span>{tag}</span>
              <button
                type="button"
                className="kcol-tag-x"
                aria-label={t(`Remove tag “${tag}”`, `Убрать тег «${tag}»`)}
                onClick={() => void removeTag(tag)}
                disabled={busy}
                data-testid={`title-tag-remove-${tag}`}
              >
                <X size={12} aria-hidden="true" />
              </button>
            </span>
          ))
        )}
      </div>
      <form
        className="kcol-new"
        onSubmit={(e) => {
          e.preventDefault();
          void addTags();
        }}
      >
        <label htmlFor={`${id}-input`} className="kcol-tags-label" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>
          {t("Add a tag", "Добавить тег")}
        </label>
        <input
          id={`${id}-input`}
          className="kcol-input"
          type="text"
          value={draft}
          maxLength={160}
          placeholder={t("Add a tag: date night, New Year…", "Добавить тег: на вечер, новый год…")}
          onChange={(e) => setDraft(e.target.value)}
          aria-describedby={`${id}-msg`}
          aria-invalid={msgError || undefined}
          data-testid="title-tag-input"
        />
        <button type="submit" className="kcol-btn" disabled={busy} data-testid="title-tag-add">
          <Plus size={14} aria-hidden="true" />
          {t("Add", "Добавить")}
        </button>
      </form>
      {suggestions.length > 0 && (
        <div className="kcol-tags-row" aria-label={t("Existing tags", "Существующие теги")}>
          <span className="kcol-tag-msg">{t("Pick an existing tag:", "Выбрать существующий:")}</span>
          {suggestions.map((u) => (
            <button
              key={u.name}
              type="button"
              className="kcol-chip is-button"
              disabled={busy}
              onClick={() => void persist([...tags, u.name], t("Tags saved.", "Теги сохранены."))}
            >
              <Plus size={11} aria-hidden="true" />
              {u.name}
            </button>
          ))}
        </div>
      )}
      <p className={`kcol-tag-msg${msgError ? " is-error" : ""}`} id={`${id}-msg`} role="status" aria-live="polite" data-testid="title-tag-msg">
        {msg || t("Tags are stored on this computer and shown on the title page.", "Теги хранятся на этом компьютере и видны на странице тайтла.")}
      </p>
    </div>
  );
}

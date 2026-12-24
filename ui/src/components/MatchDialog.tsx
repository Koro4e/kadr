import { useEffect, useRef, useState } from "react";
import { X, Search, ArrowRight, WandSparkles } from "lucide-react";
import type { ApiText } from "../data";

/** Shape of the updated title returned by POST /api/titles/{id}/match. */
export type MatchTitle = {
  id: string;
  kind: "movie" | "series";
  title?: ApiText;
  original_title?: string | null;
  year?: number | null;
  rating?: number | null;
  external_ids?: unknown;
};

type MatchSuccess = {
  ok: true;
  changed: boolean;
  already_matched: boolean;
  previous_tmdb_id?: number | null;
  tmdb_id?: number | null;
  episodes?: { total?: number; renamed?: number; created?: number; failed?: number } | null;
  warning?: string | null;
  title?: MatchTitle | null;
};

type MatchFailure = { ok?: false; reason?: string | null; error?: string | null; title?: MatchTitle | null };

/** GET /api/discover/search — TMDB candidates by name. `kind` is "movie" | "tv" here. */
type Candidate = {
  tmdb_id: number;
  kind: "movie" | "tv";
  title: string;
  original_title?: string | null;
  year?: number | null;
  poster?: string | null;
  overview?: string | null;
};
type SearchPayload = {
  available?: boolean;
  reason?: string | null;
  items?: Candidate[];
  total?: number;
  truncated?: boolean;
  attribution?: string;
};

type Phase = "idle" | "busy" | "done" | "error";
type Tab = "search" | "id";

type Props = {
  /** Local title id (e.g. "local-title:…"). */
  titleId: string;
  title: string;
  /** "movie" | "series" — the local kind, only for messaging. */
  kind: "movie" | "series";
  lang: "ru" | "en";
  t: (en: string, ru: string) => string;
  onClose: () => void;
  /** Called with the updated title after a successful match (changed or already matched). */
  onMatched: (title: MatchTitle, info: { changed: boolean; already: boolean; episodes?: MatchSuccess["episodes"]; warning?: string | null }) => void;
};

export function tmdbIdOf(externalIds: unknown): number | null {
  if (!externalIds || typeof externalIds !== "object") return null;
  const raw = (externalIds as Record<string, unknown>).tmdb;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

const REASONS: Record<string, { ru: string; en: string }> = {
  not_found: { ru: "TMDB не знает такого номера. Проверьте цифру или попробуйте другой тип.", en: "TMDB has no item with this id. Check the number or try the other type." },
  kind_mismatch: { ru: "Этот номер принадлежит другому типу. Фильм ищется как «кино», сериал — как «сериал».", en: "This id belongs to the other type. Films are looked up as movie, series as tv." },
  provider_error: { ru: "TMDB сейчас не отвечает. Попробуйте чуть позже.", en: "TMDB is not responding right now. Try again a little later." },
  busy: { ru: "Сервис занят. Попробуйте ещё раз.", en: "The service is busy. Try again." },
  missing_credential: { ru: "Ключ TMDB не настроен — сопоставление недоступно.", en: "The TMDB key is not configured — matching is unavailable." },
  invalid_credential: { ru: "Ключ TMDB недействителен — сопоставление недоступно.", en: "The TMDB key is invalid — matching is unavailable." },
  demo_mode: { ru: "В демо-режиме сопоставление недоступно.", en: "Matching is unavailable in demo mode." },
};

const SEARCH_UNAVAILABLE: Record<string, { ru: string; en: string }> = {
  demo_mode: { ru: "В демо-режиме поиск по названию недоступен — введите номер в TMDB вручную.", en: "Name search is unavailable in demo mode — enter the TMDB id manually." },
  missing_credential: { ru: "Поиск по названию недоступен: ключ TMDB не настроен. Введите номер в TMDB вручную.", en: "Name search is unavailable: the TMDB key is not configured. Enter the TMDB id manually." },
  invalid_credential: { ru: "Поиск по названию недоступен: ключ TMDB недействителен. Введите номер в TMDB вручную.", en: "Name search is unavailable: the TMDB key is invalid. Enter the TMDB id manually." },
  provider_error: { ru: "TMDB сейчас не отвечает. Можно повторить или ввести номер вручную.", en: "TMDB is not responding right now. Try again or enter the TMDB id manually." },
};

/**
 * 「Уточнить метаданные」 — manual link of a local title to a TMDB entry.
 * Two ways: find the title by name in TMDB (movie/tv filtered) or type its TMDB id.
 * `kind` is always sent explicitly from the chosen candidate (movie | tv), so a
 * film id can never be mistaken for a series.
 */
export function MatchDialog({ titleId, title, kind, lang, t, onClose, onMatched }: Props) {
  const [current, setCurrent] = useState<number | null>(null);
  const [mode, setMode] = useState<"movie" | "tv">(kind === "series" ? "tv" : "movie");
  const [tab, setTab] = useState<Tab>("search");
  const [query, setQuery] = useState(title);
  const [results, setResults] = useState<Candidate[] | null>(null);
  const [searchState, setSearchState] = useState<"idle" | "loading" | "ready" | "unavailable" | "error">("idle");
  const [searchNote, setSearchNote] = useState("");
  const [searchTotal, setSearchTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [attribution, setAttribution] = useState("");
  const [value, setValue] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [failure, setFailure] = useState<{ reason: string; message: string } | null>(null);
  const [success, setSuccess] = useState<{ changed: boolean; already: boolean; episodes?: MatchSuccess["episodes"]; warning?: string | null; title?: string | null } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const idRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const requestRef = useRef(0);
  const searchSeq = useRef(0);

  useEffect(() => {
    const id = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, []);

  useEffect(() => {
    if (phase !== "done") return;
    const id = requestAnimationFrame(() => doneRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [phase]);

  useEffect(() => {
    if (tab === "id") requestAnimationFrame(() => idRef.current?.focus());
  }, [tab]);

  // Real current match: the catalog tuple carries no external ids, so ask the title endpoint once.
  useEffect(() => {
    let alive = true;
    fetch(`/api/titles/${encodeURIComponent(titleId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { title?: { external_ids?: unknown } } | null) => {
        if (alive && data?.title) setCurrent(tmdbIdOf(data.title.external_ids));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [titleId]);

  // Debounced name search. The text is derived from the filed name, which carries
  // technical noise ("Big Buck Bunny 720 10s 1MB") — strip it for the query only.
  useEffect(() => {
    if (tab !== "search" || success) return;
    const q = cleanQuery(query, title);
    if (q.length < 2) {
      setResults(null);
      setSearchState("idle");
      setSearchNote("");
      return;
    }
    const seq = ++searchSeq.current;
    setSearchState("loading");
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ q, kind: mode, limit: "12", language: lang });
      fetch(`/api/discover/search?${params.toString()}`, { headers: { Accept: "application/json" } })
        .then(async (r) => {
          const data = (await r.json().catch(() => null)) as SearchPayload | null;
          if (seq !== searchSeq.current) return;
          if (!r.ok || !data || data.available === false) {
            const reason = String(data?.reason || (r.status === 404 ? "unavailable" : "provider_error"));
            const known = SEARCH_UNAVAILABLE[reason];
            setResults([]);
            setSearchState("unavailable");
            setSearchNote(known ? (lang === "ru" ? known.ru : known.en) : t("Name search is unavailable right now — enter the TMDB id manually.", "Поиск по названию сейчас недоступен — введите номер в TMDB вручную."));
            return;
          }
          const items = (Array.isArray(data.items) ? data.items : []).filter((c) => c && typeof c.tmdb_id === "number" && (c.kind === "movie" || c.kind === "tv"));
          setResults(items);
          setSearchTotal(typeof data.total === "number" ? data.total : items.length);
          setTruncated(Boolean(data.truncated));
          setAttribution(data.attribution || "Metadata by TMDB (themoviedb.org)");
          setSearchState("ready");
          setSearchNote("");
        })
        .catch(() => {
          if (seq !== searchSeq.current) return;
          setResults([]);
          setSearchState("unavailable");
          setSearchNote(t("Name search is unavailable right now — enter the TMDB id manually.", "Поиск по названию сейчас недоступен — введите номер в TMDB вручную."));
        });
    }, 380);
    return () => window.clearTimeout(timer);
  }, [query, mode, tab, lang, success, title, t]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const items = Array.from(
        panel.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])"),
      ).filter((n) => n.offsetParent !== null);
      if (!items.length) return;
      e.preventDefault();
      e.stopPropagation();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = at + (e.shiftKey ? -1 : 1);
      (next < 0 ? items[items.length - 1] : next >= items.length ? items[0] : items[next]).focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const parsed = /^\d{1,9}$/.test(value.trim()) ? Number(value.trim()) : null;
  const canSubmit = parsed != null && parsed > 0 && phase !== "busy" && pendingId == null;

  /** Send PATCH /match. `kind` always comes from the explicit choice or the candidate itself. */
  const runMatch = async (tmdbId: number, matchKind: "movie" | "tv", label?: string | null) => {
    if (!Number.isFinite(tmdbId) || tmdbId <= 0 || phase === "busy" || pendingId != null) return;
    const id = ++requestRef.current;
    setPendingId(tmdbId);
    setPhase("busy");
    setFailure(null);
    try {
      const response = await fetch(`/api/titles/${encodeURIComponent(titleId)}/match`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tmdb_id: tmdbId, kind: matchKind, language: lang }),
      });
      const data = (await response.json().catch(() => ({}))) as Partial<MatchSuccess> & Partial<MatchFailure>;
      if (id !== requestRef.current) return;
      if (response.ok && data.ok) {
        const info = { changed: Boolean(data.changed), already: Boolean(data.already_matched), episodes: data.episodes ?? undefined, warning: data.warning ?? null, title: label ?? null };
        setSuccess(info);
        setPhase("done");
        setPendingId(null);
        const nextId = tmdbIdOf(data.title?.external_ids) ?? data.tmdb_id ?? tmdbId;
        if (nextId) setCurrent(nextId);
        if (data.title && typeof data.title === "object") onMatched(data.title, info);
        return;
      }
      const reason = String(data.reason || (response.status === 404 ? "not_found" : response.status >= 500 ? "provider_error" : "bad_request"));
      const known = REASONS[reason];
      const message = known ? (lang === "ru" ? known.ru : known.en) : (data.error || `HTTP ${response.status}`);
      setFailure({ reason, message });
      setPhase("error");
      setPendingId(null);
    } catch {
      if (id !== requestRef.current) return;
      setFailure({ reason: "network", message: t("Could not reach the local server. Check the connection and try again.", "Не удалось связаться с локальным сервером. Проверьте соединение и попробуйте снова.") });
      setPhase("error");
      setPendingId(null);
    }
  };

  const kindBadge = (k: "movie" | "tv") => (k === "movie" ? t("Film", "Фильм") : t("Series", "Сериал"));

  return (
    <div className="match-layer" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="match-panel" ref={panelRef} role="dialog" aria-modal="true" aria-labelledby="match-title" aria-describedby="match-desc">
        <div className="match-top">
          <span className="match-kicker">{t("Metadata", "Метаданные")}</span>
          <button type="button" className="match-close" onClick={onClose} aria-label={t("Close", "Закрыть")}>
            <X aria-hidden="true" />
          </button>
        </div>
        <h2 className="match-title" id="match-title">{t("Match with TMDB", "Уточнить метаданные")}</h2>
        <p className="match-desc" id="match-desc">
          {t(
            `“${title}” can be linked to a TMDB entry: poster, synopsis, cast and legal offers appear once it matches.`,
            `«${title}» можно привязать к записи в TMDB: постер, описание, актёры и легальные площадки появятся после сопоставления.`,
          )}
        </p>
        <dl className="match-current">
          <div>
            <dt>{t("Current match", "Текущее совпадение")}</dt>
            <dd>{current ? `TMDB #${current}` : t("not matched", "не сопоставлено")}</dd>
          </div>
          <div>
            <dt>{t("Title type", "Тип тайтла")}</dt>
            <dd>{kind === "series" ? t("Series", "Сериал") : t("Film", "Фильм")}</dd>
          </div>
        </dl>
        {success ? (
          <div className="match-result" role="status" aria-live="polite">
            <b>{success.changed ? t("Matched", "Сопоставлено") : t("Already matched", "Уже сопоставлено")}</b>
            <p>
              {success.changed
                ? t("The title now uses TMDB metadata. The page has been refreshed.", "Тайтл обновлён данными TMDB. Страница обновлена.")
                : t("This title was already linked to the same TMDB entry — nothing changed.", "Этот тайтл уже был привязан к той же записи TMDB — ничего не изменилось.")}
            </p>
            {success.episodes && (success.episodes.renamed || success.episodes.created) ? (
              <ul className="match-episodes">
                <li>{t("Episodes updated", "Обновлено серий")}: {success.episodes.renamed ?? 0}</li>
                <li>{t("Episodes created", "Создано серий")}: {success.episodes.created ?? 0}</li>
                {success.episodes.failed ? <li>{t("Failed", "Не удалось")}: {success.episodes.failed}</li> : null}
              </ul>
            ) : null}
            {success.warning ? <p className="match-warning">{success.warning}</p> : null}
            <div className="match-actions">
              <button ref={doneRef} type="button" className="btn btn-primary btn-lg" onClick={onClose}>{t("Done", "Готово")}</button>
            </div>
          </div>
        ) : (
          <>
            <div className="match-tabs" role="tablist" aria-label={t("How to find the title", "Как найти тайтл")}>
              <button
                type="button"
                role="tab"
                id="match-tab-search"
                aria-selected={tab === "search"}
                aria-controls="match-panel-search"
                className={"match-tab" + (tab === "search" ? " is-on" : "")}
                onClick={() => { setTab("search"); setFailure(null); }}
              >
                {t("By name", "По названию")}
              </button>
              <button
                type="button"
                role="tab"
                id="match-tab-id"
                aria-selected={tab === "id"}
                aria-controls="match-panel-id"
                className={"match-tab" + (tab === "id" ? " is-on" : "")}
                onClick={() => { setTab("id"); setFailure(null); }}
              >
                {t("By TMDB id", "По номеру TMDB")}
              </button>
            </div>
            <fieldset className="match-kinds">
              <legend>{t("Look up in TMDB as", "Искать в TMDB как")}</legend>
              <label className={"match-kind" + (mode === "movie" ? " is-on" : "")}>
                <input type="radio" name="match-kind" value="movie" checked={mode === "movie"} onChange={() => { setMode("movie"); setFailure(null); }} />
                {t("Film", "Кино")}
              </label>
              <label className={"match-kind" + (mode === "tv" ? " is-on" : "")}>
                <input type="radio" name="match-kind" value="tv" checked={mode === "tv"} onChange={() => { setMode("tv"); setFailure(null); }} />
                {t("Series", "Сериал")}
              </label>
            </fieldset>

            {tab === "search" && (
              <div className="match-search" id="match-panel-search" role="tabpanel" aria-labelledby="match-tab-search">
                <label className="match-field">
                  <span>{t("Title name", "Название")}</span>
                  <span className="match-input-wrap match-input-text">
                    <Search size={16} aria-hidden="true" />
                    <input
                      ref={searchRef}
                      type="search"
                      autoComplete="off"
                      spellCheck={false}
                      value={query}
                      onChange={(e) => { setQuery(e.target.value); if (phase === "error") { setFailure(null); setPhase("idle"); } }}
                      placeholder={mode === "movie" ? t("e.g. The Matrix", "Например, Матрица") : t("e.g. Breaking Bad", "Например, Во все тяжкие")}
                      aria-label={t("Search TMDB by title name", "Поиск в TMDB по названию")}
                    />
                  </span>
                </label>
                <div className="match-results" role="region" aria-label={t("TMDB candidates", "Найденные тайтлы TMDB")} aria-busy={searchState === "loading"}>
                  {searchState === "loading" && results === null && (
                    <p className="match-note">{t("Looking in TMDB…", "Ищем в TMDB…")}</p>
                  )}
                  {searchState === "unavailable" && (
                    <p className="match-note" role="status">
                      {searchNote}{" "}
                      <button type="button" className="match-inline-link" onClick={() => setTab("id")}>{t("Enter the id", "Ввести номер")}</button>
                    </p>
                  )}
                  {searchState === "ready" && results && results.length === 0 && (
                    <p className="match-note" role="status">
                      {t("Nothing found. Try another spelling, the other type, or the TMDB id.", "Ничего не найдено. Попробуйте другое написание, другой тип или номер в TMDB.")}
                    </p>
                  )}
                  {results && results.length > 0 && (
                    <ul className="match-list" aria-label={t("TMDB candidates", "Найденные тайтлы TMDB")}>
                      {results.map((c) => (
                        <li key={c.kind + ":" + c.tmdb_id} className="match-cand">
                          <button
                            type="button"
                            className="match-cand-btn"
                            disabled={phase === "busy"}
                            aria-label={t(
                              `Match with ${c.title}${c.year ? " (" + c.year + ")" : ""}, ${kindBadge(c.kind)}, TMDB id ${c.tmdb_id}`,
                              `Сопоставить с «${c.title}»${c.year ? " (" + c.year + ")" : ""}, ${kindBadge(c.kind)}, TMDB #${c.tmdb_id}`,
                            )}
                            onClick={() => void runMatch(c.tmdb_id, c.kind, c.title)}
                          >
                            <span className="match-poster" aria-hidden="true">
                              {c.poster ? (
                                <img src={c.poster} alt="" loading="lazy" decoding="async" draggable={false} onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }} />
                              ) : (
                                <i>{c.title.trim().slice(0, 1).toUpperCase()}</i>
                              )}
                            </span>
                            <span className="match-cand-copy">
                              <span className="match-cand-title">{c.title}</span>
                              {c.original_title && c.original_title.toLowerCase() !== c.title.toLowerCase() && (
                                <span className="match-cand-original">{c.original_title}</span>
                              )}
                              {c.overview && <span className="match-cand-overview">{c.overview}</span>}
                            </span>
                            <span className="match-cand-meta">
                              <span className={"match-badge is-" + c.kind}>{kindBadge(c.kind)}</span>
                              {c.year ? <span className="match-cand-year">{c.year}</span> : null}
                              <span className="match-cand-id">#{c.tmdb_id}</span>
                            </span>
                            <span className="match-cand-go" aria-hidden="true">
                              {pendingId === c.tmdb_id ? <i className="match-spin" /> : pendingId == null && phase === "busy" ? null : <ArrowRight size={17} />}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {searchState === "ready" && results && results.length > 0 && (
                    <p className="match-note match-attr-line">
                      {truncated && searchTotal > results.length
                        ? t(`Showing ${results.length} of ${searchTotal} — refine the name if it is not here. `, `Показано ${results.length} из ${searchTotal} — уточните название, если нужного нет. `)
                        : null}
                      {attribution || "Metadata by TMDB (themoviedb.org)"}
                    </p>
                  )}
                </div>
              </div>
            )}

            {tab === "id" && (
              <form
                className="match-form"
                id="match-panel-id"
                role="tabpanel"
                aria-labelledby="match-tab-id"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (parsed != null && parsed > 0) void runMatch(parsed, mode, null);
                }}
              >
                <label className="match-field">
                  <span>{t("TMDB id", "Номер в TMDB")}</span>
                  <span className="match-input-wrap">
                    <Search size={16} aria-hidden="true" />
                    <input
                      ref={idRef}
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      spellCheck={false}
                      value={value}
                      onChange={(e) => { setValue(e.target.value.replace(/[^\d]/g, "").slice(0, 9)); if (phase === "error") { setFailure(null); setPhase("idle"); } }}
                      placeholder={mode === "movie" ? "603" : "1396"}
                      aria-describedby="match-hint"
                      aria-invalid={phase === "error" ? true : undefined}
                      aria-label={t("TMDB id", "Номер в TMDB")}
                    />
                  </span>
                </label>
                <p className="match-hint" id="match-hint">
                  {t(
                    "The number is in themoviedb.org URL of the title, e.g. /movie/603 or /tv/1396. The kind must match: films are movie ids, series are tv ids.",
                    "Номер виден в адресе страницы themoviedb.org: /movie/603 для фильма или /tv/1396 для сериала. Тип должен совпадать: у фильмов — movie, у сериалов — tv.",
                  )}
                </p>
                <div className="match-actions">
                  <button type="submit" className="btn btn-primary btn-lg" disabled={!canSubmit}>
                    {phase === "busy" ? t("Checking TMDB…", "Сверяем с TMDB…") : t("Match", "Сопоставить")}
                    {phase === "busy" ? null : <ArrowRight size={17} aria-hidden="true" />}
                  </button>
                  <button type="button" className="btn btn-ghost btn-lg" onClick={onClose}>
                    {t("Cancel", "Отмена")}
                  </button>
                </div>
              </form>
            )}

            {phase === "error" && failure && (
              <p className="match-error" role="alert">
                <b>{t("Not matched", "Не сопоставлено")}</b>
                {failure.message}
              </p>
            )}
            {phase === "idle" && pendingId == null && tab === "search" && (
              <p className="match-foot">
                <WandSparkles size={13} aria-hidden="true" />{" "}
                {t(
                  "Pick a candidate — the title is redrawn from TMDB. The file and your watch progress stay untouched.",
                  "Выберите подходящий тайтл — описание и оформление обновятся из TMDB. Файл и ваш прогресс не меняются.",
                )}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Derive a search phrase from the displayed title. Scanned names may carry file
 * noise ("Big Buck Bunny 720 10s 1MB", "Some.Film.2010.1080p"): strip quality /
 * size / duration tokens for the query only, never change the stored title.
 */
export function cleanQuery(input: string, original: string): string {
  let s = input.trim();
  if (!s) return "";
  if (s === original.trim()) {
    s = s
      .replace(/\.[a-z0-9]{2,4}$/i, "")
      .replace(/(^|[\s._-])(480p|576p|720p?|1080p?|1440p|2160p|2160|4k|uhd|hdr10\+?|hdr|x264|x265|hevc|aac|bluray|web-?dl|hdrip|dvdrip|remux|proper|repack|subtitled|subbed|dubbed)(?=$|[\s._-])/gi, " ")
      .replace(/(^|[\s._-])\d{1,3}\s?(s|sec|secs|seconds|m|min|mins|h|hr|hours)(?=$|[\s._-])/gi, " ")
      .replace(/(^|[\s._-])\d+(?:[.,]\d+)?\s?(kb|mb|gb|tb)(?=$|[\s._-])/gi, " ")
      .replace(/[._]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[\s-]+|[\s-]+$/g, "");
  }
  return s || input.trim();
}

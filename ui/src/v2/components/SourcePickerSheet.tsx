import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Film, HardDrive, Play, RefreshCw, Star } from "lucide-react";
import {
  fetchPlugins,
  searchSources,
  type SourceCandidate,
  type SourceQuality,
  type SourceSearchMeta,
  type SourcesSearchResponse,
} from "../../plugins-api";
import { readSearchCache as readCache, searchCacheKey, searchSourcesCached, writeSearchCache as writeCache } from "../../sources-search-cache";
import { normalizeQuery, onlineQueries, pickStorageKey, pinCandidate, providerRank, readPinned, sourceMetaFor } from "../../online-autoplay";
import { useApp } from "../state/AppContext";
import { bumpSourceLaunch, closeSourcePicker, setPreferredSource, useSourcePicker, type SourcePickerState } from "../lib/sourcePicker";
import { setPendingLocalFile } from "../lib/localPlayback";
import { navigate, watchHref } from "../lib/router";
import { Button, Sheet } from "./ui";

/* ─────────────────────────── provider identity ─────────────────────────── */

type ProviderBrand = { name: string; mark: string; voice: string };

const PROVIDER_BRANDS: Record<string, ProviderBrand> = {
  "org.kadr.kinobase": { name: "Kinobase", mark: "K", voice: "Русская озвучка" },
  "org.kadr.lordfilm": { name: "LordFilm", mark: "L", voice: "Русский дубляж" },
  "org.kadr.collaps": { name: "Collaps", mark: "C", voice: "Озвучки в наличии" },
  "org.kadr.videohub": { name: "VideoHUB", mark: "VH", voice: "Озвучки в наличии" },
  "org.kadr.vidlink": { name: "Vidlink", mark: "V", voice: "Русская озвучка" },
  "org.kadr.dailymotion": { name: "Dailymotion", mark: "D", voice: "Оригинал" },
  "org.kadr.rutube": { name: "Rutube", mark: "R", voice: "Оригинал" },
  "org.kadr.ua-official": { name: "UA Official", mark: "UA", voice: "Украинская" },
  "org.kadr.archive-public-domain": { name: "Archive", mark: "A", voice: "Оригинал" },
  "org.kadr.youtube-official": { name: "YouTube Official", mark: "Y", voice: "" },
  "org.kadr.iptv-public": { name: "IPTV Public", mark: "IP", voice: "—" },
};

export function providerLabel(id: string): string {
  if (PROVIDER_BRANDS[id]) return PROVIDER_BRANDS[id].name;
  const clean = (id || "online").replace(/^org\.kadr\./, "").replace(/^source\./, "").replace(/^lampac\./, "Lampac ");
  return clean
    .split(/[-_.]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function brandFor(id: string): ProviderBrand {
  if (PROVIDER_BRANDS[id]) return PROVIDER_BRANDS[id];
  const label = providerLabel(id);
  return { name: label, mark: label.slice(0, 1).toUpperCase() || "?", voice: "" };
}

/* ─────────────────────────── labels ─────────────────────────── */

/** Качество в строке списка: число, которое человек сравнивает между источниками. */
function qualityShort(q?: SourceQuality | null): string {
  const h = q && Number.isFinite(q.height) ? Math.round(q.height) : 0;
  if (!h || h <= 0) return "";
  if (h >= 4320) return "8K";
  if (h >= 2160) return "4K";
  return `${h}p`;
}

/** Состояние плагина словами; «ok» и «unknown» не показываем. */
function healthText(health: string | undefined, ru: boolean): string {
  if (!health || health === "ok" || health === "unknown") return "";
  if (!ru) return health;
  return health === "degraded" ? "Работает с перебоями" : "Источник сбоит";
}

const LANG_WORDS: Record<string, string> = {
  ru: "Русский", rus: "Русский", russian: "Русский",
  en: "Английский", eng: "Английский", english: "Английский",
  uk: "Украинский", ukr: "Украинский", ukrainian: "Украинский",
  kk: "Казахский", de: "Немецкий", fr: "Французский", es: "Испанский", it: "Итальянский", ja: "Японский", pl: "Польский", tr: "Турецкий",
};

function voiceText(c: SourceCandidate): string {
  const langs = (c.quality?.audio_langs || []).map((l) => LANG_WORDS[(l || "").trim().toLowerCase()] || l).filter(Boolean);
  if (langs.length) return Array.from(new Set(langs)).slice(0, 2).join(" · ");
  const brand = brandFor(c.provider);
  if (brand.voice && brand.voice !== "—") return brand.voice;
  return "";
}

function protocolText(protocol: string): string {
  const p = (protocol || "").toLowerCase();
  if (p === "hls") return "HLS, адаптивный поток";
  if (p === "mp4") return "MP4";
  if (p === "webm") return "WebM";
  if (p === "dash") return "DASH";
  return (protocol || "").toUpperCase();
}

function cleanEpisodeText(raw: string): string {
  // Хвосты вроде «(S01E02)», «сезон 1, серия 2», «2 серия», «(2019)» из названия карточки.
  return raw
    .replace(/\(?\s*(?:s\d+\s*e\d+|\d{1,2}\s*(?:сезон|серия|серии|серий|season|episode))\s*\)?/gi, " ")
    .replace(/\(?\s*(?:18|19|20)\d{2}\s*\)?/g, " ")
    .replace(/[|·.,–—-]+\s*$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/* ─────────────────────────── search engine ─────────────────────────── */

type Status = "searching" | "available" | "empty" | "unavailable" | "error";

type Phase = {
  status: Status;
  candidates: SourceCandidate[];
  message: string;
  tookMs: number;
  /** Поиск ответил хотя бы раз (для «уточнить запрос» и авто-закрытия ошибок). */
  answered: boolean;
};

const INITIAL: Phase = { status: "searching", candidates: [], message: "", tookMs: 0, answered: false };

/** Публикация результатов для других экранов (на случай отладки/аналитики). */
function publish(event: "open" | "search" | "pick" | "retry" | "empty" | "close", detail?: Record<string, unknown>): void {
  try {
    window.dispatchEvent(new CustomEvent("kadr:sources-picker", { detail: { event, ...detail } }));
  } catch {
    /* CustomEvent может быть недоступен в старых WebView — не критично */
  }
}

function errorMessageOf(e: unknown, ru: boolean): string {
  const message = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  if (/abort/i.test(message)) return "";
  return ru
    ? "Не удалось выполнить поиск онлайн-источников. Проверьте соединение с сервером KADR."
    : "Could not search online sources. Check the connection to the KADR server.";
}

function useSourceSearch(ctx: SourcePickerState | null): Phase & { retry: () => void; query: string; altQuery: string; refresh: () => void } {
  const app = useApp();
  const ru = app.ru;
  const [phase, setPhase] = useState<Phase>(INITIAL);
  const [nonce, setNonce] = useState(0);
  const [force, setForce] = useState(false);
  const seqRef = useRef(0);

  const cleanTitle = ctx ? normalizeQuery(ctx.title) : "";
  const cleanOriginal = ctx ? normalizeQuery(ctx.originalTitle || "") : "";
  const meta: SourceSearchMeta = useMemo(
    () => (ctx ? { ...sourceMetaFor({ year: ctx.year, kind: ctx.series ? "series" : "movie", originalTitle: ctx.originalTitle, titleId: ctx.titleId }) } : {}),
    [ctx],
  );
  const { queries, alt } = useMemo(() => {
    const q = onlineQueries({ title: cleanTitle, originalTitle: cleanOriginal });
    return { queries: q.queries, alt: q.original && q.original.toLowerCase() !== cleanTitle.toLowerCase() ? q.original : "" };
  }, [cleanTitle, cleanOriginal]);

  useEffect(() => {
    if (!ctx) return;
    const my = ++seqRef.current;
    const cached = !force ? queries.map((q) => readCache(q, meta)).find((l) => l && l.length) : null;
    if (cached && cached.length) {
      setPhase({ status: "available", candidates: cached, message: "", tookMs: 0, answered: true });
    } else {
      setPhase({ ...INITIAL });
    }
    let alive = true;
    const run = async () => {
      if (!queries.length) {
        if (my === seqRef.current && alive) setPhase({ status: "empty", candidates: [], message: "", tookMs: 0, answered: true });
        return;
      }
      let lastMessage = "";
      let sawAvailable = false;
      for (const q of queries) {
        if (!alive || my !== seqRef.current) return;
        try {
          if (force) {
            try {
              const k = searchCacheKey(q, meta);
              window.localStorage.removeItem(k);
            } catch {
              /* noop */
            }
          }
          const data: SourcesSearchResponse = await (force ? searchSources(q, 1, {}, meta) : searchSourcesCached(q, 1, meta));
          if (!alive || my !== seqRef.current) return;
          sawAvailable = data.available !== false;
          if (data.available === false) {
            lastMessage = data.message || (!ru ? "Online sources are unavailable right now." : "Онлайн-источники сейчас недоступны.");
            continue;
          }
          const list = Array.isArray(data.candidates) ? data.candidates : [];
          if (list.length) writeCache(q, meta, list);
          if (list.length) {
            setPhase({ status: "available", candidates: list, message: "", tookMs: data.took_ms || 0, answered: true });
            publish("search", { count: list.length, query: q });
            return;
          }
          publish("search", { count: 0, query: q });
        } catch (e) {
          if (!alive || my !== seqRef.current) return;
          const m = errorMessageOf(e, ru);
          if (m) lastMessage = m;
        }
      }
      if (!alive || my !== seqRef.current) return;
      setPhase({ status: sawAvailable ? "empty" : lastMessage ? "unavailable" : "empty", candidates: [], message: lastMessage, tookMs: 0, answered: true });
    };
    void run();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx?.seq, nonce, force, cleanTitle, cleanOriginal, meta.year, meta.kind]);

  const retry = useCallback(() => {
    setForce(true);
    setNonce((n) => n + 1);
  }, [force]);
  const refresh = useCallback(() => {
    setForce(false);
    setNonce((n) => n + 1);
  }, []);

  return { ...phase, retry, refresh, query: cleanTitle, altQuery: alt };
}

/* ─────────────────────────── plugin health (провайдеры) ─────────────────────────── */

type PluginStatus = { name?: string; health?: string; enabled?: boolean };

function useProviderCatalog(open: boolean): Record<string, PluginStatus> {
  const [map, setMap] = useState<Record<string, PluginStatus>>({});
  useEffect(() => {
    if (!open) return;
    let alive = true;
    fetchPlugins({ timeoutMs: 4500 })
      .then((res) => {
        if (!alive) return;
        const next: Record<string, PluginStatus> = {};
        for (const p of res.plugins || []) {
          next[p.id] = { name: p.name, health: p.health, enabled: p.enabled };
        }
        setMap(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [open]);
  return map;
}

/* ─────────────────────────── UI atoms ─────────────────────────── */

function BrandBadge({ provider }: { provider: string }) {
  return (
    <span className="ksrc-badge" aria-hidden="true">
      {brandFor(provider).mark}
    </span>
  );
}

/* ─────────────────────────── component ─────────────────────────── */

export function SourcePickerSheet() {
  const app = useApp();
  const { ru } = app;
  const ctx = useSourcePicker();
  const search = useSourceSearch(ctx);
  const plugins = useProviderCatalog(Boolean(ctx));
  const [busyId, setBusyId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Новая сессия шита — чистим временное состояние.
  useEffect(() => {
    if (!ctx) return;
    setBusyId(null);
    publish("open", { title: ctx.title });
  }, [ctx?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  const episode = ctx?.series ? (ctx.episode ?? { season: 1, episode: 1 }) : undefined;
  const pinned = ctx ? readPinned(pickStorageKey(ctx.titleId, ctx.title)) : null;

  type Row = { c: SourceCandidate; rank: number };
  const rows: Row[] = useMemo(() => {
    const list = (search.candidates || []).filter((c) => c && (c.playable || c.quality?.height));
    const playable = list.filter((c) => c.playable);
    const unavailable = list.filter((c) => !c.playable);
    const order = playable
      .map((c, i) => ({ c, pin: c.id === pinned ? 0 : 1, pr: providerRank(c.provider), score: -(c.score || 0), i }))
      .sort((a, b) => a.pin - b.pin || a.pr - b.pr || a.score - b.score || a.i - b.i)
      .map((x, idx) => ({ c: x.c, rank: idx + 1 }));
    return [...order, ...unavailable.map((c) => ({ c, rank: 0 }))];
  }, [search.candidates, pinned]);

  const searching = search.status === "searching" && rows.length === 0;

  const close = useCallback(() => {
    if (busyId) return;
    publish("close");
    closeSourcePicker();
  }, [busyId]);

  const launch = useCallback(
    (row: Row) => {
      if (!ctx || busyId) return;
      const c = row.c;
      const preferred = { candidateId: c.id, provider: c.provider };
      // Выбор уходит и в стор, и в опции запуска: PlayerPage резолвит именно этот кандидат,
      // а в ТВ-режиме AppContext.startTvPlay отправит на телевизор выбранный источник.
      setPreferredSource(ctx.titleId, preferred);
      pinCandidate(ctx.titleId, ctx.title, c.id);
      setBusyId(c.id);
        publish("pick", { provider: c.provider, candidateId: c.id });
      closeSourcePicker();
      bumpSourceLaunch();
      app.startPlay(
        ctx.apiTitle ?? {
          id: ctx.titleId,
          title: { ru: ctx.title, en: ctx.title },
          original_title: ctx.originalTitle,
          kind: ctx.series ? "series" : "movie",
          year: ctx.year ? Number(ctx.year) : undefined,
        },
        {
          season: ctx.series ? (ctx.episode?.season ?? 1) : undefined,
          episode: ctx.series ? (ctx.episode?.episode ?? 1) : undefined,
          position: ctx.position,
          preferred,
        },
      );
    },
    [ctx, busyId, app],
  );

  const onPickLocal = useCallback(
    (file: File | null) => {
      if (!ctx || !file) return;
      setPendingLocalFile(file, ctx.titleId);
      setPreferredSource(ctx.titleId, null);
      publish("pick", { provider: "local", name: file.name });
      closeSourcePicker();
      bumpSourceLaunch();
      navigate(watchHref(ctx.titleId, { season: ctx.series ? ctx.episode?.season : undefined, episode: ctx.series ? ctx.episode?.episode : undefined, position: ctx.position }));
    },
    [ctx],
  );

  if (!ctx) return null;

  const stateText = (() => {
    if (searching) {
      return ru
        ? search.query
          ? `Ищем «${search.query}»${search.altQuery ? ` и «${search.altQuery}»` : ""}…`
          : "Ищем источники…"
        : search.query
          ? `Searching for “${search.query}”${search.altQuery ? ` and “${search.altQuery}”` : ""}…`
          : "Searching sources…";
    }
    if (search.status === "unavailable") {
      return search.message || (ru ? "Онлайн-источники сейчас недоступны." : "Online sources are unavailable right now.");
    }
    if (search.status === "error") return search.message;
    return "";
  })();

  const title = ru ? "Выберите источник" : "Choose a source";

  const playableCount = rows.filter((r) => r.c.playable).length;

  return (
    <Sheet open onClose={close} title={title} className="ksrc-sheet" overlayClassName="ksrc-overlay">
      <div className="ksrc" aria-busy={searching}>
        {/* ── что запускаем и сколько нашли ── */}
        <div className="ksrc-meta">
          <div className="ksrc-meta__poster" aria-hidden="true">
            {ctx.poster ? <img src={ctx.poster} alt="" /> : <Film size={22} strokeWidth={1.8} />}
          </div>
          <div className="ksrc-meta__text">
            <div className="ksrc-meta__title">{ctx.title}</div>
            <div className="ksrc-meta__sub">
              {episode
                ? ru
                  ? `Запустится сезон ${episode.season}, серия ${episode.episode}`
                  : `Starting season ${episode.season}, episode ${episode.episode}`
                : ctx.series
                  ? ru ? "Сериал" : "Series"
                  : ru ? "Фильм" : "Film"}
              {!episode && ctx.year ? `, ${ctx.year}` : ""}
            </div>
            <div className="ksrc-meta__status" role="status" aria-live="polite">
              {searching ? (
                <>
                  <span className="spinner ksrc-spinner" aria-hidden="true" />
                  {ru ? "Ищем источники…" : "Searching sources…"}
                </>
              ) : rows.length ? (
                ru ? `Найдено источников: ${playableCount}` : `Sources found: ${playableCount}`
              ) : null}
            </div>
          </div>
        </div>

        {/* ── скелетоны, пока поиск идёт и ещё ничего нет ── */}
        {searching && (
          <>
            <ul className="ksrc-list" aria-hidden="true">
              {[0, 1, 2].map((i) => (
                <li key={i} className="ksrc-skel">
                  <span className="skeleton ksrc-skel__icon" />
                  <span className="ksrc-skel__lines">
                    <span className="skeleton ksrc-skel__line" />
                    <span className="skeleton ksrc-skel__line ksrc-skel__line--short" />
                  </span>
                </li>
              ))}
            </ul>
            <p className="ksrc-hint">{stateText}</p>
          </>
        )}

        {/* ── список источников ── */}
        {rows.length > 0 && (
          <ul className="ksrc-list" role="listbox" aria-label={ru ? "Найденные источники" : "Found sources"}>
            {rows.map((row, idx) => {
              const c = row.c;
              const isPinned = c.playable && c.id === pinned;
              const isTop = c.playable && row.rank === 1;
              const isBusy = busyId === c.id;
              const offline = !c.playable;
              const facts = [voiceText(c), c.protocol ? protocolText(c.protocol) : ""].filter(Boolean).join(" · ");
              const health = offline ? "" : healthText(plugins[c.provider]?.health, ru);
              // Название из выдачи показываем, только если оно отличается: так видно чужой фильм.
              const found = cleanEpisodeText(c.title || "");
              const otherTitle = found && found.toLowerCase() !== ctx.title.toLowerCase() ? found : "";
              const otherYear = c.year && String(c.year) !== String(ctx.year ?? "") ? String(c.year) : "";
              const mismatch = [otherTitle, otherYear].filter(Boolean).join(", ");
              return (
                <li key={c.id} style={{ "--i": idx } as CSSProperties}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={isBusy}
                    aria-disabled={offline || Boolean(busyId)}
                    disabled={offline || Boolean(busyId && !isBusy)}
                    className={`ksrc-row${isTop ? " is-top" : ""}${offline ? " is-off" : ""}`}
                    onClick={() => launch(row)}
                    data-provider={c.provider}
                    data-candidate={c.id}
                    data-playable={c.playable ? "1" : "0"}
                  >
                    <BrandBadge provider={c.provider} />
                    <span className="ksrc-row__body">
                      <span className="ksrc-row__name">{PROVIDER_BRANDS[c.provider]?.name ?? plugins[c.provider]?.name ?? providerLabel(c.provider)}</span>
                      {facts && <span className="ksrc-row__facts">{facts}</span>}
                      {mismatch && <span className="ksrc-row__facts">{mismatch}</span>}
                      {health && <span className="ksrc-row__health">{health}</span>}
                      {isTop && (
                        <span className="ksrc-row__pick">
                          {isPinned && <Star size={13} fill="currentColor" strokeWidth={0} aria-hidden="true" />}
                          {isPinned ? (ru ? "Ваш выбор" : "Preferred") : ru ? "Лучший старт" : "Best start"}
                        </span>
                      )}
                    </span>
                    <span className="ksrc-row__quality">
                      {offline ? (ru ? "Недоступен" : "Unavailable") : qualityShort(c.quality)}
                    </span>
                    {!offline && (
                      <span className="ksrc-row__go" aria-hidden="true">
                        {isBusy ? <span className="spinner ksrc-spinner" /> : <Play size={18} fill="currentColor" strokeWidth={0} />}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {/* ── ничего не нашли или поиск недоступен ── */}
        {!searching && rows.length === 0 && (
          <div className="ksrc-empty" role={stateText ? "alert" : "status"}>
            <h3 className="ksrc-empty__title">
              {stateText ? (ru ? "Источники недоступны" : "Sources are unavailable") : ru ? "Ничего не нашли" : "Nothing found"}
            </h3>
            <p className="ksrc-empty__text">
              {stateText
                ? stateText
                : search.query
                  ? ru
                    ? `Среди подключённых провайдеров нет доступного потока для «${search.query}»${episode ? ` (сезон ${episode.season}, серия ${episode.episode})` : ""}. Попробуйте ещё раз или откройте файл с устройства.`
                    : `None of the connected providers returned a stream for “${search.query}”. Try again or open a file from your device.`
                  : ru
                    ? "Не удалось определить название для поиска. Попробуйте ещё раз."
                    : "Could not determine the title to search for. Try again."}
            </p>
            <div className="ksrc-empty__actions">
              <Button variant="primary" size="lg" onClick={search.retry}>
                <RefreshCw size={18} strokeWidth={2} /> {ru ? "Искать ещё раз" : "Search again"}
              </Button>
              <Button size="lg" onClick={() => fileRef.current?.click()}>
                <HardDrive size={18} strokeWidth={2} /> {ru ? "Выбрать файл" : "Choose a file"}
              </Button>
            </div>
          </div>
        )}

        {/* ── свой файл, обновление, подсказка ── */}
        {rows.length > 0 && (
          <div className="ksrc-foot">
            <div className="ksrc-foot__actions">
              <Button onClick={() => fileRef.current?.click()} disabled={Boolean(busyId)}>
                <HardDrive size={18} strokeWidth={2} aria-hidden="true" />
                {ru ? "Смотреть файл с устройства" : "Play a file from this device"}
              </Button>
              <Button variant="quiet" onClick={search.retry} disabled={searching}>
                <RefreshCw size={17} strokeWidth={2} aria-hidden="true" /> {ru ? "Обновить" : "Refresh"}
              </Button>
            </div>
            <p className="ksrc-hint">
              {episode
                ? ru
                  ? "Выбор запомнится для следующих запусков. Файл подойдёт MP4, WebM или MKV."
                  : "Your pick is remembered next time. Files can be MP4, WebM or MKV."
                : ru
                  ? "Нажмите на источник, чтобы смотреть через него. Файл подойдёт MP4, WebM или MKV."
                  : "Tap a source to watch through it. Files can be MP4, WebM or MKV."}
            </p>
          </div>
        )}

        <input
          ref={fileRef}
          type="file"
          accept="video/*,.mp4,.webm,.m4v,.mov,.mkv,.ts"
          className="ksrc-file"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => {
            const f = e.target.files?.[0] || null;
            e.target.value = "";
            onPickLocal(f);
          }}
        />
      </div>
    </Sheet>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { AudioLines, ChevronRight, CircleAlert, Film, HardDrive, MonitorPlay, Play, RefreshCw, Search, ServerCrash, Star } from "lucide-react";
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

type ProviderBrand = { name: string; mark: string; from: string; to: string; fg: string; voice: string; note: string };

const PROVIDER_BRANDS: Record<string, ProviderBrand> = {
  "org.kadr.kinobase": { name: "Kinobase", mark: "K", from: "#7c5cff", to: "#3d2bb8", fg: "#ffffff", voice: "Русская озвучка", note: "Быстрый старт · HLS" },
  "org.kadr.lordfilm": { name: "LordFilm", mark: "L", from: "#ff8a34", to: "#b8390c", fg: "#ffffff", voice: "Русский дубляж", note: "Классика онлайн-кинотеатров" },
  "org.kadr.collaps": { name: "Collaps", mark: "C", from: "#1f9d86", to: "#0b5549", fg: "#ffffff", voice: "Озвучки в наличии", note: "Балансер · несколько озвучек" },
  "org.kadr.videohub": { name: "VideoHUB", mark: "VH", from: "#ff5c8a", to: "#8a1040", fg: "#ffffff", voice: "Озвучки в наличии", note: "Балансер · несколько озвучек" },
  "org.kadr.vidlink": { name: "Vidlink", mark: "V", from: "#2aa3ff", to: "#1347a8", fg: "#ffffff", voice: "Русская озвучка", note: "Плеер-балансер" },
  "org.kadr.dailymotion": { name: "Dailymotion", mark: "D", from: "#3a7bff", to: "#1c339d", fg: "#ffffff", voice: "Оригинал", note: "Мировые трейлеры и ролики" },
  "org.kadr.rutube": { name: "Rutube", mark: "R", from: "#ff4d4d", to: "#9e1010", fg: "#ffffff", voice: "Оригинал", note: "Российский видеохостинг" },
  "org.kadr.ua-official": { name: "UA Official", mark: "UA", from: "#3b82f6", to: "#1e3a8a", fg: "#ffffff", voice: "Украинская", note: "Официальный источник" },
  "org.kadr.archive-public-domain": { name: "Archive", mark: "A", from: "#c7a55a", to: "#6e541f", fg: "#1d1608", voice: "Оригинал", note: "Общественное достояние" },
  "org.kadr.iptv-public": { name: "IPTV Public", mark: "IP", from: "#64748b", to: "#1e293b", fg: "#ffffff", voice: "—", note: "Открытые каналы" },
};

const BRAND_PALETTE = [
  ["#e0592f", "#8c2a12"],
  ["#a855f7", "#4c1d95"],
  ["#14b8a6", "#0f4f4a"],
  ["#eab308", "#713f12"],
  ["#ec4899", "#831843"],
] as const;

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
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  const [from, to] = BRAND_PALETTE[hash % BRAND_PALETTE.length];
  return { name: label, mark: label.slice(0, 1).toUpperCase() || "?", from, to, fg: "#ffffff", voice: "", note: "" };
}

/* ─────────────────────────── labels ─────────────────────────── */

const HEIGHT_WORDS: Record<number, string> = { 4320: "8K", 2160: "4K", 1440: "2K", 1080: "FHD", 720: "HD", 576: "SD", 480: "SD" };

/** Короткий бейдж качества: «4K», «HD», «720p». Пусто, если провайдер не сообщил высоту. */
export function qualityBadge(q?: SourceQuality | null): string {
  const h = q && Number.isFinite(q.height) ? Math.round(q.height) : 0;
  if (!h || h <= 0) return "";
  if (HEIGHT_WORDS[h]) return HEIGHT_WORDS[h];
  return `${h}p`;
}

function qualityLong(q?: SourceQuality | null): string {
  const h = q && Number.isFinite(q.height) ? Math.round(q.height) : 0;
  if (!h || h <= 0) return "";
  if (h >= 2160) return "4K Ultra HD";
  if (h >= 1080) return "Full HD 1080p";
  if (h >= 720) return "HD 720p";
  return `${h}p`;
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
  if (p === "hls") return "HLS · адаптивное";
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

function BrandBadge({ provider, size = 46 }: { provider: string; size?: number }) {
  const b = brandFor(provider);
  return (
    <span
      className="ksrc-badge"
      style={{ width: size, height: size, background: `linear-gradient(150deg, ${b.from}, ${b.to})`, color: b.fg }}
      aria-hidden="true"
    >
      <span className="ksrc-badge__mark">{b.mark}</span>
    </span>
  );
}

function QualityPill({ q }: { q?: SourceQuality | null }) {
  const badge = qualityBadge(q);
  if (!badge) return null;
  const h = q?.height || 0;
  const tier = h >= 2160 ? "is-ultra" : h >= 1080 ? "is-fhd" : "is-hd";
  return <span className={`ksrc-q ${tier}`}>{badge}</span>;
}

/* ─────────────────────────── component ─────────────────────────── */

export function SourcePickerSheet() {
  const app = useApp();
  const { ru } = app;
  const ctx = useSourcePicker();
  const search = useSourceSearch(ctx);
  const plugins = useProviderCatalog(Boolean(ctx));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Новая сессия шита — чистим временное состояние.
  useEffect(() => {
    if (!ctx) return;
    setBusyId(null);
    setNotice("");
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
      setNotice("");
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
  const pickedEpisode = episode ? `S${episode.season} E${episode.episode}` : "";

  return (
    <Sheet open onClose={close} title={title} className="ksrc-sheet" overlayClassName="ksrc-overlay">
      <div className="ksrc" aria-busy={searching}>
        {/* ── шапка: что смотрим + качество выдачи ── */}
        <div className="ksrc-meta">
          <div className="ksrc-meta__poster" aria-hidden="true">
            {ctx.poster ? <img src={ctx.poster} alt="" /> : <Film size={22} strokeWidth={1.5} />}
          </div>
          <div className="ksrc-meta__text">
            <div className="ksrc-meta__title">{ctx.title}</div>
            <div className="ksrc-meta__sub">
              {ctx.series ? (ru ? "Сериал" : "Series") : ru ? "Фильм" : "Film"}
              {ctx.year ? ` · ${ctx.year}` : ""}
              {pickedEpisode ? ` · ${pickedEpisode}` : ""}
            </div>
          </div>
          <div className="ksrc-meta__count" role="status" aria-live="polite">
            {searching ? (
              <span className="ksrc-count ksrc-count--loading"><span className="spinner ksrc-spinner" aria-hidden="true" /> {ru ? "ищем" : "searching"}</span>
            ) : rows.length ? (
              <span className="ksrc-count">{rows.filter((r) => r.c.playable).length} {ru ? "найдено" : "found"}</span>
            ) : (
              <span className="ksrc-count ksrc-count--empty">{ru ? "пусто" : "empty"}</span>
            )}
          </div>
        </div>

        {episode && (
          <div className="ksrc-episode">
            <span className="ksrc-episode__dot" aria-hidden="true" />
            {ru ? "Запустится серия" : "Starting episode"} <b>{pickedEpisode}</b>
            <span className="ksrc-episode__hint">{ru ? "провайдеры с поддержкой серий подхватят её автоматически" : "episode-aware providers will pick it up"}</span>
          </div>
        )}

        {/* ── статус недоступности / ошибки ── */}
        {stateText && !searching && (
          <div className="ksrc-alert" role="alert">
            <CircleAlert size={17} strokeWidth={1.7} aria-hidden="true" />
            <span>{stateText}</span>
          </div>
        )}
        {notice && (
          <div className="ksrc-alert ksrc-alert--soft" role="alert">
            <CircleAlert size={17} strokeWidth={1.7} aria-hidden="true" />
            <span>{notice}</span>
          </div>
        )}

        {/* ── скелетоны, пока поиск идёт и ещё ничего нет ── */}
        {searching && (
          <ul className="ksrc-list ksrc-list--skeleton" aria-hidden="true">
            {[0, 1, 2].map((i) => (
              <li key={i} className="ksrc-skel">
                <span className="ksrc-skel__icon" />
                <span className="ksrc-skel__lines">
                  <span className="ksrc-skel__line ksrc-skel__line--title" />
                  <span className="ksrc-skel__line" />
                </span>
                <span className="ksrc-skel__btn" />
              </li>
            ))}
          </ul>
        )}

        {/* ── список источников ── */}
        {rows.length > 0 && (
          <div className="ksrc-listwrap" ref={listRef}>
            <ul className="ksrc-list" role="listbox" aria-label={ru ? "Найденные источники" : "Found sources"}>
              {rows.map((row, idx) => {
                const c = row.c;
                const b = brandFor(c.provider);
                const isTop = row.c.playable && row.rank === 1 && !rows.some((r) => r.c.playable && r.c.id === pinned);
                const isPinned = row.c.playable && c.id === pinned;
                const isBusy = busyId === c.id;
                const offline = !c.playable;
                const qLong = qualityLong(c.quality);
                const voice = voiceText(c);
                const plugin = plugins[c.provider];
                const deg = plugin && plugin.health && plugin.health !== "ok" && plugin.health !== "unknown" ? plugin.health : "";
                const labelTitle = cleanEpisodeText(c.title || ctx.title) || ctx.title;
                const sub = [
                  `${b.name}${c.year ? ` · ${c.year}` : ""}`,
                  c.protocol ? protocolText(c.protocol) : "",
                ].filter(Boolean).join(" · ");
                return (
                  <li key={c.id} style={{ "--i": idx } as CSSProperties}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={isBusy}
                      aria-disabled={offline || Boolean(busyId)}
                      disabled={offline || Boolean(busyId && !isBusy)}
                      className={`ksrc-row${isTop ? " is-top" : ""}${offline ? " is-off" : ""}${isBusy ? " is-busy" : ""}`}
                      onClick={() => launch(row)}
                      data-provider={c.provider}
                      data-candidate={c.id}
                      data-playable={c.playable ? "1" : "0"}
                    >
                      <BrandBadge provider={c.provider} size={50} />
                      <span className="ksrc-row__body">
                        <span className="ksrc-row__head">
                          <span className="ksrc-row__name">{b.name}</span>
                          <QualityPill q={c.quality} />
                          {isPinned && <span className="ksrc-tag ksrc-tag--gold"><Star size={10} fill="currentColor" strokeWidth={0} aria-hidden="true" />{ru ? "Ваш выбор" : "Preferred"}</span>}
                          {isTop && !isPinned && <span className="ksrc-tag ksrc-tag--accent">{ru ? "Лучший старт" : "Best start"}</span>}
                        </span>
                        <span className="ksrc-row__sub">
                          {qLong && <span className="ksrc-row__q">{qLong}</span>}
                          {qLong && b.name ? <i aria-hidden="true" /> : null}
                          <span>{b.name}{c.year ? ` · ${c.year}` : ""}</span>
                        </span>
                        <span className="ksrc-row__tags">
                          {voice && <span className="ksrc-tag ksrc-tag--voice"><AudioLines size={11} strokeWidth={1.8} aria-hidden="true" />{voice}</span>}
                          {c.protocol && <span className="ksrc-tag ksrc-tag--plain">{protocolText(c.protocol)}</span>}
                          {offline && <span className="ksrc-tag ksrc-tag--off">{ru ? "Недоступен" : "Unavailable"}</span>}
                          {!offline && deg && <span className="ksrc-tag ksrc-tag--warn">{deg}</span>}
                        </span>
                        <span className="ksrc-row__titleline">{labelTitle !== b.name ? labelTitle : ""}{sub && !qLong ? ` · ${sub}` : ""}</span>
                      </span>
                      <span className="ksrc-row__cta" aria-hidden="true">
                        {isBusy ? <span className="spinner ksrc-spinner" /> : offline ? <ServerCrash size={18} strokeWidth={1.6} /> : <span className="ksrc-row__go"><Play size={15} fill="currentColor" strokeWidth={0} /></span>}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {searching && rows.length > 0 && (
              <div className="ksrc-more" role="status" aria-live="polite">
                <span className="spinner ksrc-spinner" aria-hidden="true" /> {ru ? "Проверяем остальные провайдеры…" : "Checking more providers…"}
              </div>
            )}
          </div>
        )}

        {/* ── пусто: ничего не нашли ── */}
        {!searching && rows.length === 0 && (
          <div className="ksrc-empty" role="status">
            <span className="ksrc-empty__icon" aria-hidden="true"><Search size={26} strokeWidth={1.5} /></span>
            <div className="ksrc-empty__title">{ru ? "Ничего не нашли" : "Nothing found"}</div>
            <p className="ksrc-empty__text">
              {search.query
                ? ru
                  ? `Среди подключённых провайдеров нет доступного потока для «${search.query}»${episode ? ` (${pickedEpisode})` : ""}. Попробуйте ещё раз или откройте файл с устройства.`
                  : `None of the connected providers returned a stream for “${search.query}”. Try again or open a file from your device.`
                : ru
                  ? "Не удалось определить название для поиска. Попробуйте ещё раз."
                  : "Could not determine the title to search for. Try again."}
            </p>
            <div className="ksrc-empty__actions">
              <Button variant="primary" size="lg" onClick={search.retry}>
                <RefreshCw size={17} strokeWidth={1.9} /> {ru ? "Искать ещё раз" : "Search again"}
              </Button>
              <Button variant="ghost" size="lg" onClick={() => fileRef.current?.click()}>
                <HardDrive size={17} strokeWidth={1.8} /> {ru ? "Выбрать файл" : "Choose a file"}
              </Button>
            </div>
          </div>
        )}

        {/* ── подсказка про автоподбор и обновление ── */}
        <div className="ksrc-foot">
          {!episode && rows.length > 0 && (
            <span className="ksrc-foot__hint">
              <Star size={12} strokeWidth={1.8} aria-hidden="true" />
              {ru ? "Нажмите на источник, чтобы смотреть через него" : "Tap a source to watch through it"}
            </span>
          )}
          {episode && rows.length > 0 && (
            <span className="ksrc-foot__hint">
              <MonitorPlay size={12} strokeWidth={1.8} aria-hidden="true" />
              {ru ? "Выбор запомнится для следующих запусков" : "Your pick is remembered next time"}
            </span>
          )}
          <span className="ksrc-foot__spacer" />
          {rows.length > 0 && (
            <button type="button" className="ksrc-link" onClick={search.retry} disabled={searching}>
              <RefreshCw size={13} strokeWidth={1.9} aria-hidden="true" /> {ru ? "Обновить" : "Refresh"}
            </button>
          )}
        </div>

        {/* ── «Нет моего источника»: файл с устройства доступен всегда ── */}
        {rows.length > 0 && (
          <button type="button" className="ksrc-local" onClick={() => fileRef.current?.click()} disabled={Boolean(busyId)}>
            <span className="ksrc-local__icon" aria-hidden="true"><HardDrive size={16} strokeWidth={1.7} /></span>
            <span className="ksrc-local__text">
              <b>{ru ? "Смотреть файл с устройства" : "Play a file from this device"}</b>
              <span>{ru ? "MP4, WebM или MKV — откроется в плеере KADR" : "MP4, WebM or MKV — opens in the KADR player"}</span>
            </span>
            <ChevronRight size={16} strokeWidth={1.7} aria-hidden="true" />
          </button>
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

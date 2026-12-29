// KADR · панель «Источник» внутри плеера: локальные источники и онлайн-кандидаты
// переключаются на ходу, без выхода из плеера. Стили — те же .pp-* из player.css.
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check, CircleAlert, Clock3, Globe, HardDrive, Loader2, RefreshCw } from "lucide-react";
import { isPluginsApiError, type SourceCandidate } from "../plugins-api";
import { resolveStreamTarget, streamTargetFromCandidate } from "../online-stream";
import type { OnlinePlayback } from "../OnlinePlayback";
import { readSearchCache, searchSourcesCached, writeSearchCache } from "../sources-search-cache";

export type PlayerLocalSource = {
  id: string;
  label: string;
  detail: string;
  quality: string;
  protocol: string;
  playable: boolean;
  season?: number;
  episode?: number;
};

export type PlayerSourcesProps = {
  t: (en: string, ru: string) => string;
  ru: boolean;
  open: boolean;
  onClose: () => void;
  title: string;
  originalTitle?: string;
  year?: string;
  kind?: "movie" | "series";
  titleId?: string;
  localRows: PlayerLocalSource[];
  localIndex: number;
  onlineActive: boolean;
  activeCandidateId?: string;
  /** Базовый item_id текущего онлайн-потока (без суффикса серии) — для подсветки строки. */
  activeItemId?: string;
  /** Текущая серия онлайн-сериала: при смене провайдера серия сохраняется. */
  season?: number;
  episode?: number;
  onPickLocal: (index: number) => void;
  onWatch: (stream: OnlinePlayback) => void;
};

const EPISODE_SUFFIX_PROVIDERS = new Set(["org.kadr.lordfilm", "org.kadr.kinobase", "org.kadr.collaps", "org.kadr.videohub"]);

const PROVIDER_NAMES: Record<string, string> = {
  "org.kadr.lordfilm": "LordFilm",
  "org.kadr.kinobase": "Kinobase",
  "org.kadr.collaps": "Collaps",
  "org.kadr.videohub": "VideoHUB",
  "org.kadr.vidlink": "Vidlink",
  "org.kadr.dailymotion": "Dailymotion",
  "org.kadr.rutube": "Rutube",
  "org.kadr.ua-official": "UA Онлайн (укр. дубляж)",
  "org.kadr.archive-public-domain": "Archive",
};

export function providerName(id: string): string {
  if (PROVIDER_NAMES[id]) return PROVIDER_NAMES[id];
  return id.replace(/^org\.kadr\./, "").replace(/[-_]+/g, " ").replace(/\b\w/g, (m) => m.toUpperCase());
}

function shortTitle(title: string): string {
  const s = title.replace(/\s+/g, " ").trim();
  return s.length > 46 ? `${s.slice(0, 44).trimEnd()}…` : s;
}

export function PlayerSources({
  t,
  ru,
  open,
  onClose,
  title,
  originalTitle,
  year,
  kind,
  titleId,
  localRows,
  localIndex,
  onlineActive,
  activeCandidateId,
  activeItemId,
  season,
  episode,
  onPickLocal,
  onWatch,
}: PlayerSourcesProps) {
  const cleanTitle = title.replace(/\s+/g, " ").trim();
  const cleanOriginal = (originalTitle || "").replace(/\s+/g, " ").trim();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const [candidates, setCandidates] = useState<SourceCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Список онлайн-кандидатов: из кеша мгновенно, свежий ответ — фоном.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const q = cleanTitle;
    const qAlt = cleanOriginal && cleanOriginal.toLowerCase() !== q.toLowerCase() ? cleanOriginal : "";
    const yearRaw = (year || "").trim();
    const meta = {
      year: /^(18|19|20)\d{2}$/.test(yearRaw) ? yearRaw : undefined,
      kind,
      originalTitle: qAlt || undefined,
      titleId: titleId || undefined,
    };
    const cached = readSearchCache(q, meta) || (qAlt ? readSearchCache(qAlt, meta) : null);
    if (cached && cached.length) {
      setCandidates(cached.filter((c) => c.playable));
      setLoading(false);
    } else {
      setCandidates([]);
      setLoading(true);
    }
    setError("");
    setNotice("");
    setBusy(null);
    const run = async () => {
      try {
        let data = await searchSourcesCached(q, 1, meta);
        let raw = data.candidates || [];
        let list = raw.filter((c) => c.playable);
        if (list.length) writeSearchCache(q, meta, raw);
        if (!list.length && qAlt) {
          data = await searchSourcesCached(qAlt, 1, meta);
          raw = data.candidates || [];
          list = raw.filter((c) => c.playable);
          if (list.length) writeSearchCache(qAlt, meta, raw);
        }
        if (!alive) return;
        setCandidates(list);
      } catch (e) {
        if (!alive) return;
        if (!cached || !cached.length) {
          if (isPluginsApiError(e) && (e.kind === "offline" || e.kind === "timeout")) {
            setError(e.kind === "offline" ? t("The local server is unreachable.", "Нет связи с локальным сервером.") : t("The server did not respond in time.", "Сервер не ответил вовремя."));
          } else {
            setError(e instanceof Error ? e.message : String(e));
          }
        }
      } finally {
        if (alive) setLoading(false);
      }
    };
    void run();
    return () => {
      alive = false;
    };
  }, [open, cleanTitle, cleanOriginal, year, kind, titleId, reloadKey, t]);

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      const root = panelRef.current;
      const target =
        root?.querySelector<HTMLElement>(".pp-row.is-on:not([disabled])") ||
        root?.querySelector<HTMLElement>(".pp-row:not([disabled])") ||
        root?.querySelector<HTMLElement>("button");
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const k = e.key;
    if (k === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (k === "Tab") {
      const items = Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>("button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])") || [],
      ).filter((n) => n.offsetParent !== null);
      if (!items.length) return;
      e.preventDefault();
      e.stopPropagation();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = (at + (e.shiftKey ? -1 : 1) + items.length) % items.length;
      items[at === -1 ? 0 : next]?.focus({ preventScroll: true });
    }
  };

  const pickOnline = async (c: SourceCandidate) => {
    if (busy) return;
    setBusy(c.id);
    setNotice("");
    const keepEpisode = season != null && episode != null && EPISODE_SUFFIX_PROVIDERS.has(c.provider);
    const target = streamTargetFromCandidate(c, {
      title: keepEpisode ? `${title} · S${season}E${episode}` : title,
      titleId,
    });
    if (keepEpisode) {
      // Смена провайдера на лету не должна сбрасывать текущую серию сериала.
      target.itemId = `${c.item_id}|s=${season}|e=${episode}`;
      target.baseItemId = c.item_id;
      target.season = season;
      target.episode = episode;
    }
    const result = await resolveStreamTarget(target, ru, t);
    if (!mountedRef.current) return;
    setBusy(null);
    if (result.kind === "error") {
      setNotice(result.message);
      panelRef.current?.focus({ preventScroll: true });
      return;
    }
    if (result.kind === "dash") {
      setNotice(t("DASH streams are not supported by the built-in player.", "DASH-потоки встроенный плеер не воспроизводит."));
      panelRef.current?.focus({ preventScroll: true });
      return;
    }
    onWatch(result.stream);
    onClose();
  };

  if (!open) return null;
  const heading = t("Source", "Источник");

  return (
    <div
      className="pp-scrim"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div
        className="pp-panel pp-panel--list"
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="pp-head">
          <h2 className="pp-title">{heading}</h2>
          <button
            type="button"
            className="pp-back pp-refresh"
            aria-label={t("Refresh online sources", "Обновить онлайн-источники")}
            title={t("Refresh online sources", "Обновить онлайн-источники")}
            onClick={() => setReloadKey((n) => n + 1)}
          >
            <RefreshCw size={15} aria-hidden="true" />
          </button>
        </div>

        {localRows.length > 0 && (
          <>
            <div className="pp-group">{t("Local", "Локально")}</div>
            <div className="pp-list" role="menu" aria-label={t("Local sources", "Локальные источники")}>
              {localRows.map((s, i) => {
                const on = !onlineActive && localIndex === i;
                const label =
                  s.season != null && s.episode != null
                    ? `${t("Episode", "Серия")} ${s.season} · ${s.episode}`
                    : s.label === "Local file"
                      ? t("Local file", "Локальный файл")
                      : s.label;
                const detail = [s.quality && s.quality !== "unknown" ? s.quality : "", s.detail].filter(Boolean).join(" · ");
                return (
                  <button
                    key={s.id || i}
                    type="button"
                    role="menuitemradio"
                    aria-checked={on}
                    disabled={!s.playable}
                    className={"pp-row pp-src-row" + (on ? " is-on" : "")}
                    onClick={() => {
                      onPickLocal(i);
                      onClose();
                    }}
                  >
                    <span className="pp-src-icon" aria-hidden="true">
                      <HardDrive size={16} />
                    </span>
                    <span className="pp-src-main">
                      <span className="pp-row-label">{label}</span>
                      {detail && detail !== "—" ? <span className="pp-src-sub">{detail}</span> : null}
                    </span>
                    {on ? <Check size={17} aria-hidden="true" /> : null}
                  </button>
                );
              })}
            </div>
          </>
        )}

        <div className="pp-group">{t("Online", "Онлайн")}</div>
        {candidates.length > 0 && (
          <div className="pp-list" role="menu" aria-label={t("Online sources", "Онлайн-источники")}>
            {candidates.map((c) => {
              const on =
                onlineActive &&
                (activeCandidateId === c.id || (Boolean(activeItemId) && c.item_id === activeItemId));
              const isBusy = busy === c.id;
              const sub = [providerName(c.provider), c.year || "", c.quality?.height ? `${c.quality.height}p` : ""].filter(Boolean).join(" · ");
              return (
                <button
                  key={c.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={on}
                  disabled={busy != null}
                  className={"pp-row pp-src-row" + (on ? " is-on" : "") + (isBusy ? " is-busy" : "")}
                  onClick={() => void pickOnline(c)}
                >
                  <span className="pp-src-icon" aria-hidden="true">
                    <Globe size={16} />
                  </span>
                  <span className="pp-src-main">
                    <span className="pp-row-label">{shortTitle(c.title || title)}</span>
                    <span className="pp-src-sub">{sub}</span>
                  </span>
                  {isBusy ? (
                    <Loader2 className="pp-spin" size={16} aria-hidden="true" />
                  ) : on ? (
                    <Check size={17} aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
        {loading && !candidates.length && (
          <p className="pp-note pp-empty">
            <Clock3 size={15} aria-hidden="true" />
            {t("Searching online sources…", "Ищем онлайн-источники…")}
          </p>
        )}
        {!loading && !candidates.length && !error && (
          <p className="pp-note pp-empty">
            <Globe size={15} aria-hidden="true" />
            {t("No online sources found for this title.", "Онлайн-источники для этого тайтла не найдены.")}
          </p>
        )}
        {error && (
          <p className="pp-note pp-error" role="alert">
            <CircleAlert size={15} aria-hidden="true" />
            {error}
          </p>
        )}
        {notice && (
          <p className="pp-note pp-error" role="alert">
            <CircleAlert size={15} aria-hidden="true" />
            {notice}
          </p>
        )}
      </div>
    </div>
  );
}

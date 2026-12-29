// KADR · панель «Серии» внутри плеера: минималистичный список сезонов и серий.
// Онлайн-сериалы берут список из резолвера (/lf-episodes, /kb-episodes),
// локальные — из sourceRows с полями season/episode. Выбор серии запускает
// новый поток в том же плеере, без выхода на лист выбора источника.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronLeft, ChevronRight, CircleAlert, Loader2, X } from "lucide-react";
import { peekResolvedStream, prefetchStreamTarget, resolveStreamTarget, warmPlayback } from "../online-stream";
import type { OnlinePlayback } from "../OnlinePlayback";

export type PlayerEpisodeLocalRow = {
  rowIndex: number;
  season?: number;
  episode?: number;
  label?: string;
  playable: boolean;
};

export type PlayerEpisodesProps = {
  t: (en: string, ru: string) => string;
  ru: boolean;
  open: boolean;
  onClose: () => void;
  title: string;
  titleId?: string;
  /** Онлайн-режим: pluginId провайдера (org.kadr.lordfilm / org.kadr.kinobase) и базовая страница. */
  pluginId?: string;
  pageUrl?: string;
  currentSeason?: number;
  currentEpisode?: number;
  /** Локальный режим: строки источников с season/episode. */
  localRows?: PlayerEpisodeLocalRow[];
  activeLocalRow?: number;
  onPickLocal?: (rowIndex: number) => void;
  onWatch: (stream: OnlinePlayback) => void;
};

const RESOLVER_BASE = "http://127.0.0.1:8790";
const EPISODE_ENDPOINTS: Record<string, string> = {
  "org.kadr.lordfilm": "/lf-episodes",
  "org.kadr.kinobase": "/kb-episodes",
};

type ApiEpisode = { episode: number; title?: string; duration?: number | null; voices?: string[] };
type ApiSeason = { season: number; episodes: ApiEpisode[] };
type PickerEpisode = {
  episode: number;
  title?: string;
  duration?: number | null;
  rowIndex?: number;
  playable: boolean;
};
type PickerSeason = { season: number; episodes: PickerEpisode[] };

const episodesCache = new Map<string, ApiSeason[]>();

/** Провайдеры отдают «1 серия» вместо названия — это не настоящий заголовок серии. */
function isGenericEpisodeTitle(raw?: string): boolean {
  const s = (raw || "").trim();
  if (!s) return true;
  return /^\d+\s*сери[яиюей]*\.?$/i.test(s) || /^(серия|эпизод|episode|ep\.?)\s*\d+/i.test(s);
}

function formatDuration(sec: number | null | undefined, t: (en: string, ru: string) => string): string {
  if (!sec || sec <= 0) return "";
  const total = Math.round(sec / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h > 0) return m > 0 ? `${h} ${t("h", "ч")} ${m} ${t("min", "мин")}` : `${h} ${t("h", "ч")}`;
  return `${m} ${t("min", "мин")}`;
}

export function PlayerEpisodes({
  t,
  ru,
  open,
  onClose,
  title,
  titleId,
  pluginId,
  pageUrl,
  currentSeason,
  currentEpisode,
  localRows,
  activeLocalRow,
  onPickLocal,
  onWatch,
}: PlayerEpisodesProps) {
  const endpoint = pluginId ? EPISODE_ENDPOINTS[pluginId] || null : null;
  const onlineMode = Boolean(endpoint && pageUrl);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const pickSeqRef = useRef(0);
  // t из App пересоздаётся на каждом рендере (в т.ч. на timeupdate видео ~4 раза/с),
  // поэтому эффект загрузки списка не должен зависеть от t — читаем через ref.
  const tRef = useRef(t);
  tRef.current = t;
  const [apiSeasons, setApiSeasons] = useState<ApiSeason[]>([]);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const [pickedSeason, setPickedSeason] = useState<number | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const [warmTick, setWarmTick] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Загрузка списка серий онлайн-сериала (с кешем на сессию). Идёт и при закрытой панели:
  // список нужен, чтобы заранее прогреть следующую серию.
  useEffect(() => {
    if (!onlineMode || !endpoint || !pageUrl) return;
    const key = `${pluginId}|${pageUrl}`;
    const hit = episodesCache.get(key);
    if (hit) {
      setApiSeasons(hit);
      setPhase("ready");
      setError("");
      return;
    }
    const ctrl = new AbortController();
    setApiSeasons([]);
    setPhase("loading");
    setError("");
    setNotice("");
    setBusy(null);
    (async () => {
      try {
        const resp = await fetch(`${RESOLVER_BASE}${endpoint}?page=${encodeURIComponent(pageUrl)}`, {
          signal: ctrl.signal,
          headers: { Accept: "application/json" },
        });
        if (!resp.ok) throw new Error(`http_${resp.status}`);
        const data = (await resp.json()) as { ok?: boolean; error?: string; seasons?: ApiSeason[] };
        const clean = (data.seasons || [])
          .filter((s) => s && Array.isArray(s.episodes) && s.episodes.length > 0)
          .map((s) => ({
            season: Number(s.season) || 0,
            episodes: s.episodes.slice().sort((a, b) => (Number(a.episode) || 0) - (Number(b.episode) || 0)),
          }))
          .sort((a, b) => a.season - b.season);
        if (data.ok === false || !clean.length) {
          if (data.error === "no_episodes" || (data.ok !== false && !clean.length)) {
            throw new Error("no_episodes");
          }
          throw new Error(data.error || "upstream");
        }
        episodesCache.set(key, clean);
        if (ctrl.signal.aborted) return;
        setApiSeasons(clean);
        setPhase("ready");
      } catch (e) {
        if (ctrl.signal.aborted) return;
        const code = e instanceof Error ? e.message : "";
        setError(
          code === "no_episodes"
            ? tRef.current("This source has no episode list.", "У этого источника нет списка серий.")
            : tRef.current("Could not load the episode list. Check that the resolver is running.", "Не удалось загрузить список серий. Проверьте, что резолвер запущен."),
        );
        setPhase("error");
      }
    })();
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlineMode, endpoint, pluginId, pageUrl]);

  // Закрытие панели отменяет незавершённый pick: компонент остаётся смонтированным
  // (для фонового прогрева), и без этого серия переключилась бы уже после закрытия.
  useEffect(() => {
    if (!open) {
      pickSeqRef.current += 1;
      setBusy(null);
    }
  }, [open]);

  const localSeasons = useMemo<PickerSeason[]>(() => {
    const by = new Map<number, PickerEpisode[]>();
    for (const r of localRows || []) {
      if (r.season == null || r.episode == null) continue;
      const arr = by.get(r.season) ?? [];
      arr.push({ episode: r.episode, title: r.label, rowIndex: r.rowIndex, playable: r.playable });
      by.set(r.season, arr);
    }
    return [...by.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([season, eps]) => ({ season, episodes: eps.sort((a, b) => a.episode - b.episode) }));
  }, [localRows]);

  const pickerSeasons = useMemo<PickerSeason[]>(() => {
    if (!onlineMode) return localSeasons;
    return apiSeasons.map((s) => ({
      season: s.season,
      episodes: s.episodes.map((e) => ({
        episode: Number(e.episode) || 0,
        title: e.title,
        duration: typeof e.duration === "number" && e.duration > 0 ? e.duration : null,
        playable: true,
      })),
    }));
  }, [onlineMode, apiSeasons, localSeasons]);

  const seasonsKey = pickerSeasons.map((s) => `${s.season}:${s.episodes.length}`).join(",");

  useEffect(() => {
    if (!open) return;
    setPickedSeason((prev) => {
      if (prev != null && pickerSeasons.some((s) => s.season === prev)) return prev;
      if (currentSeason != null && pickerSeasons.some((s) => s.season === currentSeason)) return currentSeason;
      return pickerSeasons[0]?.season ?? null;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, seasonsKey, currentSeason]);

  useEffect(() => {
    if (!open) return;
    setFocusTick((n) => n + 1);
  }, [open]);

  // Фокус: сразу на панель (пока серии грузятся), затем на активную/первую серию.
  // Если пользователь уже выбрал сезон с клавиатуры — фокус с чипа не забираем.
  useEffect(() => {
    if (!open || focusTick === 0) return;
    const raf = requestAnimationFrame(() => {
      const root = panelRef.current;
      if (!root) return;
      const active = document.activeElement as HTMLElement | null;
      const insideInteractive =
        active && active !== root && root.contains(active) && !active.classList.contains("pp-panel");
      if (insideInteractive) return;
      const target =
        root.querySelector<HTMLElement>(".pp-ep.is-on:not([disabled])") ||
        root.querySelector<HTMLElement>(".pp-ep:not([disabled])") ||
        root.querySelector<HTMLElement>(".pp-chip:not([disabled])") ||
        root;
      target.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, focusTick, seasonsKey, pickedSeason]);

  // Список сразу показывает текущую серию; при смене сезона — начало списка.
  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => {
      const root = panelRef.current;
      if (!root) return;
      const on = root.querySelector<HTMLElement>(".pp-ep.is-on");
      if (on) on.scrollIntoView({ block: "nearest" });
      else root.querySelector<HTMLElement>(".pp-ep-grid")?.scrollTo({ top: 0 });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, phase, pickedSeason, seasonsKey]);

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

  const pick = async (ep: PickerEpisode) => {
    if (busy != null) return;
    if (ep.rowIndex != null) {
      onPickLocal?.(ep.rowIndex);
      onClose();
      return;
    }
    const season = pickerSeasons.find((s) => s.season === pickedSeason);
    if (!onlineMode || !season || !pluginId || !pageUrl || !endpoint) return;
    const target = {
      pluginId,
      itemId: `${pageUrl}|s=${season.season}|e=${ep.episode}`,
      baseItemId: pageUrl,
      title: `${title} · ${t("Season", "Сезон")} ${season.season} · ${t("Episode", "Серия")} ${ep.episode}`,
      titleId,
      protocol: "hls",
      season: season.season,
      episode: ep.episode,
    };
    // Серия уже прогрета (resolve + плейлисты в кеше) — переключаем без ожидания.
    const cached = peekResolvedStream(target);
    if (cached && cached.kind === "stream") {
      setNotice("");
      onWatch(cached.stream);
      onClose();
      return;
    }
    const seq = ++pickSeqRef.current;
    setBusy(ep.episode);
    setNotice("");
    const result = await resolveStreamTarget(target, ru, t);
    if (!mountedRef.current || seq !== pickSeqRef.current) return;
    setBusy(null);
    if (!openRef.current) return;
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

  /** Мгновенный прогрев конкретной серии (наведение/фокус): resolve + плейлисты в кеш. */
  const warmEpisode = (seasonNum: number, ep: PickerEpisode) => {
    if (!onlineMode || !pluginId || !pageUrl || ep.rowIndex != null) return;
    // Текущая серия уже играет — греть её плейлисты незачем.
    if (currentSeason === seasonNum && currentEpisode === ep.episode) return;
    void prefetchStreamTarget(
      {
        pluginId,
        itemId: `${pageUrl}|s=${seasonNum}|e=${ep.episode}`,
        baseItemId: pageUrl,
        title: `${title} · ${t("Season", "Сезон")} ${seasonNum} · ${t("Episode", "Серия")} ${ep.episode}`,
        titleId,
        protocol: "hls",
        season: seasonNum,
        episode: ep.episode,
      },
      ru,
      t,
    ).then((stream) => (stream ? warmPlayback(stream.playUrl, stream.startLevel) : undefined));
  };

  const hoverTimerRef = useRef(0);
  /** Наведение/фокус с задержкой ~110 мс: быстрый проход мышью или Tab не шлёт лишних запросов. */
  const warmOnHover = (seasonNum: number, ep: PickerEpisode) => {
    window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => warmEpisode(seasonNum, ep), 110);
  };
  const cancelHoverWarm = () => window.clearTimeout(hoverTimerRef.current);

  const readyOnline = onlineMode && phase === "ready" && pickerSeasons.length > 0;

  // Пока панель открыта, раз в 20 с обновляем прогрев плейлистов (кеш бэкенда живёт 30 с).
  useEffect(() => {
    if (!open || !readyOnline) return;
    const id = window.setInterval(() => setWarmTick((n) => n + 1), 20000);
    return () => window.clearInterval(id);
  }, [open, readyOnline]);

  // Прогрев соседних серий: resolve + плейлисты следующей/предыдущей серии (и первой серии
  // следующего сезона, если текущая — последняя). Работает и при закрытой панели, чтобы
  // «Следующая серия» запускалась мгновенно.
  useEffect(() => {
    if (!readyOnline || !pluginId || !pageUrl || busy != null) return;
    const targetSeason = open ? pickedSeason ?? currentSeason : currentSeason ?? pickerSeasons[0]?.season ?? null;
    const season = pickerSeasons.find((s) => s.season === targetSeason);
    if (!season || !season.episodes.length) return;
    const activeEpNum = currentSeason === targetSeason ? currentEpisode ?? null : null;
    const idx = activeEpNum != null ? season.episodes.findIndex((e) => e.episode === activeEpNum) : -1;
    const picks: Array<{ season: number; episode: number }> = [];
    if (idx >= 0) {
      const next = season.episodes[idx + 1];
      const next2 = season.episodes[idx + 2];
      const prev = season.episodes[idx - 1];
      // Порядок важен: сначала две следующие серии (параллельно), затем предыдущая.
      if (next) picks.push({ season: season.season, episode: next.episode });
      if (next2) picks.push({ season: season.season, episode: next2.episode });
      if (prev) picks.push({ season: season.season, episode: prev.episode });
    } else {
      picks.push({ season: season.season, episode: season.episodes[0].episode });
    }
    if (idx >= 0 && idx === season.episodes.length - 1) {
      const nextSeason = pickerSeasons.find((s) => s.season > season.season && s.episodes.length > 0);
      if (nextSeason) picks.push({ season: nextSeason.season, episode: nextSeason.episodes[0].episode });
    }
    if (!picks.length) return;
    let cancelled = false;
    const queue = picks.slice();
    const worker = async () => {
      while (!cancelled) {
        const p = queue.shift();
        if (!p) return;
        const stream = await prefetchStreamTarget(
          {
            pluginId,
            itemId: `${pageUrl}|s=${p.season}|e=${p.episode}`,
            baseItemId: pageUrl,
            title: `${title} · ${t("Season", "Сезон")} ${p.season} · ${t("Episode", "Серия")} ${p.episode}`,
            titleId,
            protocol: "hls",
            season: p.season,
            episode: p.episode,
          },
          ru,
          t,
        );
        if (stream && !cancelled) await warmPlayback(stream.playUrl, stream.startLevel);
      }
    };
    // Два прогрева параллельно: следующая и следующая+1 готовы уже через ~1–1.5 с.
    void Promise.all([worker(), worker()]);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readyOnline, open, pickedSeason, currentSeason, currentEpisode, seasonsKey, busy, warmTick, pluginId, pageUrl, titleId, title]);

  if (!open) return null;
  const heading = t("Episodes", "Серии");
  const seasonLabel = t("Season", "Сезон");
  const episodeLabel = t("Episode", "Серия");
  const season = pickerSeasons.find((s) => s.season === pickedSeason) ?? pickerSeasons[0] ?? null;
  const activeEpisode =
    season && currentSeason != null && currentSeason === season.season ? (currentEpisode ?? null) : null;
  const empty = phase === "ready" && pickerSeasons.length === 0;
  const activeEpIndex = season
    ? season.episodes.findIndex((ep) =>
        ep.rowIndex != null ? ep.rowIndex === activeLocalRow : activeEpisode != null && ep.episode === activeEpisode,
      )
    : -1;
  const prevEp = activeEpIndex > 0 ? season!.episodes[activeEpIndex - 1] : null;
  const nextEp =
    season && activeEpIndex >= 0 && activeEpIndex < season.episodes.length - 1
      ? season.episodes[activeEpIndex + 1]
      : null;
  const loadingOnline = onlineMode && phase === "loading";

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
        className="pp-panel pp-panel--episodes"
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="pp-head">
          <div className="pp-head-main">
            <h2 className="pp-title">{heading}</h2>
            <p className="pp-sub">{title}</p>
          </div>
          {season ? (
            <span className="pp-hint">
              S{season.season}
              {activeEpisode != null ? ` · E${String(activeEpisode).padStart(2, "0")}` : ""}
            </span>
          ) : null}
          <button
            type="button"
            className="pp-close"
            aria-label={t("Close", "Закрыть")}
            title={t("Close", "Закрыть")}
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {!onlineMode && localSeasons.length === 0 && (
          <p className="pp-note pp-empty">
            <CircleAlert size={15} aria-hidden="true" />
            {t("This title has no episode list.", "Для этого тайтла нет списка серий.")}
          </p>
        )}

        {loadingOnline && (
          <div className="pp-ep-skel" role="status" aria-label={t("Loading episodes…", "Загружаем серии…")}>
            <span className="pp-sr">{t("Loading episodes…", "Загружаем серии…")}</span>
            {[0, 1, 2, 3, 4].map((i) => (
              <span className="pp-ep-skel-row" key={i} aria-hidden="true">
                <i />
              </span>
            ))}
          </div>
        )}

        {onlineMode && phase === "error" && (
          <p className="pp-note pp-error" role="alert">
            <CircleAlert size={15} aria-hidden="true" />
            {error}
          </p>
        )}

        {!empty && !loadingOnline && pickerSeasons.length > 0 && season && (
          <>
            {pickerSeasons.length > 1 && (
              <div className="pp-chips" role="tablist" aria-label={t("Seasons", "Сезоны")}>
                {pickerSeasons.map((s) => {
                  const on = s.season === season.season;
                  return (
                    <button
                      key={s.season}
                      type="button"
                      role="tab"
                      aria-selected={on}
                      className={"pp-chip" + (on ? " is-on" : "")}
                      disabled={busy != null}
                      onPointerEnter={() => {
                        const first = s.episodes[0];
                        if (first) warmOnHover(s.season, first);
                      }}
                      onPointerLeave={cancelHoverWarm}
                      onClick={() => {
                        setPickedSeason(s.season);
                        setNotice("");
                      }}
                    >
                      <span className="pp-chip-label">
                        {seasonLabel} {s.season}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
            <div className="pp-ep-grid" role="listbox" aria-label={`${heading} · ${seasonLabel} ${season.season}`}>
              {season.episodes.map((ep) => {
                const on =
                  ep.rowIndex != null
                    ? ep.rowIndex === activeLocalRow
                    : activeEpisode != null && ep.episode === activeEpisode;
                const isBusy = busy === ep.episode;
                const rawTitle = (ep.title || "").trim();
                const hasRealTitle = rawTitle.length > 0 && !isGenericEpisodeTitle(rawTitle);
                const titleText = hasRealTitle ? rawTitle : `${episodeLabel} ${ep.episode}`;
                const meta = formatDuration(ep.duration, t);
                const stateLabel = isBusy
                  ? t("Loading", "Загружается")
                  : on
                    ? t("Now playing", "Смотрится сейчас")
                    : "";
                return (
                  <button
                    key={`${ep.episode}-${ep.rowIndex ?? "online"}`}
                    type="button"
                    role="option"
                    aria-selected={on}
                    disabled={busy != null || ep.playable === false}
                    className={"pp-ep" + (on ? " is-on" : "") + (isBusy ? " is-busy" : "")}
                    title={
                      hasRealTitle
                        ? `${episodeLabel} ${ep.episode} · ${rawTitle}`
                        : `${episodeLabel} ${ep.episode}`
                    }
                    onPointerEnter={() => warmOnHover(season.season, ep)}
                    onPointerLeave={cancelHoverWarm}
                    onFocus={() => warmOnHover(season.season, ep)}
                    onBlur={cancelHoverWarm}
                    onClick={() => void pick(ep)}
                  >
                    <span className="pp-ep-num">{String(ep.episode).padStart(2, "0")}</span>
                    <span className="pp-ep-title">{titleText}</span>
                    <span className="pp-ep-meta" aria-hidden={isBusy || undefined}>
                      {isBusy ? <Loader2 className="pp-spin" size={14} aria-hidden="true" /> : meta}
                    </span>
                    {stateLabel && <span className="pp-sr">{stateLabel}</span>}
                  </button>
                );
              })}
            </div>
            {notice && (
              <p className="pp-note pp-error" role="alert">
                <CircleAlert size={15} aria-hidden="true" />
                {notice}
              </p>
            )}
            {(prevEp || nextEp) && (
              <div className="pp-ep-nav">
                <button
                  type="button"
                  className="pp-ep-navbtn is-prev"
                  disabled={busy != null || !prevEp}
                  aria-label={
                    prevEp
                      ? `${t("Previous episode", "Предыдущая серия")}: ${episodeLabel} ${prevEp.episode}`
                      : t("Previous episode", "Предыдущая серия")
                  }
                  onClick={() => prevEp && void pick(prevEp)}
                >
                  <ChevronLeft size={15} aria-hidden="true" />
                  <span className="pp-ep-navtext">
                    <small>{t("Previous", "Предыдущая")}</small>
                    <strong>{prevEp ? `${episodeLabel} ${prevEp.episode}` : "—"}</strong>
                  </span>
                </button>
                <button
                  type="button"
                  className="pp-ep-navbtn is-next"
                  disabled={busy != null || !nextEp}
                  aria-label={
                    nextEp
                      ? `${t("Next episode", "Следующая серия")}: ${episodeLabel} ${nextEp.episode}`
                      : t("Next episode", "Следующая серия")
                  }
                  onClick={() => nextEp && void pick(nextEp)}
                >
                  <span className="pp-ep-navtext">
                    <small>{t("Next", "Следующая")}</small>
                    <strong>{nextEp ? `${episodeLabel} ${nextEp.episode}` : "—"}</strong>
                  </span>
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Activity,
  CircleAlert,
  CirclePlay,
  Clock3,
  CloudOff,
  ExternalLink,
  Film,
  Gauge,
  Globe,
  Info,
  Monitor,
  Play,
  RefreshCw,
  Search,
  Signal,
  Volume2,
  WifiOff,
  X,
} from "lucide-react";
import {
  isPluginsApiError,
  sourceReasonText,
  type SourceCandidate,
  type SourceQuality,
  type SourceSearchMeta,
  type SourcesResolveResponse,
} from "../plugins-api";
import { resolveStreamTarget, streamTargetFromCandidate } from "../online-stream";
import { readSearchCache, searchSourcesCached, writeSearchCache } from "../sources-search-cache";
import { useOnlineDiagnostics, type OnlinePlayback, type PlaybackSnapshot } from "../OnlinePlayback";
import "../v9/kadr-v9-sources-detail.css";
export type { OnlinePlayback, OnlineFailoverCandidate } from "../OnlinePlayback";

/* ─────────────────────────── Подписи ─────────────────────────── */

const PROTOCOL_LABEL: Record<string, string> = {
  mp4: "MP4",
  webm: "WebM",
  hls: "HLS",
  dash: "DASH",
  other: "—",
};

function protocolLabel(protocol: string | undefined | null): string {
  if (!protocol) return "—";
  return PROTOCOL_LABEL[protocol.toLowerCase()] || protocol.toUpperCase();
}

function qualityLabel(q: SourceQuality, ru: boolean): string {
  const known = q.height > 0 || q.width > 0;
  const res = known ? (q.width > 0 && q.height > 0 ? `${q.width}×${q.height}` : `${q.height || q.width}p`) : ru ? "разрешение неизвестно" : "resolution unknown";
  return res;
}

function shortHeight(q: SourceQuality): string {
  return q.height > 0 ? `${q.height}p` : "?";
}

function codecLabel(q: SourceQuality): string {
  const raw = q.video_codec || q.codec || "";
  // F0: движок может не знать точный кодек — тогда честно показываем метку формата файла от провайдера (напр. MPEG4).
  if (!raw) return q.source_label ? q.source_label : "—";
  const base = raw.split(".")[0].toLowerCase();
  const map: Record<string, string> = { avc1: "H.264", avc3: "H.264", hvc1: "HEVC", hev1: "HEVC", av01: "AV1", vp09: "VP9", vp9: "VP9", vp8: "VP8", mp4v: "MPEG-4" };
  return map[base] || raw;
}

function hdrLabel(hdr: string | null | undefined): string {
  const h = (hdr || "").toLowerCase();
  if (!h || h === "sdr" || h === "none") return "SDR";
  if (h === "hdr10") return "HDR10";
  if (h === "hlg") return "HLG";
  if (h === "dolby_vision" || h === "dolbyvision") return "Dolby Vision";
  return hdr || "SDR";
}

function langLabel(code: string): string {
  const map: Record<string, string> = { ru: "RU", rus: "RU", en: "EN", eng: "EN", de: "DE", ger: "DE", fr: "FR", es: "ES", it: "IT", ja: "JA", uk: "UK" };
  return map[code.toLowerCase()] || code.toUpperCase();
}

function audioLabel(q: SourceQuality, ru: boolean): string {
  const langs = q.audio_langs ?? [];
  if (!langs.length) return ru ? "язык не указан" : "language not listed";
  return langs.map(langLabel).join(" · ");
}

/** Человеческое имя языка озвучки из метаданных кандидата (код или название). */
function audioLangName(raw: string, ru: boolean): string {
  const k = raw.trim().toLowerCase();
  const names: Record<string, [string, string]> = {
    ru: ["Russian", "Русский"], rus: ["Russian", "Русский"], russian: ["Russian", "Русский"], "русский": ["Russian", "Русский"],
    en: ["English", "Английский"], eng: ["English", "Английский"], english: ["English", "Английский"],
    uk: ["Ukrainian", "Украинский"], ukr: ["Ukrainian", "Украинский"], ukrainian: ["Ukrainian", "Украинский"],
    de: ["German", "Немецкий"], ger: ["German", "Немецкий"], deu: ["German", "Немецкий"], german: ["German", "Немецкий"],
    fr: ["French", "Французский"], fra: ["French", "Французский"], fre: ["French", "Французский"], french: ["French", "Французский"],
    es: ["Spanish", "Испанский"], spa: ["Spanish", "Испанский"], spanish: ["Spanish", "Испанский"],
    it: ["Italian", "Итальянский"], ita: ["Italian", "Итальянский"], italian: ["Italian", "Итальянский"],
    ja: ["Japanese", "Японский"], jpn: ["Japanese", "Японский"], japanese: ["Japanese", "Японский"],
    pl: ["Polish", "Польский"], pol: ["Polish", "Польский"],
    zh: ["Chinese", "Китайский"], chi: ["Chinese", "Китайский"], zho: ["Chinese", "Китайский"],
    ko: ["Korean", "Корейский"], kor: ["Korean", "Корейский"],
    tr: ["Turkish", "Турецкий"], tur: ["Turkish", "Турецкий"],
  };
  const hit = names[k];
  return hit ? (ru ? hit[1] : hit[0]) : raw;
}

function bitrateLabel(q: SourceQuality): string {
  return q.bitrate_kbps > 0 ? `${Math.round(q.bitrate_kbps)} ${"кбит/с"}` : "";
}

function scorePercent(score: number): number {
  // Шкала движка — 0..1; на всякий случай принимаем и 0..100.
  const normalized = score > 1 ? score / 100 : score;
  return Math.round(Math.max(0, Math.min(1, normalized)) * 100);
}

function formatMs(ms: number, ru: boolean): string {
  if (!Number.isFinite(ms) || ms <= 0) return ru ? "быстро" : "fast";
  return ms < 1000 ? `${Math.round(ms)} ${ru ? "мс" : "ms"}` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} ${ru ? "с" : "s"}`;
}

/** Отпечаток тайтла: строка для запроса и ключ закреплённого выбора. */
export function sourceQueryFor(title: string): string {
  return title.replace(/\s+/g, " ").trim();
}

export function sourcePickKey(titleId: string, title: string, _year?: string): string {
  return `kadr.sourcePick.${titleId || title}`;
}

type StoredPick = { candidateId: string; at: number };

function readPick(key: string): string | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && typeof (parsed as StoredPick).candidateId === "string") return (parsed as StoredPick).candidateId;
    return null;
  } catch {
    return null;
  }
}

function writePick(key: string, candidateId: string | null) {
  try {
    if (candidateId) window.localStorage.setItem(key, JSON.stringify({ candidateId, at: Date.now() }));
    else window.localStorage.removeItem(key);
  } catch {
    /* localStorage может быть недоступен */
  }
}

/* ─────────────────────────── Типы ─────────────────────────── */

export type SourcesPanelProps = {
  ru: boolean;
  title: string;
  originalTitle?: string;
  year?: string;
  titleId?: string | null;
  kind?: "movie" | "series";
  /** Открыть прямой поток (MP4/WebM) в текущем плеере KADR. */
  onWatch?: (stream: OnlinePlayback) => void;
  /** Автоматически запускать поиск при открытии вкладки. */
  autoSearch?: boolean;
  /** Сразу включить первый найденный поток, без клика по карточке. */
  autoPlay?: boolean;
  /** task-53: сообщение из плеера (failover/ошибка адаптивного потока) → подсказка в панели (необязательно). */
  onPlaybackMessage?: (message: string) => void;
  /** "detail" — просторная страница «Онлайн-источники» в деталке: интро+поиск слева, панель найденных источников справа. */
  variant?: "default" | "detail";
};

type Phase = "idle" | "loading" | "ready" | "unavailable" | "empty" | "error" | "offline";

type ResolveState = {
  candidateId: string;
  phase: "loading" | "ready" | "error" | "offline" | "not-playable";
  response?: SourcesResolveResponse;
  message?: string;
  reason?: string | null;
  urlVisible?: boolean;
};

const SEARCH_DEBOUNCE_MS = 350;

/* ─────────────────────────── Компонент ─────────────────────────── */

export function SourcesPanel({ ru, title, originalTitle, year, titleId, kind, onWatch, autoSearch = true, autoPlay = false, variant = "default" }: SourcesPanelProps) {
  const t = (en: string, ruText: string) => (ru ? ruText : en);
  const uid = useId();
  const cleanTitle = sourceQueryFor(title);
  const cleanOriginal = sourceQueryFor(originalTitle || "");
  const useOriginal = cleanOriginal.length > 0 && cleanOriginal.toLowerCase() !== cleanTitle.toLowerCase();
  const pickKey = useMemo(() => sourcePickKey(titleId || "", cleanTitle, year), [titleId, cleanTitle, year]);
  // Квалификация для онлайн-поиска: тип, год и оригинальное название тайтла.
  const titleMeta = useMemo<SourceSearchMeta>(
    () => ({
      year: year && /^(18|19|20)\d{2}$/.test(year.trim()) ? year.trim() : undefined,
      kind: kind === "series" ? "series" : kind === "movie" ? "movie" : undefined,
      originalTitle: useOriginal ? cleanOriginal : undefined,
      titleId: titleId || undefined,
    }),
    [year, kind, useOriginal, cleanOriginal, titleId],
  );
  const metaForQuery = useCallback(
    (q: string): SourceSearchMeta | undefined => {
      const lower = q.trim().toLowerCase();
      if (lower === cleanTitle.toLowerCase()) return titleMeta;
      if (useOriginal && lower === cleanOriginal.toLowerCase()) return titleMeta;
      // Ручной ввод другого названия — свободный поиск без фильтра по году/типу.
      return undefined;
    },
    [cleanTitle, cleanOriginal, useOriginal, titleMeta],
  );

  const [input, setInput] = useState(cleanTitle);
  const [submitted, setSubmitted] = useState<{ q: string; page: number; nonce: number } | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [candidates, setCandidates] = useState<SourceCandidate[]>([]);
  const [tookMs, setTookMs] = useState(0);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);
  const [error, setError] = useState<{ kind: "offline" | "http" | "bad"; message: string; status?: number } | null>(null);
  const [providerNames, setProviderNames] = useState<Record<string, string>>({});
  const [pinnedId, setPinnedId] = useState<string | null>(() => readPick(pickKey));
  const [manualOpen, setManualOpen] = useState(false);
  const [resolving, setResolving] = useState<string | null>(null);
  const [resolveState, setResolveState] = useState<Record<string, ResolveState>>({});
  const [notice, setNotice] = useState<string>("");
  const [rejectedCount, setRejectedCount] = useState(0);
  const [page, setPage] = useState(1);
  const [loadingMore, setLoadingMore] = useState(false);
  const [shown, setShown] = useState(8);
  const [online, setOnline] = useState<boolean>(() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  const reqRef = useRef(0);
  const mountedRef = useRef(true);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Смена тайтла: новый запрос, новая форма, свой закреплённый выбор.
  // Только при реальной смене тайтла: в StrictMode эффекты монтируются дважды, и сброс
  // «на каждом монтировании» затирал бы submitted, который успел выставить автозапуск.
  const titleKeyRef = useRef(pickKey);
  useEffect(() => {
    if (titleKeyRef.current === pickKey) return;
    titleKeyRef.current = pickKey;
    setInput(cleanTitle);
    setSubmitted(null);
    setPhase("idle");
    setCandidates([]);
    setError(null);
    setResolveState({});
    setResolving(null);
    setNotice("");
    setRejectedCount(0);
    setPage(1);
    setShown(8);
    setManualOpen(false);
    setPinnedId(readPick(pickKey));
  }, [pickKey, cleanTitle]);

  useEffect(() => {
    mountedRef.current = true;
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      mountedRef.current = false;
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);

  // Причины недоступности и названия провайдеров: подтягиваем из /api/plugins, но панель работает и без него.
  useEffect(() => {
    let alive = true;
    import("../plugins-api")
      .then((m) => m.fetchPlugins({ timeoutMs: 5000 }))
      .then((data) => {
        if (!alive) return;
        const map: Record<string, string> = {};
        for (const p of data.plugins) map[p.id] = p.name;
        setProviderNames(map);
      })
      .catch(() => {
        /* необязательно: id провайдера покажем как есть */
      });
    return () => {
      alive = false;
    };
  }, []);

  const runSearch = useCallback(
    async (qRaw: string, pageNo: number, mode: "replace" | "append" = "replace") => {
      const q = qRaw.trim();
      if (!q) return; // пустой q не отправляем
      const meta = metaForQuery(q);
      const req = ++reqRef.current;
      const stale = mode === "replace" && pageNo === 1 ? readSearchCache(q, meta) : null;
      if (mode === "append") setLoadingMore(true);
      else if (stale) {
        // Мгновенная выдача из прошлого поиска; свежий запрос уходит фоном.
        const pinned = readPick(pickKey);
        setCandidates(stale);
        setTookMs(0);
        setPage(1);
        setShown(8);
        setPinnedId(pinned);
        setResolveState({});
        if (variant !== "detail") setManualOpen(!stale.some((c) => c.id === pinned));
        setPhase("ready");
      } else setPhase("loading");
      setError(null);
      setNotice("");
      if (mode === "replace" && !stale) {
        setCandidates([]);
        setPinnedId(readPick(pickKey));
        setResolveState({});
        setManualOpen(false);
      }
      try {
        const data = await searchSourcesCached(q, pageNo, meta);
        if (!mountedRef.current || req !== reqRef.current) return;
        setRejectedCount(data.rejected_count ?? 0);
        if (data.available === false) {
          setCandidates([]);
          setUnavailableReason(data.reason || "unavailable");
          setPhase("unavailable");
          setTookMs(data.took_ms || 0);
          return;
        }
        setTookMs(data.took_ms || 0);
        setUnavailableReason(null);
        const next = data.candidates;
        if (mode === "replace" && pageNo === 1) writeSearchCache(q, meta, next);
        const merged = mode === "append" ? [...candidates, ...next.filter((c) => !candidates.some((o) => o.id === c.id))] : next;
        setCandidates(merged);
        setPage(pageNo);
        setShown((n) => (mode === "append" ? Math.max(n, merged.length - 1) : 8));
        if (merged.length === 0 && mode === "append") {
          setNotice(t("No more candidates from providers.", "У провайдеров больше нет кандидатов."));
        } else if (merged.length === 0) setPhase("empty");
        else {
          setPhase("ready");
          const hasPinned = merged.some((c) => c.id === readPick(pickKey));
          if (mode === "replace" && variant !== "detail") setManualOpen(!hasPinned);
        }
      } catch (e) {
        if (!mountedRef.current || req !== reqRef.current) return;
        if (isPluginsApiError(e) && e.code === "aborted") return;
        if (stale) {
          // Сохранённая выдача уже на экране — не гасим её из-за сбоя обновления.
          setNotice(
            t("Showing saved results — refresh failed: ", "Показаны сохранённые результаты — обновить не удалось: ") +
              (e instanceof Error ? e.message : String(e)),
          );
          setLoadingMore(false);
          return;
        }
        if (mode === "append" && phase === "ready") {
          setNotice(t("Could not load more: ", "Не удалось догрузить: ") + (e instanceof Error ? e.message : String(e)));
          return;
        }
        if (isPluginsApiError(e) && (e.kind === "offline" || e.code === "offline" || e.code === "upstream_unreachable")) {
          setError({ kind: "offline", message: t("The local server is unreachable. Check that KADR is running.", "Нет связи с локальным сервером. Проверьте, что KADR запущен.") });
          setPhase("offline");
          return;
        }
        if (isPluginsApiError(e) && e.kind === "timeout") {
          setError({ kind: "offline", message: t("The server did not respond in time. Try again.", "Сервер не ответил вовремя. Попробуйте ещё раз.") });
          setPhase("offline");
          return;
        }
        if (isPluginsApiError(e)) {
          if (e.status === 404) {
            setError({
              kind: "bad",
              status: 404,
              message: t(
                "This KADR build has no online sources API yet (POST /api/sources/search returned 404).",
                "В этой сборке KADR ещё нет API онлайн-источников (POST /api/sources/search вернул 404).",
              ),
            });
          } else if (e.status === 496) {
            setError({ kind: "http", status: 496, message: sourceReasonText("496", ru) });
          } else {
            setError({ kind: "http", status: e.status, message: (e.reason && sourceReasonText(e.reason, ru)) || e.message || `HTTP ${e.status}` });
          }
          setPhase("error");
          return;
        }
        setError({ kind: "bad", message: e instanceof Error ? e.message : String(e) });
        setPhase("error");
      }
      setLoadingMore(false);
    },
    [pickKey, ru, t, candidates, variant, metaForQuery],
  );

  const startSearch = useCallback(
    (qRaw?: string, pageNo = 1) => {
      const q = (qRaw ?? input).trim();
      if (!q) return;
      setSubmitted({ q, page: pageNo, nonce: Date.now() });
      void runSearch(q, pageNo, pageNo > 1 ? "append" : "replace");
    },
    [input, runSearch],
  );

  // Автозапуск при открытии вкладки (и при смене тайтла). Одна попытка на тайтл; ошибки не ретраим автоматически.
  const autoRef = useRef<string>("");
  useEffect(() => {
    if (!autoSearch) return;
    const key = pickKey + "|" + (online ? "on" : "off");
    if (autoRef.current === key) return;
    if (!cleanTitle) return;
    autoRef.current = key;
    if (!online) return;
    setSubmitted({ q: cleanTitle, page: 1, nonce: Date.now() });
    void runSearch(cleanTitle, 1, "replace");
    // runSearch намеренно не в зависимостях: перезапуск поиска не должен происходить от каждого изменения candidates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSearch, pickKey, cleanTitle, online]);

  // Дебаунс при ручном вводе: перезапрашиваем, когда запрос изменился и пользователь остановился.
  useEffect(() => {
    if (!autoSearch && !submitted) return;
    const q = input.trim();
    if (!q || !submitted) return;
    if (q === submitted.q) return;
    if (!online) return;
    const timer = window.setTimeout(() => {
      startSearch(q, 1);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input, submitted?.q, autoSearch, online]);

  // При возврате связи после обрыва — повторить последний запрос, если он не удался.
  useEffect(() => {
    if (!online || phase !== "offline" || !submitted) return;
    void runSearch(submitted.q, submitted.page, submitted.page > 1 ? "append" : "replace");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online]);

  const sorted = useMemo(() => {
    // Движок уже сортирует по score; закреплённый вручную кандидат поднимается наверх, остальные — по score ↓.
    const list = candidates.slice();
    if (pinnedId) {
      const at = list.findIndex((c) => c.id === pinnedId);
      if (at > 0) list.unshift(list.splice(at, 1)[0]);
    }
    return list;
  }, [candidates, pinnedId]);

  const visible = sorted.slice(0, shown);
  // Догрузка у провайдеров: если текущая страница пришла полной (по 8), возможно, есть следующая.
  const canAppend = phase === "ready" && candidates.length > 0 && candidates.length % 8 === 0 && shown >= candidates.length;

  const resolveAndWatch = async (candidate: SourceCandidate) => {
    if (resolving) return;
    if (!candidate.playable) {
      setNotice(t("This candidate is marked as not playable by the engine.", "Движок пометил этого кандидата как невоспроизводимого."));
      return;
    }
    setResolving(candidate.id);
    setNotice("");
    setResolveState((old) => ({ ...old, [candidate.id]: { candidateId: candidate.id, phase: "loading" } }));
    try {
      const target = streamTargetFromCandidate(candidate, { title, titleId: titleId || undefined });
      const result = await resolveStreamTarget(target, ru, t);
      if (!mountedRef.current) return;
      if (result.kind === "error") {
        setResolveState((old) => ({
          ...old,
          [candidate.id]: { candidateId: candidate.id, phase: "error", reason: result.reason ?? null, message: result.message },
        }));
        return;
      }
      const res = result.response;
      if (result.kind === "dash") {
        // DASH встроенный hls.js-плеер не воспроизводит (только HLS): честно сообщаем и даём ссылку.
        setResolveState((old) => ({
          ...old,
          [candidate.id]: { candidateId: candidate.id, phase: "not-playable", response: res, reason: (res.protocol || "dash").toLowerCase(), message: "" },
        }));
        return;
      }
      setResolveState((old) => ({ ...old, [candidate.id]: { candidateId: candidate.id, phase: "ready", response: res } }));
      if (onWatch) {
        onWatch(result.stream);
      } else {
        setNotice(t("Stream is ready — the player is not connected in this view.", "Поток готов — плеер в этом представлении не подключён."));
      }
    } catch (e) {
      if (!mountedRef.current) return;
      let message: string;
      let reason: string | null = null;
      if (isPluginsApiError(e)) {
        if (e.kind === "offline" || e.kind === "timeout") {
          message = e.kind === "offline" ? t("The local server is unreachable.", "Нет связи с локальным сервером.") : t("The server did not respond in time.", "Сервер не ответил вовремя.");
        } else if (e.status === 409 && e.code === "not_playable") {
          reason = e.code;
          message = t("This candidate is not playable right now.", "Этот кандидат сейчас невоспроизводим.");
        } else if (e.status === 404) {
          message = t("The engine does not know this item any more (404). Try searching again.", "Движок больше не знает этот материал (404). Попробуйте найти заново.");
        } else {
          reason = e.reason || e.code;
          message = (e.reason && sourceReasonText(e.reason, ru)) || e.message || `HTTP ${e.status}`;
        }
      } else {
        message = e instanceof Error ? e.message : String(e);
      }
      setResolveState((old) => ({ ...old, [candidate.id]: { candidateId: candidate.id, phase: "error", message, reason } }));
    } finally {
      if (mountedRef.current) setResolving(null);
    }
  };

  const pin = (candidate: SourceCandidate) => {
    const next = pinnedId === candidate.id ? null : candidate.id;
    setPinnedId(next);
    writePick(pickKey, next);
    setNotice(next ? t(`“${shortTitle(candidate.title)}” will be offered first for this title.`, `«${shortTitle(candidate.title)}» теперь предлагается первым для этого тайтла.`) : t("Manual choice cleared.", "Ручной выбор сброшен."));
  };

  // Автозапуск: пользователь тыкнул фильм — играем сами, без клика по карточке.
  // Один раз на тайтл: ручной выбор пользователя после этого не перебиваем.
  const autoPlayedRef = useRef<string>("");
  useEffect(() => {
    if (!autoPlay || phase !== "ready" || !onWatch) return;
    const first = sorted.find((c) => c.playable);
    if (!first) return;
    const key = pickKey + "|" + first.id;
    if (autoPlayedRef.current === key) return;
    autoPlayedRef.current = key;
    void resolveAndWatch(first);
    // resolveAndWatch/sorted пересоздаются на каждый рендер — запускаем ровно
    // один раз на связку «тайтл + выбранный кандидат».
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPlay, phase, pickKey, sorted.map((c) => c.id).join(","), onWatch]);

  const testAnotherTitle = (q: string) => {
    setInput(q);
    setSubmitted({ q, page: 1, nonce: Date.now() });
    void runSearch(q, 1, "replace");
  };

  const liveText =
    phase === "loading"
      ? t("Searching online sources…", "Ищем онлайн-источники…")
      : phase === "ready"
        ? t(`Found ${candidates.length} candidates`, `Найдено кандидатов: ${candidates.length}`)
        : phase === "empty"
          ? t("No candidates found", "Кандидаты не найдены")
          : phase === "unavailable"
            ? sourceReasonText(unavailableReason, ru)
            : phase === "offline"
              ? t("Offline: the local server is unreachable", "Офлайн: нет связи с локальным сервером")
              : phase === "error"
                ? t("Online search failed", "Онлайн-поиск не удался")
                : "";

  const isSeries = kind === "series";

  /* ── Тестовый вариант для вкладки «Онлайн-источники» в деталке ──────────
     Слева — титул, поиск и настройки; справа — просторная панель найденных
     источников: источник · язык озвучки · качество · оценка движка · формат. */
  if (variant === "detail") {
    const providerVoice = (id: string): string => {
      const note = (providerNames[id] || "").toLowerCase();
      if (/русск|russian/.test(note)) return t("Russian", "Русский");
      if (/україн|украин|ukrain/.test(note)) return t("Ukrainian", "Украинский");
      return "";
    };
    const queryForEmpty = submitted?.q || input.trim();
    return (
      <section className={`src-dv src-dv--${phase}`} aria-labelledby="dv-sources-drawer-title" aria-busy={phase === "loading"}>
        <header className="src-dv-head">
          <h2 className="src-dv-title" id="dv-sources-drawer-title">{t("Online sources", "Онлайн-источники")}</h2>
          <span className="src-dv-head-meta" aria-live="polite">
            {phase === "loading" ? (
              t("Searching…", "Ищем…")
            ) : phase === "ready" ? (
              <>
                {t(`Found ${candidates.length}`, `Найдено: ${candidates.length}`)}
                <i aria-hidden="true" />
                {tookMs > 0 ? t(`in ${formatMs(tookMs, ru)}`, `за ${formatMs(tookMs, ru)}`) : t("fast", "быстро")}
              </>
            ) : phase === "empty" ? (
              t("Nothing found", "Ничего не найдено")
            ) : !online ? (
              t("Offline", "Без сети")
            ) : phase === "error" ? (
              t("Error", "Ошибка")
            ) : phase === "unavailable" ? (
              t("Unavailable", "Недоступно")
            ) : (
              ""
            )}
          </span>
        </header>

        {!online ? (
          <div className="src-dv-state" role="alert">
            <span className="src-dv-state-icon" aria-hidden="true"><WifiOff size={22} /></span>
            <b>{t("No network connection", "Нет подключения к сети")}</b>
            <p>{t("Online sources need the internet.", "Онлайн-источники требуют интернета.")}</p>
          </div>
        ) : phase === "loading" ? (
          <div className="src-dv-skel" aria-hidden="true">
            {[0, 1, 2, 3].map((i) => (
              <div className="src-dv-skel-row" key={i}>
                <span className="src-dv-skel-badge" />
                <div className="src-dv-skel-lines">
                  <span className="src-dv-skel-line src-dv-skel-line--title" />
                  <span className="src-dv-skel-line" />
                </div>
                <span className="src-dv-skel-btn" />
              </div>
            ))}
          </div>
        ) : phase === "idle" ? (
          <div className="src-dv-state src-dv-state--idle">
            <span className="src-dv-state-icon" aria-hidden="true"><Globe size={22} /></span>
            <b>{t("Check online providers", "Проверить онлайн-источники")}</b>
            {cleanTitle && (
              <div className="src-dv-state-actions">
                <button type="button" className="src-dv-cta" data-row={4} onClick={() => startSearch(cleanTitle, 1)}>
                  <Search size={15} aria-hidden="true" />
                  {t(`Search “${cleanTitle}”`, `Найти «${cleanTitle}»`)}
                </button>
              </div>
            )}
          </div>
        ) : phase === "offline" && error ? (
          <div className="src-dv-state" role="alert">
            <span className="src-dv-state-icon" aria-hidden="true"><CloudOff size={22} /></span>
            <b>{t("Online search is unavailable right now", "Онлайн-поиск сейчас недоступен")}</b>
            <p>{error.message}</p>
            <div className="src-dv-state-actions">
              <button type="button" className="src-dv-cta src-dv-cta--ghost" data-row={4} onClick={() => startSearch(submitted?.q || input, 1)} disabled={!input.trim()}>
                <RefreshCw size={15} aria-hidden="true" />
                {t("Try again", "Повторить")}
              </button>
            </div>
          </div>
        ) : phase === "error" && error ? (
          <div className="src-dv-state" role="alert">
            <span className="src-dv-state-icon" aria-hidden="true"><CircleAlert size={22} /></span>
            <b>
              {error.status === 496
                ? t("Provider returned code 496", "Провайдер вернул код 496")
                : error.kind === "bad"
                  ? t("Online search is not available in this build", "Онлайн-поиск недоступен в этой сборке")
                  : t("Online search failed", "Онлайн-поиск не удался")}
            </b>
            <p>{error.message}</p>
            {error.status === 496 && (
              <p>{t("This usually means the provider restricts automated requests. Your local library is not affected.", "Обычно это значит, что провайдер ограничивает автоматические запросы. На вашу локальную библиотеку это не влияет.")}</p>
            )}
            {error.kind !== "bad" && (
              <div className="src-dv-state-actions">
                <button type="button" className="src-dv-cta src-dv-cta--ghost" data-row={4} onClick={() => startSearch(submitted?.q || input, 1)} disabled={!input.trim()}>
                  <RefreshCw size={15} aria-hidden="true" />
                  {t("Try again", "Повторить")}
                </button>
              </div>
            )}
          </div>
        ) : phase === "unavailable" ? (
          <div className="src-dv-state" role="status">
            <span className="src-dv-state-icon" aria-hidden="true"><Signal size={22} /></span>
            <b>
              {unavailableReason === "missing_credential"
                ? t("This provider needs an API key", "Этому провайдеру нужен ключ API")
                : unavailableReason === "demo_mode"
                  ? t("Online sources are off in demo mode", "В демо-режиме онлайн-источники отключены")
                  : t("Online sources are not available", "Онлайн-источники недоступны")}
            </b>
            <p>{sourceReasonText(unavailableReason, ru)}</p>
            {unavailableReason !== "demo_mode" && (
              <div className="src-dv-state-actions">
                <button type="button" className="src-dv-cta src-dv-cta--ghost" data-row={4} onClick={() => startSearch(submitted?.q || input, 1)} disabled={!input.trim()}>
                  <RefreshCw size={15} aria-hidden="true" />
                  {t("Check again", "Проверить снова")}
                </button>
              </div>
            )}
          </div>
        ) : phase === "empty" ? (
          <div className="src-dv-state src-dv-state--empty">
            <span className="src-dv-state-icon" aria-hidden="true"><Film size={22} /></span>
            <b>{t("No online copies found", "Онлайн-копии не найдены")}</b>
            <p>
              {t(`Providers returned no candidates for “${queryForEmpty}”.`, `Провайдеры не вернули кандидатов по запросу «${queryForEmpty}».`)}
            </p>
            {rejectedCount > 0 && (
              <p className="src-qualify-note">
                {t(
                  `Filtered out ${rejectedCount} mismatched source(s): different title, year or type.`,
                  `Отсеяно ${rejectedCount} неподходящих источник(ов): другое название, год или тип.`,
                )}
              </p>
            )}
            <div className="src-dv-state-actions">
              {useOriginal && (
                <button type="button" className="src-dv-cta" data-row={4} onClick={() => testAnotherTitle(cleanOriginal)}>
                  <Search size={15} aria-hidden="true" />
                  {t(`Try “${cleanOriginal}”`, `Попробовать «${cleanOriginal}»`)}
                </button>
              )}
              <button type="button" className="src-dv-cta src-dv-cta--ghost" data-row={4} onClick={() => startSearch(submitted?.q || input, 1)} disabled={!input.trim()}>
                <RefreshCw size={15} aria-hidden="true" />
                {t("Try again", "Повторить")}
              </button>
            </div>
          </div>
        ) : phase === "ready" ? (
          <>
            <ol className="src-dv-list">
              {visible.map((c, index) => {
                const r = resolveState[c.id];
                const pinned = pinnedId === c.id;
                const q = c.quality;
                const fullProvider = providerNames[c.provider] || "";
                const providerParts = fullProvider.includes(" — ") ? fullProvider.split(" — ") : [];
                const sourceName = providerParts.length ? providerParts[0] : fullProvider || c.provider;
                const rawLangs = (q.audio_langs ?? []).filter(Boolean);
                const voiceList = rawLangs.length
                  ? rawLangs.map((raw) => audioLangName(raw, ru))
                  : [providerVoice(c.provider) || t("Not listed", "Не указан")];
                const shortQ = shortHeight(q);
                const proto = (c.protocol || "").toLowerCase();
                const isAdaptive = proto === "hls" || proto === "dash";
                const qualityText = shortQ && shortQ !== "?" ? shortQ : isAdaptive ? t("Adaptive", "Адаптивно") : t("Not listed", "Не указан");
                const sc = scorePercent(c.score);
                const watchPhase = r?.phase;
                return (
                  <li
                    key={c.id}
                    className={`src-dv-item${pinned ? " is-pinned" : ""}${!c.playable ? " is-off" : ""}${watchPhase === "ready" ? " is-ready" : ""}`}
                    data-candidate={c.id}
                    data-provider={c.provider}
                  >
                    <article className="src-dv-row">
                      <div className="src-dv-row-main">
                        <div className="src-dv-row-titleline">
                          <h3 className="src-dv-source" title={fullProvider || c.provider}>{sourceName}</h3>
                          <span
                            className="src-dv-format"
                            title={t(`Stream format: ${protocolLabel(c.protocol)}`, `Формат потока: ${protocolLabel(c.protocol)}`)}
                          >
                            {protocolLabel(c.protocol)}
                          </span>
                          {pinned && <span className="src-dv-pin">{t("Your pick", "Ваш выбор")}</span>}
                          {!c.playable && <span className="src-dv-pin src-dv-pin--off">{t("Not playable", "Недоступен")}</span>}
                        </div>
                        <div className="src-dv-meta">
                          <span className="src-dv-meta-item" title={t("Voiceover language", "Язык озвучки")}>
                            <Volume2 size={14} aria-hidden="true" />
                            <span className="src-dv-sr">{t("Voiceover: ", "Озвучка: ")}</span>
                            {voiceList.join(" · ")}
                          </span>
                          <span className="src-dv-meta-item" title={`${t("Quality", "Качество")}: ${qualityLabel(q, ru)}`}>
                            <Monitor size={14} aria-hidden="true" />
                            <span className="src-dv-sr">{t("Quality: ", "Качество: ")}</span>
                            {qualityText}
                          </span>
                          <span
                            className="src-dv-meta-item src-dv-meta-item--score"
                            title={t(`Engine score: ${c.score.toFixed(2)} (${sc} of 100)`, `Оценка движка: ${c.score.toFixed(2)} (${sc} из 100)`)}
                          >
                            <Gauge size={14} aria-hidden="true" />
                            <span className="src-dv-sr">{t("Score: ", "Оценка: ")}</span>
                            {sc}%
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`src-dv-watch${watchPhase === "ready" ? " is-again" : ""}`}
                        data-row={4 + index}
                        data-watch={c.id}
                        disabled={!c.playable || resolving !== null || watchPhase === "loading"}
                        aria-busy={watchPhase === "loading"}
                        onClick={() => void resolveAndWatch(c)}
                      >
                        {watchPhase === "loading" ? (
                          <>
                            <RefreshCw size={15} aria-hidden="true" className="src-dv-spin" />
                            <span>{t("Preparing…", "Готовим…")}</span>
                          </>
                        ) : (
                          <>
                            <Play size={14} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                            <span>{watchPhase === "ready" ? t("Watch again", "Смотреть снова") : t("Watch", "Смотреть")}</span>
                          </>
                        )}
                      </button>
                    </article>
                    {watchPhase === "error" && (
                      <div className="src-dv-resolve is-error" role="alert">
                        <CircleAlert size={15} aria-hidden="true" />
                        <div>
                          <b>{t("Could not prepare the stream", "Не удалось подготовить поток")}</b>
                          <p>{r?.message}</p>
                        </div>
                      </div>
                    )}
                    {watchPhase === "not-playable" && (
                      <div className="src-dv-resolve is-info">
                        <Clock3 size={15} aria-hidden="true" />
                        <div>
                          <b>{t("Stream is ready · DASH", "Поток готов · DASH")}</b>
                          <p>
                            {t(
                              "DASH streams are not supported by the built-in player yet. Pick another source or open the link in an external player.",
                              "DASH-потоки встроенный плеер пока не воспроизводит. Выберите другой источник или откройте ссылку во внешнем плеере.",
                            )}
                          </p>
                          {r?.response?.playUrl && (
                            <a className="src-dv-resolve-link" href={r.response.playUrl} target="_blank" rel="noopener noreferrer">
                              <ExternalLink size={12} aria-hidden="true" />
                              {t("Open in browser", "Открыть в браузере")}
                            </a>
                          )}
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
            {shown < sorted.length && (
              <div className="src-dv-more">
                <button type="button" className="src-dv-more-btn" data-row={90} onClick={() => setShown((n) => n + 8)}>
                  {t(`Show more (${sorted.length - shown})`, `Показать ещё (${sorted.length - shown})`)}
                </button>
              </div>
            )}
            {canAppend && shown >= candidates.length && (
              <div className="src-dv-more">
                <button
                  type="button"
                  className="src-dv-more-btn"
                  data-row={90}
                  disabled={loadingMore}
                  aria-busy={loadingMore}
                  onClick={() => {
                    const q = submitted?.q || input.trim();
                    if (!q) return;
                    setSubmitted({ q, page: page + 1, nonce: Date.now() });
                    void runSearch(q, page + 1, "append");
                  }}
                >
                  {loadingMore ? t("Loading…", "Загружаем…") : t("Load more from providers", "Загрузить ещё у провайдеров")}
                </button>
              </div>
            )}
          </>
        ) : null}
      </section>
    );
  }

  return (
    <section className="src-panel" aria-labelledby={`${uid}-title`} aria-busy={phase === "loading"}>
      {/* Узкий заголовок для шита «Выбор источника»: в деталке скрыт, там работает .src-head. */}
      <div className="src-sheet-head">
        <Globe size={14} aria-hidden="true" />
        <span>{t("Online sources", "Онлайн-источники")}</span>
        <i aria-hidden="true" />
      </div>
      <div className="src-head">
        <div className="src-head-text">
          <span className="src-eyebrow">
            <Globe size={13} aria-hidden="true" />
            {t("Legal online streams", "Легальные онлайн-потоки")}
          </span>
          <h2 className="dv-h2 src-title" id={`${uid}-title`}>
            {t("Online sources", "Онлайн-источники")}
          </h2>
          <p className="src-lead">
            {isSeries
              ? t(
                  "We search enabled provider plugins for this series by its name. Episode-level search arrives with the next player update.",
                  "Ищем сериал по названию среди включённых плагинов-провайдеров. Поиск по отдельным сериям появится со следующим обновлением плеера.",
                )
              : t(
                  "KADR asks the enabled provider plugins for legal copies of this film — public-domain archives and official channels only. Local files are never touched.",
                  "KADR спрашивает у включённых плагинов-провайдеров легальные копии этого фильма — только архивы общественного достояния и официальные каналы. Локальные файлы не затрагиваются.",
                )}
          </p>
        </div>
      </div>

      <form
        className="src-form"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          startSearch();
        }}
      >
        <label className="src-label" htmlFor={`${uid}-q`}>
          {t("Search online by title", "Искать онлайн по названию")}
        </label>
        <div className="src-form-row">
          <div className="src-input-wrap">
            <Search size={16} aria-hidden="true" className="src-input-icon" />
            <input
              id={`${uid}-q`}
              className="src-input"
              type="search"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={t("Film title", "Название фильма")}
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="search"
              aria-describedby={`${uid}-form-hint`}
            />
            {input && (
              <button
                type="button"
                className="src-input-clear"
                aria-label={t("Clear search field", "Очистить поле поиска")}
                onClick={() => {
                  setInput("");
                  reqRef.current += 1;
                  setSubmitted(null);
                  setPhase("idle");
                  setCandidates([]);
                  setError(null);
                }}
              >
                <X size={15} aria-hidden="true" />
              </button>
            )}
          </div>
          <button type="submit" className="btn btn-ghost src-btn" disabled={!input.trim() || phase === "loading" || !online}>
            {phase === "loading" ? <RefreshCw size={15} aria-hidden="true" className="src-spin" /> : <Search size={15} aria-hidden="true" />}
            {phase === "loading" ? t("Searching…", "Ищем…") : t("Search", "Найти")}
          </button>
        </div>
        <div className="src-form-hint" id={`${uid}-form-hint`}>
          {year || cleanOriginal ? (
            <span className="src-query-meta">
              {[year, useOriginal ? t(`original: ${cleanOriginal}`, `оригинал: ${cleanOriginal}`) : ""].filter(Boolean).join(" · ")}
            </span>
          ) : null}
          {useOriginal && (
            <button
              type="button"
              className="src-link-btn"
              disabled={!online}
              onClick={() => {
                setInput(cleanOriginal);
                setSubmitted({ q: cleanOriginal, page: 1, nonce: Date.now() });
                void runSearch(cleanOriginal, 1, "replace");
              }}
            >
              <Search size={13} aria-hidden="true" />
              {t(`Try the original title “${cleanOriginal}”`, `Попробовать оригинальное название «${cleanOriginal}»`)}
            </button>
          )}
        </div>
      </form>

      {notice && (
        <div className="src-notice" role="status" aria-live="polite">
          <Info size={15} aria-hidden="true" />
          <span>{notice}</span>
        </div>
      )}

      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveText}
      </div>

      <div className="src-body" ref={listRef}>
        {!online && (
          <div className="src-state src-state--offline" role="alert">
            <WifiOff size={22} aria-hidden="true" />
            <div>
              <b>{t("No network connection", "Нет подключения к сети")}</b>
              <p>{t("Online sources need the internet. Local files keep playing as usual.", "Онлайн-источники требуют интернета. Локальные файлы продолжают работать как обычно.")}</p>
            </div>
          </div>
        )}

        {online && phase === "idle" && (
          <div className="src-state src-state--idle">
            <Globe size={22} aria-hidden="true" />
            <div>
              <b>{t("Search online for this title", "Найдите этот тайтл в онлайн-источниках")}</b>
              <p>{t("We will check enabled provider plugins and list what they can offer with quality, codecs and language.", "Проверим включённые плагины-провайдеры и покажем, что они могут предложить: качество, кодеки и язык.")}</p>
              {cleanTitle && (
                <button type="button" className="btn btn-primary src-btn" onClick={() => startSearch(cleanTitle, 1)}>
                  <Search size={15} aria-hidden="true" />
                  {t(`Search “${cleanTitle}”`, `Найти «${cleanTitle}»`)}
                </button>
              )}
            </div>
          </div>
        )}

        {phase === "loading" && (
          <div className="src-skel" aria-hidden="true">
            <span className="src-skel-status" />
            {[0, 1, 2].map((i) => (
              <div className="src-skel-card" key={i}>
                <span className="src-skel-badge" />
                <div className="src-skel-lines">
                  <span className="src-skel-line src-skel-line--title" />
                  <span className="src-skel-line" />
                  <span className="src-skel-line src-skel-line--short" />
                </div>
                <span className="src-skel-btn" />
              </div>
            ))}
          </div>
        )}

        {online && phase === "offline" && error && (
          <div className="src-state src-state--error" role="alert">
            <CloudOff size={22} aria-hidden="true" />
            <div>
              <b>{t("Online search is unavailable right now", "Онлайн-поиск сейчас недоступен")}</b>
              <p>{error.message}</p>
              <p className="src-muted">{t("You can still watch a local file from this title’s Sources button.", "Локальный файл по-прежнему можно открыть кнопкой «Источники» в карточке тайтла.")}</p>
              <button type="button" className="btn btn-ghost src-btn" onClick={() => startSearch(submitted?.q || input, 1)} disabled={!input.trim()}>
                <RefreshCw size={15} aria-hidden="true" />
                {t("Try again", "Повторить")}
              </button>
            </div>
          </div>
        )}

        {online && phase === "error" && error && (
          <div className="src-state src-state--error" role="alert">
            <CircleAlert size={22} aria-hidden="true" />
            <div>
              <b>
                {error.status === 496
                  ? t("Provider returned code 496", "Провайдер вернул код 496")
                  : error.kind === "bad"
                    ? t("Online search is not available in this build", "Онлайн-поиск недоступен в этой сборке")
                    : t("Online search failed", "Онлайн-поиск не удался")}
              </b>
              <p>{error.message}</p>
              {error.status === 496 && (
                <p className="src-muted">
                  {t("This usually means the provider restricts automated requests. Your local library is not affected.", "Обычно это значит, что провайдер ограничивает автоматические запросы. На вашу локальную библиотеку это не влияет.")}
                </p>
              )}
              {error.kind !== "bad" && (
                <button type="button" className="btn btn-ghost src-btn" onClick={() => startSearch(submitted?.q || input, 1)} disabled={!input.trim()}>
                  <RefreshCw size={15} aria-hidden="true" />
                  {t("Try again", "Повторить")}
                </button>
              )}
            </div>
          </div>
        )}

        {online && phase === "unavailable" && (
          <div className="src-state src-state--unavailable" role="status">
            <Signal size={22} aria-hidden="true" />
            <div>
              <b>
                {unavailableReason === "missing_credential"
                  ? t("This provider needs an API key", "Этому провайдеру нужен ключ API")
                  : unavailableReason === "demo_mode"
                    ? t("Online sources are off in demo mode", "В демо-режиме онлайн-источники отключены")
                    : t("Online sources are not available", "Онлайн-источники недоступны")}
              </b>
              <p>{sourceReasonText(unavailableReason, ru)}</p>
              {unavailableReason === "no_enabled_providers" || unavailableReason === "no_plugins" || unavailableReason === "none_enabled" ? (
                <p className="src-muted">
                  {t("Open “Plugins” in the menu to check installed providers, or connect a local folder in Settings.", "Откройте «Плагины» в меню, чтобы проверить установленные провайдеры, или подключите локальную папку в настройках.")}
                </p>
              ) : (
                <p className="src-muted">{t("Meanwhile, local files from this computer are available via the Sources button.", "Тем временем локальные файлы на этом компьютере доступны через кнопку «Источники».")}</p>
              )}
              {unavailableReason !== "demo_mode" && (
                <button type="button" className="btn btn-ghost src-btn" onClick={() => startSearch(submitted?.q || input, 1)} disabled={!input.trim()}>
                  <RefreshCw size={15} aria-hidden="true" />
                  {t("Check again", "Проверить снова")}
                </button>
              )}
            </div>
          </div>
        )}

        {online && phase === "empty" && (
          <div className="src-state src-state--empty">
            <Film size={22} aria-hidden="true" />
            <div>
              <b>{t("No online copies found", "Онлайн-копии не найдены")}</b>
              <p>
                {t(`Providers returned no candidates for “${submitted?.q || input.trim()}”.`, `Провайдеры не вернули кандидатов по запросу «${submitted?.q || input.trim()}».`)} {tookMs > 0 ? t(`(${formatMs(tookMs, ru)})`, `(${formatMs(tookMs, ru)})`) : ""}
              </p>
              {rejectedCount > 0 && (
                <p className="src-qualify-note">
                  {t(
                    `Filtered out ${rejectedCount} mismatched source(s): different title, year or type.`,
                    `Отсеяно ${rejectedCount} неподходящих источник(ов): другое название, год или тип.`,
                  )}
                </p>
              )}
              <ul className="src-tips">
                <li>{t("Try a shorter title or the original-language name.", "Попробуйте более короткое название или оригинальное имя.")}</li>
                <li>{t("Public-domain archives often list films under a different translation.", "В архивах общественного достояния фильмы часто записаны под другим переводом.")}</li>
                <li>{t("Check that a source provider is enabled under “Plugins”.", "Проверьте, что провайдер-источник включён в разделе «Плагины».")}</li>
              </ul>
              <div className="src-state-actions">
                {useOriginal && (
                  <button type="button" className="btn btn-primary src-btn" onClick={() => testAnotherTitle(cleanOriginal)}>
                    <Search size={15} aria-hidden="true" />
                    {t(`Try “${cleanOriginal}”`, `Попробовать «${cleanOriginal}»`)}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost src-btn"
                  onClick={() => {
                    const field = document.getElementById(`${uid}-q`) as HTMLInputElement | null;
                    field?.focus();
                    field?.select();
                  }}
                >
                  {t("Change query", "Изменить запрос")}
                </button>
              </div>
            </div>
          </div>
        )}

        {phase === "ready" && online && (
          <>
            <div className="src-statusbar">
              <span className="src-status-text">
                <Check2 />
                {t(`Found ${candidates.length}`, `Найдено: ${candidates.length}`)}
                <span className="src-dot" aria-hidden="true" />
                {t(`in ${formatMs(tookMs, ru)}`, `за ${formatMs(tookMs, ru)}`)}
                {submitted?.q && (
                  <>
                    <span className="src-dot" aria-hidden="true" />
                    <span className="src-query-echo">«{submitted.q}»</span>
                  </>
                )}
              </span>
              <span className="src-status-actions">
                {pinnedId && <span className="src-pinned-hint">{t("Manual choice is pinned", "Ручной выбор закреплён")}</span>}
                <button type="button" className="src-link-btn" onClick={() => setManualOpen((v) => !v)} aria-expanded={manualOpen} aria-controls={`${uid}-list`}>
                  {manualOpen ? t("Hide source settings", "Скрыть настройки источников") : t("Source settings", "Настройки источников")}
                </button>
              </span>
            </div>

            {manualOpen && (
              <div className="src-manual" id={`${uid}-list`}>
                <div className="src-manual-col">
                  <h3 className="src-manual-title">{t("Source", "Источник")}</h3>
                  <div className="src-manual-chips" role="group" aria-label={t("Pick a source manually", "Выбрать источник вручную")}>
                    {Array.from(new Set(sorted.map((c) => c.item_id))).map((itemId) => {
                      const first = sorted.find((c) => c.item_id === itemId)!;
                      const active = sorted.find((c) => c.id === pinnedId)?.item_id === itemId;
                      return (
                        <button
                          key={itemId}
                          type="button"
                          className={`src-manual-chip${active ? " is-active" : ""}`}
                          aria-pressed={active}
                          onClick={() => {
                            if (active) {
                              setPinnedId(null);
                              writePick(pickKey, null);
                              setNotice(t("Manual choice cleared: the highest score is suggested again.", "Ручной выбор сброшен: снова предлагается лучший по оценке."));
                            } else {
                              const best = sorted.filter((c) => c.item_id === itemId && c.playable).sort((a, b) => b.score - a.score)[0];
                              if (best) pin(best);
                            }
                          }}
                        >
                          <span className="src-manual-item">{itemId}</span>
                          <span className="src-manual-sub">{shortTitle(first.title)}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="src-manual-col">
                  <h3 className="src-manual-title">{t("Quality", "Качество")}</h3>
                  <div className="src-manual-chips" role="group" aria-label={t("Pin a candidate manually", "Закрепить кандидата вручную")}>
                    {sorted.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={`src-manual-chip src-manual-chip--quality${pinnedId === c.id ? " is-active" : ""}`}
                        aria-pressed={pinnedId === c.id}
                        disabled={!c.playable}
                        title={!c.playable ? t("Not playable", "Невоспроизводим") : c.title}
                        onClick={() => pin(c)}
                      >
                        <b>{shortHeight(c.quality)}</b>
                        <span className="src-manual-sub">{protocolLabel(c.protocol)}{c.playable ? "" : " · ✕"}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <p className="src-manual-note">
                  {t(
                    "The manual choice is remembered on this computer for this title. The engine still picks the stream; we only put your pick first.",
                    "Ручной выбор запоминается на этом компьютере для этого тайтла. Поток по-прежнему выбирает движок — мы лишь ставим ваш выбор первым.",
                  )}
                </p>
              </div>
            )}

            <div className="src-cards">
              {visible.map((c, index) => {
                const r = resolveState[c.id];
                const pinned = pinnedId === c.id;
                const q = c.quality;
                const providerName = providerNames[c.provider] || c.provider;
                const sc = scorePercent(c.score);
                const guidance =
                  c.protocol === "mp4" || c.protocol === "webm"
                    ? ""
                    : c.protocol === "hls"
                      ? t("adaptive stream · hls.js", "адаптивный поток · hls.js")
                      : c.protocol === "dash"
                        ? t("DASH is not supported yet", "DASH пока не поддерживается")
                      : t("unsupported protocol", "протокол не поддерживается");
                const hintId = `${uid}-hint-${index}`;
                return (
                  <article key={c.id} className={`src-card${index === 0 ? " is-top" : ""}${pinned ? " is-pinned" : ""}${!c.playable ? " is-disabled" : ""}${r?.phase === "ready" ? " is-ready" : ""}`} data-candidate={c.id} data-provider={c.provider}>
                    <div className="src-card-main">
                      <div className="src-card-top">
                        <div className="src-card-badges">
                          <span className={`src-res ${q.height >= 1080 ? "is-high" : ""}`} title={qualityLabel(q, ru)}>
                            {shortHeight(q)}
                          </span>
                          <span className="src-proto">{protocolLabel(c.protocol)}</span>
                          {pinned && (
                            <span className="src-pin">
                              <Check2 />
                              {t("Your choice", "Ваш выбор")}
                            </span>
                          )}
                          {!c.playable && <span className="src-unplayable">{t("Not playable", "Недоступен")}</span>}
                        </div>
                        <div className="src-score" title={t(`Engine score: ${c.score.toFixed(2)}`, `Оценка движка: ${c.score.toFixed(2)}`)} aria-label={t(`Score ${sc} out of 100`, `Оценка ${sc} из 100`)}>
                          <span className="src-score-num">
                            {sc}
                            <small>/100</small>
                          </span>
                          <span className="src-score-bar" aria-hidden="true">
                            <i style={{ width: `${sc}%` }} />
                          </span>
                        </div>
                      </div>

                      <h3 className="src-card-title" title={c.title || c.item_id}>
                        {c.title || c.item_id}
                      </h3>

                      <div className="src-card-provider">
                        <Globe size={13} aria-hidden="true" />
                        <span className="src-card-provider-name" title={c.provider}>
                          {providerName}
                        </span>
                        {providerName !== c.provider && <span className="src-card-provider-id">{c.provider}</span>}
                      </div>

                      <dl className="src-specs">
                        <div>
                          <dt>{t("Resolution", "Разрешение")}</dt>
                          <dd>{qualityLabel(q, ru)}</dd>
                        </div>
                        <div>
                          <dt>{t("Video", "Видео")}</dt>
                          <dd>
                            {codecLabel(q)}
                            {q.hdr && q.hdr.toLowerCase() !== "sdr" && <span className="src-hdr">{hdrLabel(q.hdr)}</span>}
                            {(!q.hdr || q.hdr.toLowerCase() === "sdr") && <span className="src-sdr">SDR</span>}
                          </dd>
                        </div>
                        <div>
                          <dt>{t("Audio", "Аудио")}</dt>
                          <dd>
                            {audioLabel(q, ru)}
                            {q.audio_codecs && q.audio_codecs.length > 0 && <span className="src-muted"> · {q.audio_codecs.join(", ")}</span>}
                          </dd>
                        </div>
                        <div>
                          <dt>{t("Bitrate", "Битрейт")}</dt>
                          <dd>{bitrateLabel(q) || "—"}</dd>
                        </div>
                      </dl>
                    </div>

                    <div className="src-card-side">
                      <button
                        type="button"
                        className={`btn ${r?.phase === "ready" ? "btn-ghost" : "btn-primary"} src-watch`}
                        data-row={4 + index}
                        data-watch={c.id}
                        disabled={!c.playable || resolving !== null || r?.phase === "loading"}
                        aria-busy={r?.phase === "loading"}
                        aria-describedby={hintId}
                        onClick={() => void resolveAndWatch(c)}
                      >
                        {r?.phase === "loading" ? (
                          <>
                            <RefreshCw size={15} aria-hidden="true" className="src-spin" />
                            {t("Preparing…", "Готовим…")}
                          </>
                        ) : r?.phase === "ready" ? (
                          <>
                            <CirclePlay size={16} aria-hidden="true" />
                            {t("Watch again", "Смотреть снова")}
                          </>
                        ) : c.protocol === "hls" ? (
                          <>
                            <CirclePlay size={16} aria-hidden="true" />
                            {t("Watch", "Смотреть")}
                          </>
                        ) : c.protocol === "dash" ? (
                          <>
                            <Clock3 size={15} aria-hidden="true" />
                            {t("Prepare stream", "Подготовить поток")}
                          </>
                        ) : (
                          <>
                            <CirclePlay size={16} aria-hidden="true" />
                            {t("Watch", "Смотреть")}
                          </>
                        )}
                      </button>
                      {guidance && (
                        <span className="src-watch-hint" id={hintId}>
                          {guidance}
                        </span>
                      )}
                      {!c.playable && (
                        <span className="src-watch-hint" id={hintId}>
                          {t("Engine marked this copy as unavailable for playback.", "Движок пометил эту копию как невоспроизводимую.")}
                        </span>
                      )}
                      {(r?.phase === "error" || r?.phase === "not-playable") && (
                        <div className={`src-resolve src-resolve--${r.phase === "not-playable" ? "info" : "error"}`} role={r.phase === "error" ? "alert" : "status"}>
                          {r.phase === "not-playable" ? (
                            <>
                              <Clock3 size={15} aria-hidden="true" />
                              <div>
                                <b>{t(`Stream is ready · ${protocolLabel(r.reason)}`, `Поток готов · ${protocolLabel(r.reason)}`)}</b>
                                <p>
                                  {t(
                                    "DASH streams are not supported by the built-in player yet. The link was resolved; open it in an external player, or choose an HLS/MP4 source.",
                                    "DASH-потоки встроенный плеер пока не воспроизводит. Ссылка получена — откройте её во внешнем плеере или выберите HLS/MP4-источник.",
                                  )}
                                </p>
                                {r.response?.playUrl && (
                                  <div className="src-resolve-actions">
                                    <button
                                      type="button"
                                      className="src-link-btn"
                                      onClick={() =>
                                        setResolveState((old) => ({
                                          ...old,
                                          [c.id]: { ...r, urlVisible: !r.urlVisible },
                                        }))
                                      }
                                      aria-expanded={Boolean(r.urlVisible)}
                                    >
                                      {r.urlVisible ? t("Hide link", "Скрыть ссылку") : t("Show link", "Показать ссылку")}
                                    </button>
                                    {r.urlVisible && (
                                      <code className="src-url" title={r.response.playUrl}>
                                        {r.response.playUrl}
                                      </code>
                                    )}
                                    <a className="src-link-btn" href={r.response.playUrl} target="_blank" rel="noopener noreferrer">
                                      <ExternalLink size={12} aria-hidden="true" />
                                      {t("Open in browser", "Открыть в браузере")}
                                    </a>
                                  </div>
                                )}
                              </div>
                            </>
                          ) : (
                            <>
                              <CircleAlert size={15} aria-hidden="true" />
                              <div>
                                <b>{t("Could not prepare the stream", "Не удалось подготовить поток")}</b>
                                <p>{r.message}</p>
                              </div>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>

            <div className="src-more">
              {shown < sorted.length && (
                <button type="button" className="btn btn-ghost src-btn src-more-btn" onClick={() => setShown((n) => n + 8)}>
                  {t(`Show more (${sorted.length - shown})`, `Показать ещё (${sorted.length - shown})`)}
                </button>
              )}
              {canAppend && shown >= candidates.length && (
                <button
                  type="button"
                  className="btn btn-ghost src-btn src-more-btn"
                  disabled={loadingMore}
                  aria-busy={loadingMore}
                  onClick={() => {
                    const q = submitted?.q || input.trim();
                    if (!q) return;
                    setSubmitted({ q, page: page + 1, nonce: Date.now() });
                    void runSearch(q, page + 1, "append");
                  }}
                >
                  {loadingMore ? t("Loading…", "Загружаем…") : t("Load more from providers", "Загрузить ещё у провайдеров")}
                </button>
              )}
            </div>

            <p className="src-footnote">
              <Info size={13} aria-hidden="true" />
              <span>
                {t(
                  "Score is the engine’s estimate of speed and quality. Only legal public-domain archives and official channels are queried; KADR does not collect statistics for anyone.",
                  "Оценка — предположение движка о скорости и качестве. Опрашиваются только легальные архивы общественного достояния и официальные каналы; KADR не собирает статистику для кого-либо.",
                )}
              </span>
            </p>
            <PlaybackDiagnostics ru={ru} />
          </>
        )}
      </div>
    </section>
  );
}

function Check2() {
  // Небольшая галочка-индикатор (не интерактивная), чтобы не тащить ещё один импорт в разметку.
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function shortTitle(title: string): string {
  const clean = title.replace(/\s+/g, " ").trim();
  if (clean.length <= 44) return clean;
  return clean.slice(0, 42).trimEnd() + "…";
}

/** Дополнительная диагностика воспроизведения для вкладки «Онлайн-источники» (заглушка до F1/task-53). */
export function PlaybackDiagnostics({ ru }: { ru: boolean }) {
  const t = (en: string, ruText: string) => (ru ? ruText : en);
  const snap = useOnlineDiagnostics();
  const isHls = Boolean(snap && snap.engine === "hls.js");
  const phaseLabel = (phase: PlaybackSnapshot["phase"]): string => {
    switch (phase) {
      case "probing":
        return t("measuring the link", "замеряем скорость");
      case "loading-manifest":
        return t("loading the manifest", "загружаем манифест");
      case "buffering":
        return t("buffering", "буферизация");
      case "playing":
        return t("playing", "воспроизведение");
      case "paused":
        return t("paused", "пауза");
      case "recovering":
        return t("recovering", "восстановление");
      case "failover":
        return t("switching to a backup stream", "переключение на резервный поток");
      case "ended":
        return t("finished", "завершено");
      case "error":
        return t("error", "ошибка");
      case "unsupported":
        return t("not supported", "не поддерживается");
      default:
        return t("waiting", "ожидание");
    }
  };
  const fmtK = (kbps: number) => (kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Мбит/с` : `${Math.round(kbps)} Кбит/с`);
  const levelCell = snap && snap.levelCount > 0 ? `${snap.levelIndex >= 0 ? snap.levelIndex + 1 : "—"}/${snap.levelCount}${snap.levels[snap.levelIndex]?.height ? ` · ${snap.levels[snap.levelIndex].height}p` : ""}` : "—";
  const items: [string, string][] = snap
    ? [
        [t("Provider", "Провайдер"), snap.provider || "—"],
        [t("Candidate", "Кандидат"), snap.candidateId || "—"],
        [t("Level", "Уровень"), levelCell],
        [t("Buffer", "Буфер"), `${snap.bufferSec.toFixed(1)} с`],
        [t("Bandwidth", "Скорость"), snap.estimatedKbps > 0 ? fmtK(snap.estimatedKbps) : "—"],
        [t("Switches", "Переключения"), `${snap.switches}${snap.downshifts > 0 ? ` (↓${snap.downshifts})` : ""}`],
      ]
    : [
        [t("Provider", "Провайдер"), "—"],
        [t("Candidate", "Кандидат"), "—"],
        [t("Level", "Уровень"), "—"],
        [t("Buffer", "Буфер"), "—"],
        [t("Bandwidth", "Скорость"), "—"],
        [t("Switches", "Переключения"), "—"],
      ];
  return (
    <section className="src-diag" aria-labelledby="src-diag-title" data-live={snap ? "true" : "false"}>
      <div className="src-diag-head">
        <span className="src-diag-icon" aria-hidden="true">
          <Activity size={17} />
        </span>
        <div>
          <h3 id="src-diag-title">
            {t("Playback diagnostics", "Диагностика воспроизведения")}
            {snap ? (
              <span className="src-live" role="status" aria-live="polite">
                {phaseLabel(snap.phase)}
              </span>
            ) : (
              <span className="src-soon">{t("appears during playback", "появится при воспроизведении")}</span>
            )}
          </h3>
          <p>
            {snap
              ? t(
                  "Live data from the current playback session. Metrics are stored locally in data/playback-metrics.json and are never sent anywhere else.",
                  "Живые данные текущей сессии воспроизведения. Метрики сохраняются локально в data/playback-metrics.json и никуда наружу не отправляются.",
                )
              : t(
                  "Provider, candidate, current level, buffer, bandwidth estimate and switch history will appear here during online playback. Metrics stay local in data/playback-metrics.json.",
                  "Провайдер, кандидат, текущий уровень, буфер, оценка скорости и история переключений появятся здесь во время онлайн-воспроизведения. Метрики остаются локально в data/playback-metrics.json.",
                )}
          </p>
        </div>
      </div>
      <dl className="src-diag-grid">
        {items.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {snap && (
        <p className="src-diag-foot">
          {isHls ? "hls.js" : snap.engine} · {phaseLabel(snap.phase)}
          {snap.startupMs != null ? ` · TTFF ${Math.round(snap.startupMs)} мс` : ""}
          {snap.ttfbMs != null ? ` · TTFB ${Math.round(snap.ttfbMs)} мс` : ""}
          {snap.fragsLoaded > 0 ? ` · ${snap.fragsLoaded} ${t("fragments", "фрагм.")}` : ""}
          {snap.recoveries > 0 ? ` · ${t("recoveries", "восстановлений")}: ${snap.recoveries}` : ""}
          {snap.failoverIndex > 0 ? ` · failover ×${snap.failoverIndex}` : ""}
          {snap.capping != null ? ` · cap ${snap.capping + 1}/${snap.levelCount}` : ""}
          {snap.stalledMs > 0 ? ` · stall ${snap.stalledMs} мс` : ""}
        </p>
      )}
      {snap?.notice && (
        <p className="src-diag-foot" role="status">
          {snap.notice}
        </p>
      )}
    </section>
  );
}

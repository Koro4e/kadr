// KADR · task-64 (F5): «Что посмотреть вечером» + «Случайный фильм».
// Полностью локальная логика на бэкенде (/api/mood/pick, /api/mood/random).
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Dices, LoaderCircle, RefreshCw, Sparkles, X } from "lucide-react";
import { api, displayTitle, type ApiTitle, type Lang } from "../data";
import { PosterArt } from "../Artwork";
import { resolveArtwork } from "../artworkUrls";

export type MoodKey = "лёгкое" | "серьёзное" | "страшное" | "смешное" | "романтика" | "научная фантастика";
export type CompanyKey = "один" | "вдвоём" | "семья";
export type DurationKey = 60 | 90 | 120 | 180;

export const MOODS: { key: MoodKey; ru: string; en: string; hint: string }[] = [
  { key: "лёгкое", ru: "Лёгкое", en: "Light", hint: "комедии, семейное, приключения" },
  { key: "серьёзное", ru: "Серьёзное", en: "Serious", hint: "драмы, историческое кино" },
  { key: "страшное", ru: "Страшное", en: "Scary", hint: "ужасы, триллеры, детективы" },
  { key: "смешное", ru: "Смешное", en: "Funny", hint: "комедии" },
  { key: "романтика", ru: "Романтика", en: "Romance", hint: "романтические истории" },
  { key: "научная фантастика", ru: "Фантастика", en: "Sci-Fi", hint: "фантастика и фэнтези" },
];

export const COMPANIES: { key: CompanyKey; ru: string; en: string }[] = [
  { key: "один", ru: "Один", en: "Alone" },
  { key: "вдвоём", ru: "Вдвоём", en: "Together" },
  { key: "семья", ru: "С семьёй", en: "Family" },
];

export const DURATIONS: { key: DurationKey; ru: string; en: string; ariaRu: string }[] = [
  { key: 60, ru: "до 60 мин", en: "≤ 60 min", ariaRu: "не дольше 60 минут" },
  { key: 90, ru: "до 90 мин", en: "≤ 90 min", ariaRu: "не дольше 90 минут" },
  { key: 120, ru: "до 120 мин", en: "≤ 120 min", ariaRu: "не дольше 2 часов" },
  { key: 180, ru: "до 180 мин", en: "≤ 180 min", ariaRu: "не дольше 3 часов" },
];

export type MoodCandidate = {
  title_id: string;
  reason: string;
  why: string;
  score: number;
  title: ApiTitle;
};

type PickResponse = {
  ok: boolean;
  candidates?: MoodCandidate[];
  items?: MoodCandidate[];
  total?: number;
  matched?: number;
  relaxed?: string[];
  message?: string | null;
};

type RandomResponse = {
  ok: boolean;
  title?: ApiTitle | null;
  title_id?: string | null;
  reset?: boolean;
  message?: string | null;
};

export type MoodDialogState = {
  open: boolean;
  /** Optional fixed starting point (e.g. from hero button). */
  initialMood?: MoodKey;
};

type TFunc = (en: string, ru: string) => string;

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Модалка «Что посмотреть вечером»: чипы настроения/компании/длительности → 3–5 кандидатов. */
export function MoodDialog({
  open,
  initialMood,
  onClose,
  onOpenTitle,
  t,
  lang,
}: {
  open: boolean;
  initialMood?: MoodKey;
  onClose: () => void;
  onOpenTitle: (title: ApiTitle) => void;
  t: TFunc;
  lang: Lang;
}) {
  const baseId = useId();
  const [mood, setMood] = useState<MoodKey | null>(initialMood ?? null);
  const [company, setCompany] = useState<CompanyKey>("один");
  const [duration, setDuration] = useState<DurationKey | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<PickResponse | null>(null);
  const [seen, setSeen] = useState<string[]>([]);
  const [round, setRound] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const requestSeq = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const ru = lang === "ru";

  // Open: remember the opener, reset session-level "exclude", move focus into dialog.
  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    setSeen([]);
    setResult(null);
    setError("");
    setRound(0);
    setMood(initialMood ?? null);
    requestAnimationFrame(() => {
      const first = dialogRef.current?.querySelector<HTMLElement>("[role='radiogroup'] [aria-checked='true'], [role='radiogroup'] [role='radio'], .mood-chip");
      (first || dialogRef.current)?.focus();
    });
    return () => {
      // Restore focus to the trigger after close.
      const opener = openerRef.current;
      if (opener && document.contains(opener)) requestAnimationFrame(() => opener.focus());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Lock body scroll while open.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  const runPick = useCallback(
    async (excludeIds: string[], mode: "replace" | "more") => {
      const seq = ++requestSeq.current;
      setLoading(true);
      setError("");
      try {
        const payload: Record<string, unknown> = { with_whom: company, include_watched: false };
        if (mood) payload.mood = mood;
        if (duration) payload.duration_max_min = duration;
        if (excludeIds.length > 0) payload.exclude = excludeIds;
        const res = await api<PickResponse>("/api/mood/pick", { method: "POST", body: JSON.stringify(payload) });
        if (seq !== requestSeq.current) return;
        const list = res.candidates ?? res.items ?? [];
        setResult({ ...res, candidates: list });
        setRound((r) => r + 1);
        if (mode === "replace") {
          setSeen(list.map((c) => c.title_id));
        } else {
          setSeen((prev) => [...prev, ...list.map((c) => c.title_id)]);
        }
        requestAnimationFrame(() => {
          // После ответа не оставляем фокус в BODY: «Подобрать» мог исчезнуть/
          // стать disabled. «Ещё вариант» — первая карточка, иначе заголовок результатов.
          const target =
            (mode === "more"
              ? resultsRef.current?.querySelector<HTMLElement>(".mood-cand-open")
              : null) ||
            resultsRef.current?.querySelector<HTMLElement>(".mood-cand-open, .mood-empty") ||
            resultsRef.current;
          target?.focus({ preventScroll: false });
          resultsRef.current?.scrollIntoView({ block: "nearest", behavior: "auto" });
        });
      } catch (e) {
        if (seq !== requestSeq.current) return;
        setError(e instanceof Error ? e.message : String(e));
        if (mode === "replace") setResult(null);
      } finally {
        if (seq === requestSeq.current) setLoading(false);
      }
    },
    [company, duration, mood],
  );

  const submits = () => {
    // New criteria round: fresh exclude list.
    void runPick([], "replace");
  };

  const more = () => {
    // «Ещё вариант»: просим другой набор, исключая уже показанные тайтлы.
    // Если бэкенд вернул тех же (в библиотеке мало подходящего), исключаем и их тоже для следующего круга.
    const excludeIds = seen.slice();
    if (excludeIds.length === 0 && result?.candidates) {
      excludeIds.push(...result.candidates.map((c) => c.title_id));
    }
    void runPick(excludeIds, "more");
  };

  // P1: глобальные Esc/Tab, пока диалог открыт. Обработчик на `document`
  // (capture) не зависит от того, где сейчас фокус (BODY после «Подобрать»,
  // результаты, поле ввода) — фон закрыт `inert` и недостижим Tab'ом.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const root = dialogRef.current;
      if (!root) return;
      const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (n) => n.offsetParent !== null && !n.hasAttribute("disabled"),
      );
      if (items.length === 0) {
        e.preventDefault();
        root.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inside = Boolean(active && root.contains(active));
      if (!inside) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    // Фон недоступен ни Tab'ом, ни скринридером: inert + aria-hidden на
    // прямых соседей оверлея (в приложении это корневой контейнер). Снимаем при закрытии.
    const layer = layerRef.current;
    const siblings: HTMLElement[] = [];
    if (layer?.parentElement) {
      for (const el of Array.from(layer.parentElement.children)) {
        if (el !== layer && el instanceof HTMLElement) {
          siblings.push(el);
          el.setAttribute("inert", "");
          el.setAttribute("aria-hidden", "true");
        }
      }
    }
    return () => {
      document.removeEventListener("keydown", onKey, true);
      for (const el of siblings) {
        el.removeAttribute("inert");
        el.removeAttribute("aria-hidden");
      }
    };
  }, [open]);
  if (!open) return null;

  const candidates = result?.candidates ?? [];
  const relaxed = result?.relaxed ?? [];
  const showResults = result != null && !loading;

  return (
    <div
      ref={layerRef}
      className="mood-layer"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="mood-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${baseId}-title`}
        aria-describedby={`${baseId}-sub`}
        tabIndex={-1}
        data-testid="mood-dialog"
      >
        <header className="mood-head mood-sticky-head">
          <div className="mood-head-copy">
            <span className="mood-kicker">{t("Evening at KADR", "Вечер в KADR")}</span>
            <h2 className="mood-title" id={`${baseId}-title`} ref={titleRef} tabIndex={-1}>
              {t("What to watch tonight", "Что посмотреть вечером")}
            </h2>
            <p className="mood-sub" id={`${baseId}-sub`}>
              {t(
                "Tell us the mood, the company and how much time you have. We pick 3–5 titles from your own library — no algorithms, just genres, runtime and rating.",
                "Расскажите о настроении, компании и сколько у вас времени. Мы выберем 3–5 тайтлов из вашей библиотеки — без алгоритмов, только жанры, длительность и рейтинг.",
              )}
            </p>
          </div>
          <button
            type="button"
            className="mood-close"
            aria-label={t("Close", "Закрыть")}
            onClick={onClose}
            data-testid="mood-close"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        <div className="mood-scroll" data-testid="mood-scroll">
        <form
          className="mood-form"
          onSubmit={(e) => {
            e.preventDefault();
            submits();
          }}
        >
          <fieldset className="mood-group">
            <legend className="mood-group-label">{t("Mood", "Настроение")}</legend>
            <div className="mood-chips" role="radiogroup" aria-label={t("Mood", "Настроение")}>
              {MOODS.map((m) => {
                const checked = mood === m.key;
                return (
                  <button
                    key={m.key}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    tabIndex={checked || (!mood && m.key === MOODS[0].key) ? 0 : -1}
                    className="mood-chip"
                    title={ru ? m.hint : m.en}
                    onClick={() => setMood(m.key)}
                    onKeyDown={(e) => {
                      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                      e.preventDefault();
                      const idx = MOODS.findIndex((x) => x.key === (mood ?? MOODS[0].key));
                      const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
                      const next = MOODS[(idx + step + MOODS.length) % MOODS.length];
                      setMood(next.key);
                      requestAnimationFrame(() => {
                        dialogRef.current?.querySelector<HTMLElement>(`[data-mood="${next.key}"]`)?.focus();
                      });
                    }}
                    data-mood={m.key}
                    data-testid={`mood-chip-${m.key}`}
                  >
                    {ru ? m.ru : m.en}
                  </button>
                );
              })}
            </div>
            <p className="mood-note">
              {mood
                ? t(
                    `“${MOODS.find((m) => m.key === mood)?.en}” means: ${MOODS.find((m) => m.key === mood)?.hint}. Not in the mood? Pick another chip.`,
                    `«${MOODS.find((m) => m.key === mood)?.ru}» — это ${MOODS.find((m) => m.key === mood)?.hint}. Можно выбрать другое настроение.`,
                  )
                : t("Pick a mood — or leave it empty and we’ll choose by company and time.", "Выберите настроение — или оставьте пустым: тогда подберём по компании и времени.")}
            </p>
          </fieldset>

          <fieldset className="mood-group">
            <legend className="mood-group-label">{t("Company", "Компания")}</legend>
            <div className="mood-chips" role="radiogroup" aria-label={t("Company", "Компания")}>
              {COMPANIES.map((c) => {
                const checked = company === c.key;
                return (
                  <button
                    key={c.key}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    tabIndex={checked ? 0 : -1}
                    className="mood-chip"
                    onClick={() => setCompany(c.key)}
                    onKeyDown={(e) => {
                      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                      e.preventDefault();
                      const idx = COMPANIES.findIndex((x) => x.key === company);
                      const next = COMPANIES[(idx + (e.key === "ArrowRight" ? 1 : -1) + COMPANIES.length) % COMPANIES.length];
                      setCompany(next.key);
                      requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLElement>(`[data-company="${next.key}"]`)?.focus());
                    }}
                    data-company={c.key}
                    data-testid={`mood-company-${c.key}`}
                  >
                    {ru ? c.ru : c.en}
                  </button>
                );
              })}
            </div>
            <p className="mood-note">
              {company === "вдвоём"
                ? t("Together: no horror, thrillers or action; we lean towards romance, drama and comedy.", "Вдвоём: без хоррора, триллеров и боевиков; делаем уклон в романтику, драму и комедию.")
                : company === "семья"
                  ? t("With family: only animation, family films and adventures — no horror, crime or action.", "С семьёй: только анимация, семейное кино и приключения — без хоррора, криминала и боевиков.")
                  : t("Alone: any genre that matches the mood.", "Один: любой жанр, который подходит под настроение.")}
            </p>
          </fieldset>

          <fieldset className="mood-group">
            <legend className="mood-group-label">{t("Time", "Время")}</legend>
            <div className="mood-chips" role="radiogroup" aria-label={t("Time", "Время")}>
              {DURATIONS.map((d) => {
                const checked = duration === d.key;
                return (
                  <button
                    key={d.key}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    tabIndex={checked || (!duration && d.key === DURATIONS[0].key) ? 0 : -1}
                    className="mood-chip"
                    aria-label={ru ? d.ariaRu : d.en}
                    onClick={() => setDuration(checked ? null : d.key)}
                    data-duration={d.key}
                    data-testid={`mood-duration-${d.key}`}
                  >
                    {ru ? d.ru : d.en}
                  </button>
                );
              })}
              <button
                type="button"
                className="mood-chip"
                aria-pressed={duration === null}
                onClick={() => setDuration(null)}
                data-testid="mood-duration-any"
              >
                {t("Any length", "Любая")}
              </button>
            </div>
            <p className="mood-note">
              {t(
                "Titles with no runtime info (e.g. some series) are never cut by time. Rating 6.5+ is preferred.",
                "Тайтлы без данных о длительности (например, сериалы) не отсекаются по времени. Рейтинг 6.5+ — в приоритете.",
              )}
            </p>
          </fieldset>

          <div className="mood-actions">
            <button type="submit" className="mood-btn is-primary" disabled={loading} data-testid="mood-submit">
              {loading ? (
                <LoaderCircle size={16} className="is-spin" aria-hidden="true" />
              ) : (
                <Sparkles size={16} aria-hidden="true" />
              )}
              {loading ? t("Picking…", "Подбираем…") : t("Pick for me", "Подобрать")}
            </button>
            {error && (
              <p className="mood-message" role="alert" style={{ margin: 0 }} data-testid="mood-error">
                {t("Could not pick: ", "Не удалось подобрать: ")}
                {error}
              </p>
            )}
          </div>
        </form>

        {showResults && (
          <div className="mood-results" ref={resultsRef} aria-live="polite" data-testid="mood-results" tabIndex={-1}>
            <div className="mood-results-head">
              <h3 className="mood-results-title">
                {candidates.length > 0 ? t("Your evening picks", "Ваш вечер") : t("Nothing fits — honestly", "Честно: ничего не подошло")}
              </h3>
              <span className="mood-results-meta" data-testid="mood-results-meta">
                {candidates.length > 0
                  ? t(`Round ${round} · ${candidates.length} of ${result?.matched ?? candidates.length} matches`, `Круг ${round} · ${candidates.length} из ${result?.matched ?? candidates.length} подходящих`)
                  : ""}
              </span>
            </div>
            {relaxed.length > 0 && (
              <p className="mood-message" role="status" data-testid="mood-relaxed">
                {result?.message ||
                  t(
                    `Few titles matched all filters — relaxed criteria: ${relaxed.join("; ")}.`,
                    `Под все фильтры подошло мало тайтлов — ослаблены критерии: ${relaxed.join("; ")}.`,
                  )}
              </p>
            )}
            {candidates.length === 0 ? (
              <div className="mood-empty" data-testid="mood-empty" tabIndex={-1}>
                {result?.message ||
                  t(
                    "There are no titles in the library to pick from yet. Add films or series — and try again.",
                    "В библиотеке пока нет тайтлов, из которых можно собрать вечер. Добавьте фильмы или сериалы — и попробуйте снова.",
                  )}
              </div>
            ) : (
              <ul className="mood-cands" aria-label={t("Picks for tonight", "Подборка на вечер")}>
                {candidates.map((c) => {
                  const art = resolveArtwork(c.title);
                  const titleText = displayTitle(c.title, lang);
                  return (
                    <li key={c.title_id} className="mood-cand" data-testid={`mood-cand-${c.title_id}`}>
                      <button
                        type="button"
                        className="mood-cand-open"
                        aria-label={t(`Open ${titleText}`, `Открыть «${titleText}»`)}
                        onClick={() => onOpenTitle(c.title)}
                        data-testid="mood-cand-open"
                      >
                        <span className="mood-cand-art" aria-hidden="true">
                          <PosterArt poster={art.backdrop || art.poster} title={titleText} year={c.title.year ? String(c.title.year) : ""} kind={c.title.kind} lang={lang} />
                        </span>
                        <span className="mood-cand-title">{titleText}</span>
                        <span className="mood-cand-reason" data-testid="mood-cand-reason">{c.reason}</span>
                        <span className="mood-cand-why">{c.why}</span>
                        <span className="mood-cand-more">{t("Open title →", "Открыть тайтл →")}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="mood-actions mood-sticky-foot" data-testid="mood-actions">
              <button
                type="button"
                className="mood-btn"
                disabled={loading}
                onClick={() => {
                  // Поменять соль: если seen пуст, повторный запрос всё равно даст новый круг.
                  if (seen.length === 0) void runPick([], "replace");
                  else more();
                }}
                data-testid="mood-more"
              >
                {loading ? <LoaderCircle size={16} className="is-spin" aria-hidden="true" /> : <RefreshCw size={16} aria-hidden="true" />}
                {t("Another round", "Ещё вариант")}
              </button>
              <button type="button" className="mood-btn" onClick={onClose} data-testid="mood-footer-close">
                {t("Close", "Закрыть")}
              </button>
            </div>
          </div>
        )}
        </div>
      </div>
    </div>
  );
}

type RandomPick = { id: string; title: ApiTitle; reset: boolean; message?: string | null };

const SESSION_KEY = "kadr.random.shown.v1";

function readShown(): string[] {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeShown(ids: string[]) {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(ids.slice(-200)));
  } catch {
    /* storage unavailable — in-memory only */
  }
}

/**
 * «Случайный фильм»: запрашивает /api/mood/random с историей показанных id
 * (в памяти + sessionStorage), исключая немедленный повтор; если библиотека
 * исчерпана, сервер вернёт reset:true и круг начнётся заново.
 */
export function RandomMovieButton({
  onOpenTitle,
  onRandom,
  t,
  lang,
  className,
  favoritesOnly = false,
  label,
}: {
  onOpenTitle: (title: ApiTitle) => void;
  /** Optional: observe each random pick (e.g. for tests or analytics). */
  onRandom?: (pick: RandomPick) => void;
  t: TFunc;
  lang: Lang;
  className?: string;
  favoritesOnly?: boolean;
  label?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [rolling, setRolling] = useState(false);
  const lastShown = useRef<string[]>(readShown());

  const roll = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setInfo("");
    try {
      const exclude = [...lastShown.current];
      const res = await api<RandomResponse>("/api/mood/random", {
        method: "POST",
        body: JSON.stringify({ exclude, favorites_only: favoritesOnly }),
      });
      if (!res.title || !res.title_id) {
        setInfo(res.message || t("Nothing to pick from yet — the library is empty.", "Пока не из чего выбирать — библиотека пуста."));
        return;
      }
      // Remember shown ids so the next roll (even after reload in this tab) avoids repeats.
      const next = res.reset ? [res.title_id] : [...lastShown.current.filter((id) => id !== res.title_id), res.title_id];
      lastShown.current = next;
      writeShown(next);
      // Короткая анимация «прокрутки» на 240 мс (уважает reduced-motion: тогда мгновенно).
      const reduced =
        typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (!reduced) {
        setRolling(true);
        await new Promise((resolve) => window.setTimeout(resolve, 240));
        setRolling(false);
      }
      setInfo(t(`Random pick: ${displayTitle(res.title, lang)} (${res.title.kind === "series" ? "series" : "film"})`, `Случайный выбор: «${displayTitle(res.title, lang)}» (${res.title.kind === "series" ? "сериал" : "фильм"})`));
      onRandom?.({ id: res.title_id, title: res.title, reset: Boolean(res.reset), message: res.message });
      onOpenTitle(res.title);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setRolling(false);
    }
  };

  return (
    <span className="mood-random-wrap" style={{ display: "inline-flex", flexDirection: "column", gap: 4 }}>
      <button
        type="button"
        className={className || "mood-btn"}
        onClick={() => void roll()}
        disabled={busy}
        aria-busy={busy || undefined}
        data-testid={favoritesOnly ? "random-movie-favorites" : "random-movie"}
      >
        {busy && rolling ? (
          <LoaderCircle size={16} className="is-spin" aria-hidden="true" />
        ) : (
          <Dices size={16} aria-hidden="true" />
        )}
        {label || (busy ? t("Rolling…", "Крутим барабан…") : t("Random movie", "Случайный фильм"))}
      </button>
      {info && (
        <span role="status" aria-live="polite" style={{ fontSize: 12, color: "var(--muted)" }} data-testid="random-info">
          {info}
        </span>
      )}
      {error && (
        <span role="alert" style={{ fontSize: 12, color: "#ffb3a8" }} data-testid="random-error">
          {t("Could not roll: ", "Не удалось выбрать: ")}
          {error}
        </span>
      )}
    </span>
  );
}

/** CTA-блок на Главной: открывает модалку вечера + отдельная кнопка «Случайный фильм». */
export function MoodLauncher({
  onOpenMood,
  onOpenTitle,
  t,
  lang,
  favoritesOnly = false,
}: {
  onOpenMood: () => void;
  onOpenTitle: (title: ApiTitle) => void;
  t: TFunc;
  lang: Lang;
  favoritesOnly?: boolean;
}) {
  return (
    <section className="mood-launch" aria-labelledby="mood-launch-title" data-testid="mood-launcher">
      <div className="mood-launch-copy">
        <span className="mood-launch-kicker">{t("Evening at KADR", "Вечер в KADR")}</span>
        <h2 className="mood-launch-title" id="mood-launch-title">
          {t("What to watch tonight?", "Что посмотреть вечером?")}
        </h2>
        <p className="mood-launch-note">
          {t(
            "Mood, company and time — 3–5 picks from your library with a reason for each.",
            "Настроение, компания и время — 3–5 вариантов из вашей библиотеки с объяснением, почему подходит.",
          )}
        </p>
      </div>
      <div className="mood-launch-actions">
        <button type="button" className="mood-btn is-primary" onClick={onOpenMood} aria-haspopup="dialog" data-testid="mood-open">
          <Sparkles size={16} aria-hidden="true" />
          {t("Pick for the evening", "Что посмотреть вечером")}
        </button>
        <RandomMovieButton onOpenTitle={onOpenTitle} t={t} lang={lang} favoritesOnly={favoritesOnly} />
      </div>
    </section>
  );
}

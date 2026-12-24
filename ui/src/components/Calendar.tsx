// task-65 (F6): «Расписание» — release calendar of tracked series + local
// reminders while KADR is open. All date logic compares plain YYYY-MM-DD
// calendar days in the user's local timezone (today = local midnight), no UTC.
import { useEffect, useMemo, useRef } from "react";

export type CalendarGroupKey = "today" | "tomorrow" | "this_week" | "later";
export const CALENDAR_GROUP_ORDER: CalendarGroupKey[] = ["today", "tomorrow", "this_week", "later"];

export type CalendarItem = {
  title_id: string;
  title: { ru?: string | null; en?: string | null };
  original_title?: string | null;
  year?: number | null;
  kind: string;
  poster?: string | null;
  backdrop?: string | null;
  priority?: number;
  tracked_by?: string;
  air_date: string;
  release_group?: string | null;
  season: number;
  episode: number;
  episode_name?: string | null;
  air_date_iso?: string | null;
  runtime_minutes?: number | null;
  still?: string | null;
  overview?: string | null;
  status?: string | null;
  on_the_air?: boolean;
};

export type CalendarPayload = {
  ok?: boolean;
  available?: boolean;
  reason?: string | null;
  today?: string;
  from?: string;
  to?: string;
  items?: CalendarItem[];
  total?: number;
  error?: string;
};

export type AiringInfo = {
  has_new_episode?: boolean;
  next_episode?: {
    season: number;
    episode: number;
    name?: string | null;
    air_date: string;
    air_date_iso?: string | null;
  } | null;
  status?: string | null;
  on_the_air?: boolean;
  is_favorite?: boolean;
  is_started?: boolean;
  tracked?: boolean;
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Local calendar day as YYYY-MM-DD (never UTC — Berlin 00:30 is still "today" locally). */
export function localDay(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Whole calendar days between two YYYY-MM-DD strings, parsed as local midnights. */
export function dayDiff(from: string, to: string): number | null {
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(from);
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(to);
  if (!a || !b) return null;
  const da = new Date(Number(a[1]), Number(a[2]) - 1, Number(a[3]));
  const db = new Date(Number(b[1]), Number(b[2]) - 1, Number(b[3]));
  return Math.round((db.getTime() - da.getTime()) / 86_400_000);
}

/** today / tomorrow / this week (2..7 days) / later (>7) — mirrors sc_core::ReleaseGroup. */
export function groupOf(today: string, date: string): CalendarGroupKey {
  const d = dayDiff(today, date);
  if (d === null) return "later";
  if (d <= 0) return "today";
  if (d === 1) return "tomorrow";
  if (d <= 7) return "this_week";
  return "later";
}

export function epCode(season: number, episode: number): string {
  return `S${pad2(season)}E${pad2(episode)}`;
}

const MONTHS_RU = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS_RU = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** «22 декабря, пн» (ru) / «Mon, 22 Dec» (en). Pure string date parts → local Date. */
export function formatAirDate(date: string, ru: boolean, today?: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return date;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const base = ru
    ? `${d.getDate()} ${MONTHS_RU[d.getMonth()]}`
    : `${d.getDate()} ${MONTHS_EN[d.getMonth()]}`;
  let suffix = "";
  if (today) {
    const diff = dayDiff(today, date);
    if (diff === 0) suffix = ru ? " · сегодня" : " · today";
    else if (diff === 1) suffix = ru ? " · завтра" : " · tomorrow";
  }
  return ru
    ? `${base}${suffix}, ${WEEKDAYS_RU[d.getDay()]}`
    : `${WEEKDAYS_EN[d.getDay()]}, ${base}${suffix}`;
}

export function titleLabel(item: Pick<CalendarItem, "title">, ru: boolean, fallback = ""): string {
  return (ru ? item.title?.ru || item.title?.en : item.title?.en || item.title?.ru) || fallback;
}

/** Stable identity of one airing for local "already reminded" bookkeeping. */
export function episodeKey(titleId: string, season: number, episode: number, airDate: string, titleKey: string): string {
  return `${titleKey}|${titleId}|s${season}e${episode}|${airDate}`;
}

const REMIND_KEY = "kadr.calendar.reminded.v1";
const REMIND_OFF_KEY = "kadr.calendar.reminded.off.v1";

function readKeys(key: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}
function writeKeys(key: string, set: Set<string>) {
  try {
    window.localStorage.setItem(key, JSON.stringify(Array.from(set).slice(-400)));
  } catch {}
}

/** Reminder due for a calendar item: enabled, airs today, tracked (favorite/started/watchlist), not yet shown. */
export function dueForReminder(item: CalendarItem, today: string, enabled: boolean, reminded: Set<string>, titleKey: string): string | null {
  if (!enabled) return null;
  if ((item.priority ?? 9) > 1) return null;
  if ((item.release_group || groupOf(today, item.air_date)) !== "today") return null;
  if (item.air_date !== today) return null;
  const key = episodeKey(item.title_id, item.season, item.episode, item.air_date, titleKey);
  return reminded.has(key) ? null : key;
}

export function CalendarNote({ airing, t, today, ru }: { airing: AiringInfo | null | undefined; t: (a: string, b: string) => string; today: string; /** task-86: язык даты в бейдже — русский UI показывает русскую дату и «сегодня/завтра». */ ru: boolean }) {
  if (!airing) return null;
  if (airing.has_new_episode && airing.next_episode) {
    const next = airing.next_episode;
    const day = next.air_date.slice(0, 10);
    // Бейдж «Новая серия» — только у отслеживаемых (избранное / начатые / «Смотреть позже»);
    // у остальных сериалов библиотеки на деталке просто дата следующего эпизода.
    const tracked = airing.tracked === true || airing.is_favorite === true || airing.is_started === true;
    return (
      <div className={"cal-note cal-note-detail" + (tracked ? " is-tracked" : " is-untracked")} data-testid="airing-note" data-tracked={tracked ? "1" : "0"} data-episode={`${epCode(next.season, next.episode)}@${day}`}>
        {tracked && <span className="cal-badge cal-badge-new">{t("New episode", "Новая серия")}</span>}
        <span className="cal-note-when">
          {t(`Next: ${epCode(next.season, next.episode)} — `, `Следующая: ${epCode(next.season, next.episode)} — `)}
          <time dateTime={day}>{formatAirDate(day, ru, today)}</time>
          {tracked ? ` · ${t("in schedule", "в расписании")}` : ""}
        </span>
      </div>
    );
  }
  return null;
}

export function CalendarSection({
  items,
  today,
  ru,
  loading,
  available,
  reason,
  reminders,
  onOpen,
  onRemind,
  onDayChange,
  onRefresh,
}: {
  items: CalendarItem[];
  today: string;
  ru: boolean;
  loading: boolean;
  available: boolean;
  /** Причина недоступности (missing_credential и т.п.) — уже отражена через available в тексте пустого состояния. */
  reason?: string | null;
  reminders: boolean;
  onOpen: (item: CalendarItem) => void;
  onRemind?: (on: boolean) => void;
  onDayChange?: (day: string) => void;
  /** Перечитать расписание (и при необходимости запросить у провайдера свежие даты). */
  onRefresh?: () => void;
}) {
  const titles = ru ? {
    kicker: "Новые серии", title: "Расписание", lead: "Премьеры сериалов из вашей библиотеки. Даты — по вашему локальному календарю.",
  } : {
    kicker: "New episodes", title: "Schedule", lead: "Series premieres from your library. Dates follow your local calendar.",
  };
  const groups = useMemo(() => {
    const map: Record<CalendarGroupKey, CalendarItem[]> = { today: [], tomorrow: [], this_week: [], later: [] };
    for (const item of items) {
      const g = groupOf(today, item.air_date) || (item.release_group as CalendarGroupKey) || "later";
      (map[g] || map.later).push(item);
    }
    for (const key of CALENDAR_GROUP_ORDER) {
      map[key].sort((a, b) => a.air_date.localeCompare(b.air_date) || (a.priority ?? 9) - (b.priority ?? 9));
    }
    return map;
  }, [items, today]);
  const labels: Record<CalendarGroupKey, [string, string]> = {
    today: ["Today", "Сегодня"],
    tomorrow: ["Tomorrow", "Завтра"],
    this_week: ["This week", "На этой неделе"],
    later: ["Later", "Позже"],
  };
  const hasAny = CALENDAR_GROUP_ORDER.some((k) => groups[k].length > 0);
  return (
    <section className="cal" aria-labelledby="cal-title" data-testid="calendar-section" data-calendar-today={today}>
      <header className="cal-head">
        <div>
          <span className="cal-kicker">{titles.kicker}</span>
          <h2 className="cal-title" id="cal-title">{titles.title}</h2>
          <p className="cal-lead">{titles.lead}</p>
        </div>
        <div className="cal-head-side">
          {onRemind && (
            <button
              type="button"
              className={"cal-remind-toggle" + (reminders ? " is-on" : "")}
              role="switch"
              aria-checked={reminders}
              data-testid="calendar-reminders-toggle"
              onClick={() => onRemind(!reminders)}
              title={ru ? "Напоминания работают, только пока KADR открыт" : "Reminders only work while KADR is open"}
            >
              <span className="cal-remind-dot" aria-hidden="true" />
              {reminders ? (ru ? "Напоминания включены" : "Reminders on") : (ru ? "Напоминать о сериях" : "Remind me")}
            </button>
          )}
          {onRefresh && (
            <button type="button" className="cal-remind-toggle" data-testid="calendar-refresh" onClick={onRefresh} disabled={loading} aria-busy={loading || undefined}>
              {loading ? (ru ? "Обновляем…" : "Refreshing…") : ru ? "Обновить" : "Refresh"}
            </button>
          )}
          {onDayChange && (
            <label className="cal-date-pick">
              <span>{ru ? "Дата" : "Date"}</span>
              <input type="date" value={today} onChange={(e) => { if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) onDayChange(e.target.value); }} aria-label={ru ? "Локальная дата для расписания" : "Local date for the schedule"} />
            </label>
          )}
        </div>
      </header>

      {loading && !hasAny ? (
        <div className="cal-skel" aria-busy="true" aria-label={ru ? "Загружаем расписание" : "Loading schedule"}>
          <span /><span /><span />
        </div>
      ) : !hasAny ? (
        <div className="cal-empty" data-testid="calendar-empty">
          <div className="cal-empty-mark" aria-hidden="true">◷</div>
          <div>
            <h3>{ru ? "Новых серий на этой неделе нет" : "No new episodes this week"}</h3>
            <p>
              {!available
                ? ru
                  ? reason === "invalid_credential"
                    ? "Ключ TMDB не принят — даты новых серий сейчас неизвестны. Уже известные даты из вашей библиотеки останутся здесь."
                    : "Расписание берётся из TMDB — без ключа даты новых серий неизвестны. Уже известные даты из вашей библиотеки останутся здесь."
                  : reason === "invalid_credential"
                    ? "The TMDB key was rejected — new air dates are unknown right now. Any dates already in your library still show up here."
                    : "The schedule comes from TMDB — without a key, new air dates are unknown. Any dates already in your library still show up here."
                : ru
                  ? "Когда у отслеживаемых сериалов появятся новые даты, они появятся здесь."
                  : "When tracked series get new air dates, they will show up here."}
            </p>
          </div>
        </div>
      ) : (
        <div className="cal-groups">
          {CALENDAR_GROUP_ORDER.map((key) => {
            const list = groups[key];
            if (!list.length) return null;
            return (
              <section key={key} className={"cal-group cal-group-" + key} aria-label={labels[key][ru ? 1 : 0]} data-group={key}>
                <header className="cal-group-head">
                  <h3>{labels[key][ru ? 1 : 0]}</h3>
                  <span className="cal-group-count">{list.length}</span>
                </header>
                <ul className="cal-list">
                  {list.map((item) => {
                    const name = titleLabel(item, ru, item.title_id);
                    const code = epCode(item.season, item.episode);
                    return (
                      <li key={`${item.title_id}:${code}:${item.air_date}`}>
                        <button type="button" className="cal-card" data-testid="calendar-card" data-title-id={item.title_id} data-date={item.air_date} onClick={() => onOpen(item)} aria-label={`${name} — ${code} — ${item.air_date}`}>
                          <span className="cal-poster">
                            {item.poster ? (
                              <img src={item.poster} alt="" loading="lazy" decoding="async" draggable={false} onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }} />
                            ) : null}
                            <span className="cal-poster-fallback" aria-hidden="true">{name.slice(0, 2).toUpperCase()}</span>
                          </span>
                          <span className="cal-body">
                            <span className="cal-name">{name}</span>
                            <span className="cal-ep">
                              <span className="cal-ep-code">{code}</span>
                              {item.episode_name ? <span className="cal-ep-name">{item.episode_name}</span> : null}
                            </span>
                            <span className="cal-foot">
                              <span className="cal-date">{formatAirDate(item.air_date, ru, today)}</span>
                              {item.priority === 0 ? <span className="cal-tag cal-tag-tracked">{ru ? "Вы следите" : "Tracked"}</span> : null}
                              {typeof item.runtime_minutes === "number" && item.runtime_minutes > 0 ? <span className="cal-runtime">{item.runtime_minutes} {ru ? "мин" : "min"}</span> : null}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}
      <p className="cal-disclaimer">
        {ru
          ? "Напоминания локальные: они срабатывают, пока KADR открыт в этом браузере. Новую серию без локального файла KADR не воспроизводит — откройте карточку, чтобы узнать, где её смотреть."
          : "Reminders are local: they fire only while KADR is open in this browser. KADR can't play an episode that has no local file yet — open the card to see where to watch it."}
      </p>
    </section>
  );
}

/** While KADR is open: once per local day, for tracked episodes airing today, when reminders are enabled. */
export function useCalendarReminders({
  enabled,
  today,
  items,
  loading,
  titleKey,
  onDue,
}: {
  enabled: boolean;
  today: string;
  items: CalendarItem[];
  loading: boolean;
  titleKey: string;
  onDue: (item: CalendarItem) => void;
}) {
  const remindedRef = useRef<Set<string>>(new Set());
  const onDueRef = useRef(onDue);
  onDueRef.current = onDue;
  useEffect(() => {
    if (!enabled) {
      // Turning reminders off never fires anything; keys shown while enabled stay remembered.
      return;
    }
    if (loading) return;
    if (!remindedRef.current.size) remindedRef.current = readKeys(REMIND_KEY);
    const offKeys = readKeys(REMIND_OFF_KEY);
    const dueList = items.filter((item) => {
      if ((item.priority ?? 9) > 1) return false;
      if (item.air_date !== today) return false;
      const key = episodeKey(item.title_id, item.season, item.episode, item.air_date, titleKey);
      return !remindedRef.current!.has(key) && !offKeys.has(key);
    });
    if (!dueList.length) return;
    dueList.sort((a, b) => (a.priority ?? 9) - (b.priority ?? 9) || a.title_id.localeCompare(b.title_id));
    for (const item of dueList) {
      const key = episodeKey(item.title_id, item.season, item.episode, item.air_date, titleKey);
      remindedRef.current!.add(key);
    }
    writeKeys(REMIND_KEY, remindedRef.current);
    onDueRef.current(dueList[0]);
  }, [enabled, today, items, loading, titleKey]);
}

export type ReminderToast = { key: string; text: string; item: CalendarItem };

export function CalendarToast({ toast, onOpen, onDismiss, ru }: { toast: ReminderToast; onOpen: () => void; onDismiss: () => void; ru: boolean }) {
  return (
    <div className="cal-toast" role="status" aria-live="polite" aria-atomic="true" data-testid="calendar-toast">
      <span className="cal-toast-bell" aria-hidden="true">◷</span>
      <div className="cal-toast-body">
        <strong>{ru ? "Сегодня новая серия" : "New episode today"}</strong>
        <span>{toast.text}</span>
      </div>
      <button type="button" className="cal-toast-open" onClick={onOpen}>{ru ? "Открыть" : "Open"}</button>
      <button type="button" className="cal-toast-close" onClick={onDismiss} aria-label={ru ? "Скрыть напоминание" : "Dismiss reminder"}>×</button>
    </div>
  );
}

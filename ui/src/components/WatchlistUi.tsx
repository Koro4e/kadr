/* KADR · F1 (task-60): visible controls for «Смотреть позже» and personal
 * «Смотрел / Оценка 1–10». Purely presentational: state + API calls live in
 * App.tsx (see ./Watchlist.tsx for the wire helpers), so these components can
 * be rendered anywhere (detail page, context menu, shelf). */

import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Bookmark, BookmarkCheck, Check, Star } from "lucide-react";
import type { PersonalRating } from "./Watchlist";

/** «1–10» scale: 10 compact star buttons, roving tabindex, arrows/Home/End move
 *  and immediately rate (the selection follows focus), Enter/Space also sets,
 *  «Сбросить» clears (rating: null). aria-pressed marks the chosen star.
 *  Buttons deliberately stay enabled while a request is in flight: App.tsx
 *  serializes PUTs per title and sends the latest desired state, so rapid
 *  clicks / held arrow keys never drop a rating. */
export function PersonalRatingControl(props: {
  t: (en: string, ru: string) => string;
  rating: number | null;
  /** TMDB score shown nearby for context — never mixed with the personal one. */
  tmdbRating: number | null;
  busy?: boolean;
  onRate: (value: number | null) => void;
}) {
  const { t, rating, tmdbRating } = props;
  const current = rating != null && rating >= 1 && rating <= 10 ? rating : null;
  const activeIndex = current != null ? current - 1 : 0;
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);

  const pick = (value: number) => {
    // Clicking the already chosen star again clears the score (toggle).
    props.onRate(current === value ? null : value);
  };
  const move = (index: number) => {
    const clamped = Math.max(0, Math.min(9, index));
    buttons.current[clamped]?.focus();
    props.onRate(clamped + 1);
    // Keep roving keyboard focus on the chosen star: a state refresh may remount
    // the detail view, so re-assert focus for a couple of frames after the PUT.
    const btn = buttons.current[clamped];
    if (btn) {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body || !btn.isConnected) {
          buttons.current[clamped]?.focus();
        }
      });
    }
  };
  const onKey = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      move(index + 1);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      move(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      move(0);
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      move(9);
    } else if (event.key === "Escape") {
      // Esc only leaves the scale (keeps the current score); the page stays open.
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.blur();
    }
  };

  return (
    <div className="wl-rating-control">
      <div className="wl-stars" role="group" aria-label={t("Your score, 1 to 10", "Ваша оценка от 1 до 10")}>
        {Array.from({ length: 10 }, (_, i) => {
          const value = i + 1;
          const on = current != null && value <= current;
          return (
            <button
              key={value}
              ref={(node) => {
                buttons.current[i] = node;
              }}
              type="button"
              className={"wl-star" + (on ? " is-on" : "") + (current === value ? " is-chosen" : "")}
              aria-label={t(`Rate ${value} out of 10`, `Оценить на ${value} из 10`)}
              aria-pressed={current === value}
              tabIndex={i === activeIndex ? 0 : -1}
              onClick={() => pick(value)}
              onKeyDown={(event) => onKey(event, i)}
            >
              <Star size={20} aria-hidden="true" fill={on ? "currentColor" : "none"} strokeWidth={on ? 0 : 1.6} />
            </button>
          );
        })}
      </div>
      <div className="wl-rating-readout">
        {current != null ? (
          <>
            <span className="wl-rating-value" data-testid="personal-score">
              {current}/10
            </span>
            <button
              type="button"
              className="wl-link"
              onClick={() => props.onRate(null)}
              title={t("Clear your score", "Сбросить вашу оценку")}
            >
              {t("Clear", "Сбросить")}
            </button>
          </>
        ) : (
          <span className="wl-rating-hint">
            {props.busy ? t("Saving…", "Сохраняем…") : t("Not rated yet — pick a star, 1 to 10", "Оценки пока нет — выберите звезду от 1 до 10")}
          </span>
        )}
        {tmdbRating != null && (
          <span className="wl-tmdb-note" title={t("TMDB users' average, not your score", "Средняя оценка пользователей TMDB, не ваша")}>
            TMDB <b>{tmdbRating.toFixed(1)}</b>
          </span>
        )}
      </div>
      <span className="sr-only" aria-live="polite">
        {current != null ? t(`Your score: ${current} out of 10`, `Ваша оценка: ${current} из 10`) : ""}
      </span>
    </div>
  );
}

/** «Смотрел(а)» toggle + stars. On the detail page this is a single block
 *  «Ваша оценка» sitting next to (but visually separate from) the TMDB score. */
export function PersonalRatingBlock(props: {
  t: (en: string, ru: string) => string;
  titleId: string | null | undefined;
  personal: PersonalRating | null;
  tmdbRating: number | null;
  busy?: boolean;
  /** Last error text for aria-live (empty = none). */
  error?: string;
  onWatched: (watched: boolean) => void;
  onRate: (value: number | null) => void;
}) {
  const { t, titleId, personal, tmdbRating, busy, error } = props;
  if (!titleId) return null;
  const watched = Boolean(personal?.watched);
  const rating = personal?.rating ?? null;
  return (
    <section className="wl-block" aria-labelledby="wl-block-title" data-title-id={titleId}>
      <div className="wl-block-head">
        <div>
          <span className="wl-kicker">{t("Personal collection", "Личная коллекция")}</span>
          <h2 className="wl-block-title" id="wl-block-title">
            {t("Your rating", "Ваша оценка")}
          </h2>
        </div>
        <span className="wl-private" title={t("Stored only on this computer", "Хранится только на этом компьютере")}>
          {t("Only on this device", "Только на этом устройстве")}
        </span>
      </div>
      <div className="wl-block-row">
        <button
          type="button"
          id="wlWatched"
          className={"wl-watched-toggle" + (watched ? " is-on" : "")}
          aria-pressed={watched}
          disabled={busy}
          onClick={() => props.onWatched(!watched)}
        >
          <span className="wl-watched-check" aria-hidden="true">
            {watched ? <Check size={15} strokeWidth={2.6} /> : null}
          </span>
          <span>{watched ? t("Watched", "Смотрел(а)") : t("Mark as watched", "Смотрел(а)")}</span>
        </button>
        <PersonalRatingControl t={t} rating={rating} tmdbRating={tmdbRating} busy={busy} onRate={props.onRate} />
      </div>
      <span className="wl-status" role="status" aria-live="polite">
        {error ? error : ""}
      </span>
    </section>
  );
}

/** Detail-page bookmark: separate from «В мой список» (favorites). */
export function WatchlistToggle(props: {
  t: (en: string, ru: string) => string;
  inList: boolean;
  busy?: boolean;
  error?: string;
  onToggle: () => void;
}) {
  const { t, inList } = props;
  return (
    <span className="wl-toggle-wrap">
      <button
        type="button"
        id="detailWatchlist"
        className={"btn btn-ghost btn-lg wl-toggle" + (inList ? " is-on" : "")}
        data-row={1}
        aria-pressed={inList}
        onClick={props.onToggle}
        title={t("A separate list for what you plan to watch", "Отдельный список «на потом» — не избранное")}
      >
        {inList ? <BookmarkCheck size={17} aria-hidden="true" /> : <Bookmark size={17} aria-hidden="true" />}
        <span>{t("Watch later", "Смотреть позже")}</span>
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {props.error ? props.error : inList ? t("Added to Watch later", "Добавлено в «Смотреть позже»") : ""}
      </span>
    </span>
  );
}

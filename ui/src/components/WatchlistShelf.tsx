/* KADR · F1 (task-60): «Моё → Смотреть позже» shelf.
 *
 * Cards are the catalog's own titles (catalog card data comes from App), shown
 * with the TMDB score + year, the user's own verdict (if any) as separate
 * chips, an IMDb link when external_ids.imdb exists, and an explicit remove
 * button (removing never touches favorites or ratings). */

import { Bookmark, Check, ExternalLink, Star, X } from "lucide-react";
import type { Lang } from "../data";
import type { RailCard } from "../model";
import { PosterArt } from "../Artwork";
import type { PersonalRating } from "./Watchlist";

export type WatchShelfItem = {
  titleId: string;
  addedAt: string;
  /** Null when the title is no longer in the catalog (soft orphan): the row is
   *  still listed so the user can remove it or restore it via backup. */
  card: RailCard | null;
  /** `external_ids.imdb`, e.g. "tt1375666" (only when well-formed). */
  imdbId: string | null;
  addedLabel: string;
  personal: PersonalRating | null;
};

type Props = {
  t: (en: string, ru: string) => string;
  lang: Lang;
  ru: boolean;
  items: WatchShelfItem[];
  /** Id currently being removed (its button is disabled while the request runs). */
  removingId?: string | null;
  error?: string;
  onOpen: (card: RailCard) => void;
  onRemove: (titleId: string) => void;
  onBrowse: () => void;
};

export function WatchlistShelf({ t, lang, ru, items, removingId, error, onOpen, onRemove, onBrowse }: Props) {
  if (items.length === 0) {
    return (
      <div className="empty-panel wl-empty" data-testid="watchlist-empty">
        <h2>{t("Nothing saved for later yet", "В «Смотреть позже» пока пусто")}</h2>
        <p>
          {t(
            "Open any title and press “Watch later” to keep it here. This list is separate from Favorites.",
            "Откройте любой тайтл и нажмите «Смотреть позже», чтобы отложить его сюда. Этот список отдельный от «Избранного».",
          )}
        </p>
        <button type="button" className="btn btn-primary btn-lg" onClick={onBrowse}>
          <Bookmark size={17} aria-hidden="true" />
          {t("Browse films", "Перейти к фильмам")}
        </button>
      </div>
    );
  }

  return (
    <div className="wl-shelf">
      <div className="wl-shelf-head">
        <p className="wl-shelf-lead">
          {t(
            "What you plan to watch — newest first. Your score and the TMDB rating are shown separately.",
            "Что вы хотите посмотреть — сначала недавно добавленные. Ваша оценка и рейтинг TMDB показаны отдельно.",
          )}
        </p>
        <span className="wl-shelf-count" aria-live="polite">
          {items.length} {items.length === 1 ? t("title", "тайтл") : items.length >= 2 && items.length <= 4 ? t("titles", "тайтла") : t("titles", "тайтлов")}
        </span>
      </div>
      {error ? (
        <p className="wl-shelf-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="browse-grid wl-grid" role="list" aria-label={t("Watch later", "Смотреть позже")}>
        {items.map((item, index) => {
          const { card, personal, titleId } = item;
          const removing = removingId === titleId;
          const row = 2 + Math.floor(index / 6);
          const titleText = card?.title || titleId;
          const personalScore =
            personal?.rating != null && personal.rating >= 1 && personal.rating <= 10 ? personal.rating : null;
          const watched = Boolean(personal?.watched);
          if (!card) {
            return (
              <article key={titleId} role="listitem" className="wl-card is-orphan" data-title-id={titleId}>
                <div className="wl-card-art wl-card-art-empty" aria-hidden="true">
                  <Bookmark size={22} />
                </div>
                <div className="wl-card-info">
                  <b className="wl-card-title">{titleId}</b>
                  <span className="wl-card-meta">
                    {t("No longer in the catalog", "Больше нет в каталоге")}
                  </span>
                </div>
                <div className="wl-card-foot">
                  <span className="wl-card-spacer" />
                  <button
                    type="button"
                    className="wl-card-remove"
                    disabled={removing}
                    aria-label={t(`Remove “${titleId}” from Watch later`, `Убрать «${titleId}» из «Смотреть позже»`)}
                    onClick={() => onRemove(titleId)}
                  >
                    <X size={15} aria-hidden="true" />
                    <span>{t("Remove", "Убрать")}</span>
                  </button>
                </div>
              </article>
            );
          }
          return (
            <article key={titleId} role="listitem" className="wl-card" data-title-id={titleId}>
              <button
                type="button"
                className="wl-card-open"
                data-row={row}
                aria-label={t(`Open ${titleText}`, `Открыть «${titleText}»`)}
                onClick={() => onOpen(card)}
              >
                <span className="wl-card-art">
                  <PosterArt poster={card.poster} title={card.title} year={card.year} kind={card.kind} lang={lang} />
                </span>
                <span className="wl-card-info">
                  <b className="wl-card-title">{card.title}</b>
                  <span className="wl-card-meta">
                    {card.year ? <span>{card.year}</span> : null}
                    {card.rating != null ? (
                      <span className="wl-tmdb-badge" title={t("TMDB average score", "Средний рейтинг TMDB")}>
                        <span className="wl-tmdb-word">TMDB</span> <b>{card.rating.toFixed(1)}</b>
                      </span>
                    ) : null}
                    {card.genres[0] ? <span className="wl-card-genre">{card.genres[0]}</span> : null}
                  </span>
                </span>
              </button>
              <div className="wl-card-foot">
                {personalScore != null ? (
                  <span className="wl-chip wl-chip-score" title={t("Your score", "Ваша оценка")}>
                    <Star size={12} aria-hidden="true" fill="currentColor" strokeWidth={0} />
                    <span>
                      {ru ? "Ваша" : "Yours"} {personalScore}/10
                    </span>
                  </span>
                ) : null}
                {watched ? (
                  <span className="wl-chip wl-chip-watched" title={t("Marked as watched", "Отмечено как просмотренное")}>
                    <Check size={12} strokeWidth={2.6} aria-hidden="true" />
                    <span>{t("Watched", "Смотрел(а)")}</span>
                  </span>
                ) : null}
                {personalScore == null && !watched ? (
                  <span className="wl-card-added">
                    {t("Added", "Добавлено")} {item.addedLabel || "—"}
                  </span>
                ) : null}
                <span className="wl-card-spacer" />
                {item.imdbId ? (
                  <a
                    className="wl-imdb"
                    href={`https://www.imdb.com/title/${item.imdbId}/`}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={t(`Open ${titleText} on IMDb`, `Открыть «${titleText}» на IMDb`)}
                    title={t("Open on IMDb", "Открыть на IMDb")}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <span>IMDb</span>
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                ) : null}
                <button
                  type="button"
                  className="wl-card-remove"
                  disabled={removing}
                  aria-label={t(`Remove “${titleText}” from Watch later`, `Убрать «${titleText}» из «Смотреть позже»`)}
                  title={t("Remove from Watch later", "Убрать из «Смотреть позже»")}
                  aria-busy={removing || undefined}
                  onClick={(event) => {
                    event.stopPropagation();
                    onRemove(titleId);
                  }}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}

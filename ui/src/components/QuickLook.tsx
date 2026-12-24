import { useEffect, useRef } from "react";
import { CalendarDays, Clapperboard, ExternalLink, Layers, Star, X } from "lucide-react";
import type { ApiTitle, Lang } from "../data";
import { displayTitle, formatRuntime, formatSeasons, pick } from "../data";
import { resolveArtwork } from "../artworkUrls";
import { HeroBackdrop, PosterArt } from "../Artwork";
import { TmdbCredit } from "./Bits";

type QuickLookProps = {
  item: ApiTitle | null;
  onClose: () => void;
  lang: Lang;
};

const tmdbLink = (item: ApiTitle): string | null => {
  const match = /^tmdb:(movie|tv):(\d+)$/.exec(item.id);
  if (!match) return null;
  const [, kind, id] = match;
  return `https://www.themoviedb.org/${kind}/${id}`;
};

export function QuickLook({ item, onClose, lang }: QuickLookProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const ru = lang === "ru";

  useEffect(() => {
    if (!item) return;
    restoreRef.current = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => closeRef.current?.focus());
    return () => {
      cancelAnimationFrame(frame);
      const target = restoreRef.current;
      requestAnimationFrame(() => {
        if (target && target.isConnected) target.focus({ preventScroll: true });
      });
    };
  }, [item]);

  if (!item) return null;

  const art = resolveArtwork(item);
  const title = displayTitle(item, lang);
  const original = item.original_title && item.original_title !== title ? item.original_title : "";
  const fallback = lang === "ru" ? pick(item.title, "en") : pick(item.title, "ru");
  const originalLabel = original || (fallback && fallback !== title ? fallback : "");
  const synopsis = pick(item.synopsis, lang);
  const genres = (item.genres ?? []).map((genre) => pick(genre?.name, lang)).filter(Boolean);
  const year =
    item.year != null
      ? item.end_year && item.end_year !== item.year
        ? `${item.year}–${item.end_year}`
        : String(item.year)
      : "";
  const length =
    item.kind === "series"
      ? item.seasons_count
        ? formatSeasons(item.seasons_count, lang)
        : ru
          ? "Сериал"
          : "Series"
      : formatRuntime(item.runtime_minutes, lang);
  const rating =
    typeof item.rating === "number" && Number.isFinite(item.rating) && item.rating > 0
      ? item.rating
      : null;
  const link = tmdbLink(item);
  const imdb = (item.external_ids as Record<string, unknown> | undefined)?.imdb;
  const imdbLink = typeof imdb === "string" && /^tt\d+$/.test(imdb) ? `https://www.imdb.com/title/${imdb}/` : null;

  return (
    <div className="ql-layer" role="presentation" onClick={onClose}>
      <section
        className="ql-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ql-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="ql-hero">
          <HeroBackdrop backdrop={art.backdrop} poster={art.poster} />
          <span className="ql-hero-scrim" aria-hidden="true" />
          <button
            ref={closeRef}
            type="button"
            className="ql-close"
            aria-label={ru ? "Закрыть" : "Close"}
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </button>
          <div className="ql-hero-text">
            <span className="ql-kicker">
              <i aria-hidden="true" />
              TMDB · {ru ? "Каталог" : "Discovery"}
            </span>
            <h2 id="ql-title">{title}</h2>
            {originalLabel && <p className="ql-original">{originalLabel}</p>}
          </div>
        </div>
        <div className="ql-body">
          <div className="ql-poster">
            <PosterArt
              poster={art.poster}
              title={title}
              year={item.year ? String(item.year) : ""}
              kind={item.kind}
              lang={lang}
            />
          </div>
          <div className="ql-main">
            <div className="ql-facts">
              {rating != null && (
                <span className="ql-rating">
                  <Star size={15} fill="currentColor" strokeWidth={0} aria-hidden="true" />
                  {rating.toFixed(1)}
                </span>
              )}
              {year && (
                <span>
                  <CalendarDays size={15} aria-hidden="true" />
                  {year}
                </span>
              )}
              <span>
                <Layers size={15} aria-hidden="true" />
                {length}
              </span>
            </div>
            {genres.length > 0 && (
              <div className="ql-genres">
                {genres.map((genre) => (
                  <span key={genre}>{genre}</span>
                ))}
              </div>
            )}
            <p className="ql-synopsis">
              {synopsis ||
                (ru
                  ? "Описание для этого тайтла пока не добавлено."
                  : "No synopsis is available for this title yet.")}
            </p>
            <div className="ql-notice" role="note">
              <Clapperboard aria-hidden="true" />
              <div>
                <b>{ru ? "Не в вашей библиотеке" : "Not in your library"}</b>
                <span>
                  {ru
                    ? "Тайтл найден в каталоге TMDB. Локального видеофайла и воспроизведения для него в KADR нет."
                    : "This title comes from TMDB discovery. There is no local video file or playback for it in KADR."}
                </span>
              </div>
            </div>
            <div className="ql-actions">
              <button type="button" className="btn btn-primary" onClick={onClose}>
                {ru ? "Вернуться в KADR" : "Back to KADR"}
              </button>
              {link && (
                <a className="btn btn-ghost" href={link} target="_blank" rel="noreferrer">
                  <ExternalLink aria-hidden="true" />
                  {ru ? "Открыть на TMDB" : "Open on TMDB"}
                </a>
              )}
              {imdbLink && (
                <a className="btn btn-ghost" href={imdbLink} target="_blank" rel="noreferrer">
                  <ExternalLink aria-hidden="true" />
                  IMDb
                </a>
              )}
            </div>
          </div>
        </div>
        <div className="ql-foot">
          <TmdbCredit lang={lang} compact />
        </div>
      </section>
    </div>
  );
}

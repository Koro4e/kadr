import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

export type PersonWork = {
  tmdb_id: number;
  kind: "movie" | "tv" | string;
  title: string;
  character?: string | null;
  year?: number | null;
  poster?: string | null;
  rating?: number | null;
  /** Local catalog id when the work is also in the user's library. */
  library_title_id?: string | null;
};

export type PersonInfo = {
  ok?: boolean;
  available: boolean;
  provider?: string | null;
  reason?: string | null;
  tmdb_id?: number;
  name?: string | null;
  biography?: string | null;
  profile?: string | null;
  filmography?: PersonWork[];
  in_library?: string[];
  attribution?: string;
};

/** Module-level cache: reopening the same person does not refetch. */
const peopleCache = new Map<number, PersonInfo>();

const FOCUSABLE = 'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])';

const REASON_RU: Record<string, string> = {
  missing_credential: "TMDB не настроен: фильмография недоступна без ключа.",
  invalid_credential: "Ключ TMDB отклонён — фильмография временно недоступна.",
  provider_error: "TMDB не ответил. Попробуйте открыть карточку позже.",
  demo_mode: "В демо-режиме фильмография недоступна.",
  not_found: "Человек не найден в TMDB.",
  not_matched: "Тайтл не привязан к TMDB.",
};
const REASON_EN: Record<string, string> = {
  missing_credential: "TMDB is not configured: filmography needs a key.",
  invalid_credential: "The TMDB key was rejected — filmography is temporarily unavailable.",
  provider_error: "TMDB did not respond. Try opening this card later.",
  demo_mode: "Filmography is unavailable in demo mode.",
  not_found: "This person was not found on TMDB.",
  not_matched: "This title is not linked to TMDB.",
};

function kindWord(kind: string, ru: boolean): string {
  return kind === "tv" ? (ru ? "Сериал" : "Series") : ru ? "Фильм" : "Film";
}

type Props = {
  tmdbId: number;
  /** Local cast name shown immediately while the provider answers. */
  fallbackName: string;
  ru: boolean;
  onClose: () => void;
  /** Opens a local title from the “In your library” section. */
  onOpenLocal?: (localId: string) => void;
};

/**
 * Filmography drawer: TMDB `combined_credits` of one actor, split into
 * “In your library” (opens the local title) and “Also on TMDB” (outbound
 * links to themoviedb.org — never a player).
 */
export function PeopleSheet({ tmdbId, fallbackName, ru, onClose, onOpenLocal }: Props) {
  const [info, setInfo] = useState<PersonInfo | null>(() => peopleCache.get(tmdbId) ?? null);
  const [failed, setFailed] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    let alive = true;
    setFailed(false);
    const cached = peopleCache.get(tmdbId);
    if (cached) {
      setInfo(cached);
      return;
    }
    setInfo(null);
    fetch(`/api/people/${tmdbId}`)
      .then((r) => (r.ok ? (r.json() as Promise<PersonInfo>) : Promise.reject(new Error(String(r.status)))))
      .then((data) => {
        if (!alive) return;
        if (data && typeof data === "object") {
          // Degraded answers are cached by the API anyway; an unavailable
          // provider answer is still a valid, renderable state.
          peopleCache.set(tmdbId, data);
          setInfo(data);
        } else setFailed(true);
      })
      .catch(() => {
        // Network hiccup: stay uncached so the next open retries.
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [tmdbId]);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusTimer = window.setTimeout(() => closeRef.current?.focus(), 0);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const nodes = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.getClientRects().length > 0,
      );
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !panel.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = prevOverflow;
      if (opener && opener.isConnected) opener.focus();
    };
  }, []);

  const works = info?.filmography ?? [];
  const { library, external } = useMemo(() => {
    const lib: PersonWork[] = [];
    const ext: PersonWork[] = [];
    for (const work of works) {
      if (work.library_title_id) lib.push(work);
      else ext.push(work);
    }
    return { library: lib, external: ext };
  }, [works]);

  const name = (info?.name && info.name.trim()) || fallbackName;
  const reason = info?.reason
    ? (ru ? REASON_RU[info.reason] : REASON_EN[info.reason]) || (ru ? "TMDB не ответил." : "TMDB did not respond.")
    : null;
  const loading = !info && !failed;
  const unavailable = failed || (info ? !info.available : false);

  const renderWork = (work: PersonWork) => {
    const key = `${work.kind}:${work.tmdb_id}`;
    const body = (
      <>
        <span className="ps-poster" aria-hidden="true">
          {work.poster ? (
            <img
              src={work.poster}
              alt=""
              loading="lazy"
              decoding="async"
              draggable={false}
              onError={(e) => {
                e.currentTarget.style.visibility = "hidden";
              }}
            />
          ) : (
            <span className="ps-poster-fallback">{work.title.slice(0, 1)}</span>
          )}
        </span>
        <span className="ps-work-text">
          <span className="ps-work-title">{work.title}</span>
          <span className="ps-work-meta">
            {[
              work.year,
              kindWord(work.kind, ru),
              work.character ? (ru ? "роль: " : "as ") + work.character : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
        {typeof work.rating === "number" && work.rating > 0 && (
          <span className="ps-rating" aria-label={(ru ? "Рейтинг " : "Rating ") + work.rating.toFixed(1)}>
            {work.rating.toFixed(1)}
          </span>
        )}
      </>
    );
    if (work.library_title_id) {
      const localId = work.library_title_id;
      return (
        <li key={key}>
          {onOpenLocal ? (
            <button
              type="button"
              className="ps-work ps-work-local"
              onClick={() => {
                onClose();
                onOpenLocal(localId);
              }}
            >
              {body}
              <span className="ps-work-arrow" aria-hidden="true">→</span>
            </button>
          ) : (
            <div className="ps-work">{body}</div>
          )}
        </li>
      );
    }
    return (
      <li key={key}>
        <a
          className="ps-work"
          href={`https://www.themoviedb.org/${work.kind === "tv" ? "tv" : "movie"}/${work.tmdb_id}`}
          target="_blank"
          rel="noopener noreferrer"
        >
          {body}
          <span className="ps-work-arrow" aria-hidden="true">↗</span>
        </a>
      </li>
    );
  };

  return createPortal(
    <div
      className="ps-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="ps-panel" ref={panelRef} role="dialog" aria-modal="true" aria-labelledby="ps-title">
        <div className="ps-head">
          <div className="ps-identity">
            <span className="ps-avatar" aria-hidden="true">
              {info?.profile ? (
                <img
                  src={info.profile}
                  alt=""
                  onError={(e) => {
                    e.currentTarget.style.display = "none";
                  }}
                />
              ) : null}
              <span className="ps-avatar-letter">{name.slice(0, 1).toUpperCase()}</span>
            </span>
            <div className="ps-head-text">
              <span className="ps-kicker">{ru ? "Фильмография" : "Filmography"}</span>
              <h2 id="ps-title">{name}</h2>
            </div>
          </div>
          <button
            type="button"
            ref={closeRef}
            className="tr-close"
            onClick={onClose}
            aria-label={ru ? "Закрыть фильмографию" : "Close filmography"}
          >
            <X aria-hidden="true" size={18} />
          </button>
        </div>
        {info?.biography && <p className="ps-bio">{info.biography}</p>}
        {loading && (
          <div className="ps-status" role="status" aria-live="polite">
            <span className="ps-spinner" aria-hidden="true" />
            {ru ? "Загружаем работы…" : "Loading credits…"}
          </div>
        )}
        {unavailable && (
          <div className="ps-status ps-status-muted" role="status">
            {failed
              ? ru
                ? "Не удалось связаться с локальным сервером."
                : "Could not reach the local server."
              : reason}
          </div>
        )}
        {info?.available && works.length === 0 && (
          <div className="ps-status ps-status-muted">
            {ru ? "В TMDB нет актёрских работ." : "No acting credits on TMDB."}
          </div>
        )}
        {info?.available && library.length > 0 && (
          <section className="ps-section" aria-labelledby="ps-lib-title">
            <h3 id="ps-lib-title" className="ps-section-title">
              {ru ? "В вашей библиотеке" : "In your library"}
              <span>{library.length}</span>
            </h3>
            <ul className="ps-list">{library.map(renderWork)}</ul>
          </section>
        )}
        {info?.available && external.length > 0 && (
          <section className="ps-section" aria-labelledby="ps-ext-title">
            <h3 id="ps-ext-title" className="ps-section-title">
              {ru ? "Смотрите также" : "Also on TMDB"}
              <span>{external.length}</span>
            </h3>
            <ul className="ps-list">{external.map(renderWork)}</ul>
          </section>
        )}
        {info?.available && (
          <p className="ps-attr">
            {ru ? "Данные о человеке — TMDB (themoviedb.org)." : "Person data from TMDB (themoviedb.org)."}{" "}
            <a href={`https://www.themoviedb.org/person/${tmdbId}`} target="_blank" rel="noopener noreferrer">
              {ru ? "Профиль на TMDB" : "Profile on TMDB"} ↗
            </a>
          </p>
        )}
      </div>
    </div>,
    document.body,
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, Bookmark, BookmarkCheck, ChevronDown, ChevronRight, Clapperboard,
  ExternalLink, Heart, Play, RotateCcw, Star, Tv, Users,
} from "lucide-react";
import { displayTitle, pick, formatRuntime, formatSeasons, formatTime, type ApiTitle, type Lang } from "../../data";
import { kindWord, ratingOf } from "../../model";
import { resolveArtwork } from "../../artworkUrls";
import { useApp } from "../state/AppContext";
import {
  fetchMedia, fetchRelated, fetchTitle, fetchWatchProviders, itemIdFor,
  type ApiEpisode, type MediaPayload, type TitleDetail, type WatchProvidersPayload,
} from "../lib/api";
import { goBackOr, navigate } from "../lib/router";
import { getRememberedTitle } from "../lib/search";
import { openSourcePicker, setPreferredSource } from "../lib/sourcePicker";
import { Button, Chip, EmptyState, SectionHead, Sheet, Skeleton, TitleCard } from "../components/ui";

type Props = { id: string };

const RATING_VALUES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

function episodeTitle(ep: ApiEpisode, lang: Lang): string {
  if (typeof ep.title === "string") return ep.title;
  return pick(ep.title ?? null, lang) || `Серия ${ep.episode}`;
}

function episodeSynopsis(ep: ApiEpisode, lang: Lang): string {
  if (typeof ep.synopsis === "string") return ep.synopsis;
  return pick(ep.synopsis ?? null, lang) || "";
}

function formatAirDate(value: string | null | undefined): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return d.toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" });
  } catch {
    return value;
  }
}

function ratioOf(pos: number, dur: number): number {
  if (!dur || dur <= 0) return 0;
  return Math.max(0, Math.min(1, pos / dur));
}

export default function DetailPage({ id }: Props) {
  const app = useApp();
  const { lang, ru } = app;
  const cached = app.catalogById.get(id);

  const [detail, setDetail] = useState<TitleDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [related, setRelated] = useState<ApiTitle[]>([]);
  const [media, setMedia] = useState<MediaPayload | null>(null);
  const [providers, setProviders] = useState<WatchProvidersPayload | null>(null);
  const [season, setSeason] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [ratingOpen, setRatingOpen] = useState(false);
  const [ratingSaving, setRatingSaving] = useState(false);
  const [tick, setTick] = useState(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    setLoading(true);
    setError(null);
    setDetail(null);
    setSeason(null);
    setExpanded(false);
    setRelated([]);
    setMedia(null);
    setProviders(null);

    fetchTitle(id)
      .then((d) => {
        if (!alive.current) return;
        setDetail(d);
        const seasons = Array.from(new Set((d.episodes || []).map((e) => e.season))).sort((a, b) => a - b);
        const lastWithProgress = [...(d.progress || [])]
          .filter((p) => p.season != null)
          .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))[0];
        setSeason(lastWithProgress?.season != null && seasons.includes(lastWithProgress.season) ? lastWithProgress.season : seasons[0] ?? null);
      })
      .catch((e) => {
        if (alive.current) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive.current) setLoading(false);
      });

    fetchRelated(id).then((r) => alive.current && setRelated(r.items || [])).catch(() => {});
    fetchMedia(id).then((m) => alive.current && setMedia(m)).catch(() => {});
    fetchWatchProviders(id).then((p) => alive.current && setProviders(p)).catch(() => {});
    return () => {
      alive.current = false;
    };
  }, [id, tick]);

  /* Remembered TMDB hits paint the card instantly; the live detail then replaces them. */
  const title = detail?.title ?? cached ?? getRememberedTitle(id) ?? null;
  const episodes = detail?.episodes ?? [];
  const progressList = detail?.progress ?? [];
  const isSeries = (title?.kind ?? "movie") === "series";

  const seasons = useMemo(() => {
    const map = new Map<number, ApiEpisode[]>();
    for (const ep of episodes) {
      const list = map.get(ep.season) ?? [];
      list.push(ep);
      map.set(ep.season, list);
    }
    for (const list of map.values()) list.sort((a, b) => a.episode - b.episode);
    return Array.from(map.entries()).sort((a, b) => a[0] - b[0]);
  }, [episodes]);

  const seasonEpisodes = useMemo(() => {
    if (season == null) return [];
    return seasons.find(([s]) => s === season)?.[1] ?? [];
  }, [seasons, season]);

  const progressFor = useCallback((s?: number | null, e?: number | null) => {
    const itemId = itemIdFor(id, s ?? undefined, e ?? undefined);
    const exact = progressList.find((p) => p.item_id === itemId);
    if (exact) return exact;
    if (s == null) return progressList.find((p) => p.season == null && p.episode == null);
    return progressList.find((p) => p.season === s && p.episode === e);
  }, [id, progressList]);

  const movieProgress = !isSeries ? progressFor() : undefined;
  const movieRatio = movieProgress ? ratioOf(movieProgress.position_secs, movieProgress.duration_secs) : 0;
  const movieResumable = Boolean(movieProgress && movieRatio > 0.01 && movieRatio < 0.97);

  const activeEpisode = useMemo(() => {
    if (!isSeries) return null;
    let best: { ep: ApiEpisode; at: string; position: number; ratio: number } | null = null;
    for (const ep of seasonEpisodes) {
      const p = progressFor(ep.season, ep.episode);
      if (!p) continue;
      const ratio = ratioOf(p.position_secs, p.duration_secs);
      if (ratio >= 0.97) continue;
      const at = String(p.updated_at ?? "");
      if (!best || at > best.at) best = { ep, at, position: p.position_secs, ratio };
    }
    return best;
  }, [isSeries, seasonEpisodes, progressFor]);

  const lastSeriesProgress = useMemo(() => {
    if (!isSeries) return null;
    let best: { season: number; episode: number; position: number; at: string } | null = null;
    for (const p of progressList) {
      if (p.season == null || p.episode == null) continue;
      if (ratioOf(p.position_secs, p.duration_secs) >= 0.97) continue;
      const at = String(p.updated_at ?? "");
      if (!best || at > best.at) best = { season: p.season, episode: p.episode, position: p.position_secs, at };
    }
    return best;
  }, [isSeries, progressList]);

  const firstEpisode = useMemo(() => {
    for (const [, list] of seasons) if (list.length) return list[0];
    return null;
  }, [seasons]);

  const playBusy = app.output === "tv" && app.tvCastStatus.busy && app.tvCastStatus.titleId === id;
  const playError = app.output === "tv" && app.tvCastStatus.titleId === id ? app.tvCastStatus.error : null;

  const playTarget = isSeries ? (activeEpisode?.ep ?? lastSeriesProgress ?? firstEpisode) : null;

  /**
   * «Смотреть» / «Продолжить» / клик по серии: сначала шит «Выберите источник».
   * Один тап по приоритетному источнику в шите сразу запускает его (без подтверждений).
   */
  const openPickerFor = (opts: { season?: number; episode?: number; position?: number }) => {
    if (!title) return;
    if (playBusy) return;
    if (playError) app.clearTvCastError();
    // Новый запуск с деталки — автоподбор: прошлый закреплённый выбор из плеера сбрасываем.
    setPreferredSource(id, null);
    openSourcePicker({
      titleId: id,
      title: displayTitle(title, lang),
      apiTitle: title,
      originalTitle: title.original_title || undefined,
      year: title.year ? String(title.year) : undefined,
      series: isSeries,
      episode: isSeries && opts.season != null && opts.episode != null ? { season: opts.season, episode: opts.episode } : isSeries ? { season: 1, episode: 1 } : undefined,
      position: opts.position,
      poster: artwork.poster,
    });
  };

  const playMain = () => {
    if (!title) return;
    if (playBusy) return;
    if (isSeries) {
      if (!playTarget || !("episode" in playTarget)) return;
      openPickerFor({
        season: playTarget.season,
        episode: playTarget.episode,
        position: activeEpisode && activeEpisode.ep.season === playTarget.season && activeEpisode.ep.episode === playTarget.episode ? activeEpisode.position : undefined,
      });
    } else {
      openPickerFor({ position: movieResumable ? movieProgress?.position_secs : undefined });
    }
  };

  const playEpisode = (ep: ApiEpisode) => {
    if (!title || playBusy) return;
    const p = progressFor(ep.season, ep.episode);
    const ratio = p ? ratioOf(p.position_secs, p.duration_secs) : 0;
    openPickerFor({
      season: ep.season,
      episode: ep.episode,
      position: p && ratio > 0.01 && ratio < 0.97 ? p.position_secs : undefined,
    });
  };

  const fav = app.favorites.has(id);
  const inWatchlist = app.watchlistIds.has(id);
  const myRating = app.ratings[id];

  const saveRating = async (value: number | null) => {
    setRatingSaving(true);
    try {
      await app.rateTitle(id, value === null ? { rating: null } : { rating: value });
      setRatingOpen(false);
      app.toast(value === null ? "Оценка убрана" : "Оценка сохранена");
    } finally {
      setRatingSaving(false);
    }
  };

  if (loading && !title) {
    return (
      <div className="page detail-page" aria-busy="true">
        <Skeleton className="detail-skel detail-skel--hero" />
        <div className="detail-skel-body">
          <Skeleton className="detail-skel detail-skel--line" style={{ width: "38%" }} />
          <Skeleton className="detail-skel detail-skel--title" style={{ width: "62%" }} />
          <Skeleton className="detail-skel detail-skel--line" style={{ width: "46%" }} />
        </div>
      </div>
    );
  }

  if (error && !title) {
    return (
      <div className="page detail-page">
        <EmptyState
          icon={<Clapperboard size={24} strokeWidth={1.4} />}
          title="Не удалось открыть фильм"
          text={error || "Проверьте соединение и попробуйте ещё раз."}
          action={<Button variant="soft" onClick={() => setTick((n) => n + 1)}><RotateCcw size={16} /> Повторить</Button>}
        />
      </div>
    );
  }

  if (!title) return null;

  const artwork = resolveArtwork(title);
  const backdrop = artwork.backdrop;
  const poster = artwork.poster;
  const name = displayTitle(title, lang);
  const original = title.original_title && title.original_title !== name ? title.original_title : "";
  const ratingRaw = ratingOf(title);
  const rating = ratingRaw != null && Number.isFinite(Number(ratingRaw)) ? Number(ratingRaw).toFixed(1) : null;
  const genres = (title.genres ?? []).map((g) => pick(g.name, lang)).filter(Boolean);
  const synopsis = pick(title.synopsis ?? null, lang);
  const synopsisLong = synopsis.length > 360;
  const yearText = title.year ? String(title.year) + (title.end_year && title.end_year !== title.year ? `–${title.end_year}` : "") : "";
  const runtime = isSeries ? formatSeasons(title.seasons_count ?? seasons.length, lang) : formatRuntime(title.runtime_minutes, lang);
  const directors = (title.directors ?? []).map((d) => d.name).filter(Boolean);

  const mainLabel = (() => {
    if (isSeries) {
      if (activeEpisode) return `Продолжить · S${activeEpisode.ep.season} E${activeEpisode.ep.episode}`;
      if (lastSeriesProgress) return `Продолжить · S${lastSeriesProgress.season} E${lastSeriesProgress.episode}`;
      return "Смотреть первую серию";
    }
    if (movieResumable && movieProgress) return `Продолжить · ${formatTime(movieProgress.position_secs)}`;
    return "Смотреть";
  })();

  const trailerVideos = [
    ...(media?.trailer ? [media.trailer] : []),
    ...((media?.videos ?? []).filter((v) => v.key && (media?.trailer == null || v.key !== media.trailer.key))),
  ].filter((v) => v.key && (!v.site || /youtube/i.test(v.site)));

  const castList = (media?.cast && media.cast.length ? media.cast : (title.cast ?? []).map((c) => ({ name: c.name, character: undefined as string | undefined, profile_url: undefined as string | null | undefined }))).filter((c) => c && c.name);

  const providerGroups: { label: string; items: { name: string }[] }[] = [];
  if (providers?.groups) {
    const map: [keyof NonNullable<WatchProvidersPayload["groups"]>, string][] = [
      ["flatrate", "Подписка"], ["free", "Бесплатно"], ["ads", "С рекламой"], ["rent", "Аренда"], ["buy", "Покупка"],
    ];
    for (const [key, label] of map) {
      const list = (providers.groups[key] ?? []).map((p) => ({ name: p.provider_name || "" })).filter((p) => p.name);
      if (list.length) providerGroups.push({ label, items: list });
    }
  }

  const back = () => {
    // history.length учитывает и about:blank/внешнюю запись перед приложением,
    // поэтому возвращаемся только если за экраном есть внутренняя страница KADR.
    goBackOr("/catalog");
  };

  return (
    <div className="page detail-page">
      <button type="button" className="detail-back" onClick={back}>
        <ArrowLeft size={16} strokeWidth={1.7} /> Назад
      </button>

      <section className={`detail-hero${backdrop ? " has-image" : ""}`} aria-label={name}>
        {backdrop && <img className="detail-hero__backdrop" src={backdrop} alt="" aria-hidden="true" />}
        <div className="detail-hero__shade" aria-hidden="true" />
        <div className="detail-hero__inner">
          <div className="detail-hero__poster">
            {poster ? <img src={poster} alt={name} loading="eager" /> : <div className="detail-hero__poster-fallback"><span>{name.slice(0, 1)}</span></div>}
          </div>
          <div className="detail-hero__body">
            <div className="detail-hero__eyebrow">{isSeries ? "Сериал" : "Фильм"}{yearText ? ` · ${yearText}` : ""}{rating != null ? ` · ★ ${rating.replace(".", ",")}` : ""}</div>
            <h1 className="detail-hero__title">{name}</h1>
            {original && <p className="detail-hero__original">{original}</p>}
            <div className="detail-hero__meta">
              {rating != null && <span className="detail-hero__rating"><Star size={14} fill="currentColor" strokeWidth={0} aria-hidden="true" /> {String(rating).replace(".", ",")}</span>}
              {runtime && <span>{runtime}</span>}
              {title.kind === "movie" && <span>{kindWord(title.kind, ru)}</span>}
            </div>
            {genres.length > 0 && (
              <div className="detail-genres">
                {genres.map((g) => <span key={g} className="detail-genre">{g}</span>)}
              </div>
            )}
            {synopsis && (
              <div className="detail-hero__synopsis">
                <p className={!expanded && synopsisLong ? "detail-clamp" : undefined}>{synopsis}</p>
                {synopsisLong && (
                  <button type="button" className="detail-more" onClick={() => setExpanded((v) => !v)}>
                    {expanded ? "Свернуть" : "Читать полностью"}
                    <ChevronDown size={14} style={{ transform: expanded ? "rotate(180deg)" : undefined }} />
                  </button>
                )}
              </div>
            )}
            <div className="detail-hero__actions">
              {(isSeries ? Boolean(playTarget) : true) && (
                <Button variant="primary" size="lg" onClick={playMain} disabled={playBusy}>
                  {playBusy ? <span className="spinner" aria-hidden="true" /> : app.output === "tv" ? <Tv size={19} strokeWidth={1.8} /> : <Play size={19} fill="currentColor" strokeWidth={0} />}
                  {playBusy ? "Отправляем на ТВ…" : mainLabel}
                </Button>
              )}
              {movieResumable && movieProgress && (
                <Button variant="ghost" size="lg" onClick={() => openPickerFor({ position: 0 })} disabled={playBusy}>
                  <RotateCcw size={17} /> Сначала
                </Button>
              )}
              <Button variant={fav ? "accent" : "ghost"} size="lg" onClick={() => void app.toggleFavorite(id)} aria-pressed={fav}>
                <Heart size={18} fill={fav ? "currentColor" : "none"} /> {fav ? "В избранном" : "Избранное"}
              </Button>
              <Button variant={inWatchlist ? "soft" : "ghost"} size="lg" onClick={() => void app.toggleWatchlist(id)} aria-pressed={inWatchlist}>
                {inWatchlist ? <BookmarkCheck size={18} /> : <Bookmark size={18} />} {inWatchlist ? "В списке" : "Смотреть позже"}
              </Button>
              <Button variant={myRating ? "soft" : "ghost"} size="lg" onClick={() => setRatingOpen(true)}>
                <Star size={17} fill={myRating ? "currentColor" : "none"} /> {myRating ? `Ваша оценка · ${myRating.rating}` : "Оценить"}
              </Button>
            </div>
            {app.output === "tv" && (
              <p className="detail-hero__tvhint"><Tv size={14} /> Поток откроется на подключённом телевизоре. Плеер на этом устройстве не запустится.</p>
            )}
            {playError && (
              <div className="detail-error" role="alert">
                <span>{playError}</span>
                <button type="button" onClick={() => app.clearTvCastError()}>Скрыть</button>
              </div>
            )}
          </div>
        </div>
      </section>

      {directors.length > 0 && (
        <div className="detail-credits">
          <span className="detail-credits__label">Режиссёр</span>
          <span className="detail-credits__names">{directors.join(", ")}</span>
        </div>
      )}

      {isSeries && episodes.length > 0 && (
        <section className="detail-section detail-episodes" aria-label="Серии">
          <SectionHead eyebrow="Эпизоды" title="Серии" action={<span className="detail-count">{episodes.length} {ru ? (episodes.length % 10 === 1 && episodes.length % 100 !== 11 ? "серия" : [2, 3, 4].includes(episodes.length % 10) && ![12, 13, 14].includes(episodes.length % 100) ? "серии" : "серий") : "эпизодов"}</span>} />
          {seasons.length > 1 && (
            <div className="detail-seasons scroll-row" role="tablist" aria-label="Сезоны">
              {seasons.map(([s, list]) => (
                <Chip key={s} active={season === s} onClick={() => setSeason(s)}>
                  Сезон {s} <span className="detail-chip-count">{list.length}</span>
                </Chip>
              ))}
            </div>
          )}
          <ol className="detail-ep-list">
            {seasonEpisodes.map((ep) => {
              const p = progressFor(ep.season, ep.episode);
              const ratio = p ? ratioOf(p.position_secs, p.duration_secs) : 0;
              const active = activeEpisode?.ep.season === ep.season && activeEpisode?.ep.episode === ep.episode;
              const epSyn = episodeSynopsis(ep, lang);
              const metaBits = [formatAirDate(ep.air_date), ep.runtime_minutes ? formatRuntime(ep.runtime_minutes, lang) : ""].filter(Boolean);
              return (
                <li key={ep.id || `${ep.season}-${ep.episode}`} className={`detail-ep${active ? " is-active" : ""}`}>
                  <button type="button" className="detail-ep__btn" onClick={() => playEpisode(ep)} disabled={playBusy} aria-label={`Смотреть: сезон ${ep.season}, серия ${ep.episode} — ${episodeTitle(ep, lang)}`}>
                    <span className="detail-ep__num" aria-hidden="true">{String(ep.episode).padStart(2, "0")}</span>
                    <span className="detail-ep__body">
                      <span className="detail-ep__top">
                        <span className="detail-ep__label">S{ep.season} · E{ep.episode}</span>
                        {active && <span className="detail-ep__tag">Вы остановились здесь</span>}
                        {ratio >= 0.97 && <span className="detail-ep__tag detail-ep__tag--done">Просмотрено</span>}
                      </span>
                      <span className="detail-ep__name">{episodeTitle(ep, lang)}</span>
                      {metaBits.length > 0 && <span className="detail-ep__meta">{metaBits.join(" · ")}</span>}
                      {epSyn && <span className="detail-ep__syn">{epSyn}</span>}
                      {ratio > 0.01 && ratio < 0.97 && (
                        <span className="detail-ep__progress" aria-label={`Просмотрено ${Math.round(ratio * 100)}%`}>
                          <span style={{ width: `${Math.round(ratio * 100)}%` }} />
                        </span>
                      )}
                    </span>
                    <span className="detail-ep__play" aria-hidden="true"><Play size={16} fill="currentColor" strokeWidth={0} /></span>
                  </button>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {(trailerVideos.length > 0 || providerGroups.length > 0) && (
        <section className="detail-section detail-extras">
          {trailerVideos.length > 0 && (
            <div className="detail-extra">
              <h2 className="detail-extra__title">Трейлеры и видео</h2>
              <div className="detail-extra__links">
                {trailerVideos.slice(0, 4).map((v) => (
                  <a key={v.key} className="detail-video" href={`https://www.youtube.com/watch?v=${encodeURIComponent(v.key)}`} target="_blank" rel="noopener noreferrer">
                    <span className="detail-video__icon"><Play size={14} fill="currentColor" strokeWidth={0} /></span>
                    <span className="detail-video__name">{v.name || "Трейлер"}</span>
                    {v.language && <span className="detail-video__lang">{v.language.toUpperCase()}</span>}
                    <ExternalLink size={14} className="detail-video__ext" />
                  </a>
                ))}
              </div>
            </div>
          )}
          {providerGroups.length > 0 && (
            <div className="detail-extra">
              <h2 className="detail-extra__title">Где ещё смотреть</h2>
              <div className="detail-providers">
                {providerGroups.map((g) => (
                  <div key={g.label} className="detail-provider-row">
                    <span className="detail-provider-row__label">{g.label}</span>
                    <span className="detail-provider-row__names">{g.items.map((p) => p.name).join(", ")}</span>
                  </div>
                ))}
              </div>
              {providers?.link && (
                <a className="detail-provider-link" href={providers.link} target="_blank" rel="noopener noreferrer">
                  Открыть на {providers.provider === "tmdb" ? "TMDB" : "сервисе"} <ExternalLink size={13} />
                </a>
              )}
              {providers?.attribution && <p className="detail-provider-note">{providers.attribution}</p>}
            </div>
          )}
        </section>
      )}

      {!isSeries && castList.length > 0 && (
        <section className="detail-section" aria-label="Актёры">
          <SectionHead eyebrow="В ролях" title="Актёры" />
          <div className="detail-cast scroll-row">
            {castList.slice(0, 18).map((c, i) => (
              <div key={`${c.name}-${i}`} className="detail-actor">
                <div className="detail-actor__avatar">
                  {c.profile_url ? <img src={c.profile_url} alt="" loading="lazy" /> : <span>{(c.name || "?").trim().slice(0, 1)}</span>}
                </div>
                <div className="detail-actor__name">{c.name}</div>
                {c.character && <div className="detail-actor__role">{c.character}</div>}
              </div>
            ))}
          </div>
        </section>
      )}

      {isSeries && castList.length > 0 && (
        <section className="detail-section" aria-label="Актёры">
          <SectionHead eyebrow="В ролях" title="Актёры" />
          <div className="detail-cast detail-cast--compact">
            {castList.slice(0, 14).map((c, i) => (
              <span key={`${c.name}-${i}`} className="detail-cast-chip"><Users size={13} /> {c.name}</span>
            ))}
          </div>
        </section>
      )}

      {related.length > 0 && (
        <section className="detail-section" aria-label="Похожие">
          <SectionHead eyebrow="Если понравилось" title="Похожие" action={<button type="button" className="link-quiet" onClick={() => navigate("/catalog")}>Весь каталог <ChevronRight size={14} /></button>} />
          <div className="detail-related">
            {related.slice(0, 12).map((t) => (
              <div key={t.id} className="detail-related__item"><TitleCard title={t} lang={lang} /></div>
            ))}
          </div>
        </section>
      )}

      <Sheet open={ratingOpen} onClose={() => !ratingSaving && setRatingOpen(false)} title={`Оценить «${name}»`} footer={
        <div className="detail-rate__foot">
          {myRating && <Button variant="quiet" onClick={() => void saveRating(null)} disabled={ratingSaving}>Убрать оценку</Button>}
          <Button variant="ghost" onClick={() => setRatingOpen(false)} disabled={ratingSaving}>Закрыть</Button>
        </div>
      }>
        <p className="detail-rate__hint">Десятибалльная шкала — как в киножурнале. Оценка влияет на рекомендации для вас.</p>
        <div className="detail-rate__grid" role="group" aria-label="Оценка от 1 до 10">
          {RATING_VALUES.map((n) => (
            <button key={n} type="button" className={`detail-rate__num${myRating?.rating === n ? " is-active" : ""}`} onClick={() => void saveRating(n)} disabled={ratingSaving} aria-pressed={myRating?.rating === n}>
              <span>{n}</span>
            </button>
          ))}
        </div>
        <div className="detail-rate__labels"><span>Не моё</span><span>Шедевр</span></div>
      </Sheet>
    </div>
  );
}

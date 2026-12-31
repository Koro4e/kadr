import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, Bookmark, Check, ChevronDown, Clapperboard, ExternalLink, Heart, Play, RotateCcw, Star, Tv,
} from "lucide-react";
import { displayTitle, pick, formatRuntime, formatSeasons, formatTime, type ApiTitle, type Lang } from "../../data";
import { kindWord, ratingOf } from "../../model";
import { resolveArtwork } from "../../artworkUrls";
import { useApp } from "../state/AppContext";
import {
  fetchMedia, fetchRelated, fetchTitle, fetchWatchProviders, itemIdFor,
  type ApiEpisode, type MediaPayload, type TitleDetail, type WatchProvidersPayload,
} from "../lib/api";
import { useAmbient } from "../lib/ambient";
import { resolvedTheme, usePrefs } from "../lib/prefs";
import { goBackOr } from "../lib/router";
import { getRememberedTitle } from "../lib/search";
import { openSourcePicker, setPreferredSource } from "../lib/sourcePicker";
import { Button, Chip, EmptyState, Rail, Sheet, Skeleton, TitleCard } from "../components/ui";
import { cn } from "../lib/cn";
import { titleSize } from "../lib/titleSize";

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

/** Кадр серии; если его нет, приглушённый фон сериала. */
function EpisodeStill({ src, fallback, ratio }: { src: string | null; fallback: string | null; ratio: number }) {
  const [failed, setFailed] = useState(false);
  const own = Boolean(src) && !failed;
  const image = own ? src : fallback;
  return (
    <span className="detail-ep__still" aria-hidden="true">
      {image && <img src={image} alt="" loading="lazy" decoding="async" className={own ? undefined : "is-fallback"} onError={() => setFailed(true)} />}
      <span className="detail-ep__play"><Play size={17} fill="currentColor" strokeWidth={0} /></span>
      {ratio > 0.01 && ratio < 0.97 && (
        <span className="title-card__progress"><span style={{ width: `${Math.round(ratio * 100)}%` }} /></span>
      )}
    </span>
  );
}

function VideoThumb({ videoKey }: { videoKey: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="detail-video__thumb" aria-hidden="true">
      {!failed && <img src={`https://i.ytimg.com/vi/${encodeURIComponent(videoKey)}/hqdefault.jpg`} alt="" loading="lazy" onError={() => setFailed(true)} />}
      <span className="detail-ep__play is-visible"><Play size={17} fill="currentColor" strokeWidth={0} /></span>
    </span>
  );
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

  const heroImage = title ? resolveArtwork(title).backdrop ?? resolveArtwork(title).poster : null;
  useAmbient(heroImage, resolvedTheme(usePrefs().theme));

  if (loading && !title) {
    return (
      <div className="detail" aria-busy="true" aria-label="Загрузка">
        <div className="detail-hero detail-hero--plain detail-hero--loading">
          <div className="detail-hero__inner">
            <Skeleton className="detail-skel detail-skel--line" />
            <Skeleton className="detail-skel detail-skel--title" />
            <Skeleton className="detail-skel detail-skel--btn" />
          </div>
        </div>
      </div>
    );
  }

  if (error && !title) {
    return (
      <div className="page">
        <EmptyState
          icon={<Clapperboard size={26} strokeWidth={1.7} />}
          title="Не удалось открыть фильм"
          text={error || "Проверьте соединение и попробуйте ещё раз."}
          action={<Button variant="primary" onClick={() => setTick((n) => n + 1)}><RotateCcw size={16} /> Повторить</Button>}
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
  const synopsisLong = synopsis.length > 240;
  const yearText = title.year ? String(title.year) + (title.end_year && title.end_year !== title.year ? `–${title.end_year}` : "") : "";
  const runtime = isSeries ? formatSeasons(title.seasons_count ?? seasons.length, lang) : formatRuntime(title.runtime_minutes, lang);
  const directors = (title.directors ?? []).map((d) => d.name).filter(Boolean);

  const mainLabel = (() => {
    if (isSeries) {
      if (activeEpisode) return `Продолжить · сезон ${activeEpisode.ep.season}, серия ${activeEpisode.ep.episode}`;
      if (lastSeriesProgress) return `Продолжить · сезон ${lastSeriesProgress.season}, серия ${lastSeriesProgress.episode}`;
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
    <div className="detail">
      <section className={cn("detail-hero", backdrop ? "on-image" : "detail-hero--plain", !backdrop && poster && "has-poster")} aria-label={name}>
        {backdrop && (
          <div className="detail-hero__media" aria-hidden="true">
            <img className="detail-hero__backdrop" src={backdrop} alt="" />
            <span className="detail-hero__shade" />
          </div>
        )}
        <div className="detail-hero__inner">
          <button type="button" className="btn detail-back" onClick={back}>
            <ArrowLeft size={18} strokeWidth={2} aria-hidden="true" /> Назад
          </button>

          {!backdrop && poster && (
            <div className="detail-hero__poster">
              <img src={poster} alt="" loading="eager" />
            </div>
          )}

          <div className="detail-hero__body">
            <div className="detail-hero__meta">
              {rating != null && (
                <span className="detail-hero__score" aria-label={`Рейтинг ${rating}`}>
                  <Star size={15} fill="currentColor" strokeWidth={0} aria-hidden="true" /> {rating.replace(".", ",")}
                </span>
              )}
              {yearText && <span>{yearText}</span>}
              <span>{kindWord(title.kind, ru)}</span>
              {runtime && <span>{runtime}</span>}
            </div>
            <h1 className={cn("detail-hero__title", titleSize(name))}>{name}</h1>
            {original && <p className="detail-hero__original">{original}</p>}

            <div className="detail-hero__deck">
              <div className="detail-hero__controls">
                <div className="detail-hero__actions">
                  {(isSeries ? Boolean(playTarget) : true) && (
                    <Button variant="primary" size="lg" className="detail-play" onClick={playMain} disabled={playBusy}>
                      {playBusy ? <span className="spinner" aria-hidden="true" /> : app.output === "tv" ? <Tv size={20} strokeWidth={2} aria-hidden="true" /> : <Play size={19} fill="currentColor" strokeWidth={0} aria-hidden="true" />}
                      {playBusy ? "Отправляем на ТВ…" : mainLabel}
                    </Button>
                  )}
                  {movieResumable && movieProgress && (
                    <Button size="lg" onClick={() => openPickerFor({ position: 0 })} disabled={playBusy}>
                      <RotateCcw size={18} strokeWidth={2} aria-hidden="true" /> Сначала
                    </Button>
                  )}
                  <div className="detail-marks" role="group" aria-label="Мои отметки">
                    <button type="button" className="detail-mark" onClick={() => void app.toggleFavorite(id)} aria-pressed={fav}>
                      <Heart size={22} strokeWidth={1.9} fill={fav ? "currentColor" : "none"} aria-hidden="true" />
                      <span>{fav ? "В избранном" : "Избранное"}</span>
                    </button>
                    <button type="button" className="detail-mark" onClick={() => void app.toggleWatchlist(id)} aria-pressed={inWatchlist}>
                      <Bookmark size={22} strokeWidth={1.9} fill={inWatchlist ? "currentColor" : "none"} aria-hidden="true" />
                      <span>{inWatchlist ? "В списке" : "Позже"}</span>
                    </button>
                    <button type="button" className="detail-mark" onClick={() => setRatingOpen(true)} aria-label={myRating?.rating != null ? `Ваша оценка ${myRating.rating}. Изменить` : "Оценить"}>
                      {myRating?.rating != null ? (
                        <b className="detail-mark__score">{myRating.rating}</b>
                      ) : (
                        <Star size={22} strokeWidth={1.9} aria-hidden="true" />
                      )}
                      <span>{myRating?.rating != null ? "Моя оценка" : "Оценить"}</span>
                    </button>
                  </div>
                </div>
                {app.output === "tv" && (
                  <p className="detail-hero__tvhint">Фильм откроется на телевизоре. Плеер на этом устройстве не запустится.</p>
                )}
                {playError && (
                  <div className="detail-error" role="alert">
                    <span>{playError}</span>
                    <button type="button" onClick={() => app.clearTvCastError()}>Скрыть</button>
                  </div>
                )}
              </div>
              {synopsis && (
                <div className="detail-synopsis">
                  <p className={!expanded && synopsisLong ? "detail-clamp" : undefined}>{synopsis}</p>
                  {synopsisLong && (
                    <button type="button" className="link-quiet" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}>
                      {expanded ? "Свернуть" : "Читать полностью"}
                      <ChevronDown size={16} style={{ transform: expanded ? "rotate(180deg)" : undefined }} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      <div className="detail-content">
      {(directors.length > 0 || genres.length > 0 || providerGroups.length > 0) && (
        <section className="detail-about" aria-label="О фильме">
          <dl className="detail-facts">
            {directors.length > 0 && (
              <div>
                <dt>{directors.length > 1 ? "Режиссёры" : "Режиссёр"}</dt>
                <dd>{directors.join(", ")}</dd>
              </div>
            )}
            {genres.length > 0 && (
              <div>
                <dt>{genres.length > 1 ? "Жанры" : "Жанр"}</dt>
                <dd>{genres.join(", ")}</dd>
              </div>
            )}
            {providerGroups.map((g) => (
              <div key={g.label}>
                <dt>{g.label}</dt>
                <dd>{g.items.map((p) => p.name).join(", ")}</dd>
              </div>
            ))}
            {providerGroups.length > 0 && (providers?.link || providers?.attribution) && (
              <div className="detail-facts__note">
                <dt className="sr-only">Источник данных</dt>
                <dd>
                  {providers?.link && (
                    <a href={providers.link} target="_blank" rel="noopener noreferrer">
                      Открыть на {providers.provider === "tmdb" ? "TMDB" : "сервисе"} <ExternalLink size={13} aria-hidden="true" />
                    </a>
                  )}
                  {providers?.attribution && <span>{providers.attribution}</span>}
                </dd>
              </div>
            )}
          </dl>
        </section>
      )}

      {isSeries && episodes.length > 0 && (
        <section className="detail-section" aria-label="Серии">
          <div className="detail-ep-head">
            <h2 className="detail-heading">Серии</h2>
            {seasons.length > 1 ? (
              <div className="detail-seasons scroll-row" role="tablist" aria-label="Сезоны">
                {seasons.map(([s, list]) => (
                  <Chip key={s} role="tab" aria-selected={season === s} aria-label={`Сезон ${s}, серий: ${list.length}`} onClick={() => setSeason(s)}>
                    Сезон {s}
                  </Chip>
                ))}
              </div>
            ) : null}
          </div>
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
                    <EpisodeStill src={ep.still_url ?? null} fallback={backdrop} ratio={ratio} />
                    <span className="detail-ep__index" aria-hidden="true">{ep.episode}</span>
                    <span className="detail-ep__body">
                      <span className="detail-ep__name">
                        {episodeTitle(ep, lang)}
                      </span>
                      <span className="detail-ep__meta">
                        {active && <span className="detail-ep__tag">Вы остановились здесь</span>}
                        {ratio >= 0.97 && (
                          <span className="detail-ep__tag detail-ep__tag--done">
                            <Check size={14} strokeWidth={2.6} aria-hidden="true" /> Просмотрено
                          </span>
                        )}
                        {metaBits.map((bit) => (
                          <span key={bit}>{bit}</span>
                        ))}
                      </span>
                      {epSyn && <span className="detail-ep__syn">{epSyn}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {trailerVideos.length > 0 && (
        <section className="detail-section" aria-label="Трейлеры и видео">
          <div className="rail__head">
            <h2 className="detail-heading">Трейлеры и видео</h2>
          </div>
          <div className="detail-videos">
            {trailerVideos.slice(0, 4).map((v) => (
              <a key={v.key} className="detail-video" href={`https://www.youtube.com/watch?v=${encodeURIComponent(v.key)}`} target="_blank" rel="noopener noreferrer">
                <VideoThumb videoKey={v.key} />
                <span className="detail-video__name">{v.name || "Трейлер"}</span>
                <span className="detail-video__meta">
                  YouTube{v.language ? `, ${v.language.toUpperCase()}` : ""} <ExternalLink size={13} aria-hidden="true" />
                </span>
              </a>
            ))}
          </div>
        </section>
      )}

      {castList.length > 0 && (
        <section className="detail-section" aria-label="В ролях">
          <div className="rail__head">
            <h2 className="detail-heading">В ролях</h2>
          </div>
          <ul className={cn("detail-cast", !castList.some((c) => c.profile_url) && "detail-cast--names")}>
            {castList.slice(0, 18).map((c, i) => (
              <li key={`${c.name}-${i}`} className="detail-actor">
                {castList.some((x) => x.profile_url) && (
                  <span className="detail-actor__photo" aria-hidden="true">
                    {c.profile_url ? <img src={c.profile_url} alt="" loading="lazy" /> : (c.name || "?").trim().slice(0, 1)}
                  </span>
                )}
                <span className="detail-actor__name">{c.name}</span>
                {c.character && <span className="detail-actor__role">{c.character}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {related.length > 0 && (
        <Rail className="detail-section" title="Похожие" action={<a className="link-quiet home-more" href="#/catalog">Весь каталог</a>}>
          {related.slice(0, 12).map((t) => (
            <TitleCard key={t.id} title={t} lang={lang} />
          ))}
        </Rail>
      )}
      </div>

      <Sheet open={ratingOpen} onClose={() => !ratingSaving && setRatingOpen(false)} title={`Оценить «${name}»`} footer={
        <div className="detail-rate__foot">
          {myRating && <Button variant="quiet" onClick={() => void saveRating(null)} disabled={ratingSaving}>Убрать оценку</Button>}
          <Button onClick={() => setRatingOpen(false)} disabled={ratingSaving}>Закрыть</Button>
        </div>
      }>
        <p className="detail-rate__hint">Оценка влияет на рекомендации для вас.</p>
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

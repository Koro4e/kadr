import { useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from "react";
import { Bookmark, Check, Pause, Play } from "lucide-react";
import type { LabTitle, LabVariantProps } from "../types";
import { synopsisOf } from "../data";
import {
  byRating,
  collectionByName,
  collections,
  genreOf,
  kindOf,
  lengthOf,
  newestOf,
  pick,
  pluralFiles,
  pluralTitles,
  popularNames,
  resumeEntries,
  resumeMeta,
  scoreOf,
} from "./model";
import { RailArrows } from "./RailArrows";
import { scrollRootTop, useEmblaRail, useFavorites } from "./rail";
import "./rw4.css";

type ChannelId = "popular" | "movies" | "series" | "night" | "family" | "mine";
type Session = { name: string; playing: boolean } | null;

const channels: { id: ChannelId; label: string }[] = [
  { id: "popular", label: "Популярное" },
  { id: "movies", label: "Фильмы" },
  { id: "series", label: "Сериалы" },
  { id: "night", label: "Ночной сеанс" },
  { id: "family", label: "Семейное" },
  { id: "mine", label: "Моё" },
];

function Rw4Shelf({
  kicker,
  title,
  subtitle,
  items,
  wide,
  velvet,
  favorites,
  onFocus,
}: {
  kicker: string;
  title: string;
  subtitle: string;
  items: LabTitle[];
  wide?: boolean;
  velvet?: boolean;
  favorites: string[];
  onFocus: (item: LabTitle) => void;
}) {
  const rail = useEmblaRail();
  return (
    <section className={`rw4-shelf${velvet ? " rw4-shelf--velvet" : ""}`} aria-label={title}>
      <div className="rw4-shelf__head">
        <div>
          <p className="rw4-shelf__kicker">{kicker}</p>
          <h2 className="rw4-shelf__title">{title}</h2>
          <p className="rw4-shelf__sub">{subtitle}</p>
        </div>
        <RailArrows
          className="rw4-arrows rw4-arrows--shelf"
          label={title}
          canPrev={rail.canPrev}
          canNext={rail.canNext}
          onPrev={rail.prev}
          onNext={rail.next}
        />
      </div>
      <div className={`rw4-rail${wide ? " rw4-rail--wide" : ""}`} ref={rail.viewportRef}>
        <div className="rw4-track">
          {items.map((item) => {
            const saved = favorites.includes(item.title);
            return (
              <button
                key={item.id}
                type="button"
                className={`rw4-railcard${wide ? " rw4-railcard--wide" : ""}`}
                onClick={() => onFocus(item)}
                aria-label={`${item.title}: показать на витрине`}
              >
                <span className="rw4-railcard__art">
                  <img
                    src={wide ? (item.backdrop ?? item.poster) : item.poster}
                    alt=""
                    loading="lazy"
                    aria-hidden="true"
                  />
                  <span className="rw4-railcard__score" aria-hidden="true">
                    ★ {scoreOf(item)}
                  </span>
                  {saved && (
                    <span className="rw4-railcard__saved" aria-hidden="true">
                      <Check size={12} />
                    </span>
                  )}
                  {wide && (
                    <span className="rw4-railcard__overlay" aria-hidden="true">
                      <span className="rw4-railcard__wide-title">{item.title}</span>
                    </span>
                  )}
                </span>
                {!wide && (
                  <>
                    <span className="rw4-railcard__name">{item.title}</span>
                    <span className="rw4-railcard__meta">
                      {item.year} · {kindOf(item)}
                    </span>
                  </>
                )}
                {wide && (
                  <span className="rw4-railcard__wide-meta">
                    {item.year} · {genreOf(item)} · {lengthOf(item)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function Rw4({ titles }: LabVariantProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { favorites, has, toggle } = useFavorites(titles);
  const [channel, setChannel] = useState<ChannelId>("popular");
  const [active, setActive] = useState(0);
  const [session, setSession] = useState<Session>(null);

  const night = collectionByName("Ночной сеанс") ?? collections[3];
  const family = collectionByName("Семейное") ?? collections[2];

  const popularList = useMemo(() => pick(titles, popularNames), [titles]);
  const movieList = useMemo(
    () => byRating(titles.filter((item) => item.kind === "movie")),
    [titles],
  );
  const seriesList = useMemo(
    () => byRating(titles.filter((item) => item.kind === "series")),
    [titles],
  );
  const nightList = useMemo(() => pick(titles, night.names), [titles, night]);
  const familyList = useMemo(() => pick(titles, family.names), [titles, family]);
  const mineList = useMemo(() => pick(titles, favorites), [titles, favorites]);
  const fresh = useMemo(() => newestOf(titles, 13), [titles]);
  const entries = useMemo(() => resumeEntries(titles), [titles]);

  const queue = useMemo(() => {
    if (channel === "movies") return movieList;
    if (channel === "series") return seriesList;
    if (channel === "night") return nightList;
    if (channel === "family") return familyList;
    if (channel === "mine") return mineList;
    return popularList;
  }, [channel, popularList, movieList, seriesList, nightList, familyList, mineList]);

  const safeIndex = Math.min(active, Math.max(0, queue.length - 1));
  const item = queue[safeIndex];
  const entry = item ? entries.find((candidate) => candidate.item.title === item.title) : undefined;
  const activeSession = item && session?.name === item.title ? session : null;
  const saved = item ? has(item.title) : false;
  const channelLabel = channels.find((entryItem) => entryItem.id === channel)?.label ?? "";

  const chooseChannel = (next: ChannelId) => {
    setChannel(next);
    setActive(0);
  };
  const step = (delta: number) => {
    if (queue.length === 0) return;
    setActive(Math.max(0, Math.min(queue.length - 1, safeIndex + delta)));
  };
  const toggleSession = (title: string) => {
    setSession((current) => {
      if (!current || current.name !== title) return { name: title, playing: true };
      return { name: title, playing: !current.playing };
    });
  };
  const focusTitle = (target: LabTitle) => {
    const list = target.kind === "series" ? seriesList : movieList;
    const nextChannel: ChannelId = target.kind === "series" ? "series" : "movies";
    const index = list.findIndex((candidate) => candidate.id === target.id);
    setChannel(nextChannel);
    setActive(Math.max(0, index));
    scrollRootTop(rootRef.current);
  };
  const handleStageKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      step(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      step(1);
    }
  };

  return (
    <div className="rwv-root rwv-rw4" ref={rootRef}>
      <header className="rw4-top">
        <button type="button" className="rw4-brand" onClick={() => scrollRootTop(rootRef.current)}>
          KADR <span>полка</span>
        </button>
        <div className="rw4-tabs" role="group" aria-label="Каналы витрины">
          {channels.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className="rw4-tab"
              aria-pressed={channel === tab.id}
              onClick={() => chooseChannel(tab.id)}
            >
              {tab.label}
              {tab.id === "mine" && favorites.length > 0 && (
                <span className="rw4-tab__count">{favorites.length}</span>
              )}
            </button>
          ))}
        </div>
        <span className="rw4-top__status">{pluralTitles(titles.length)} · локально</span>
      </header>

      <section
        className="rw4-stage"
        aria-label="Витрина канала"
        onKeyDown={handleStageKey}
        tabIndex={-1}
      >
        <div className="rw4-stage__deck" aria-hidden="false">
          {queue.length > 0 ? (
            <div className="rw4-deck">
              {queue.map((queued, index) => {
                const offset = index - safeIndex;
                const distance = Math.abs(offset);
                if (distance > 3) return null;
                const isActive = offset === 0;
                return (
                  <button
                    key={queued.id}
                    type="button"
                    className={`rw4-card${isActive ? " is-active" : ""}`}
                    style={
                      {
                        "--o": offset,
                        "--a": distance,
                        zIndex: 50 - distance,
                      } as CSSProperties
                    }
                    onClick={() => {
                      if (isActive) toggleSession(queued.title);
                      else setActive(index);
                    }}
                    aria-label={
                      isActive
                        ? `${queued.title}: ${activeSession?.playing ? "поставить на паузу" : "начать просмотр"}`
                        : `${queued.title}: выбрать`
                    }
                    aria-current={isActive ? "true" : undefined}
                  >
                    <img
                      className="rw4-card__img"
                      src={queued.poster}
                      alt=""
                      loading={distance <= 1 ? "eager" : "lazy"}
                      draggable={false}
                    />
                    {distance <= 2 && (
                      <span className="rw4-card__reflect" aria-hidden="true">
                        <img src={queued.poster} alt="" draggable={false} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="rw4-empty-deck">
              <span>Здесь появятся ваши отметки</span>
            </div>
          )}
        </div>

        <div className="rw4-stage__info">
          {item ? (
            <>
              <p className="rw4-kicker">
                {channelLabel} · {safeIndex + 1} из {queue.length}
              </p>
              <h1 className="rw4-title">{item.title}</h1>
              <p className="rw4-meta">
                {item.year} · {kindOf(item)} · {genreOf(item)} · {lengthOf(item)} ·{" "}
                <span className="rw4-meta__score">★ {scoreOf(item)}</span>
              </p>
              <p className="rw4-syn">{synopsisOf(item, 168)}</p>
              {entry && (
                <div className="rw4-resume">
                  <span className="rw4-resume__text">{resumeMeta(entry)}</span>
                  <div className="rw4-resume__bar" aria-hidden="true">
                    <span style={{ width: `${entry.progress}%` }} />
                  </div>
                </div>
              )}
              {activeSession && (
                <p className="rw4-status" role="status">
                  <span className={`rw4-status__dot${activeSession.playing ? " is-live" : ""}`} />
                  {activeSession.playing ? "Идёт показ" : "Пауза"} · локальный файл · демо
                </p>
              )}
              <div className="rw4-actions">
                <button
                  type="button"
                  className="rw4-play"
                  onClick={() => toggleSession(item.title)}
                >
                  {activeSession?.playing ? (
                    <Pause size={16} aria-hidden="true" />
                  ) : (
                    <Play size={16} fill="currentColor" aria-hidden="true" />
                  )}
                  {activeSession ? (activeSession.playing ? "Пауза" : "Продолжить") : entry ? "Продолжить просмотр" : "Смотреть"}
                </button>
                <button
                  type="button"
                  className="rw4-save"
                  onClick={() => toggle(item.title)}
                  aria-pressed={saved}
                >
                  <Bookmark size={16} aria-hidden="true" />
                  {saved ? "В списке" : "В список"}
                </button>
                <RailArrows
                  className="rw4-arrows rw4-arrows--stage"
                  label="Витрина"
                  canPrev={safeIndex > 0}
                  canNext={safeIndex < queue.length - 1}
                  onPrev={() => step(-1)}
                  onNext={() => step(1)}
                />
              </div>
            </>
          ) : (
            <>
              <p className="rw4-kicker">Моё · {channelLabel}</p>
              <h1 className="rw4-title">Список пока пуст</h1>
              <p className="rw4-syn">
                Отметьте фильм или сериал закладкой — он появится здесь и на витрине «Моё».
                Вся библиотека уже лежит на устройстве.
              </p>
              <div className="rw4-actions">
                <button
                  type="button"
                  className="rw4-play"
                  onClick={() => chooseChannel("popular")}
                >
                  Смотреть Популярное
                </button>
              </div>
            </>
          )}
        </div>
      </section>

      <Rw4Shelf
        kicker="Свежие поступления"
        title="Новинки"
        subtitle={`${fresh.length} историй 2019–2024 годов`}
        items={fresh}
        favorites={favorites}
        onFocus={focusTitle}
      />

      <Rw4Shelf
        kicker="После десяти"
        title="Ночной сеанс"
        subtitle={night.tagline}
        items={nightList}
        wide
        velvet
        favorites={favorites}
        onFocus={focusTitle}
      />

      <Rw4Shelf
        kicker="Большой зал"
        title="Фильмы"
        subtitle={`${movieList.length} фильмов · по рейтингу`}
        items={movieList}
        favorites={favorites}
        onFocus={focusTitle}
      />

      <Rw4Shelf
        kicker="Долгие вечера"
        title="Сериалы"
        subtitle={`${seriesList.length} сериалов · по рейтингу`}
        items={seriesList}
        favorites={favorites}
        onFocus={focusTitle}
      />

      <footer className="rw4-foot">
        <span>
          KADR · {pluralTitles(titles.length)} · {pluralFiles(titles.length)} на устройстве
        </span>
        <span>Навигация: ← → на витрине · клик по обложке</span>
      </footer>
    </div>
  );
}

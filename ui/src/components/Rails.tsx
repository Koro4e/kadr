import { Play, RotateCcw, PlayCircle } from "lucide-react";
import { Rail } from "./Rail";
import { HeroBackdrop } from "../Artwork";

/** API contract of GET /api/home/rails (task-61, F2). */
export type RailProgress = { position: number; duration: number; percent: number };
export type RailEpisode = {
  id: string;
  season: number;
  episode: number;
  title: string;
  title_en?: string | null;
  runtime_minutes?: number | null;
  air_date?: string | null;
  remaining_min: number;
};
export type RailItem = {
  title_id: string;
  kind: "movie" | "series";
  title: string;
  name_en?: string | null;
  year?: number | null;
  rating?: number | null;
  runtime_minutes?: number | null;
  poster?: string | null;
  backdrop?: string | null;
  progress: RailProgress;
  episode: RailEpisode | null;
  remaining_min: number;
  action: "episode" | "resume" | "start";
  updated_at?: string | null;
};
export type HomeRail = { id: "next_up" | "finish" | "start" | "revisit" | string; items: RailItem[] };

type Labels = {
  next_up: { kicker: string; title: string; note: string };
  finish: { kicker: string; title: string; note: string };
  start: { kicker: string; title: string; note: string };
  revisit: { kicker: string; title: string; note: string };
};

const RAIL_ORDER: (keyof Labels)[] = ["next_up", "finish", "start", "revisit"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}
export function episodeCode(ep: { season: number; episode: number }): string {
  return `S${pad2(ep.season)}E${pad2(ep.episode)}`;
}
/** «осталось ~42 мин» / «about 42 min left»; 0 → пусто. */
export function remainingPhrase(min: number, ru: boolean): string {
  if (!Number.isFinite(min) || min <= 0) return "";
  return ru ? `осталось ~${min} мин` : `about ${min} min left`;
}
function pctText(p: number): string {
  return `${Math.round(Math.max(0, Math.min(100, p)))}%`;
}

/** Card for one smart-rail item. Film cards use a poster (2:3), series cards a still (16:9). */
export function RailShelfCard(props: {
  item: RailItem;
  railId: string;
  dataRow: number;
  id: string;
  ru: boolean;
  onActivate: (item: RailItem) => void;
}) {
  const { item, railId, dataRow, id, ru } = props;
  const isSeries = item.kind === "series";
  const ep = item.episode;
  const pct = Math.max(0, Math.min(100, Number(item.progress?.percent) || 0));
  const remaining = remainingPhrase(item.remaining_min, ru);
  const localizedTitle = ru ? item.title : item.name_en || item.title;
  const epTitle = ep ? (ru ? ep.title : ep.title_en || ep.title) : "";
  const badge = ep ? episodeCode(ep) : isSeries ? (ru ? "Сериал" : "Series") : ru ? "Фильм" : "Film";
  const actionText =
    item.action === "episode"
      ? ru
        ? "Смотреть серию"
        : "Play episode"
      : item.action === "resume"
        ? ru
          ? "Продолжить"
          : "Resume"
        : railId === "revisit"
          ? ru
            ? "Пересмотреть"
            : "Watch again"
          : ru
            ? "Начать"
            : "Start";
  const metaBits = [item.year ? String(item.year) : "", item.rating != null ? item.rating.toFixed(1) : ""].filter(Boolean);
  const aria = [localizedTitle, ep ? `${episodeCode(ep)} ${epTitle}`.trim() : "", actionText, remaining, pct > 0 ? pctText(pct) : ""]
    .filter(Boolean)
    .join(", ");
  const art = isSeries
    ? item.backdrop || item.poster
    : item.poster || item.backdrop;
  return (
    <button
      id={id}
      type="button"
      data-row={dataRow}
      className={"nx-srail-card nx-card srail-card " + (isSeries ? "is-still" : "is-poster") + " rail-" + railId}
      aria-label={aria}
      onClick={() => props.onActivate(item)}
    >
      <span className="srail-art">
        {art ? (
          isSeries ? (
            <HeroBackdrop backdrop={art} poster={item.poster} />
          ) : (
            <img className="srail-img" src={art} alt="" loading="lazy" decoding="async" />
          )
        ) : (
          <span className="srail-fallback" aria-hidden="true">
            {item.title.slice(0, 1).toUpperCase()}
          </span>
        )}
        <span className="srail-veil" aria-hidden="true" />
        <span className="srail-top">
          <span className="srail-badge">{badge}</span>
          {pct > 0 && item.action === "resume" && (
            <span className="srail-pct" aria-hidden="true">
              {pctText(pct)}
            </span>
          )}
        </span>
        <span className="srail-playbutton" aria-hidden="true">
          {item.action === "resume" ? (
            <Play fill="currentColor" strokeWidth={0} size={15} />
          ) : item.action === "start" && railId === "revisit" ? (
            <RotateCcw size={15} />
          ) : (
            <PlayCircle size={17} />
          )}
        </span>
      </span>
      <span className="srail-body">
        <span className="srail-title">{localizedTitle}</span>
        {ep ? (
          <span className="srail-ep">
            {epTitle || `${ru ? "Серия" : "Episode"} ${ep.episode}`}
          </span>
        ) : (
          metaBits.length > 0 && <span className="srail-meta">{metaBits.join(" · ")}</span>
        )}
        <span className="srail-foot">
          {remaining && <span className="srail-remaining">{remaining}</span>}
          <span className="srail-action">{actionText}</span>
        </span>
        {pct > 0 && (
          <span
            className="srail-track"
            role="progressbar"
            aria-label={ru ? "Просмотрено" : "Watched"}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(pct)}
          >
            <i style={{ width: pct + "%" }} />
          </span>
        )}
      </span>
    </button>
  );
}

/**
 * Smart shelves (task-61): «Следующая серия», «Досмотреть», «Начать сериал», «Давно не смотрели».
 * Empty (or unknown) shelves are omitted; data comes from GET /api/home/rails.
 */
export function SmartRails(props: {
  rails: HomeRail[];
  t: (en: string, ru: string) => string;
  ru: boolean;
  startRow: number;
  onActivate: (item: RailItem) => void;
}) {
  const { rails, t, ru, startRow, onActivate } = props;
  const labels: Labels = {
    next_up: {
      kicker: t("Up next", "Дальше по сериалу"),
      title: t("Next episode", "Следующая серия"),
      note: t("Exactly where you left off — the next episode is already picked.", "С того места, где вы остановились: нужная серия уже выбрана."),
    },
    finish: {
      kicker: t("Almost there", "Почти у цели"),
      title: t("Finish watching", "Досмотреть"),
      note: t("Films you have started and haven't finished yet.", "Фильмы, которые начаты, но ещё не досмотрены."),
    },
    start: {
      kicker: t("New in your library", "Есть в библиотеке"),
      title: t("Start a series", "Начать сериал"),
      note: t("Series from your library that you haven't started yet.", "Сериалы из вашей библиотеки, которые вы ещё не начинали."),
    },
    revisit: {
      kicker: t("Long time no see", "Давно не виделись"),
      title: t("Haven't watched in a while", "Давно не смотрели"),
      note: t("Titles you haven't touched in 30 days or more.", "То, к чему вы не прикасались 30 дней и больше."),
    },
  };
  const ordered = RAIL_ORDER.map((key) => ({ key, rail: rails.find((r) => r.id === key) })).filter(
    (entry): entry is { key: keyof Labels; rail: HomeRail } => Boolean(entry.rail && entry.rail.items.length > 0),
  );
  if (ordered.length === 0) return null;
  return (
    <>
      {ordered.map(({ key, rail }, shelfIndex) => {
        const copy = labels[key];
        return (
          <Rail
            key={key}
            id={"rails-" + key}
            kicker={copy.kicker}
            title={copy.title}
            note={copy.note}
            prevLabel={t("Scroll back", "Прокрутить назад")}
            nextLabel={t("Scroll forward", "Прокрутить вперёд")}
            className={"rail-smart rail-smart-" + key}
          >
            {rail.items.map((item, index) => (
              <RailShelfCard
                key={item.title_id}
                item={item}
                railId={key}
                ru={ru}
                dataRow={Number((startRow + shelfIndex * 0.1).toFixed(1))}
                id={"rails-" + key + "-" + index}
                onActivate={onActivate}
              />
            ))}
          </Rail>
        );
      })}
    </>
  );
}

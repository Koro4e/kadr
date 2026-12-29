import { Play } from "lucide-react";
import type { Lang } from "../data";
import type { RailCard } from "../model";
import { HeroBackdrop, PosterArt } from "../Artwork";

type CardProps = {
  card: RailCard;
  dataRow: number;
  onOpen: (card: RailCard) => void;
  /** Continue watching: pressing the card picks up the saved position. */
  onResume?: (card: RailCard) => void;
  lang: Lang;
  ru: boolean;
  id?: string;
  eager?: boolean;
};

const toneClass = (card: RailCard) => (card.source === "tmdb" ? " is-remote" : " is-local");

/** «Пропуск» на корешке билета: появляется на hover/focus (чисто визуальный слой, aria-hidden). */
function Pass({ label }: { label: string }) {
  return (
    <span className="nx-go" aria-hidden="true">
      <span className="nx-go__text">{label}</span>
      <span className="nx-go__arr">→</span>
    </span>
  );
}

/**
 * task-74: тонкая полоса прогресса на карточке (3px у нижнего края постера/кадра) с ARIA.
 * Показывается только при реальном прогрессе (pct > 0 — в карточки попадает лишь inProgress, т.е. 0 < ratio < 1).
 * role="progressbar" живёт внутри кнопки-карточки и остаётся отдельным узлом в дереве доступности Chrome
 * (проверено через Accessibility.getFullAXTree: progressbar «Просмотрено» + valuemin/max/now/valuetext).
 */
function CardProgress(props: { className: "pcard-progress" | "scard-track"; pct: number; label: string }) {
  const { className, pct, label } = props;
  if (!(pct > 0)) return null;
  return (
    <span
      className={className}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      aria-valuetext={`${pct}%`}
    >
      <i style={{ width: pct + "%" }} />
    </span>
  );
}

/**
 * «Новинка» — свежий релиз, а не новое поступление: год выхода не старше
 * прошлого (2025/2026 при текущем 2026). Нужны подтверждённые метаданные:
 * TMDB-карточка (source tmdb) или локальный тайтл, обогащённый TMDB
 * (enriched). Год из имени непробогащенного файла («Big Buck Bunny 2024 720p»)
 * и поступления из «Новое в библиотеке» бейдж не получают.
 */
export function isFreshRelease(card: Pick<RailCard, "source" | "year" | "enriched">, now: Date = new Date()): boolean {
  if (card.source !== "tmdb" && card.enriched !== true) return false;
  const year = Number(String(card.year || "").slice(0, 4));
  if (!Number.isInteger(year) || year < 1900) return false;
  return year >= now.getFullYear() - 1;
}

/**
 * «Афиша»: билетная карточка-постер 2:3 + корешок с названием, метой и «пропуском».
 * Разметка: новые классы `.nx-pcard*` рядом со старыми хуками `.pcard*` (shared element, тесты).
 */
export function PosterCard({ card, dataRow, onOpen, lang, id }: CardProps) {
  const pct = Math.round(Math.max(0, Math.min(100, card.progressPct ?? 0)));
  const progressLabel = lang === "ru" ? "Просмотрено" : "Watched";
  const remote = card.source === "tmdb";
  const fresh = isFreshRelease(card);
  const freshLabel = lang === "ru" ? "Новинка" : "New release";
  const openLabel = lang === "ru" ? "Открыть" : "Open";
  const aria = [
    card.title,
    card.year || "",
    card.rating != null ? card.rating.toFixed(1) : "",
    fresh ? freshLabel : "",
    remote ? "TMDB" : "",
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <button
      id={id}
      type="button"
      data-row={dataRow}
      data-card-key={card.key}
      className={"nx-pcard pcard nx-card" + toneClass(card)}
      aria-label={aria}
      onClick={() => onOpen(card)}
    >
      <span className="pcard-art nx-pcard__art">
        <PosterArt poster={card.poster} title={card.title} year={card.year} kind={card.kind} lang={lang} />
        {card.rank != null && (
          <span className="pcard-rank nx-pcard__rank" aria-hidden="true">
            {String(card.rank).padStart(2, "0")}
          </span>
        )}
        {fresh && (
          <span className="pcard-fresh nx-stamp" aria-hidden="true">
            {freshLabel}
          </span>
        )}
        <CardProgress className="pcard-progress" pct={pct} label={progressLabel} />
      </span>
      <span className="pcard-info nx-stub">
        <b className="pcard-title nx-stub__title">{card.title}</b>
        <span className="pcard-meta nx-meta">
          {card.rating != null && <span className="pcard-rate">{card.rating.toFixed(1)}</span>}
          <span className="pcard-meta-text">{card.meta}</span>
          {remote && <span className="pcard-src">TMDB</span>}
        </span>
        {card.progressText && <span className="pcard-progress-text">{card.progressText}</span>}
        <Pass label={openLabel} />
      </span>
    </button>
  );
}

/**
 * «Продолжить просмотр»: кадр 16:9 с нижним градиентом, штамп серии/типа, кнопка Play и
 * тонкая полоса прогресса; под кадром — билетный корешок с названием и метой.
 */
export function StillCard({ card, dataRow, onOpen, onResume, ru, id }: CardProps) {
  const pct = Math.round(Math.max(0, Math.min(100, card.progressPct ?? 0)));
  const progressLabel = ru ? "Просмотрено" : "Watched";
  const kind = card.kind === "series" ? (ru ? "Сериал" : "Series") : ru ? "Фильм" : "Film";
  const fresh = isFreshRelease(card);
  const freshLabel = ru ? "Новинка" : "New release";
  const resumeLabel = ru ? "Продолжить" : "Resume";
  const metaBits = [kind, card.year].filter(Boolean).join(" · ");
  const aria = [card.title, fresh ? freshLabel : "", card.episode, card.remainingText || card.remaining || ""].filter(Boolean).join(", ");
  const resume = onResume ?? onOpen;
  return (
    <button
      id={id}
      type="button"
      data-row={dataRow}
      data-card-key={card.key}
      className="nx-scard scard nx-card"
      aria-label={aria}
      onClick={() => resume(card)}
    >
      <span className="scard-art nx-scard__art">
        <HeroBackdrop backdrop={card.backdrop} poster={card.poster} />
        <span className="scard-veil" aria-hidden="true" />
        <span className="scard-top">
          <span className="scard-episode">{card.episode || kind}</span>
          {fresh && (
            <span className="scard-fresh nx-stamp" aria-hidden="true">
              {freshLabel}
            </span>
          )}
        </span>
        <span className="scard-play" aria-hidden="true">
          <Play fill="currentColor" strokeWidth={0} />
        </span>
        {/* Polish · на карточке — точная строка из duration и position («осталось 16 с», «осталось 2 мин»);
            старый округлённый «N мин осталось» остаётся запасным для карточек без remainingText. */}
        {(card.remainingText || card.remaining) && (
          <span className="scard-remaining">{card.remainingText || card.remaining}</span>
        )}
        {/* task-74: полоса — только при прогрессе; у карточек без прогресса узла нет вовсе. */}
        <CardProgress className="scard-track" pct={pct} label={progressLabel} />
      </span>
      <span className="scard-info nx-stub">
        <b className="scard-title nx-stub__title">{card.title}</b>
        <span className="scard-meta nx-meta">
          {metaBits && <span className="scard-meta-text">{metaBits}</span>}
          {pct > 0 && <span className="scard-percent">{pct}%</span>}
        </span>
        <Pass label={resumeLabel} />
      </span>
    </button>
  );
}

/**
 * «Сейчас обсуждают»: крупный номер (Unbounded 700, 44px) внизу кадра 16:9 + тот же билетный корешок.
 */
export function TrendCard({ card, dataRow, onOpen, ru, id }: CardProps) {
  const remote = card.source === "tmdb";
  const kind = card.kind === "series" ? (ru ? "Сериал" : "Series") : ru ? "Фильм" : "Film";
  const openLabel = ru ? "Открыть" : "Open";
  const aria = [card.title, kind, card.year, remote ? "TMDB" : ""].filter(Boolean).join(", ");
  return (
    <button
      id={id}
      type="button"
      data-row={dataRow}
      data-card-key={card.key}
      className={"nx-tcard tcard nx-card" + toneClass(card)}
      aria-label={aria}
      onClick={() => onOpen(card)}
    >
      <span className="tcard-art nx-tcard__art">
        <HeroBackdrop backdrop={card.backdrop} poster={card.poster} />
        <span className="tcard-veil" aria-hidden="true" />
        <span className="tcard-rank nx-tcard__rank" aria-hidden="true">
          {String(card.rank ?? 0).padStart(2, "0")}
        </span>
        <span className="tcard-tag nx-tcard__tag">
          {remote ? "TMDB · " : ""}
          {kind}
        </span>
      </span>
      <span className="tcard-body nx-stub">
        <span className="tcard-line">
          <b className="tcard-title nx-stub__title">{card.title}</b>
          {card.rating != null && (
            <span className="tcard-rating">{card.rating.toFixed(1)}</span>
          )}
        </span>
        <span className="tcard-meta nx-meta">{card.meta}</span>
        <Pass label={openLabel} />
      </span>
    </button>
  );
}

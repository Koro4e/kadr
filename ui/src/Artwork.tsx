import { useState } from "react";

type PosterArtProps = {
  poster?: string | null;
  title: string;
  year?: string;
  kind: "movie" | "series";
  lang: "ru" | "en";
};

/**
 * Постер с честным типографским фолбэком: если арт нет или он не загрузился —
 * «бумажная обложка» (Unbounded-монограмма + название + выходные данные в моно), а не тёмный градиент.
 * Классы `.art-img` / `.art-fallback` / `.art-fallback-title` / `.art-fallback-foot` сохранены.
 */
export function PosterArt({ poster, title, year, kind, lang }: PosterArtProps) {
  const [failed, setFailed] = useState<string | null>(null);
  const src = poster && poster !== failed ? poster : null;
  if (src) {
    return (
      <img
        className="art-img"
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        onError={() => setFailed(src)}
      />
    );
  }
  const kindLabel =
    kind === "series"
      ? lang === "ru"
        ? "Сериал"
        : "Series"
      : lang === "ru"
        ? "Фильм"
        : "Film";
  const foot = [year, kindLabel].filter(Boolean).join(" · ");
  const clean = title.trim();
  const mark = (Array.from(clean)[0] || "K").toUpperCase();
  return (
    <div className="art-fallback nx-art-cover">
      <span className="art-fallback-mark nx-art-cover__mark" aria-hidden="true">
        {mark}
      </span>
      <span className="art-fallback-title nx-art-cover__title">{title}</span>
      {foot && <span className="art-fallback-foot nx-art-cover__foot">{foot}</span>}
    </div>
  );
}

type HeroBackdropProps = {
  backdrop?: string | null;
  poster?: string | null;
  muted?: boolean;
  variant?: "scene" | "player";
};

/**
 * Фон сцены (герой/деталка/кадр карточки). Логика приоритета прежняя: backdrop → poster → plain.
 * Классы `.scene`, `.scene-backdrop/.scene-poster/.scene-plain`, `.scene-img`, `.scene-img-poster` не меняются.
 */
export function HeroBackdrop({ backdrop, poster, muted = false, variant = "scene" }: HeroBackdropProps) {
  const [failed, setFailed] = useState<string | null>(null);
  const image = backdrop && backdrop !== failed ? backdrop : null;
  const still = !image && poster && poster !== failed ? poster : null;
  const state = image ? "backdrop" : still ? "poster" : "plain";
  const shell =
    variant === "player"
      ? `player-art player-art-${state}`
      : `scene scene-${state}${muted ? " scene-muted" : ""}`;
  return (
    <div className={shell} aria-hidden="true">
      {image && (
        <img
          className="scene-img"
          src={image}
          alt=""
          decoding="async"
          fetchPriority={variant === "scene" ? "auto" : undefined}
          draggable={false}
          onError={() => setFailed(image)}
        />
      )}
      {still && (
        <img
          className="scene-img scene-img-poster"
          src={still}
          alt=""
          decoding="async"
          draggable={false}
          onError={() => setFailed(still)}
        />
      )}
    </div>
  );
}

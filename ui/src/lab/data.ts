import raw from "./data.json";
import type { LabTitle } from "./types";

export const titles = raw as LabTitle[];

export const series = titles.filter((item) => item.kind === "series");
export const movies = titles.filter((item) => item.kind === "movie");
export const backdrops = titles.filter((item) => Boolean(item.backdrop));
export const withPosters = titles.filter((item) => Boolean(item.poster));

export const findTitle = (needle: string) =>
  titles.find((item) => item.title.toLowerCase().includes(needle.toLowerCase())) ?? titles[0];

export const featured = findTitle("Во все тяжкие");
export const second = findTitle("Дюна");
export const third = findTitle("Аркейн");

export const synopsisOf = (item: LabTitle, limit = 160) => {
  const text = item.synopsis.replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit).replace(/[,.:;\s]+\S*$/, "")}…`;
};

export const metaOf = (item: LabTitle) =>
  [item.year, item.kind === "series" ? "сериал" : "фильм", item.genres[0]]
    .filter(Boolean)
    .join(" · ");

export const ratingOf = (item: LabTitle) =>
  typeof item.rating === "number" ? item.rating.toFixed(1) : null;

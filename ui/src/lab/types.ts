import type { ComponentType } from "react";

export type LabTitle = {
  id: string;
  title: string;
  original: string;
  kind: "movie" | "series";
  year: number | string;
  rating: number | null;
  genres: string[];
  synopsis: string;
  poster: string;
  backdrop: string;
  seasons: number | null;
  runtime: number | null;
};

export type LabVariantProps = {
  titles: LabTitle[];
};

export type LabVariant = {
  id: string;
  name: string;
  pitch: string;
  stack: string[];
  Component: ComponentType<LabVariantProps>;
};

export type LabCategoryKey = "sidebar" | "hero" | "settings" | "rows";

export type LabCategory = {
  key: LabCategoryKey;
  label: string;
  caption: string;
  variants: LabVariant[];
};

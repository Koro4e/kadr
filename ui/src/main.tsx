import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./responsive.css";
import "./gallery.css";
import "./redesign.css";
import "./settings.css";
import "./player.css";
import "./subtitles.css";
import "./bookmarks.css";
import "./search-a11y.css";
import "./ux-tail.css";
import "./polish.css";
import "./collections.css";
import "./rails.css";
import "./player-extras.css";
import "./kids.css";
import "./trailers.css";
import "./plugins.css";
import "./watchlist.css";
// KADR-F1-WATCHLIST-CSS
import "./calendar.css";
import "./visual.css";   /* visual-audit task-76: reduced-transparency/contrast - last layer */
import "./atelier.css";  /* 2026-12-23 wave: «Ателье» — art direction layer (lead) */
import "./wave23/home.css";     /* owner: w23-home */
import "./wave23/detail.css";   /* owner: w23-detail */
import "./wave23/shell.css";    /* owner: w23-shell */
import "./wave23/catalog.css";  /* owner: w23-catalog */
import "./wave23/player.css";   /* owner: w23-player */
import "./wave23/overlays.css"; /* owner: w23-overlays */
import "./wave23/plugins.css";  /* owner: w23-plugins */
// KADR wave 2026-12-23 «Афиша и Зал» (full redesign) — tokens first, all layers into cascade.
import "./next/tokens.css";   /* lead: paper/hall tokens, fonts, motion, radii */
import "./next/base.css";     /* lead: document, focus ring, type utils, buttons, nx-rise */
import "./next/topbar.css";  /* lead: шапка-программа */
import "./next/shell.css";   /* owner: nx-shell */
import "./next/home.css";    /* owner: nx-home */
import "./next/detail.css";  /* owner: nx-detail */
import "./next/catalog.css"; /* owner: nx-catalog */
import "./next/overlays.css";/* owner: nx-overlays */
import "./next/plugins.css"; /* owner: nx-plugins */
import "./next/player.css";  /* owner: nx-player */
import "./next/cards.css";   /* owner: nx-cards */
import "./next/settings.css";/* owner: nx-settings */
import "./next/modals.css";  /* owner: nx-modals */
import "./v9/kadr-v9.css";   /* v9 · концепт 7 v8: графит/серебро/стекло — последний слой */
import "./v9/kadr-v9-extra.css"; /* v9 · добивка старых «бумажных» виджетов */
import "./v9/kadr-v9-final.css"; /* v9 · финальная типографика и атмосфера */
import App from "./App";

/* v9: «Экран» — скин включается на <html> до первого кадра, чтобы не мигнуть светлой бумагой. */
document.documentElement.classList.add("v9");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);

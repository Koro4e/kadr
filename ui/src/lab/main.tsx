import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/manrope";
import "@fontsource/prata/400.css";
import "@fontsource/pt-serif/400.css";
import "./lab.css";
import "./sidebar/sidebar.css";
import "./hero/hero.css";
import "./settings/settings.css";
import "./rows/rows.css";
import Lab from "./Lab";

createRoot(document.getElementById("lab-root")!).render(
  <StrictMode>
    <Lab />
  </StrictMode>,
);

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../fonts.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/shell.css";
import "./styles/home.css";
import "./styles/catalog.css";
import "./styles/search.css";
import "./styles/detail.css";
import "./styles/player.css";
import "./styles/my.css";
import "./styles/settings.css";
import "./styles/tv.css";
import "./styles/source-picker.css";
import { initTheme } from "./lib/prefs";
import App from "./App";

initTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

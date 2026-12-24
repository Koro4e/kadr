// Wire the v9 remote d-pad into remote.ts (nav_* → window event) and App (useV9RemoteNav).
import fs from "node:fs";
const here = new URL(".", import.meta.url);
const remoteFile = new URL("../remote.ts", import.meta.url);
let r = fs.readFileSync(remoteFile, "utf8").replace(/\r\n/g, "\n");
if (!r.includes("kadr:remote-nav")) {
  const anchor = `                case "stop": a.stop(); break;`;
  if (!r.includes(anchor)) { console.error("MISS: stop case"); process.exitCode = 1; }
  else {
    r = r.replace(anchor, anchor + `
                case "nav_up":
                case "nav_down":
                case "nav_left":
                case "nav_right":
                case "nav_ok":
                case "nav_back":
                case "nav_home":
                  window.dispatchEvent(new CustomEvent("kadr:remote-nav", { detail: { action: c.action, seq: c.seq } }));
                  break;`);
    fs.writeFileSync(remoteFile, r);
    console.log("remote.ts patched");
  }
} else console.log("remote.ts already patched");

const appFile = new URL("../App.tsx", import.meta.url);
let a = fs.readFileSync(appFile, "utf8").replace(/\r\n/g, "\n");
if (!a.includes("useV9RemoteNav")) {
  const imp = `import { V9Settings } from "./components/V9Settings";`;
  if (!a.includes(imp)) { console.error("MISS: V9Settings import"); process.exitCode = 1; }
  else {
    a = a.replace(imp, imp + `\nimport { useV9RemoteNav } from "./v9/v9-remote-nav";`);
    const hookAnchor = `  /** v9: глобальный поиск из левой панели — локальный каталог + TMDB. */`;
    if (!a.includes(hookAnchor)) { console.error("MISS: hook anchor"); process.exitCode = 1; }
    else {
      a = a.replace(hookAnchor, `  /** v9: навигация с телефонного пульта (nav_up/down/left/right/ok/back/home). */
  useV9RemoteNav();
` + hookAnchor);
      fs.writeFileSync(appFile, a);
      console.log("App.tsx patched");
    }
  }
} else console.log("App.tsx already patched");

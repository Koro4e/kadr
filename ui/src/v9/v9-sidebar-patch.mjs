// v9 sidebar + search overlay wiring. Idempotent. Uses external snippet files.
import fs from "node:fs";
const here = new URL(".", import.meta.url);
const file = new URL("../App.tsx", import.meta.url);
let src = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const before = src;
const must = (c, n) => { if (!c) { console.error("MISS:", n); process.exitCode = 1; } };
const extraIcons = `
  Clapperboard,
  Home,
  Film,
  Tv,
  Puzzle,
  Search,
  LibraryBig,
  LoaderCircle,`;

/* 1. state */
const st = `    [v9Query, setV9Query] = useState(""),`;
must(src.includes(st), "v9 state");
if (src.includes(st) && !src.includes("setV9SearchOpen")) {
  src = src.replace(st, st + `\n    [v9SearchOpen, setV9SearchOpen] = useState(false),`);
}

/* 2. icons */
const iconAnchor = `  FolderOpen,\n} from "lucide-react";`;
must(src.includes(iconAnchor), "lucide anchor");
if (src.includes(iconAnchor) && !src.includes("  Clapperboard,")) {
  src = src.replace(iconAnchor, `  FolderOpen,${extraIcons}\n} from "lucide-react";`);
}

/* 3. hooks before focus() */
const hookAnchor = `  function focus(k: string) {`;
must(src.includes(hookAnchor), "focus anchor");
if (!src.includes("const v9LocalHits")) {
  src = src.replace(hookAnchor, fs.readFileSync(new URL("hooks.ts.txt", here), "utf8") + hookAnchor);
}

/* 4. sidebar */
const shellAnchor = `          <div className="app-shell" inert={Boolean(quickLook) || onboardOpen || helpOpen || remoteOpen || Boolean(kidsPrompt)}>`;
must(src.includes(shellAnchor), "app-shell anchor");
if (src.includes(shellAnchor) && !src.includes(`className="v9-side"`)) {
  src = src.replace(shellAnchor, shellAnchor + fs.readFileSync(new URL("sidebar.tsx.txt", here), "utf8"));
}

/* 5. search overlay */
const overlayAnchor = `          {remoteOpen && <RemotePairing t={t} onClose={closeRemote} onEnabled={setLanRemote} />}`;
must(src.includes(overlayAnchor), "overlay anchor");
if (src.includes(overlayAnchor) && !src.includes(`className="v9-search"`)) {
  src = src.replace(overlayAnchor, overlayAnchor + fs.readFileSync(new URL("search.tsx.txt", here), "utf8"));
}

fs.writeFileSync(file, src);
console.log(src === before ? "no change" : "sidebar patched");

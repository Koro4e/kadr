// Builds crates/sc-cli/assets/tv_page.html вЂ” the self-contained TV Lite page.
// Sources: ui/tv/tv.html, tv.css, tv.js, polyfills.js; static woff2 subsets
// embedded as data: URLs (no variable fonts: Chromium 47 can't use them);
// hls.js dist transpiled/lowered to ES5 with esbuild (local devDependency).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ui = path.join(root, "ui");
const tv = path.join(ui, "tv");
const outFile = path.join(root, "crates", "sc-cli", "assets", "tv_page.html");
const require = createRequire(path.join(ui, "package.json"));

function read(p) { return fs.readFileSync(p, "utf8"); }
function dataFont(rel) {
  const buf = fs.readFileSync(path.join(ui, "node_modules", rel));
  return "data:font/woff2;base64," + buf.toString("base64");
}

// --- fonts (static subsets; cyrillic + latin, unicode-range for Chrome 47+) ---
const CYR = "U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116";
const LAT = "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD";
function face(family, weight, file, range) {
  return `@font-face{font-family:"${family}";font-style:normal;font-weight:${weight};font-display:swap;src:url(${dataFont(file)}) format("woff2");unicode-range:${range};}`;
}
const fontFaces = [
  face("KadrUI", 500, "@fontsource/oswald/files/oswald-cyrillic-500-normal.woff2", CYR),
  face("KadrUI", 500, "@fontsource/oswald/files/oswald-latin-500-normal.woff2", LAT),
  face("KadrUI", 700, "@fontsource/oswald/files/oswald-cyrillic-700-normal.woff2", CYR),
  face("KadrUI", 700, "@fontsource/oswald/files/oswald-latin-700-normal.woff2", LAT),
  face("Prata", 400, "@fontsource/prata/files/prata-cyrillic-400-normal.woff2", CYR),
  face("Prata", 400, "@fontsource/prata/files/prata-latin-400-normal.woff2", LAT),
  face("JBMono", 400, "@fontsource/jetbrains-mono/files/jetbrains-mono-cyrillic-500-normal.woff2", CYR),
  face("JBMono", 400, "@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2", LAT),
].join("\n");

// --- hls.js -> ES5 (syntax + builtins lowered/validated by esbuild) ---
const esbuild = require("esbuild");
const hlsSource = read(path.join(ui, "node_modules", "hls.js", "dist", "hls.min.js"));
const hlsOut = esbuild.transformSync(hlsSource, {
  loader: "js",
  target: "es5",
  minify: true,
  legalComments: "none",
}).code;
if (!hlsOut || hlsOut.length < 200000) throw new Error("hls.js ES5 build looks wrong (" + (hlsOut ? hlsOut.length : 0) + " bytes)");
if (/=>/.test(hlsOut)) throw new Error("hls.js ES5 output still contains arrow functions");
if (/\bclass\s+[A-Za-z_$]/.test(hlsOut)) throw new Error("hls.js ES5 output still contains class syntax");
if (/\b(?:let|const)\s+[A-Za-z_$]/.test(hlsOut)) throw new Error("hls.js ES5 output still contains let/const");
if (/(?:^|[=(,;:!&|?{}\[]\s*)`/.test(hlsOut)) throw new Error("hls.js ES5 output still contains template literals");

// --- page JS / CSS ---
const tvJs = read(path.join(tv, "tv.js"));
const qrJs = read(path.join(tv, "qr.js"));
const polyfills = read(path.join(tv, "polyfills.js"));
const css = read(path.join(tv, "tv.css"));
const shell = read(path.join(tv, "tv.html"));

// TV-Lite targets old TV browsers (Chromium 47 era): keep the CSS free of
// features those engines ignore or mis-render. Strip comments first so
// documentation in tv.css does not trip the checks.
const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, "");
const cssGuards = [
  [/var\s*\(\s*--/, "CSS custom property"],
  [/display\s*:\s*(?:inline-)?grid\b/, "CSS grid"],
  [/(?:^|[;{])\s*gap\s*:/, "flex/grid gap"],
  [/(?:^|[;{])\s*inset\s*:/, "inset shorthand"],
  [/\b(?:clamp|min|max)\s*\(/, "CSS min/max/clamp()"],
  [/backdrop-filter/, "backdrop-filter"],
  [/filter\s*:\s*blur\s*\(/, "blur filter"],
  [/aspect-ratio\s*:/, "aspect-ratio"],
];
for (const [re, label] of cssGuards) {
  if (re.test(cssCode)) throw new Error(`tv.css: old-browser CSS check failed вЂ” found ${label}`);
}

function assertEs5(name, code) {
  const checks = [
    [/=>/, "arrow function"],
    [/\bclass\s+[A-Za-z_$]/, "class"],
    [/\b(?:let|const)\s+[A-Za-z_$]/, "let/const"],
    [/`/, "template literal"],
    [/\basync\s+function\b/, "async function"],
    [/\bawait\s+/, "await"],
    [/\bfor\s*\([^)]*\bof\b/, "for-of"],
    [/\bimport\s+[\w{*]/, "import"],
    [/\bexport\s+/, "export"],
  ];
  for (const [re, label] of checks) {
    if (re.test(code)) throw new Error(`${name}: ES5 check failed вЂ” found ${label}`);
  }
  // esbuild must be able to parse it with an ES5 target.
  esbuild.transformSync(code, { loader: "js", target: "es5" });
}
assertEs5("tv.js", tvJs);
assertEs5("qr.js", qrJs);
assertEs5("polyfills.js", polyfills);
// Chromium 47: hls.js 1.7 needs URL.prototype.searchParams and the ES5 polyfills
// must be installed before hls.js executes.
const iP = shell.indexOf("/*__POLYFILLS__*/");
const iH = shell.indexOf("/*__HLS__*/");
if (iP < 0 || iH < 0 || iP > iH) throw new Error("tv.html: /*__POLYFILLS__*/ must come before /*__HLS__*/");
if (!/URL\.prototype[^\n]*searchParams/.test(polyfills)) throw new Error("polyfills.js: URL.prototype.searchParams polyfill is missing (Chrome 47-48)");
if (/\bself\s*\.\s*URLSearchParams\s*=/.test(polyfills) === false && !/w\.URLSearchParams\s*=/.test(polyfills)) throw new Error("polyfills.js: URLSearchParams polyfill is missing");
try {
  // node --check equivalent for hls output
  esbuild.transformSync(hlsOut, { loader: "js", target: "es5" });
} catch (e) { throw new Error("hls.js ES5 output does not parse: " + e.message); }

function scriptSafe(code) { return code.replace(/<\/script/gi, "<\\/script"); }

if (!shell.includes("/*__CONFIG__*/")) throw new Error("tv.html: /*__CONFIG__*/ placeholder is missing");
if (shell.indexOf("/*__CONFIG__*/") > iP) throw new Error("tv.html: config must come before the polyfills/hls/tv scripts");
if (!shell.includes("/*__QR__*/") || shell.indexOf("/*__QR__*/") < iH || shell.indexOf("/*__QR__*/") > shell.indexOf("/*__TVJS__*/")) {
  throw new Error("tv.html: /*__QR__*/ must come after hls.js and before tv.js");
}

function render(configJs) {
  let html = shell;
  // Function replacers: generated JS/CSS may contain `$'`, `$&`, `$$` which a
  // string replacement would expand and corrupt (qrcode-generator has them).
  const put = (token, value) => { html = html.replace(token, () => value); };
  put("/*__CONFIG__*/", configJs);
  put("/*__FONTS__*/", fontFaces);
  put("/*__CSS__*/", css);
  put("/*__HLS__*/", scriptSafe(hlsOut));
  put("/*__QR__*/", scriptSafe(qrJs));
  put("/*__POLYFILLS__*/", scriptSafe(polyfills));
  put("/*__TVJS__*/", scriptSafe(tvJs));
  return html;
}

// LAN build (served by sc.exe at /tv): same-origin /tv/api/register + /tv/ws.
const html = render("window.KADR_TV_CONFIG = window.KADR_TV_CONFIG || {};");
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, html, "utf8");
console.log(`tv_page.html: ${(Buffer.byteLength(html) / 1024).toFixed(0)} KiB (hls.js es5 ${(hlsOut.length / 1024).toFixed(0)} KiB, fonts ${(fontFaces.length / 1024).toFixed(0)} KiB) -> ${path.relative(root, outFile)}`);

// Cloudflare Pages build (https://koro4e.eu.cc/tv/ and /): the real KADR TV page
// in cloud mode — relay at same-origin /api/cloud/* and wss://<host>/ws/cloud.
const cloudHtml = render('window.KADR_TV_CONFIG = { cloud: true, apiBase: "", wsBase: "" };');
const cloudDir = path.join(root, "cloudflare");
fs.mkdirSync(path.join(cloudDir, "tv"), { recursive: true });
fs.writeFileSync(path.join(cloudDir, "index.html"), cloudHtml, "utf8");
fs.writeFileSync(path.join(cloudDir, "tv", "index.html"), cloudHtml, "utf8");
console.log(`cloudflare/index.html + cloudflare/tv/index.html: ${(Buffer.byteLength(cloudHtml) / 1024).toFixed(0)} KiB (cloud mode)`);

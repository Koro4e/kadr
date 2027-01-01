# KADR — private cinema / home media center

**KADR** is a self-hosted home cinema app: a Rust backend (`sc.exe`) with a local SQLite library,
TMDB metadata, streaming player, calendar and a phone remote; plus a React 19 + Vite 7 + TypeScript
frontend that is built into a single self-contained `ui/dist/index.html`.

The interface is **Aperture**: dark and light themes, an always-visible side rail on wide
screens, a bottom bar on phones, and embedded Onest and Unbounded with Cyrillic support.
On the TV receiver during playback, OK pauses/resumes, left/right seek 10 seconds and up/down
adjust the player volume. The phone remains available. On Android, Back dismisses an open
sheet before leaving the current page.

## Repository layout

| Path | What is inside |
| --- | --- |
| `ui/` | Frontend: React components (`ui/src/v2/`, `ui/src/cast/`), the TV page (`ui/tv/`), the quick remote (`ui/quick/`), Vite config |
| `crates/` | Rust workspace: `sc-cli` (CLI + HTTP server + phone remote page), `sc-core`, `sc-store`, `sc-metadata`, `sc-sources`, `sc-subtitles`, `sc-plugins`, … |
| `scripts/` | Catalog maintenance helpers (TMDB import, cleanup) |
| `docs/` | Design notes and changelog of the project |

## Running locally

Requirements: Rust (stable, cargo), Node.js 20+, npm.

```powershell
# 1. build frontend
cd ui
npm install
npx tsc --noEmit
npx vite build --outDir dist

# 2. build backend from repo root
cd ..
cargo build -p sc-cli

# 3. run (starts TMDB + LAN remote with defaults)
powershell -ExecutionPolicy Bypass -File run.ps1 -NoBuild -NoBrowser
```

Open http://127.0.0.1:8788 — the UI is served from `ui/dist/index.html` by `sc serve`.

Optional environment:

- `SC_TMDB_TOKEN` — TMDB v4 read token (search, discover, posters). Without it the catalog works
  from the local DB only.
- `SC_REMOTE_ENABLED=1`, `SC_REMOTE_PORT=8790`, `SC_REMOTE_BIND=0.0.0.0` — phone remote (enabled
  by default in `run.ps1`). Phone opens `http://<LAN-IP>:8790/remote` or scans the QR in
  Settings → Пульт.
- `SC_PLUGINS_DIR` — declarative plugin manifests directory.

## Where the UI lives

`ui/src/main.tsx` starts `ui/src/v2/`; the older `App.tsx`, `v9/`, `next/`, `wave23/` and `lab/`
are not part of the build.

- `ui/src/v2/styles/tokens.css` — colours, type scale, radii, layout and motion for both themes.
- `ui/src/v2/styles/components.css`, `components/ui.tsx` — buttons, chips, cards, rails, sheets.
- `ui/src/v2/styles/<page>.css` + `pages/<Page>.tsx` — one stylesheet per page.
- `ui/src/v2/lib/ambient.ts` — takes the main hue of the current backdrop and sets `--amb`
  (progress) and `--amb-deep` (light on the background). Falls back to neutral tokens.
- `ui/tv/` — the page opened on the TV itself. It targets Chromium 47, so no CSS variables, grid
  or gap; rebuild with `node tools/build-tv-page.mjs`.
- `ui/quick/remote.html` — quick phone remote; rebuild with `node tools/build-quick-remote.mjs`.

Design: lime (`#d3ff40` in the dark theme) marks playback, current navigation and directional
focus. Cards have separate art, title and progress so the first shelf can be scanned without
hovering. Keep the wide menu fixed in place; its width never depends on focus. Use `.on-image`
on top of artwork.

## Notes

- Data is local: `data/superpupercinema.db` is created on first run and is not tracked in git.
- The MIT license applies to this repository's source code. Third-party fonts are under their own
  licenses (SIL OFL).
- No torrents / DRM bypass: sources are local files and user-provided direct streams only.

# KADR — private cinema / home media center

**KADR** is a self-hosted home cinema app: a Rust backend (`sc.exe`) with a local SQLite library,
TMDB metadata, streaming player, calendar and a phone remote; plus a React 19 + Vite 7 + TypeScript
frontend that is built into a single self-contained `ui/dist/index.html`.

The interface is KADR v9 "Экран" — graphite / silver / glass, Manrope + JetBrains Mono, a fixed
left capsule sidebar, a hero stage, editorial rails, a full settings section and a phone remote
with QR pairing (d-pad, OK/back/home, transport, "type on TV").

## Repository layout

| Path | What is inside |
| --- | --- |
| `ui/` | Frontend: React components (`ui/src/App.tsx`, `ui/src/components/`, `ui/src/v9/`), the v9 skin (`ui/src/v9/kadr-v9*.css`), Vite config |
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

## Where to redesign the UI

Almost all visual work lives in `ui/src/v9/`:

- `kadr-v9.css` — the main v9 skin (shell, sidebar, hero, rails, cards, settings, remote, player).
- `kadr-v9-extra.css` — overrides for legacy widgets (cards, calendar, collections, plugins).
- `kadr-v9-final.css` — final typography/atmosphere layer (one Manrope voice, mono labels, glass
  tiles, mood block).
- `ui/src/App.tsx` — the whole app shell and most views (large file, ~9.5k lines).
- `ui/src/components/V9Settings.tsx`, `V9Remote.tsx`, `PlayerParams.tsx` — settings, remote, player params.
- `crates/sc-cli/src/remote_page.html` — standalone phone remote page (self-contained, embedded fonts).

## Notes

- Data is local: `data/superpupercinema.db` is created on first run and is not tracked in git.
- The MIT license applies to this repository's source code. Third-party fonts are under their own
  licenses (SIL OFL).
- No torrents / DRM bypass: sources are local files and user-provided direct streams only.

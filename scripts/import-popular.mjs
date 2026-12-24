// Импорт популярных современных фильмов/сериалов (2020–2026) из TMDB в локальный каталог KADR.
// Запуск: $env:SC_TMDB_TOKEN=<token>; node scripts/import-popular.mjs [target=76]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const EXE = path.join(ROOT, 'target', 'debug', 'sc.exe');
const DB = path.join(ROOT, 'data', 'superpupercinema.db');
const TOKEN = process.env.SC_TMDB_TOKEN || '';
const TARGET = Number(process.argv[2] || 76);
if (!TOKEN) { console.error('SC_TMDB_TOKEN is empty'); process.exit(1); }

const api = async (url) => {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch('https://api.themoviedb.org/3' + url, {
        headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/json' },
      });
      if (r.status === 429) { await new Promise((s) => setTimeout(s, 1500)); continue; }
      if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url);
      return await r.json();
    } catch (e) { if (attempt === 2) throw e; await new Promise((s) => setTimeout(s, 800)); }
  }
};

const catalog = await (await fetch('http://127.0.0.1:8788/api/catalog?limit=1000')).json();
const haveTmdb = new Set();
const haveTitles = new Set();
for (const it of catalog.items || []) {
  const t = it.external_ids?.tmdb;
  if (t) haveTmdb.add(String(t));
  if (it.original_title) haveTitles.add(String(it.original_title).toLowerCase());
}
console.log('existing titles:', haveTmdb.size, 'unique');

// 1) Собираем популярное из трендов и popular/discover.
const candidates = [];
const add = (list, kind) => {
  for (const it of list || []) {
    const date = it.release_date || it.first_air_date || '';
    const year = Number(date.slice(0, 4));
    if (!(year >= 2020 && year <= 2026)) continue;
    if (!it.poster_path) continue;
    const title = it.title || it.name || '';
    if (!title) continue;
    candidates.push({
      kind, id: String(it.id), title, original: it.original_title || it.original_name || title,
      year, popularity: it.popularity || 0, vote: it.vote_average || 0, poster: it.poster_path,
    });
  }
};

const sources = [
  ['/trending/all/week?language=ru-RU', null],
  ['/movie/popular?language=ru-RU&region=RU&page=1', 'movie'],
  ['/movie/popular?language=ru-RU&region=RU&page=2', 'movie'],
  ['/movie/popular?language=ru-RU&page=3', 'movie'],
  ['/tv/popular?language=ru-RU&page=1', 'tv'],
  ['/tv/popular?language=ru-RU&page=2', 'tv'],
  ['/tv/popular?language=ru-RU&page=3', 'tv'],
  ['/discover/movie?language=ru-RU&sort_by=popularity.desc&primary_release_date.gte=2020-01-01&vote_count.gte=200&page=1', 'movie'],
  ['/discover/movie?language=ru-RU&sort_by=popularity.desc&primary_release_date.gte=2020-01-01&vote_count.gte=200&page=2', 'movie'],
  ['/discover/tv?language=ru-RU&sort_by=popularity.desc&first_air_date.gte=2020-01-01&vote_count.gte=100&page=1', 'tv'],
  ['/discover/tv?language=ru-RU&sort_by=popularity.desc&first_air_date.gte=2020-01-01&vote_count.gte=100&page=2', 'tv'],
];
for (const [url, kind] of sources) {
  try {
    const data = await api(url);
    if (Array.isArray(data.results)) add(data.results, kind);
    else if (data.results) add(data.results.map((x) => ({ ...x, title: x.title || x.name, original_title: x.original_title || x.original_name })), x => x.media_type === 'tv' ? 'tv' : 'movie');
  } catch (e) { console.error('source failed', url, String(e.message || e)); }
}

// 2) Явный список известных сериалов/фильмов 2020–2026 (ищем в TMDB и берём точный id).
const wanted = [
  'Дом у озера', 'The Pit', 'The Studio', 'Task', 'It: Welcome to Derry', 'Alien: Earth', 'Andor',
  'Dexter', 'The White Lotus', 'Wednesday', 'Squid Game', 'The Witcher', 'The Boys', 'Ted Lasso',
  'La casa de papel', 'Euphoria', 'Black Mirror', 'The Last of Us', 'Fallout', 'Shogun', 'The Bear',
  'Slow Horses', 'Silo', 'Dark Matter', 'Peacemaker', 'Reacher', 'The Penguin', 'The Gentlemen',
  'MobLand', 'Landman', 'Lioness', 'Yellowstone', 'The Gilded Age', 'The Traitors', 'Chernobyl', 'Adolescence',
  'The Substance', 'Dune: Part Three', 'Sinners', 'One Battle After Another', 'Weapons', 'F1', 'Superman',
  'A Minecraft Movie', 'Lilo & Stitch', 'Inside Out 2', 'Deadpool & Wolverine', 'Wicked', 'Gladiator II',
  'Oppenheimer', 'Barbie', 'Avatar: Fire and Ash', 'Zootopia 2', 'Wicked: For Good', 'Predator: Badlands',
  'The Running Man', 'Now You See Me: Now You Don\'t', 'Frankenstein', 'Good Boy', 'KPop Demon Hunters',
  'Ne Zha 2', 'The Fantastic Four: First Steps', 'Thunderbolts*', 'Jurassic World Rebirth',
  '28 Years Later', 'Final Destination: Bloodlines', 'The Conjuring: Last Rites', 'Black Phone 2',
  'The Housemaid', 'The Master', 'Sinister', 'The Perfect Neighbor', 'The Handmaiden', 'Havoc', 'Warfare',
];
for (const q of wanted) {
  try {
    const data = await api('/search/multi?language=ru-RU&query=' + encodeURIComponent(q));
    for (const it of (data.results || []).slice(0, 3)) {
      if (it.media_type !== 'movie' && it.media_type !== 'tv') continue;
      const date = it.release_date || it.first_air_date || '';
      const year = Number(date.slice(0, 4));
      if (!(year >= 2020 && year <= 2026)) continue;
      if (!it.poster_path) continue;
      candidates.push({ kind: it.media_type, id: String(it.id), title: it.title || it.name, original: it.original_title || it.original_name, year, popularity: 1000 + (it.popularity || 0), vote: it.vote_average || 0, poster: it.poster_path });
    }
  } catch (e) { console.error('search failed', q, String(e.message || e)); }
}

// 3) Дедупликация и отбор: явный список в приоритете, затем тренды; балансируем кино/сериалы.
const seen = new Set();
const pool = [];
for (const c of candidates) {
  const key = c.kind + ':' + c.id;
  if (seen.has(key) || haveTmdb.has(c.id)) continue;
  if (haveTitles.has(c.original.toLowerCase()) || haveTitles.has(c.title.toLowerCase())) continue;
  seen.add(key);
  pool.push(c);
}
pool.sort((a, b) => b.popularity - a.popularity);
const picked = [];
const quota = { movie: Math.ceil(TARGET * 0.55), tv: Math.floor(TARGET * 0.45) };
for (const kind of ['tv', 'movie']) {
  for (const c of pool) {
    if (picked.length >= TARGET) break;
    if (c.kind !== kind) continue;
    if (picked.filter((p) => p.kind === kind).length >= quota[kind]) continue;
    picked.push(c);
  }
}
console.log('picked:', picked.length, 'movies:', picked.filter((p) => p.kind === 'movie').length, 'tv:', picked.filter((p) => p.kind === 'tv').length);

fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
const logPath = path.join(ROOT, 'data', 'import-popular.log');
const env = { ...process.env, SC_TMDB_TOKEN: TOKEN };
let ok = 0, failed = 0;
for (const c of picked) {
  const itemId = c.kind + ':' + c.id;
  const res = spawnSync(EXE, ['metadata', 'import', '--db', DB, itemId], { env, encoding: 'utf8', timeout: 60000 });
  const line = `${res.status === 0 ? 'OK  ' : 'FAIL'} ${itemId}\t${c.year}\t${c.title} (${c.original})\tpad=${res.status}`;
  fs.appendFileSync(logPath, line + '\n');
  if (res.status === 0) ok++; else { failed++; console.error(line, (res.stderr || '').slice(0, 200)); }
  process.stdout.write(`\r${ok} ok / ${failed} failed`);
}
console.log('\nDONE imported', ok, 'failed', failed);

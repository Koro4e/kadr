// Второй проход: точечно добираем известные сериалы/фильмы, которых не оказалось в каталоге.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const ROOT = process.cwd();
const EXE = path.join(ROOT, 'target', 'debug', 'sc.exe');
const DB = path.join(ROOT, 'data', 'superpupercinema.db');
const TOKEN = process.env.SC_TMDB_TOKEN || '';
const api = async (url) => {
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetch('https://api.themoviedb.org/3' + url, { headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/json' } });
      if (r.status === 429) { await new Promise((s) => setTimeout(s, 1500)); continue; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) { if (a === 2) throw e; await new Promise((s) => setTimeout(s, 800)); }
  }
};
const catalog = await (await fetch('http://127.0.0.1:8788/api/catalog?limit=1000')).json();
const have = new Set(); const haveTitles = new Set();
for (const it of catalog.items || []) { const t = it.external_ids?.tmdb; if (t) have.add(String(t)); if (it.original_title) haveTitles.add(String(it.original_title).toLowerCase()); }
const wanted = [
  ['tv', 'Dexter'], ['tv', 'Dexter: New Blood'], ['tv', 'Dexter: Resurrection'], ['tv', 'Euphoria'], ['tv', 'Black Mirror'],
  ['tv', 'The Boys'], ['tv', 'Ted Lasso'], ['tv', 'Squid Game'], ['tv', 'The Witcher'], ['tv', 'Severance'], ['tv', 'The Bear'],
  ['tv', 'The Pit'], ['tv', 'The Studio'], ['tv', 'Task'], ['tv', 'It: Welcome to Derry'], ['tv', 'Alien: Earth'], ['tv', 'Andor'],
  ['tv', 'The White Lotus'], ['tv', 'Wednesday'], ['tv', 'House of the Dragon'], ['tv', 'The Last of Us'], ['tv', 'The Handmaid\'s Tale'],
  ['tv', 'MobLand'], ['tv', 'The Gilded Age'], ['tv', 'The Regime'], ['tv', 'Presumed Innocent'], ['tv', 'Shrinking'], ['tv', 'Silo'],
  ['tv', 'Slow Horses'], ['tv', 'Reacher'], ['tv', 'The Diplomat'], ['tv', 'Bad Sisters'], ['tv', 'Yellowjackets'], ['tv', 'The Traitors (UK)'],
  ['movie', 'The Master'], ['movie', 'Sinister'], ['movie', 'Frankenstein'], ['movie', 'F1'], ['movie', 'Dune: Part Three'],
  ['movie', 'The Fantastic Four: First Steps'], ['movie', 'Thunderbolts'], ['movie', 'Ne Zha 2'], ['movie', 'Hoppers'], ['movie', 'Zootopia 2'],
];
const picked = [];
for (const [kind, q] of wanted) {
  try {
    const data = await api(`/search/${kind}?language=ru-RU&query=${encodeURIComponent(q)}`);
    const it = (data.results || [])[0];
    if (!it || !it.poster_path) { console.log('no result', kind, q); continue; }
    const id = String(it.id);
    const title = it.title || it.name || '';
    const orig = it.original_title || it.original_name || title;
    if (have.has(id) || haveTitles.has(orig.toLowerCase()) || haveTitles.has(title.toLowerCase())) { console.log('have', kind, q, '->', title); continue; }
    picked.push({ kind, id, title, orig });
  } catch (e) { console.log('search fail', kind, q, String(e.message || e)); }
}
console.log('picked', picked.length);
let ok = 0;
for (const p of picked) {
  const r = spawnSync(EXE, ['metadata', 'import', '--db', DB, p.kind + ':' + p.id], { env: { ...process.env, SC_TMDB_TOKEN: TOKEN }, encoding: 'utf8', timeout: 60000 });
  console.log(r.status === 0 ? 'OK' : 'FAIL', p.kind + ':' + p.id, p.title, '(' + p.orig + ')', r.status === 0 ? '' : (r.stderr || '').slice(0, 120));
  if (r.status === 0) ok++;
}
console.log('DONE', ok);

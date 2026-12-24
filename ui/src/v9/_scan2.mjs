// temporary: scan class-like tokens (nx-*, kadr-*, pcards...) across tsx files
import fs from 'node:fs';
import path from 'node:path';
const dir = process.argv[2];
const files = fs.readdirSync(dir, { recursive: true }).filter(f => /\.(tsx|ts)$/.test(f) && !f.includes('v9') && !f.includes('lab'));
const names = new Map();
for (const f of files) {
  const t = fs.readFileSync(path.join(dir, f), 'utf8');
  const re = /(?:class(?:Name)?\s*[=:]\s*|["'`\s])([a-z][a-z0-9]*(?:-[a-z0-9]+)+)/g;
  let m;
  while ((m = re.exec(t))) {
    const c = m[1];
    names.set(c, (names.get(c) || 0) + 1);
  }
}
const filter = process.argv[3];
const out = [...names.entries()].filter(([k]) => !filter || k.startsWith(filter)).sort((a, b) => a[0].localeCompare(b[0])).map(([k, n]) => `${k}:${n}`);
console.log(out.join('\n'));

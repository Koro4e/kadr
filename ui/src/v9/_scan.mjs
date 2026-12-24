// temporary: scan JSX className tokens in a file
import fs from 'node:fs';
const file = process.argv[2];
const t = fs.readFileSync(file, 'utf8');
const names = new Map();
const re = /className\s*=\s*(?:"([^"]+)"|\{`([^`]+)`\}|\{cn\(([^)]+)\)\})/g;
let m;
while ((m = re.exec(t))) {
  let v = m[1] ?? m[2] ?? m[3] ?? '';
  if (m[2]) v = v.replace(/\$\{[^}]*\}/g, ' ');
  for (const tok of v.split(/\s+/)) {
    const c = tok.trim();
    if (/^[a-zA-Z][\w-]*$/.test(c)) names.set(c, (names.get(c) || 0) + 1);
  }
}
const out = [...names.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, n]) => `${k}${process.argv[3] === 'count' ? ':' + n : ''}`);
console.log(out.join('\n'));

// Pre-compress the single-file UI bundle: the server serves index.html.gz to
// browsers that accept gzip (≈3.7 MB -> ≈1 MB over the wire, zero Rust deps).
import { gzipSync } from "node:zlib";
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../dist/index.html", import.meta.url));
const dst = src + ".gz";
const raw = readFileSync(src);
const gz = gzipSync(raw, { level: 9 });
writeFileSync(dst, gz);
const kb = (n) => (n / 1024).toFixed(1) + " kB";
console.log(`dist/index.html.gz ${kb(gz.length)} (${(100 * gz.length / raw.length).toFixed(1)}% of ${kb(raw.length)})`);

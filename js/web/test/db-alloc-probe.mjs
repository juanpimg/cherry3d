// Measures whether the initial 64 MiB `db` allocation costs CPU or resident
// memory versus an 8 MiB slice (LOAD-05). Uses the built core wasm directly in
// Node: the allocator only bumps the heap pointer, so the pages are not touched
// and neither allocation time nor RSS shows the 56 MiB difference.
// Usage: node db-alloc-probe.mjs <repo root>   (after bash js/web/build.sh)
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(process.argv[2] || '.');
const bytes = fs.readFileSync(path.join(ROOT, 'js/web/dist/cherry3d-core.wasm'));
const imports = { env: new Proxy({}, { get: () => () => 0 }) };
for (const [label, size] of [['64MiB', 67108864], ['8MiB', 8388608], ['4MiB', 4194304]]) {
  const times = [], rss = [];
  for (let i = 0; i < 7; i++) {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), imports);
    const ex = instance.exports;
    ex.__wasm_call_ctors?.();
    const r0 = process.memoryUsage().rss;
    const t0 = performance.now();
    const ptr = ex.blood_alloc(size, 16) >>> 0;
    times.push(+(performance.now() - t0).toFixed(3));
    rss.push(Math.round((process.memoryUsage().rss - r0) / 1024));
    if (!ptr) throw new Error(`blood_alloc(${size}) failed`);
  }
  times.sort((a, b) => a - b);
  console.log(`${label}: alloc median ${times[3]} ms, rss delta KiB [${rss.join(',')}]`);
}

// Fairness check for the scoreboard's first_frame measurement: each engine is
// built and timed on its own fresh document, only the requested engine is
// constructed, and the final frames of both engines are equivalent (MAE <= 2).
// Usage: node first-frame-browser-test.mjs <repo root>   (after bash js/web/build.sh)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';
import { writeFixtures } from './scoreboard-fixtures.mjs';

const REPO = path.resolve(process.argv[2] || '.');
const TMP = process.env.CHERRY3D_TMP || process.env.TMPDIR || os.tmpdir();
const THREE = path.resolve(process.env.THREE_DIR
  || [path.join(TMP, 'node_modules/three'), '/home/jp/.cache/c3d-wt/tmp/node_modules/three']
    .find(p => fs.existsSync(path.join(p, 'build/three.module.js'))) || '');
if (!fs.existsSync(path.join(THREE, 'build/three.module.js'))) {
  console.error('first-frame-browser-test: three.js r188 not found; set THREE_DIR');
  process.exit(2);
}
const FX = fs.mkdtempSync(path.join(TMP, 'first-frame-fx-'));
writeFixtures(FX);
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<script>window.__err=[];addEventListener('error',e=>__err.push(String(e.message||e.error)));
addEventListener('unhandledrejection',e=>__err.push(String(e.reason)));</script>
<script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/webgpu":"/three/build/three.webgpu.js","three/tsl":"/three/build/three.tsl.js","three/addons/":"/three/examples/jsm/"}}</script>
</head><body><script type="module" src="/harness/scoreboard-harness.js"></script></body></html>`;
const SPEC = { id: 'first_frame', backend: 'webgl2', gltf: '/fx/heavy.glb',
  env: '/repo/films/showcase/assets/studio_small_09_1k.hdr' };
const maeOf = (a, b) => {
  if (!a || !b || a.length !== b.length) return null;
  let sum = 0;
  for (let i = 0; i < a.length; i += 4)
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  return +(sum / (a.length / 4 * 3)).toFixed(4);
};
let sess;
try {
  sess = await launch({ '/repo': REPO, '/three': THREE, '/fx': FX,
    '/harness': path.join(REPO, 'js/web/test') },
  { pages: { '/score.html': PAGE }, flags: ['--js-flags=--expose-gc --enable-precise-memory-info'] });
  const results = {};
  for (const which of ['cherry', 'three']) {
    await sess.goto('/score.html', 'window.scoreReady === true');
    await sess.evalJS(`(() => {
      window.__canvases = 0;
      const oc = document.createElement.bind(document);
      document.createElement = function (t, ...a) {
        if (String(t).toLowerCase() === 'canvas') window.__canvases++;
        return oc(t, ...a);
      };
      return true;
    })()`);
    const r = await sess.evalJS(
      `window.scoreFirstFrame('webgl2', ${JSON.stringify(SPEC)}, ${JSON.stringify(which)}, true)`);
    if (!r || !(r.ms > 0)) throw new Error(`${which}: no measurement: ${JSON.stringify(r)}`);
    const canvases = await sess.evalJS('window.__canvases');
    if (canvases !== 1) throw new Error(`${which}: built ${canvases} canvases (expected only its own engine)`);
    if (typeof r.pixels !== 'string') throw new Error(`${which}: no final frame captured`);
    results[which] = { ms: r.ms, pixels: Buffer.from(r.pixels, 'base64') };
  }
  const mae = maeOf(results.cherry.pixels, results.three.pixels);
  if (mae == null) throw new Error('final frames have different sizes');
  if (mae > 2) throw new Error(`final frames differ: MAE=${mae} > 2`);
  if (sess.errors.length) throw new Error(`page errors: ${sess.errors.join(' | ')}`);
  console.log(`ok: one canvas per measurement; cherry ${results.cherry.ms} ms, three ${results.three.ms} ms, MAE=${mae}`);
} finally {
  if (sess) await sess.close();
  fs.rmSync(FX, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

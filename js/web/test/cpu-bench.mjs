// CPU-per-frame benchmark for the web runtime markers. Measures the scoreboard
// scenes (meshes_10000, moving_10000, transparent, lights_64), optional camera
// orbit and the 64 000 moving crowd scene, per backend, alternating several
// wasm artifacts in one Chrome session (`--artifacts name=path,...`).
import fs from 'node:fs';
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';
import { writeFixtures } from './scoreboard-fixtures.mjs';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const flag = n => args.includes(n);
const REPO = path.resolve(arg('--repo', path.resolve(new URL('.', import.meta.url).pathname, '../../..')));
const TMP = process.env.TMPDIR || '/home/jp/.cache/c3d-wt/tmp';
const THREE_DIR = path.resolve(arg('--three-dir', path.join(TMP, 'node_modules/three')));
const FX = path.join(TMP, 'scoreboard-fixtures');
writeFixtures(FX);
const ARTIFACTS = arg('--artifacts', 'current=' + path.join(REPO, 'js/web/dist/cherry3d-web.wasm'))
  .split(',').filter(Boolean).map(s => { const i = s.indexOf('='); return [s.slice(0, i), path.resolve(s.slice(i + 1))]; });
const SERVED = path.join(TMP, 'cpu-bench-wasm');
fs.mkdirSync(SERVED, { recursive: true });
for (const [name, src] of ARTIFACTS) fs.copyFileSync(src, path.join(SERVED, name + '.wasm'));
const CASES = arg('--cases', 'meshes_10000,moving_10000,transparent,lights_64').split(',').filter(Boolean);
const BACKENDS = arg('--backends', 'gl2,wgpu').split(',').filter(Boolean);
const FRAMES = Math.max(4, Number(arg('--frames', '40')));
const RUNS = Math.max(1, Number(arg('--runs', '3')));
const CAM = flag('--cam-move');
const THREE = flag('--three');
const CROWD64 = flag('--crowd64');
const W = 1920, H = 1080;
const FETCH_PATCH = `<script>const __f=fetch.bind(window);window.fetch=(u,...a)=>String(u).includes('cherry3d-web.wasm')&&window.__wasmName?__f('/w/'+window.__wasmName+'.wasm',...a):__f(u,...a);</script>`;

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
${FETCH_PATCH}
<script>window.__err=[];addEventListener('error',e=>__err.push(String(e.message||e.error)));
addEventListener('unhandledrejection',e=>__err.push(String(e.reason)));</script>
<script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/webgpu":"/three/build/three.webgpu.js","three/tsl":"/three/build/three.tsl.js","three/addons/":"/three/examples/jsm/"}}</script>
</head><body><script type="module" src="/harness/scoreboard-harness.js"></script></body></html>`;

const PAGE64 = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}canvas{display:block}</style>
${FETCH_PATCH}</head><body>
<script type="module">
import { createScene } from '/repo/js/web/api.js';
const W = ${W}, H = ${H};
window.openCrowd = async (backend, n, flags) => {
  if (window.app) { try { window.app.dispose(); } catch {} window.app = null; }
  document.querySelectorAll('canvas').forEach(c => c.remove());
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  if (backend === 'webgpu') c.dataset.backend = 'webgpu';
  document.body.appendChild(c);
  const side = Math.ceil(Math.sqrt(n)), d = Math.max(4.5, side * 1.5 * 1.6), cp = Math.cos(0.5);
  const app = await createScene(c, {
    wasmUrl: '/repo/js/web/dist/cherry3d-web.wasm', autoStart: false,
    backend: backend === 'webgpu' ? 'webgpu' : undefined,
    camera: { position: [d * cp * Math.sin(0.6), d * Math.sin(0.5), d * cp * Math.cos(0.6)],
      target: [0, 0, 0], fov: 0.9, near: 0.5, far: 4000 },
    light: { ambient: [0.14, 0.15, 0.18], direction: [0.25, 0.45, 0.85], color: [1, 1, 1], clear: [0.05, 0.06, 0.09] },
  });
  app.pause(); await app.whenReady();
  const sf = app.sf(), si = app.si();
  si[800] = 0xFFFFFFFF; si[8230] = 0; si[6] = 0;
  sf[3] = 0.6; sf[4] = 0.5; sf[5] = d; sf[6] = 0; sf[7] = 0; sf[8] = 0; sf[10] = 0.5; sf[11] = 4000;
  app.crowd(n, flags);
  window.app = app;
  return app.backend || 'webgl2';
};
window.measure = async (frames, camMove) => {
  const app = window.app, sf = app.sf();
  for (let i = 0; i < 2; i++) app.frame(i / 60);
  const t0 = performance.now();
  for (let i = 0; i < frames; i++) {
    if (camMove) sf[3] = 0.6 + (i + 1) * 0.01;
    app.frame((i + 2) / 60);
  }
  const cpu = (performance.now() - t0) / frames;
  if (app.bridge.backend === 'webgpu') await app.bridge.device.queue.onSubmittedWorkDone();
  else {
    const c = document.querySelector('canvas');
    const g = c.getContext('webgl2'); const px = new Uint8Array(4); g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, px);
  }
  return { cpuMs: +cpu.toFixed(4), wallMs: +((performance.now() - t0) / frames).toFixed(4) };
};
window.ready = true;
</script></body></html>`;

const SPEC = {
  gltf: '/fx/heavy.glb', skinGltf: '/fx/skin.glb', morphGltf: '/fx/morph.glb', bigtexGltf: '/fx/bigtex.glb',
  env: '/repo/films/showcase/assets/studio_small_09_1k.hdr',
};
const threeVariant = id => id === 'transparent' ? 'mesh' : (id === 'meshes_10000' || id === 'moving_10000') ? 'instanced' : 'default';
const med = xs => { const s = xs.slice().sort((a, b) => a - b); return s[(s.length - 1) >> 1]; };
const out = { frames: FRAMES, runs: RUNS, camMove: CAM, cases: {} };
const names = ARTIFACTS.map(a => a[0]);
const s = await launch({ '/repo': REPO, '/three': THREE_DIR, '/fx': FX, '/harness': path.join(REPO, 'js/web/test'), '/w': SERVED },
  { pages: { '/score.html': PAGE, '/c64.html': PAGE64 }, flags: ['--js-flags=--expose-gc --enable-precise-memory-info'] });
try {
  for (const backend of BACKENDS) {
    for (const id of CASES) {
      await s.goto('/score.html', 'window.scoreReady === true');
      await new Promise(r => setTimeout(r, 40));
      const key = `${id}@${backend}${CAM ? ':cam' : ''}`;
      const samples = Object.fromEntries(names.map(n => [n, []]));
      for (let pass = 0; pass < RUNS; pass++) {
        const order = pass % 2 ? names.slice().reverse() : names;
        for (const name of order) {
          await s.evalJS(`window.scoreDispose && window.scoreDispose()`).catch(() => {});
          await s.evalJS(`window.__wasmName=${JSON.stringify(name)}`);
          const spec = { id, backend: backend === 'gl2' ? 'webgl2' : 'webgpu', ...SPEC, variant: threeVariant(id) };
          await s.evalJS(`window.scoreSetup(${JSON.stringify(spec)})`);
          if (CAM) {
            await s.evalJS(`(() => { const e = window.score.engines.cherry, o = e.step;
              e.step = t => { e.app.sf()[3] = 0.6 + ((t || 0) * 0.6); return o(t); }; })()`);
          }
          const r = await s.evalJS(`window.scoreMeasure('cherry', ${FRAMES}, {stability:false,garbage:false,gpu:false})`);
          samples[name].push({ cpuMs: r.cpuMs, wallMs: r.wallMs });
          if (THREE && pass === 0 && name === names[0] && !CAM) {
            const t = await s.evalJS(`window.scoreMeasure('three:${threeVariant(id)}', ${FRAMES}, {stability:false,garbage:false,gpu:false})`);
            out.cases[key] = out.cases[key] || {};
            out.cases[key].three = { cpuMs: t.cpuMs, wallMs: t.wallMs };
          }
        }
      }
      await s.evalJS('window.scoreDispose && window.scoreDispose()').catch(() => {});
      const res = {};
      for (const n of names) res[n] = {
        cpuMs: +med(samples[n].map(x => x.cpuMs)).toFixed(4),
        wallMs: +med(samples[n].map(x => x.wallMs)).toFixed(4),
        samples: samples[n].map(x => x.cpuMs),
      };
      out.cases[key] = { ...(out.cases[key] || {}), ...res };
    }
    if (CROWD64) {
      await s.goto('/c64.html', 'window.ready === true');
      const key = `moving_64000@${backend}${CAM ? ':cam' : ''}`;
      const samples = Object.fromEntries(names.map(n => [n, []]));
      for (let pass = 0; pass < RUNS; pass++) {
        const order = pass % 2 ? names.slice().reverse() : names;
        for (const name of order) {
          await s.evalJS(`window.__wasmName=${JSON.stringify(name)}`);
          await s.evalJS(`window.openCrowd(${JSON.stringify(backend === 'gl2' ? 'webgl2' : 'webgpu')}, 64000, 1)`);
          const r = await s.evalJS(`window.measure(${FRAMES}, ${CAM ? 'true' : 'false'})`);
          samples[name].push(r);
        }
      }
      const res = {};
      for (const n of names) res[n] = {
        cpuMs: +med(samples[n].map(x => x.cpuMs)).toFixed(4),
        wallMs: +med(samples[n].map(x => x.wallMs)).toFixed(4),
        samples: samples[n].map(x => x.cpuMs),
      };
      out.cases[key] = res;
    }
  }
} finally {
  await s.close();
}
console.log(JSON.stringify(out, null, 1));

// Pixel checks that the direct store-record pointer stays valid when the wasm
// memory grows or the record vector moves: adding meshes, mat_set, loading a
// GLB, on WebGL2 and WebGPU (including the GPU-driven indirect path).
//
//   node js/web/test/store-pointer-browser-test.mjs [repo]
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const W = 320, H = 180;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;background:#000}canvas{width:${W}px;height:${H}px;display:block}</style>
</head><body><canvas id="c" width="${W}" height="${H}"></canvas>
<script type="module">
import { createScene } from '/repo/js/web/api.js';
const W = ${W}, H = ${H}, WASM = '/repo/js/web/dist/cherry3d-web.wasm';
const light = { ambient: [0.14, 0.15, 0.18], direction: [0.25, 0.45, 0.85],
  color: [1, 1, 1], clear: [0.05, 0.06, 0.09] };
const camera = { position: [0, 0, 6], target: [0, 0, 0], fov: 0.9, near: 0.1, far: 100 };
const GLB = '/repo/pkg/cherry3d/loaders/gltf/corpus/multi_primitives.glb';

async function open(backend, gltf) {
  const old = document.getElementById('c'), c = old.cloneNode();
  old.replaceWith(c);
  const app = await createScene(c, {
    wasmUrl: WASM, autoStart: false, light, camera,
    ...(gltf ? { gltf: GLB } : {}),
    ...(backend === 'webgpu' ? { backend: 'webgpu' } : {}),
  });
  app.pause();
  await app.whenReady();
  return { app, c };
}
async function grab(app, c, times) {
  for (const t of times) app.frame(t);
  if (app.bridge.readPixels) return Array.from(await app.bridge.readPixels());
  const gl = c.getContext('webgl2');
  const px = new Uint8Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
  if (gl.getError() !== 0) throw new Error('gl error');
  return Array.from(px);
}
function grow(app) {
  const before = app.bridge.exports.memory.buffer.byteLength;
  const p = app.bridge.exports.blood_alloc(16 * 1024 * 1024, 16);
  app.bridge.exports.blood_free(p, 16 * 1024 * 1024);
  return app.bridge.exports.memory.buffer.byteLength !== before;
}

window.runAdd = async ({ backend, incremental, indirect, growMem, changeMat }) => {
  const { app, c } = await open(backend, false);
  try {
    const g = app.geometry({ box: [1, 1, 1] });
    const st = app.bridge.state;
    const color = changeMat && incremental ? [0.10, 0.20, 0.90, 1] : [0.90, 0.38, 0.12, 1];
    app.bridge.exports.cherry3d_sdk_mat_set(st.si, 16384, 40,
      color[0], color[1], color[2], color[3]);
    app.si()[7] = 41; // I_MAT_COUNT includes the extended material.
    if (indirect) app.si()[27] = 1; // I_WGPU_GPU_DRAW = force GPU draws
    const add = i => {
      const x = (i % 6 - 2.5) * 1.1, y = (Math.floor(i / 6) - 1.5) * 1.1;
      const id = app.bridge.exports.cherry3d_sdk_store_mesh(
        st.sf, 12288, st.si, 16384, g, 40,
        1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1);
      if (id === 0xFFFFFFFF) throw new Error('store rejected mesh');
    };
    const total = 24;
    let grew = false;
    if (!incremental) {
      for (let i = 0; i < total; i++) add(i);
      app.frame(0); app.frame(1 / 60); app.frame(2 / 60);
    } else {
      for (let i = 0; i < 4; i++) add(i);
      app.frame(0); app.frame(1 / 60);
      if (growMem) grew = grow(app);
      if (changeMat) app.bridge.exports.cherry3d_sdk_mat_set(st.si, 16384, 40, 0.90, 0.38, 0.12, 1);
      for (let i = 4; i < total; i++) add(i);
      app.frame(2 / 60);
    }
    return { px: await grab(app, c, [3 / 60, 4 / 60]), grew };
  } finally { app.dispose(); }
};

window.runGlb = async ({ backend, incremental, growMem }) => {
  const { app, c } = await open(backend, true);
  try {
    let grew = false;
    if (!incremental) {
      app.crowd(4, 0);
    } else {
      app.frame(0);
      app.crowd(4, 0);
      if (growMem) grew = grow(app);
    }
    return { px: await grab(app, c, [1 / 60, 2 / 60, 3 / 60]), grew };
  } finally { app.dispose(); }
};
window.ready = true;
</script></body></html>`;

const page = await launch({ '/repo/': ROOT }, { pages: { '/ptr.html': PAGE } });
const { evalJS, goto, errors } = page;
let failed = false;
const check = (ok, name, data) => {
  console.log(`${ok ? 'ok' : 'FAIL'}: ${name} ${JSON.stringify(data)}`);
  if (!ok) failed = true;
};
function compare(a, b) {
  let sum = 0, max = 0, far = 0, fg = 0;
  for (let i = 0; i < a.length; i += 4) {
    let d = 0;
    for (let k = 0; k < 3; k++) {
      const x = Math.abs(a[i + k] - b[i + k]); sum += x; d = Math.max(d, x);
    }
    max = Math.max(max, d);
    if (d > 6) far++;
    if (Math.abs(a[i] - a[0]) + Math.abs(a[i + 1] - a[1]) + Math.abs(a[i + 2] - a[2]) > 24) fg++;
  }
  const n = a.length / 4;
  return { mae: +(sum / (n * 3)).toFixed(4), max, farPct: +(100 * far / n).toFixed(3), fg };
}

try {
  await goto('/ptr.html', 'window.ready === true');
  for (const backend of ['webgl2', 'webgpu']) {
    const ref = await evalJS(`window.runAdd(${JSON.stringify({ backend, incremental: false, indirect: false })})`);
    const inc = await evalJS(`window.runAdd(${JSON.stringify({ backend, incremental: true, indirect: false, growMem: true, changeMat: true })})`);
    const cmp = compare(ref.px, inc.px);
    check(cmp.mae <= 0.5 && cmp.max <= 8 && cmp.fg > 1000 && inc.grew,
      `${backend}: adding meshes, mat_set and growing memory keeps the direct pointer valid`,
      { ...cmp, grew: inc.grew });

    const glbRef = await evalJS(`window.runGlb(${JSON.stringify({ backend, incremental: false })})`);
    const glbInc = await evalJS(`window.runGlb(${JSON.stringify({ backend, incremental: true, growMem: true })})`);
    const glbCmp = compare(glbRef.px, glbInc.px);
    check(glbCmp.mae <= 0.5 && glbCmp.max <= 8 && glbCmp.fg > 1000 && glbInc.grew,
      `${backend}: GLB store instances after memory growth match the reference`,
      { ...glbCmp, grew: glbInc.grew });

    if (backend === 'webgpu') {
      const gpuRef = await evalJS(`window.runAdd(${JSON.stringify({ backend, incremental: false, indirect: true })})`);
      const gpuInc = await evalJS(`window.runAdd(${JSON.stringify({ backend, incremental: true, indirect: true, growMem: true })})`);
      const gpuCmp = compare(gpuRef.px, gpuInc.px);
      check(gpuCmp.mae <= 0.5 && gpuCmp.max <= 8 && gpuCmp.fg > 1000 && gpuInc.grew,
        'webgpu: GPU-driven indirect uploads refresh the moved record pointer',
        { ...gpuCmp, grew: gpuInc.grew });
    }
  }
  check(errors.length === 0, 'no page errors', errors.slice(0, 6));
  if (!failed) console.log('ALL STORE POINTER CHECKS PASSED');
} catch (e) {
  failed = true;
  console.error(String(e.stack || e));
  if (errors.length) console.error('PAGE ERRORS:', errors.slice(0, 8).join(' | '));
} finally { await page.close(); }
process.exit(failed ? 1 : 0);

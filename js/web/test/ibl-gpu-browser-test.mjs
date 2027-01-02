// GPU HDR environment (IBL) parity check: default GPU path vs the deterministic
// CPU path (window.__cherry3dNoGpuIbl) on WebGL2 and WebGPU, same GLB+HDR.
// Asserts the GPU pipeline is actually used, the final frame differs by MAE<=2,
// and the CPU fallback stays available. Usage:
//   node ibl-gpu-browser-test.mjs <repo root>   (after bash js/web/build.sh)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';
import { writeFixtures } from './scoreboard-fixtures.mjs';

const REPO = path.resolve(process.argv[2] || '.');
const TMP = process.env.CHERRY3D_TMP || process.env.TMPDIR || os.tmpdir();
const FX = fs.mkdtempSync(path.join(TMP, 'ibl-gpu-fx-'));
writeFixtures(FX);
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<script type="module">
import { mount } from '/repo/js/web/index.js';
window.__err = [];
addEventListener('error', e => __err.push(String(e.message || e.error)));
addEventListener('unhandledrejection', e => __err.push(String(e.reason)));
const gpuCanvas = new WeakMap();
window.__glCtx = 0; window.__map = 0;
const glSeen = new WeakSet();
for (const [proto, kind] of [[HTMLCanvasElement.prototype, 'getContext'],
  ...(typeof OffscreenCanvas !== 'undefined' ? [[OffscreenCanvas.prototype, 'getContext']] : [])]) {
  const orig = proto[kind];
  proto[kind] = function (type, ...a) {
    const ctx = orig.call(this, type, ...a);
    if (type === 'webgl2' && ctx && !glSeen.has(ctx)) { glSeen.add(ctx); window.__glCtx++; }
    return ctx;
  };
}
if (typeof GPUBuffer !== 'undefined') {
  const orig = GPUBuffer.prototype.mapAsync;
  GPUBuffer.prototype.mapAsync = function (...a) { window.__map++; return orig.apply(this, a); };
}
if (typeof GPUCanvasContext !== 'undefined') {
  const o = GPUCanvasContext.prototype.configure;
  GPUCanvasContext.prototype.configure = function (d) {
    gpuCanvas.set(this.canvas, { ctx: this, device: d.device, format: d.format });
    return o.call(this, { ...d, usage: (d.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC });
  };
}
async function grabGpu(canvas) {
  const info = gpuCanvas.get(canvas);
  if (!info) return null;
  const { ctx, device, format } = info;
  const tex = ctx.getCurrentTexture(), w = tex.width, h = tex.height;
  const row = (w * 4 + 255) & ~255;
  const buf = device.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: row }, [w, h]);
  device.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(buf.getMappedRange()), out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) out.set(src.subarray(y * row, y * row + w * 4), y * w * 4);
  if (format.startsWith('bgra'))
    for (let i = 0; i < out.length; i += 4) { const r = out[i]; out[i] = out[i + 2]; out[i + 2] = r; }
  buf.unmap(); buf.destroy();
  return out;
}
window.shot = async (backend, noGpu, gltf, env) => {
  window.__cherry3dNoGpuIbl = !!noGpu;
  performance.clearResourceTimings();
  window.__glCtx = 0; window.__map = 0;
  const c = document.createElement('canvas'); c.width = 512; c.height = 512;
  if (backend === 'webgpu') c.dataset.backend = 'webgpu';
  document.body.append(c);
  const t0 = performance.now();
  const b = await mount(c, '/repo/js/web/dist/cherry3d-web.wasm', gltf, env);
  b.pause(); b.frame(0);
  const glCtx = window.__glCtx, mapCount = window.__map;
  let px;
  if (backend === 'webgpu') px = await grabGpu(c);
  else {
    const gl = c.getContext('webgl2');
    px = new Uint8Array(512 * 512 * 4);
    gl.readPixels(0, 0, 512, 512, gl.RGBA, gl.UNSIGNED_BYTE, px);
  }
  const ms = +(performance.now() - t0).toFixed(1);
  b.dispose(); c.remove();
  const resources = performance.getEntriesByType('resource').map(e => e.name.split('/').pop());
  let s = '';
  if (px) for (let i = 0; i < px.length; i += 8192) s += String.fromCharCode(...px.subarray(i, i + 8192));
  return { px: px ? btoa(s) : null, ms, resources, glCtx, mapCount };
};
window.ready = true;
</script></head><body></body></html>`;

const maeOf = (a, b) => {
  if (!a || !b || a.length !== b.length) return null;
  let sum = 0;
  for (let i = 0; i < a.length; i += 4)
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  return +(sum / (a.length / 4 * 3)).toFixed(4);
};
const GLTF = '/fx/heavy.glb', ENV = '/repo/films/showcase/assets/studio_small_09_1k.hdr';
let sess;
try {
  sess = await launch({ '/repo': REPO, '/fx': FX }, { pages: { '/page.html': PAGE } });
  await sess.goto('/page.html', 'window.ready === true');
  for (const backend of ['webgl2', 'webgpu']) {
    await sess.goto('/page.html', 'window.ready === true');
    const gpu = await sess.evalJS(`window.shot(${JSON.stringify(backend)}, false, ${JSON.stringify(GLTF)}, ${JSON.stringify(ENV)})`);
    await sess.goto('/page.html', 'window.ready === true');
    const cpu = await sess.evalJS(`window.shot(${JSON.stringify(backend)}, true, ${JSON.stringify(GLTF)}, ${JSON.stringify(ENV)})`);
    if (!gpu.px || !cpu.px) throw new Error(`${backend}: missing frame (gpu=${!!gpu.px} cpu=${!!cpu.px})`);
    if (!gpu.resources.includes('ibl.js'))
      throw new Error(`${backend}: default path did not use the GPU IBL (resources=${gpu.resources.join(',')})`);
    if (backend === 'webgpu' && !gpu.resources.includes('ibl.wgsl'))
      throw new Error('webgpu: default path did not load wgsl/ibl.wgsl');
    if (cpu.resources.includes('ibl.js'))
      throw new Error(`${backend}: CPU fallback still requested ibl.js`);
    if (backend === 'webgl2' && gpu.glCtx !== 1)
      throw new Error(`webgl2: GPU IBL created ${gpu.glCtx} contexts (expected 1, the main one)`);
    if (backend === 'webgpu' && gpu.mapCount !== 0)
      throw new Error(`webgpu: GPU IBL mapped ${gpu.mapCount} readback buffers (expected 0)`);
    const mae = maeOf(Buffer.from(gpu.px, 'base64'), Buffer.from(cpu.px, 'base64'));
    if (mae == null) throw new Error(`${backend}: frame sizes differ`);
    if (mae > 2) throw new Error(`${backend}: GPU vs CPU IBL MAE=${mae} > 2`);
    console.log(`ok ${backend}: GPU IBL ${gpu.ms} ms vs CPU ${cpu.ms} ms, MAE=${mae}`);
  }
  if (sess.errors.length) throw new Error(`page errors: ${sess.errors.join(' | ')}`);
} finally {
  if (sess) await sess.close();
  fs.rmSync(FX, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

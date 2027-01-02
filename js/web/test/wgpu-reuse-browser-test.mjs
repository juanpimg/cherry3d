// WebGPU device/module reuse across mounts: one requestDevice and one set of
// WGSL shader modules for concurrent and sequential mounts, deferred destroy
// when the last reference is disposed, recovery of every mount after device
// loss with one new device, and wasm fetch overlapped with requestDevice.
// Usage: node wgpu-reuse-browser-test.mjs <repo root>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const REPO = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script type="module">
import { mount } from '/repo/js/web/index.js';
window.instr = { requestDevice: 0, modules: 0, wgsl: 0, wasmStart: 0, deviceResolve: 0 };
const t0 = performance.now();
const origFetch = window.fetch;
window.fetch = function (url, ...a) {
  const u = String(url);
  if (u.endsWith('cherry3d-web.wasm')) window.instr.wasmStart = performance.now() - t0;
  if (u.endsWith('.wgsl')) window.instr.wgsl++;
  return origFetch.call(this, url, ...a);
};
const oRD = GPUAdapter.prototype.requestDevice;
GPUAdapter.prototype.requestDevice = async function (...a) {
  window.instr.requestDevice++;
  const d = await oRD.apply(this, a);
  window.instr.deviceResolve = performance.now() - t0;
  return d;
};
const oCSM = GPUDevice.prototype.createShaderModule;
GPUDevice.prototype.createShaderModule = function (...a) {
  window.instr.modules++;
  return oCSM.apply(this, a);
};
const wasm = '/repo/js/web/dist/cherry3d-web.wasm';
window.mk = async () => {
  const c = document.createElement('canvas'); c.width = 256; c.height = 256;
  c.dataset.backend = 'webgpu'; document.body.append(c);
  const b = await mount(c, wasm);
  b.pause();
  return { c, b };
};
window.drive = async x => {
  x.b.frame(0);
  const px = await x.b.readPixels();
  let n = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] || px[i + 1] || px[i + 2]) n++;
  return n;
};
window.destroy = async x => { x.b.dispose(); x.c.remove(); };
window.lostWithin = async (dev, ms) => {
  const res = await Promise.race([dev.lost.then(() => true), new Promise(r => setTimeout(() => r(false), ms))]);
  return res;
};
window.ready = true;
</script></body></html>`;
let sess;
try {
  sess = await launch({ '/repo': REPO }, { pages: { '/page.html': PAGE } });
  await sess.goto('/page.html', 'window.ready === true');
  const r = await sess.evalJS(`(async () => {
    const s = window.instr;
    const a = await mk();
    const n1 = await drive(a);
    const first = { ...s, backend: a.b.backend, px: n1 };
    const b = await mk();
    const n2 = await drive(b);
    const concurrent = { same: a.b.device === b.b.device, req: s.requestDevice, mod: s.modules,
      wgsl: s.wgsl, px: n2, backend: b.b.backend };
    // Dispose one of two live mounts: device must stay alive for the other.
    const dev = b.b.device;
    await destroy(a);
    await new Promise(r => setTimeout(r, 30));
    const n3 = await drive(b);
    const survived = { px: n3, lost: await Promise.race([dev.lost.then(() => true),
      new Promise(r => setTimeout(() => r(false), 80))]) };
    await destroy(b);
    // Sequential immediate remount reuses the same device/modules.
    const c = await mk();
    await destroy(c);
    const d = await mk();
    const n4 = await drive(d);
    const reuse = { same: d.b.device === dev, req: s.requestDevice, mod: s.modules, px: n4 };
    // Device loss with two live mounts recovers both onto one new device.
    const e = await mk();
    const old = e.b.device;
    const reqBefore = s.requestDevice;
    old.destroy();
    await old.lost;
    for (let i = 0; i < 100 && (e.b.isLost() || d.b.isLost()); i++)
      await new Promise(r => setTimeout(r, 50));
    const n5 = await drive(e), n6 = await drive(d);
    const recovered = { bothLost: e.b.isLost() || d.b.isLost(),
      sameNew: e.b.device === d.b.device, fresh: e.b.device !== old,
      req: s.requestDevice - reqBefore, px: [n5, n6] };
    await destroy(e); await destroy(d);
    const lostAfterLast = await lostWithin(e.b.device, 1000);
    return { first, concurrent, survived, lostAfterLast, reuse, recovered };
  })()`);
  const fail = m => { throw new Error(m + ' ' + JSON.stringify(r)); };
  if (r.first.backend !== 'webgpu' || !r.first.px) fail('first mount failed');
  if (!(r.first.wasmStart <= r.first.deviceResolve + 5))
    fail(`wasm fetch did not overlap requestDevice (wasm ${r.first.wasmStart}, device ${r.first.deviceResolve})`);
  if (!r.concurrent.same || r.concurrent.req !== 1 || r.concurrent.backend !== 'webgpu')
    fail('concurrent mounts did not share the device');
  if (r.concurrent.mod !== r.first.modules || r.concurrent.wgsl !== r.first.wgsl)
    fail('concurrent mounts rebuilt shader modules or refetched WGSL');
  if (!r.survived.px || r.survived.lost) fail('disposing one mount killed the shared device');
  if (!r.lostAfterLast) fail('last dispose did not destroy the idle device');
  if (!r.reuse.same || r.reuse.req !== 1 || r.reuse.mod !== r.first.modules || !r.reuse.px)
    fail('sequential remount did not reuse device/modules');
  if (r.recovered.bothLost || !r.recovered.sameNew || !r.recovered.fresh || r.recovered.req !== 1
      || !r.recovered.px[0] || !r.recovered.px[1])
    fail('device loss did not recover both mounts onto one new device');
  if (sess.errors.length) throw new Error(`page errors: ${sess.errors.join(' | ')}`);
  console.log(`ok: shared device/modules (req=${r.first.requestDevice}, mod=${r.first.modules}, wgsl=${r.first.wgsl}), ` +
    `wasm overlap ${r.first.wasmStart.toFixed(1)}<=${r.first.deviceResolve.toFixed(1)} ms, ` +
    `loss recovery req+${r.recovered.req}`);
} finally {
  if (sess) await sess.close();
}

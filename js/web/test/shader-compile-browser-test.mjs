// Shader compilation discipline: no blocking program query before the parallel
// compile reports completion, and only the variants actually used are queued
// (no linear-HDR variants prewarmed for a default non-post scene).
// Usage: node shader-compile-browser-test.mjs <repo root>   (after bash js/web/build.sh)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { launch } from './wgpu-harness.mjs';

const REPO = path.resolve(process.argv[2] || '.');
const TMP = process.env.CHERRY3D_TMP || process.env.TMPDIR || os.tmpdir();
const FX = fs.mkdtempSync(path.join(TMP, 'shader-compile-fx-'));

function makeGlb() {
  const crcT = (() => { const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t; })();
  const crc32 = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const o = Buffer.alloc(12 + data.length);
    o.writeUInt32BE(data.length, 0); o.write(type, 4, 'ascii'); data.copy(o, 8);
    o.writeUInt32BE(crc32(o.subarray(4, 8 + data.length)), 8 + data.length); return o; };
  const png = (() => {
    const s = 2, raw = Buffer.alloc(s * (1 + s * 4));
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const o = y * (1 + s * 4) + 1 + x * 4;
      raw[o] = 200; raw[o + 1] = 120; raw[o + 2] = 60; raw[o + 3] = 255;
    }
    const head = Buffer.alloc(13);
    head.writeUInt32BE(s, 0); head.writeUInt32BE(s, 4); head.set([8, 6, 0, 0, 0], 8);
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  })();
  const p = Buffer.from(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]).buffer);
  const n = Buffer.from(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]).buffer);
  const uv = Buffer.from(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]).buffer);
  const idx = Buffer.from(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer);
  const parts = [p, n, uv, idx, png];
  const views = [], accessors = [];
  let off = 0;
  for (const b of parts) {
    views.push({ buffer: 0, byteOffset: off, byteLength: b.length });
    off += b.length;
  }
  const acc = (v, type, count, comp, mn, mx) => {
    accessors.push({ bufferView: v, componentType: comp, count, type, ...(mn ? { min: mn, max: mx } : {}) });
    return accessors.length - 1;
  };
  const pos = acc(0, 'VEC3', 4, 5126, [-0.5, -0.5, 0], [0.5, 0.5, 0]);
  const nor = acc(1, 'VEC3', 4, 5126), tex = acc(2, 'VEC2', 4, 5126);
  const ind = acc(3, 'SCALAR', 6, 5123);
  const imgView = views.length - 1;
  const materials = [
    { pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.1, 1], metallicFactor: 0, roughnessFactor: 0.7 } },
    { doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [0.2, 0.8, 0.1, 1], metallicFactor: 0, roughnessFactor: 0.7 } },
    { alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorFactor: [0.1, 0.2, 0.8, 0.5], metallicFactor: 0, roughnessFactor: 0.7 } },
    { alphaMode: 'MASK', alphaCutoff: 0.4, pbrMetallicRoughness: { baseColorFactor: [0.8, 0.8, 0.1, 1], metallicFactor: 0, roughnessFactor: 0.7 } },
    { extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { baseColorFactor: [0.5, 0.1, 0.5, 1] } },
    { pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.7 } },
    { doubleSided: true, pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0, roughnessFactor: 0.7 } },
  ];
  const primitives = materials.map((_, i) => ({
    attributes: { POSITION: pos, NORMAL: nor, TEXCOORD_0: tex }, indices: ind, material: i }));
  const json = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives }], materials,
    textures: [{ source: 0 }], images: [{ bufferView: imgView, mimeType: 'image/png' }],
    extensionsUsed: ['KHR_materials_unlit'],
    accessors, bufferViews: views, buffers: [{ byteLength: off }],
  };
  const j = Buffer.from(JSON.stringify(json));
  const pad = (n, b) => Buffer.alloc((4 - (n % 4)) % 4, b);
  const jp = pad(j.length, 0x20), bin = Buffer.concat(parts), bp = pad(bin.length, 0);
  const total = 12 + 8 + j.length + jp.length + 8 + bin.length + bp.length;
  const out = Buffer.alloc(total);
  out.write('glTF', 0, 'ascii'); out.writeUInt32LE(2, 4); out.writeUInt32LE(total, 8);
  out.writeUInt32LE(j.length + jp.length, 12); out.write('JSON', 16, 'ascii');
  j.copy(out, 20); jp.copy(out, 20 + j.length);
  const bo = 20 + j.length + jp.length;
  out.writeUInt32LE(bin.length + bp.length, bo); out.write('BIN\0', bo + 4, 'ascii');
  bin.copy(out, bo + 8);
  return out;
}
fs.writeFileSync(path.join(FX, 'materials.glb'), makeGlb());
const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script type="module">
import { mount } from '/repo/js/web/index.js';
window.stats = { link: 0, linear: 0, violations: [] };
const pending = new WeakSet(), done = new WeakSet();
const G = WebGL2RenderingContext.prototype;
const oLink = G.linkProgram;
G.linkProgram = function (p) { pending.add(p); return oLink.call(this, p); };
const oGet = G.getProgramParameter;
G.getProgramParameter = function (p, name) {
  if (name === 0x91B1) {
    const r = oGet.call(this, p, name);
    if (r) done.add(p);
    return r;
  }
  if ((name === 35718 || name === 35714) && pending.has(p) && !done.has(p))
    window.stats.violations.push(name);
  return oGet.call(this, p, name);
};
const oSS = G.shaderSource;
G.shaderSource = function (s, src) {
  if (/#define LINEAR_HDR/.test(String(src))) window.stats.linear++;
  return oSS.call(this, s, src);
};
const oLink2 = G.linkProgram;
G.linkProgram = function (p) { window.stats.link++; return oLink2.call(this, p); };
window.run = async () => {
  const c = document.createElement('canvas'); c.width = 256; c.height = 256;
  document.body.append(c);
  const b = await mount(c, '/repo/js/web/dist/cherry3d-web.wasm', '/fx/materials.glb');
  b.pause(); b.frame(0);
  b.dispose(); c.remove();
  return window.stats;
};
window.ready = true;
</script></body></html>`;
let sess;
try {
  sess = await launch({ '/repo': REPO, '/fx': FX }, { pages: { '/page.html': PAGE } });
  await sess.goto('/page.html', 'window.ready === true');
  const r = await sess.evalJS('window.run()');
  if (r.violations.length)
    throw new Error(`blocking program queries before completion: ${r.violations.join(',')}`);
  if (r.linear !== 0)
    throw new Error(`prewarmed ${r.linear} linear-HDR shader sources for a non-post scene`);
  if (r.link < 2 || r.link > 10)
    throw new Error(`unexpected program count: ${r.link} links`);
  if (sess.errors.length) throw new Error(`page errors: ${sess.errors.join(' | ')}`);
  console.log(`ok: ${r.link} programs linked, no blocking query before completion, 0 linear variants`);
} finally {
  if (sess) await sess.close();
  fs.rmSync(FX, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

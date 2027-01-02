// Download overlap and streaming-codec check for the web bridge: wasm, load.js,
// workers.js, GLB and HDR start together, codecs start as soon as the GLB JSON
// header arrives (before the binary body finishes), no URL is requested twice,
// and a failed download leaves no unhandled promise rejection.
// Usage: node load-parallel-browser-test.mjs <repo root>   (after bash js/web/build.sh)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

const REPO = path.resolve(process.argv[2] || '.');
const CUBE = 'RFJBQ08CAgEAAAAMGAEAAQIAAwEEBQYEBwUICQoICwkMDQ4MDg8QERIQEhMUFRYUFhcBAwAJAwAAAwkCAAEBCQMAAgICAwABAQEBA5EjHQ9VDQ+jA6dCc5hoeARwu8H/QqoAAAAA//8PAAABAQEBA1UVVRVZFQxU7vMvAMaPQGswR4UAAAAA/w8AAAADAQANAwEwIwEIAQgGAAjxc2+AAACAgP8DIPB/AAD/BwAAgAAA/P//AP8PAAD/BwAAAAAAAAAAAAAAAAAAAACAPxQAAAAAAAAAAAAAgD8MDA==';
const bytes = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const u32 = (...v) => new Uint8Array(new Uint32Array(v).buffer);
const pad = (b, fill = 0) => bytes(b, new Uint8Array((4 - b.length % 4) % 4).fill(fill));
const dracoGlb = stream => {
  const doc = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0,
      extensions: { KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION: 0 } } } }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] },
      extensions: { KHR_materials_unlit: {} } }],
    extensionsUsed: ['KHR_materials_unlit', 'KHR_draco_mesh_compression'],
    accessors: [{ componentType: 5126, count: 24, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 1] },
      { componentType: 5123, count: 36, type: 'SCALAR' }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: stream.length }],
    buffers: [{ byteLength: stream.length }],
  };
  const json = pad(new TextEncoder().encode(JSON.stringify(doc)), 32);
  return bytes(u32(0x46546C67, 2, 28 + json.length + stream.length, json.length, 0x4E4F534A),
    json, u32(stream.length, 0x004E4942), stream);
};
const MODEL = dracoGlb(new Uint8Array(Buffer.from(CUBE, 'base64')));
const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script type="module">
import { mount } from '/js/web/index.js';
window.unhandled = [];
addEventListener('unhandledrejection', e => window.unhandled.push(String(e.reason)));
window.run = async () => {
  const c = document.createElement('canvas'); c.width = 64; c.height = 64;
  document.body.append(c);
  const b = await mount(c, '/js/web/dist/cherry3d-web.wasm', '/model.glb');
  b.pause(); b.frame(0);
  const gl = c.getContext('webgl2'), px = new Uint8Array(4);
  gl.readPixels(32, 32, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const out = { px: Array.from(px), err: gl.getError() };
  b.dispose(); c.remove();
  return out;
};
window.fail = async () => {
  const c = document.createElement('canvas'); c.width = 64; c.height = 64;
  document.body.append(c);
  try { await mount(c, '/js/web/dist/cherry3d-web.wasm', '/model.glb', '/fail.hdr'); }
  catch (e) { return String(e.message || e); }
  return 'no error';
};
window.ready = true;
</script></body></html>`;
const requests = [];
const counts = new Map();
const now = () => performance.now();
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  const t = now();
  requests.push({ url, t });
  counts.set(url, (counts.get(url) || 0) + 1);
  if (url === '/page.html') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end(PAGE); return;
  }
  if (url === '/model.glb') {
    const jlen = new DataView(MODEL.buffer, MODEL.byteOffset).getUint32(12, true);
    const head = 20 + jlen;
    res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Content-Length': MODEL.length,
      'Cache-Control': 'no-store' });
    res.write(Buffer.from(MODEL.subarray(0, head)));
    setTimeout(() => { if (!res.destroyed) res.end(Buffer.from(MODEL.subarray(head))) }, 700);
    return;
  }
  if (url === '/fail.hdr') { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
  const prefix = '/js/';
  if (!url.startsWith(prefix)) { res.writeHead(404); res.end('not found'); return; }
  const file = path.join(REPO, url.slice(1));
  if (!file.startsWith(REPO) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  const type = { '.js': 'text/javascript', '.wasm': 'application/wasm' }[path.extname(file)] || 'application/octet-stream';
  const body = fs.readFileSync(file);
  // Delay every bridge module/wasm response so a serial cascade is visible.
  setTimeout(() => {
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(body);
  }, 120);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => {
  const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
});
const port = await freePort();
const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'load-par-'));
const chrome = spawn('google-chrome-stable', ['--headless=new', '--use-angle=gl', '--no-sandbox',
  '--disable-dev-shm-usage', '--window-size=300,300', `--remote-debugging-port=${port}`,
  `--user-data-dir=${dir}/profile`, 'about:blank'],
  { stdio: 'ignore', env: { ...process.env, MESA_SHADER_CACHE_DIR: `${dir}/mesa`, TMPDIR: dir } });
const exited = new Promise(r => chrome.once('exit', r));
let target = null;
for (let i = 0; i < 100 && !target; i++) {
  try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page'); } catch {}
  if (!target) await sleep(100);
}
if (!target) throw new Error('Chrome CDP did not start');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let seq = 0; const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { r, j } = pending.get(m.id); pending.delete(m.id);
    m.error ? j(new Error(JSON.stringify(m.error))) : r(m.result);
  }
};
const cdp = (method, params = {}) => new Promise((r, j) => {
  const id = ++seq; pending.set(id, { r, j }); ws.send(JSON.stringify({ id, method, params }));
});
const evalJS = async expression => {
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
try {
  await cdp('Page.enable'); await cdp('Runtime.enable');
  await cdp('Page.navigate', { url: `${base}/page.html` });
  for (let i = 0; i < 100; i++) {
    if (await evalJS('window.ready === true').catch(() => false)) break;
    await sleep(50);
  }
  requests.length = 0; counts.clear();
  const r = await evalJS('window.run()');
  if (r.err) throw new Error(`GL error ${r.err}`);
  await sleep(100);
  const byUrl = u => requests.filter(x => x.url === u);
  for (const u of ['/js/web/dist/cherry3d-web.wasm', '/js/web/dist/load.js',
    '/js/web/dist/workers.js', '/model.glb', '/js/web/dist/cherry3d-draco.wasm']) {
    if (counts.get(u) !== 1) throw new Error(`${u}: ${counts.get(u) || 0} requests (expected 1)`);
  }
  const t0 = Math.min(...requests.map(x => x.t));
  const start = u => byUrl(u)[0].t - t0;
  const wasm = start('/js/web/dist/cherry3d-web.wasm');
  const load = start('/js/web/dist/load.js');
  const workers = start('/js/web/dist/workers.js');
  const glb = start('/model.glb');
  const draco = start('/js/web/dist/cherry3d-draco.wasm');
  const spread = Math.max(wasm, load, workers, glb) - Math.min(wasm, load, workers, glb);
  if (spread > 450) throw new Error(`downloads not started together: spread=${spread.toFixed(1)} ms ` +
    JSON.stringify({ wasm, load, workers, glb, draco }));
  if (draco > 400) throw new Error(`codec waited for the GLB body: draco started at ${draco.toFixed(1)} ms ` +
    `(body finishes ~700 ms after headers)`);
  if (workers > 400) throw new Error(`workers.js started late: ${workers.toFixed(1)} ms`);
  // A failed HDR download rejects the mount without unhandled rejections.
  requests.length = 0; counts.clear();
  const err = await evalJS('window.fail()');
  await sleep(100);
  if (!/invalid HDR|C3D-0060|fetch/i.test(String(err))) throw new Error(`unexpected failure result: ${err}`);
  if (counts.get('/fail.hdr') !== 1) throw new Error(`failed HDR requested ${counts.get('/fail.hdr')} times`);
  if (counts.get('/model.glb') !== 1) throw new Error(`GLB requested ${counts.get('/model.glb')} times on failed load`);
  const unhandled = await evalJS('window.unhandled');
  if (unhandled.length) throw new Error(`unhandled rejections: ${unhandled.join(' | ')}`);
  console.log(`ok: parallel downloads spread=${spread.toFixed(1)} ms, draco=${draco.toFixed(1)} ms, ` +
    `failed download clean (${err})`);
} finally {
  try { ws.close(); } catch {}
  chrome.kill('SIGTERM');
  await Promise.race([exited, sleep(3000).then(() => chrome.kill('SIGKILL'))]);
  await exited;
  server.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// A GLB crowd with its own pose per instance must keep drawing with punctual
// lights, their shadows and GI, on WebGL2 and WebGPU, with matching pixels.
//
//   node js/web/test/store-gltf-lit-browser-test.mjs [repo]
//
// Without a GPU, Chrome needs --use-angle=swiftshader,
// --enable-unsafe-swiftshader and --use-vulkan=swiftshader.
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><body><script type="module">
import { createScene } from '/repo/js/web/api.js';
const wait = ms => new Promise(r => setTimeout(r, ms));
window.run = async (backend, phase, mode) => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  c.style.cssText = 'width:320px;height:180px'; document.body.append(c);
  const app = await createScene(c, { wasmUrl: '/repo/js/web/dist/cherry3d-web.wasm',
    backend: backend === 'webgpu' ? 'webgpu' : undefined, gltf: '/repo/films/showcase/assets/Fox.glb',
    autoStart: false, camera: { position: [0, 220, 420], target: [0, 0, 0], far: 4000 },
    light: { ambient: [0.2, 0.2, 0.2], direction: [0.3, 0.8, 0.4], color: [1, 1, 1] } });
  app.pause(); await app.whenReady(); app.si()[800] = 0xFFFFFFFF;
  app.crowd(9, 0); app.si()[8341] = phase;
  if (mode.includes('gi')) app.si()[11050] = 1;
  if (mode.includes('point') || mode === 'shadow') app.pointLight({ position: [0, 300, 0], range: 2000,
    color: [1, 1, 1], shadow: mode === 'shadow', spot: mode === 'shadow', coneCos: 0.3, penumbraCos: 0.5 });
  // Effect modules load lazily: give them a frame and time before the shot.
  app.frame(0); await wait(mode.includes('gi') ? 2500 : 100); app.frame(0.2); await wait(100); app.frame(0.4);
  let px;
  if (backend === 'webgpu') px = await app.bridge.readPixels();
  else { const k = new OffscreenCanvas(320, 180).getContext('2d'); app.frame(0.4);
    k.drawImage(c, 0, 0); px = k.getImageData(0, 0, 320, 180).data; }
  const out = { px, error: app.si()[8344], gl: backend === 'webgpu' ? 0 : c.getContext('webgl2').getError() };
  app.dispose(); c.remove(); return out;
};
const compare = (a, b) => { let sum = 0, fg = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let k = 0; k < 3; k++) sum += Math.abs(a[i + k] - b[i + k]);
    if (Math.abs(a[i] - a[0]) + Math.abs(a[i + 1] - a[1]) + Math.abs(a[i + 2] - a[2]) > 12) fg++;
  }
  return { mae: sum / (a.length * 0.75), fg }; };
window.check = async mode => {
  const r = {};
  for (const b of ['webgl2', 'webgpu']) r[b] = { shared: await run(b, 0, mode), own: await run(b, 1, mode) };
  const row = {};
  for (const b of ['webgl2', 'webgpu']) row[b] = { fg: compare(r[b].own.px, r[b].own.px).fg,
    poseMae: compare(r[b].shared.px, r[b].own.px).mae, error: r[b].own.error, gl: r[b].own.gl };
  row.backendMae = compare(r.webgl2.own.px, r.webgpu.own.px).mae;
  return row;
};
window.ready = true;
</script></body>`;
const page = await launch({ '/repo/': ROOT }, { pages: { '/lit.html': PAGE } });
const { evalJS, goto, errors } = page;
let failed = false;
try {
  await goto('/lit.html', 'window.ready === true');
  for (const mode of ['plain', 'point', 'shadow', 'gi', 'gi+point']) {
    const r = await evalJS(`check(${JSON.stringify(mode)})`);
    const ok = r.backendMae < 0.5 && ['webgl2', 'webgpu'].every(b => r[b].fg > 1500
      && r[b].poseMae > 0.5 && r[b].error === 0 && r[b].gl === 0);
    console.log(`${ok ? 'ok' : 'FAIL'}: ${mode} ${JSON.stringify(r)}`);
    if (!ok) failed = true;
  }
  if (errors.length) { failed = true; console.log('FAIL: console errors', errors.slice(0, 6).join(' | ')); }
  if (!failed) console.log('ALL STORE GLTF LIT CHECKS PASSED');
} catch (e) {
  failed = true;
  console.error(String(e.stack || e));
} finally { await page.close().catch(() => {}); }
process.exit(failed ? 1 : 0);

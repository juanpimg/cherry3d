// updatePointLight/removePointLight must render like a scene built that way.
//
//   node js/web/test/api-lights-update-browser-test.mjs [repo]
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><body><script type="module">
import { createScene } from '/repo/js/web/api.js';
const LEFT = { position: [-2, 2.5, 0], color: [6, 2, 1] };
const RIGHT = { position: [2, 2.5, 0], color: [1, 2, 6] };
async function scene(backend, build) {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  c.style.cssText = 'width:320px;height:180px'; document.body.append(c);
  const app = await createScene(c, { wasmUrl: '/repo/js/web/dist/cherry3d-web.wasm',
    backend: backend === 'webgpu' ? 'webgpu' : undefined, autoStart: false, pointLight: true,
    camera: { position: [0, 3, 6], target: [0, 0, 0] } });
  app.pause(); await app.whenReady();
  app.mesh({ plane: [8, 8], rotation: [-Math.PI / 2, 0, 0] });
  app.mesh({ position: [0, 0.5, 0] });
  const extra = build(app);
  app.frame(0); await new Promise(r => setTimeout(r, 100)); app.frame(0);
  let px;
  if (backend === 'webgpu') px = await app.bridge.readPixels();
  else { const k = new OffscreenCanvas(320, 180).getContext('2d'); app.frame(0);
    k.drawImage(c, 0, 0); px = k.getImageData(0, 0, 320, 180).data; }
  app.dispose(); c.remove();
  return { px, extra };
}
const differs = (a, b) => { let n = 0;
  for (let i = 0; i < a.length; i += 4)
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 6) n++;
  return n; };
window.check = async backend => {
  const right = await scene(backend, app => { app.pointLight(RIGHT); });
  const left = await scene(backend, app => { app.pointLight(LEFT); });
  const moved = await scene(backend, app => { app.updatePointLight(app.pointLight(LEFT), RIGHT); });
  const removed = await scene(backend, app => {
    const first = app.pointLight(LEFT), second = app.pointLight(RIGHT);
    app.frame(0); app.removePointLight(first);
    app.updatePointLight(second, { range: 10 });
    let stale = '';
    try { app.removePointLight(first); } catch (e) { stale = e.message; }
    return stale;
  });
  return { sides: differs(left.px, right.px), moved: differs(moved.px, right.px),
    removed: differs(removed.px, right.px), stale: removed.extra };
};
window.ready = true;
</script></body>`;
const page = await launch({ '/repo/': ROOT }, { pages: { '/lights.html': PAGE } });
const { evalJS, goto, errors } = page;
let failed = false;
try {
  await goto('/lights.html', 'window.ready === true');
  for (const backend of ['webgl2', 'webgpu']) {
    const r = await evalJS(`check(${JSON.stringify(backend)})`);
    const ok = r.sides > 500 && r.moved === 0 && r.removed === 0 && r.stale.includes('unknown light');
    console.log(`${ok ? 'ok' : 'FAIL'}: ${backend} ${JSON.stringify(r)}`);
    if (!ok) failed = true;
  }
  if (errors.length) { failed = true; console.log('FAIL: console errors', errors.slice(0, 6).join(' | ')); }
  if (!failed) console.log('ALL LIGHT UPDATE CHECKS PASSED');
} catch (e) {
  failed = true;
  console.error(String(e.stack || e));
} finally { await page.close().catch(() => {}); }
process.exit(failed ? 1 : 0);

// Several GLB models in one scene: a model combined alone draws as loaded
// directly, transforms apply, every model animates and the backends match.
//
//   node js/web/test/api-models-browser-test.mjs [repo]
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><body><script type="module">
import { createScene } from '/repo/js/web/api.js';
const FOX = '/repo/films/showcase/assets/Fox.glb';
const CUBE = '/repo/js/web/assets/animated-cube.glb';
const render = async (gltf, backend, time = 0) => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  c.style.cssText = 'width:320px;height:180px'; document.body.append(c);
  const app = await createScene(c, { gltf, autoStart: false,
    wasmUrl: backend ? '/repo/js/web/dist/cherry3d-web.wasm' : undefined,
    backend: backend === 'webgpu' ? 'webgpu' : undefined,
    camera: { position: [0, 60, 320], target: [0, 40, 0], far: 2000 } });
  app.pause(); await app.whenReady();
  app.frame(0); await new Promise(r => setTimeout(r, 100)); app.frame(0);
  app.frame(time); app.frame(time);
  let px;
  if (backend === 'webgpu') px = Array.from(await app.bridge.readPixels());
  else { const k = new OffscreenCanvas(320, 180).getContext('2d'); app.frame(time);
    k.drawImage(c, 0, 0); px = Array.from(k.getImageData(0, 0, 320, 180).data); }
  app.dispose(); c.remove();
  return px;
};
const lit = (px, i) => Math.abs(px[i] - px[0]) + Math.abs(px[i + 1] - px[1])
  + Math.abs(px[i + 2] - px[2]) > 12;
const sides = px => { let left = 0, right = 0;
  for (let i = 0; i < px.length; i += 4) if (lit(px, i)) (i / 4) % 320 < 160 ? left++ : right++;
  return [left, right]; };
const differing = (a, b, from = 0, to = 320) => { let n = 0;
  for (let i = 0; i < a.length; i += 4) { const x = (i / 4) % 320;
    if (x >= from && x < to && (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2])) n++; }
  return n; };
const apart = (a, b) => { let s = 0;
  for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) s += Math.abs(a[i + k] - b[i + k]);
  return s / (a.length * 0.75); };
window.check = async backend => {
  const direct = await render(FOX, backend, 0.4), alone = await render([FOX], backend, 0.4);
  const pair = [{ url: FOX, position: [-90, 0, 0], rotation: [0, 1.57, 0] },
    { url: CUBE, position: [90, 40, 0], scale: 30 }];
  const both = await render(pair, backend), later = await render(pair, backend, 0.4);
  const twins = await render([{ url: FOX, position: [-90, 0, 0] },
    { url: FOX, position: [90, 0, 0] }], backend, 0.4);
  return { same: differing(direct, alone), sides: sides(both), twins: sides(twins),
    movedLeft: differing(both, later, 0, 160), movedRight: differing(both, later, 160, 320), both };
};
window.run = async () => {
  const out = {};
  for (const backend of [undefined, 'webgl2', 'webgpu']) out[backend || 'gltf runtime'] = await check(backend);
  out.mae = apart(out.webgl2.both, out.webgpu.both);
  for (const r of Object.values(out)) delete r.both;
  return out;
};
window.errors_ = async () => {
  const c = document.createElement('canvas'); c.width = 32; c.height = 32;
  c.style.cssText = 'width:32px;height:32px'; document.body.append(c);
  const thrown = gltf => createScene(c, { gltf, autoStart: false }).then(() => '', e => e.message);
  return [await thrown([]), await thrown([{ url: FOX, positon: [0, 0, 0] }]),
    await thrown(['/missing.glb'])];
};
window.ready = true;
</script></body>`;
const page = await launch({ '/repo/': ROOT }, { pages: { '/models.html': PAGE } });
const { evalJS, goto, errors } = page;
let failed = false;
const report = (ok, name, data) => {
  console.log(`${ok ? 'ok' : 'FAIL'}: ${name} ${JSON.stringify(data)}`);
  if (!ok) failed = true;
};
try {
  await goto('/models.html', 'window.ready === true');
  const out = await evalJS('run()');
  for (const name of ['gltf runtime', 'webgl2', 'webgpu']) {
    const r = out[name];
    report(r.same === 0 && r.sides.every(n => n > 300) && r.twins.every(n => n > 300)
      && r.movedLeft > 50 && r.movedRight > 50, name, r);
  }
  report(out.mae < 1, 'backends match', out.mae);
  const e = await evalJS('errors_()');
  report(/at least one/.test(e[0]) && /positon/.test(e[1]) && /could not load/.test(e[2]), 'errors', e);
  const other = errors.filter(x => !/missing\.glb|404/.test(x));
  if (other.length) report(false, 'console errors', other.slice(0, 6));
  if (!failed) console.log('ALL MODEL CHECKS PASSED');
} catch (e) {
  failed = true;
  console.error(String(e.stack || e));
} finally { await page.close().catch(() => {}); }
process.exit(failed ? 1 : 0);

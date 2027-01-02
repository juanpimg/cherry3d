// The orthographic camera: equal sizes at any depth, picking, lights and
// shadows, and matching pixels on WebGL2 and WebGPU.
//
//   node js/web/test/api-ortho-browser-test.mjs [repo]
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><body><script type="module">
import { createScene } from '/repo/js/web/api.js';
window.run = async (backend, ortho, lit, gltf) => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  c.style.cssText = 'width:320px;height:180px'; document.body.append(c);
  const app = await createScene(c, { wasmUrl: '/repo/js/web/dist/cherry3d-web.wasm',
    backend: backend === 'webgpu' ? 'webgpu' : undefined, autoStart: false, pointLight: true,
    gltf: gltf ? '/repo/films/showcase/assets/Fox.glb' : undefined,
    camera: gltf ? { position: [0, 40, 400], target: [0, 40, 0], far: 2000, orthoHeight: ortho ? 160 : 0 }
      : { position: [0, 0, 10], target: [0, 0, 0], orthoHeight: ortho ? 4 : 0 },
    light: { ambient: [0.3, 0.3, 0.3], direction: [0.3, 0.6, 0.8], color: [1, 1, 1], cascades: lit ? 2 : 0 } });
  app.pause(); await app.whenReady();
  if (!gltf) {
    app.mesh({ color: [1, 0, 0, 1], position: [-1.2, 0, 0] });
    app.mesh({ color: [0, 0, 1, 1], position: [1.2, 0, -8] });
  }
  if (lit) app.pointLight({ position: gltf ? [0, 100, 100] : [0, 2, 3], range: 500, color: [1, 1, 1] });
  app.frame(0); await new Promise(r => setTimeout(r, 100)); app.frame(0);
  let px;
  if (backend === 'webgpu') px = await app.bridge.readPixels();
  else { const k = new OffscreenCanvas(320, 180).getContext('2d'); app.frame(0);
    k.drawImage(c, 0, 0); px = k.getImageData(0, 0, 320, 180).data; }
  const gl = backend === 'webgpu' ? 0 : c.getContext('webgl2').getError();
  app.dispose(); c.remove();
  return { px, gl };
};
const count = (px, f) => { let n = 0;
  for (let i = 0; i < px.length; i += 4) if (f(px[i], px[i + 1], px[i + 2])) n++; return n; };
const red = (r, g, b) => r > 60 && r > 2 * g && r > 2 * b;
const blue = (r, g, b) => b > 60 && b > 2 * g && b > 2 * r;
const apart = (a, b) => { let s = 0;
  for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) s += Math.abs(a[i + k] - b[i + k]);
  return s / (a.length * 0.75); };
window.check = async () => {
  const out = {};
  for (const [name, lit, gltf] of [['flat', false, false], ['lit', true, false],
    ['gltf', false, true], ['gltf lit', true, true]]) {
    const gpu = await run('webgpu', true, lit, gltf), gl = await run('webgl2', true, lit, gltf);
    const persp = await run('webgl2', false, lit, gltf);
    out[name] = { backendMae: apart(gl.px, gpu.px), gl: gl.gl, changed: apart(gl.px, persp.px),
      fg: count(gl.px, (r, g, b) => Math.abs(r - gl.px[0]) + Math.abs(g - gl.px[1]) + Math.abs(b - gl.px[2]) > 12),
      red: count(gl.px, red), blue: count(gl.px, blue),
      perspRed: count(persp.px, red), perspBlue: count(persp.px, blue) };
  }
  return out;
};
// The minimal runtimes (\`core\` and \`gltf\`) carry the camera too.
window.minimal = async gltf => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  c.style.cssText = 'width:320px;height:180px'; document.body.append(c);
  const app = await createScene(c, { autoStart: false,
    gltf: gltf ? '/repo/films/showcase/assets/Fox.glb' : undefined,
    camera: { position: [0, 0, gltf ? 400 : 10], target: [0, gltf ? 40 : 0, 0], far: 2000 } });
  app.pause(); await app.whenReady();
  if (!gltf) app.mesh({ color: [1, 0, 0, 1] });
  const size = () => { const k = new OffscreenCanvas(320, 180).getContext('2d'); app.frame(0);
    k.drawImage(c, 0, 0); const px = k.getImageData(0, 0, 320, 180).data;
    return count(px, (r, g, b) => Math.abs(r - px[0]) + Math.abs(g - px[1]) + Math.abs(b - px[2]) > 12); };
  app.frame(0); const persp = size();
  app.camera.orthoHeight = gltf ? 160 : 4; const ortho = size();
  app.camera.orthoHeight = gltf ? 320 : 8; const wide = size();
  app.dispose(); c.remove();
  return { persp, ortho, wide };
};
window.picks = async () => {
  const c = document.createElement('canvas'); c.id = 'pick';
  c.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:180px'; document.body.append(c);
  window.ids = [];
  const app = await createScene(c, { wasmUrl: '/repo/js/web/dist/cherry3d-web.wasm', autoStart: false,
    camera: { position: [0, 0, 10], target: [0, 0, 0], orthoHeight: 4 }, onPick: id => window.ids.push(id) });
  app.pause(); await app.whenReady();
  app.mesh({ position: [-1.2, 0, 0] }); app.mesh({ position: [1.2, 0, -8] });
  app.frame(0); window.pickApp = app;
};
window.ready = true;
</script></body>`;
const page = await launch({ '/repo/': ROOT }, { pages: { '/ortho.html': PAGE } });
const { cdp, evalJS, goto, errors, sleep } = page;
let failed = false;
const report = (ok, name, data) => {
  console.log(`${ok ? 'ok' : 'FAIL'}: ${name} ${JSON.stringify(data)}`);
  if (!ok) failed = true;
};
try {
  await goto('/ortho.html', 'window.ready === true');
  const out = await evalJS('check()');
  for (const [name, r] of Object.entries(out)) {
    let ok = r.backendMae < 0.5 && r.gl === 0 && r.fg > 500 && r.changed > 0.1;
    // Same cube, 8 units apart: equal in orthographic, smaller in perspective.
    if (name === 'flat') ok &&= r.red > 500 && Math.abs(r.red - r.blue) < r.red * 0.02
      && r.perspBlue < r.perspRed * 0.5;
    report(ok, name, r);
  }
  for (const gltf of [false, true]) {
    const r = await evalJS(`minimal(${gltf})`);
    report(r.ortho !== r.persp && Math.abs(r.ortho / r.wide - 4) < 0.3,
      `minimal ${gltf ? 'gltf' : 'core'} runtime`, r);
  }
  await evalJS('picks()');
  // World x = -1.2 and 1.2 at 45 px per unit around the centre.
  for (const x of [106, 214, 10]) {
    for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent',
      { type, x, y: 90, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    await sleep(100);
    await evalJS('window.pickApp.frame(0), window.pickApp.frame(0), 1');
  }
  const ids = await evalJS('window.ids');
  report(JSON.stringify(ids) === '[0,1,null]', 'picking', ids);
  if (errors.length) report(false, 'console errors', errors.slice(0, 6));
  if (!failed) console.log('ALL ORTHOGRAPHIC CHECKS PASSED');
} catch (e) {
  failed = true;
  console.error(String(e.stack || e));
} finally { await page.close().catch(() => {}); }
process.exit(failed ? 1 : 0);

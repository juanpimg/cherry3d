// Standard (roughness/metalness) materials on runtime meshes: highlights,
// metals, lights, shadows, post output, untouched flat meshes and matching
// pixels on WebGL2 and WebGPU.
//
//   node js/web/test/api-standard-browser-test.mjs [repo]
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><body><script type="module">
import { createScene } from '/repo/js/web/api.js';
const scene = async (backend, options = {}) => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  c.style.cssText = 'width:320px;height:180px'; document.body.append(c);
  const app = await createScene(c, { wasmUrl: '/repo/js/web/dist/cherry3d-web.wasm',
    backend: backend === 'webgpu' ? 'webgpu' : undefined, autoStart: false, standard: true,
    camera: { position: [0, 0, 7], target: [0, 0, 0] },
    light: { ambient: [0.2, 0.2, 0.2], direction: [0.3, 0.5, 0.8], color: [2, 2, 2],
      cascades: options.cascades || 0 }, post: options.post });
  app.pause(); await app.whenReady();
  const shot = async () => {
    app.frame(0); await new Promise(r => setTimeout(r, 100)); app.frame(0);
    let px;
    if (backend === 'webgpu') px = await app.bridge.readPixels();
    else { const k = new OffscreenCanvas(320, 180).getContext('2d'); app.frame(0);
      k.drawImage(c, 0, 0); px = k.getImageData(0, 0, 320, 180).data; }
    return Array.from(px);
  };
  const done = () => {
    const gl = backend === 'webgpu' ? 0 : c.getContext('webgl2').getError();
    app.dispose(); c.remove(); return gl;
  };
  return { app, shot, done };
};
const ball = (app, x, extra, y = 0) =>
  app.mesh({ sphere: [0.9, 32, 20], color: [0.8, 0.3, 0.1, 1], position: [x, y, 0], ...extra });
// Luma statistics of one screen half.
const stats = (px, right) => { let peak = 0, sum = 0, n = 0;
  for (let y = 0; y < 180; y++) for (let x = right ? 160 : 0; x < (right ? 320 : 160); x++) {
    const i = (y * 320 + x) * 4, v = px[i] + px[i + 1] + px[i + 2];
    if (Math.abs(px[i] - px[0]) + Math.abs(px[i + 1] - px[1]) + Math.abs(px[i + 2] - px[2]) > 12) {
      peak = Math.max(peak, px[i + 1]); sum += v; n++; } }
  return { peak, mean: n ? sum / n : 0, n }; };
const apart = (a, b) => { let s = 0;
  for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) s += Math.abs(a[i + k] - b[i + k]);
  return s / (a.length * 0.75); };
const differing = (a, b, right) => { let n = 0;
  for (let y = 0; y < 180; y++) for (let x = right ? 160 : 0; x < (right ? 320 : 160); x++)
    for (let k = 0; k < 3; k++) if (a[(y * 320 + x) * 4 + k] !== b[(y * 320 + x) * 4 + k]) { n++; break; }
  return n; };

const VARIANTS = [['sun', {}, false], ['lights', {}, true], ['shadows', { cascades: 2 }, true],
  // Point lights plus post is not here: the flat lit program already fails
  // on WebGL2 there (GL error 1282 with no standard material at all).
  ['post', { post: { hdr: true } }, false]];

const render = async (backend, options, point) => {
  const s = await scene(backend, options);
  const floorless = point ? () => s.app.pointLight({ position: [0, 2, 3], range: 20,
    color: [6, 6, 6] }) : () => {};
  floorless();
  ball(s.app, -1.5, { roughness: 1 });
  ball(s.app, 1.5, { roughness: 0.25 });
  const rough = await s.shot();
  const gl = s.done();
  return { px: rough, gl };
};

window.check = async () => {
  const out = {};
  for (const [name, options, point] of VARIANTS) {
    const gl = await render('webgl2', options, point), gpu = await render('webgpu', options, point);
    out[name] = { mae: apart(gl.px, gpu.px), gl: gl.gl,
      rough: stats(gl.px, false), glossy: stats(gl.px, true) };
  }
  return out;
};
window.materials = async backend => {
  // A dielectric and a metal sharing colour and roughness.
  const s = await scene(backend);
  const id = s.app.material({ color: [0.8, 0.3, 0.1, 1], roughness: 0.7 });
  s.app.mesh({ sphere: [0.9, 32, 20], material: id, position: [-1.5, 0, 0] });
  const metal = ball(s.app, 1.5, { roughness: 0.7, metalness: 1 });
  const first = await s.shot();
  // Recolouring keeps the material standard.
  metal.setColor([0.1, 0.8, 0.3, 1]);
  const recoloured = await s.shot();
  const gl = s.done();
  return { gl, dielectric: stats(first, false), metal: stats(first, true),
    sameLeft: differing(first, recoloured, false), changedRight: differing(first, recoloured, true) };
};
// A flat mesh keeps its exact pixels next to a standard one.
window.flat = async (backend, point) => {
  const shots = [];
  for (const standard of [false, true]) {
    const s = await scene(backend);
    if (point) s.app.pointLight({ position: [0, 2, 3], range: 20, color: [3, 3, 3] });
    ball(s.app, -1.5, {});
    ball(s.app, 1.5, standard ? { roughness: 0.3 } : {});
    ball(s.app, -1.5, {}, -1.9);
    shots.push(await s.shot());
    s.done();
  }
  return { left: differing(shots[0], shots[1], false), right: differing(shots[0], shots[1], true) };
};
// With cascades, a mesh left out of the colour pass must not shift the
// transforms of the others (WebGPU shared one record range with the shadows).
window.culled = async () => {
  const shots = [];
  for (const backend of ['webgl2', 'webgpu']) {
    const s = await scene(backend, { cascades: 2 });
    ball(s.app, 60, {});
    s.app.mesh({ sphere: [0.9, 32, 20], color: [0.1, 0.8, 0.2, 1], position: [-1.5, 0, 0] });
    ball(s.app, 1.5, {});
    shots.push(await s.shot());
    s.done();
  }
  return { mae: apart(shots[0], shots[1]) };
};
window.errors_ = async () => {
  const s = await scene('webgl2'), out = {};
  const thrown = f => { try { f(); return ''; } catch (e) { return e.message; } };
  out.range = thrown(() => s.app.mesh({ roughness: 2 }));
  out.instances = thrown(() => s.app.instances({ count: 1, roughness: 0.5 }));
  const id = s.app.material({ metalness: 1 });
  out.shared = thrown(() => s.app.instances({ count: 1, material: id }));
  out.override = thrown(() => s.app.mesh({ material: id, roughness: 0.5 }));
  s.done();
  const c = document.createElement('canvas'); c.width = 32; c.height = 32;
  c.style.cssText = 'width:32px;height:32px'; document.body.append(c);
  const small = await createScene(c, { autoStart: false });
  out.core = thrown(() => small.mesh({ roughness: 0.5 }));
  small.dispose(); c.remove();
  return out;
};
window.ready = true;
</script></body>`;
const page = await launch({ '/repo/': ROOT }, { pages: { '/standard.html': PAGE } });
const { evalJS, goto, errors } = page;
let failed = false;
const report = (ok, name, data) => {
  console.log(`${ok ? 'ok' : 'FAIL'}: ${name} ${JSON.stringify(data)}`);
  if (!ok) failed = true;
};
try {
  await goto('/standard.html', 'window.ready === true');
  const out = await evalJS('check()');
  for (const [name, r] of Object.entries(out)) {
    // The glossy ball has a brighter highlight than the rough one.
    report(r.mae < 0.5 && r.gl === 0 && r.rough.n > 500 && r.glossy.n > 500
      && r.glossy.peak > r.rough.peak + 10, name, r);
  }
  for (const backend of ['webgl2', 'webgpu']) {
    const r = await evalJS(`materials('${backend}')`);
    report(r.gl === 0 && r.metal.mean < r.dielectric.mean * 0.85 && r.sameLeft === 0
      && r.changedRight > 500, `${backend} metal`, r);
    for (const point of [false, true]) {
      const f = await evalJS(`flat('${backend}', ${point})`);
      report(f.left === 0 && f.right > 500, `${backend} flat untouched${point ? ' lit' : ''}`, f);
    }
  }
  const culled = await evalJS('culled()');
  report(culled.mae < 0.5, 'cascades with a culled mesh', culled);
  const e = await evalJS('errors_()');
  report(/0 to 1/.test(e.range) && /instances/.test(e.instances) && /instances/.test(e.shared)
    && /app.material/.test(e.override) && /standard: true/.test(e.core), 'errors', e);
  if (errors.length) report(false, 'console errors', errors.slice(0, 6));
  if (!failed) console.log('ALL STANDARD MATERIAL CHECKS PASSED');
} catch (e) {
  failed = true;
  console.error(String(e.stack || e));
} finally { await page.close().catch(() => {}); }
process.exit(failed ? 1 : 0);

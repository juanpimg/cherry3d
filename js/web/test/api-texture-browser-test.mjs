// Colour textures on box, sphere and plane: orientation as in three.js, tint,
// lights, shadows, post, the declarative scene and matching backends.
//
//   node js/web/test/api-texture-browser-test.mjs [repo]
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><body><script type="module">
import { createScene } from '/repo/js/web/api.js';
// Quadrants: red top left, green top right, blue bottom left, white bottom right.
const art = document.createElement('canvas'); art.width = art.height = 64;
{ const k = art.getContext('2d');
  ['#ff0000', '#00ff00', '#0000ff', '#ffffff'].forEach((c, i) => {
    k.fillStyle = c; k.fillRect((i % 2) * 32, (i >> 1) * 32, 32, 32); }); }
const url = art.toDataURL();
const canvas = () => { const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  c.style.cssText = 'width:320px;height:180px'; document.body.append(c); return c; };
const read = async (app, c, backend) => {
  app.frame(0); await new Promise(r => setTimeout(r, 100)); app.frame(0);
  if (backend === 'webgpu') return Array.from(await app.bridge.readPixels());
  const k = new OffscreenCanvas(320, 180).getContext('2d'); app.frame(0);
  k.drawImage(c, 0, 0); return Array.from(k.getImageData(0, 0, 320, 180).data);
};
const LIGHT = { ambient: [2, 2, 2], direction: [0, 0, 1], color: [0, 0, 0] };
window.render = async (backend, shape, view, options = {}) => {
  const c = canvas();
  const app = await createScene(c, { wasmUrl: '/repo/js/web/dist/cherry3d-web.wasm',
    backend: backend === 'webgpu' ? 'webgpu' : undefined, autoStart: false, standard: true,
    camera: { position: view, target: [0, 0, 0] },
    light: options.lit ? { ambient: [0.5, 0.5, 0.5], direction: [0.3, 0.5, 0.8], color: [2, 2, 2],
      cascades: 2 } : LIGHT, post: options.post });
  app.pause(); await app.whenReady();
  if (options.lit) app.pointLight({ position: [0, 2, 3], range: 20, color: [3, 3, 3] });
  const map = await app.texture(url);
  app.mesh({ ...shape, map, color: options.color });
  const px = await read(app, c, backend);
  const gl = backend === 'webgpu' ? 0 : c.getContext('webgl2').getError();
  app.dispose(); c.remove();
  return { px, gl };
};
// Dominant colour name at a pixel.
const name = (px, x, y) => { const i = (y * 320 + x) * 4, [r, g, b] = [px[i], px[i + 1], px[i + 2]];
  if (r > 150 && g > 150 && b > 150) return 'w';
  if (r > g + 60 && r > b + 60) return 'r';
  if (g > r + 60 && g > b + 60) return 'g';
  if (b > r + 60 && b > g + 60) return 'b';
  return '.'; };
const quads = (px, d = 14) => [[-d, -d], [d, -d], [-d, d], [d, d]]
  .map(([x, y]) => name(px, 160 + x, 90 + y)).join('');
const apart = (a, b) => { let s = 0;
  for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) s += Math.abs(a[i + k] - b[i + k]);
  return s / (a.length * 0.75); };
const SHAPES = {
  'box +z': [{ box: [2, 2, 2] }, [0, 0, 5]], 'box -z': [{ box: [2, 2, 2] }, [0, 0, -5]],
  'box +x': [{ box: [2, 2, 2] }, [5, 0, 0]], 'box -x': [{ box: [2, 2, 2] }, [-5, 0, 0]],
  'box +y': [{ box: [2, 2, 2] }, [0, 5, 0.01]], 'box -y': [{ box: [2, 2, 2] }, [0, -5, 0.01]],
  plane: [{ plane: [2.5, 2.5] }, [0, 0, 5]],
  // three.js puts u = 0.5 of a sphere on +x and the seam on -x.
  'sphere +x': [{ sphere: [1.4, 48, 32] }, [5, 0, 0]],
  'sphere seam': [{ sphere: [1.4, 48, 32] }, [-5, 0, 0]],
};
window.check = async () => {
  const out = {};
  for (const [key, [shape, view]] of Object.entries(SHAPES)) {
    const gl = await render('webgl2', shape, view), gpu = await render('webgpu', shape, view);
    out[key] = { gl: quads(gl.px), gpu: quads(gpu.px), mae: apart(gl.px, gpu.px), error: gl.gl };
  }
  return out;
};
window.extras = async () => {
  const out = {};
  for (const [key, options] of [['lit', { lit: true }], ['post', { post: { hdr: true } }]]) {
    const gl = await render('webgl2', { box: [2, 2, 2] }, [1, 1, 5], options),
      gpu = await render('webgpu', { box: [2, 2, 2] }, [1, 1, 5], options);
    out[key] = { mae: apart(gl.px, gpu.px), error: gl.gl, quads: quads(gl.px) };
  }
  const tinted = await render('webgl2', { box: [2, 2, 2] }, [0, 0, 5], { color: [1, 0, 0, 1] });
  out.tint = quads(tinted.px);
  const c = canvas();
  const app = await createScene(c, { autoStart: false, light: LIGHT,
    camera: { position: [0, 0, 5], target: [0, 0, 0] },
    objects: [{ plane: [2.5, 2.5], map: url }] });
  app.pause(); await app.whenReady();
  out.declared = quads(await read(app, c, 'webgl2'));
  const thrown = f => { try { f(); return ''; } catch (e) { return e.message; } };
  out.url = thrown(() => app.mesh({ map: url }));
  const map = await app.texture(url);
  out.custom = thrown(() => app.mesh({ map, custom: { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1], indices: [0, 1, 2] } }));
  out.missing = await app.texture('/nope.png').then(() => '', e => e.message);
  app.dispose(); c.remove();
  return out;
};
window.ready = true;
</script></body>`;
const page = await launch({ '/repo/': ROOT }, { pages: { '/texture.html': PAGE } });
const { evalJS, goto, errors } = page;
let failed = false;
const report = (ok, name, data) => {
  console.log(`${ok ? 'ok' : 'FAIL'}: ${name} ${JSON.stringify(data)}`);
  if (!ok) failed = true;
};
try {
  await goto('/texture.html', 'window.ready === true');
  const out = await evalJS('check()');
  for (const [name, r] of Object.entries(out)) {
    const expected = name === 'sphere seam' ? 'grwb' : 'rgbw';
    report(r.gl === expected && r.gpu === expected && r.mae < 0.6 && r.error === 0, name, r);
  }
  const e = await evalJS('extras()');
  for (const key of ['lit', 'post'])
    report(e[key].mae < 0.6 && e[key].error === 0 && !e[key].quads.includes('.'), key, e[key]);
  report(e.tint[0] === 'r' && e.tint[1] === '.' && e.tint[3] === 'r', 'tint', e.tint);
  report(e.declared === 'rgbw', 'declarative', e.declared);
  report(/app.texture/.test(e.url) && /custom/.test(e.custom) && /could not load|decode/.test(e.missing),
    'errors', [e.url, e.custom, e.missing]);
  const other = errors.filter(x => !/nope\.png|404/.test(x));
  if (other.length) report(false, 'console errors', other.slice(0, 6));
  if (!failed) console.log('ALL TEXTURE CHECKS PASSED');
} catch (e) {
  failed = true;
  console.error(String(e.stack || e));
} finally { await page.close().catch(() => {}); }
process.exit(failed ? 1 : 0);

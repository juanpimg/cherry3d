// Distance fog: linear and exponential squared factors, untouched background,
// live removal, orthographic camera, post and MSAA, and matching backends.
//
//   node js/web/test/api-fog-browser-test.mjs [repo]
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><body><script type="module">
import { createScene } from '/repo/js/web/api.js';
window.run = async backend => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  c.style.cssText = 'width:320px;height:180px'; document.body.append(c);
  const app = await createScene(c, { wasmUrl: '/repo/js/web/dist/cherry3d-web.wasm',
    backend: backend === 'webgpu' ? 'webgpu' : undefined, autoStart: false,
    camera: { position: [0, 0, 10], target: [0, 0, 0] },
    light: { ambient: [1, 1, 1], direction: [0, 0, 1], color: [0, 0, 0], clear: [0.2, 0.4, 0.6] },
    post: { hdr: true } });
  app.pause(); await app.whenReady();
  app.mesh({ box: [3, 3, 0.2], color: [1, 0, 0, 1] });
  const read = async () => {
    for (let i = 0; i < 3; i++) { app.frame(0); await new Promise(r => setTimeout(r, 60)); }
    app.frame(0);
    let data;
    if (backend === 'webgpu') data = await app.bridge.readPixels();
    else {
      const k = new OffscreenCanvas(320, 180).getContext('2d');
      k.drawImage(c, 0, 0); data = k.getImageData(0, 0, 320, 180).data;
    }
    const at = (x, y) => [...data.slice((y * 320 + x) * 4, (y * 320 + x) * 4 + 3)];
    return { box: at(160, 90), back: at(8, 8) };
  };
  const out = { plain: await read() };
  const red = [1, 0, 0];
  const cases = {
    half: { near: 4.9, far: 14.9 }, full: { near: 1, far: 5 }, none: { near: 20, far: 30 },
    exp: { density: Math.sqrt(Math.LN2) / 9.9 }, green: { color: [0, 1, 0], near: 1, far: 5 },
  };
  for (const [key, fog] of Object.entries(cases)) { app.fog = fog; out[key] = await read(); }
  app.camera.set({ orthoHeight: 8 });
  app.fog = cases.half; out.ortho = await read();
  app.camera.set({ orthoHeight: 0 });
  app.post = { msaa: true, fxaa: true, bloom: true, bloomStrength: 0 }; out.chain = await read();
  app.post = { msaa: false, fxaa: false, bloom: false };
  app.fog = null; out.removed = await read();
  out.state = app.fog;
  let thrown = '';
  try { app.fog = { near: 5, far: 2 }; } catch (e) { thrown = e.message; }
  out.thrown = thrown;
  out.gl = backend === 'webgpu' ? 0 : c.getContext('webgl2').getError();
  app.dispose(); c.remove();
  return out;
};
window.ready = true;
</script></body></html>`;

const page = await launch({ '/repo/': ROOT }, { pages: { '/fog.html': PAGE } });
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok' : 'FAIL'} ${name} ${detail}`); if (!ok) failed++; };
const near = (a, b, t = 6) => a.every((v, i) => Math.abs(v - b[i]) <= t);
// Linear-space mix of two sRGB bytes, returned as sRGB bytes.
const lin = v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
const srgb = v => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));
const half = (a, b) => a.map((v, i) => srgb((lin(v) + lin(b[i])) / 2));
try {
  await page.goto('/fog.html', 'window.ready === true');
  const results = {};
  for (const backend of ['webgl2', 'webgpu']) {
    const r = results[backend] = await page.evalJS(`run('${backend}')`);
    console.log(backend, JSON.stringify(r));
    const clear = [51, 102, 153], box = r.plain.box, mid = half(box, clear);
    check(`${backend} background`, ['half', 'full', 'green', 'exp', 'chain'].every(k => near(r[k].back, clear, 3)), JSON.stringify(r.half.back));
    check(`${backend} linear`, near(r.half.box, mid) && near(r.full.box, clear, 3) && near(r.none.box, box, 3), JSON.stringify(r.half.box));
    check(`${backend} exp2`, near(r.exp.box, mid), JSON.stringify(r.exp.box));
    check(`${backend} colour`, near(r.green.box, [0, 255, 0], 3), JSON.stringify(r.green.box));
    check(`${backend} ortho`, near(r.ortho.box, mid), JSON.stringify(r.ortho.box));
    check(`${backend} msaa+fxaa`, near(r.chain.box, mid), JSON.stringify(r.chain.box));
    check(`${backend} removed`, near(r.removed.box, box, 1) && near(r.removed.back, r.plain.back, 1) && r.state === null, '');
    check(`${backend} errors`, /near < far/.test(r.thrown) && r.gl === 0, r.thrown);
  }
} catch (e) { console.error(e); failed++; }
await page.close().catch(() => {});
console.log(failed ? `FOG CHECKS FAILED (${failed})` : 'ALL FOG CHECKS PASSED');
process.exit(failed ? 1 : 0);

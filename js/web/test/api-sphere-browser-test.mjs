// Finely segmented spheres (past the old 1365-vertex limit) in the three
// runtimes and both backends, and the error past the new limit.
//
//   node js/web/test/api-sphere-browser-test.mjs [repo]
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><body><script type="module">
import { createScene } from '/repo/js/web/api.js';
window.run = async (options, segments) => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 180;
  c.style.cssText = 'width:320px;height:180px'; document.body.append(c);
  const app = await createScene(c, { autoStart: false, ...options,
    camera: { position: [0, 0, 6], target: [0, 0, 0] } });
  app.pause(); await app.whenReady();
  // Two different large geometries: their uploads may take two frames.
  app.mesh({ sphere: [1, ...segments], position: [-1.3, 0, 0] });
  app.mesh({ sphere: [1.1, ...segments], position: [1.3, 0, 0] });
  for (let i = 0; i < 4; i++) app.frame(0);
  let px;
  if (options.backend === 'webgpu') px = await app.bridge.readPixels();
  else { const k = new OffscreenCanvas(320, 180).getContext('2d'); app.frame(0);
    k.drawImage(c, 0, 0); px = k.getImageData(0, 0, 320, 180).data; }
  let left = 0, right = 0;
  for (let i = 0; i < px.length; i += 4)
    if (Math.abs(px[i] - px[0]) + Math.abs(px[i + 1] - px[1]) + Math.abs(px[i + 2] - px[2]) > 12)
      (i / 4) % 320 < 160 ? left++ : right++;
  const gl = options.backend === 'webgpu' ? 0 : c.getContext('webgl2').getError();
  app.dispose(); c.remove();
  return { left, right, gl };
};
window.tooMany = async () => {
  const c = document.createElement('canvas'); c.width = 32; c.height = 32;
  c.style.cssText = 'width:32px;height:32px'; document.body.append(c);
  const app = await createScene(c, { autoStart: false });
  try { app.mesh({ sphere: [1, 200, 100] }); return ''; } catch (e) { return e.message; }
  finally { app.dispose(); c.remove(); }
};
window.ready = true;
</script></body>`;
const page = await launch({ '/repo/': ROOT }, { pages: { '/sphere.html': PAGE } });
const { evalJS, goto, errors } = page;
let failed = false;
const report = (ok, name, data) => {
  console.log(`${ok ? 'ok' : 'FAIL'}: ${name} ${JSON.stringify(data)}`);
  if (!ok) failed = true;
};
const RUNTIMES = { core: {}, gltf: { gltf: '/repo/films/showcase/assets/Fox.glb' },
  full: { instances: true }, webgpu: { backend: 'webgpu' } };
try {
  await goto('/sphere.html', 'window.ready === true');
  for (const [name, options] of Object.entries(RUNTIMES))
    for (const segments of [[48, 32], [128, 64]]) {
      const r = await evalJS(`run(${JSON.stringify(options)}, ${JSON.stringify(segments)})`);
      report(r.left > 500 && r.right > 500 && r.gl === 0, `${name} ${segments.join('x')}`, r);
    }
  const message = await evalJS('tooMany()');
  report(/too many segments/.test(message), 'limit', message);
  // Spreading large uploads over two frames warns once per scene.
  const other = errors.filter(e => !/commands dropped|cherry3d: dropped/.test(e));
  if (other.length) report(false, 'console errors', other.slice(0, 6));
  if (!failed) console.log('ALL SPHERE CHECKS PASSED');
} catch (e) {
  failed = true;
  console.error(String(e.stack || e));
} finally { await page.close().catch(() => {}); }
process.exit(failed ? 1 : 0);

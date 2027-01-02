// A punctual light must survive the creation of the HDR target on WebGL2: the
// target used to be bound over the light texture, and every draw then failed.
//
//   node js/web/test/api-hdr-light-browser-test.mjs [repo]
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><body><script type="module">
import { createScene } from '/repo/js/web/api.js';
window.run = async () => {
  const c = document.createElement('canvas'); c.style.cssText = 'width:320px;height:180px';
  document.body.append(c);
  const app = await createScene(c, { wasmUrl: '/repo/js/web/dist/cherry3d-web.wasm',
    autoStart: false, pointLight: true, post: { hdr: true } });
  app.mesh({ box: [1, 1, 1], color: [1, 0.3, 0.3, 1] });
  app.pointLight({ position: [1, 2, 2], range: 20, color: [1, 1, 1] });
  app.frame(0); await new Promise(r => setTimeout(r, 500)); app.frame(0.2);
  const gl = c.getContext('webgl2'), error = gl.getError();
  const k = new OffscreenCanvas(320, 180).getContext('2d');
  app.frame(0.4); k.drawImage(c, 0, 0);
  const px = k.getImageData(0, 0, 320, 180).data;
  let fg = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] - px[0] > 12) fg++;
  app.dispose(); c.remove();
  return { error, fg };
};
window.ready = true;
</script></body>`;
const page = await launch({ '/repo/': ROOT }, { pages: { '/hdr.html': PAGE } });
let failed = true;
try {
  await page.goto('/hdr.html', 'window.ready === true');
  const r = await page.evalJS('run()');
  failed = !(r.error === 0 && r.fg > 500) || page.errors.length > 0;
  console.log(`${failed ? 'FAIL' : 'ok'}: hdr + point light ${JSON.stringify(r)}`);
} catch (e) {
  console.error(String(e.stack || e));
} finally { await page.close().catch(() => {}); }
process.exit(failed ? 1 : 0);

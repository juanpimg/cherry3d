// Resize and lifecycle checks on WebGL2 and WebGPU, through createScene() and
// through a direct mount(): container resize with a 100% canvas, device pixel
// ratio change with the same CSS size (CDP), two live scenes, the page's own
// window.onresize handler, and ResizeObserver cleanup on dispose.
//
//   node js/web/test/resize-browser-test.mjs [repo]
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';

const ROOT = path.resolve(process.argv[2] || '.');
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;background:#000}canvas{display:block}</style>
<script>
const NativeRO = window.ResizeObserver;
window.__ros = [];
window.ResizeObserver = class extends NativeRO {
  constructor(cb) { super(cb); this.__disconnected = false; window.__ros.push(this); }
  disconnect() { this.__disconnected = true; return super.disconnect(); }
};
window.__userHandler = () => { window.__userResize = (window.__userResize || 0) + 1; };
window.onresize = window.__userHandler;
window.__userResize = 0;
window.__err = [];
addEventListener('error', e => __err.push(String(e.message || e.error)));
addEventListener('unhandledrejection', e => __err.push(String(e.reason)));
</script>
</head><body>
<script type="module">
import { mount } from '/repo/js/web/index.js';
import { createScene } from '/repo/js/web/api.js';
const WASM = '/repo/js/web/dist/cherry3d-web.wasm';
const sleep = ms => new Promise(r => setTimeout(r, ms));

window.openScene = async (backend, mode, w, h, id) => {
  const box = document.createElement('div');
  box.id = id;
  box.style.cssText = 'width:' + w + 'px;height:' + h + 'px;overflow:hidden';
  const c = document.createElement('canvas');
  c.style.cssText = 'width:100%;height:100%';
  box.append(c); document.body.append(box);
  const before = window.__ros.length;
  let app = null, bridge;
  if (mode === 'api') {
    app = await createScene(c, { wasmUrl: WASM, autoStart: false,
      ...(backend === 'webgpu' ? { backend: 'webgpu' } : {}) });
    bridge = app.bridge;
  } else {
    if (backend === 'webgpu') c.dataset.backend = 'webgpu';
    bridge = await mount(c, WASM);
    bridge.pause();
  }
  window[id] = { box, c, app, bridge, ros: before };
  bridge.frame(0);
  return { backend: bridge.backend || 'webgl2', ros: window.__ros.length - before };
};
window.resizeBox = (id, w, h) => {
  window[id].box.style.width = w + 'px';
  window[id].box.style.height = h + 'px';
};
window.frames = async (id, n = 2) => {
  await sleep(80);
  for (let i = 0; i < n; i++) window[id].bridge.frame(i / 60);
  await sleep(20);
  return window[id];
};
window.size = id => {
  const c = window[id].c;
  return { w: c.width, h: c.height, cw: c.clientWidth, ch: c.clientHeight };
};
window.closeScene = id => {
  const s = window[id];
  if (s.app) s.app.dispose(); else s.bridge.dispose();
  s.box.remove();
  return { created: window.__ros.length - s.ros };
};
window.liveObservers = () => window.__ros.filter(r => !r.__disconnected).length;
window.resizeCheck = () => {
  const intact = window.onresize === window.__userHandler;
  window.__userResize = 0;
  dispatchEvent(new Event('resize'));
  return { intact, calls: window.__userResize };
};
window.ready = true;
</script></body></html>`;

const page = await launch({ '/repo/': ROOT }, { pages: { '/resize.html': PAGE } });
const { cdp, evalJS, goto, errors, sleep } = page;
let failed = false;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok' : 'FAIL'}: ${name} ${JSON.stringify(detail)}`);
  if (!ok) failed = true;
};
const dpr = async v => {
  await cdp('Emulation.setDeviceMetricsOverride',
    { width: 900, height: 700, deviceScaleFactor: v, mobile: false });
  await sleep(60);
};

try {
  await goto('/resize.html', 'window.ready === true');
  await dpr(1);
  for (const backend of ['webgl2', 'webgpu']) {
    for (const mode of ['api', 'mount']) {
      const tag = `${backend}/${mode}`;
      const opened = await evalJS(`openScene(${JSON.stringify(backend)}, ${JSON.stringify(mode)}, 200, 120, 'a')`);
      check(`${tag}: opens the requested backend`, opened.backend === backend, opened);
      let s = await evalJS(`(async () => { await frames('a'); return size('a'); })()`);
      check(`${tag}: 100% canvas follows its container initially`,
        s.cw === 200 && s.ch === 120 && s.w === 200 && s.h === 120, s);

      await evalJS(`resizeBox('a', 320, 180)`);
      s = await evalJS(`(async () => { await frames('a'); return size('a'); })()`);
      check(`${tag}: container change with 100% canvas resizes backing store`,
        s.cw === 320 && s.ch === 180 && s.w === 320 && s.h === 180, s);

      await dpr(2);
      s = await evalJS(`(async () => { await frames('a'); return size('a'); })()`);
      check(`${tag}: DPR 2 with the same CSS size doubles the backing store`,
        s.cw === 320 && s.ch === 180 && s.w === 640 && s.h === 360, s);

      await dpr(1);
      s = await evalJS(`(async () => { await frames('a'); return size('a'); })()`);
      check(`${tag}: DPR 1 restores the backing store`,
        s.cw === 320 && s.ch === 180 && s.w === 320 && s.h === 180, s);

      const second = await evalJS(`openScene(${JSON.stringify(backend)}, ${JSON.stringify(mode)}, 240, 140, 'b')`);
      check(`${tag}: second scene opens`, second.backend === backend, second);
      await evalJS(`frames('a')`); await evalJS(`frames('b')`);
      await evalJS(`resizeBox('a', 280, 160)`);
      let a = await evalJS(`(async () => { await frames('a'); await frames('b'); return [size('a'), size('b')]; })()`);
      check(`${tag}: resizing one of two scenes leaves the other alone`,
        a[0].cw === 280 && a[0].w === 280 && a[1].cw === 240 && a[1].w === 240, a);
      await evalJS(`resizeBox('b', 260, 150)`);
      a = await evalJS(`(async () => { await frames('a'); await frames('b'); return [size('a'), size('b')]; })()`);
      check(`${tag}: both live scenes track their own containers`,
        a[0].cw === 280 && a[0].w === 280 && a[1].cw === 260 && a[1].w === 260, a);

      const handler = await evalJS(`resizeCheck()`);
      check(`${tag}: user window.onresize handler is intact and still fires`,
        handler.intact && handler.calls === 1, handler);

      const closedA = await evalJS(`closeScene('a')`);
      const closedB = await evalJS(`closeScene('b')`);
      const live = await evalJS(`liveObservers()`);
      check(`${tag}: ResizeObservers are disconnected on dispose`,
        live === 0, { created: closedA.created + closedB.created, live });
    }
  }
  check('no page errors', errors.length === 0, errors.slice(0, 6));
  if (!failed) console.log('ALL RESIZE CHECKS PASSED');
} catch (e) {
  failed = true;
  console.error(String(e.stack || e));
  if (errors.length) console.error('PAGE ERRORS:', errors.slice(0, 8).join(' | '));
} finally { await page.close(); }
process.exit(failed ? 1 : 0);

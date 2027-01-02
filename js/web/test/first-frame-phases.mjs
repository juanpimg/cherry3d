// Phase breakdown of the scoreboard first_frame case (heavy.glb + HDR) for
// cherry3d and three.js r188, on WebGL2 and WebGPU, alternating fresh
// documents. With --cold each engine measurement gets a fresh Chrome profile
// and an empty Mesa shader cache (MESA_SHADER_CACHE_DIR) so IBL/shader compile
// is measured cold for both engines.
// Usage: node first-frame-phases.mjs <repo root> <three dir> [--cold] [--passes 5] [--out file]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launch } from './wgpu-harness.mjs';
import { writeFixtures } from './scoreboard-fixtures.mjs';

const REPO = path.resolve(process.argv[2] || '.');
const THREE = path.resolve(process.argv[3] || path.join(os.tmpdir(), 'node_modules/three'));
const COLD = process.argv.includes('--cold');
const PASSES = +(process.argv[process.argv.indexOf('--passes') + 1] || (COLD ? 3 : 5));
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : null;
const TMP = process.env.CHERRY3D_TMP || process.env.TMPDIR || os.tmpdir();
const FX = path.join(TMP, 'scoreboard-fixtures');
writeFixtures(FX);
const W = 1920, H = 1080;
const SPEC = { id: 'first_frame', gltf: '/fx/heavy.glb',
  env: '/repo/films/showcase/assets/studio_small_09_1k.hdr' };

const PROBE = `
window.__ev = []; window.__t0 = performance.now();
window.__pollN = 0; window.__pollMs = 0;
const rec = (kind, info, s, e) => window.__ev.push([+(s - window.__t0).toFixed(2), +(e - window.__t0).toFixed(2), kind, info || '']);
const now = () => performance.now();
const ctxInfo = new WeakMap(), ctxPoll = new WeakMap();
const tagCtx = (ctx, tag) => { ctxInfo.set(ctx, tag); if (!ctxPoll.has(ctx)) ctxPoll.set(ctx, { n: 0, ms: 0 }); };
const ctag = ctx => ctxInfo.get(ctx) || 'ctx';
for (const [proto, name] of [[HTMLCanvasElement.prototype, 'getContext'], [OffscreenCanvas.prototype, 'getContext']]) {
  const orig = proto[name];
  if (!orig) continue;
  proto[name] = function (kind, ...a) {
    const s = now(), ctx = orig.call(this, kind, ...a);
    if (ctx && /webgl2/.test(kind)) {
      const tag = this.width === ${W} && this.height === ${H} ? 'main' : 'ibl';
      tagCtx(ctx, tag);
      rec('ctx_create', tag + ' ' + this.width + 'x' + this.height, s, now());
    }
    return ctx;
  };
}
const G = WebGL2RenderingContext.prototype;
const wrapG = (name, info) => {
  const orig = G[name];
  if (!orig) return;
  G[name] = function (...a) {
    const tag = ctag(this);
    if (name === 'getProgramParameter' && a[1] === 37297) {
      const s = now(), r = orig.apply(this, a), e = now();
      const p = ctxPoll.get(this); if (p) { p.n++; p.ms += e - s; }
      window.__pollN++; window.__pollMs += e - s;
      return r;
    }
    const s = now(), r = orig.apply(this, a), e = now();
    rec(name, tag + (info ? ' ' + info(a) : ''), s, e);
    return r;
  };
};
for (const n of ['compileShader', 'linkProgram', 'getProgramParameter', 'getShaderParameter',
  'texImage2D', 'texSubImage2D', 'texStorage2D', 'compressedTexImage2D',
  'compressedTexSubImage2D', 'generateMipmap', 'bufferData', 'readPixels',
  'drawElements', 'drawElementsInstanced', 'drawArrays', 'drawArraysInstanced']) {
  wrapG(n, n === 'compileShader' ? a => (String(a[1]).includes('faceDir') ? 'ibl' : 'main') : null);
}
if (typeof WebAssembly !== 'undefined') {
  const cs = WebAssembly.compileStreaming, cp = WebAssembly.compile, inst = WebAssembly.instantiate;
  if (cs) WebAssembly.compileStreaming = async function (...a) {
    const s = now(), r = await cs.apply(this, a); rec('wasm_compile_stream', '', s, now()); return r;
  };
  if (cp) WebAssembly.compile = async function (...a) {
    const s = now(), r = await cp.apply(this, a); rec('wasm_compile', '', s, now()); return r;
  }
  WebAssembly.instantiate = async function (src, imports) {
    if (imports && imports.env && imports.env.sdk_codec) {
      const c = imports.env.sdk_codec;
      imports.env.sdk_codec = function (...a) { const s = now(), r = c(...a); rec('codec', 'op' + a[0], s, now()); return r; };
    }
    const s = now(), r = await inst.call(this, src, imports);
    rec('wasm_instantiate', typeof src === 'object' ? 'module' : 'bytes', s, now());
    const ins = r instanceof WebAssembly.Instance ? r : r.instance;
    if (!ins) return r;
    const ex = ins.exports, out = {};
    for (const k of Object.keys(ex)) {
      const v = ex[k];
      out[k] = typeof v !== 'function' || /alloc|free|memory/.test(k) ? v : (...a) => {
        const ss = now(), rr = v(...a); rec('wasm_' + k, '', ss, now()); return rr;
      };
    }
    return Object.create(ins, { exports: { get: () => out } });
  };
}
if (typeof GPUAdapter !== 'undefined') {
  const rd = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (...a) {
    const s = now(), r = await rd.apply(this, a); rec('requestDevice', '', s, now()); return r;
  };
  const csm = GPUDevice.prototype.createShaderModule;
  GPUDevice.prototype.createShaderModule = function (d) {
    const s = now(), r = csm.call(this, d);
    const code = String(d && d.code || '');
    rec('createShaderModule', code.includes('faceDir') ? 'ibl' : (code.includes('c3d_') || code.includes('pbr') ? 'main' : 'other'), s, now());
    return r;
  };
  for (const [name, info] of [
    ['createRenderPipeline', a => { const t = a[0]?.fragment?.targets?.[0]?.format; return t === 'rgba32float' ? 'ibl' : 'main'; }],
    ['createComputePipeline', () => 'main'],
    ['createTexture', a => a[0]?.format === 'rgba32float' ? 'ibl' : 'main'],
    ['createBuffer', a => 'b' + (a[0]?.size || 0)],
    ['createBindGroup', () => ''],
  ]) {
    const orig = GPUDevice.prototype[name];
    if (!orig) continue;
    GPUDevice.prototype[name] = function (...a) {
      const s = now(), r = orig.apply(this, a); rec(name, info ? info(a) : '', s, now()); return r;
    };
  }
  if (typeof GPUQueue !== 'undefined') {
    for (const name of ['submit', 'writeBuffer', 'writeTexture', 'onSubmittedWorkDone']) {
      const orig = GPUQueue.prototype[name];
      if (!orig) continue;
      GPUQueue.prototype[name] = function (...a) {
        const s = now(), r = orig.apply(this, a);
        if (r && typeof r.then === 'function') return r.then(v => (rec('queue_' + name, '', s, now()), v), e => { rec('queue_' + name, 'err', s, now()); throw e; });
        rec('queue_' + name, '', s, now()); return r;
      };
    }
  }
  if (typeof GPUBuffer !== 'undefined') {
    const ma = GPUBuffer.prototype.mapAsync;
    GPUBuffer.prototype.mapAsync = async function (...a) {
      const s = now(), r = await ma.apply(this, a); rec('mapAsync', '', s, now()); return r;
    };
  }
}
window.__snap = () => ({ events: window.__ev, polls: window.__pollN, pollMs: +window.__pollMs.toFixed(2) });
`;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<script>${PROBE}</script>
<script>window.__err=[];addEventListener('error',e=>__err.push(String(e.message||e.error)));
addEventListener('unhandledrejection',e=>__err.push(String(e.reason)));</script>
<script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/webgpu":"/three/build/three.webgpu.js","three/tsl":"/three/build/three.tsl.js","three/addons/":"/three/examples/jsm/"}}</script>
</head><body><script type="module" src="/harness/scoreboard-harness.js"></script></body></html>`;

const roots = { '/repo': REPO, '/three': THREE, '/fx': FX, '/harness': path.join(REPO, 'js/web/test') };
const openSession = () => launch(roots, { pages: { '/score.html': PAGE },
  flags: ['--js-flags=--expose-gc --enable-precise-memory-info'] });
const evalShot = async (sess, backend, which) => {
  const expr = `(async () => {
    window.__ev = []; window.__pollN = 0; window.__pollMs = 0;
    performance.clearResourceTimings();
    window.__t0 = performance.now();
    const r = await window.scoreFirstFrame(${JSON.stringify(backend)}, ${JSON.stringify(SPEC)}, ${JSON.stringify(which)}, false);
    const snap = window.__snap();
    const resources = performance.getEntriesByType('resource')
      .filter(e => e.startTime >= window.__t0 - 5)
      .map(e => [e.name.split('/').pop(), +(e.startTime - window.__t0).toFixed(2), +(e.responseEnd - window.__t0).toFixed(2)]);
    return { ...r, ...snap, resources };
  })()`;
  return await sess.evalJS(expr);
};
const rows = [];
if (!COLD) {
  for (const backend of ['webgl2', 'webgpu']) {
    let sess = await openSession();
    await sess.goto('/score.html', 'window.scoreReady === true');
    try {
      for (let i = 0; i < PASSES; i++) {
        for (const which of i % 2 ? ['three', 'cherry'] : ['cherry', 'three']) {
          await sess.goto('/score.html', 'window.scoreReady === true');
          const r = await evalShot(sess, backend, which);
          rows.push({ cold: false, backend, which, pass: i, ...r });
        }
      }
    } finally { await sess.close(); }
  }
} else {
  for (const backend of ['webgl2', 'webgpu']) {
    for (let i = 0; i < PASSES; i++) {
      for (const which of i % 2 ? ['three', 'cherry'] : ['cherry', 'three']) {
        const mesa = fs.mkdtempSync(path.join(TMP, 'mesa-cold-'));
        const prev = process.env.MESA_SHADER_CACHE_DIR;
        process.env.MESA_SHADER_CACHE_DIR = mesa;
        const sess = await openSession();
        try {
          await sess.goto('/score.html', 'window.scoreReady === true');
          const r = await evalShot(sess, backend, which);
          rows.push({ cold: true, backend, which, pass: i, ...r });
        } finally {
          await sess.close();
          if (prev === undefined) delete process.env.MESA_SHADER_CACHE_DIR; else process.env.MESA_SHADER_CACHE_DIR = prev;
          fs.rmSync(mesa, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
      }
    }
  }
}
if (OUT) fs.writeFileSync(OUT, JSON.stringify(rows, null, 1));
const med = xs => { const s = xs.filter(v => v != null).sort((a, b) => a - b); if (!s.length) return null;
  return +(s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2).toFixed(2); };
const sumEv = (r, pred) => r.events.filter(pred).reduce((a, e) => a + Math.max(0, e[1] - e[0]), 0);
const spanEv = (r, pred) => { const es = r.events.filter(pred); return es.length ? Math.max(...es.map(e => e[1])) - Math.min(...es.map(e => e[0])) : 0; };
const wasm = (r, name) => r.events.filter(e => e[2] === 'wasm_' + name);
const wasmMs = (r, name) => sumEv(r, e => e[2] === 'wasm_' + name);
const wasmEnd = (r, name) => { const es = wasm(r, name); return es.length ? Math.max(...es.map(e => e[1])) : null; };
const wasmStart = (r, name) => { const es = wasm(r, name); return es.length ? Math.min(...es.map(e => e[0])) : null; };
const res = (r, name) => r.resources.find(x => x[0] === name);
const mainEv = pred => e => pred(e) && e[3].includes('main');
const iblEv = pred => e => pred(e) && e[3].includes('ibl');
const summary = {};
for (const backend of ['webgl2', 'webgpu']) {
  summary[backend] = {};
  for (const which of ['cherry', 'three']) {
    const rs = rows.filter(r => r.backend === backend && r.which === which);
    const M = k => med(rs.map(r => r.marks?.[k]));
    const phase = {};
    phase.total_ms = med(rs.map(r => r.ms));
    phase.builder_ms = M('before_step');
    phase.frame_submit_ms = med(rs.map(r => r.marks?.frame_submitted != null && r.marks?.before_step != null ? r.marks.frame_submitted - r.marks.before_step : null));
    phase.frame_sync_ms = med(rs.map(r => r.marks?.frame_synced != null && r.marks?.frame_submitted != null ? r.marks.frame_synced - r.marks.frame_submitted : null));
    phase.poll_count = med(rs.map(r => r.polls));
    phase.poll_ms = med(rs.map(r => r.pollMs));
    phase.shader_compile_events_ms = med(rs.map(r => sumEv(r, mainEv(e => ['compileShader', 'linkProgram', 'getProgramParameter', 'getShaderParameter'].includes(e[2])))));
    phase.shader_create_module_ms = med(rs.map(r => sumEv(r, e => ['createShaderModule', 'createRenderPipeline', 'createComputePipeline'].includes(e[2]))));
    phase.texture_upload_ms = med(rs.map(r => sumEv(r, mainEv(e => ['texImage2D', 'texSubImage2D', 'texStorage2D', 'compressedTexImage2D', 'compressedTexSubImage2D', 'bufferData', 'writeTexture', 'writeBuffer'].includes(e[2])))));
    phase.mipmap_ms = med(rs.map(r => sumEv(r, mainEv(e => e[2] === 'generateMipmap'))));
    phase.draw_ms = med(rs.map(r => sumEv(r, mainEv(e => ['drawElements', 'drawElementsInstanced', 'drawArrays', 'drawArraysInstanced'].includes(e[2])))));
    phase.readback_ms = med(rs.map(r => sumEv(r, mainEv(e => e[2] === 'readPixels' || e[2] === 'queue_onSubmittedWorkDone'))));
    if (which === 'cherry') {
      const wasmRes = rs.map(r => res(r, 'cherry3d-web.wasm'));
      phase.wasm_fetch_ms = med(wasmRes.map(x => x ? x[2] - x[1] : null));
      phase.wasm_compile_instantiate_ms = med(rs.map(r => sumEv(r, e => ['wasm_compile_stream', 'wasm_compile', 'wasm_instantiate'].includes(e[2]))));
      phase.wasm_start_ms = med(wasmRes.map(x => x ? x[1] : null));
      phase.wasm_ready_ms = med(rs.map(r => {
        const es = r.events.filter(e => ['wasm_instantiate', 'wasm_compile_stream', 'wasm_compile'].includes(e[2]));
        return es.length ? Math.max(...es.map(e => e[1])) : null;
      }));
      phase.init_alloc_ms = med(rs.map(r => {
        const ie = r.events.find(e => e[2] === 'wasm_instantiate');
        const init = wasmEnd(r, 'cherry3d_sdk_init');
        return ie && init != null ? init - ie[1] : null;
      }));
      phase.init_call_ms = med(rs.map(r => wasmMs(r, 'cherry3d_sdk_init')));
      phase.env_decode_ms = med(rs.map(r => wasmMs(r, 'cherry3d_sdk_env_prepare') || wasmMs(r, 'cherry3d_sdk_load_env')));
      phase.ibl_events_span_ms = med(rs.map(r => spanEv(r, iblEv(e => true))));
      phase.ibl_shader_ms = med(rs.map(r => sumEv(r, iblEv(e => ['compileShader', 'linkProgram', 'getProgramParameter', 'createShaderModule', 'createRenderPipeline'].includes(e[2])))));
      phase.ibl_pass_ms = med(rs.map(r => sumEv(r, iblEv(e => ['drawElements', 'drawElementsInstanced', 'drawArrays', 'drawArraysInstanced', 'queue_submit'].includes(e[2])))));
      phase.ibl_readback_ms = med(rs.map(r => sumEv(r, iblEv(e => ['readPixels', 'mapAsync'].includes(e[2])))));
      phase.glb_fetch_ms = med(rs.map(r => { const x = res(r, 'heavy.glb'); return x ? x[2] - x[1] : null; }));
      phase.hdr_fetch_ms = med(rs.map(r => { const x = res(r, 'studio_small_09_1k.hdr'); return x ? x[2] - x[1] : null; }));
      phase.glb_load_ms = med(rs.map(r => wasmMs(r, 'cherry3d_sdk_load_glb')));
      phase.plan_ms = med(rs.map(r => wasmMs(r, 'cherry3d_sdk_load_plan')));
      phase.frame_wasm_ms = med(rs.map(r => wasmMs(r, 'cherry3d_sdk_frame')));
      phase.mounted_ms = M('cherry_mounted');
    } else {
      phase.renderer_init_ms = med(rs.map(r => r.marks?.three_renderer != null && r.marks?.three_build_start != null ? r.marks.three_renderer - r.marks.three_build_start : null));
      phase.gltf_fetch_parse_ms = med(rs.map(r => r.marks?.three_gltf != null && r.marks?.three_renderer != null ? r.marks.three_gltf - r.marks.three_renderer : null));
      phase.glb_fetch_ms = med(rs.map(r => { const x = res(r, 'heavy.glb'); return x ? x[2] - x[1] : null; }));
      phase.hdr_fetch_decode_ms = med(rs.map(r => r.marks?.three_hdr != null && r.marks?.three_gltf != null ? r.marks.three_hdr - r.marks.three_gltf : null));
      phase.hdr_fetch_ms = med(rs.map(r => { const x = res(r, 'studio_small_09_1k.hdr'); return x ? x[2] - x[1] : null; }));
      phase.pmrem_ms = med(rs.map(r => r.marks?.three_env != null && r.marks?.three_hdr != null ? r.marks.three_env - r.marks.three_hdr : null));
      phase.built_ms = M('three_built');
    }
    summary[backend][which] = phase;
  }
}
console.log(JSON.stringify({ cold: COLD, passes: PASSES, summary }, null, 1));
if (OUT) console.log('wrote', OUT);

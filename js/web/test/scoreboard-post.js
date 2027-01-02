// Per-effect post-processing rows for js/web/test/scoreboard.mjs.
// One row per effect and backend (FXAA, bloom, AO, DoF, TAA static) on the
// same 1920x1080 scene, camera and initial state for cherry3d and three.js
// r188. Exact-algorithm rows compare images (MAE <= 2); quality rows compare
// each engine's error against the same independent reference and only grant a
// win to the faster engine when its error is equal or lower (5% margin).
import * as THREE from 'three';
import * as THREE_WGPU from 'three/webgpu';
import {
  pass, mrt, normalView, builtinAOContext, screenUV, velocity, velocityViewZ, vec3,
} from 'three/tsl';
import { bloom as tslBloom } from 'three/addons/tsl/display/BloomNode.js';
import { fxaa as tslFxaa } from 'three/addons/tsl/display/FXAANode.js';
import { ao as tslAo } from 'three/addons/tsl/display/GTAONode.js';
import { dof as tslDof } from 'three/addons/tsl/display/DepthOfFieldNode.js';
import { traa as tslTraa } from 'three/addons/tsl/display/TRAANode.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { FXAAPass } from 'three/addons/postprocessing/FXAAPass.js';
import { BokehPass } from 'three/addons/postprocessing/BokehPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const FLAGS = {
  base: 1, fxaa: 1 | 8, bloom: 1 | 2, ao: 1 | 4, dof: 1 | 32, taa: 1 | 16,
};

const DEC = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  DEC[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}
const ENC = v => v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(Math.max(v, 0), 0.4166666667) - 0.055;
const b64ToBytes = b64 => {
  const s = atob(b64), out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};
const flipRows = (img, W, H) => {
  const out = new Uint8Array(img.length), row = W * 4;
  for (let y = 0; y < H; y++) out.set(img.subarray(y * row, y * row + row), (H - 1 - y) * row);
  return out;
};

function pixelStats(px) {
  const n = px.length / 4, bg = [px[0], px[1], px[2]];
  let nonBg = 0; const colors = new Set(); let sum = 0;
  for (let i = 0; i < px.length; i += 4) {
    const d = Math.max(Math.abs(px[i] - bg[0]), Math.abs(px[i + 1] - bg[1]), Math.abs(px[i + 2] - bg[2]));
    if (d > 6) nonBg++;
    sum += px[i] + px[i + 1] + px[i + 2];
    colors.add(((px[i] >> 3) << 10) | ((px[i + 1] >> 3) << 5) | (px[i + 2] >> 3));
  }
  return { background: bg, nonBg, nonBgPct: +(100 * nonBg / Math.max(1, n)).toFixed(3),
    distinctColors: colors.size, meanLum: +(sum / (Math.max(1, n) * 3)).toFixed(2) };
}

// Same AO-factor extraction/error as js/web/test/bench-post-quality.mjs.
function aoFactor(img, base, W, H) {
  const ao = new Float32Array(W * H);
  for (let p = 0; p < W * H; p++) {
    const i = p * 4;
    const lb = 0.2126 * DEC[base[i]] + 0.7152 * DEC[base[i + 1]] + 0.0722 * DEC[base[i + 2]];
    const ls = 0.2126 * DEC[img[i]] + 0.7152 * DEC[img[i + 1]] + 0.0722 * DEC[img[i + 2]];
    ao[p] = lb > 1e-4 ? Math.max(0, Math.min(1, ls / lb)) : 1;
  }
  return ao;
}
function aoError(ao, ref, W, H) {
  const { gw, gh, step, ao: rao, mask } = ref;
  let mae = 0, se = 0, n = 0, aMae = 0, aSe = 0, an = 0, sum = 0;
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const q = gy * gw + gx, p = (gy * step) * W + (gx * step);
    const d = Math.abs(ao[p] - rao[q]);
    mae += d; se += d * d; sum += ao[p]; n++;
    if (mask[q] && (rao[q] < 0.98 || ao[p] < 0.98)) { aMae += d; aSe += d * d; an++; }
  }
  return { mae: +(mae / n).toFixed(4), rmse: +Math.sqrt(se / n).toFixed(4),
    affected_mae: an ? +(aMae / an).toFixed(4) : 0,
    affected_rmse: an ? +Math.sqrt(aSe / an).toFixed(4) : 0,
    affected_px: an, mean_ao: +(sum / n).toFixed(4) };
}

// Bloom halo fit at 1/4 resolution (same metric as bench-post.mjs::bloomQuality).
function downsampleImage(img, W, H, f) {
  const w = Math.floor(W / f), h = Math.floor(H / f), out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) {
      const i = ((y * f + dy) * W + (x * f + dx)) * 4;
      r += DEC[img[i]]; g += DEC[img[i + 1]]; b += DEC[img[i + 2]]; n++;
    }
    const o = (y * w + x) * 4;
    out[o] = Math.round(ENC(r / n) * 255); out[o + 1] = Math.round(ENC(g / n) * 255);
    out[o + 2] = Math.round(ENC(b / n) * 255); out[o + 3] = 255;
  }
  return { img: out, w, h };
}
function bloomQuality(base, effect, W, H) {
  const f = 4, bs = downsampleImage(base, W, H, f), es = downsampleImage(effect, W, H, f);
  const w = bs.w, h = bs.h, b = bs.img, e = es.img;
  const delta = new Float32Array(w * h), src = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    const lb = 0.2126 * DEC[b[i]] + 0.7152 * DEC[b[i + 1]] + 0.0722 * DEC[b[i + 2]];
    const lo = 0.2126 * DEC[e[i]] + 0.7152 * DEC[e[i + 1]] + 0.0722 * DEC[e[i + 2]];
    delta[p] = Math.max(0, lo - lb);
    src[p] = Math.max(0, lb - 0.8);
  }
  let energy = 0, sr = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x, r = Math.hypot(x - w / 2, y - h / 2);
    energy += delta[p]; sr += delta[p] * r;
  }
  const meanR = energy > 1e-9 ? (sr / energy) * f : 0;
  const gauss = sigma => {
    const rad = Math.ceil(sigma * 3), k = new Float32Array(2 * rad + 1);
    let sum = 0;
    for (let i = -rad; i <= rad; i++) { k[i + rad] = Math.exp(-0.5 * i * i / (sigma * sigma)); sum += k[i + rad]; }
    for (let i = 0; i < k.length; i++) k[i] /= sum;
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let a = 0;
      for (let i = -rad; i <= rad; i++) a += src[y * w + Math.max(0, Math.min(w - 1, x + i))] * k[i + rad];
      tmp[y * w + x] = a;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let a = 0;
      for (let i = -rad; i <= rad; i++) a += tmp[Math.max(0, Math.min(h - 1, y + i)) * w + x] * k[i + rad];
      out[y * w + x] = a;
    }
    return out;
  };
  let best = { sigma: 0, mae: 1e9, gain: 0 };
  for (const sigma of [1.5, 2.5, 3.5, 4.5, 6, 7.5, 9.5, 12, 15, 20]) {
    const g = gauss(sigma);
    let num = 0, den = 0;
    for (let p = 0; p < w * h; p++) { num += delta[p] * g[p]; den += g[p] * g[p]; }
    const gain = den > 0 ? num / den : 0;
    let mae = 0;
    for (let p = 0; p < w * h; p++) mae += Math.abs(delta[p] - gain * g[p]);
    mae = mae / (w * h) * 255;
    if (mae < best.mae) best = { sigma: +(sigma * f).toFixed(1), mae: +mae.toFixed(3), gain: +gain.toFixed(3) };
  }
  return { ...best, energy: +(energy / (w * h) * 255).toFixed(3), mean_r: +meanR.toFixed(2) };
}

// DoF reference: disk of radius 8 on the shared base (average of both engines'
// bases in linear light) over the union of pixels either DoF changed.
function dofQuality(baseA, effA, baseB, effB, W, H) {
  const n = W * H, mask = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    let da = 0, db = 0;
    for (let k = 0; k < 3; k++) {
      da = Math.max(da, Math.abs(effA[i + k] - baseA[i + k]));
      db = Math.max(db, Math.abs(effB[i + k] - baseB[i + k]));
    }
    if (da > 2 || db > 2) mask[p] = 1;
  }
  const offs = [];
  for (let dy = -8; dy <= 8; dy++) for (let dx = -8; dx <= 8; dx++)
    if (dx * dx + dy * dy <= 64.25) offs.push(dy * W + dx);
  const err = (eff) => {
    let sum = 0, cnt = 0, px = 0;
    for (let y = 8; y < H - 8; y++) for (let x = 8; x < W - 8; x++) {
      const p = y * W + x;
      if (!mask[p]) continue;
      let r = 0, g = 0, b = 0;
      for (let k = 0; k < offs.length; k++) {
        const q = (p + offs[k]) * 4;
        r += DEC[baseA[q]] + DEC[baseB[q]];
        g += DEC[baseA[q + 1]] + DEC[baseB[q + 1]];
        b += DEC[baseA[q + 2]] + DEC[baseB[q + 2]];
      }
      const inv = 1 / (2 * offs.length), i = p * 4;
      const rr = ENC(r * inv) * 255, gg = ENC(g * inv) * 255, bb = ENC(b * inv) * 255;
      sum += Math.abs(eff[i] - rr) + Math.abs(eff[i + 1] - gg) + Math.abs(eff[i + 2] - bb);
      cnt += 3; px++;
    }
    return { mae: cnt ? +(sum / cnt).toFixed(3) : 0, affected_px: px };
  };
  return { a: err(effA), b: err(effB) };
}

function imgError(img, ref, W, H) {
  let mae = 0, se = 0, n = 0, eMae = 0, eSe = 0, en = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 3, i = (y * W + x) * 4;
    let edge = false;
    if (x + 1 < W) {
      const r = o + 3;
      if (Math.max(Math.abs(ref[o] - ref[r]), Math.abs(ref[o + 1] - ref[r + 1]),
        Math.abs(ref[o + 2] - ref[r + 2])) > 5) edge = true;
    }
    if (!edge && y + 1 < H) {
      const d = o + W * 3;
      if (Math.max(Math.abs(ref[o] - ref[d]), Math.abs(ref[o + 1] - ref[d + 1]),
        Math.abs(ref[o + 2] - ref[d + 2])) > 5) edge = true;
    }
    for (let k = 0; k < 3; k++) {
      const e = Math.abs(img[i + k] - ref[o + k]);
      mae += e; se += e * e; n++;
      if (edge) { eMae += e; eSe += e * e; en++; }
    }
  }
  return { mae: +(mae / n).toFixed(3), rmse: +Math.sqrt(se / n).toFixed(3),
    edge_mae: en ? +(eMae / en).toFixed(3) : 0, edge_rmse: en ? +Math.sqrt(eSe / en).toFixed(3) : 0 };
}

export function installPost(ctx) {
  const { W, H, DT, builders, cherryBase, threeBase, wrapCherry, gltfLighting,
    matchShadowPass, loadGltfScene, HDRLoader, pmremOf, grabEngine, syncEngine,
    gpuDraws, gpuTris } = ctx;

  const cherrySetMode = (ce, mode) => {
    const i = ce.app.si();
    i[8230] = FLAGS[mode] ?? 1;
    if (mode === 'taa') { i[8236] = 0; i[8237] = 0; i[8242] = 0; }
    ce.postMode = mode;
  };

  const threeScene = async (backend, spec, cherry) => {
    const b = await threeBase(backend, 1);
    b.cam.position.set(...cherry.app.camera.position); b.cam.lookAt(0, 0, 0); b.cam.updateMatrixWorld();
    b.renderer.outputColorSpace = THREE.SRGBColorSpace;
    b.renderer.toneMapping = THREE.NoToneMapping; b.renderer.toneMappingExposure = 1;
    b.renderer.setClearColor(0x000000, 1);
    const hdr = await new HDRLoader().loadAsync(spec.env);
    const pm = pmremOf(b);
    b.scene.environment = pm.fromEquirectangular(hdr).texture;
    b.scene.environmentIntensity = 1; hdr.dispose(); pm.dispose();
    const gp = (await loadGltfScene(spec.gltf)).scene;
    b.scene.add(gp); matchShadowPass(b, gp);
    b.sun.intensity = 1; b.ambient.intensity = 0.25;
    return b;
  };

  const wrapThreePost = (b, backend) => {
    const te = {
      canvas: b.canvas, renderer: b.renderer, backend, gl: b.gl, device: b.device,
      scene: b.scene, cam: b.cam, mode: 'base', composer: null, taaPass: null, pipeline: null,
    };
    let SSAOPass = null, TAARenderPass = null;
    const load187 = async () => {
      if (!SSAOPass) SSAOPass = (await import('three/addons/postprocessing/SSAOPass.js')).SSAOPass;
      if (!TAARenderPass) TAARenderPass = (await import('three/addons/postprocessing/TAARenderPass.js')).TAARenderPass;
    };
    const buildGL = async mode => {
      await load187();
      if (te.composer) { try { te.composer.dispose(); } catch {} te.composer = null; }
      te.taaPass = null;
      te.renderer.toneMapping = THREE.NoToneMapping; te.renderer.toneMappingExposure = 1;
      const comp = new EffectComposer(te.renderer);
      if (mode === 'taa') {
        comp.passes = [];
        const tp = new TAARenderPass(b.scene, b.cam);
        tp.clearColor = 0x000000; tp.clearAlpha = 1; tp.accumulate = true; tp.sampleLevel = 0;
        comp.addPass(tp); te.taaPass = tp;
      } else {
        comp.addPass(new RenderPass(b.scene, b.cam));
        if (mode === 'fxaa') comp.addPass(new FXAAPass());
        else if (mode === 'bloom') comp.addPass(new UnrealBloomPass(new THREE.Vector2(W, H), 0.8, 0.4, 1.0));
        else if (mode === 'ao') {
          const ss = new SSAOPass(b.scene, b.cam, W, H, 32);
          ss.kernelRadius = 0.25; ss.minDistance = 0.00005; ss.maxDistance = 0.5;
          comp.addPass(ss);
        } else if (mode === 'dof') {
          comp.addPass(new BokehPass(b.scene, b.cam, { focus: 4, aperture: 0.025, maxblur: 0.01 }));
        }
      }
      comp.addPass(new OutputPass());
      comp.setSize(W, H);
      te.composer = comp;
    };
    const buildWG = mode => {
      if (te.pipeline) { try { te.pipeline.dispose(); } catch {} te.pipeline = null; }
      const p = new THREE_WGPU.RenderPipeline(te.renderer);
      if (mode === 'ao') {
        const pre = pass(b.scene, b.cam); pre.transparent = false;
        pre.setMRT(mrt({ output: normalView }));
        const aoPass = tslAo(pre.getTextureNode('depth'), pre.getTextureNode(), b.cam);
        const sp = pass(b.scene, b.cam);
        sp.contextNode = builtinAOContext(aoPass.getTextureNode().sample(screenUV).r);
        p.outputNode = sp;
      } else if (mode === 'taa') {
        const pre = pass(b.scene, b.cam);
        pre.setMRT(mrt({ velocity: vec3(velocity, velocityViewZ) }));
        const sp = pass(b.scene, b.cam);
        p.outputNode = tslTraa(sp.getTextureNode('output'), sp.getTextureNode('depth'),
          pre.getTextureNode('velocity'), b.cam);
      } else {
        const sp = pass(b.scene, b.cam);
        const col = sp.getTextureNode('output');
        if (mode === 'base') p.outputNode = sp;
        else if (mode === 'fxaa') p.outputNode = tslFxaa(col);
        else if (mode === 'bloom') p.outputNode = sp.add(tslBloom(col, 0.8, 0.4, 1.0));
        else if (mode === 'dof') p.outputNode = tslDof(col, sp.getTextureNode('viewZ'), 4.5, 1.0, 1.0);
      }
      te.pipeline = p;
    };
    te.setMode = async mode => {
      te.mode = mode;
      if (backend === 'webgl2') {
        await buildGL(mode);
        if (te.taaPass) te.taaPass.accumulateIndex = -1;
      } else buildWG(mode);
    };
    te.step = t => {
      const prev = window.__gpuOwner;
      if (backend === 'webgpu') {
        const nf = b.renderer._nodes?.nodeFrame;
        if (!nf || typeof nf.update !== 'function') throw new Error('three WebGPU NodeFrame unavailable');
        nf.update();
        window.__gpuOwner = 'three';
      }
      try {
        b.renderer.info.reset();
        if (backend === 'webgl2') {
          // TAARenderPass stops rendering the scene after its 32 static
          // samples; timing must keep the per-frame scene work.
          if (te.timing && te.mode === 'taa' && te.taaPass) te.taaPass.accumulateIndex = -1;
          if (te.composer) te.composer.render();
          else b.renderer.render(b.scene, b.cam);
        } else {
          te.pipeline.render();
        }
      } finally { window.__gpuOwner = prev; }
    };
    te.info = () => backend === 'webgpu'
      ? { draws: gpuDraws.three, triangles: Math.round(gpuTris.three),
        geometries: b.renderer.info.memory.geometries, textures: b.renderer.info.memory.textures }
      : { draws: b.renderer.info.render.calls, triangles: b.renderer.info.render.triangles,
        geometries: b.renderer.info.memory.geometries, textures: b.renderer.info.memory.textures };
    te.dispose = () => {
      try { te.composer?.dispose(); } catch {}
      try { te.pipeline?.dispose(); } catch {}
      try { b.renderer.dispose(); } catch {}
      if (backend === 'webgl2') { try { b.renderer.forceContextLoss(); } catch {} }
      b.canvas.remove();
    };
    return te;
  };

  const buildPost = async (backend, spec) => {
    const cherry = await cherryBase(backend, { n: 1, gltf: spec.gltf, env: spec.env });
    const sf = cherry.app.sf(), si = cherry.app.si();
    sf[22] = 0; sf[23] = 0; sf[24] = 0;
    sf[56] = 1; sf[57] = 1; sf[58] = 0.8; sf[59] = 0; sf[60] = 1.0;
    sf[61] = 0.1; sf[62] = 0.4; sf[63] = 12;
    si[8231] = 0; si[8240] = 8; si[8241] = 25;
    const ce = wrapCherry(cherry.canvas, cherry.app, { post: true });
    ce.setMode = mode => cherrySetMode(ce, mode);
    ce.owner = 'cherry';
    ce.setMode('base');
    const b = await threeScene(backend, spec, cherry);
    const te = wrapThreePost(b, backend);
    te.owner = 'three';
    await te.setMode('base');
    return { cherry: ce, three: te };
  };

  const cases = {
    post_hdr_neutral: { effect: 'base', parity: true },
    post_fxaa: { effect: 'fxaa', parity: true },
    post_bloom: { effect: 'bloom', quality: 'bloom' },
    post_ao: { effect: 'ao', quality: 'ao' },
    post_dof: { effect: 'dof', quality: 'dof' },
    post_taa_static: { effect: 'taa', quality: 'taa' },
  };
  for (const id of Object.keys(cases)) {
    builders[id] = async (backend, spec) => buildPost(backend, spec);
  }

  window.scorePostCase = id => cases[id] || null;
  window.scorePostSetMode = async (which, mode) => {
    const e = window.score.engines[which];
    if (e?.setMode) await e.setMode(mode);
  };

  const grabUp = async e => {
    const px = await grabEngine(e);
    return e.backend === 'webgpu' ? flipRows(px, W, H) : new Uint8Array(px.buffer, px.byteOffset, px.byteLength);
  };
  const capture = async (e, mode, frames) => {
    await e.setMode(mode);
    for (let i = 0; i < frames - 1; i++) e.step(i * DT);
    if (e.backend === 'webgpu') {
      gpuDraws[e.owner] = 0; gpuTris[e.owner] = 0;
    }
    e.step((frames - 1) * DT);
    // WebGPU's current canvas texture expires on yield: grab in the same task.
    return grabUp(e);
  };

  // 8x8 jittered SSAA reference: 64 subpixel samples accumulated in linear light.
  const ssaaRef = async (e, which) => {
    const acc = new Float32Array(W * H * 3);
    const add = img => {
      for (let p = 0; p < W * H; p++) {
        const i = p * 4, o = p * 3;
        acc[o] += DEC[img[i]]; acc[o + 1] += DEC[img[i + 1]]; acc[o + 2] += DEC[img[i + 2]];
      }
    };
    if (which === 'cherry') {
      const si = e.app.si();
      si[8236] = 0; si[8237] = 0; si[8242] = 0; si[2] = 0;
      for (let k = 0; k < 64; k++) {
        si[8236] = 0; si[8237] = 0; // raw jittered frame, no history blend
        si[8230] = 1 | 16;
        e.step(0);
        add(await grabUp(e));
      }
      await e.setMode('base');
    } else {
      const b = e.renderer;
      // three engine: base pipeline, camera projection jittered over an 8x8 grid.
      await e.setMode('base');
      const cam = e.cam;
      const proj = cam ? cam.projectionMatrix : null;
      if (!cam || !proj) throw new Error('post three camera unavailable');
      const base = proj.clone();
      for (let iy = 0; iy < 8; iy++) for (let ix = 0; ix < 8; ix++) {
        const jx = (ix + 0.5) / 8 - 0.5, jy = (iy + 0.5) / 8 - 0.5;
        proj.copy(base);
        proj.elements[8] += jx * 2 / W; proj.elements[9] += jy * 2 / H;
        cam.projectionMatrixInverse.copy(proj).invert();
        e.step(0);
        add(await grabUp(e));
      }
      proj.copy(base); cam.projectionMatrixInverse.copy(base).invert();
      await e.setMode('base');
    }
    const ref = new Uint8Array(W * H * 3);
    const inv = 1 / 64;
    for (let p = 0; p < W * H * 3; p++) ref[p] = Math.max(0, Math.min(255, Math.round(ENC(acc[p] * inv) * 255)));
    return ref;
  };

  window.scorePostValidate = async (threeWhich, id, spec) => {
    const a = window.score.engines.cherry, b = window.score.engines[threeWhich];
    const meta = cases[id];
    const effect = meta.effect;
    // Base and effect images (WebGPU canvas grabbed in the same task as frame).
    const baseA = await capture(a, 'base', 2), baseB = await capture(b, 'base', 2);
    const nFrames = effect === 'taa' ? 32 : 2;
    const effA = await capture(a, effect, nFrames), effB = await capture(b, effect, nFrames);
    const ia = a.info(), ib = b.info();
    const sa = pixelStats(effA), sb = pixelStats(effB);
    const problems = [];
    if (a.gl?.getError?.() || b.gl?.getError?.()) problems.push('gl.getError');
    if (window.__err.length) problems.push('consola/shader: ' + window.__err.slice(0, 2).join(' | ').slice(0, 180));
    if (ia.draws <= 0 || ib.draws <= 0) problems.push(`draws c=${ia.draws} t=${ib.draws}`);
    if (sa.nonBg < 300 || sb.nonBg < 300) problems.push(`píxeles no fondo c=${sa.nonBg} t=${sb.nonBg}`);
    if (sa.distinctColors < 2 || sb.distinctColors < 2) problems.push(`pocos colores c=${sa.distinctColors} t=${sb.distinctColors}`);
    const validation = {
      mae: null, sameImage: false,
      cherry: { ...sa, draws: ia.draws, triangles: ia.triangles, glError: a.gl?.getError?.() || 0 },
      three: { ...sb, draws: ib.draws, triangles: ib.triangles, glError: b.gl?.getError?.() || 0 },
      valid: problems.length === 0, problems,
    };
    let quality = null;
    if (meta.quality === 'ao') {
      const bytes = new Uint8Array(await (await fetch(spec.aoRef)).arrayBuffer());
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const gw = dv.getUint32(0, true), gh = dv.getUint32(4, true), step = dv.getUint32(8, true);
      const n = dv.getUint32(12, true);
      const ao = new Float32Array(bytes.buffer, bytes.byteOffset + 16, n);
      const mask = new Uint8Array(bytes.buffer, bytes.byteOffset + 16 + n * 4, n);
      const ref = { ao, mask, gw, gh, step };
      const qa = aoError(aoFactor(effA, baseA, W, H), ref, W, H);
      const qb = aoError(aoFactor(effB, baseB, W, H), ref, W, H);
      const refMean = ref.ao.reduce((s, v) => s + v, 0) / ref.ao.length;
      quality = {
        metric: 'affected_mae AO vs trazado 128 rayos',
        cherry: { error: qa.affected_mae, details: qa },
        three: { error: qb.affected_mae, details: qb },
        ref: { rays: 128, step, grid: [gw, gh], mean_ao: +refMean.toFixed(4) },
      };
    } else if (meta.quality === 'bloom') {
      const qa = bloomQuality(baseA, effA, W, H);
      const qb = bloomQuality(baseB, effB, W, H);
      quality = {
        metric: 'MAE del halo vs gaussiana ajustada (1/4 res)',
        cherry: { error: qa.mae, details: qa },
        three: { error: qb.mae, details: qb },
      };
    } else if (meta.quality === 'dof') {
      const q = dofQuality(baseA, effA, baseB, effB, W, H);
      quality = {
        metric: 'MAE vs disco radio 8 sobre base común (píxeles afectados)',
        cherry: { error: q.a.mae, details: q.a },
        three: { error: q.b.mae, details: q.b },
      };
    } else if (meta.quality === 'taa') {
      const common = await ssaaRef(b, 'three');
      const ownB = common;
      const ownA = await ssaaRef(a, 'cherry');
      const ea = imgError(effA, common, W, H), eb = imgError(effB, common, W, H);
      const oa = imgError(effA, ownA, W, H), ob = imgError(effB, ownB, W, H);
      quality = {
        metric: 'edge_rmse vs SSAA 8x8 propia (común como detalle)',
        cherry: { error: oa.edge_rmse, details: { own: oa, common: ea } },
        three: { error: ob.edge_rmse, details: { own: ob, common: eb } },
      };
    }
    return { validation, quality };
  };
}

// Optional typed API over the wasm shared memory. The scene, animation, culling,
// picking and command buffer stay in Blood; this file only writes state words and
// drives the existing one-call-per-frame loop of mount().
// Offsets mirror examples/web-runtime/{abi,scene,geometry,post,gltf_abi,
// lights_abi,crowd}.blood.
import { mount } from './index.js';
import { checkKeys, checkGeometry, checkMesh, checkInstances, reject, MESH_TRAPS } from './hints.js';
import { expandFloor, sceneOptions, populate, frameBoxes } from './scene.js';

const SF_LEN = 12288, SI_LEN = 16384, DF_LEN = 131072;
const F_AMB_R = 13, F_LDIR_X = 16, F_LCOL_R = 19, F_CLEAR_R = 22;
const F_MAT_BASE = 64, F_MESH_BASE = 192, F_GEOM_BASE = 2240, F_GEOM_STRIDE = 12;
const F_CUSTOM_BASE = 2688, F_CUSTOM_CAP = 8192;
const MAX_SPHERE_VERTICES = 10000;
const F_POST_EXPOSURE = 56, F_ENV_INTENSITY = 29;
const I_FRAME = 2, I_MESH_COUNT = 6, I_MAT_COUNT = 7, I_GEOM_COUNT = 8;
const I_LAST_PICK = 16, I_PICK_SEQ = 17;
const I_GEOM_UPLOADED_BASE = 32, I_GEOM_VERT_OFF_BASE = 64;
const I_GEOM_VERT_COUNT_BASE = 96, I_GEOM_INDEX_OFF_BASE = 128;
const I_GEOM_INDEX_COUNT_BASE = 160, I_GEOM_KIND_BASE = 192;
const I_GEOM_ARRAY_SLOT_BASE = 224, I_GEOM_INDEX_SLOT_BASE = 256, I_GEOM_U16_BASE = 288;
const I_MESH_BASE = 320, I_MESH_VISIBLE_BASE = 576, I_APP_BASE = 768;
// Per-mesh standard material word (`I_MESH_PBR_BASE` in abi.blood).
const I_MESH_PBR_BASE = 832, PBR_STD = 0x80000000;
const I_CUSTOM_IDX_BASE = 1024, I_CUSTOM_IDX_CAP = 6144;
const I_GLTF_CLIP_COUNT = 8197, I_GLTF_CLIP = 8200;
const I_POST_FLAGS = 8230, I_POST_TONEMAP = 8231;
const I_CROWD_N = 8293, I_CROWD_FLAGS = 8294;
const I_LIGHT_COUNT = 9000, I_LIGHT_CASCADES = 9006;
const I_STORE_SHIFT_SEQ = 8810, I_STORE_SHIFT_AT = 8811, I_STORE_SHIFT_COUNT = 8812;
const DF_LIGHT_STATE = 70000, LIGHT_STRIDE = 16;
const MAX_MESHES = 128, MAX_GEOMETRIES = 32, MAX_MATERIALS = 4096, MAT_INLINE = 32;
const MAX_CROWD = 65536;
const POST_FLAGS = { hdr: 1, bloom: 2, ssao: 4, fxaa: 8, taa: 16, dof: 32, msaa: 64 };
const FOG_FLAG = 512, F_FOG = 11200;
// ssao and dof rebuild view positions from a perspective depth buffer.
const ORTHO_UNSUPPORTED_POST = POST_FLAGS.ssao | POST_FLAGS.dof;
const TONEMAPS = { neutral: 0, aces: 1, agx: 2 };

const view = (b, off, C, n) => new C(b.exports.memory.buffer, off, n);
const srgbToLinear = c => c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
function parseColor(color, name = 'color') {
  if (color === undefined) return [1, 1, 1, 1];
  if (typeof color === 'number') {
    if (!Number.isFinite(color) || color < 0 || color > 0xffffffff)
      throw new Error(`cherry3d: ${name} hex must be 0x000000..0xffffffff`);
    const n = color >>> 0;
    return [srgbToLinear(((n >>> 16) & 255) / 255), srgbToLinear(((n >>> 8) & 255) / 255),
      srgbToLinear((n & 255) / 255), n > 0xffffff ? ((n >>> 24) & 255) / 255 : 1];
  }
  if (typeof color === 'string') {
    let s = color.trim();
    if (!s.startsWith('#')) throw new Error(`cherry3d: ${name} string must look like '#rrggbb'`);
    s = s.slice(1);
    if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
    if ((s.length !== 6 && s.length !== 8) || !/^[0-9a-fA-F]+$/.test(s))
      throw new Error(`cherry3d: ${name} must be '#rgb', '#rrggbb' or '#rrggbbaa'`);
    const r = parseInt(s.slice(0, 2), 16) / 255, g = parseInt(s.slice(2, 4), 16) / 255;
    const b = parseInt(s.slice(4, 6), 16) / 255;
    const a = s.length === 8 ? parseInt(s.slice(6, 8), 16) / 255 : 1;
    return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b), a];
  }
  if (color && (Array.isArray(color) || ArrayBuffer.isView(color))) {
    if (color.length !== 3 && color.length !== 4)
      throw new Error(`cherry3d: ${name} array must be [r, g, b] or [r, g, b, a]`);
    const out = [color[0], color[1], color[2], color.length === 4 ? color[3] : 1];
    for (let k = 0; k < 4; k++)
      if (typeof out[k] !== 'number' || !Number.isFinite(out[k]))
        throw new Error(`cherry3d: ${name}[${k}] must be finite`);
    return out;
  }
  if (color && typeof color === 'object' && 'r' in color && 'g' in color && 'b' in color) {
    const out = [color.r, color.g, color.b, color.a ?? 1];
    for (let k = 0; k < 4; k++)
      if (typeof out[k] !== 'number' || !Number.isFinite(out[k]))
        throw new Error(`cherry3d: ${name}[${k}] must be finite`);
    return out;
  }
  throw new Error(`cherry3d: invalid ${name}; use [r, g, b, a] (linear), 0xRRGGBB or '#rrggbb' (sRGB)`);
}
function readVec3(v, d, name) {
  let a;
  if (v === undefined) a = [...d];
  else if (Array.isArray(v) || ArrayBuffer.isView(v)) a = [v[0], v[1], v[2]];
  else if (v && typeof v === 'object' && ('x' in v || 'y' in v || 'z' in v))
    a = [v.x ?? 0, v.y ?? 0, v.z ?? 0];
  else throw new Error(`cherry3d: ${name} must be [x, y, z] or { x, y, z }`);
  for (let k = 0; k < 3; k++)
    if (typeof a[k] !== 'number' || !Number.isFinite(a[k]))
      throw new Error(`cherry3d: ${name} must contain finite numbers`);
  return a;
}
// A real array (it clones and serializes) with live x/y/z, indices and set().
function vecView(read, write, name) {
  const out = [0, 0, 0];
  const put = (i, v) => {
    if (typeof v !== 'number' || !Number.isFinite(v))
      throw new Error(`cherry3d: ${name}[${i}] must be finite`);
    write(i, v);
  };
  for (let i = 0; i < 3; i++) {
    const prop = { get: () => read()[i], set: v => put(i, v) };
    Object.defineProperty(out, i, { ...prop, enumerable: true });
    Object.defineProperty(out, 'xyz'[i], prop);
  }
  Object.defineProperty(out, 'set', { value: (x, y, z) => {
    const a = readVec3(Array.isArray(x) || typeof x === 'object' ? x : [x, y, z], [0, 0, 0], name);
    for (let i = 0; i < 3; i++) put(i, a[i]);
    return out;
  } });
  return out;
}

function compose(sf, o, p, r, s) {
  const cx = Math.cos(r[0]), sx = Math.sin(r[0]);
  const cy = Math.cos(r[1]), sy = Math.sin(r[1]);
  const cz = Math.cos(r[2]), sz = Math.sin(r[2]);
  sf[o] = (cy * cz + sy * sx * sz) * s[0];
  sf[o + 1] = cx * sz * s[0];
  sf[o + 2] = (-sy * cz + cy * sx * sz) * s[0];
  sf[o + 3] = 0;
  sf[o + 4] = (-cy * sz + sy * sx * cz) * s[1];
  sf[o + 5] = cx * cz * s[1];
  sf[o + 6] = (sy * sz + cy * sx * cz) * s[1];
  sf[o + 7] = 0;
  sf[o + 8] = sy * cx * s[2];
  sf[o + 9] = -sx * s[2];
  sf[o + 10] = cy * cx * s[2];
  sf[o + 11] = 0;
  sf[o + 12] = p[0]; sf[o + 13] = p[1]; sf[o + 14] = p[2]; sf[o + 15] = 1;
}

// `gltf` is a URL, a `{ url, position, rotation, scale }` or a list of them;
// anything but a plain URL is combined into one GLB first.
async function modelUrl(gltf) {
  const plain = v => typeof v === 'string' || v instanceof URL;
  if (plain(gltf)) return new URL(gltf, location.href);
  const models = (Array.isArray(gltf) ? gltf : [gltf]).map((entry, i) => {
    const model = plain(entry) ? { url: entry } : entry;
    if (!model || !plain(model.url)) throw new Error(`cherry3d: gltf[${i}] must be a URL or { url }`);
    checkKeys(model, 'model');
    return { ...model, url: new URL(model.url, location.href) };
  });
  if (!models.length) throw new Error('cherry3d: gltf needs at least one model');
  const { mergeGltf } = await import('./merge-gltf.js');
  return new URL(URL.createObjectURL(new Blob([await mergeGltf(models)],
    { type: 'model/gltf-binary' })));
}

/** Creates a cherry3d scene on `canvas` with zero bundler configuration.
 *  By default the wasm and its workers are resolved next to this module. */
export async function createScene(canvas, options = {}) {
  if (!canvas || typeof canvas.getContext !== 'function')
    throw new Error('cherry3d: createScene() needs a <canvas> element; document.getElementById() returned null or the wrong element');
  checkKeys(options, 'createScene');
  checkKeys(options.camera, 'camera.set');
  checkKeys(options.light, 'light');
  checkKeys(options.post, 'post');
  checkKeys(options.fog, 'fog');
  options = sceneOptions(options);
  const full = options.backend === 'webgpu' || options.light || options.post || options.fog
    || options.crowd || options.onPick || options.pointLight || options.instances || options.standard;
  const variant = full ? 'web' : (options.gltf || options.env) ? 'gltf' : 'core';
  const wasmUrl = options.wasmUrl
    ? new URL(options.wasmUrl, location.href)
    : new URL(`./dist/cherry3d-${variant}.wasm`, import.meta.url);
  const gltfUrl = options.gltf ? await modelUrl(options.gltf) : undefined;
  const envUrl = options.env ? new URL(options.env, location.href) : undefined;
  const zeroAttr = !(canvas && canvas.width > 0 && canvas.height > 0);
  const zeroCss = canvas && canvas.isConnected && typeof getComputedStyle === 'function'
    && (parseFloat(getComputedStyle(canvas).width) <= 0 || parseFloat(getComputedStyle(canvas).height) <= 0);
  if (zeroAttr || zeroCss) throw new Error('cherry3d: canvas has zero width or height; size it before createScene()');
  if (options.backend === 'webgpu') canvas.dataset.backend = 'webgpu';
  const bridge = await mount(canvas, wasmUrl, gltfUrl, envUrl);
  if (gltfUrl?.protocol === 'blob:') URL.revokeObjectURL(gltfUrl.href);
  bridge.pause();
  const st = bridge.state;
  const sf = () => view(bridge, st.sf, Float32Array, SF_LEN);
  const si = () => view(bridge, st.si, Uint32Array, SI_LEN);
  const df = () => view(bridge, st.df, Float32Array, DF_LEN);
  // Drop the demo scene built by app_setup; app_tick must not revive its meshes.
  {
    const i = si();
    i[I_MESH_COUNT] = 0; i[I_MAT_COUNT] = 0; i[I_GEOM_COUNT] = 0;
    i[I_APP_BASE + 32] = 0xFFFFFFFF; i[I_APP_BASE + 33] = 0xFFFFFFFF;
  }

  const geomCache = new Map();
  const geomOwned = new Set();
  const matOwned = new Set();
  const geomPinned = new Set();
  const matPinned = new Set();
  const geomFreed = new Set(), matFreed = new Set();
  const freeGeom = [], freeMat = [], freeMesh = [];
  const customAlloc = new Map();
  const geomRefs = new Uint32Array(MAX_GEOMETRIES);
  const matRefs = new Uint32Array(MAX_MATERIALS);
  // PBR words of the standard materials; flat materials have no entry.
  const matPbr = new Map();
  const textures = new Set();
  const instanceHandles = new Set();
  const meshes = new Set();
  let disposed = false;
  let staging = 0;
  const STAGING_WORDS = 16 * 1024;
  const fullOnly = what => {
    if (variant === 'web') return;
    const opt = what === 'post' ? '{ post: true }' : what === 'crowd' ? '{ crowd: true }'
      : what === 'pointLight' ? '{ pointLight: true } (or { light: true })'
      : what === 'instances' ? '{ instances: true }'
      : what === 'standard materials' ? '{ standard: true }' : '{ onPick: true }';
    throw new Error(`cherry3d: ${what} requires the full runtime; pass ${opt} to createScene()`);
  };

  function checkGeom(id) {
    const n = si()[I_GEOM_COUNT];
    if (!Number.isInteger(id) || id < 0 || id >= n)
      throw new Error(`cherry3d: geometry id ${id} out of range 0..${Math.max(0, n - 1)} (C3D-0084)`);
    if (geomFreed.has(id))
      throw new Error(`cherry3d: geometry id ${id} was freed (C3D-0084)`);
    return id;
  }

  function checkMat(id) {
    const n = si()[I_MAT_COUNT];
    if (!Number.isInteger(id) || id < 0 || id >= n)
      throw new Error(`cherry3d: material id ${id} out of range 0..${Math.max(0, n - 1)} (C3D-0084)`);
    if (matFreed.has(id))
      throw new Error(`cherry3d: material id ${id} was freed (C3D-0084)`);
    return id;
  }

  function freeGeometry(id) {
    if (!geomOwned.has(id)) return;
    customAlloc.delete(id);
    geomOwned.delete(id);
    geomFreed.add(id);
    for (const [k, v] of geomCache) if (v === id) { geomCache.delete(k); break; }
    freeGeom.push(id);
  }

  function freeMaterial(id) {
    if (!matOwned.has(id)) return;
    matOwned.delete(id);
    matFreed.add(id);
    freeMat.push(id);
  }

  function maybeFreeGeometry(id) {
    if (geomRefs[id] === 0 && !geomPinned.has(id)) freeGeometry(id);
  }

  function maybeFreeMaterial(id) {
    if (matRefs[id] === 0 && !matPinned.has(id)) freeMaterial(id);
  }

  function disposeGeometry(id) {
    checkGeom(id);
    if (!geomPinned.has(id))
      throw new Error(`cherry3d: geometry id ${id} was not created by app.geometry()`);
    if (geomRefs[id] > 0)
      throw new Error(`cherry3d: geometry id ${id} is in use by ${geomRefs[id]} mesh(s)/instance handle(s)`);
    geomPinned.delete(id);
    freeGeometry(id);
  }

  function disposeMaterial(id) {
    checkMat(id);
    if (!matPinned.has(id))
      throw new Error(`cherry3d: material id ${id} was not created by app.material()`);
    if (matRefs[id] > 0)
      throw new Error(`cherry3d: material id ${id} is in use by ${matRefs[id]} mesh(s)/instance handle(s)`);
    matPinned.delete(id);
    freeMaterial(id);
  }

  function findCustomRange(kind, len) {
    const base = kind === 'v' ? F_CUSTOM_BASE : I_CUSTOM_IDX_BASE;
    const cap = kind === 'v' ? F_CUSTOM_CAP : I_CUSTOM_IDX_CAP;
    const spans = [];
    for (const a of customAlloc.values()) {
      const off = kind === 'v' ? a.vOff : a.iOff;
      const n = kind === 'v' ? a.vLen : a.iLen;
      if (n > 0) spans.push([off, off + n]);
    }
    spans.sort((a, b) => a[0] - b[0]);
    let at = base;
    for (const [s, e] of spans) {
      if (at + len <= s) break;
      if (e > at) at = e;
    }
    return at + len <= base + cap ? at : -1;
  }

  function geometry(spec) {
    checkGeometry(spec);
    return addGeometry(spec, true);
  }

  function addGeometry(spec, explicit) {
    if (typeof spec === 'number') {
      const id = checkGeom(spec);
      if (explicit) geomPinned.add(id);
      return id;
    }
    let o, kind = 0, p = [0, 0, 0, 0], count = 36, mn, mx, key = null;
    if (spec?.custom) {
      kind = 3;
      const { positions, normals, indices } = spec.custom;
      if (!positions || !normals || !indices || typeof positions.length !== 'number'
          || typeof normals.length !== 'number' || typeof indices.length !== 'number')
        throw new Error('cherry3d: invalid custom geometry: positions, normals and indices are required');
      const vc = positions.length / 3;
      if (vc < 1 || vc * 3 !== positions.length || vc * 3 !== normals.length)
        throw new Error('cherry3d: invalid custom geometry: positions and normals must hold the same vertex count');
      if (vc * 6 > F_CUSTOM_CAP)
        throw new Error(`cherry3d: invalid custom geometry: too many vertices (${vc}, max ${Math.floor(F_CUSTOM_CAP / 6)})`);
      if (!indices.length || indices.length % 3 !== 0)
        throw new Error('cherry3d: invalid custom geometry: indices must hold a non-zero multiple of 3');
      if (indices.length > I_CUSTOM_IDX_CAP)
        throw new Error(`cherry3d: invalid custom geometry: too many indices (${indices.length}, max ${I_CUSTOM_IDX_CAP})`);
      p = [0, 0, 0, 0];
      mn = [Infinity, Infinity, Infinity]; mx = [-Infinity, -Infinity, -Infinity];
      for (let v = 0; v < vc; v++) {
        for (let k = 0; k < 3; k++) {
          const c = positions[v * 3 + k];
          if (!Number.isFinite(c)) throw new Error(`cherry3d: invalid custom geometry: position[${v * 3 + k}] is not finite`);
          if (!Number.isFinite(normals[v * 3 + k])) throw new Error(`cherry3d: invalid custom geometry: normal[${v * 3 + k}] is not finite`);
          if (c < mn[k]) mn[k] = c;
          if (c > mx[k]) mx[k] = c;
        }
      }
      for (let k = 0; k < indices.length; k++) {
        const ix = indices[k];
        if (!Number.isInteger(ix) || ix < 0 || ix >= vc)
          throw new Error(`cherry3d: invalid custom geometry: index ${ix} out of range 0..${vc - 1} (C3D-0025)`);
      }
      count = indices.length;
      const vLen = vc * 6;
      const vOff = findCustomRange('v', vLen);
      const iOff = findCustomRange('i', indices.length);
      if (vOff < 0 || iOff < 0)
        throw new Error(`cherry3d: custom geometry storage exhausted (needs ${vLen} vertex floats and ${indices.length} indices; dispose unused custom geometries)`);
      var customVOff = vOff, customIOff = iOff, customVLen = vLen, customILen = indices.length;
    } else if (spec?.sphere) {
      kind = 1;
      const s = spec.sphere;
      p = [s[0] ?? 1, s[1] ?? 16, s[2] ?? 12, 0];
      if (!(Number.isFinite(p[0]) && p[0] > 0) || !Number.isInteger(p[1]) || p[1] < 3
          || !Number.isInteger(p[2]) || p[2] < 2) throw new Error('cherry3d: invalid sphere');
      // A larger sphere would not fit one frame's upload.
      const vertices = (p[1] + 1) * (p[2] + 1);
      if (vertices > MAX_SPHERE_VERTICES)
        throw new Error(`cherry3d: sphere has too many segments (${vertices} vertices, max ${MAX_SPHERE_VERTICES})`);
      mn = [-p[0], -p[0], -p[0]]; mx = [p[0], p[0], p[0]];
      count = p[1] * (p[2] - 1) * 6;
      key = `s:${p[0]},${p[1]},${p[2]}`;
    } else if (spec?.plane) {
      kind = 2;
      p = [spec.plane[0] ?? 1, spec.plane[1] ?? 1, 0, 0];
      if (!(Number.isFinite(p[0]) && p[0] > 0) || !(Number.isFinite(p[1]) && p[1] > 0))
        throw new Error('cherry3d: invalid plane');
      mn = [-p[0] / 2, -p[1] / 2, 0]; mx = [p[0] / 2, p[1] / 2, 0];
      count = 6;
      key = `p:${p[0]},${p[1]}`;
    } else {
      p = spec?.box ?? spec?.size ?? (Array.isArray(spec) ? spec : [1, 1, 1]);
      if (!(Number.isFinite(p[0]) && p[0] > 0) || !(Number.isFinite(p[1]) && p[1] > 0)
          || !(Number.isFinite(p[2]) && p[2] > 0)) throw new Error('cherry3d: invalid box');
      mn = [-p[0] / 2, -p[1] / 2, -p[2] / 2]; mx = [p[0] / 2, p[1] / 2, p[2] / 2];
      key = `b:${p[0]},${p[1]},${p[2]}`;
    }
    if (key && geomCache.has(key)) {
      const cached = geomCache.get(key);
      if (cached < si()[I_GEOM_COUNT] && !geomFreed.has(cached)) {
        if (explicit) geomPinned.add(cached);
        return cached;
      }
      geomCache.delete(key);
    }
    let n;
    if (freeGeom.length) n = freeGeom.pop();
    else {
      n = si()[I_GEOM_COUNT];
      if (n >= MAX_GEOMETRIES) throw new Error('cherry3d: geometry limit (32) reached; dispose unused meshes');
    }
    geomFreed.delete(n);
    geomOwned.add(n);
    if (explicit) geomPinned.add(n); else geomPinned.delete(n);
    geomRefs[n] = 0;
    const f = sf(), i = si();
    o = F_GEOM_BASE + n * F_GEOM_STRIDE;
    if (kind === 3) {
      const { positions, normals, indices } = spec.custom;
      const vc = positions.length / 3;
      for (let v = 0; v < vc; v++) {
        const b = customVOff + v * 6;
        for (let k = 0; k < 3; k++) {
          f[b + k] = positions[v * 3 + k];
          f[b + 3 + k] = normals[v * 3 + k];
        }
      }
      for (let k = 0; k < indices.length; k++) i[customIOff + k] = indices[k];
      customAlloc.set(n, { vOff: customVOff, vLen: customVLen, iOff: customIOff, iLen: customILen });
      i[I_GEOM_VERT_OFF_BASE + n] = customVOff;
      i[I_GEOM_VERT_COUNT_BASE + n] = vc;
      i[I_GEOM_INDEX_OFF_BASE + n] = customIOff;
      i[I_GEOM_INDEX_COUNT_BASE + n] = indices.length;
    } else {
      customAlloc.delete(n);
      i[I_GEOM_VERT_OFF_BASE + n] = 0; i[I_GEOM_VERT_COUNT_BASE + n] = 0;
      i[I_GEOM_INDEX_OFF_BASE + n] = 0;
      i[I_GEOM_INDEX_COUNT_BASE + n] = count;
    }
    for (let k = 0; k < 4; k++) f[o + k] = p[k];
    for (let k = 0; k < 3; k++) { f[o + 4 + k] = mn[k]; f[o + 7 + k] = mx[k]; }
    i[I_GEOM_KIND_BASE + n] = kind;
    i[I_GEOM_UPLOADED_BASE + n] = 0;
    i[I_GEOM_U16_BASE + n] = 0;
    i[I_GEOM_ARRAY_SLOT_BASE + n] = n * 2;
    i[I_GEOM_INDEX_SLOT_BASE + n] = n * 2 + 1;
    if (n >= si()[I_GEOM_COUNT]) si()[I_GEOM_COUNT] = n + 1;
    if (key) geomCache.set(key, n);
    return n;
  }

  const isStandard = spec => spec !== null && typeof spec === 'object'
    && (spec.roughness !== undefined || spec.metalness !== undefined || spec.map !== undefined);

  // Validates `{ roughness, metalness }` and packs them for the runtime; the
  // defaults are those of three.js `MeshStandardMaterial`.
  function pbrWord(spec) {
    if (!isStandard(spec)) return 0;
    fullOnly('standard materials');
    const unorm = (v, name) => {
      if (typeof v !== 'number' || !(v >= 0 && v <= 1))
        throw new Error(`cherry3d: ${name} must be a number from 0 to 1`);
      return Math.round(v * 255);
    };
    const map = spec.map ?? 0;
    if (spec.map !== undefined && !textures.has(map))
      throw new Error('cherry3d: map must be an id returned by `await app.texture(url)`');
    return (PBR_STD | unorm(spec.metalness ?? 0, 'metalness') << 16
      | unorm(spec.roughness ?? 1, 'roughness') << 8 | map) >>> 0;
  }

  const textureUrls = new Map();

  // Decodes a URL or image source to RGBA pixels the bridge uploads (sRGB).
  async function loadTexture(source) {
    const bitmap = await createImageBitmap(typeof source !== 'string' ? source
      : await (await fetch(new URL(source, location.href))).blob().catch(() => {
        throw new Error(`cherry3d: could not load texture ${source}`);
      }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const pixels = canvas.getContext('2d', { willReadFrequently: true });
    pixels.drawImage(bitmap, 0, 0);
    const { data, width, height } = pixels.getImageData(0, 0, bitmap.width, bitmap.height);
    bitmap.close();
    const images = bridge.images;
    if (images.length >= 255) throw new Error('cherry3d: texture limit (255 images) reached');
    images.push({ width, height, data: new Uint8Array(data.buffer) });
    textures.add(images.length);
    return images.length;
  }

  /** Loads an image as a colour texture; the id goes in `map`. */
  function texture(source) {
    fullOnly('standard materials');
    if (typeof source !== 'string') return loadTexture(source);
    let id = textureUrls.get(source);
    if (!id) {
      textureUrls.set(source, id = loadTexture(source));
      id.catch(() => textureUrls.delete(source));
    }
    return id;
  }

  function material(color = [1, 1, 1, 1]) {
    const spec = color !== null && typeof color === 'object' && !Array.isArray(color)
      && (isStandard(color) || color.color !== undefined) ? color : null;
    if (spec) checkKeys(spec, 'material');
    const word = spec ? pbrWord(spec) : 0;
    const id = addMaterial(spec ? spec.color ?? [1, 1, 1, 1] : color, true);
    if (word) matPbr.set(id, word);
    return id;
  }

  function addMaterial(color = [1, 1, 1, 1], explicit = false) {
    const c = parseColor(color);
    let n;
    if (freeMat.length) n = freeMat.pop();
    else {
      n = si()[I_MAT_COUNT];
      if (n >= MAX_MATERIALS) throw new Error(`cherry3d: material limit (${MAX_MATERIALS}) reached`);
    }
    matFreed.delete(n);
    matOwned.add(n);
    matPbr.delete(n);
    if (explicit) matPinned.add(n); else matPinned.delete(n);
    matRefs[n] = 0;
    if (n < MAT_INLINE) {
      const f = sf(), o = F_MAT_BASE + n * 4;
      for (let k = 0; k < 4; k++) f[o + k] = c[k];
    } else {
      bridge.exports.cherry3d_sdk_mat_set(st.si, SI_LEN, n, c[0], c[1], c[2], c[3]);
    }
    // The export may grow wasm memory, detaching cached TypedArray views.
    if (n >= si()[I_MAT_COUNT]) si()[I_MAT_COUNT] = n + 1;
    return n;
  }

  function mesh(spec = {}) {
    const floor = spec.floor !== undefined;
    spec = expandFloor(spec);
    checkMesh(spec);
    const candidate = freeMesh.length ? freeMesh[freeMesh.length - 1] : si()[I_MESH_COUNT];
    if (!freeMesh.length && candidate >= MAX_MESHES)
      throw new Error('cherry3d: mesh limit (128) reached; use app.instances() or app.crowd() for more objects');
    const gNum = typeof spec.geometry === 'number' ? checkGeom(spec.geometry) : null;
    const mNum = typeof spec.material === 'number' ? checkMat(spec.material) : null;
    if (mNum !== null && isStandard(spec))
      throw new Error('cherry3d: roughness and metalness belong to the material; pass them to app.material()');
    const word = mNum !== null ? matPbr.get(mNum) ?? 0 : pbrWord(spec);
    if (word & 255 && (spec.geometry?.custom || spec.custom
        || (typeof spec.geometry === 'number' && si()[I_GEOM_KIND_BASE + spec.geometry] === 3)))
      throw new Error('cherry3d: map is not supported on custom geometry yet; use box, sphere or plane');
    const g = gNum !== null ? gNum : addGeometry(spec.geometry ?? spec, false);
    const m = mNum !== null ? mNum : addMaterial(spec.color ?? [1, 1, 1, 1], false);
    if (word) matPbr.set(m, word);
    const n = freeMesh.length ? freeMesh.pop() : candidate;
    geomRefs[g]++;
    matRefs[m]++;
    const i = si();
    if (n >= i[I_MESH_COUNT]) i[I_MESH_COUNT] = n + 1;
    i[I_MESH_BASE + n * 2] = g;
    i[I_MESH_BASE + n * 2 + 1] = m;
    i[I_MESH_PBR_BASE + n] = word;
    i[I_MESH_VISIBLE_BASE + n] = spec.visible === false ? 0 : 1;
    const o = F_MESH_BASE + n * 16;
    const state = {
      position: readVec3(spec.position, [0, 0, 0], 'mesh.position'),
      rotation: readVec3(spec.rotation, [0, 0, 0], 'mesh.rotation'),
      scale: readVec3(spec.scale, [1, 1, 1], 'mesh.scale'),
    };
    let alive = true;
    const check = () => {
      if (!alive) throw new Error(`cherry3d: mesh ${n} was disposed`);
    };
    const write = () => compose(sf(), o, state.position, state.rotation, state.scale);
    const vec = key => vecView(() => state[key], (k, v) => { check(); state[key][k] = v; write(); }, `mesh.${key}`);
    const pos = vec('position'), rot = vec('rotation'), scl = vec('scale');
    const setMatrix = m16 => {
      if (!m16 || typeof m16.length !== 'number' || m16.length < 16)
        throw new Error('cherry3d: mesh.matrix needs 16 column-major numbers');
      const out = new Float32Array(16);
      for (let k = 0; k < 16; k++) {
        const v = m16[k];
        if (typeof v !== 'number' || !Number.isFinite(v))
          throw new Error(`cherry3d: mesh.matrix[${k}] must be finite`);
        out[k] = v;
      }
      sf().set(out, o);
    };
    const handle = {
      id: n,
      get position() { check(); return pos; },
      set position(v) {
        check();
        const a = readVec3(v, state.position, 'mesh.position');
        state.position[0] = a[0]; state.position[1] = a[1]; state.position[2] = a[2]; write();
      },
      get rotation() { check(); return rot; },
      set rotation(v) {
        check();
        const a = readVec3(v, state.rotation, 'mesh.rotation');
        state.rotation[0] = a[0]; state.rotation[1] = a[1]; state.rotation[2] = a[2]; write();
      },
      get scale() { check(); return scl; },
      set scale(v) {
        check();
        const a = readVec3(v, state.scale, 'mesh.scale');
        state.scale[0] = a[0]; state.scale[1] = a[1]; state.scale[2] = a[2]; write();
      },
      set visible(v) { check(); si()[I_MESH_VISIBLE_BASE + n] = v ? 1 : 0; },
      get visible() { return alive && si()[I_MESH_VISIBLE_BASE + n] !== 0; },
      get matrix() { check(); return Array.from(sf().subarray(o, o + 16)); },
      set matrix(m16) { check(); setMatrix(m16); },
      setColor(c) {
        check();
        const mm = si()[I_MESH_BASE + n * 2 + 1];
        const v = parseColor(c);
        if (mm < MAT_INLINE) {
          const f = sf(), mo = F_MAT_BASE + mm * 4;
          for (let k = 0; k < 4; k++) f[mo + k] = v[k];
        } else {
          bridge.exports.cherry3d_sdk_mat_set(st.si, SI_LEN, mm, v[0], v[1], v[2], v[3]);
        }
      },
      dispose() {
        if (!alive) return;
        alive = false;
        si()[I_MESH_VISIBLE_BASE + n] = 0;
        meshes.delete(entry);
        freeMesh.push(n);
        if (--geomRefs[g] === 0) maybeFreeGeometry(g);
        if (--matRefs[m] === 0) maybeFreeMaterial(m);
      },
    };
    reject(handle, MESH_TRAPS, 'mesh');
    const entry = { handle, g, o, floor };
    meshes.add(entry);
    if (spec.matrix) handle.matrix = spec.matrix;
    else write();
    return handle;
  }

  function instances(spec = {}) {
    fullOnly('instances');
    if (isStandard(spec) || (typeof spec.material === 'number' && matPbr.has(spec.material)))
      throw new Error('cherry3d: instances() does not support roughness and metalness yet; use app.mesh()');
    checkInstances(spec);
    const count = spec.count ?? 0;
    if (!Number.isInteger(count) || count < 0 || count > 1048576)
      throw new Error('cherry3d: instances count must be an integer 0..1048576');
    const g = typeof spec.geometry === 'number' ? checkGeom(spec.geometry)
      : addGeometry(spec.geometry ?? { box: [1, 1, 1] }, false);
    const m = typeof spec.material === 'number' ? checkMat(spec.material)
      : addMaterial(spec.color ?? [1, 1, 1, 1], false);
    const ex = bridge.exports;
    let base = 0;
    if (count > 0) {
      if (typeof ex.cherry3d_sdk_store_instances !== 'function') {
        maybeFreeGeometry(g);
        maybeFreeMaterial(m);
        throw new Error('cherry3d: instances requires the full runtime; pass { instances: true } to createScene()');
      }
      const res = ex.cherry3d_sdk_store_instances(st.sf, SF_LEN, st.si, SI_LEN, g, m, count) >>> 0;
      if (res === 0xFFFFFFFF) {
        maybeFreeGeometry(g);
        maybeFreeMaterial(m);
        throw new Error('cherry3d: instances rejected: mesh store full or invalid geometry/material');
      }
      base = res;
    }
    geomRefs[g]++; matRefs[m]++;
    let disposed = false;
    const checkAlive = () => {
      if (disposed) throw new Error('cherry3d: instances handle was disposed');
    };
    const checkIndex = index => {
      checkAlive();
      if (!Number.isInteger(index) || index < 0 || index >= count)
        throw new Error(`cherry3d: instance index ${index} out of range 0..${Math.max(0, count - 1)}`);
    };
    const handle = {
      count,
      geometry: g,
      material: m,
      setMatrix(index, m16) {
        checkIndex(index);
        if (!m16 || typeof m16.length !== 'number' || m16.length < 16)
          throw new Error('cherry3d: instance matrix needs 16 column-major numbers');
        for (let k = 0; k < 16; k++) {
          const v = m16[k];
          if (typeof v !== 'number' || !Number.isFinite(v))
            throw new Error(`cherry3d: instance matrix[${k}] must be finite`);
        }
        // Passed one by one: spreading an array into the call costs several
        // times more than the wasm work it feeds.
        const ok = ex.cherry3d_sdk_store_set_matrix(st.sf, SF_LEN, st.si, SI_LEN,
          handle._base + index, m16[0], m16[1], m16[2], m16[3], m16[4], m16[5], m16[6], m16[7],
          m16[8], m16[9], m16[10], m16[11], m16[12], m16[13], m16[14], m16[15]) >>> 0;
        if (!ok) throw new Error(`cherry3d: instance ${index} matrix rejected`);
      },
      // Same as setMatrix for consecutive instances, in one wasm call per 1024.
      setMatrices(start, m) {
        if (!m || !(m.length >= 16) || m.length % 16)
          throw new Error('cherry3d: instance matrices need 16 column-major numbers each');
        checkIndex(start);
        const n = m.length / 16;
        checkIndex(start + n - 1);
        for (let k = 0; k < m.length; k++)
          if (typeof m[k] !== 'number' || !Number.isFinite(m[k]))
            throw new Error(`cherry3d: instance matrices[${k}] must be finite`);
        staging ||= ex.blood_alloc(STAGING_WORDS * 4, 16) >>> 0;
        for (let at = 0; at < m.length; at += STAGING_WORDS) {
          const len = Math.min(STAGING_WORDS, m.length - at);
          const words = view(bridge, staging, Float32Array, len);
          for (let k = 0; k < len; k++) words[k] = m[at + k];
          const done = ex.cherry3d_sdk_store_set_matrices(st.si, SI_LEN,
            handle._base + start + at / 16, staging, len) >>> 0;
          if (done !== len / 16) throw new Error('cherry3d: instance matrices rejected');
        }
      },
      setColor(index, color) {
        checkIndex(index);
        const c = parseColor(color, 'instance.color');
        const ok = ex.cherry3d_sdk_store_set_color(st.si, SI_LEN, handle._base + index,
          c[0], c[1], c[2], c[3]) >>> 0;
        if (!ok) throw new Error(`cherry3d: instance ${index} color rejected`);
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        if (count > 0) {
          if (typeof ex.cherry3d_sdk_store_remove_range !== 'function')
            throw new Error('cherry3d: instances requires the full runtime');
          const start = handle._base;
          const ok = ex.cherry3d_sdk_store_remove_range(st.si, SI_LEN, start, count) >>> 0;
          if (!ok) throw new Error('cherry3d: instances range was already released');
          for (const h of instanceHandles) {
            if (h !== handle && h._base >= start + count) h._base -= count;
          }
        }
        instanceHandles.delete(handle);
        if (--geomRefs[g] === 0) maybeFreeGeometry(g);
        if (--matRefs[m] === 0) maybeFreeMaterial(m);
      },
    };
    Object.defineProperty(handle, '_base', { value: base, writable: true });
    instanceHandles.add(handle);
    return handle;
  }

  function light(spec = {}) {
    checkKeys(spec, 'light');
    if (spec.shadows !== undefined && spec.cascades === undefined)
      spec = { ...spec, cascades: spec.shadows ? 2 : 0 };
    if (variant === 'core' && (spec.cascades !== undefined || spec.envIntensity !== undefined))
      throw new Error('cherry3d: light cascades and envIntensity require the full runtime; pass { light: true } (or { light: { cascades: 2 } }) to createScene()');
    const f = sf(), i = si();
    if (spec.ambient) {
      const a = readVec3(spec.ambient, [0.14, 0.15, 0.18], 'light.ambient');
      f[F_AMB_R] = a[0]; f[F_AMB_R + 1] = a[1]; f[F_AMB_R + 2] = a[2];
    }
    if (spec.direction) {
      const d = readVec3(spec.direction, [0.25, 0.45, 0.85], 'light.direction');
      f[F_LDIR_X] = d[0]; f[F_LDIR_X + 1] = d[1]; f[F_LDIR_X + 2] = d[2];
    }
    if (spec.color !== undefined) {
      const c = parseColor(spec.color, 'light.color');
      f[F_LCOL_R] = c[0]; f[F_LCOL_R + 1] = c[1]; f[F_LCOL_R + 2] = c[2];
    }
    if (spec.clear) {
      const c = readVec3(spec.clear, [0.05, 0.06, 0.09], 'light.clear');
      f[F_CLEAR_R] = c[0]; f[F_CLEAR_R + 1] = c[1]; f[F_CLEAR_R + 2] = c[2];
    }
    if (spec.cascades !== undefined) i[I_LIGHT_CASCADES] = spec.cascades;
    if (spec.envIntensity !== undefined) f[F_ENV_INTENSITY] = spec.envIntensity;
  }

  // Light ids stay stable while the packed light rows move: lightIds[row] = id.
  const lightIds = [];
  let nextLightId = 0;
  const lightRow = (id, what) => {
    const n = lightIds.indexOf(id);
    if (n < 0) throw new Error(`cherry3d: ${what}: unknown light ${id}`);
    return n;
  };

  // Validates `spec` and writes row `n`; returns nothing until every check passed.
  function writeLight(n, spec, what) {
    const d = df(), i = si();
    const spot = spec.spot ? 1 : 0;
    if (spec.shadow) {
      let spots = 0, points = 0;
      for (let k = 0; k < i[I_LIGHT_COUNT]; k++) {
        if (k === n) continue;
        const kind = d[DF_LIGHT_STATE + k * LIGHT_STRIDE + 14];
        if (kind > 0.5 && kind < 1.5) spots++;
        else if (kind > 1.5) points++;
      }
      if (spot && spots >= 4) throw new Error('cherry3d: at most 4 shadow-casting spot lights fit the shadow atlas (C3D-0085)');
      if (!spot && points >= 1) throw new Error('cherry3d: at most 1 shadow-casting point light fits the shadow atlas (C3D-0085)');
    }
    const p = readVec3(spec.position, [0, 2, 0], `${what}.position`);
    const c = parseColor(spec.color, `${what}.color`);
    const dir = readVec3(spec.direction, [0, -1, 0], `${what}.direction`);
    const range = spec.range ?? 10;
    const coneCos = spec.coneCos ?? 0.8, penumbraCos = spec.penumbraCos ?? 0.9;
    for (const [name, val] of [['range', range], ['coneCos', coneCos], ['penumbraCos', penumbraCos]])
      if (typeof val !== 'number' || !Number.isFinite(val) || (name === 'range' && val < 0))
        throw new Error(`cherry3d: ${what}.${name} must be a finite ${name === 'range' ? 'non-negative ' : ''}number`);
    const o = DF_LIGHT_STATE + n * LIGHT_STRIDE;
    d[o] = p[0]; d[o + 1] = p[1]; d[o + 2] = p[2];
    d[o + 3] = range;
    d[o + 4] = c[0]; d[o + 5] = c[1]; d[o + 6] = c[2];
    d[o + 7] = spot;
    // The shader stores the direction from the target towards the light; the
    // API takes the direction the spot shines (three.js-like, default down).
    d[o + 8] = -dir[0]; d[o + 9] = -dir[1]; d[o + 10] = -dir[2];
    d[o + 11] = 2;
    d[o + 12] = coneCos;
    d[o + 13] = penumbraCos;
    d[o + 14] = spec.shadow ? (spot ? 1 : 2) : -1;
    d[o + 15] = 1;
  }

  function pointLight(spec = {}) {
    fullOnly('pointLight');
    checkKeys(spec, 'pointLight');
    const i = si(), n = i[I_LIGHT_COUNT];
    if (n >= 256) throw new Error('cherry3d: light limit (256) reached');
    writeLight(n, spec, 'pointLight');
    i[I_LIGHT_COUNT] = n + 1;
    const id = nextLightId++;
    lightIds[n] = id;
    return id;
  }

  /** Changes only the given fields of a light, like mutating a three.js light. */
  function updatePointLight(id, spec = {}) {
    fullOnly('pointLight');
    checkKeys(spec, 'pointLight');
    const n = lightRow(id, 'updatePointLight');
    const d = df(), o = DF_LIGHT_STATE + n * LIGHT_STRIDE;
    const now = {
      position: [d[o], d[o + 1], d[o + 2]], range: d[o + 3],
      color: [d[o + 4], d[o + 5], d[o + 6]], spot: d[o + 7] > 0.5,
      direction: [-d[o + 8], -d[o + 9], -d[o + 10]],
      coneCos: d[o + 12], penumbraCos: d[o + 13], shadow: d[o + 14] > 0.5,
    };
    for (const [k, v] of Object.entries(spec)) if (v !== undefined) now[k] = v;
    writeLight(n, now, 'updatePointLight');
  }

  function removePointLight(id) {
    fullOnly('pointLight');
    const n = lightRow(id, 'removePointLight');
    const d = df(), i = si(), count = i[I_LIGHT_COUNT];
    d.copyWithin(DF_LIGHT_STATE + n * LIGHT_STRIDE, DF_LIGHT_STATE + (n + 1) * LIGHT_STRIDE,
      DF_LIGHT_STATE + count * LIGHT_STRIDE);
    lightIds.splice(n, 1);
    i[I_LIGHT_COUNT] = count - 1;
  }

  const checkFov = v => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v >= Math.PI)
      throw new Error(`cherry3d: camera.fov is vertical FOV in radians (0, π); got ${v}`
        + (typeof v === 'number' && Number.isFinite(v) && v > Math.PI ? ` (${v} degrees = ${(v * Math.PI / 180).toFixed(4)} rad)` : ''));
    return v;
  };
  const eye = () => {
    const f = sf(), d = f[5], cp = Math.cos(f[4]);
    return [f[6] + d * cp * Math.sin(f[3]), f[7] + d * Math.sin(f[4]), f[8] + d * cp * Math.cos(f[3])];
  };
  const look = () => { const f = sf(); return [f[6], f[7], f[8]]; };
  // Writable components: `camera.position.x = 5` used to change only a copy.
  const cameraVec = (read, name) => vecView(read, (i, v) => {
    const a = read(); a[i] = v; camera[name] = a;
  }, `camera.${name}`);
  const camera = {
    get position() { return cameraVec(eye, 'position'); },
    set position(p) {
      const a = readVec3(p, [0, 0, 0], 'camera.position');
      const f = sf(), t = camera.target;
      const dx = a[0] - t[0], dy = a[1] - t[1], dz = a[2] - t[2];
      const d = Math.hypot(dx, dy, dz) || 0.001;
      f[3] = Math.atan2(dx, dz);
      f[4] = Math.asin(Math.max(-1, Math.min(1, dy / d)));
      f[5] = d;
    },
    get target() { return cameraVec(look, 'target'); },
    /** Moves the camera so that everything is in view. */
    fit(options = {}) {
      checkKeys(options, 'camera.fit');
      const width = canvas.clientWidth || canvas.width, height = canvas.clientHeight || canvas.height;
      const frame = frameBoxes(boxes(), { fov: this.fov, aspect: width / height, target: options.target });
      if (!frame) return;
      if (this.orthoHeight > 0) this.orthoHeight = 2 * frame.radius * Math.max(1, height / width);
      // Depth range for the size of the scene, from millimetres to kilometres.
      const { distance, radius } = frame;
      this.set({ near: distance > 100 ? distance / 1000 : Math.min(0.1, distance / 10),
        far: Math.max(100, distance + 2 * radius) });
      this.target = frame.target;
      this.position = frame.position;
    },
    lookAt(x, y, z) {
      this.target = typeof x === 'number' ? [x, y, z] : x;
    },
    set target(t) {
      const a = readVec3(t, [0, 0, 0], 'camera.target');
      // The state is an orbit around the target: keep the camera where it is,
      // as three.js lookAt does.
      const from = eye();
      const f = sf(); f[6] = a[0]; f[7] = a[1]; f[8] = a[2];
      this.position = from;
    },
    get fov() { return sf()[9]; },
    set fov(v) { sf()[9] = checkFov(v); },
    /** World height of an orthographic view; 0 is the perspective camera. */
    get orthoHeight() { return sf()[31]; },
    set orthoHeight(v) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0)
        throw new Error('cherry3d: camera.orthoHeight must be a finite number >= 0 (0 = perspective)');
      if (v > 0 && (si()[I_POST_FLAGS] & ORTHO_UNSUPPORTED_POST))
        throw new Error('cherry3d: ssao and dof need a perspective camera; disable them first');
      sf()[31] = v;
    },
    get near() { return sf()[10]; },
    set near(v) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v >= sf()[11])
        throw new Error(`cherry3d: camera.near must be finite and in (0, far=${sf()[11]})`);
      sf()[10] = v;
    },
    get far() { return sf()[11]; },
    set far(v) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= sf()[10])
        throw new Error(`cherry3d: camera.far must be finite and greater than near=${sf()[10]}`);
      sf()[11] = v;
    },
    set(spec) {
      checkKeys(spec, 'camera.set');
      const f = sf();
      let near = f[10], far = f[11];
      if (spec.fov !== undefined) f[9] = checkFov(spec.fov);
      if (spec.near !== undefined) {
        if (typeof spec.near !== 'number' || !Number.isFinite(spec.near) || spec.near <= 0)
          throw new Error('cherry3d: camera.near must be a finite positive number');
        near = spec.near;
      }
      if (spec.far !== undefined) {
        if (typeof spec.far !== 'number' || !Number.isFinite(spec.far) || spec.far <= 0)
          throw new Error('cherry3d: camera.far must be a finite positive number');
        far = spec.far;
      }
      if (near >= far) throw new Error(`cherry3d: camera.near (${near}) must be less than far (${far})`);
      f[10] = near; f[11] = far;
      if (spec.orthoHeight !== undefined) this.orthoHeight = spec.orthoHeight;
      if (spec.target) this.target = spec.target;
      if (spec.position) this.position = spec.position;
    },
  };

  let declared = { named: new Map(), groups: [], floors: new Set(), pickNames: new Map() };
  const bounds = g => {
    const f = sf(), b = F_GEOM_BASE + g * F_GEOM_STRIDE;
    return { min: f.slice(b + 4, b + 7), max: f.slice(b + 7, b + 10) };
  };
  const boxes = () => [
    ...[...meshes].filter(m => m.handle.visible)
      .map(({ g, o, floor }) => ({ ...bounds(g), matrices: sf().slice(o, o + 16), floor })),
    ...declared.groups.map(({ handle, matrices }) => ({ ...bounds(handle.geometry), matrices })),
  ];

  let resizeObserver = null;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => { canvas._k = 1; canvas._rk = 1; });
    resizeObserver.observe(canvas);
  }
  let raf = 0, lastSeq = si()[I_PICK_SEQ], shiftSeq = si()[I_STORE_SHIFT_SEQ];
  let animate = options.animate, onPick = typeof options.onPick === 'function' ? options.onPick : undefined;
  function pollShift() {
    const i = si(), seq = i[I_STORE_SHIFT_SEQ];
    if (seq === shiftSeq) return;
    shiftSeq = seq;
    const at = i[I_STORE_SHIFT_AT], cnt = i[I_STORE_SHIFT_COUNT];
    for (const h of instanceHandles)
      if (h._base >= at + cnt) h._base -= cnt;
  }
  function pollPick() {
    const i = si(), seq = i[I_PICK_SEQ];
    if (seq !== lastSeq) {
      lastSeq = seq;
      const id = i[I_LAST_PICK] === 0xFFFFFFFF ? null : i[I_LAST_PICK];
      if (onPick) onPick(id, declared.pickNames.get(id));
    }
  }
  function checkAlive() {
    if (disposed) throw new Error('cherry3d: scene disposed; create a new scene with createScene()');
  }
  const app = {
    bridge,
    sf, si, df,
    geometry, texture, material, mesh, instances, disposeGeometry, disposeMaterial, light, pointLight, updatePointLight,
    removePointLight, camera,
    crowd(count, flags = 0) {
      fullOnly('crowd');
      if (!Number.isInteger(count) || count < 0 || count > MAX_CROWD)
        throw new Error(`cherry3d: crowd count must be an integer 0..${MAX_CROWD}, got ${count}`);
      if (!Number.isInteger(flags) || flags < 0)
        throw new Error(`cherry3d: crowd flags must be a non-negative integer, got ${flags}`);
      si()[I_CROWD_N] = count; si()[I_CROWD_FLAGS] = flags;
    },
    set clip(index) {
      const n = si()[I_GLTF_CLIP_COUNT];
      if (!Number.isInteger(index) || index < 0 || index >= n)
        throw new Error(n === 0 ? 'cherry3d: no animation clips loaded'
          : `cherry3d: clip index ${index} out of range 0..${n - 1}`);
      si()[I_GLTF_CLIP] = index;
    },
    get clip() { return si()[I_GLTF_CLIP]; },
    get clipCount() { return si()[I_GLTF_CLIP_COUNT]; },
    get frames() { return si()[I_FRAME]; },
    get backend() { return bridge.backend; },
    set animate(fn) { animate = fn; },
    set onPick(fn) { fullOnly('onPick'); onPick = fn; },
    set post(o) {
      fullOnly('post');
      checkKeys(o, 'post');
      const f = sf(), i = si();
      let flags = i[I_POST_FLAGS];
      for (const [k, bit] of Object.entries(POST_FLAGS))
        if (o[k] !== undefined) flags = o[k] ? (flags | bit) : (flags & ~bit);
      if (f[31] > 0 && (flags & ORTHO_UNSUPPORTED_POST))
        throw new Error('cherry3d: ssao and dof need a perspective camera');
      i[I_POST_FLAGS] = flags;
      if (o.tonemap !== undefined)
        i[I_POST_TONEMAP] = typeof o.tonemap === 'number' ? o.tonemap : TONEMAPS[o.tonemap] ?? 0;
      if (o.exposure !== undefined) f[F_POST_EXPOSURE] = o.exposure;
      if (o.bloomThreshold !== undefined) f[57] = o.bloomThreshold;
      if (o.bloomStrength !== undefined) f[58] = o.bloomStrength;
      if (o.ssaoIntensity !== undefined) f[60] = o.ssaoIntensity;
    },
    get post() { return si()[I_POST_FLAGS]; },
    /** Distance fog: { color, near, far } or { color, density }; null removes it. */
    set fog(o) {
      fullOnly('fog');
      const f = sf(), i = si();
      if (!o) { i[I_POST_FLAGS] &= ~FOG_FLAG; return; }
      checkKeys(o, 'fog');
      const { color, density, near = 1, far = 1000 } = o;
      const exp = density !== undefined;
      if (exp ? !(density >= 0 && density < Infinity) : !(near >= 0 && far > near && far < Infinity))
        throw new Error('cherry3d: fog needs density >= 0, or 0 <= near < far');
      if (color !== undefined && !(color.length >= 3 && [0, 1, 2].every(k => color[k] >= 0 && color[k] <= 1)))
        throw new Error('cherry3d: fog color must be [r, g, b] with values from 0 to 1');
      f.set([exp ? 1 : 0, exp ? density : near, far, ...(color ? [color[0], color[1], color[2]] : [-1, -1, -1])], F_FOG);
      i[I_POST_FLAGS] |= FOG_FLAG;
    },
    get fog() {
      if (!(si()[I_POST_FLAGS] & FOG_FLAG)) return null;
      const [exp, a, far, r, g, b] = sf().slice(F_FOG, F_FOG + 6);
      return { ...(r < 0 ? {} : { color: [r, g, b] }), ...(exp ? { density: a } : { near: a, far }) };
    },
    frame(time) {
      checkAlive();
      if (animate) animate(typeof time === 'number' ? time : sf()[0] + sf()[1], app);
      bridge.frame(time);
      pollShift();
      pollPick();
      return bridge.state;
    },
    pause() { if (raf) { cancelAnimationFrame(raf); raf = 0; } },
    resume() {
      checkAlive();
      if (raf) return;
      const loop = ms => { raf = requestAnimationFrame(loop); app.frame(ms / 1000); };
      raf = requestAnimationFrame(loop);
    },
    resize(width, height) {
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
        throw new Error(`cherry3d: resize(${width}, ${height}) needs finite positive width and height`);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      app.pause();
      resizeObserver?.disconnect();
      bridge.dispose();
    },
    whenReady: () => bridge.whenReady?.() ?? Promise.resolve(),
    /** The mesh, instances or light id of the object named `name`. */
    get(name) {
      if (!declared.named.has(name))
        throw new Error(`cherry3d: no object named "${name}"; names: ${[...declared.named.keys()].join(', ') || 'none'}`);
      return declared.named.get(name);
    },
    async inspect() {
      checkAlive();
      const { inspectScene } = await import('./check.js');
      return inspectScene(app, {
        canvas,
        time: () => sf()[0],
        // Post-processing tone maps the background, so its byte value is only
        // known without it.
        clearBytes: () => (si()[I_POST_FLAGS] ? null
          : [0, 1, 2].map(k => Math.round(255 * Math.min(1, Math.max(0, sf()[F_CLEAR_R + k]))))),
        meshes: () => [...meshes].map(({ handle, g, o }) => ({ id: handle.id,
          name: declared.pickNames.get(handle.id), visible: handle.visible,
          matrix: sf().slice(o, o + 16), ...bounds(g) })),
        instanceCount: () => [...instanceHandles].reduce((n, h) => n + h.count, 0),
      });
    },
  };
  const NO_ADD = 'app.mesh() and app.pointLight() already add to the scene';
  reject(app, { add: NO_ADD, scene: NO_ADD, renderer: 'app renders by itself', render: 'app renders by itself; use app.animate' }, 'app', true);
  if (options.camera) camera.set(options.camera);
  if (options.light) light(options.light);
  if (options.post) app.post = options.post;
  if (options.fog) app.fog = options.fog;
  // Not enumerable: a canvas that is serialized must not drag the app along.
  Object.defineProperty(canvas, 'cherry3dApp', { value: app, configurable: true });
  if (options.crowd && options.crowd !== true) app.crowd(options.crowd.count ?? options.crowd, options.crowd.flags ?? 0);
  if (options.objects?.some(o => typeof o.map === 'string'))
    options = { ...options, objects: await Promise.all(options.objects.map(async o =>
      typeof o.map === 'string' ? { ...o, map: await app.texture(o.map) } : o)) };
  declared = populate(app, options, compose);
  if (options.objects && !options.camera?.position)
    camera.fit(options.camera?.target ? { target: options.camera.target } : {});
  if (options.autoStart !== false) app.resume();
  return app;
}

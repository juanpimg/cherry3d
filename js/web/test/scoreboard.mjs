// Reproducible cherry3d vs three.js r188 scoreboard. Active defeat hunting.
//
//   node js/web/test/scoreboard.mjs [--only id] [--json] [--loads=N] [--frames=N]
//
// One command starts a fresh headless Chrome, serves the shared browser harness
// (scoreboard-harness.js), generates deterministic GLB fixtures in $TMPDIR,
// measures download size (brotli q11), time to first frame, CPU/wall/GPU ms per
// frame, memory, garbage, stability and pixel parity on WebGL2 and WebGPU, and
// publishes docs/scoreboard.md + docs/scoreboard.json (< 1 MB).
//
// Reuses existing harnesses: js/web/test/wgpu-harness.mjs (Chrome/CDP launch),
// bench/browser/suite-common.js (stats / comparePixels), bench/browser/
// exact-scene-fixture.js + exact-render.js (neutral PBR Q16 reference), and the
// scene descriptions of bench-crowd.mjs, lights-bench.mjs, bench-post.mjs and
// bench-three.mjs (adapted in scoreboard-harness.js).
//
// Every scene is validated (non-background pixels, colour diversity, animation
// change, draws/triangles > 0 and equal, GL/console errors, MAE <= 2) before
// timing; non-equivalent scenes are reported as "no válida", never as wins.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { launch } from './wgpu-harness.mjs';
import { writeFixtures } from './scoreboard-fixtures.mjs';
import { stats, comparePixels } from '../../../bench/browser/suite-common.js';
import { EXACT_SCENE_FIXTURE } from '../../../bench/browser/exact-scene-fixture.js';
import { sceneBytesJs, compareSceneBytes } from '../../../bench/browser/exact-render.js';
import { buildScene as buildPostScene, traceAO } from './post-quality-ref.mjs';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : d; };
const flag = n => args.includes(n);
const ONLY = arg('--only', '');
const JSON_OUT = flag('--json');
const LOADS = Math.max(5, Number(arg('--loads', '5')));
const FRAMES = Math.max(16, Number(arg('--frames', '240')));
const W = 1920, H = 1080;
const REPO = path.resolve(arg('--repo', path.resolve(new URL('.', import.meta.url).pathname, '../../..')));
const TMP = process.env.TMPDIR || '/home/jp/.cache/c3d-wt/tmp';
const FX = path.join(TMP, 'scoreboard-fixtures');
const SHOTS = path.join(TMP, 'scoreboard-shots');
const THREE_DIR = path.resolve(arg('--three',
  [path.join(TMP, 'node_modules/three'), '/home/jp/.cache/c3d-wt/tmp/node_modules/three']
    .find(p => fs.existsSync(path.join(p, 'build/three.module.js'))) || ''));
// r188 removed SSAOPass/TAARenderPass from the addons; the scoreboard merges the
// 0.187 stock passes (last release shipping them) next to the r188 addons for
// the WebGL2 quality rows, exactly as bench-post-quality.mjs documents.
const THREE187 = arg('--three187', [
  path.join(TMP, 'three-187-addons/examples/jsm'),
  '/home/jp/.cache/c3d-wt/tmp/three-187-addons/examples/jsm',
].find(p => fs.existsSync(path.join(p, 'postprocessing/SSAOPass.js'))) || '');
const ESBUILD = arg('--esbuild', [
  '/home/jp/.npm/_npx/1bbd4feae803c2bb/node_modules/esbuild/bin/esbuild',
].find(p => fs.existsSync(p)) || '');
if (!fs.existsSync(path.join(THREE_DIR, 'build/three.module.js'))) {
  console.error('scoreboard: three.js r188 not found; pass --three <dir>');
  process.exit(2);
}
const ADDONS = path.join(THREE_DIR, 'examples/jsm');
const MERGED_THREE = (() => {
  const dst = path.join(TMP, 'scoreboard-three');
  const addons = path.join(dst, 'examples/jsm');
  if (fs.existsSync(path.join(addons, 'postprocessing/SSAOPass.js'))
    && fs.existsSync(path.join(dst, 'build/three.module.js'))) return dst;
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(path.join(dst, 'examples'), { recursive: true });
  try { fs.symlinkSync(path.join(THREE_DIR, 'build'), path.join(dst, 'build'), 'dir'); }
  catch { fs.cpSync(path.join(THREE_DIR, 'build'), path.join(dst, 'build'), { recursive: true }); }
  fs.cpSync(path.join(THREE_DIR, 'examples/jsm'), addons, { recursive: true });
  if (THREE187) for (const f of ['postprocessing/SSAOPass.js', 'postprocessing/TAARenderPass.js',
    'shaders/SSAOShader.js']) {
    const from = path.join(THREE187, f);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(addons, f));
  }
  return dst;
})();
const br11 = b => zlib.brotliCompressSync(b, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: b.length },
}).length;

fs.mkdirSync(SHOTS, { recursive: true });
writeFixtures(FX);

// ---- download size (brotli q11, minified + tree-shaken three.js) ----
function threeBundle(entry, out) {
  if (!ESBUILD) return null;
  const r = spawnSync(ESBUILD, [entry, '--bundle', '--minify', '--format=esm', '--platform=browser',
    '--outfile=' + out], { encoding: 'utf8', cwd: TMP });
  if (r.status !== 0) throw new Error('esbuild: ' + (r.stderr || r.error));
  return fs.readFileSync(out);
}
function measureDownloads() {
  const repoJs = b => br11(fs.readFileSync(path.join(REPO, b)));
  const cMinJs = repoJs('js/web/index.js');
  // The variants index.js picks by itself; variants-browser-test proves they draw
  // the same pixels as the full build.
  const cCore = repoJs('js/web/dist/cherry3d-core.wasm'), cGltf = repoJs('js/web/dist/cherry3d-gltf.wasm');
  const cLoad = repoJs('js/web/dist/load.js'), cWorkers = repoJs('js/web/dist/workers.js');
  const srcDir = path.join(TMP, 'scoreboard-bundles'); fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'min.js'), `import * as THREE from '${path.join(THREE_DIR, 'build/three.module.js')}';
const r = new THREE.WebGLRenderer({antialias:false});
const s = new THREE.Scene(), c = new THREE.PerspectiveCamera(50,1,0.1,100);
s.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({color:0xff8833})));
r.render(s,c);`);
  fs.writeFileSync(path.join(srcDir, 'gltf.js'), `import * as THREE from '${path.join(THREE_DIR, 'build/three.module.js')}';
import {GLTFLoader} from '${path.join(ADDONS, 'loaders/GLTFLoader.js')}';
import {DRACOLoader} from '${path.join(ADDONS, 'loaders/DRACOLoader.js')}';
import {KTX2Loader} from '${path.join(ADDONS, 'loaders/KTX2Loader.js')}';
const r = new THREE.WebGLRenderer({antialias:false});
const l = new GLTFLoader().setDRACOLoader(new DRACOLoader()).setKTX2Loader(new KTX2Loader().detectSupport(r));
l.load('a.glb', g => r.render(g.scene, new THREE.PerspectiveCamera()));`);
  const tMin = threeBundle(path.join(srcDir, 'min.js'), path.join(srcDir, 'min.out.js'));
  const tGltf = threeBundle(path.join(srcDir, 'gltf.js'), path.join(srcDir, 'gltf.out.js'));
  const row = (id, cherryBytes, threeBytes, detail) => ({
    id, label: id === 'download_min' ? 'descarga mínima' : 'descarga con glTF',
    metric: id === 'download_min' ? 'descarga mínima (JS+wasm brotli q11)' : 'descarga glTF (JS+wasm+loaders brotli q11)',
    unit: 'bytes brotli', conditions: 'página mínima / página glTF, three.js r188 tree-shaken y minificado con esbuild',
    cherry: { median: cherryBytes, interval: [cherryBytes, cherryBytes], detail },
    three: { median: threeBytes, interval: [threeBytes, threeBytes], detail: 'three.module.js bundle' },
    ratio: +(threeBytes / cherryBytes).toFixed(3),
    cause: id === 'download_min' ? 'wasm de runtime completo frente al bundle ES mínimo de r188'
      : 'wasm + loaders/workers frente al bundle glTF de r188',
    fixFile: id === 'download_min' ? 'examples/web-runtime/main.blood, js/web/build.sh'
      : 'js/web/load.js, examples/web-runtime/codec.blood',
    verdict: threeBytes / cherryBytes >= 1.05 ? 'gana' : threeBytes / cherryBytes <= 0.95 ? 'pierde' : 'empata',
  });
  return [
    row('download_min', cMinJs + cCore, tMin ? br11(tMin) : 0,
      { 'index.js': cMinJs, 'cherry3d-core.wasm': cCore }),
    row('download_gltf', cMinJs + cGltf + cLoad + cWorkers, tGltf ? br11(tGltf) : 0,
      { 'index.js': cMinJs, 'cherry3d-gltf.wasm': cGltf, 'load.js': cLoad, 'workers.js': cWorkers }),
  ];
}

// ---- case catalog ----
const CASES = [
  { id: 'download_min', label: 'tamaño de descarga mínima', kind: 'static' },
  { id: 'download_gltf', label: 'tamaño de descarga con glTF', kind: 'static' },
  { id: 'first_frame', label: 'tiempo hasta primer frame (GLB+HDR)', kind: 'first', animated: false,
    cause: 'carga GLB+HDR y compilación de shaders en el arranque', fixFile: 'js/web/load.js, examples/web-runtime/gltf_load.blood' },
  { id: 'meshes_1', label: '1 malla', kind: 'frame', animated: false },
  { id: 'meshes_400', label: '400 mallas distintas', kind: 'frame', animated: false },
  { id: 'meshes_10000', label: '10 000 mallas distintas', kind: 'frame', animated: false, heavy: true,
    cause: 'coste por draw call / plan de lote en el mesh store', fixFile: 'examples/web-runtime/store_frame.blood' },
  { id: 'instanced', label: '4 000 instanciadas', kind: 'frame', animated: false },
  { id: 'moving_10000', label: '10 000 mallas moviéndose', kind: 'frame', animated: true, heavy: true,
    cause: 'actualización de 10 000 matrices por frame en Blood', fixFile: 'examples/web-runtime/crowd.blood, store.blood' },
  { id: 'materials_many', label: '64 materiales distintos', kind: 'frame', animated: false,
    cause: 'MAX_MATERIALS=32 en el estado del runtime web', fixFile: 'examples/web-runtime/abi.blood, js/web/api.js' },
  { id: 'transparent', label: '400 transparentes ordenadas', kind: 'frame', animated: false,
    cause: 'orden de mezcla y profundidad de lotes transparentes; three BatchedMesh con sortObjects', fixFile: 'examples/web-runtime/store_frame.blood' },
  { id: 'transparent_4000', label: '4 000 transparentes ordenadas', kind: 'frame', animated: false, heavy: true,
    cause: 'orden de mezcla y profundidad de lotes transparentes; three BatchedMesh con sortObjects', fixFile: 'examples/web-runtime/store_frame.blood' },
  { id: 'transparent_cam', label: '400 transparentes con cámara en movimiento', kind: 'frame', animated: true,
    cause: 'orden de mezcla y profundidad de lotes transparentes al moverse la cámara', fixFile: 'examples/web-runtime/store_frame.blood' },
  { id: 'transparent_4000_cam', label: '4 000 transparentes con cámara en movimiento', kind: 'frame', animated: true, heavy: true,
    cause: 'orden de mezcla y profundidad de lotes transparentes al moverse la cámara', fixFile: 'examples/web-runtime/store_frame.blood' },
  { id: 'skinning_1', label: 'skinning 1 personaje', kind: 'frame', animated: true,
    cause: 'coste del vertex shader de paletas de huesos', fixFile: 'pkg/cherry3d/host.web/gl/pbr.blood' },
  { id: 'skinning_50', label: 'skinning 50 personajes (poses distintas)', kind: 'frame', animated: true, heavy: true,
    cause: 'crowd_gltf replica draws compartiendo un esqueleto/paleta', fixFile: 'examples/web-runtime/crowd.blood, gltf_anim.blood' },
  { id: 'skinning_200', label: 'skinning 200 personajes (poses distintas)', kind: 'frame', animated: true, heavy: true,
    cause: 'crowd_gltf replica draws compartiendo un esqueleto/paleta', fixFile: 'examples/web-runtime/crowd.blood, gltf_anim.blood' },
  { id: 'skinning_synced_50', label: 'multitud sincronizada 50 personajes (mismo esqueleto)', kind: 'frame', animated: true, heavy: true,
    cause: 'comparación aparte con un solo esqueleto compartido en ambos motores', fixFile: 'examples/web-runtime/crowd.blood' },
  { id: 'skinning_synced_200', label: 'multitud sincronizada 200 personajes (mismo esqueleto)', kind: 'frame', animated: true, heavy: true,
    cause: 'comparación aparte con un solo esqueleto compartido en ambos motores', fixFile: 'examples/web-runtime/crowd.blood' },
  { id: 'skinning_60_50', label: 'skinning 50 personajes (esqueleto 60 huesos, 5000 tri)', kind: 'frame', animated: true, heavy: true,
    cause: 'paletas por instancia con esqueleto real de 60 huesos', fixFile: 'examples/web-runtime/skin_inst.blood' },
  { id: 'skinning_60_200', label: 'skinning 200 personajes (esqueleto 60 huesos, 5000 tri)', kind: 'frame', animated: true, heavy: true,
    cause: 'paletas por instancia con esqueleto real de 60 huesos', fixFile: 'examples/web-runtime/skin_inst.blood' },
  { id: 'morph', label: 'morph targets', kind: 'frame', animated: true,
    cause: 'evaluación de pesos morph en el vertex shader', fixFile: 'pkg/cherry3d/host.web/gl/pbr.blood' },
  { id: 'shadows', label: 'sombras (1 cascada / 1 shadow map 1024)', kind: 'frame', animated: false,
    cause: 'filtro PCF de 9 taps frente al PCF hardware de r188', fixFile: 'pkg/cherry3d/host.web/gl/lights.blood' },
  { id: 'shadows_moving', label: 'sombras con luz en movimiento (1 cascada / redibujo por frame)', kind: 'frame', animated: false,
    cause: 'redibujo del shadow map cada frame con la luz moviéndose; filtro PCF', fixFile: 'pkg/cherry3d/host.web/gl/lights.blood' },
  { id: 'lights_1', label: '1 luz puntual', kind: 'frame', animated: false,
    cause: 'modelo de atenuación/fórmula de luz frente a PointLight de r188', fixFile: 'pkg/cherry3d/host.web/gl/instanced.blood' },
  { id: 'lights_64', label: '64 luces puntuales', kind: 'frame', animated: false,
    cause: 'bucle de luces por fragmento y coste de uniforms', fixFile: 'pkg/cherry3d/host.web/gl/instanced.blood' },
  { id: 'lights_256', label: '256 luces puntuales', kind: 'frame', animated: false, heavy: true,
    cause: 'bucle de 256 luces por fragmento; r188 no compila forward WebGL2', fixFile: 'pkg/cherry3d/host.web/gl/instanced.blood' },
  { id: 'post_hdr_neutral', label: 'post HDR + tonemap neutral + sRGB', kind: 'post', effect: 'base',
    parity: true, cause: 'cadena HDR base (target HalfFloat + output)', fixFile: 'examples/web-runtime/post.blood' },
  { id: 'post_fxaa', label: 'post FXAA 3.11', kind: 'post', effect: 'fxaa', parity: true,
    cause: 'FXAA 3.11: 9 taps + búsqueda de borde + subpíxel', fixFile: 'examples/web-runtime/post.blood' },
  { id: 'post_bloom', label: 'post bloom (calidad vs gaussiana)', kind: 'post', effect: 'bloom', quality: true,
    cause: 'pirámide bloom y lecturas por nivel', fixFile: 'examples/web-runtime/post.blood' },
  { id: 'post_ao', label: 'post AO (calidad vs 128 rayos)', kind: 'post', effect: 'ao', quality: true,
    cause: 'SSAO/GTAO 8x6 taps full-res + apply 9 taps', fixFile: 'examples/web-runtime/post.blood' },
  { id: 'post_dof', label: 'post DoF (calidad vs disco radio 8)', kind: 'post', effect: 'dof', quality: true,
    cause: 'gather de disco 9x9 en media resolución', fixFile: 'examples/web-runtime/post.blood' },
  { id: 'post_taa_static', label: 'post TAA estático 32 frames', kind: 'post', effect: 'taa', quality: true,
    cause: 'jitter, ponderación e historial TAA', fixFile: 'examples/web-runtime/post.blood' },
  { id: 'lines', label: '400 líneas de 6 px', kind: 'frame', animated: false,
    cause: 'ancho de línea y antialiasing frente a Line2 de r188', fixFile: 'pkg/cherry3d/host.web/gl/prim.blood' },
  { id: 'points', label: '1 000 puntos', kind: 'frame', animated: false },
  { id: 'sprites', label: '600 sprites', kind: 'frame', animated: false },
  { id: 'text', label: 'texto SDF', kind: 'frame', animated: false },
  { id: 'picking', label: 'picking / raycast malla grande', kind: 'frame', animated: false },
  { id: 'picking_10000', label: 'picking / raycast 10 000 mallas', kind: 'frame', animated: false, heavy: true,
    cause: 'raycast por frame en ambos motores sobre la misma escena', fixFile: 'examples/web-runtime/store_pick.blood' },
  { id: 'dyn_geometry', label: 'actualización de geometría dinámica', kind: 'frame', animated: true },
  { id: 'textures_large', label: 'textura 2048²', kind: 'frame', animated: false,
    cause: 'muestreo de textura grande en el fragment shader PBR', fixFile: 'pkg/cherry3d/host.web/gl/pbr.blood' },
  { id: 'resize', label: 'redimensionado', kind: 'frame', animated: true },
  { id: 'leaks', label: 'crear/destruir recursos (20×/frame)', kind: 'frame', animated: false,
    cause: 'api.js no libera ranuras de geometría/material (topes fijos 32/32)', fixFile: 'js/web/api.js, examples/web-runtime/abi.blood' },
  { id: 'pbr_accuracy', label: 'exactitud PBR (DamagedHelmet+HDR)', kind: 'frame', animated: false,
    cause: 'diferencias de BRDF / IBL / tono frente a r188', fixFile: 'pkg/cherry3d/host.web/gl/pbr.blood' },
];
const BACKENDS = ['webgl2', 'webgpu'];
const wanted = ONLY ? ONLY.split(',').map(s => s.trim()) : null;
const select = c => !wanted || wanted.includes(c.id)
  || (!CASES.some(x => wanted.includes(x.id)) && wanted.some(w => c.id.startsWith(w)));

function neutralPbrReference() {
  const fx = EXACT_SCENE_FIXTURE;
  return { source: 'bench/browser/exact-scene-fixture.js (Q16.16 CPU reference)',
    width: fx.width, height: fx.height, ...compareSceneBytes(fx.expected, sceneBytesJs(fx)) };
}
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<script>window.__err=[];addEventListener('error',e=>__err.push(String(e.message||e.error)));
addEventListener('unhandledrejection',e=>__err.push(String(e.reason)));</script>
<script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/webgpu":"/three/build/three.webgpu.js","three/tsl":"/three/build/three.tsl.js","three/addons/":"/three/examples/jsm/"}}</script>
</head><body><script type="module" src="/harness/scoreboard-harness.js"></script></body></html>`;

const percentile = (a, p) => { const s = a.slice().sort((x, y) => x - y);
  return +s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)].toFixed(3); };
const interval = a => a.length < 2 ? [a[0], a[0]] : [percentile(a, 0.25), percentile(a, 0.75)];
const summarize = (a, digits = 3) => !a.length ? { median: null, interval: [null, null], samples: [] }
  : { median: +stats(a).median.toFixed(digits), interval: interval(a).map(v => +Number(v).toFixed(digits)),
    samples: a.map(v => +v.toFixed(digits)) };
function verdictOf(c, t, unsupported, ci, ti) {
  if (unsupported) return 'no soportado';
  if (c == null || t == null) return 'no válida';
  if (ci && ti && ci[0] <= ti[1] && ti[0] <= ci[1]) return 'empata';
  const r = t / c;
  return r >= 1.05 ? 'gana' : r <= 0.95 ? 'pierde' : 'empata';
}
const med = xs => { const s = xs.slice().sort((a, b) => a - b); return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2; };

function postQualityVerdict(c, t, ce, te, ci, ti) {
  if (c == null || t == null || ce == null || te == null) return 'no comparable';
  let speed;
  if (ci && ti && ci[0] <= ti[1] && ti[0] <= ci[1]) speed = 'tie';
  else {
    const r = t / c;
    speed = r >= 1.05 ? 'cherry' : r <= 0.95 ? 'three' : 'tie';
  }
  if (speed === 'cherry') return ce <= te * 1.05 ? 'gana' : 'no comparable';
  if (speed === 'three') return te <= ce * 1.05 ? 'pierde' : 'no comparable';
  const hi = Math.max(ce, te), lo = Math.min(ce, te);
  if (lo <= 0 ? hi <= 0 : hi <= lo * 1.05) return 'empata';
  return 'no comparable';
}
const AO_REF = path.join(FX, 'post-ao-ref-1080.bin');
function ensureAoRef() {
  if (fs.existsSync(AO_REF)) return;
  const model = path.resolve(REPO, 'films/showcase/assets/DamagedHelmet.glb');
  const d = 4.5, yaw = 0.6, pitch = 0.5, cp = Math.cos(pitch);
  const eye = [d * cp * Math.sin(yaw), d * Math.sin(pitch), d * cp * Math.cos(yaw)];
  const sc = buildPostScene(model);
  const r = traceAO(sc, eye, [0, 0, 0], 0.9, 0.5, 4000, W, H, 0.25, 128, 4);
  const head = Buffer.alloc(16);
  head.writeUInt32LE(r.gw, 0); head.writeUInt32LE(r.gh, 4);
  head.writeUInt32LE(r.step, 8); head.writeUInt32LE(r.ao.length, 12);
  fs.writeFileSync(AO_REF, Buffer.concat([head,
    Buffer.from(r.ao.buffer, r.ao.byteOffset, r.ao.byteLength),
    Buffer.from(r.mask.buffer, r.mask.byteOffset, r.mask.byteLength)]));
  console.error(`scoreboard: AO ref ${r.gw}x${r.gh} step=${r.step} (128 rays) -> ${AO_REF}`);
}

async function main() {
  const downloads = measureDownloads();
  const selected = CASES.filter(select);
  const cases = [];
  if (selected.some(c => c.id === 'post_ao')) ensureAoRef();
  const openSession = async () => {
    const sess = await launch({ '/repo': REPO, '/three': MERGED_THREE, '/fx': FX,
      '/harness': path.join(REPO, 'js/web/test') },
    { pages: { '/score.html': PAGE }, flags: ['--js-flags=--expose-gc --enable-precise-memory-info'] });
    await sess.goto('/score.html', 'window.scoreReady === true');
    return sess;
  };
  let s = await openSession();
  const env = await s.evalJS('window.scoreEnvironment()');
  const SPEC = {
    gltf: '/fx/heavy.glb', skinGltf: '/fx/skin.glb', skinHeavyGltf: '/fx/skin60.glb', morphGltf: '/fx/morph.glb',
    bigtexGltf: '/fx/bigtex.glb',
    env: '/repo/films/showcase/assets/studio_small_09_1k.hdr',
    pbrGltf: '/repo/films/showcase/assets/DamagedHelmet.glb',
  };
  console.error(`scoreboard: three r${env.threeVersion}, ${W}x${H}, ${selected.length} cases, loads=${LOADS}, frames=${FRAMES}`);
  try {
    for (const dl of downloads) cases.push(dl);
    for (const c of selected.filter(x => x.kind === 'frame' || x.kind === 'post')) for (const backend of BACKENDS) {
      // Chrome's GPU process keeps memory/contexts of navigated-away pages
      // until the browser exits; a 1920x1080 WebGL2 or WebGPU case plus its
      // five loads can drop the WebGPU instance of the next case. Restart
      // cleanly for every backend case so rows are independent.
      await s.close(); s = await openSession();
      const id = c.id + '@' + (backend === 'webgl2' ? 'gl2' : 'wgpu');
      const isPost = c.kind === 'post';
      const spec = { id: c.id, backend, ...SPEC,
        ...(c.id === 'pbr_accuracy' || isPost ? { gltf: SPEC.pbrGltf } : {}),
        ...(c.id === 'post_ao' ? { aoRef: '/fx/post-ao-ref-1080.bin' } : {}) };
      const frames = c.heavy ? Math.min(32, FRAMES) : FRAMES;
      const cherry = [], three = [], cherryCpu = [], threeCpu = [], cherryGpu = [], threeGpu = [];
      const cherryFull = [], threeFull = [], cherryBase = [], threeBase = [], cherryIncr = [], threeIncr = [];
      const cherryStab = [], threeStab = [], cherryGarb = [], threeGarb = [], cherryJam = [], threeJam = [];
      const cycle = { cherry: [], three: [] }, mem = { cherry: null, three: null };
      let validation = null, quality = null, unsupported = null, setupError = null, info = null,
        bestV = 'default', variants = null, setupDone = false;
      for (let load = 0; load < LOADS; load++) {
        const order = load % 2 === 0 ? ['cherry', 'three'] : ['three', 'cherry'];
        try {
          // Fresh document per load: Chrome caps live WebGL contexts per page.
          await s.evalJS('window.scoreDispose && window.scoreDispose()').catch(() => {});
          await s.goto('/score.html', 'window.scoreReady === true');
          await new Promise(r => setTimeout(r, 60));
          if (load === 0 && !setupDone && !isPost) {
            await s.evalJS(`window.scoreSetup(${JSON.stringify({ ...spec, allVariants: true })})`);
            variants = await s.evalJS('window.score.variants');
            if (variants.length > 1) {
              const scores = {};
              for (const v of variants) {
                // One warm-up pass per variant before timing: the first variant
                // would otherwise pay for shader compilation/pipeline warm-up.
                await s.evalJS(`window.scoreMeasure('three:${v}', 8, {stability:false,garbage:false,gpu:false})`);
                const xs = [];
                for (let k = 0; k < 2; k++)
                  xs.push((await s.evalJS(`window.scoreMeasure('three:${v}', ${frames}, {stability:false,garbage:false,gpu:false})`)).wallMs);
                scores[v] = +med(xs).toFixed(3);
              }
              bestV = Object.entries(scores).sort((a, b) => a[1] - b[1])[0][0];
              variants = scores;
              // Rebuild with only the winning variant to release extra contexts.
              await s.evalJS('window.scoreDispose && window.scoreDispose()').catch(() => {});
              await s.goto('/score.html', 'window.scoreReady === true');
            }
          }
          await s.evalJS(`window.scoreSetup(${JSON.stringify({ ...spec, variant: bestV })})`);
          const threeWhich = 'three:' + bestV;
          setupDone = true;
          const setupState = await s.evalJS(`({cherry: window.score.engines.cherry?.unsupported || null, three: window.score.engines[${JSON.stringify(threeWhich)}]?.unsupported || null})`);
          unsupported = setupState.cherry ? 'cherry: ' + setupState.cherry
            : setupState.three ? 'three: ' + setupState.three : null;
          const primOf = r => r.gpuMs != null ? r.gpuMs
            : (backend === 'webgpu' ? r.cpuMs : r.wallMs);
          for (const which of order) {
            if (which === 'cherry' && setupState.cherry) continue;
            if (which === 'three' && setupState.three) continue;
            const w = which === 'cherry' ? 'cherry' : threeWhich;
            if (isPost) {
              const r = await s.evalJS(`window.scorePostMeasure(${JSON.stringify(w)}, ${JSON.stringify(c.effect)}, ${frames}, {reverse: ${load % 2 === 1}})`);
              if (!r) continue;
              const eff = r.effect, base = r.base;
              const fullP = primOf(eff), baseP = base ? primOf(base) : null;
              if (which === 'cherry') {
                cherry.push(eff.wallMs); cherryCpu.push(eff.cpuMs);
                if (eff.gpuMs != null) cherryGpu.push(eff.gpuMs);
                cherryFull.push(fullP); if (baseP != null) cherryBase.push(baseP);
                cherryIncr.push(baseP != null ? fullP - baseP : fullP);
                info = { ...info, cherry: eff.info };
              } else {
                three.push(eff.wallMs); threeCpu.push(eff.cpuMs);
                if (eff.gpuMs != null) threeGpu.push(eff.gpuMs);
                threeFull.push(fullP); if (baseP != null) threeBase.push(baseP);
                threeIncr.push(baseP != null ? fullP - baseP : fullP);
                info = { ...info, three: eff.info };
              }
              continue;
            }
            const r = await s.evalJS(`window.scoreMeasure(${JSON.stringify(w)}, ${frames})`);
            if (!r) continue;
            if (which === 'cherry') {
              cherry.push(r.wallMs); cherryCpu.push(r.cpuMs);
              if (r.gpuMs != null) cherryGpu.push(r.gpuMs);
              if (r.stability) cherryStab.push(r.stability);
              if (r.garbageBytesPerFrame != null) cherryGarb.push(r.garbageBytesPerFrame);
              cherryJam.push(r.jsHeapBytes || 0); info = { ...info, cherry: r.info };
            } else {
              three.push(r.wallMs); threeCpu.push(r.cpuMs);
              if (r.gpuMs != null) threeGpu.push(r.gpuMs);
              if (r.stability) threeStab.push(r.stability);
              if (r.garbageBytesPerFrame != null) threeGarb.push(r.garbageBytesPerFrame);
              threeJam.push(r.jsHeapBytes || 0); info = { ...info, three: r.info };
            }
          }
          if (load === 0 && !unsupported) {
            if (isPost) {
              if (c.quality) {
                const pv = await s.evalJS(`window.scorePostValidate(${JSON.stringify(threeWhich)}, ${JSON.stringify(c.id)}, ${JSON.stringify(spec)})`);
                validation = pv.validation; quality = pv.quality;
              } else {
                await s.evalJS(`window.scorePostSetMode('cherry', ${JSON.stringify(c.effect)})`);
                await s.evalJS(`window.scorePostSetMode(${JSON.stringify(threeWhich)}, ${JSON.stringify(c.effect)})`);
                validation = await s.evalJS(`window.scoreValidate(${JSON.stringify(threeWhich)}, false)`);
              }
              await s.evalJS(`window.scorePostSetMode('cherry', ${JSON.stringify(c.effect)})`);
              await s.evalJS(`window.scorePostSetMode(${JSON.stringify(threeWhich)}, ${JSON.stringify(c.effect)})`);
            } else validation = await s.evalJS(`window.scoreValidate(${JSON.stringify(threeWhich)}, ${!!c.animated})`);
            for (const [engine, w] of [['cherry', 'cherry'], ['three', threeWhich]]) {
              const b64 = await s.evalJS(`window.scoreFramePng(${JSON.stringify(w)}, 0)`);
              fs.writeFileSync(path.join(SHOTS, `${id}-${engine}.png`), Buffer.from(b64, 'base64'));
            }
          }
          if (c.id === 'leaks' && !unsupported) {
            for (const w of order) {
              const r = await s.evalJS(`window.scoreResourceCycle(${JSON.stringify(w)}, ${JSON.stringify(backend)}, 5)`);
              cycle[w].push(r);
            }
          }
          if (load === 0 && c.id === 'textures_large' && !unsupported) {
            mem.cherry = await s.evalJS(`window.scoreMemory('cherry')`);
            mem.three = await s.evalJS(`window.scoreMemory('three')`);
          }
        } catch (e) {
          setupError = setupError || ('error: ' + String(e.message || e).slice(0, 180)
            + (s.errors.length ? ' | console: ' + s.errors.slice(-2).join(' / ').slice(0, 160) : ''));
          s.errors.length = 0;
        }
      }
      // WebGPU: exclude queue/vsync fence from the primary frame cost; use
      // max(CPU submission, GPU timestamp-query) instead.
      const pickPrimary = backend === 'webgpu'
        ? (wall, cpu, gpu) => (gpu != null ? Math.max(cpu, gpu) : cpu)
        : (wall, cpu, gpu) => wall;
      const cPrim = cherry.map((v, k) => pickPrimary(v, cherryCpu[k] ?? v, cherryGpu[k]));
      const tPrim = three.map((v, k) => pickPrimary(v, threeCpu[k] ?? v, threeGpu[k]));
      const cs = summarize(isPost ? cherryIncr : cPrim);
      const ts = summarize(isPost ? threeIncr : tPrim);
      const fullCs = isPost ? summarize(cherryFull) : null;
      const fullTs = isPost ? summarize(threeFull) : null;
      const baseCs = isPost && cherryBase.length ? summarize(cherryBase) : null;
      const baseTs = isPost && threeBase.length ? summarize(threeBase) : null;
      let v = isPost && c.quality
        ? postQualityVerdict(cs.median, ts.median, quality?.cherry?.error, quality?.three?.error, cs.interval, ts.interval)
        : verdictOf(cs.median, ts.median, unsupported || setupError, cs.interval, ts.interval);
      const invalidReasons = [];
      if (setupError) { v = 'no válida'; invalidReasons.push(setupError); }
      if (v !== 'no soportado' && !setupError) {
        if (!validation || !validation.valid)
          invalidReasons.push(...(validation?.problems || ['validación no disponible']));
        if (!cs.median || !ts.median) invalidReasons.push('medición incompleta');
        if (isPost && c.quality && !quality) invalidReasons.push('referencia de calidad no disponible');
        // Chrome's performance.now() is quantised to 0.1 ms; amortised over
        // `frames` frames, a median below 8x that resolution is not reliable.
        const res = 0.1 / frames;
        if (cs.median < 8 * res || ts.median < 8 * res)
          invalidReasons.push(`mediana bajo resolución del temporizador (${res.toFixed(4)} ms/frame amortizado)`);
        if (invalidReasons.length) v = 'no válida';
      }
      const avgStab = arr => !arr.length ? null : {
        p95: summarize(arr.map(x => x.p95)).median, p99: summarize(arr.map(x => x.p99)).median,
        droppedFrames: summarize(arr.map(x => x.dropped)).median,
      };
      const row = {
        id, label: c.label + ' · ' + (backend === 'webgl2' ? 'WebGL2' : 'WebGPU'),
        metric: isPost ? 'ms/frame incremental' : 'ms/frame', unit: 'ms',
        primary: isPost
          ? 'incremental sobre post_hdr_neutral; ' + (backend === 'webgpu' ? 'max(CPU, GPU timestamp-query)' : 'wall (1 sync GPU/batch)')
          : (backend === 'webgpu' ? 'max(CPU, GPU timestamp-query)' : 'wall (1 sync GPU/batch)'),
        conditions: `${c.label}; ${W}x${H}; ${LOADS} cargas alternas × ${frames} frames; ${backend}; three variante=${bestV}`,
        threeVariant: bestV, threeVariants: variants,
        cherry: { median: cs.median, interval: cs.interval, samples: cs.samples,
          fullMs: fullCs?.median ?? null, fullInterval: fullCs?.interval ?? null,
          baseMs: baseCs?.median ?? null,
          wallMs: summarize(cherry).median, cpuMs: summarize(cherryCpu).median,
          gpuMs: cherryGpu.length ? summarize(cherryGpu).median : null,
          stability: avgStab(cherryStab),
          garbageBytesPerFrame: cherryGarb.length ? summarize(cherryGarb).median : null,
          jsHeapBytes: cherryJam.length ? Math.max(...cherryJam) : null,
          gpuAllocBytes: mem.cherry?.gpuAllocBytes ?? null, info },
        three: { median: ts.median, interval: ts.interval, samples: ts.samples,
          fullMs: fullTs?.median ?? null, fullInterval: fullTs?.interval ?? null,
          baseMs: baseTs?.median ?? null,
          wallMs: summarize(three).median, cpuMs: summarize(threeCpu).median,
          gpuMs: threeGpu.length ? summarize(threeGpu).median : null,
          stability: avgStab(threeStab),
          garbageBytesPerFrame: threeGarb.length ? summarize(threeGarb).median : null,
          jsHeapBytes: threeJam.length ? Math.max(...threeJam) : null,
          gpuAllocBytes: mem.three?.gpuAllocBytes ?? null, info: info?.three ?? null },
        ratio: cs.median && ts.median ? +(ts.median / cs.median).toFixed(3) : null,
        verdict: v, unsupported: setupError ? null : unsupported, setupError, validation,
        invalidReasons: invalidReasons.length ? invalidReasons : null,
        quality: quality || null,
        errorMetric: quality?.metric || (isPost && c.parity ? 'MAE entre motores' : null),
        resourceCycle: c.id === 'leaks' ? {
          cherry: summarize(cycle.cherry.map(x => x.msPerCycle)),
          three: summarize(cycle.three.map(x => x.msPerCycle)),
          cherryHeapGrowth: summarize(cycle.cherry.map(x => x.heapGrowthBytes)),
          threeHeapGrowth: summarize(cycle.three.map(x => x.heapGrowthBytes)),
        } : null,
        cause: c.cause || null, fixFile: c.fixFile || null,
      };
      cases.push(row);
      const errTxt = quality ? `${quality.cherry.error}/${quality.three.error}`
        : (validation ? validation.mae : '—');
      console.error(`  ${id.padEnd(28)} c=${String(cs.median).padStart(7)} t=${String(ts.median).padStart(7)} `
        + `ratio=${String(row.ratio).padStart(6)} ${v.padEnd(12)} var=${bestV} `
        + `err=${errTxt}${invalidReasons.length ? ' :: ' + invalidReasons[0].slice(0, 100) : ''}${unsupported ? ' :: ' + unsupported.slice(0, 100) : ''}`);
    }
    // Time to first frame from a fresh build per engine, alternating.
    for (const c of selected.filter(x => x.kind === 'first')) for (const backend of BACKENDS) {
      const spec = { id: c.id, backend, ...SPEC };
      const ms = { cherry: [], three: [] }, px = {};
      for (let load = 0; load < LOADS; load++) {
        if (load % 3 === 0) { await s.close(); s = await openSession(); }
        for (const which of load % 2 === 0 ? ['cherry', 'three'] : ['three', 'cherry']) {
          // Fresh document per measurement: one engine, one canvas, one context.
          await s.goto('/score.html', 'window.scoreReady === true');
          const capture = load === 0;
          const r = await s.evalJS(`window.scoreFirstFrame(${JSON.stringify(backend)}, ${JSON.stringify(spec)}, ${JSON.stringify(which)}, ${capture})`);
          if (r?.ms != null) {
            ms[which].push(r.ms);
            if (capture && r.pixels) px[which] = Buffer.from(r.pixels, 'base64');
          }
        }
      }
      const a = summarize(ms.cherry, 1), b = summarize(ms.three, 1);
      const ratio = a.median && b.median ? +(b.median / a.median).toFixed(3) : null;
      let validation = null, invalidReasons = null;
      if (px.cherry && px.three) {
        const cmp = comparePixels(px.cherry, px.three);
        const stats = px => {
          const n = px.length / 4, bg = [px[0], px[1], px[2]];
          let nonBg = 0; const colors = new Set();
          for (let i = 0; i < px.length; i += 4) {
            if (Math.max(Math.abs(px[i] - bg[0]), Math.abs(px[i + 1] - bg[1]),
              Math.abs(px[i + 2] - bg[2])) > 6) nonBg++;
            colors.add(((px[i] >> 3) << 10) | ((px[i + 1] >> 3) << 5) | (px[i + 2] >> 3));
          }
          return { nonBg, nonBgPct: +(100 * nonBg / Math.max(1, n)).toFixed(3), colors: colors.size };
        };
        const sc = stats(px.cherry), st = stats(px.three);
        validation = { mae: cmp.mean_abs_channel_diff, max: cmp.max_channel_diff,
          exactRatio: cmp.exact_ratio, sameImage: cmp.mean_abs_channel_diff <= 2,
          cherry: sc, three: st };
        const reasons = [];
        if (!validation.sameImage) reasons.push(`MAE=${validation.mae} > 2 entre motores`);
        if (sc.nonBg < 300 || st.nonBg < 300)
          reasons.push(`píxeles no fondo c=${sc.nonBg} t=${st.nonBg} (mín 300)`);
        if (sc.colors < 2 || st.colors < 2)
          reasons.push(`pocos colores c=${sc.colors} t=${st.colors}`);
        validation.valid = reasons.length === 0;
        if (reasons.length) invalidReasons = reasons;
      } else {
        invalidReasons = ['no se pudo capturar el frame final de ambos motores'];
      }
      const verdict = invalidReasons ? 'no válida'
        : verdictOf(a.median, b.median, null, a.interval, b.interval);
      cases.push({ id: c.id + '@' + (backend === 'webgl2' ? 'gl2' : 'wgpu'),
        label: c.label + ' · ' + (backend === 'webgl2' ? 'WebGL2' : 'WebGPU'),
        metric: 'ms hasta primer frame', unit: 'ms', primary: 'mount → 1 frame sync',
        conditions: `${c.label}; ${LOADS} cargas alternas; ${W}x${H}; ${backend}; un motor y documento nuevos por medición`,
        cherry: { ...a, wallMs: a.median }, three: { ...b, wallMs: b.median },
        ratio, verdict, validation, invalidReasons,
        cause: c.cause, fixFile: c.fixFile });
    }
  } finally { await s.close(); }
  const cpuModel = (() => { try {
    return fs.readFileSync('/proc/cpuinfo', 'utf8').match(/^model name\s*:\s*(.+)$/m)?.[1] || '';
  } catch { return ''; } })();
  const chromeVersion = (() => { try {
    return spawnSync('google-chrome-stable', ['--version'], { encoding: 'utf8' }).stdout.trim();
  } catch { return ''; } })();
  const report = {
    schema: 2, generated: new Date().toISOString(), repo: REPO, threeVersion: env.threeVersion,
    environment: { ...env, cpuModel, chromeVersion, width: W, height: H, loads: LOADS, frames: FRAMES },
    methodology: {
      ratio: 'three/cherry (>1 gana cherry3d)', tie: 'intervalos p25–p75 solapados o |ratio-1| < 5 %',
      primary: 'WebGL2: wall ms/frame con 1 sync GPU/batch; WebGPU: max(CPU, GPU timestamp-query) sin espera de cola',
      cpu: 'performance.now() alrededor de N frames sin sync interno',
      gpu: 'EXT_disjoint_timer_query_webgl2 / WebGPU timestamp-query',
      validity: 'no válida si falla MAE<=2 (filas de paridad), píxeles no fondo, colores, animación, draws/triángulos iguales, trabajo distinto (esqueletos/rayos/instancias), picking distinto, getError/consola o resolución del temporizador',
      unsupported: 'lo que un motor no soporta se publica como no soportado, no como victoria del otro',
      postQuality: 'filas por efecto a 1920x1080: ms incremental sobre post_hdr_neutral medido en el mismo lote y fotograma completo; error frente a la misma referencia independiente (AO 128 rayos, halo gaussiano, disco radio 8, SSAA 8x8); gana el más rápido solo con error igual o menor (5 %)',
    },
    neutralPbrReference: neutralPbrReference(), cases,
  };
  if (flag('--merge')) {
    const prevFile = path.join(REPO, 'docs/scoreboard.json');
    if (fs.existsSync(prevFile)) {
      const prev = JSON.parse(fs.readFileSync(prevFile, 'utf8'));
      let merged = prev.cases.slice();
      for (const c of cases) {
        const i = merged.findIndex(x => x.id === c.id);
        if (i >= 0) merged[i] = c; else merged.push(c);
      }
      if (cases.some(x => x.id.startsWith('post_'))) merged = merged.filter(x => !x.id.startsWith('post@'));
      report.cases = merged;
    }
  }
  const json = JSON.stringify(report, null, 2);
  fs.writeFileSync(path.join(REPO, 'docs/scoreboard.json'), json + '\n');
  fs.writeFileSync(path.join(REPO, 'docs/scoreboard.md'), renderMarkdown(report));
  if (JSON_OUT) console.log(json);
  else console.log(`scoreboard: ${cases.length} filas -> docs/scoreboard.md, docs/scoreboard.json (${(json.length / 1024).toFixed(1)} KiB); PNGs en ${SHOTS}`);
}

export function renderMarkdown(r) {
  const f = v => v == null ? '—' : (Math.abs(v) < 1 ? Number(v).toFixed(3)
    : Math.abs(v) < 10 ? Number(v).toFixed(2) : Number(v).toFixed(0));
  const out = [];
  out.push('# Marcador reproducible: cherry3d vs three.js r188');
  out.push('');
  out.push('Generado por `node js/web/test/scoreboard.mjs`. ' + r.generated + '.');
  out.push('');
  out.push(`Entorno: ${r.environment.chromeVersion}, ${r.environment.cpuModel}, three.js r${r.threeVersion}, `
    + `${W}×${H}, ${r.environment.loads} cargas, ${r.environment.frames} frames/muestra, ${r.environment.webglRenderer}, `
    + `timer WebGL2 ${r.environment.timerQuery ? 'sí' : 'no'}, WebGPU ${r.environment.webgpu ? (r.environment.webgpu.vendor + '/' + r.environment.webgpu.architecture + ', timestamp-query ' + (r.environment.webgpu.timestamp ? 'sí' : 'no')) : 'no'}, `
    + `memoria precisa ${r.environment.preciseMemory ? 'sí' : 'no'}, GC explícito ${r.environment.gc ? 'sí' : 'no'}.`);
  out.push('');
  out.push('Veredicto: `ratio = three / cherry` sobre la métrica primaria (menor es mejor), '
    + '> 1,05 gana cherry3d, < 0,95 pierde, **empata si los intervalos p25–p75 se solapan**. '
    + 'WebGL2 usa `wall` (1 sync GPU/batch); WebGPU usa `max(CPU, GPU timestamp-query)` sin espera de cola. '
    + 'Toda fila con escena no equivalente (MAE > 2, píxeles/colores/animación/draws/triángulos/getError) '
    + 'lleva veredicto **`no válida`**, nunca gana/pierde. En las filas de calidad de post el error se mide '
    + 'frente a la misma referencia independiente: gana el más rápido solo si su error es igual o menor '
    + '(margen 5 %); si es más rápido pero peor la fila es **`no comparable`**, nunca victoria. '
    + 'Capturas PNG por motor y escena en `$TMPDIR/scoreboard-shots/`.');
  out.push('');
  out.push('## Derrotas reales (escenas válidas)');
  out.push('');
  const losses = r.cases.filter(c => c.verdict === 'pierde');
  losses.sort((a, b) => (b.ratio ? Math.log2(1 / b.ratio) : 0) - (a.ratio ? Math.log2(1 / a.ratio) : 0));
  if (!losses.length) out.push('Ninguna.');
  else {
    out.push('| id | cherry / three (ms) | ratio | causa probable | dónde arreglarlo |');
    out.push('|---|---|---:|---|---|');
    for (const c of losses) out.push(`| ${c.id} | ${f(c.cherry.median)} / ${f(c.three.median)} | ${f(c.ratio)} `
      + `| ${(c.cause || 'medición directa').replace(/\|/g, '/')} | \`${c.fixFile || 'ver harness'}\` |`);
  }
  out.push('');
  out.push('## No soportado por motor');
  out.push('');
  const uns = r.cases.filter(c => c.verdict === 'no soportado');
  if (!uns.length) out.push('Ninguno.');
  else {
    out.push('| id | motor | motivo |');
    out.push('|---|---|---|');
    for (const c of uns) {
      const who = String(c.unsupported).startsWith('cherry') ? 'cherry3d' : 'three.js r188';
      const why = String(c.unsupported).replace(/^(cherry|three):\s*/, '').replace(/\s*\n\s*/g, ' ').replace(/\|/g, '/');
      out.push(`| ${c.id} | ${who} | ${why} |`);
    }
  }
  out.push('');
  out.push('## Filas no válidas y motivo píxel a píxel');
  out.push('');
  const bad = r.cases.filter(c => c.verdict === 'no válida');
  if (!bad.length) out.push('Ninguna.');
  else {
    out.push('| id | MAE | motivo |');
    out.push('|---|---:|---|');
    for (const c of bad) out.push(`| ${c.id} | ${f(c.validation?.mae)} | ${(c.invalidReasons || []).map(x => String(x).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '/')).join('; ')} |`);
  }
  out.push('');
  out.push('## Filas no comparables (más rápido pero peor error)');
  out.push('');
  const nc = r.cases.filter(c => c.verdict === 'no comparable');
  if (!nc.length) out.push('Ninguna.');
  else {
    out.push('| id | error c/t | ms incremental c/t | motivo |');
    out.push('|---|---|---|---|');
    for (const c of nc) out.push(`| ${c.id} | ${f(c.quality?.cherry?.error)}/${f(c.quality?.three?.error)} `
      + `| ${f(c.cherry?.median)}/${f(c.three?.median)} | más rápido con error peor |`);
  }
  out.push('');
  const postRows = r.cases.filter(c => c.id.startsWith('post_'));
  if (postRows.length) {
    out.push('## Post por efecto (misma escena 1920×1080, mismo estado inicial)');
    out.push('');
    out.push('| id | error (menor mejor) | error cherry / three | incremental c/t ms | fotograma completo c/t ms | base c/t ms | draws c/t | veredicto |');
    out.push('|---|---|---|---:|---:|---:|---|---|');
    for (const c of postRows) {
      const err = c.quality ? `${f(c.quality.cherry.error)} / ${f(c.quality.three.error)}`
        : `${f(c.validation?.mae)} (MAE entre motores)`;
      const dc = c.validation?.cherry?.draws ?? c.cherry?.info?.draws ?? '—';
      const dt = c.validation?.three?.draws ?? c.three?.info?.draws ?? '—';
      out.push(`| ${c.id} | ${(c.quality?.metric || 'paridad exacta MAE<=2').replace(/\|/g, '/')} | ${err} `
        + `| ${f(c.cherry?.median)} / ${f(c.three?.median)} | ${f(c.cherry?.fullMs)} / ${f(c.three?.fullMs)} `
        + `| ${f(c.cherry?.baseMs)} / ${f(c.three?.baseMs)} | ${dc} / ${dt} | ${c.verdict} |`);
    }
    out.push('');
  }
  out.push('## Todas las métricas');
  out.push('');
  out.push('| id | cherry mediana [p25–p75] | three mediana [p25–p75] | ratio | veredicto | variante three | CPU c/t | GPU c/t | p95 c/t | caídas c/t | basura c/t (B) | MAE |');
  out.push('|---|---|---|---:|---|---|---|---|---|---|---|---|');
  for (const c of r.cases) {
    const ci = c.cherry?.interval || [null, null], ti = c.three?.interval || [null, null];
    out.push(`| ${c.id} | ${f(c.cherry?.median)} [${f(ci[0])}–${f(ci[1])}] ${c.unit} | ${f(c.three?.median)} [${f(ti[0])}–${f(ti[1])}] ${c.unit} `
      + `| ${f(c.ratio)} | ${c.verdict} | ${c.threeVariant || '—'} | ${f(c.cherry?.cpuMs)}/${f(c.three?.cpuMs)} `
      + `| ${f(c.cherry?.gpuMs)}/${f(c.three?.gpuMs)} | ${f(c.cherry?.stability?.p95)}/${f(c.three?.stability?.p95)} `
      + `| ${f(c.cherry?.stability?.droppedFrames)}/${f(c.three?.stability?.droppedFrames)} `
      + `| ${f(c.cherry?.garbageBytesPerFrame)}/${f(c.three?.garbageBytesPerFrame)} | ${c.validation ? c.validation.mae : '—'} |`);
  }
  out.push('');
  out.push('## Crear/destruir motor completo (sin fugas)');
  out.push('');
  const cycles = r.cases.filter(c => c.resourceCycle);
  if (cycles.length) {
    out.push('| id | cherry ms/ciclo | three ms/ciclo | ratio | crecimiento heap c/t (B) |');
    out.push('|---|---:|---:|---:|---|');
    for (const c of cycles) {
      const a = c.resourceCycle.cherry.median, b = c.resourceCycle.three.median;
      out.push(`| ${c.id} | ${f(a)} | ${f(b)} | ${f(b / a)} | ${f(c.resourceCycle.cherryHeapGrowth.median)}/${f(c.resourceCycle.threeHeapGrowth.median)} |`);
    }
  }
  out.push('');
  out.push('## Referencia PBR neutral y reproducción');
  out.push('');
  const ref = r.neutralPbrReference;
  out.push(`Fuente: \`${ref.source}\`, ${ref.width}×${ref.height}: ${Object.entries(ref)
    .filter(([k]) => !['source', 'width', 'height'].includes(k))
    .map(([k, v]) => `${k}=${v}`).join(', ')}.`);
  out.push('');
  out.push('- Un solo comando: `node js/web/test/scoreboard.mjs [--only id] [--json] [--loads=N] [--frames=N]`.');
  out.push('- Arneses reutilizados: `js/web/test/wgpu-harness.mjs`, `bench/browser/suite-common.js`, '
    + '`bench/browser/exact-scene-fixture.js`, y las descripciones de escena de `bench-crowd.mjs`, '
    + '`lights-bench.mjs`, `bench-post.mjs` y `bench-three.mjs` adaptadas en `js/web/test/scoreboard-harness.js`.');
  out.push('- Fixtures GLB deterministas en `$TMPDIR/scoreboard-fixtures`; PNGs de validación en `$TMPDIR/scoreboard-shots`.');
  return out.join('\n') + '\n';
}
import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(e => { console.error('scoreboard:', e.stack || e); process.exitCode = 1; });
}

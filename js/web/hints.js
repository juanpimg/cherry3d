// Strict argument checks for api.js. A misspelled or three.js-style option used
// to be ignored, leaving a white box on screen and nothing to debug; every such
// mistake now throws an error that says what to write instead.

const KEYS = {
  createScene: 'standard objects lights wasmUrl gltf env backend camera light post fog crowd instances pointLight onPick animate autoStart',
  mesh: 'geometry material color roughness metalness map size box sphere plane floor custom position rotation scale matrix visible',
  instances: 'geometry material color count',
  material: 'color roughness metalness map',
  light: 'ambient direction color clear shadows cascades envIntensity',
  pointLight: 'position direction color range spot coneCos penumbraCos shadow',
  'camera.set': 'position target fov near far orthoHeight',
  post: 'hdr bloom ssao fxaa taa dof msaa tonemap exposure bloomThreshold bloomStrength ssaoIntensity',
  fog: 'color near far density',
  geometry: 'box size sphere plane custom',
  model: 'url position rotation scale',
  'camera.fit': 'target',
};

const SHADOWS = 'for shadows pass light: { shadows: true } to createScene(), or add a light with shadow: true';
const SIZE = 'use box: [width, height, depth]';
const TEXTURE = 'use map: await app.texture(url) (color texture only; other PBR maps come from a GLB)';
const HIERARCHY = 'there is no parent/child hierarchy: compute world positions, or set mesh.matrix';
const HINTS = {
  colour: 'use color', colors: 'use color',
  radius: 'use sphere: [radius, widthSegments, heightSegments]',
  width: SIZE, height: SIZE, depth: SIZE,
  type: 'choose the shape with box: [w, h, d], sphere: [radius] or plane: [w, h]',
  shape: 'choose the shape with box: [w, h, d], sphere: [radius] or plane: [w, h]',
  parent: HIERARCHY, children: HIERARCHY,
  intensity: 'there is no intensity: multiply the linear color, e.g. color: [2, 2, 2]',
  castShadow: SHADOWS, receiveShadow: SHADOWS, shadows: SHADOWS,
  texture: TEXTURE,
  background: 'set the background with light: { clear: [r, g, b] }',
  lookAt: 'use target: [x, y, z]',
  antialias: 'use post: { fxaa: true }',
};

function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** Throws on any option of `spec` that `what` does not understand. */
export function checkKeys(spec, what) {
  if (!spec || typeof spec !== 'object') return;
  const known = KEYS[what].split(' ');
  for (const key of Object.keys(spec)) {
    if (spec[key] === undefined || known.includes(key)) continue;
    const near = known.find(k => distance(k.toLowerCase(), key.toLowerCase()) <= 2);
    const hint = HINTS[key] ?? (near ? `did you mean "${near}"?` : `valid options: ${known.join(', ')}`);
    throw new Error(`cherry3d: unknown ${what} option "${key}": ${hint}`);
  }
}

const isList = (v, min, max) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length >= min && v.length <= max;

// `sphere: 2` used to fall back to the default radius without a word.
function checkShapes(spec) {
  for (const [key, min, max, form] of [['box', 3, 3, '[width, height, depth]'], ['size', 3, 3, '[width, height, depth]'],
    ['sphere', 0, 3, '[radius, widthSegments, heightSegments]'], ['plane', 2, 2, '[width, height]']])
    if (spec[key] !== undefined && !isList(spec[key], min, max))
      throw new Error(`cherry3d: ${key} must be an array ${form}, got ${JSON.stringify(spec[key])}`);
}

export function checkGeometry(spec) {
  if (spec === undefined || typeof spec === 'number' || isList(spec, 3, 3)) return;
  if (!spec || typeof spec !== 'object' || !Object.keys(spec).some(k => KEYS.geometry.split(' ').includes(k)))
    throw new Error(`cherry3d: geometry must be { box: [w, h, d] }, { sphere: [radius] }, { plane: [w, h] }, `
      + `{ custom: {...} } or an id from app.geometry(), got ${JSON.stringify(spec)}`);
  checkKeys(spec, 'geometry');
  checkShapes(spec);
}

function checkMaterialRef(m) {
  if (m !== undefined && typeof m !== 'number')
    throw new Error('cherry3d: material must be an id returned by app.material(color); '
      + 'for a one-off color pass color: \'#rrggbb\'');
}

export function checkMesh(spec) {
  checkKeys(spec, 'mesh');
  checkShapes(spec);
  checkGeometry(spec.geometry);
  checkMaterialRef(spec.material);
  const shape = ['box', 'size', 'sphere', 'plane', 'custom'].find(k => spec[k] !== undefined);
  if (shape && spec.geometry !== undefined)
    throw new Error(`cherry3d: pass either geometry or ${shape}, not both`);
}

export function checkInstances(spec) {
  checkKeys(spec, 'instances');
  checkGeometry(spec.geometry);
  checkMaterialRef(spec.material);
}

/** Turns silent no-ops on `target` (three.js habits) into errors. Writing
 *  always throws; reading throws too when `onRead` is set. */
export function reject(target, names, kind, onRead = false) {
  for (const [name, hint] of Object.entries(names)) {
    const fail = () => { throw new Error(`cherry3d: ${kind}.${name} does not exist: ${hint}`); };
    Object.defineProperty(target, name, { get: onRead ? fail : () => undefined, set: fail });
  }
}

export const MESH_TRAPS = {
  color: 'call mesh.setColor(color)', material: 'call mesh.setColor(color)',
  geometry: 'dispose the mesh and create another one', castShadow: SHADOWS, receiveShadow: SHADOWS,
};

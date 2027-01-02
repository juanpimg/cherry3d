// The declarative scene of createScene({ objects, lights }): the whole scene as
// data, with the runtime and the camera worked out from it. It only calls the
// same app.mesh()/instances()/pointLight() that imperative code uses, so every
// key those accept works here too.
import { checkKeys } from './hints.js';

const FLAT = -Math.PI / 2;

/** `floor: [width, depth]` is a horizontal plane; `rotation` turns it further. */
export function expandFloor(spec) {
  if (!spec || spec.floor === undefined) return spec;
  const { floor, rotation = [0, 0, 0], ...rest } = spec;
  if (rest.plane !== undefined || rest.box !== undefined || rest.sphere !== undefined
      || rest.geometry !== undefined || rest.custom !== undefined || rest.size !== undefined)
    throw new Error('cherry3d: pass either floor or another shape, not both');
  if (!Array.isArray(floor) || floor.length !== 2)
    throw new Error(`cherry3d: floor must be an array [width, depth], got ${JSON.stringify(floor)}`);
  return { ...rest, plane: floor, rotation: [FLAT + (rotation[0] ?? 0), rotation[1] ?? 0, rotation[2] ?? 0] };
}

const isPoint = p => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);

/** Validates `objects`/`lights` before anything is downloaded and turns on the
 *  runtime they need. */
export function sceneOptions(options) {
  const { objects, lights } = options;
  if (objects === undefined && lights === undefined) return options;
  for (const [key, list] of [['objects', objects], ['lights', lights]])
    if (list !== undefined && !Array.isArray(list)) throw new Error(`cherry3d: ${key} must be an array`);
  const names = new Set();
  (objects ?? []).forEach((object, i) => {
    const at = `cherry3d: objects[${i}]`;
    if (!object || typeof object !== 'object') throw new Error(`${at} must be an object such as { box: [1, 1, 1] }`);
    if (object.name !== undefined) {
      if (names.has(object.name)) throw new Error(`${at}: the name "${object.name}" is already used`);
      names.add(object.name);
    }
    if (object.positions !== undefined) {
      if (object.position !== undefined) throw new Error(`${at}: pass position (one) or positions (many), not both`);
      if (!Array.isArray(object.positions) || !object.positions.every(isPoint))
        throw new Error(`${at}.positions must be a list of [x, y, z]`);
      if (object.colors !== undefined && object.colors.length !== object.positions.length)
        throw new Error(`${at}.colors needs one color per position`);
    } else if (object.colors !== undefined) throw new Error(`${at}.colors goes with positions; use color`);
  });
  return { ...options,
    instances: options.instances || (objects ?? []).some(o => o.positions !== undefined),
    pointLight: options.pointLight || !!lights?.length,
    standard: options.standard
      || (objects ?? []).some(o => o.roughness !== undefined || o.metalness !== undefined || o.map !== undefined) };
}

function addMany(app, spec, compose, index) {
  const { positions, colors, rotation = [0, 0, 0], scale = [1, 1, 1], ...rest } = expandFloor(spec);
  const { box, size, sphere, plane, custom, geometry, color, material, ...unknown } = rest;
  const first = Object.keys(unknown)[0];
  if (first !== undefined) {
    checkKeys(unknown, 'instances');
    throw new Error(`cherry3d: objects[${index}]: "${first}" does not apply to an object with positions`);
  }
  const shape = geometry ?? (sphere ? { sphere } : plane ? { plane } : custom ? { custom }
    : { box: box ?? size ?? [1, 1, 1] });
  const handle = app.instances({ geometry: shape, color, material, count: positions.length });
  const matrices = new Float32Array(positions.length * 16);
  positions.forEach((p, i) => compose(matrices, i * 16, p, rotation, scale));
  if (positions.length) handle.setMatrices(0, matrices);
  colors?.forEach((c, i) => handle.setColor(i, c));
  return { handle, matrices };
}

/** Creates everything and returns what app.camera.fit() and app.get() need. */
export function populate(app, options, compose) {
  const named = new Map(), groups = [], floors = new Set(), pickNames = new Map();
  (options.objects ?? []).forEach((spec, i) => {
    const { name, ...object } = spec;
    let handle;
    if (object.positions !== undefined) {
      const many = addMany(app, object, compose, i);
      handle = many.handle;
      groups.push(many);
    } else {
      handle = app.mesh(object);
      if (object.floor !== undefined) floors.add(handle.id);
      if (name !== undefined) pickNames.set(handle.id, name);
    }
    if (name !== undefined) named.set(name, handle);
  });
  (options.lights ?? []).forEach(spec => {
    const { name, ...light } = spec;
    const id = app.pointLight(light);
    if (name !== undefined) named.set(name, id);
  });
  return { named, groups, floors, pickNames };
}

function extend(bounds, min, max, m, offset) {
  for (let c = 0; c < 8; c++) {
    const p = [c & 1 ? max[0] : min[0], c & 2 ? max[1] : min[1], c & 4 ? max[2] : min[2]];
    for (let k = 0; k < 3; k++) {
      const v = m[offset + k] * p[0] + m[offset + 4 + k] * p[1] + m[offset + 8 + k] * p[2] + m[offset + 12 + k];
      bounds.min[k] = Math.min(bounds.min[k], v);
      bounds.max[k] = Math.max(bounds.max[k], v);
    }
  }
}

/** Camera that sees every box `{ min, max, matrices, floor }`. Floors only
 *  count when there is nothing else, or they would shrink everything. */
export function frameBoxes(boxes, { fov, aspect, target }) {
  const solid = boxes.filter(b => !b.floor);
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (const box of solid.length ? solid : boxes)
    for (let o = 0; o < box.matrices.length; o += 16) extend(bounds, box.min, box.max, box.matrices, o);
  if (bounds.min[0] > bounds.max[0]) return null;
  const center = target ?? [0, 1, 2].map(k => (bounds.min[k] + bounds.max[k]) / 2);
  const radius = Math.max(0.001, Math.hypot(...[0, 1, 2].map(
    k => Math.max(bounds.max[k] - center[k], center[k] - bounds.min[k]))));
  const narrow = Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * aspect));
  const distance = radius / Math.sin(narrow / 2);
  const direction = [0.45, 0.4, 0.8], length = Math.hypot(...direction);
  return { target: center, distance, radius,
    position: center.map((v, k) => v + direction[k] / length * distance) };
}

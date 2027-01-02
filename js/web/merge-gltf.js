// Several glTF/GLB files as one GLB, so a scene can load more than one model
// with no runtime support: every index is shifted into shared arrays, every
// buffer is appended to one binary chunk and each model hangs from a node that
// carries its position, rotation and scale. Clip `i` of the result plays clip
// `i` of all the models at once.

const ARRAYS = ['accessors', 'bufferViews', 'cameras', 'images', 'materials', 'meshes', 'nodes',
  'samplers', 'skins', 'textures'];

async function fetchBytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`cherry3d: could not load ${url} (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

// The JSON and buffers of a .glb or .gltf file.
async function parse(url) {
  const bytes = await fetchBytes(url);
  const view = new DataView(bytes.buffer);
  let json, binary;
  if (bytes.length >= 20 && view.getUint32(0, true) === 0x46546c67) {
    for (let at = 12; at + 8 <= bytes.length;) {
      const length = view.getUint32(at, true), type = view.getUint32(at + 4, true);
      const chunk = bytes.subarray(at + 8, at + 8 + length);
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk));
      else if (type === 0x004e4942) binary = chunk;
      at += 8 + length;
    }
  } else json = JSON.parse(new TextDecoder().decode(bytes));
  const buffers = await Promise.all((json.buffers ?? []).map(b =>
    b.uri === undefined ? binary : fetchBytes(new URL(b.uri, url))));
  if (buffers.some(b => !b))
    throw new Error(`cherry3d: ${url} has a buffer with no data (meshopt files cannot be combined)`);
  return { url, json, buffers };
}

// Quaternion of Euler angles in the YXZ order of app.mesh().
function quaternion([x, y, z]) {
  const cx = Math.cos(x / 2), sx = Math.sin(x / 2), cy = Math.cos(y / 2), sy = Math.sin(y / 2),
    cz = Math.cos(z / 2), sz = Math.sin(z / 2);
  return [cy * sx * cz + sy * cx * sz, sy * cx * cz - cy * sx * sz,
    cy * cx * sz - sy * sx * cz, cy * cx * cz + sy * sx * sz];
}

const shift = (object, key, by) => { if (object?.[key] !== undefined) object[key] += by; };

// Every `{ index }` under a `...Texture` key, at any depth of a material.
function shiftTextures(value, by) {
  for (const [key, child] of Object.entries(value ?? {})) {
    if (!child || typeof child !== 'object') continue;
    if (/Texture$/.test(key)) shift(child, 'index', by);
    shiftTextures(child, by);
  }
}

/** `models`: `[{ url, position, rotation, scale }]`. Returns the GLB bytes. */
export async function mergeGltf(models) {
  const files = await Promise.all(models.map(m => parse(m.url)));
  const out = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [] }] };
  for (const key of ARRAYS) out[key] = [];
  const chunks = [], lights = [], used = new Set(), required = new Set();
  let size = 0;
  const append = bytes => {
    const at = size, padded = bytes.length + 3 & ~3;
    chunks.push([at, bytes]);
    size += padded;
    return at;
  };
  for (let m = 0; m < files.length; m++) {
    const { url, json, buffers } = files[m];
    const base = Object.fromEntries(ARRAYS.map(key => [key, out[key].length]));
    const lightBase = lights.length;
    const offsets = buffers.map(append);
    const copy = key => structuredClone(json[key] ?? []);
    for (const e of json.extensionsUsed ?? []) used.add(e);
    for (const e of json.extensionsRequired ?? []) required.add(e);
    for (const v of copy('bufferViews')) {
      v.byteOffset = (v.byteOffset ?? 0) + offsets[v.buffer];
      v.buffer = 0;
      out.bufferViews.push(v);
    }
    for (const a of copy('accessors')) {
      shift(a, 'bufferView', base.bufferViews);
      shift(a.sparse?.indices, 'bufferView', base.bufferViews);
      shift(a.sparse?.values, 'bufferView', base.bufferViews);
      out.accessors.push(a);
    }
    for (const image of copy('images')) {
      if (image.uri !== undefined) {
        const source = new URL(image.uri, url);
        const bytes = await fetchBytes(source);
        image.mimeType ??= /^data:([^;,]+)/.exec(image.uri)?.[1]
          ?? (/\.jpe?g$/i.test(source.pathname) ? 'image/jpeg'
            : /\.webp$/i.test(source.pathname) ? 'image/webp'
              : /\.ktx2$/i.test(source.pathname) ? 'image/ktx2' : 'image/png');
        delete image.uri;
        image.bufferView = out.bufferViews.push(
          { buffer: 0, byteOffset: append(bytes), byteLength: bytes.length }) - 1;
      } else shift(image, 'bufferView', base.bufferViews);
      out.images.push(image);
    }
    out.samplers.push(...copy('samplers'));
    for (const t of copy('textures')) {
      shift(t, 'source', base.images);
      shift(t, 'sampler', base.samplers);
      for (const e of Object.values(t.extensions ?? {})) shift(e, 'source', base.images);
      out.textures.push(t);
    }
    for (const material of copy('materials')) {
      shiftTextures(material, base.textures);
      out.materials.push(material);
    }
    for (const mesh of copy('meshes')) {
      for (const p of mesh.primitives) {
        for (const set of [p.attributes, ...p.targets ?? []])
          for (const key of Object.keys(set)) set[key] += base.accessors;
        shift(p, 'indices', base.accessors);
        shift(p, 'material', base.materials);
        shift(p.extensions?.KHR_draco_mesh_compression, 'bufferView', base.bufferViews);
        delete p.extensions?.KHR_materials_variants;
      }
      out.meshes.push(mesh);
    }
    out.cameras.push(...copy('cameras'));
    for (const skin of copy('skins')) {
      skin.joints = skin.joints.map(j => j + base.nodes);
      shift(skin, 'skeleton', base.nodes);
      shift(skin, 'inverseBindMatrices', base.accessors);
      out.skins.push(skin);
    }
    lights.push(...json.extensions?.KHR_lights_punctual?.lights ?? []);
    for (const node of copy('nodes')) {
      shift(node, 'mesh', base.meshes);
      shift(node, 'skin', base.skins);
      shift(node, 'camera', base.cameras);
      if (node.children) node.children = node.children.map(c => c + base.nodes);
      shift(node.extensions?.KHR_lights_punctual, 'light', lightBase);
      const instanced = node.extensions?.EXT_mesh_gpu_instancing?.attributes;
      for (const key of Object.keys(instanced ?? {})) instanced[key] += base.accessors;
      out.nodes.push(node);
    }
    const scene = json.scenes?.[json.scene ?? 0];
    const children = new Set((json.nodes ?? []).flatMap(n => n.children ?? []));
    const roots = scene?.nodes ?? (json.nodes ?? []).map((_, i) => i).filter(i => !children.has(i));
    const { position = [0, 0, 0], rotation = [0, 0, 0], scale = 1 } = models[m];
    out.scenes[0].nodes.push(out.nodes.push({
      translation: [...position], rotation: quaternion(rotation),
      scale: typeof scale === 'number' ? [scale, scale, scale] : [...scale],
      children: roots.map(r => r + base.nodes),
    }) - 1);
    (json.animations ?? []).forEach((animation, i) => {
      const merged = (out.animations ??= [])[i] ??= { channels: [], samplers: [] };
      const samplerBase = merged.samplers.length;
      for (const s of structuredClone(animation.samplers)) {
        s.input += base.accessors;
        s.output += base.accessors;
        merged.samplers.push(s);
      }
      for (const c of structuredClone(animation.channels)) {
        c.sampler += samplerBase;
        shift(c.target, 'node', base.nodes);
        merged.channels.push(c);
      }
    });
  }
  // A file may have fewer clips than another: no holes in the list.
  if (out.animations) out.animations = out.animations.filter(Boolean);
  for (const key of ARRAYS) if (!out[key].length) delete out[key];
  if (lights.length) out.extensions = { KHR_lights_punctual: { lights } };
  if (used.size) out.extensionsUsed = [...used];
  if (required.size) out.extensionsRequired = [...required];
  out.buffers = [{ byteLength: size }];

  const text = new TextEncoder().encode(JSON.stringify(out));
  const jsonLength = text.length + 3 & ~3;
  const glb = new Uint8Array(12 + 8 + jsonLength + 8 + size);
  const view = new DataView(glb.buffer);
  [0x46546c67, 2, glb.length, jsonLength, 0x4e4f534a].forEach((w, i) => view.setUint32(i * 4, w, true));
  glb.fill(0x20, 20, 20 + jsonLength);
  glb.set(text, 20);
  view.setUint32(20 + jsonLength, size, true);
  view.setUint32(24 + jsonLength, 0x004e4942, true);
  for (const [at, bytes] of chunks) glb.set(bytes, 28 + jsonLength + at);
  return glb;
}

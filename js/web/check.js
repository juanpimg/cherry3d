// app.inspect(): lets a program (an AI agent, a test) know whether the scene it
// built is actually on screen, without looking at it. Loaded on first use.

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = a => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** World point -> { x, y, depth } in CSS pixels; depth <= near means behind. */
function projector(camera, width, height) {
  const eye = [...camera.position];
  const forward = unit(sub([...camera.target], eye));
  const right = unit(cross(forward, [0, 1, 0]));
  const up = cross(right, forward);
  const ortho = camera.orthoHeight;
  return point => {
    const d = sub(point, eye), depth = dot(d, forward);
    const half = ortho > 0 ? ortho / 2 : depth * Math.tan(camera.fov / 2);
    const ny = dot(d, up) / half, nx = dot(d, right) / (half * width / height);
    return { x: (nx + 1) / 2 * width, y: (1 - ny) / 2 * height, depth };
  };
}

function screenBox(mesh, project, near, width, height) {
  const { min, max, matrix: m } = mesh;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, front = 0;
  for (let c = 0; c < 8; c++) {
    const p = [c & 1 ? max[0] : min[0], c & 2 ? max[1] : min[1], c & 4 ? max[2] : min[2]];
    const s = project([0, 1, 2].map(k => m[k] * p[0] + m[4 + k] * p[1] + m[8 + k] * p[2] + m[12 + k]));
    if (s.depth <= near) continue;
    front++;
    x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x);
    y0 = Math.min(y0, s.y); y1 = Math.max(y1, s.y);
  }
  if (!front) return { onScreen: false, where: 'behind the camera' };
  // A box crossing the near plane has no meaningful rectangle; it is visible.
  if (front < 8) return { onScreen: true };
  const rect = { x: Math.round(x0), y: Math.round(y0), width: Math.round(x1 - x0), height: Math.round(y1 - y0) };
  const where = x1 < 0 ? 'left of' : x0 > width ? 'right of' : y1 < 0 ? 'above' : y0 > height ? 'below' : null;
  return where ? { onScreen: false, where: `${where} the view`, rect } : { onScreen: true, rect };
}

/** Share of sampled pixels that differ from the clear color (the top-left
 *  pixel when `clear` is unknown), plus the average color of those that do. */
function samplePixels(source, clear) {
  const w = 160, h = Math.max(1, Math.round(160 * source.height / source.width));
  const copy = document.createElement('canvas');
  copy.width = w; copy.height = h;
  const ctx = copy.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  const back = clear ?? data.slice(0, 3);
  let drawn = 0, uniform = true;
  const sum = [0, 0, 0];
  for (let k = 0; k < data.length; k += 4) {
    if (Math.abs(data[k] - data[0]) + Math.abs(data[k + 1] - data[1]) + Math.abs(data[k + 2] - data[2]) > 2)
      uniform = false;
    if (Math.abs(data[k] - back[0]) + Math.abs(data[k + 1] - back[1]) + Math.abs(data[k + 2] - back[2]) <= 6) continue;
    drawn++;
    sum[0] += data[k]; sum[1] += data[k + 1]; sum[2] += data[k + 2];
  }
  return { uniform, drawn: drawn / (w * h), color: drawn ? sum.map(v => Math.round(v / drawn)) : null };
}

/** Draws one frame and returns something drawImage() accepts with its pixels. */
async function renderedFrame(app, canvas, time) {
  // Rendering and reading in the same task works on both backends.
  app.frame(time);
  if (app.backend !== 'webgpu') return canvas;
  // drawImage() of a WebGPU canvas comes out empty in headless Chrome.
  const pixels = await app.bridge.readPixels();
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  const copy = document.createElement('canvas');
  copy.width = canvas.width; copy.height = canvas.height;
  copy.getContext('2d').putImageData(new ImageData(pixels, copy.width, copy.height), 0, 0);
  return copy;
}

/** `scene` is the read-only view of the app that api.js hands over. */
export async function inspectScene(app, scene) {
  await app.whenReady();
  const canvas = scene.canvas;
  const width = canvas.clientWidth || canvas.width, height = canvas.clientHeight || canvas.height;
  const camera = app.camera;
  const project = projector(camera, width, height);
  const meshes = scene.meshes().map(mesh => {
    const who = mesh.name === undefined ? { id: mesh.id } : { id: mesh.id, name: mesh.name };
    if (!mesh.visible) return { ...who, visible: false, onScreen: false };
    return { ...who, visible: true, ...screenBox(mesh, project, camera.near, width, height) };
  });
  const pixels = samplePixels(await renderedFrame(app, canvas, scene.time()), scene.clearBytes());
  const problems = [];
  if (pixels.uniform || pixels.drawn < 0.001)
    problems.push('nothing is visible: the frame is a single color. Check that you created meshes, '
      + 'that app.camera.target points at them and that the camera is not inside one');
  for (const m of meshes) {
    if (!m.visible) continue;
    const label = m.name === undefined ? `mesh ${m.id}` : `"${m.name}"`;
    if (!m.onScreen) problems.push(`${label} is ${m.where}: move it or the camera`);
    else if (m.rect && Math.max(m.rect.width, m.rect.height) < 4)
      problems.push(`${label} is smaller than 4 px: move the camera closer or make it bigger`);
  }
  if (!pixels.uniform && pixels.color && Math.max(...pixels.color) < 24)
    problems.push('what is drawn is almost black: check app.light({ color, ambient, direction }) and mesh colors');
  return {
    ok: problems.length === 0,
    problems,
    canvas: { width, height },
    backend: app.backend ?? 'webgl2',
    camera: { position: [...camera.position], target: [...camera.target], fov: camera.fov,
      near: camera.near, far: camera.far, orthoHeight: camera.orthoHeight },
    drawnFraction: Math.round(pixels.drawn * 1000) / 1000,
    averageColor: pixels.color,
    meshes,
    instances: scene.instanceCount(),
  };
}

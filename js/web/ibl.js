// GPU HDR environment pipeline shared by the WebGL2 and WebGPU bridges. Runs
// the equirect-to-cube, GGX/VNDF prefilter mip chain, cosine irradiance and
// BRDF LUT passes on the GPU and returns the same f32 layouts the deterministic
// CPU path stages in wasm `db`. Loaded only when an HDR environment is used;
// any failure returns null so load.js falls back to the CPU path.
const BASE = 128, LEVELS = 6, SAMPLES = 64, LUT = 16;
const ROUGH = [0, 1, 2, 3, 4, 5].map(l => l === 0 ? 0
  : 1 - Math.sqrt(Math.max(0, 1 - l / (LEVELS - 1))));

function targets() {
  // mip levels 0..5: 128, 64, 32, 16, 8, 4; plus the 16 and 64 resamples.
  return [
    { mip: 0, size: 128, mode: 0, src: 128, rough: 0, samples: 0, from: 0 },
    { mip: 1, size: 64, mode: 2, src: 128, rough: ROUGH[1], samples: SAMPLES, from: 0 },
    { mip: 2, size: 32, mode: 2, src: 128, rough: ROUGH[2], samples: SAMPLES, from: 0 },
    { mip: 3, size: 16, mode: 3, src: 16, rough: ROUGH[3], samples: 0, from: 16 },
    { mip: 4, size: 8, mode: 3, src: 16, rough: ROUGH[4], samples: 0, from: 16 },
    { mip: 5, size: 4, mode: 4, src: 64, rough: 1, samples: 0, from: 64 },
  ];
}
const RESAMPLE = [
  { id: 16, size: 16, mode: 1, src: 128, rough: 0, samples: 0 },
  { id: 64, size: 64, mode: 1, src: 128, rough: 0, samples: 0 },
];

const GL_CACHE = new WeakMap();
const GL_PENDING = new WeakMap();
function glPrograms(gl, text) {
  const pending = GL_PENDING.get(gl);
  if (pending && pending.src === text) return pending.promise;
  const promise = (async () => {
    const cut = text.indexOf('//__FS__');
    const vsSrc = text.slice(0, cut).trimStart(), fsBase = text.slice(cut + 8).trimStart();
    let cache = GL_CACHE.get(gl);
    if (cache && cache.src === text) return cache;
    if (cache) {
      for (const p of Object.values(cache.programs)) gl.deleteProgram(p.prog);
      gl.deleteBuffer(cache.vbo); gl.deleteVertexArray(cache.vao);
    }
    const shader = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'ibl shader');
      return s;
    };
    const ext = gl.getExtension('KHR_parallel_shader_compile');
    const statusP = ext ? ext.COMPLETION_STATUS_KHR || 0x91B1 : 0;
    const programs = {};
    const modes = [0, 1, 2, 3, 4, 5];
    for (const mode of modes) {
      const fs = fsBase.replace('#version 300 es', `#version 300 es\n#define MODE ${mode}`);
      const vs = shader(gl.VERTEX_SHADER, vsSrc), fsh = shader(gl.FRAGMENT_SHADER, fs);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs); gl.attachShader(prog, fsh);
      gl.linkProgram(prog);
      programs[mode] = { prog, vs, fsh };
    }
    if (ext) {
      while (modes.some(m => !gl.getProgramParameter(programs[m].prog, statusP)))
        await new Promise(r => setTimeout(r, 0));
    }
    for (const mode of modes) {
      const e = programs[mode];
      if (!gl.getProgramParameter(e.prog, gl.LINK_STATUS))
        throw new Error(gl.getProgramInfoLog(e.prog) || 'ibl link');
      gl.deleteShader(e.vs); gl.deleteShader(e.fsh);
      const U = name => gl.getUniformLocation(e.prog, name);
      e.u = { face: U('uFace'), size: U('uSize'), src: U('uSrcSize'), samples: U('uSamples'),
        rough: U('uRough'), eqSize: U('uEqSize') };
      gl.useProgram(e.prog);
      gl.uniform1i(U('uEq'), 0); gl.uniform1i(U('uCubeA'), 1); gl.uniform1i(U('uCubeB'), 2);
    }
    const vao = gl.createVertexArray(), vbo = gl.createBuffer();
    gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    cache = { src: text, programs, vao, vbo };
    GL_CACHE.set(gl, cache);
    return cache;
  })();
  GL_PENDING.set(gl, { src: text, promise });
  return promise;
}

/** Starts compiling the WebGL2 IBL programs without waiting for them. */
export function warmGl(gl, text) {
  if (!gl || !text || text.indexOf('//__FS__') < 0) return;
  glPrograms(gl, text).catch(() => {});
}

async function glIbl(gl, k, eqOff, eqW, eqH, shOff, shLen) {
  if (!gl.getExtension('EXT_color_buffer_float')) return null;
  const text = new TextDecoder().decode(new Uint8Array(k.x.memory.buffer, shOff, shLen));
  const cache = await glPrograms(gl, text);
  const owned = [];
  const tex = (target, w, h, layers = 1) => {
    const t = gl.createTexture();
    gl.bindTexture(target, t);
    if (layers > 1) gl.texStorage3D(target, 1, gl.RGBA32F, w, h, layers);
    else gl.texStorage2D(target, 1, gl.RGBA32F, w, h);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    owned.push(t); return t;
  };
  const fbo = gl.createFramebuffer();
  try {
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
    gl.colorMask(true, true, true, true);
    gl.bindVertexArray(cache.vao);
    const eqTex = tex(gl.TEXTURE_2D, eqW, eqH);
    const eq = new Float32Array(k.x.memory.buffer, eqOff, eqW * eqH * 4);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, eqW, eqH, gl.RGBA, gl.FLOAT, eq);
    const dummy2 = tex(gl.TEXTURE_2D, 1, 1);
    const dummyA = tex(gl.TEXTURE_2D_ARRAY, 1, 1, 1);
    const bind = (tex2, cubeA, cubeB) => {
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex2 || dummy2);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, cubeA || dummyA);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D_ARRAY, cubeB || dummyA);
    };
    const renderCube = (size, mode, srcSize, rough, samples, srcTex, srcB) => {
      const t = tex(gl.TEXTURE_2D_ARRAY, size, size, 6);
      const e = cache.programs[mode];
      gl.useProgram(e.prog);
      gl.uniform1i(e.u.size, size); gl.uniform1i(e.u.src, srcSize);
      gl.uniform1i(e.u.samples, samples); gl.uniform1f(e.u.rough, rough);
      gl.uniform2f(e.u.eqSize, eqW, eqH);
      bind(eqTex, srcTex, srcB);
      gl.viewport(0, 0, size, size);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      for (let face = 0; face < 6; face++) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t, 0, face);
        if (face === 0 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
          throw new Error('ibl fbo incomplete');
        gl.uniform1i(e.u.face, face);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
      return t;
    };
    const renderLut = () => {
      const t = tex(gl.TEXTURE_2D, LUT, LUT);
      const e = cache.programs[5];
      gl.useProgram(e.prog);
      gl.uniform1i(e.u.size, LUT); gl.uniform1i(e.u.src, 0);
      gl.uniform1i(e.u.samples, SAMPLES); gl.uniform1f(e.u.rough, 0);
      bind(eqTex, dummyA, dummyA);
      gl.viewport(0, 0, LUT, LUT);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
        throw new Error('ibl lut fbo incomplete');
      gl.uniform1i(e.u.face, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return t;
    };
    const readCube = (t, size) => {
      const out = new Float32Array(6 * size * size * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      for (let face = 0; face < 6; face++) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, t, 0, face);
        gl.readPixels(0, 0, size, size, gl.RGBA, gl.FLOAT, out.subarray(face * size * size * 4));
      }
      return out;
    };
    const readLut = t => {
      const out = new Float32Array(LUT * LUT * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      gl.readPixels(0, 0, LUT, LUT, gl.RGBA, gl.FLOAT, out);
      return out;
    };
    const texOf = {};
    const base = renderCube(BASE, 0, 0, 0, 0, null, null);
    texOf[0] = base;
    for (const r of RESAMPLE)
      texOf[r.id] = renderCube(r.size, r.mode, r.src, 0, 0, base, null);
    for (const t of targets()) {
      if (t.mip === 0) continue;
      const src = texOf[t.from] || base;
      texOf[t.mip] = renderCube(t.size, t.mode, t.src, t.rough, t.samples,
        src, t.from === 64 ? texOf[64] : null);
    }
    const lutTex = renderLut();
    const mips = [];
    for (const t of targets()) mips.push(readCube(texOf[t.mip], t.size));
    const lut = readLut(lutTex);
    return { mips, lut };
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    gl.deleteFramebuffer(fbo);
    for (const t of owned) gl.deleteTexture(t);
  }
}

// Renders the IBL outputs directly into textures of the main WebGL2 context:
// no second context, no readPixels and no re-upload on the first frame.
// Final cube/lut are RGBA16F (filterable in WebGL2, same format the bridge
// used before); intermediate cube stages stay RGBA32F.
async function glIblMain(gl, k, eqOff, eqW, eqH, shOff, shLen) {
  if (!gl.getExtension('EXT_color_buffer_float')) return null;
  const text = new TextDecoder().decode(new Uint8Array(k.x.memory.buffer, shOff, shLen));
  const cache = await glPrograms(gl, text);
  const owned = [];
  const arrayTex = (size) => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, t);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA32F, size, size, 6);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    owned.push(t); return t;
  };
  const cube = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_CUBE_MAP, cube);
  for (let mip = 0; mip < LEVELS; mip++) {
    const e = Math.max(BASE >> mip, 1);
    for (let face = 0; face < 6; face++)
      gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, mip, gl.RGBA16F, e, e, 0,
        gl.RGBA, gl.FLOAT, null);
  }
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAX_LEVEL, LEVELS - 1);
  const lut = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, lut);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, LUT, LUT, 0, gl.RGBA, gl.FLOAT, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fbo = gl.createFramebuffer();
  try {
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE);
    gl.colorMask(true, true, true, true);
    gl.bindVertexArray(cache.vao);
    const eqTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, eqTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, eqW, eqH);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    owned.push(eqTex);
    const eq = new Float32Array(k.x.memory.buffer, eqOff, eqW * eqH * 4);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, eqW, eqH, gl.RGBA, gl.FLOAT, eq);
    const dummy2 = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, dummy2);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 1, 1);
    const dummyA = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, dummyA);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA32F, 1, 1, 1);
    owned.push(dummy2, dummyA);
    const bind = (tex2, cubeA, cubeB) => {
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex2 || dummy2);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D_ARRAY, cubeA || dummyA);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D_ARRAY, cubeB || dummyA);
    };
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const setup = (mode, size, srcSize, rough, samples, srcA, srcB) => {
      const e = cache.programs[mode];
      gl.useProgram(e.prog);
      gl.uniform1i(e.u.size, size); gl.uniform1i(e.u.src, srcSize);
      gl.uniform1i(e.u.samples, samples); gl.uniform1f(e.u.rough, rough);
      gl.uniform2f(e.u.eqSize, eqW, eqH);
      bind(eqTex, srcA, srcB);
      gl.viewport(0, 0, size, size);
      return e;
    };
    const drawArray = (tex, size, mode, srcSize, rough, samples, srcA, srcB) => {
      const e = setup(mode, size, srcSize, rough, samples, srcA, srcB);
      for (let face = 0; face < 6; face++) {
        gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, face);
        if (face === 0 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
          throw new Error('ibl fbo incomplete');
        gl.uniform1i(e.u.face, face);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };
    const drawCubeMip = (mip, size, mode, srcSize, rough, samples, srcA, srcB) => {
      const e = setup(mode, size, srcSize, rough, samples, srcA, srcB);
      for (let face = 0; face < 6; face++) {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0,
          gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, cube, mip);
        if (face === 0 && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
          throw new Error('ibl cube fbo incomplete');
        gl.uniform1i(e.u.face, face);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }
    };
    const texOf = {};
    const base = arrayTex(BASE);
    drawArray(base, BASE, 0, 0, 0, 0, null, null);
    texOf[0] = base;
    for (const r of RESAMPLE) {
      const t = arrayTex(r.size);
      drawArray(t, r.size, r.mode, r.src, 0, 0, base, null);
      texOf[r.id] = t;
    }
    for (const t of targets()) {
      const src = texOf[t.from] || base;
      drawCubeMip(t.mip, t.size, t.mode, t.src, t.rough, t.samples,
        src, t.from === 64 ? texOf[64] : null);
    }
    const e = setup(5, LUT, 0, 0, SAMPLES, null, null);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, lut, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw new Error('ibl lut fbo incomplete');
    gl.uniform1i(e.u.face, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.finish();
    return { gpu: { cube, lut } };
  } catch (err) {
    gl.deleteTexture(cube); gl.deleteTexture(lut);
    throw err;
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    gl.deleteFramebuffer(fbo);
    for (const t of owned) gl.deleteTexture(t);
  }
}

const GPU_CACHE = new WeakMap();
let WGSL_PROMISE = null;
const wgslSource = () => WGSL_PROMISE ||= fetch(new URL('../wgsl/ibl.wgsl', import.meta.url))
  .then(r => { if (!r.ok) throw new Error(`ibl.wgsl answered ${r.status}`); return r.text(); });

const GPU_PENDING = new WeakMap();
function ensurePipeline(device) {
  let pending = GPU_PENDING.get(device);
  if (pending) return pending;
  pending = (async () => {
    const code = await wgslSource();
    const cache = GPU_CACHE.get(device) || {};
    if (!cache.pipeline) {
      const module = device.createShaderModule({ code });
      cache.pipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
        primitive: { topology: 'triangle-list' },
      });
      cache.layout = cache.pipeline.getBindGroupLayout(0);
      GPU_CACHE.set(device, cache);
    }
    return cache;
  })();
  GPU_PENDING.set(device, pending);
  return pending;
}

/** Starts fetching ibl.wgsl and creating the pipeline before the first env. */
export function warm(device) {
  if (device) ensurePipeline(device).catch(() => {});
}

async function gpuIbl(device, k, eqOff, eqW, eqH) {
  const { pipeline, layout } = await ensurePipeline(device);
  const owned = [];
  const mkTex = (w, h, layers, usage, mips = 1, format = 'rgba16float') => {
    const t = device.createTexture({ size: [w, h, layers], format, mipLevelCount: mips,
      usage: usage | GPUTextureUsage.TEXTURE_BINDING });
    owned.push(t); return t;
  };
  const dummy2 = mkTex(1, 1, 1, GPUTextureUsage.COPY_DST);
  const dummyA = mkTex(1, 1, 6, GPUTextureUsage.COPY_DST);
  const eqTex = mkTex(eqW, eqH, 1, GPUTextureUsage.COPY_DST, 1, 'rgba32float');
  device.queue.writeTexture({ texture: eqTex },
    new Uint8Array(k.x.memory.buffer, eqOff, eqW * eqH * 16),
    { bytesPerRow: eqW * 16, rowsPerImage: eqH }, [eqW, eqH]);
  const params = new ArrayBuffer(32);
  const pU32 = new Uint32Array(params), pF32 = new Float32Array(params), pI32 = new Int32Array(params);
  const uniforms = Array.from({ length: 6 }, () => {
    const b = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    owned.push(b); return b;
  });
  const view2 = t => t.createView();
  const viewA = t => t.createView({ dimension: '2d-array' });
  const bindGroup = (eq, a, b, face) => device.createBindGroup({ layout, entries: [
    { binding: 0, resource: { buffer: uniforms[face] } },
    { binding: 1, resource: view2(eq || dummy2) },
    { binding: 2, resource: viewA(a || dummyA) },
    { binding: 3, resource: viewA(b || dummyA) },
  ] });
  const draw = (eq, a, b, views, mode, size, srcSize, rough, samples) => {
    const enc = device.createCommandEncoder();
    for (let face = 0; face < views.length; face++) {
      pU32[0] = mode; pU32[1] = size; pU32[2] = srcSize; pU32[3] = samples;
      pF32[4] = rough; pF32[5] = eqW; pF32[6] = eqH; pI32[7] = face;
      device.queue.writeBuffer(uniforms[face], 0, params);
    }
    for (let face = 0; face < views.length; face++) {
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: views[face],
        loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
      pass.setPipeline(pipeline); pass.setBindGroup(0, bindGroup(eq, a, b, face));
      pass.draw(3); pass.end();
    }
    device.queue.submit([enc.finish()]);
  };
  const cube = device.createTexture({ size: [BASE, BASE, 6], format: 'rgba16float',
    mipLevelCount: LEVELS, textureBindingViewDimension: 'cube',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
  const lut = device.createTexture({ size: [LUT, LUT], format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
  const renderCube = (size, mode, srcSize, rough, samples, srcA, srcB) => {
    const tex = mkTex(size, size, 6, GPUTextureUsage.RENDER_ATTACHMENT);
    const views = Array.from({ length: 6 }, (_, f) => tex.createView({
      dimension: '2d', baseArrayLayer: f, arrayLayerCount: 1 }));
    draw(eqTex, srcA, srcB, views, mode, size, srcSize, rough, samples);
    return tex;
  };
  const renderMip = (mip, size, mode, srcSize, rough, samples, srcA, srcB) => {
    const views = Array.from({ length: 6 }, (_, f) => cube.createView({
      dimension: '2d', baseMipLevel: mip, mipLevelCount: 1,
      baseArrayLayer: f, arrayLayerCount: 1 }));
    draw(eqTex, srcA, srcB, views, mode, size, srcSize, rough, samples);
  };
  try {
    const texOf = {};
    const base = renderCube(BASE, 0, 0, 0, 0, null, null);
    texOf[0] = base;
    for (const r of RESAMPLE)
      texOf[r.id] = renderCube(r.size, r.mode, r.src, 0, 0, base, null);
    for (const t of targets()) {
      const src = texOf[t.from] || base;
      renderMip(t.mip, t.size, t.mode, t.src, t.rough, t.samples,
        src, t.from === 64 ? texOf[64] : null);
    }
    draw(eqTex, null, null, [lut.createView()], 5, LUT, 0, 0, SAMPLES);
    return { gpu: { cube, lut } };
  } catch (e) {
    cube.destroy(); lut.destroy();
    throw e;
  } finally {
    for (const t of owned) t.destroy();
  }
}

let GL_CTX = null;
const glContext = () => {
  if (GL_CTX && !GL_CTX.isContextLost()) return GL_CTX;
  const canvas = typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
  GL_CTX = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false });
  return GL_CTX;
};

/** CPU-reference layout from the WebGL2 GPU path; used to rebuild `db` after a
 *  context restore when the direct-texture path has no copy in wasm memory. */
export async function iblCpu(k, eqOff, eqW, eqH, shOff, shLen) {
  if (!k.gl) return null;
  return await glIbl(k.gl, k, eqOff, eqW, eqH, shOff, shLen);
}

/** Runs the GPU environment pipeline (WebGPU when the bridge exposes its
 *  device, otherwise a WebGL2 context) and returns `{ mips, lut }` in the CPU
 *  reference layout, or null to fall back to the deterministic CPU path. */
export async function iblGPU(k, eqOff, eqW, eqH, shOff, shLen) {
  try {
    if (k.device) return await gpuIbl(k.device, k, eqOff, eqW, eqH);
    if (k.gl) return await glIblMain(k.gl, k, eqOff, eqW, eqH, shOff, shLen);
    const gl = glContext();
    if (gl) return await glIbl(gl, k, eqOff, eqW, eqH, shOff, shLen);
    return null;
  } catch (e) {
    console.warn('cherry3d: GPU IBL failed, using CPU path:', e && e.message || e);
    return null;
  }
}

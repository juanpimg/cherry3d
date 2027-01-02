// On-demand asset loading for both renderers: HDR/GLB staging, sidecar codecs,
// `db` growth and decoded images. Kept out of index.js to fit the bridge budget
// without raising the ceiling. Codec work runs in the workers of workers.js; the
// main-thread sidecar instances below only cover what they did not decode.
const CODECS = ["", "cherry3d-draco.wasm", "cherry3d-ktx2.wasm"];
// KTX2 transcode targets as [linear, sRGB] GL formats: RGBA8, ASTC 4x4, BC7, ETC2.
const GL_FORMATS = [[32856, 35907], [37808, 37840], [36492, 36493], [37496, 37500]];
// Sidecar instances, shared by every mount.
const modules = [];
// Shader variants are compiled once per WebGL context, so only the first load
// in a document needs the planning/prewarm pass.
let seenLoad = false;

const keep = p => (p.catch(() => {}), p);
// A wrong URL used to reach the decoder as "invalid GLB" or "invalid HDR".
const download = async url => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`cherry3d: could not load ${url}: HTTP ${response.status}`);
    return response;
};
// Streams a wasm module with compileStreaming and falls back to compile()
// from the same Response (no second fetch) when streaming is unavailable.
const compile = async url => {
    const response = await fetch(url);
    if (!WebAssembly.compileStreaming) return WebAssembly.compile(await response.arrayBuffer());
    try { return await WebAssembly.compileStreaming(response.clone()); }
    catch { return WebAssembly.compile(await response.arrayBuffer()); }
};

/**
 * Starts every independent download as soon as mount begins: the worker
 * module, the HDR environment and the GLB. `load` consumes these promises, so
 * no URL is requested twice; failures stay attached to their promise.
 */
export function preload(wasmUrl, envUrl, glbUrl) {
    const pre = { workers: keep(import(new URL("workers.js", wasmUrl).href)) };
    if (envUrl) {
        pre.env = keep(download(envUrl));
        if (!globalThis.__cherry3dNoGpuIbl)
            pre.ibl = keep(import(new URL("ibl.js", wasmUrl).href));
    }
    if (glbUrl) {
        pre.glb = keep(download(glbUrl));
        pre.glbData = keep(readGlb(pre.glb, text => {
            pre.json = text;
            if (/KHR_draco_mesh_compression|KHR_texture_basisu|image\/ktx2|"images"\s*:\s*\[/.test(text)) {
                pre.jsonMatch = true;
                const ops = [];
                if (text.includes("KHR_draco_mesh_compression")) ops.push(1);
                if (text.includes("image/ktx2") || text.includes("KHR_texture_basisu")) ops.push(2);
                pre.ops = ops;
                pre.warm = pre.workers.catch(() => null).then(m => {
                    if (!m) return null;
                    m.prewarm(wasmUrl, ops);
                    return m;
                }).catch(() => null);
            }
        }));
    }
    return pre;
}

// Reads a GLB Response as a stream: as soon as the JSON chunk is complete it
// calls `onJson` (to start codec compilation while the rest of the body is
// still downloading) and then returns the full bytes in one buffer.
async function readGlb(resp, onJson) {
    const response = await resp;
    if (!response.body) return new Uint8Array(await response.arrayBuffer());
    const reader = response.body.getReader(), chunks = [];
    let len = 0, done = false;
    const pull = async n => {
        while (len < n && !done) {
            const r = await reader.read();
            if (r.done) { done = true; break }
            chunks.push(r.value); len += r.value.length;
        }
    };
    const concat = n => {
        const out = new Uint8Array(n);
        let at = 0;
        for (const c of chunks) {
            if (at >= n) break;
            const k = Math.min(c.length, n - at);
            out.set(c.subarray(0, k), at); at += k;
        }
        return out;
    };
    await pull(20);
    if (len >= 20) {
        const head = concat(20), view = new DataView(head.buffer);
        const total = view.getUint32(8, true), jlen = view.getUint32(12, true);
        if (jlen > 0 && total >= 20 + jlen && total < 0x40000000) {
            await pull(20 + jlen);
            if (len >= 20 + jlen) {
                const json = new TextDecoder().decode(concat(20 + jlen).subarray(20, 20 + jlen));
                onJson?.(json);
                const data = new Uint8Array(total);
                let at = 0;
                for (const c of chunks) {
                    const k = Math.min(c.length, total - at);
                    if (k > 0) { data.set(c.subarray(0, k), at); at += k }
                    if (at >= total) break;
                }
                while (!done && at < total) {
                    const r = await reader.read();
                    if (r.done) { done = true; break }
                    const k = Math.min(r.value.length, total - at);
                    data.set(r.value.subarray(0, k), at); at += k;
                }
                return at === total ? data : data.subarray(0, at);
            }
        }
    }
    while (!done) {
        const r = await reader.read();
        if (r.done) { done = true; break }
        chunks.push(r.value); len += r.value.length;
    }
    return concat(len);
}

// A transcoded KTX2 blob `[format, width, height, levels, _, sizes...]` + data.
// Format 0 is RGBA8; `up` uploads it to the bound WebGL2 texture and says
// whether mipmaps still have to be generated.
function compressed(data) {
    const [format, width, height, count] = new Uint32Array(data.buffer, 0, 4);
    let at = 20 + 4 * count;
    const levels = Array.from(new Uint32Array(data.buffer, 20, count), n => data.subarray(at, at += n));
    return {
        width, height, format, levels,
        up(gl, srgb) {
            const internal = GL_FORMATS[format][srgb ? 1 : 0];
            // Allocate once and fill levels with subimage uploads: Mesa's
            // compressedTexImage2D reallocates storage on every mip level.
            gl.texStorage2D(gl.TEXTURE_2D, count, internal, width, height);
            levels.forEach((bytes, l) => {
                const w = Math.max(width >> l, 1), h = Math.max(height >> l, 1);
                if (format) gl.compressedTexSubImage2D(gl.TEXTURE_2D, l, 0, 0, w, h, internal, bytes);
                else gl.texSubImage2D(gl.TEXTURE_2D, l, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
            });
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, count - 1);
            return !format && count === 1;
        },
    };
}

// Queues the PBR program variants of the JSON chunk while KTX2 workers are
// busy, so Mesa compiles them in parallel instead of blocking the first frame.
// Returns true when the variants were staged; the later du-table prewarm is
// then unnecessary.
function prewarmShaders(k, x, a, stage, json) {
    if (!k.prog || !x.cherry3d_sdk_load_plan) return false;
    const enc = new TextEncoder().encode(json), jp = stage(enc);
    const planSize = 1 << 20, plan = x.blood_alloc(planSize, 16) >>> 0;
    const code = x.cherry3d_sdk_load_plan(a[2], a[3], a[8], a[9], a[10], a[11],
        a[12], a[13], jp, enc.length, plan, planSize) >>> 0;
    x.blood_free(jp, enc.length);
    if (code !== 0) { x.blood_free(plan, planSize); return false }
    const m = x.memory.buffer, dv = new DataView(m, plan, planSize), dec = new TextDecoder();
    const si = a[2] >>> 2, w = new Uint32Array(m), db = a[12] >>> 0;
    const vsOff = db + w[si + 8202], vsLen = w[si + 8203];
    const vs = dec.decode(new Uint8Array(m, vsOff, vsLen));
    const count = dv.getUint32(0, true), p = k.prog, seen = new Set();
    const sfsOff = db + w[si + 8207], sfsLen = w[si + 8208];
    if (sfsLen) p(vs, dec.decode(new Uint8Array(m, sfsOff, sfsLen)), false);
    const add = (off, len) => {
        if (!len) return;
        const fs = dec.decode(new Uint8Array(m, plan + off, len)), key = vs + "\n" + fs;
        if (!seen.has(key)) { seen.add(key); p(vs, fs, false) }
    };
    for (let i = 0; i < count; i++) {
        const e = 4 + 16 * i;
        add(dv.getUint32(e, true), dv.getUint32(e + 4, true));
        add(dv.getUint32(e + 8, true), dv.getUint32(e + 12, true));
    }
    x.blood_free(plan, planSize);
    return true;
}

// Waits asynchronously for every prewarmed WebGL program to finish linking,
// polling KHR_parallel_shader_compile instead of issuing a blocking query.
function waitPrograms(k) {
    const gl = k.prog && k.prog.g, cache = k.prog && k.prog.c;
    if (!gl || !cache) return null;
    const ext = gl.getExtension("KHR_parallel_shader_compile");
    if (!ext) return null;
    const status = ext.COMPLETION_STATUS_KHR || 0x91B1;
    const pending = [];
    for (const q of cache.values())
        if (!gl.getProgramParameter(q.p, status)) pending.push(q.p);
    if (!pending.length) return Promise.resolve();
    return (async () => {
        while (pending.length) {
            await new Promise(r => setTimeout(r, 1));
            for (let i = pending.length - 1; i >= 0; i--)
                if (gl.getProgramParameter(pending[i], status)) pending.splice(i, 1);
        }
    })();
}

/**
 * Loads an optional HDR environment and/or GLB into wasm memory. `k` is the
 * core owned by the renderer: `x` the exports, `a` the `[pointer, length]`
 * pairs of the seven slices (sf, si, ev, out, df, du, db), `h` the decoded
 * images and `f` the compressed-texture capability bits. Installs `k.c`, the
 * `sdk_codec` import, and updates the `db` pair of `a` when it has to grow.
 */
export async function load(k, wasmUrl, envUrl, glbUrl, pre) {
    const firstLoad = !seenLoad;
    seenLoad = true;
    const x = k.x, a = k.a;
    pre ||= preload(wasmUrl, envUrl, glbUrl);
    let work = { draco: undefined, images: new Map(), bitmaps: new Map(), bitmap: undefined,
        dracoReady: Promise.resolve(), done: Promise.resolve(), ktx2: [], target: 0 };
    let earlyPrewarm = false, envPending = null, shaderWait = null;
    const bytes = () => new Uint8Array(x.memory.buffer);
    const words = () => new Uint32Array(x.memory.buffer);
    const syncDbWord = () => {
        words()[(a[2] >>> 2) + 8352] = ((a[12] >>> 0) - (a[8] >>> 0)) >>> 2;
    };
    syncDbWord();
    // `si` word where Blood and the codecs report the `db` size they need.
    const need = () => (a[2] >>> 2) + 8209;
    const stage = data => {
        const at = x.blood_alloc(data.length, 16) >>> 0;
        bytes().set(data, at);
        return at;
    };
    // Enqueue the PBR variants as soon as the JSON is known when no Draco
    // workers contend for cores; Draco models wait for dracoReady below.
    if (firstLoad && pre.jsonMatch && pre.ops[0] !== 1) {
        earlyPrewarm = prewarmShaders(k, x, a, stage, pre.json);
        if (earlyPrewarm) shaderWait = waitPrograms(k);
    }
    const grow = () => {
        const n = Math.max(words()[need()] >>> 0, 2 * a[13]), at = x.blood_alloc(n, 16) >>> 0;
        bytes().copyWithin(at, a[12] >>> 0, (a[12] >>> 0) + a[13]);
        x.blood_free(a[12], a[13]);
        a[12] = at;
        a[13] = n;
        syncDbWord();
    };
    k.c = (op, input, length, output, capacity, aux) => {
        // A codec is ready when its sidecar is loaded or its work is already done.
        if (!op) return k.f | (modules[1] || work.draco !== undefined ? 8 : 0)
            | (modules[2] || work.images.size || work.ktx2.length ? 16 : 0);
        input >>>= 0;
        output >>>= 0;
        // Output too small: report the whole `db` size the retry needs.
        const short = n => (words()[need()] = output - (a[12] >>> 0) + n, -3);
        // KTX2: target in low byte of `aux`, image index above it, and bit 24
        // says the bridge keeps the transcoded payload in `work.images`.
        const image = (aux >>> 8) & 0xFFFF;
        const host = (aux & 0x1000000) !== 0;
        const ready = op === 1 ? work.draco : work.images.get(image);
        if (ready !== undefined) {
            if (!ready) return -2;
            if (ready.length > capacity) return short(ready.length);
            if (!host) bytes().set(ready, output);
            return ready.length;
        }
        const m = modules[op];
        if (!m) return -1;
        const at = m.c3d_alloc(length) >>> 0;
        if (!at) return -2;
        new Uint8Array(m.memory.buffer).set(new Uint8Array(x.memory.buffer, input, length), at);
        const result = m.c3d_decode(op, at, length, aux & 255) >>> 0;
        m.c3d_free(at);
        if (!result) return -2;
        const size = new Uint32Array(m.memory.buffer, result, 1)[0];
        let code = size;
        if (size > capacity) code = short(size);
        else if (host && op === 2) work.images.set(image,
            new Uint8Array(m.memory.buffer, result + 4, size).slice());
        else bytes().set(new Uint8Array(m.memory.buffer, result + 4, size), output);
        m.c3d_free(result);
        return code;
    };
    const codec = async i => {
        if (modules[i]) return modules[i];
        const mod = await compile(new URL(CODECS[i], wasmUrl));
        const inst = await WebAssembly.instantiate(mod, {
            wasi_snapshot_preview1: new Proxy({}, { get: () => () => 0 })
        });
        const ex = inst.exports || inst.instance.exports;
        ex._initialize?.();
        return modules[i] = ex;
    };
    if (envUrl) {
        const data = new Uint8Array(await (await pre.env).arrayBuffer());
        const align4 = n => (n + 3) & ~3;
        const cpuEnv = () => {
            let code;
            do {
                const at = stage(data);
                code = x.cherry3d_sdk_load_env(a[2], a[3], a[12], a[13], at, data.length) >>> 0;
                x.blood_free(at, data.length);
            } while (code === 72 && (grow(), true));
            if (code) throw new Error(`cherry3d: invalid HDR environment (C3D-00${code})`);
        };
        if (!globalThis.__cherry3dNoGpuIbl && x.cherry3d_sdk_env_prepare) {
            const si = a[2] >>> 2, oldUsed = words()[si + 8201];
            let ibl = null;
            try { ibl = await (pre.ibl || import(new URL("ibl.js", wasmUrl).href)); } catch (_) {}
            if (k.gl && ibl && ibl.warmGl) {
                try {
                    const tiny = new TextEncoder().encode(
                        "#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n\x00\x00\x00\x00");
                    let c;
                    do {
                        const at = stage(tiny);
                        c = x.cherry3d_sdk_env_prepare(a[2], a[3], a[12], a[13], at, tiny.length) >>> 0;
                        x.blood_free(at, tiny.length);
                    } while (c === 72 && (grow(), true));
                    if (!c) {
                        const w0 = words(), s0 = a[2] >>> 2;
                        const so = (a[12] >>> 0) + w0[s0 + 8228], sl = w0[s0 + 8229];
                        ibl.warmGl(k.gl, new TextDecoder().decode(new Uint8Array(x.memory.buffer, so, sl)));
                    }
                } catch (_) {}
            } else if (k.device && ibl && ibl.warm) ibl.warm(k.device);
            let code;
            do {
                const at = stage(data);
                code = x.cherry3d_sdk_env_prepare(a[2], a[3], a[12], a[13], at, data.length) >>> 0;
                x.blood_free(at, data.length);
            } while (code === 72 && (grow(), true));
            if (code) throw new Error(`cherry3d: invalid HDR environment (C3D-00${code})`);
            const w = words(), cubeOff = align4(w[si + 8201]);
            const mipBytes = 6 * 16 * (128 * 128 + 64 * 64 + 32 * 32 + 16 * 16 + 8 * 8 + 4 * 4);
            const lutOff = align4(cubeOff + mipBytes), end = lutOff + 16 * 16 * 16;
            if (end > a[13]) { w[need()] = end; grow(); }
            words()[si + 8201] = end;
            envPending = (async () => {
                try {
                    const ww = words();
                    const eqRel = ww[si + 8225], eqW0 = ww[si + 8226], eqH0 = ww[si + 8227];
                    const shRel = ww[si + 8228], shLen0 = ww[si + 8229];
                    const mod = ibl || await (pre.ibl || import(new URL("ibl.js", wasmUrl).href));
                    const res = await mod.iblGPU(k, (a[12] >>> 0) + eqRel, eqW0, eqH0,
                        (a[12] >>> 0) + shRel, shLen0);
                    if (!res) throw 0;
                    const s2 = words();
                    s2[si + 8211] = cubeOff; s2[si + 8212] = 128; s2[si + 8213] = 6;
                    s2[si + 8214] = lutOff; s2[si + 8215] = 16;
                    s2[si + 8210] = 1;
                    if (res.gpu) {
                        if (k.setEnv) k.setEnv(res.gpu.cube, res.gpu.lut);
                        else if (k.ibl) k.ibl(res.gpu.cube, res.gpu.lut);
                        s2[si + 8216] = 1; s2[si + 8217] = 1;
                        k.rebuildEnv = async () => {
                            const eo = (a[12] >>> 0) + eqRel, so = (a[12] >>> 0) + shRel;
                            if (k.gl) {
                                const r = await mod.iblCpu(k, eo, eqW0, eqH0, so, shLen0);
                                if (!r || !r.mips || !r.lut) return;
                                const s3 = words();
                                s3[si + 8211] = cubeOff; s3[si + 8212] = 128; s3[si + 8213] = 6;
                                s3[si + 8214] = lutOff; s3[si + 8215] = 16;
                                s3[si + 8210] = 1; s3[si + 8216] = 0; s3[si + 8217] = 0;
                                const out = bytes(), base = a[12] >>> 0;
                                let cursor = cubeOff;
                                for (const m of r.mips) {
                                    out.set(new Uint8Array(m.buffer, m.byteOffset, m.byteLength), base + cursor);
                                    cursor += m.length * 4;
                                }
                                out.set(new Uint8Array(r.lut.buffer, r.lut.byteOffset, r.lut.byteLength), base + lutOff);
                                return;
                            }
                            const r = await mod.iblGPU(k, eo, eqW0, eqH0, so, shLen0);
                            if (!r || !r.gpu) return;
                            if (k.setEnv) k.setEnv(r.gpu.cube, r.gpu.lut);
                            const s3 = words();
                            s3[si + 8216] = 1; s3[si + 8217] = 1;
                        };
                        return true;
                    }
                    if (!res.mips || !res.lut) throw 0;
                    const out = bytes(), base = a[12] >>> 0;
                    let cursor = cubeOff;
                    for (const m of res.mips) {
                        out.set(new Uint8Array(m.buffer, m.byteOffset, m.byteLength), base + cursor);
                        cursor += m.length * 4;
                    }
                    out.set(new Uint8Array(res.lut.buffer, res.lut.byteOffset, res.lut.byteLength), base + lutOff);
                    s2[si + 8216] = 0; s2[si + 8217] = 0;
                    return true;
                } catch (_) {
                    words()[si + 8201] = oldUsed;
                    cpuEnv();
                    return false;
                }
            })();
        } else cpuEnv();
    }
    if (!glbUrl) { if (envPending) await envPending; return; }
    const data = await pre.glbData;
    if (!earlyPrewarm && firstLoad && pre.jsonMatch && pre.ops[0] !== 1) {
        earlyPrewarm = prewarmShaders(k, x, a, stage, pre.json);
        if (earlyPrewarm) shaderWait = waitPrograms(k);
    }
    if (pre.jsonMatch) {
        const m = await pre.warm;
        if (m) {
            work = m.prepare(wasmUrl, data, pre.json, k.f);
        }
    }
    // Draco runs first in the shared worker pool; wasm parses as soon as Draco
    // is ready (CODEC_FLAG_DEFER_KTX2 reserves KTX2 staging).
    await work.dracoReady;
    if (firstLoad && !earlyPrewarm && pre.jsonMatch && pre.ops.length && pre.ops[0] === 1) {
        // Draco is done; queue while the KTX2 workers still transcode.
        earlyPrewarm = prewarmShaders(k, x, a, stage, pre.json);
        if (earlyPrewarm) shaderWait = waitPrograms(k);
    }
    if (envPending) await envPending;
    let code;
    for (;;) {
        const glb = stage(data);
        // Blood writes this word only when it asks for more; never reread a stale one.
        words()[need()] = 0;
        code = x.cherry3d_sdk_load_glb(a[0], a[1], a[2], a[3], a[8], a[9], a[10], a[11],
            a[12], a[13], glb, data.length) >>> 0;
        x.blood_free(glb, data.length);
        if (code === 72) { grow(); continue; }
        if (code !== 70 && code !== 71) break;
        const missing = words()[need()] || code - 69;
        await Promise.all([missing & 1 && codec(1), missing & 2 && codec(2)]);
    }
    if (code === 0) {
        // With many materials, queue the PBR variants before the first frame so
        // Mesa compiles them while the last workers and bitmaps settle. For a
        // single material on a cold shader cache this only adds a variant.
        if (firstLoad && !earlyPrewarm && k.prog && words()[(a[2] >>> 2) + 8195] >= 8) {
            const p = k.prog, si = a[2] >>> 2, du = a[10] >>> 2, db = a[12] >>> 0;
            const dec = new TextDecoder(), w = words(), m = bytes();
            const vsOff = db + w[si + 8202], vs = dec.decode(m.subarray(vsOff, vsOff + w[si + 8203]));
            const seen = new Set(), add = (off, len) => {
                if (!len) return;
                const fs = dec.decode(m.subarray(db + off, db + off + len)), key = vs + "\n" + fs;
                if (!seen.has(key)) { seen.add(key); p(vs, fs, false) }
            };
            const count = w[si + 8195];
            for (let i = 0; i < count; i++) {
                add(w[du + 16384 + 4 * i], w[du + 16384 + 4 * i + 1]);
                add(w[du + 16640 + 4 * i], w[du + 16640 + 4 * i + 1]);
            }
            shaderWait = waitPrograms(k);
        }
        await work.done;
    }
    const images = work.bitmaps, transcoded = work.images, wrap = work.bitmap;
    const ktx2 = work.ktx2, target = work.target;
    // `k.c` outlives the load: drop the decoded payloads it holds.
    work = { draco: undefined, images: new Map(), bitmaps: new Map(), bitmap: undefined,
        dracoReady: Promise.resolve(), done: Promise.resolve(), ktx2: [], target: 0 };
    if (code) throw new Error(`cherry3d: invalid GLB (C3D-00${code})`);
    // Deferred KTX2: serve what the workers transcoded; retry rejected or
    // data-URI images on the main-thread sidecar before reporting C3D-0082.
    for (const { index, bytes } of ktx2) {
        if (transcoded.get(index)) continue;
        const m = await codec(2);
        const at = m.c3d_alloc(bytes.length) >>> 0;
        if (at) {
            new Uint8Array(m.memory.buffer).set(bytes, at);
            const r = m.c3d_decode(2, at, bytes.length, target) >>> 0;
            m.c3d_free(at);
            if (r) {
                const size = new Uint32Array(m.memory.buffer, r, 1)[0];
                if (size >= 20) transcoded.set(index,
                    new Uint8Array(m.memory.buffer, r + 4, size).slice());
                m.c3d_free(r);
            }
        }
    }
    if (ktx2.some(({ index }) => !transcoded.get(index)))
        throw new Error("cherry3d: invalid GLB (C3D-0082)");
    const si = a[2] >>> 2, count = words()[si + 8198];
    for (let i = 0; i < count; i++) {
        const ready = images.get(i);
        if (ready) { k.h[i] = ready; continue; }
        const [kind, offset, length] = words().subarray(si + 12288 + 4 * i);
        try {
            if (kind === 2) {
                // The host kept the payload: no wasm round trip for the texels.
                k.h[i] = compressed(transcoded.get(i));
                continue;
            }
            const from = (a[12] >>> 0) + offset, image = bytes().slice(from, from + length);
            const blob = new Blob([image], { type: kind === 0 ? "image/png" : "image/jpeg" });
            k.h[i] = wrap(await createImageBitmap(blob));
        } catch (_) { k.h[i] = null }
    }
    if (shaderWait) await shaderWait;
}

// GPU HDR environment pipeline for the WebGPU backend: equirectangular to cube,
// GGX/VNDF prefilter mip chain, cosine irradiance and BRDF LUT, mirroring the
// deterministic CPU reference in pkg/cherry3d/render/cpu/{ibl,texture}.blood.
struct Params {
    mode: u32,
    size: u32,
    srcSize: u32,
    samples: u32,
    rough: f32,
    eqW: f32,
    eqH: f32,
    face: i32,
};
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var uEq: texture_2d<f32>;
@group(0) @binding(2) var uCubeA: texture_2d_array<f32>;
@group(0) @binding(3) var uCubeB: texture_2d_array<f32>;

struct VOut { @builtin(position) pos: vec4f };

@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
    let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
    return VOut(vec4f(xy * 2.0 - 1.0, 0.0, 1.0));
}

fn norm3(v: vec3f) -> vec3f {
    let d2 = dot(v, v);
    if (!(d2 > 1e-12)) { return vec3f(0.0, 1.0, 0.0); }
    return v * (1.0 / sqrt(d2));
}

fn faceDir(face: i32, u: f32, v: f32) -> vec3f {
    if (face == 0) { return norm3(vec3f(1.0, -v, -u)); }
    if (face == 1) { return norm3(vec3f(-1.0, -v, u)); }
    if (face == 2) { return norm3(vec3f(u, 1.0, v)); }
    if (face == 3) { return norm3(vec3f(u, -1.0, -v)); }
    if (face == 4) { return norm3(vec3f(u, -v, 1.0)); }
    return norm3(vec3f(-u, -v, -1.0));
}

fn cubeSample(tex: texture_2d_array<f32>, s: i32, d: vec3f) -> vec3f {
    let ax = abs(d.x); let ay = abs(d.y); let az = abs(d.z);
    var face = 0;
    var uc = 0.0; var vc = 0.0; var ma = 1.0;
    if (ax >= ay && ax >= az) {
        ma = ax;
        if (d.x >= 0.0) { face = 0; uc = -d.z; vc = -d.y; }
        else { face = 1; uc = d.z; vc = -d.y; }
    } else if (ay >= ax && ay >= az) {
        ma = ay;
        if (d.y >= 0.0) { face = 2; uc = d.x; vc = d.z; }
        else { face = 3; uc = d.x; vc = -d.z; }
    } else {
        ma = az;
        if (d.z >= 0.0) { face = 4; uc = d.x; vc = -d.y; }
        else { face = 5; uc = -d.x; vc = -d.y; }
    }
    let inv = select(0.0, 0.5 / ma, ma > 0.0);
    let u = clamp(uc * inv + 0.5, 0.0, 1.0);
    let v = clamp(vc * inv + 0.5, 0.0, 1.0);
    let sm = f32(s - 1);
    let fx = u * sm; let fy = v * sm;
    let x0 = i32(fx); let y0 = i32(fy);
    let x1 = min(x0 + 1, s - 1); let y1 = min(y0 + 1, s - 1);
    let tx = fx - f32(x0); let ty = fy - f32(y0);
    let c00 = textureLoad(tex, vec2<i32>(x0, y0), face, 0).rgb;
    let c10 = textureLoad(tex, vec2<i32>(x1, y0), face, 0).rgb;
    let c01 = textureLoad(tex, vec2<i32>(x0, y1), face, 0).rgb;
    let c11 = textureLoad(tex, vec2<i32>(x1, y1), face, 0).rgb;
    let a = mix(c00, c10, tx); let b = mix(c01, c11, tx);
    return mix(a, b, ty);
}

fn radicalInv(k: i32) -> f32 {
    var outv = 0.0; var weight = 0.5;
    var bits = u32(k);
    loop {
        if (bits == 0u) { break; }
        if ((bits & 1u) != 0u) { outv += weight; }
        bits = bits >> 1u;
        weight *= 0.5;
    }
    return outv;
}

fn basisT(n: vec3f, up: vec3f) -> vec3f {
    return norm3(cross(up, n));
}

fn ggxH(t: vec3f, b: vec3f, n: vec3f, a2: f32, u: f32, v: f32) -> vec3f {
    let phi = 2.0 * 3.141592653589793 * u;
    let denom = 1.0 + (a2 - 1.0) * v;
    let cosT = sqrt(clamp((1.0 - v) / denom, 0.0, 1.0));
    let sinT = sqrt(clamp(1.0 - cosT * cosT, 0.0, 1.0));
    let cp = cos(phi); let sp = sin(phi);
    return norm3(t * sinT * cp + b * sinT * sp + n * cosT);
}

fn bilinearEq(x0: i32, y0: i32, x1: i32, y1: i32, fx: f32, fy: f32) -> vec3f {
    let c00 = textureLoad(uEq, vec2<i32>(x0, y0), 0).rgb;
    let c10 = textureLoad(uEq, vec2<i32>(x1, y0), 0).rgb;
    let c01 = textureLoad(uEq, vec2<i32>(x0, y1), 0).rgb;
    let c11 = textureLoad(uEq, vec2<i32>(x1, y1), 0).rgb;
    let a = mix(c00, c10, fx); let b = mix(c01, c11, fx);
    return mix(a, b, fy);
}

@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
    let PI = 3.141592653589793;
    let fp = vec2<i32>(pos.xy);
    if (P.mode == 5u) {
        let ix = fp.x; let iy = fp.y;
        let rough = (f32(iy) + 0.5) / f32(P.size);
        let alpha = rough * rough;
        let a2 = alpha * alpha;
        let ndv = (f32(ix) + 0.5) / f32(P.size);
        let v = vec3f(sqrt(clamp(1.0 - ndv * ndv, 0.0, 1.0)), 0.0, ndv);
        var acc = vec2f(0.0);
        let samples = i32(P.samples);
        for (var k = 0; k < samples; k++) {
            let hu = (f32(k) + 0.5) / f32(samples);
            let hv = radicalInv(k);
            let h = ggxH(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0),
                vec3f(0.0, 0.0, 1.0), a2, hu, hv);
            let voh = clamp(dot(v, h), 0.0, 1.0);
            let l = 2.0 * voh * h - v;
            let ndl = max(l.z, 0.0);
            let ndh = select(0.0, h.z, h.z > 1e-4);
            if (ndl > 0.0 && ndh > 0.0) {
                let l2 = ndl * ndl; let v2 = ndv * ndv;
                let denom = ndl * sqrt(v2 * (1.0 - a2) + a2)
                          + ndv * sqrt(l2 * (1.0 - a2) + a2);
                let vis = 0.5 / denom;
                let f5 = 1.0 - voh;
                let f5_2 = f5 * f5;
                let f5_5 = f5_2 * f5_2 * f5;
                let contrib = 4.0 * vis * ndl * voh / ndh;
                acc.x += (1.0 - f5_5) * contrib;
                acc.y += f5_5 * contrib;
            }
        }
        return vec4f(acc / f32(samples), 0.0, 1.0);
    }
    let size = i32(P.size);
    let face = P.face;
    let x = fp.x;
    let y = fp.y;
    let u = (f32(x) + 0.5) / f32(size) * 2.0 - 1.0;
    let v = (f32(y) + 0.5) / f32(size) * 2.0 - 1.0;
    if (P.mode == 0u) {
        let d = faceDir(face, u, v);
        let phi = atan2(d.z, d.x);
        let ny = clamp(d.y, -1.0, 1.0);
        let theta = acos(ny);
        let eu = clamp(phi / (2.0 * PI) + 0.5, 0.0, 1.0);
        let ev = clamp(theta / PI, 0.0, 1.0);
        let tx = eu * P.eqW - 0.5;
        let ty = ev * P.eqH - 0.5;
        let x0f = floor(tx); let y0f = floor(ty);
        let fx = tx - x0f; let fy = ty - y0f;
        let w = i32(P.eqW); let h = i32(P.eqH);
        var x0 = i32(x0f);
        x0 = ((x0 % w) + w) % w;
        let x1 = (x0 + 1) % w;
        var y0 = i32(y0f);
        y0 = clamp(y0, 0, h - 1);
        var y1 = i32(y0f) + 1;
        y1 = clamp(y1, 0, h - 1);
        return vec4f(bilinearEq(x0, y0, x1, y1, fx, fy), 1.0);
    }
    let n = faceDir(face, u, v);
    if (P.mode == 1u) {
        let srcSize = i32(P.srcSize);
        let ratio = select(1, srcSize / size, srcSize > 0 && P.srcSize % P.size == 0u);
        var acc = vec3f(0.0);
        for (var sy = 0; sy < ratio; sy++) {
            let fy = (f32(y) + (f32(sy) + 0.5) / f32(ratio)) / f32(size) * 2.0 - 1.0;
            for (var sx = 0; sx < ratio; sx++) {
                let fx = (f32(x) + (f32(sx) + 0.5) / f32(ratio)) / f32(size) * 2.0 - 1.0;
                acc += cubeSample(uCubeA, srcSize, faceDir(face, fx, fy));
            }
        }
        return vec4f(acc / f32(ratio * ratio), 1.0);
    }
    if (P.mode == 2u) {
        let alpha = P.rough * P.rough;
        let alpha2 = alpha * alpha;
        let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.999);
        let t = basisT(n, up);
        let b = cross(n, t);
        var acc = vec3f(0.0);
        var wsum = 0.0;
        let samples = i32(P.samples);
        for (var k = 0; k < samples; k++) {
            let hu = f32(k) / f32(samples);
            let hv = radicalInv(k);
            let invq = 1.0 / (1.0 - hu + alpha2 * hu);
            let ndl = (1.0 - hu - alpha2 * hu) * invq;
            if (ndl > 0.0) {
                let phi = 2.0 * PI * hv;
                let sinT = 2.0 * alpha * sqrt(hu * (1.0 - hu)) * invq;
                let cp = cos(phi); let sp = sin(phi);
                let l = norm3(n * ndl + (t * cp + b * sp) * sinT);
                let c = cubeSample(uCubeA, i32(P.srcSize), l);
                acc += c * ndl;
                wsum += ndl;
            }
        }
        return vec4f(select(vec3f(0.0), acc / wsum, wsum > 0.0), 1.0);
    }
    if (P.mode == 3u) {
        let alpha = P.rough * P.rough;
        let alpha2 = alpha * alpha;
        let srcSize = i32(P.srcSize);
        let texel = 2.0 / f32(srcSize);
        var acc = vec3f(0.0);
        var wsum = 0.0;
        for (var sf = 0; sf < 3; sf++) {
            for (var sy = 0; sy < srcSize; sy++) {
                let uy = (f32(sy) + 0.5) * texel - 1.0;
                for (var sx = 0; sx < srcSize; sx++) {
                    let ux = (f32(sx) + 0.5) * texel - 1.0;
                    let dir = select(select(vec3f(ux, uy, 1.0), vec3f(ux, 1.0, uy), sf == 1),
                        vec3f(1.0, ux, uy), sf == 0);
                    let d2 = 1.0 + ux * ux + uy * uy;
                    let invd = 1.0 / sqrt(d2);
                    let raw = dot(n, dir);
                    let neg = raw < 0.0;
                    let ndl = abs(raw) * invd;
                    let td = select(dir, -dir, neg);
                    let denom = 1.0 + alpha2 + (alpha2 - 1.0) * ndl;
                    let w = ndl * invd * invd * invd / (denom * denom);
                    let c = cubeSample(uCubeA, srcSize, norm3(td));
                    acc += c * w;
                    wsum += w;
                }
            }
        }
        return vec4f(select(vec3f(0.0), acc / wsum, wsum > 0.0), 1.0);
    }
    let invPi = 1.0 / PI;
    let s = i32(P.srcSize);
    let du = 2.0 / f32(s);
    let domega = du * du;
    var acc = vec3f(0.0);
    let total = 6 * s * s;
    for (var i = 0; i < total; i++) {
        let face2 = i / (s * s);
        let rem = i - face2 * s * s;
        let y2 = rem / s;
        let x2 = rem - y2 * s;
        let u2 = (f32(x2) + 0.5) / f32(s) * 2.0 - 1.0;
        let v2 = (f32(y2) + 0.5) / f32(s) * 2.0 - 1.0;
        let q = 1.0 + u2 * u2 + v2 * v2;
        let ws = domega / (q * sqrt(q));
        let d = faceDir(face2, u2, v2);
        let c = dot(n, d);
        if (c > 0.0) {
            let texel = textureLoad(uCubeB, vec2<i32>(x2, y2), face2, 0).rgb;
            acc += texel * (c * ws * invPi);
        }
    }
    return vec4f(acc, 1.0);
}

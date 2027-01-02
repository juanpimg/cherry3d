// WGSL of the web runtime's flat-colour meshes (ambient + one directional
// light), matching the WebGL2 program of the JS bridge output for output.
//
// Per-draw data lives in one read-only storage array indexed by
// `instance_index`; its 128-byte element is the runtime's 32-word draw record
// (model, normal matrix, colour, mesh id, blend flag, geometry id), so the
// records are uploaded verbatim. Store records are 64 bytes (4 vec4): the
// affine model in three and colour/draw index in the fourth.
struct Frame {
    vp: mat4x4f, light_dir: vec4f, light_color: vec4f, ambient: vec4f, view: mat4x4f,
    tpar: vec4f, screen: vec4f, ssr_rough: f32, eye_x: f32, eye_y: f32, eye_z: f32,
};
struct Draw { model: mat4x4f, n: array<f32, 9>, color: array<f32, 4>, mesh: u32, blend: u32, geom: u32 };
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> draws: array<Draw>;
@group(0) @binding(2) var<storage, read> light_data: array<vec4f>;
@group(0) @binding(3) var<storage, read> shadow_vp: array<mat4x4f>;
@group(0) @binding(4) var<storage, read> shadow_par: array<vec4f>;
@group(0) @binding(5) var smap: texture_depth_2d;
@group(0) @binding(6) var<storage, read> store_records: array<vec4f>;
override LIT: u32 = 0u;
// Set when a punctual light casts shadows; the lookup costs registers even
// on lights that skip it.
override PSHADOW: u32 = 1u;
struct V {
    @builtin(position) pos: vec4f,
    @location(0) normal: vec3f,
    @location(1) @interpolate(flat) color: vec4f,
    @location(2) world: vec3f,
};
// Flat variant (LIT=0, no post or shadows): two varyings only, no world.
struct VFlat {
    @builtin(position) pos: vec4f,
    @location(0) normal: vec3f,
    @location(1) @interpolate(flat) color: vec4f,
};
@vertex fn vs_flat(@location(0) position: vec3f, @location(1) normal: vec3f,
                   @builtin(instance_index) i: u32) -> VFlat {
    let m = draws[i].model;
    let n = mat3x3f(
        draws[i].n[0], draws[i].n[1], draws[i].n[2],
        draws[i].n[3], draws[i].n[4], draws[i].n[5],
        draws[i].n[6], draws[i].n[7], draws[i].n[8]);
    var o: VFlat;
    o.normal = n * normal;
    o.color = vec4f(draws[i].color[0], draws[i].color[1], draws[i].color[2], draws[i].color[3]);
    o.pos = frame.vp * (m * vec4f(position, 1.0));
    return o;
}
@vertex fn vs_inst_flat(@location(0) position: vec3f, @location(1) normal: vec3f,
                        @location(2) a0: vec4f, @location(3) a1: vec4f, @location(4) a2: vec4f,
                        @location(5) a6: vec4f) -> VFlat {
    let a = a0.xyz;
    let b = vec3f(a0.w, a1.xy);
    let c = vec3f(a1.zw, a2.x);
    let m = mat4x4f(vec4f(a, 0.0), vec4f(a0.w, a1.xy, 0.0),
                    vec4f(a1.zw, a2.x, 0.0), vec4f(a2.yzw, 1.0));
    var o: VFlat;
    let cof = mat3x3f(cross(b, c), cross(c, a), cross(a, b));
    let det = dot(a, cross(b, c));
    o.normal = cof * normal * select(1.0, -1.0, det < 0.0);
    o.color = a6;
    o.pos = frame.vp * (m * vec4f(position, 1.0));
    return o;
}
@vertex fn vs_indirect_flat(@location(0) position: vec3f, @location(1) normal: vec3f,
                            @location(9) @interpolate(flat) slot: u32) -> VFlat {
    let base = slot * 4u;
    let a0 = store_records[base];
    let a1 = store_records[base + 1u];
    let a2 = store_records[base + 2u];
    let a = a0.xyz;
    let b = vec3f(a0.w, a1.xy);
    let c = vec3f(a1.zw, a2.x);
    let m = mat4x4f(vec4f(a, 0.0), vec4f(a0.w, a1.xy, 0.0),
                    vec4f(a1.zw, a2.x, 0.0), vec4f(a2.yzw, 1.0));
    var o: VFlat;
    let cof = mat3x3f(cross(b, c), cross(c, a), cross(a, b));
    let det = dot(a, cross(b, c));
    o.normal = cof * normal * select(1.0, -1.0, det < 0.0);
    o.color = store_records[base + 3u];
    o.pos = frame.vp * (m * vec4f(position, 1.0));
    return o;
}
fn flat_rgb(v: VFlat) -> vec3f {
    let n = normalize(v.normal);
    let d = max(dot(n, normalize(frame.light_dir.xyz)), 0.0);
    return v.color.rgb * (frame.ambient.rgb + frame.light_color.rgb * d);
}
@fragment fn fs_flat(v: VFlat) -> @location(0) vec4f {
    return vec4f(clamp(flat_rgb(v), vec3f(0.0), vec3f(1.0)), v.color.a);
}
@vertex fn vs(@location(0) position: vec3f, @location(1) normal: vec3f,
              @builtin(instance_index) i: u32) -> V {
    return shade(position, normal, i);
}
// One record of the mesh store: the affine model matrix packed in three vec4,
// the three columns of the normal matrix and the colour.
fn shade(position: vec3f, normal: vec3f, i: u32) -> V {
    let m = draws[i].model;
    let n = mat3x3f(
        draws[i].n[0], draws[i].n[1], draws[i].n[2],
        draws[i].n[3], draws[i].n[4], draws[i].n[5],
        draws[i].n[6], draws[i].n[7], draws[i].n[8]);
    var o: V;
    o.normal = n * normal;
    o.color = vec4f(draws[i].color[0], draws[i].color[1], draws[i].color[2], draws[i].color[3]);
    let world = m * vec4f(position, 1.0);
    o.world = world.xyz;
    o.pos = frame.vp * world;
    return o;
}

@vertex fn vs_inst(@location(0) position: vec3f, @location(1) normal: vec3f,
                   @location(2) a0: vec4f, @location(3) a1: vec4f, @location(4) a2: vec4f,
                   @location(5) a6: vec4f) -> V {
    let a = a0.xyz;
    let b = vec3f(a0.w, a1.xy);
    let c = vec3f(a1.zw, a2.x);
    let m = mat4x4f(vec4f(a, 0.0), vec4f(a0.w, a1.xy, 0.0),
                    vec4f(a1.zw, a2.x, 0.0), vec4f(a2.yzw, 1.0));
    var o: V;
    // Cofactor of the affine basis: the inverse transpose up to a positive
    // scale, which the fragment normalisation removes. Cheaper than reading a
    // precomputed normal matrix per vertex.
    let cof = mat3x3f(cross(b, c), cross(c, a), cross(a, b));
    let det = dot(a, cross(b, c));
    o.normal = cof * normal * select(1.0, -1.0, det < 0.0);
    o.color = a6;
    let world = m * vec4f(position, 1.0);
    o.world = world.xyz;
    o.pos = frame.vp * world;
    return o;
}

// GPU-driven draw: `slot` comes from the compacted visible list written by the
// cull compute pass; the 64-byte record lives in `store_records` (4 vec4/slot).
@vertex fn vs_indirect(@location(0) position: vec3f, @location(1) normal: vec3f,
                       @location(9) @interpolate(flat) slot: u32) -> V {
    let base = slot * 4u;
    let a0 = store_records[base];
    let a1 = store_records[base + 1u];
    let a2 = store_records[base + 2u];
    let a = a0.xyz;
    let b = vec3f(a0.w, a1.xy);
    let c = vec3f(a1.zw, a2.x);
    let m = mat4x4f(vec4f(a, 0.0), vec4f(a0.w, a1.xy, 0.0),
                    vec4f(a1.zw, a2.x, 0.0), vec4f(a2.yzw, 1.0));
    var o: V;
    let cof = mat3x3f(cross(b, c), cross(c, a), cross(a, b));
    let det = dot(a, cross(b, c));
    o.normal = cof * normal * select(1.0, -1.0, det < 0.0);
    o.color = store_records[base + 3u];
    let world = m * vec4f(position, 1.0);
    o.world = world.xyz;
    o.pos = frame.vp * world;
    return o;
}
fn srgb(c: vec3f) -> vec3f {
    return select(1.055 * pow(c, vec3f(0.4166666667)) - 0.055,
                  c * 12.92, c <= vec3f(0.0031308));
}
fn lit_rgb(v: V) -> vec3f {
    let n = normalize(v.normal);
    let d = max(dot(n, normalize(frame.light_dir.xyz)), 0.0);
    return v.color.rgb * (frame.ambient.rgb + frame.light_color.rgb * d);
}
// ---- Punctual and cascade lighting of GLSL_WEB_LIGHTS_DECL / _LOOP ----
fn lit_pow4(x: f32) -> f32 { let y = x * x; return y * y; }
fn lit_tap(at: vec2i, hi: vec2i, reference: f32) -> f32 {
    return select(0.0, 1.0, reference <= textureLoad(smap, clamp(at, vec2i(0), hi), 0));
}
fn lit_shadow_pcf(sp: vec4f, origin: vec2f, scale: f32, bias: f32) -> f32 {
    let sc = sp.xyz / sp.w;
    if abs(sc.x) > 1.0 || abs(sc.y) > 1.0 || sc.z < 0.0 || sc.z > 1.0 { return 1.0; }
    let size = vec2f(textureDimensions(smap));
    let p = vec2f((origin.x + (sc.x * 0.5 + 0.5) * scale) * size.x,
                  (1.0 - origin.y - scale + (0.5 - sc.y * 0.5) * scale) * size.y);
    let off = vec2f(scale * max(shadow_par[0].y, 1.0));
    let reference = sc.z * 0.5 + 0.5 - bias;
    let hi = vec2i(size) - vec2i(1);
    // A full 512 slot at the default radius reads the four texels around p.
    // Point faces are smaller: a texel-wide footprint would cross faces.
    let linear = off.x == 0.5;
    let lo = select(p - off, p - vec2f(0.5), linear);
    let up = select(p + off, p + vec2f(0.5), linear);
    let s00 = lit_tap(vec2i(lo), hi, reference);
    let s10 = lit_tap(vec2i(vec2f(up.x, lo.y)), hi, reference);
    let s01 = lit_tap(vec2i(vec2f(lo.x, up.y)), hi, reference);
    let s11 = lit_tap(vec2i(up), hi, reference);
    // Bilinear comparison, as in the GL shader.
    if linear {
        let w = fract(lo);
        return mix(mix(s00, s10, w.x), mix(s01, s11, w.x), w.y);
    }
    let corners = s00 + s10 + s01 + s11;
    if off.x < 0.5 && (corners == 0.0 || corners == 4.0) { return corners * 0.25; }
    return (corners + lit_tap(vec2i(p), hi, reference)
        + lit_tap(vec2i(p - vec2f(off.x, 0.0)), hi, reference)
        + lit_tap(vec2i(p + vec2f(off.x, 0.0)), hi, reference)
        + lit_tap(vec2i(p - vec2f(0.0, off.y)), hi, reference)
        + lit_tap(vec2i(p + vec2f(0.0, off.y)), hi, reference)) / 9.0;
}
fn lit_cascade_sample(world: vec3f, c: i32) -> f32 {
    return lit_shadow_pcf(shadow_vp[c] * vec4f(world, 1.0), vec2f(f32(c) * 0.5, 0.0),
        0.5, shadow_par[0].x);
}
fn lit_directional_shadow(world: vec3f, cp: vec3f) -> f32 {
    if shadow_par[1].z < 0.5 || shadow_par[0].w < 0.5 { return 1.0; }
    let depth = dot(world - cp, shadow_par[4].xyz) / shadow_par[4].w;
    let s0 = lit_cascade_sample(world, 0);
    if shadow_par[1].z < 1.5 { return s0; }
    let split = shadow_par[1].x;
    let margin = max(0.25 * split * split, 0.005);
    let fade = smoothstep(split - margin * 0.5, split + margin * 0.5, depth);
    let s1 = lit_cascade_sample(world, 1);
    return clamp((mix(s0, s1, fade) - 0.03) * 1.03, 0.0, 1.0);
}
fn lit_punctual_shadow(world: vec3f, light_pos: vec3f, kind: f32, slot: f32) -> f32 {
    if kind < 0.5 { return 1.0; }
    if kind < 1.5 {
        if shadow_par[2].w < 0.5 { return 1.0; }
        let s = i32(slot + 0.5);
        if s < 0 || s > 3 { return 1.0; }
        let us = u32(s);
        let scale = max(shadow_par[2].y, 0.25);
        let origin = select(vec2f(f32(us & 1u) * 0.25, 0.5 + f32(us >> 1u) * 0.25),
            vec2f(0.0, 0.5), scale > 0.375);
        return lit_shadow_pcf(shadow_vp[2u + us] * vec4f(world, 1.0),
            origin, scale, shadow_par[2].x);
    }
    if shadow_par[3].w < 0.5 { return 1.0; }
    let d = world - light_pos;
    let ad = abs(d);
    var face = 0;
    if ad.x >= ad.y && ad.x >= ad.z { face = select(1, 0, d.x >= 0.0); }
    else if ad.y >= ad.x && ad.y >= ad.z { face = select(3, 2, d.y >= 0.0); }
    else { face = select(5, 4, d.z >= 0.0); }
    let origin = vec2f(0.5 + f32(face % 3) * (170.0 / 1024.0),
                      0.5 + f32(face / 3) * (170.0 / 1024.0));
    return lit_shadow_pcf(shadow_vp[6 + face] * vec4f(world, 1.0),
        origin, 170.0 / 1024.0, shadow_par[3].x);
}
fn lit_one(world: vec3f, n: vec3f, li: u32) -> vec3f {
    let lp = light_data[li];
    let lc4 = light_data[256u + li];
    let ld4 = light_data[512u + li];
    let lpar4 = light_data[768u + li];
    let lv = lp.xyz - world;
    let dist = length(lv);
    let l = lv / max(dist, 1e-6);
    // Decay 2 (the physical default) is d2 itself: no pow per light.
    var att = 1.0 / max(dist * dist, 0.01);
    if ld4.w != 2.0 { att = 1.0 / max(pow(dist, ld4.w), 0.01); }
    if lp.w > 0.0 {
        let wnd = clamp(1.0 - lit_pow4(dist / lp.w), 0.0, 1.0);
        att *= wnd * wnd;
    }
    if lc4.w > 0.5 {
        att *= smoothstep(lpar4.x, lpar4.y, dot(l, normalize(ld4.xyz)));
    }
    var irr = clamp(dot(n, l), 0.0, 1.0) * lc4.rgb * att;
    if PSHADOW != 0u { irr *= lit_punctual_shadow(world, lp.xyz, lpar4.z, lpar4.w); }
    return irr;
}
fn lit_all(world: vec3f, n: vec3f, frag: vec2f) -> vec3f {
    var lit = vec3f(0.0);
    let count = u32(frame.tpar.w + 0.5);
    if count == 0u { return lit; }
    if frame.tpar.z > 0.5 {
        let gl_frag = vec2f(frag.x, frame.screen.y - frag.y);
        let tile = vec2i(floor(gl_frag / frame.tpar.z));
        let tid = u32(clamp(tile.y, 0, i32(frame.tpar.y) - 1)) * u32(frame.tpar.x)
                + u32(clamp(tile.x, 0, i32(frame.tpar.x) - 1));
        let row = 4u + tid / 64u;
        let base = (tid % 64u) * 4u;
        let words = (count + 23u) / 24u;
        for (var w = 0u; w < words; w++) {
            var bits = u32(i32(light_data[row * 256u + base + w / 4u][w & 3u]));
            loop {
                if bits == 0u { break; }
                let low = bits & (~bits + 1u);
                bits ^= low;
                let li = w * 24u + (31u - countLeadingZeros(low));
                lit += lit_one(world, n, li);
            }
        }
    } else {
        for (var li = 0u; li < count; li++) {
            lit += lit_one(world, n, li);
        }
    }
    return lit;
}
fn lit_color(v: V, frag: vec2f) -> vec3f {
    let n = normalize(v.normal);
    let d = max(dot(n, normalize(frame.light_dir.xyz)), 0.0);
    var lit = frame.ambient.rgb + frame.light_color.rgb * d
            * lit_directional_shadow(v.world, vec3f(0.0)); // GL leaves `cp` at zero here.
    lit += lit_all(v.world, n, frag);
    return srgb(clamp(v.color.rgb * lit, vec3f(0.0), vec3f(1.0)));
}
@fragment fn fs(v: V) -> @location(0) vec4f {
    if LIT != 0u { return vec4f(lit_color(v, v.pos.xy), v.color.a); }
    return vec4f(clamp(lit_rgb(v), vec3f(0.0), vec3f(1.0)), v.color.a);
}
/// Linear HDR colour of the simple scene, used as input of the post chain.
@fragment fn fs_linear(v: V) -> @location(0) vec4f {
    if LIT != 0u { return vec4f(lit_color(v, v.pos.xy), v.color.a); }
    return vec4f(max(lit_rgb(v), vec3f(0.0)), v.color.a);
}
// ---- Standard (metallic-roughness) material of classic meshes: the terms of
// the WebGL2 `glsl_web_std_fs`. The draw record's blend word carries
// metalness and roughness as unorm8 in bytes 2 and 1.
struct VStd {
    @builtin(position) pos: vec4f,
    @location(0) normal: vec3f,
    @location(1) @interpolate(flat) color: vec4f,
    @location(2) world: vec3f,
    @location(3) @interpolate(flat) mr: vec2f,
};
@vertex fn vs_std(@location(0) position: vec3f, @location(1) normal: vec3f,
                  @builtin(instance_index) i: u32) -> VStd {
    return std_vertex(position, normal, i);
}
fn std_vertex(position: vec3f, normal: vec3f, i: u32) -> VStd {
    let v = shade(position, normal, i);
    let word = draws[i].blend;
    return VStd(v.pos, v.normal, v.color, v.world,
        vec2f(f32((word >> 16u) & 255u), f32((word >> 8u) & 255u)) / 255.0);
}
const RECIPROCAL_PI: f32 = 0.3183098861837907;
fn f_schlick(f0: vec3f, dot_vh: f32) -> vec3f {
    let fresnel = exp2((-5.55473 * dot_vh - 6.98316) * dot_vh);
    return f0 * (1.0 - fresnel) + vec3f(fresnel);
}
struct Surface { n: vec3f, v: vec3f, diffuse: vec3f, f0: vec3f, comp: vec3f, rough: f32 };
// Radiance of one light of irradiance `irr` arriving from `l`.
fn std_direct(s: Surface, l: vec3f, irr: vec3f) -> vec3f {
    var a2 = s.rough * s.rough;
    a2 *= a2;
    let h = normalize(l + s.v);
    let nl = clamp(dot(s.n, l), 0.0, 1.0);
    let nv = clamp(dot(s.n, s.v), 0.0, 1.0);
    let nh = clamp(dot(s.n, h), 0.0, 1.0);
    let vh = clamp(dot(s.v, h), 0.0, 1.0);
    let smith = 0.5 / max(nl * sqrt(a2 + (1.0 - a2) * nv * nv)
        + nv * sqrt(a2 + (1.0 - a2) * nl * nl), 1e-6);
    let denom = nh * nh * (a2 - 1.0) + 1.0;
    let ggx = RECIPROCAL_PI * a2 / max(denom * denom, 1e-12);
    let specular = f_schlick(s.f0, vh) * (smith * ggx) * s.comp;
    let diffuse = s.diffuse * RECIPROCAL_PI * (1.0 - f_schlick(vec3f(0.04), vh));
    return irr * (specular + diffuse);
}
// `lit_one` returns the irradiance including N.L, and zero facing away.
fn std_light(s: Surface, world: vec3f, li: u32) -> vec3f {
    let irr = lit_one(world, s.n, li);
    if all(irr == vec3f(0.0)) { return irr; }
    return std_direct(s, normalize(light_data[li].xyz - world), irr);
}
fn std_punctual(s: Surface, world: vec3f, frag: vec2f) -> vec3f {
    var out = vec3f(0.0);
    let count = u32(frame.tpar.w + 0.5);
    if count == 0u { return out; }
    if frame.tpar.z > 0.5 {
        let gl_frag = vec2f(frag.x, frame.screen.y - frag.y);
        let tile = vec2i(floor(gl_frag / frame.tpar.z));
        let tid = u32(clamp(tile.y, 0, i32(frame.tpar.y) - 1)) * u32(frame.tpar.x)
                + u32(clamp(tile.x, 0, i32(frame.tpar.x) - 1));
        let row = 4u + tid / 64u;
        let base = (tid % 64u) * 4u;
        let words = (count + 23u) / 24u;
        for (var w = 0u; w < words; w++) {
            var bits = u32(i32(light_data[row * 256u + base + w / 4u][w & 3u]));
            loop {
                if bits == 0u { break; }
                let low = bits & (~bits + 1u);
                bits ^= low;
                out += std_light(s, world, w * 24u + (31u - countLeadingZeros(low)));
            }
        }
    } else {
        for (var li = 0u; li < count; li++) { out += std_light(s, world, li); }
    }
    return out;
}
fn std_multiscatter(fab: vec2f, f0: vec3f) -> array<vec3f, 2> {
    let ess = f0 * fab.x + vec3f(fab.y);
    let ems = 1.0 - fab.x - fab.y;
    let favg = f0 + (vec3f(1.0) - f0) * 0.047619;
    return array<vec3f, 2>(ess, ess * favg / max(vec3f(1.0) - ems * favg, vec3f(1e-6)) * ems);
}
fn std_rgb(v: VStd) -> vec3f {
    let n = normalize(v.normal);
    let metal = v.mr.x;
    let dxy = max(abs(dpdx(n)), abs(dpdy(n)));
    let rough = min(max(v.mr.y, 0.045) + max(max(dxy.x, dxy.y), dxy.z), 1.0);
    let diffuse = v.color.rgb * (1.0 - metal);
    let f0 = mix(vec3f(0.04), v.color.rgb, metal);
    let eye = vec3f(frame.eye_x, frame.eye_y, frame.eye_z);
    let view_dir = normalize(eye - v.world);
    let nv = clamp(dot(n, view_dir), 0.0, 1.0);
    // Analytic fit of the DFG LUT.
    let fit = rough * vec4f(-1.0, -0.0275, -0.572, 0.022) + vec4f(1.0, 0.0425, 1.04, -0.04);
    let a004 = min(fit.x * fit.x, exp2(-9.28 * nv)) * fit.x + fit.y;
    let dfg = vec2f(-1.04, 1.04) * a004 + fit.zw;
    let comp = 1.0 + f0 * (1.0 / max(dfg.x + dfg.y, 1e-4) - 1.0);
    let s = Surface(n, view_dir, diffuse, f0, comp, rough);
    let l = normalize(frame.light_dir.xyz);
    var irr = clamp(dot(n, l), 0.0, 1.0) * frame.light_color.rgb;
    if LIT != 0u { irr *= lit_directional_shadow(v.world, eye); }
    var out = std_direct(s, l, irr);
    if LIT != 0u { out += std_punctual(s, v.world, v.pos.xy); }
    // Hemisphere ambient of the no-environment glTF path.
    let sky = frame.ambient.rgb * 1.25;
    let ground = frame.ambient.rgb * 0.45;
    let reflected = normalize(mix(reflect(-view_dir, n), n, pow(rough, 4.0)));
    let d = std_multiscatter(dfg, vec3f(0.04));
    let m = std_multiscatter(dfg, v.color.rgb);
    let single = mix(d[0], m[0], metal);
    let multi = mix(d[1], m[1], metal);
    out += mix(ground, sky, n.y * 0.5 + 0.5) * diffuse * (1.0 - single - multi);
    out += mix(ground, sky, reflected.y * 0.5 + 0.5) * (single + multi);
    return max(out, vec3f(0.0));
}
@fragment fn fs_std(v: VStd) -> @location(0) vec4f {
    return vec4f(srgb(min(std_rgb(v), vec3f(1.0))), v.color.a);
}
@fragment fn fs_std_linear(v: VStd) -> @location(0) vec4f {
    return vec4f(std_rgb(v), v.color.a);
}
// ---- Colour texture of the built-in shapes, as three.js lays it out, from the
// object position: `map_shape` holds the shape kind and its size. v runs down.
@group(1) @binding(0) var map_tex: texture_2d<f32>;
@group(1) @binding(1) var map_smp: sampler;
@group(1) @binding(2) var<uniform> map_shape: vec4f;
struct VMap {
    @builtin(position) pos: vec4f,
    @location(0) normal: vec3f,
    @location(1) @interpolate(flat) color: vec4f,
    @location(2) world: vec3f,
    @location(3) @interpolate(flat) mr: vec2f,
    @location(4) local: vec3f,
    @location(5) @interpolate(flat) face: vec3f,
};
@vertex fn vs_map(@location(0) position: vec3f, @location(1) normal: vec3f,
                  @builtin(instance_index) i: u32) -> VMap {
    let v = std_vertex(position, normal, i);
    return VMap(v.pos, v.normal, v.color, v.world, v.mr, position, normal);
}
fn map_uv(p: vec3f, face: vec3f) -> vec2f {
    if map_shape.x > 0.5 && map_shape.x < 1.5 {
        let d = normalize(p);
        let u = atan2(d.z, -d.x) * 0.15915494309189535;
        let u1 = fract(u);
        let u2 = fract(u + 0.5) - 0.5;
        // The seam: take the branch whose derivative does not jump.
        return vec2f(select(u2, u1, fwidth(u1) <= fwidth(u2) + 1e-6),
            acos(clamp(d.y, -1.0, 1.0)) * 0.3183098861837907);
    }
    let size = select(map_shape.yzw, vec3f(map_shape.yz, 1.0), map_shape.x > 1.5);
    let q = p / size;
    let n = abs(face);
    var uv = vec2f(sign(face.z) * q.x, -q.y);
    if n.x > 0.5 { uv = vec2f(-sign(face.x) * q.z, -q.y); }
    else if n.y > 0.5 { uv = vec2f(q.x, sign(face.y) * q.z); }
    return uv + 0.5;
}
fn map_std(v: VMap) -> VStd {
    let texel = textureSample(map_tex, map_smp, map_uv(v.local, v.face));
    return VStd(v.pos, v.normal, v.color * texel, v.world, v.mr);
}
@fragment fn fs_map(v: VMap) -> @location(0) vec4f {
    let s = map_std(v);
    return vec4f(srgb(min(std_rgb(s), vec3f(1.0))), s.color.a);
}
@fragment fn fs_map_linear(v: VMap) -> @location(0) vec4f {
    let s = map_std(v);
    return vec4f(std_rgb(s), s.color.a);
}
/// View-space normal pre-pass for SSAO/SSR (RGB = n * 0.5 + 0.5, A = roughness).
@fragment fn fs_normal(v: V, @builtin(front_facing) front: bool) -> @location(0) vec4f {
    var n = normalize(mat3x3f(frame.view[0].xyz, frame.view[1].xyz, frame.view[2].xyz)
                    * normalize(v.normal));
    if !front { n = -n; }
    return vec4f(n * 0.5 + 0.5, clamp(frame.ssr_rough, 0.0, 1.0));
}

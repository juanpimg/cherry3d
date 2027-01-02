import type { Bridge } from './index.js';

/** Linear fog from `near` to `far` (1 and 1000 by default) or, with `density`,
 *  exponential squared. `color` defaults to `light.clear`. The background is
 *  not fogged, and transparent surfaces take the fog of what is behind them. */
export type FogSpec = {
  color?: [number, number, number];
  near?: number;
  far?: number;
  density?: number;
};

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
/** Linear RGBA array `[r, g, b]` / `[r, g, b, a]`, or a number/`'#rrggbb'`
 *  sRGB colour converted to linear (three.js `Color.setHex` semantics). */
export type Color = Vec3 | [number, number, number, number] | number | string;
/** Units are world units, Y is up, the system is right-handed, angles are radians. */
export type CameraSpec = { position?: Vec3; target?: Vec3; fov?: number; near?: number; far?: number;
  /** World height of an orthographic view (like three.js `top - bottom`); 0 is perspective. */
  orthoHeight?: number };
export type LightSpec = {
  /** `true` is `cascades: 2`. */
  shadows?: boolean;
  ambient?: Vec3;
  /** Direction from the surface towards the light (e.g. `[0.4, 0.8, 0.5]`). */
  direction?: Vec3;
  color?: Vec3;
  clear?: Vec3;
  /** Directional shadow cascades (0..2); requires the full runtime. */
  cascades?: number;
  /** HDR environment intensity; requires the full or glTF runtime. */
  envIntensity?: number;
};
export type PointLightSpec = {
  position?: Vec3;
  /** Direction the spot shines (default `[0, -1, 0]`, like three.js SpotLight).
   *  Incompatible with the initial 0.1.0 API, which stored target->light. */
  direction?: Vec3;
  color?: Vec3;
  range?: number;
  spot?: boolean;
  coneCos?: number;
  penumbraCos?: number;
  /** Up to 4 spot shadows and 1 point shadow fit the atlas (C3D-0085). */
  shadow?: boolean;
};
export type GeometrySpec =
  | number
  | { box: Vec3 }
  | { sphere: [radius?: number, widthSegments?: number, heightSegments?: number] }
  | { plane: Vec2 }
  | { custom: { positions: Float32Array | number[]; normals: Float32Array | number[];
      indices: Uint32Array | number[] } }; // shared 8192 f32 / 6144 u32 scratch
/** Same meaning and defaults as three.js `MeshStandardMaterial`. */
export type StandardMaterialSpec = {
  color?: Color;
  /** 0..1, default 1. */
  roughness?: number;
  /** 0..1, default 0. */
  metalness?: number;
  /** Colour texture from `app.texture()`; box, sphere and plane only. */
  map?: number;
};
/** Unknown options throw. `geometry` or one of `box`/`sphere`/`plane`/`custom`;
 *  the default is a 1x1x1 box. A plane lies in XY facing +Z: rotate it by
 *  `[-Math.PI / 2, 0, 0]` to make a floor. Rotation order is YXZ. */
export type GltfModel = {
  url: string | URL;
  position?: Vec3;
  /** Radians, in the YXZ order of meshes. */
  rotation?: Vec3;
  scale?: number | Vec3;
};
export type MeshSpec = {
  geometry?: GeometrySpec;
  material?: number;
  color?: Color;
  /** Either one makes a standard (metallic-roughness) material; full runtime. */
  roughness?: number;
  metalness?: number;
  /** Id from `await app.texture(url)`; in `createScene` objects, the URL. */
  map?: number | string;
  size?: Vec3;
  box?: Vec3;
  sphere?: [radius?: number, widthSegments?: number, heightSegments?: number];
  plane?: Vec2;
  /** `[width, depth]`: a plane that is already horizontal. */
  floor?: Vec2;
  custom?: { positions: Float32Array | number[]; normals: Float32Array | number[];
    indices: Uint32Array | number[] };
  position?: Vec3;
  rotation?: Vec3;
  scale?: Vec3;
  matrix?: ArrayLike<number>;
  visible?: boolean;
};
export type InstancesSpec = {
  /** Geometry id or spec; `{ box: [1, 1, 1] }` by default. */
  geometry?: GeometrySpec;
  /** Default material id, or a new material with `color` is created. */
  material?: number;
  color?: Color;
  /** Integer 0..1048576 (MeshStore capacity). */
  count?: number;
};
export type PostSpec = {
  hdr?: boolean;
  bloom?: boolean;
  ssao?: boolean;
  fxaa?: boolean;
  taa?: boolean;
  dof?: boolean;
  msaa?: boolean;
  tonemap?: 'neutral' | 'aces' | 'agx' | number;
  exposure?: number;
  bloomThreshold?: number;
  bloomStrength?: number;
  ssaoIntensity?: number;
};
/** One entry of `createScene({ objects })`: a `MeshSpec`, plus a name, or many
 *  copies of one shape through `positions`. */
export type ObjectSpec = MeshSpec & {
  name?: string;
  /** One instance per position (no `position`); `colors` is optional. */
  positions?: Vec3[];
  colors?: Color[];
};
export type SceneOptions = {
  /** The whole scene as data. Without `camera.position` the camera frames it. */
  objects?: ObjectSpec[];
  /** Point and spot lights; `light` is the ambient and directional one. */
  lights?: (PointLightSpec & { name?: string })[];
  /** Defaults to `./dist/cherry3d-<variant>.wasm` next to this module. */
  wasmUrl?: string | URL;
  /** glTF 2.0 GLB loaded before the first frame. */
  /** One model, or several with their own transform (combined in the browser). */
  gltf?: string | URL | GltfModel | Array<string | URL | GltfModel>;
  /** Equirectangular HDR environment loaded before the first frame. */
  env?: string | URL;
  backend?: 'webgl2' | 'webgpu';
  camera?: CameraSpec;
  light?: LightSpec;
  post?: PostSpec;
  fog?: FogSpec;
  /** A count, or `true` to only load the runtime for `app.crowd()`. */
  crowd?: boolean | number | { count: number; flags?: number };
  /** Loads the full runtime for `app.instances()`. */
  instances?: boolean;
  /** Loads the full runtime for materials with `roughness` / `metalness`. */
  standard?: boolean;
  /** Loads the full runtime for `app.pointLight()`. */
  pointLight?: boolean;
  animate?: (time: number, app: Cherry3D) => void;
  /** A function, or `true` to only load the runtime and assign `app.onPick` later. */
  onPick?: boolean | ((meshId: number | null, name?: string) => void);
  autoStart?: boolean;
};
export type AxisVec3 = [number, number, number] & { x: number; y: number; z: number;
  set(x: number | Vec3, y?: number, z?: number): AxisVec3 };
export interface MeshReport {
  id: number;
  name?: string;
  visible: boolean;
  onScreen: boolean;
  /** Why it is off screen, e.g. `'behind the camera'`. */
  where?: string;
  /** Projected bounds in CSS pixels. */
  rect?: { x: number; y: number; width: number; height: number };
}
export interface SceneReport {
  /** `true` when `problems` is empty. */
  ok: boolean;
  /** What is wrong and what to change, in plain English. */
  problems: string[];
  canvas: { width: number; height: number };
  backend: 'webgpu' | 'webgl2';
  camera: { position: Vec3; target: Vec3; fov: number; near: number; far: number; orthoHeight: number };
  /** Share of the canvas that is not background, 0..1. */
  drawnFraction: number;
  /** Average sRGB color of what is drawn. */
  averageColor: Vec3 | null;
  /** Meshes made with `app.mesh()`; GLB nodes and instances are not listed. */
  meshes: MeshReport[];
  instances: number;
}

export interface MeshHandle {
  readonly id: number;
  /** Mutable; `position.x = 1` and `position[1] = 1` update the matrix. */
  position: AxisVec3;
  rotation: AxisVec3;
  scale: AxisVec3;
  visible: boolean;
  /** 16 column-major f32 words (model matrix). Read returns a copy. */
  matrix: ArrayLike<number>;
  setColor(color: Color): void;
  /** Frees the slot and its unused geometry/material. Old handles throw on use. */
  dispose(): void;
}
export interface InstancesHandle {
  readonly count: number;
  readonly geometry: number;
  readonly material: number;
  /** 16 column-major matrix words (same layout as `THREE.Matrix4.elements`). */
  setMatrix(index: number, matrix: ArrayLike<number>): void;
  /**
   * `setMatrix` for `matrices.length / 16` consecutive instances from `start`,
   * much faster than one call each. Nothing is written if any value is invalid.
   */
  setMatrices(start: number, matrices: ArrayLike<number>): void;
  /** Per-instance linear RGBA; hex strings/numbers convert from sRGB. */
  setColor(index: number, color: Color): void;
  /** Removes this range from the MeshStore; later handles shift down. */
  dispose(): void;
}
export interface Camera {
  get position(): AxisVec3;
  set position(value: Vec3);
  get target(): AxisVec3;
  set target(value: Vec3);
  /** Moves the camera so that every mesh is in view. */
  fit(options?: { target?: Vec3 }): void;
  /** Same as assigning `target`: turns the camera without moving it. */
  lookAt(x: number | Vec3, y?: number, z?: number): void;
  /** Vertical field of view in radians, `(0, π)`; degrees are rejected clearly. */
  fov: number;
  near: number;
  far: number;
  /** > 0 switches to an orthographic camera (not with `ssao`/`dof`). */
  orthoHeight: number;
  set(spec: CameraSpec): void;
}
/** Thin typed view of the wasm state. All scene logic stays in Blood. */
export interface Cherry3D {
  readonly bridge: Bridge;
  readonly backend?: 'webgpu' | 'webgl2';
  readonly frames: number;
  sf(): Float32Array;
  si(): Uint32Array;
  df(): Float32Array;
  /** Explicit geometry stays pinned until `disposeGeometry(id)`. */
  geometry(spec: GeometrySpec): number;
  /** Loads an image as a colour texture (full runtime); pass the id as `map`. */
  texture(source: string | ImageBitmapSource): Promise<number>;
  /** Explicit material stays pinned until `disposeMaterial(id)`. */
  material(color?: Color | StandardMaterialSpec): number;
  /** Built-in geometries are shared; mesh dispose frees only implicit resources. */
  mesh(spec?: MeshSpec): MeshHandle;
  /** InstancedMesh equivalent backed by the Blood MeshStore (full runtime). */
  instances(spec?: InstancesSpec): InstancesHandle;
  /** Frees an explicit geometry; throws if a mesh/instances handle still uses it. */
  disposeGeometry(id: number): void;
  /** Frees an explicit material; throws if a mesh/instances handle still uses it. */
  disposeMaterial(id: number): void;
  light(spec?: LightSpec): void;
  pointLight(spec?: PointLightSpec): number;
  /** Changes only the given fields of the light returned by `pointLight`. */
  updatePointLight(id: number, spec: PointLightSpec): void;
  /** Removes a light; the ids of the others stay valid. */
  removePointLight(id: number): void;
  camera: Camera;
  /** Stress scene in the MeshStore; changing n reuses resources, 0 clears it. */
  crowd(count: number, flags?: number): void;
  /** Integer clip index in `0..clipCount-1`. */
  clip: number;
  readonly clipCount: number;
  post: PostSpec;
  /** Distance fog; `null` removes it. */
  fog: FogSpec | null;
  animate?: (time: number, app: Cherry3D) => void;
  onPick?: (meshId: number | null) => void;
  /** Runs the animation callback and exactly one JS->wasm frame call. */
  frame(time?: number): object;
  pause(): void;
  resume(): void;
  /** Finite positive CSS width/height; backing store follows on next frame. */
  resize(width: number, height: number): void;
  /** Idempotent; frame()/resume() afterwards throw a clear error. */
  dispose(): void;
  whenReady(): Promise<void>;
  /** Checks that the scene is actually visible. Call it after building the
   *  scene; `report.problems` says what to fix. */
  inspect(): Promise<SceneReport>;
  /** The mesh or instances handle, or light id, of a named object. */
  get(name: string): any;
}

/** Mounts a scene on `canvas` with relative wasm/worker URLs and no bundler config.
 *  Plain `createScene(canvas)` loads the minimal core variant: point lights,
 *  post-processing, crowd and instances throw a clear error telling which
 *  option to pass (`{ pointLight: true }`, `{ post: true }`, `{ crowd: true }`,
 *  `{ instances: true }`). The app is also stored as `canvas.cherry3dApp`,
 *  which is how the `cherry3d-check` command finds it. */
export function createScene(canvas: HTMLCanvasElement, options?: SceneOptions): Promise<Cherry3D>;

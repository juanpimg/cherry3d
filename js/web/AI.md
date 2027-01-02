# cherry3d en la web: guía para una IA

Todo lo necesario para montar una escena 3D y comprobarla, sin leer el resto del
repositorio. Los tipos completos están en [`api.d.ts`](api.d.ts).

## 1. Preparar

El paquete todavía no está en npm. Desde el repositorio de cherry3d (necesita
Blood 0.0.30 y `wasm-ld`):

```sh
sh js/web/build.sh && (cd js/web && npm pack)
```

En tu proyecto:

```sh
npm install ./cherry3d-web-0.1.0.tgz
```

Con Vite se importa `@cherry3d/web/api` tal cual. Con HTML servido sin bundler,
importa `/node_modules/@cherry3d/web/api.js`. La página se sirve por HTTP, no se
abre como `file://`.

## 2. La escena entera como datos

Es la forma recomendada: una llamada, sin opciones de carga ni cálculos de
cámara. El runtime se elige solo y, sin `camera.position`, la cámara encuadra
lo que haya (el suelo no cuenta).

```js
const app = await createScene(canvas, {
  light: { shadows: true },
  objects: [
    { floor: [8, 8], color: '#888888' },
    { name: 'ball', sphere: [0.6], color: '#3366ff', position: [-1, 0.9, 0] },
    { name: 'trees', box: [0.2, 1, 0.2], color: '#228833', positions: [[1, 0.5, 0], [2, 0.5, -1]] },
  ],
  lights: [{ position: [2, 3, 2], color: '#88ddff', spot: true, shadow: true }],
});
app.animate = seconds => { app.get('ball').position.y = 0.9 + Math.sin(seconds) * 0.2; };
```

- Forma de cada objeto: `box: [ancho, alto, fondo]`, `sphere: [radio]`,
  `plane: [ancho, alto]`, `floor: [ancho, fondo]` o `custom`.
- `positions` crea muchas copias instanciadas (`colors`, una por posición).
- `app.get(nombre)` devuelve la malla, las instancias o el id de la luz.
- `app.camera.fit()` vuelve a encuadrar cuando cambie la escena.

## 3. Reglas

- Lo que no esté en `objects` se añade después con `app.mesh()`,
  `app.instances()` y `app.pointLight()`. No hay `Scene`, `Renderer`,
  `scene.add` ni bucle de render: dibuja solo.
- El canvas necesita tamaño en CSS (`style="width:100vw;height:100vh"`).
- Y hacia arriba, ángulos en **radianes** (también `fov`). El orden de rotación
  es YXZ (en three.js, por defecto, XYZ).
- Un plano nace en XY mirando a +Z. Para usarlo de suelo:
  `rotation: [-Math.PI / 2, 0, 0]`.
- Colores: `'#ff8800'` o `0xff8800` son sRGB; un array `[r, g, b]` es lineal.
- `light.direction` apunta **hacia** la luz. `pointLight.direction` es hacia
  donde brilla el foco.
- No hay jerarquía padre/hijo: calcula posiciones de mundo o escribe
  `mesh.matrix`.
- Lo que no existe lanza un error que dice qué escribir. No hay opciones que se
  ignoren en silencio: lee el mensaje y corrige.

Con `objects` y `lights` no hace falta nada. Lo que se añada **después** con
métodos de `app` hay que pedirlo al crear la escena, porque decide qué wasm se
descarga:

| Vas a usar | Opción de `createScene` |
|---|---|
| mallas, cámara, luz ambiente y direccional | ninguna |
| `app.light({ shadows })` | `light: { shadows: true }` |
| `app.pointLight()` | `pointLight: true` |
| `app.instances()` | `instances: true` |
| `roughness` / `metalness` / `map` en `app.mesh()` o `app.material()` | `standard: true` |
| `app.post` | `post: { ... }` |
| niebla | `fog: { near, far }` o `fog: { density }` |
| `app.onPick` | `onPick: fn` |
| un GLB | `gltf: url` |
| varios GLB | `gltf: [url, { url, position, rotation, scale }]` |

Límites: 128 mallas de `app.mesh()`, 32 geometrías distintas, geometría propia
de hasta 1365 vértices, esferas de hasta 10000
vértices (`[r, 128, 64]` entra). Para miles de objetos, `app.instances()`. Las mallas de
`app.mesh()` tienen color y, si quieres brillo o metal, `roughness` y
`metalness` (0..1); en instancias aún no. Textura de color en cajas, esferas y planos con
`map: await app.texture(url)` (en `objects`, `map: url`).

## 4. Comprobar el resultado

No des la escena por buena sin comprobarla:

```sh
npx cherry3d-check index.html --screenshot escena.png
```

Necesita Playwright en el proyecto (`npm install -D playwright` y
`npx playwright install chromium`). Abre la página, recoge errores de consola y
de red, pregunta a la escena qué se ve y guarda una captura. Imprime un JSON y
sale con 0 si todo va bien, 1 si hay problemas y 2 si no pudo comprobarlo. Con
Vite, pasa la URL del servidor: `npx cherry3d-check http://localhost:5173/`.

Desde la propia página es lo mismo:

```js
const report = await app.inspect();
if (!report.ok) console.error(report.problems);
```

`inspect()` detecta fotograma vacío, mallas fuera de cámara, detrás de ella o
diminutas, y escenas casi negras. No juzga si la composición es la que querías:
para eso, mira la captura.

## 5. Escenas completas

### Objetos sobre un suelo, con sombras y animación

```html
<!doctype html>
<html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%}canvas{width:100vw;height:100vh;display:block}</style>
</head><body><canvas id="c"></canvas>
<script type="module">
import { createScene } from '@cherry3d/web/api';
const app = await createScene(document.getElementById('c'), {
  light: { direction: [0.4, 0.8, 0.5], color: [1, 0.95, 0.85], shadows: true },
  objects: [
    { floor: [8, 8], color: '#888888' },
    { sphere: [0.6, 32, 16], color: '#3366ff', position: [-0.8, 0.9, 0] },
    { name: 'box', box: [1, 1, 1], color: '#ff8800', position: [1.2, 0.5, 0] },
  ],
});
app.animate = seconds => { app.get('box').rotation.y = seconds; };
</script></body></html>
```

### Miles de objetos

```html
<!doctype html>
<html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%}canvas{width:100vw;height:100vh;display:block}</style>
</head><body><canvas id="c"></canvas>
<script type="module">
import { createScene } from '@cherry3d/web/api';
const side = 50, positions = [], colors = [];
for (let x = 0; x < side; x++)
  for (let z = 0; z < side; z++) {
    positions.push([x - side / 2, 0, z - side / 2]);
    colors.push([x / side, 0.5, z / side]);
  }
await createScene(document.getElementById('c'), {
  objects: [{ box: [0.6, 0.6, 0.6], positions, colors }],
});
</script></body></html>
```

Para moverlas en cada fotograma usa el manejador de instancias
(`app.get(nombre).setMatrices(inicio, matrices)`: 16 números por instancia, por
columnas).

### Clic en un objeto

```html
<!doctype html>
<html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%}canvas{width:100vw;height:100vh;display:block}</style>
</head><body><canvas id="c"></canvas>
<script type="module">
import { createScene } from '@cherry3d/web/api';
const app = await createScene(document.getElementById('c'), {
  objects: [-1.5, 0, 1.5].map(x => ({ name: `box ${x}`, position: [x, 0, 0], color: '#dd5522' })),
  // Sin objeto bajo el puntero (fondo), id es null.
  onPick: (id, name) => { if (name) app.get(name).setColor('#33ee77'); },
});
</script></body></html>
```

### Modelo GLB con animación

Cambia la URL por tu modelo; el de ejemplo viene en el paquete.

```html
<!doctype html>
<html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%}canvas{width:100vw;height:100vh;display:block}</style>
</head><body><canvas id="c"></canvas>
<script type="module">
import { createScene } from '@cherry3d/web/api';
const app = await createScene(document.getElementById('c'), {
  gltf: '/node_modules/@cherry3d/web/assets/animated-cube.glb',
  camera: { position: [0, 1.4, 3.4], target: [0, 0, 0] },
});
if (app.clipCount > 0) app.clip = 0;
</script></body></html>
```

### Brillo (bloom) y tone mapping

```html
<!doctype html>
<html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%}canvas{width:100vw;height:100vh;display:block}</style>
</head><body><canvas id="c"></canvas>
<script type="module">
import { createScene } from '@cherry3d/web/api';
const app = await createScene(document.getElementById('c'), {
  post: { hdr: true, bloom: true, fxaa: true, tonemap: 'aces', exposure: 1.2 },
  camera: { position: [0, 1.2, 4], target: [0, 0, 0] },
});
// Un color por encima de 1 es el que produce brillo.
const orb = app.mesh({ sphere: [0.8, 32, 16], color: [3, 1.2, 0.3] });
app.animate = seconds => { orb.position.y = Math.sin(seconds) * 0.3; };
</script></body></html>
```

La niebla se pide con `fog: { color, near, far }` (lineal) o `fog: { color, density }`;
sin `color` usa `light.clear`, así que conviene que el fondo y la niebla coincidan.
Se cambia con `app.fog = {...}` y se quita con `app.fog = null`.

## 6. Viniendo de three.js

| three.js | cherry3d |
|---|---|
| `new Mesh(new BoxGeometry(1,1,1), mat)` + `scene.add` | `objects: [{ box: [1,1,1], color }]` o `app.mesh()` |
| `SphereGeometry(r, w, h)` / `PlaneGeometry(w, h)` | `sphere: [r, w, h]` / `plane: [w, h]` |
| `mesh.position.set(x, y, z)`, `mesh.rotation.y += d` | igual |
| `mesh.material.color.set(c)` | `mesh.setColor(c)` |
| `TextureLoader().load(url)` + `map` | `map: await app.texture(url)`; en `objects`, `map: url` |
| `MeshStandardMaterial({ roughness, metalness })` | `{ box: [1,1,1], color, roughness: 0.3, metalness: 1 }` |
| `scene.remove(mesh)` | `mesh.dispose()` |
| `camera.position.set` / `camera.lookAt` | `app.camera.position.set` / `app.camera.lookAt` |
| `PerspectiveCamera(75, …)` (grados) | `app.camera.fov = 75 * Math.PI / 180` |
| `scene.background` | `light: { clear: [r, g, b] }` |
| `AmbientLight`, `DirectionalLight` | `light: { ambient, color, direction, shadows }` |
| `PointLight` / `SpotLight` | `app.pointLight({ position, color, range, spot })` |
| `InstancedMesh` | `positions` en un objeto, o `app.instances()` |
| `Raycaster` | opción `onPick` |
| `renderer.setAnimationLoop` | `app.animate = seconds => { … }` |

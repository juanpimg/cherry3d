// Runs every scene of AI.md through cherry3d-check, as an AI following the guide
// would, and checks that the classic mistakes fail loudly instead of drawing a
// white box. Needs Playwright and a built dist/ (sh js/web/build.sh).
//   node js/web/test/ai-guide-test.mjs [--shots DIR]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'c3d-ai-guide-'));
const shots = process.argv[2] === '--shots' ? path.resolve(process.argv[3]) : work;
fs.mkdirSync(shots, { recursive: true });
fs.mkdirSync(path.join(work, 'node_modules/@cherry3d'), { recursive: true });
fs.cpSync(web, path.join(work, 'node_modules/@cherry3d/web'),
  { recursive: true, filter: source => !/[\\/](test|node_modules)$/.test(source) });

let failed = 0;
function check(name, html) {
  const file = path.join(work, `${name}.html`);
  fs.writeFileSync(file, html.replaceAll("'@cherry3d/web/api'", "'/node_modules/@cherry3d/web/api.js'"));
  const run = spawnSync(process.execPath, [path.join(web, 'check-page.mjs'), file,
    '--root', work, '--screenshot', path.join(shots, `${name}.png`)], { encoding: 'utf8' });
  if (run.status === 2) { console.error(run.stderr); process.exit(2); }
  return { status: run.status, report: JSON.parse(run.stdout) };
}
function expect(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) { failed++; console.log(JSON.stringify(detail, null, 2)); }
}

const guide = fs.readFileSync(path.join(web, 'AI.md'), 'utf8');
const scenes = [...guide.matchAll(/```html\n([\s\S]*?)```/g)].map(m => m[1]);
expect('the guide has scenes', scenes.length >= 5, scenes.length);
scenes.forEach((html, i) => {
  const { status, report } = check(`guide-${i + 1}`, html);
  expect(`guide scene ${i + 1}`, status === 0, report);
});

const page = body => `<!doctype html><canvas id="c" style="width:640px;height:360px"></canvas>
<script type="module">
import { createScene } from '@cherry3d/web/api';
const canvas = document.getElementById('c');
${body}
</script>`;
// [name, page script, text the report must contain]
const mistakes = [
  ['unknown mesh option', 'const app = await createScene(canvas); app.mesh({ radius: 2 });', 'sphere: [radius'],
  ['string geometry', "const app = await createScene(canvas); app.mesh({ geometry: 'sphere' });", 'geometry must be'],
  ['shape as a number', 'const app = await createScene(canvas); app.mesh({ sphere: 2 });', 'sphere must be an array'],
  ['three.js shadows', 'await createScene(canvas, { shadows: true });', 'shadows: true }'],
  ['duplicate name', "await createScene(canvas, { objects: [{ name: 'a' }, { name: 'a' }] });", 'already used'],
  ['unknown object key', 'await createScene(canvas, { objects: [{ pos: [0, 0, 0] }] });', 'did you mean'],
  ['misspelled option', 'await createScene(canvas, { camra: {} });', 'did you mean "camera"'],
  ['material object', "const app = await createScene(canvas); app.mesh({ material: { color: 'red' } });", 'app.material'],
  ['color assignment', "const app = await createScene(canvas); app.mesh().color = '#fff';", 'setColor'],
  ['scene.add', 'const app = await createScene(canvas); app.scene.add(1);', 'already add'],
  ['wrong model URL', "await createScene(canvas, { gltf: '/missing.glb' });", 'could not load'],
  ['empty scene', 'await createScene(canvas);', 'nothing is visible'],
  ['mesh behind the camera', 'const app = await createScene(canvas); app.mesh(); app.mesh({ position: [4, 3, 7] });',
    'behind the camera'],
];
for (const [name, body, text] of mistakes) {
  const { status, report } = check(name.replaceAll(/\W+/g, '-'), page(body));
  expect(name, status === 1 && JSON.stringify(report).includes(JSON.stringify(text).slice(1, -1)), report);
}

// Writes that used to change only a copy.
const writes = check('writes', page(`const app = await createScene(canvas);
const mesh = app.mesh();
mesh.position.set(1, 0, 0);
app.camera.position.set(0, 0, 6);
app.camera.position.x = 2;
app.camera.target.x = 1;
app.camera.lookAt(0.5, 0, 0);
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-4);
if (!near(app.camera.position, [2, 0, 6])) throw new Error('camera.position ' + app.camera.position);
if (!near(app.camera.target, [0.5, 0, 0])) throw new Error('camera.target ' + app.camera.target);
if (mesh.matrix[12] !== 1) throw new Error('mesh.position.set');`));
expect('position and camera writes', writes.status === 0, writes.report);

// The framed camera must show scenes of very different sizes, and the shortcut
// of the guide's first js block must run as written.
const declared = /```js\n(const app = await createScene\(canvas, \{[\s\S]*?)```/.exec(guide)[1];
const shortcut = check('declarative', page(declared));
expect('declarative scene of the guide', shortcut.status === 0, shortcut.report);
for (const [name, size, at] of [['tiny', 0.01, 0], ['huge', 500, 2000]]) {
  const run = check(`fit-${name}`, page(`await createScene(canvas, {
    objects: [{ box: [${size}, ${size}, ${size}], position: [${at}, 0, 0] }] });`));
  expect(`camera frames a ${name} scene`, run.status === 0
    && run.report.scenes[0].meshes[0].rect.height > 100, run.report);
}

if (shots === work) console.log(`screenshots in ${work}`);
else fs.rmSync(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);

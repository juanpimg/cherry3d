#!/usr/bin/env node
// cherry3d-check: opens a page in headless Chrome, collects its errors, asks
// every cherry3d scene what is visible and saves a screenshot.
//   cherry3d-check index.html [--root DIR] [--screenshot out.png] [--timeout 20000]
//   cherry3d-check http://localhost:5173/        (a dev server you already run)
// Exit code: 0 the scene is fine, 1 it has problems, 2 it could not be checked.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';

const USAGE = 'usage: cherry3d-check <page.html | url> [--root DIR] [--screenshot out.png] [--timeout ms]';
const stop = message => { console.error(message); process.exit(2); };

const args = process.argv.slice(2);
const options = { root: '.', screenshot: 'cherry3d-check.png', timeout: '20000' };
let page = null;
for (let i = 0; i < args.length; i++) {
  const name = args[i].slice(2);
  if (args[i].startsWith('--') && name in options) {
    options[name] = args[++i] ?? stop(USAGE);
  } else if (args[i].startsWith('-') || page) stop(USAGE);
  else page = args[i];
}
if (!page) stop(USAGE);

// Playwright is not a dependency of the SDK: take the one of the project.
function loadChromium() {
  for (const from of [path.join(process.cwd(), 'noop.js'), import.meta.url]) {
    for (const name of ['playwright', 'playwright-core', '@playwright/test']) {
      try { return createRequire(from)(name).chromium; } catch {}
    }
  }
  return stop('cherry3d-check needs Playwright: npm install -D playwright && npx playwright install chromium');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream', '.wgsl': 'text/plain', '.hdr': 'application/octet-stream' };

async function serve(root) {
  const server = http.createServer((req, res) => {
    const file = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return server;
}

const chromium = loadChromium();
let server = null, url = page;
if (!/^https?:/.test(page)) {
  const root = path.resolve(options.root), file = path.resolve(page);
  if (!fs.existsSync(file)) stop(`cherry3d-check: ${page} does not exist`);
  if (!file.startsWith(root + path.sep)) stop(`cherry3d-check: ${page} is outside --root ${root}`);
  server = await serve(root);
  url = `http://127.0.0.1:${server.address().port}/${path.relative(root, file).split(path.sep).join('/')}`;
}
const browser = await chromium.launch({
  executablePath: process.env.CHERRY3D_CHROME || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
}).catch(error => stop(`cherry3d-check: cannot start Chrome: ${error.message}`));

const errors = [];
const report = { ok: false, errors, scenes: [] };
try {
  const tab = await browser.newPage({ viewport: { width: 960, height: 540 } });
  tab.on('pageerror', error => errors.push(error.message));
  tab.on('console', message => {
    // Failed requests are reported below with their URL.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource'))
      errors.push(message.text());
  });
  tab.on('response', response => {
    if (response.status() >= 400 && !response.url().endsWith('/favicon.ico'))
      errors.push(`HTTP ${response.status()} ${response.url()}`);
  });
  await tab.goto(url);
  const found = await tab.waitForFunction(
    () => [...document.querySelectorAll('canvas')].some(c => c.cherry3dApp),
    null, { timeout: Number(options.timeout) }).then(() => true, () => false);
  if (!found) {
    errors.push('no cherry3d scene was created: createScene() from @cherry3d/web/api never finished');
  } else {
    // A few frames, so that animation callbacks get a chance to fail.
    await tab.waitForTimeout(500);
    report.scenes = await tab.evaluate(() => Promise.all(
      [...document.querySelectorAll('canvas')].filter(c => c.cherry3dApp).map(c => c.cherry3dApp.inspect())));
  }
  await tab.screenshot({ path: options.screenshot });
  report.screenshot = path.resolve(options.screenshot);
} catch (error) {
  errors.push(error.message);
} finally {
  await browser.close();
  server?.close();
}
report.errors = [...new Set(errors)];
report.ok = report.errors.length === 0 && report.scenes.length > 0 && report.scenes.every(s => s.ok);
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);

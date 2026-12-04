// SPDX-License-Identifier: AGPL-3.0-only
// Compare real static-player detection with a silent auxiliary Worker.
// Usage: node bench/renderer-startup.mjs <static-dir> <baseline-graphics.js> <webgpu|webgl2> <output.json>
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, stat, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep, extname } from 'node:path';
import { chromium } from 'playwright-core';

const [directory, baselineFile, mode, destination, ...extra] = process.argv.slice(2);
assert.ok(directory && baselineFile && destination && ['webgpu', 'webgl2'].includes(mode) && !extra.length,
  'Usage: node bench/renderer-startup.mjs <static-dir> <baseline-graphics.js> <webgpu|webgl2> <output.json>');
const root = resolve(directory);
const baseline = await readFile(resolve(baselineFile));
const candidate = await readFile(resolve(root, 'ui/graphics.js'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
assert.notEqual(hash(baseline), hash(candidate), 'baseline and candidate must be different coordinator versions');
const manifest = JSON.parse(await readFile(resolve(root, 'publication-files.json'), 'utf8'));
assert.equal(hash(candidate), manifest['ui/graphics.js'].sha256);
const info = JSON.parse(await readFile(resolve(root, 'demo-info.json'), 'utf8'));
assert.equal(info.gameBundled, false);
assert.equal(info.firmwareBundled, false);
const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html',
  '.json': 'application/json', '.css': 'text/css', '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/startup-silent-worker.mjs') {
      // A test-only marker proves receipt; the wrapper hides it from production.
      response.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' });
      response.end('self.addEventListener("message", () => self.postMessage({type:"pv-startup-silent-received"}));\n');
      return;
    }
    let name = decodeURIComponent(url.pathname);
    if (name.endsWith('/')) name += 'index.html';
    const file = resolve(root, '.' + name);
    assert.ok(file.startsWith(root + sep));
    assert.ok((await stat(file)).isFile());
    const bytes = await readFile(file);
    response.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream',
      'Content-Length': bytes.length, 'Cache-Control': 'no-store' });
    response.end(request.method === 'HEAD' ? undefined : bytes);
  } catch {
    if (!response.headersSent) response.writeHead(404);
    response.end();
  }
});
await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
const origin = 'http://127.0.0.1:' + server.address().port;
const args = ['--use-gl=angle', '--use-angle=gl',
  ...(mode === 'webgpu' ? ['--use-webgpu-adapter=opengles'] : ['--disable-blink-features=WebGPU'])];
let browser;
const trials = [];
try {
  browser = await chromium.launch({ channel: 'msedge', headless: true, args,
    ignoreDefaultArgs: ['--enable-unsafe-swiftshader'] });
  const session = await browser.newBrowserCDPSession();
  // Normal-load smoke for each version, then balanced A/B/B/A fault trials.
  const cases = [
    ['baseline', 'none'], ['candidate', 'none'],
    ['baseline', 'silent-auxiliary'], ['candidate', 'silent-auxiliary'],
    ['candidate', 'silent-auxiliary'], ['baseline', 'silent-auxiliary'],
  ];
  for (const [version, fault] of cases) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 720 } });
    try {
      await context.route('**/ui/graphics.js', async route => {
        const response = await route.fetch();
        await route.fulfill({ response, body: version === 'baseline' ? baseline : candidate });
      });
      await context.addInitScript(fault => {
        const events = [];
        Object.defineProperty(window, '__pvStartupEvents', { value: events });
        const Native = window.Worker;
        window.Worker = class extends Native {
          constructor(url, options) {
            const target = new URL(url, location.href);
            const kind = target.pathname === '/ui/graphics-probe.js' ? 'auxiliary'
              : target.searchParams.get('uiGraphicsProbe') === '1' ? 'renderer' : null;
            if (kind) events.push({ kind, event: 'start', at: performance.timeOrigin + performance.now() });
            const silent = kind === 'auxiliary' && fault === 'silent-auxiliary';
            super(silent ? new URL('/startup-silent-worker.mjs', location.href) : url, options);
            this.probeKind = kind;
            if (kind) this.addEventListener('message', event => {
              if (silent && event.data?.type === 'pv-startup-silent-received') {
                event.stopImmediatePropagation();
                events.push({ kind, event: 'request-received', at: performance.timeOrigin + performance.now() });
                return;
              }
              events.push({ kind, event: 'message', at: performance.timeOrigin + performance.now() });
            });
          }
          terminate() {
            if (this.probeKind) events.push({ kind: this.probeKind, event: 'terminate',
              at: performance.timeOrigin + performance.now() });
            return super.terminate();
          }
        };
      }, fault);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin + '/#/diagnostics');
      await page.waitForFunction(() => crossOriginIsolated &&
        document.querySelector('#retryEnvironment')?.disabled === false &&
        document.querySelector('#engine')?.contentWindow?.PVPlayback &&
        /WebGPU|WebGL2/.test(document.querySelector('#gpuBadge')?.textContent), null, { timeout: 70000 });
      const state = await page.evaluate(() => {
        const frames = [window, document.getElementById('engine').contentWindow];
        const events = frames.flatMap(frame => frame.__pvStartupEvents || []).sort((a, b) => a.at - b.at);
        const start = events.find(event => event.event === 'start')?.at;
        return { events: events.map(event => ({ ...event, at: event.at - start })),
          readyMs: performance.timeOrigin + performance.now() - start,
          badge: document.getElementById('gpuBadge').textContent,
          isolated: crossOriginIsolated };
      });
      const download = page.waitForEvent('download');
      await page.locator('#exportReport').click();
      const report = JSON.parse(await readFile(await (await download).path(), 'utf8'));
      const graphics = report.graphics;
      assert.equal(graphics.source, 'render-worker');
      assert.equal(graphics.adapter.software, false);
      if (mode === 'webgpu') {
        assert.equal(graphics.adapter.mode, 'compatibility');
        assert.equal(graphics.adapter.texturePipeline, true);
        assert.equal(graphics.adapter.drawPipeline, true);
      } else {
        assert.equal(graphics.adapter.mode, 'webgl2');
        assert.ok(['missing-api', 'no-adapter'].includes(graphics.webgpuFailure),
          'the fixture disables usable WebGPU; browsers may retain the API binding');
      }
      const starts = state.events.filter(event => event.event === 'start');
      const auxiliary = starts.filter(event => event.kind === 'auxiliary');
      const rendering = starts.filter(event => event.kind === 'renderer');
      assert.equal(rendering.length, 1, 'one actual rendering probe');
      assert.equal(auxiliary.length, version === 'baseline' ? 1 : 0);
      if (version === 'candidate') {
        assert.deepEqual(graphics.history.map(item => item.context), ['render-worker']);
        assert.equal(state.events[0].kind, 'renderer');
      } else if (fault === 'silent-auxiliary') {
        const received = state.events.filter(event => event.kind === 'auxiliary' && event.event === 'request-received');
        assert.equal(received.length, 1, 'silent Worker actually executes and receives the request');
        assert.ok(received[0].at < rendering[0].at, 'request receipt precedes the production timeout');
        assert.ok(rendering[0].at >= 17500, 'baseline must really wait for the production auxiliary timeout');
        assert.equal(graphics.history[0].code, 'worker-failed');
        assert.equal(state.events.filter(event => event.kind === 'auxiliary' && event.event === 'terminate').length, 1);
      }
      assert.deepEqual(errors, []);
      trials.push({ version, fault, ...state, auxiliaryWorkers: auxiliary.length,
        rendererWorkers: rendering.length, graphics, pageErrors: errors });
      console.log(version, fault, state.readyMs.toFixed(1) + ' ms', graphics.adapter.mode,
        'aux=' + auxiliary.length);
    } finally {
      await context.close();
    }
  }
  const { gpu } = await session.send('SystemInfo.getInfo');
  const renderer = gpu.auxAttributes?.glRenderer || '';
  assert.match(renderer, /NVIDIA.*RTX 5070 Ti Laptop/);
  assert.doesNotMatch(renderer, /swiftshader|llvmpipe|lavapipe/i);
  const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
  const faultMean = version => mean(trials.filter(row => row.version === version &&
    row.fault === 'silent-auxiliary').map(row => row.readyMs));
  const result = {
    schema: 1, timestamp: new Date().toISOString(), mode, browser: browser.version(),
    gpu: { renderer, devices: gpu.devices }, requestedGpuArgs: args,
    scope: 'Empty-library static startup detection; real renderer Worker and GPU; controlled silent auxiliary Worker; no gameplay or FPS measurement',
    coreRevision: info.coreRevision,
    threadedWasmSha256: manifest['pkg-threads/vitaslop_web_bg.wasm'].sha256,
    graphicsSha256: { baseline: hash(baseline), candidate: hash(candidate) },
    testScriptSha256: hash(await readFile(new URL(import.meta.url))),
    measurement: 'From first probe Worker construction to the final document reporting detection complete; milliseconds',
    faultMeans: { baselineMs: faultMean('baseline'), candidateMs: faultMean('candidate'),
      savedMs: faultMean('baseline') - faultMean('candidate') },
    trials,
  };
  await mkdir(dirname(resolve(destination)), { recursive: true });
  await writeFile(resolve(destination), JSON.stringify(result, null, 2) + '\n');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}

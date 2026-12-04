// Exercise the public HTML, isolation worker and production renderer on a static origin.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const origin = new URL(process.argv[2]).origin;
const fixture = process.argv.includes('--opengles-fixture');
const glFixture = process.argv.includes('--webgl-hardware-fixture');
const disabledGl = process.argv.includes('--disable-webgl-fixture');
const missingApi = process.argv.includes('--missing-api-fixture');
assert.ok([fixture, glFixture, disabledGl, missingApi].filter(Boolean).length <= 1, 'select only one graphics fixture');
const args = fixture || glFixture ? ['--use-gl=angle', '--use-angle=gl'] : [];
if (fixture) args.push('--use-webgpu-adapter=opengles');
if (glFixture) args.push('--disable-blink-features=WebGPU');
if (disabledGl) args.push('--disable-webgl', '--disable-gpu', '--disable-software-rasterizer');
// A disposable HTTPS fixture can pin its own certificate without changing the user's trust store.
if (process.env.PV_TEST_CERT_SPKI) args.push('--ignore-certificate-errors-spki-list=' + process.env.PV_TEST_CERT_SPKI);
const browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--enable-automation', ...args],
  ignoreDefaultArgs: ['--enable-unsafe-swiftshader'] });

try {
  const session = await browser.newBrowserCDPSession();
  const command = await session.send('Browser.getBrowserCommandLine');
  const effectiveGpuArgs = command.arguments.filter(arg =>
    /^--(?:use-(?:gl|angle|webgpu-adapter)|enable-unsafe-(?:webgpu|swiftshader)|ignore-gpu-blocklist|disable-(?:gpu|webgl|software-rasterizer))(?:=|$)/.test(arg) || arg === '--disable-blink-features=WebGPU');
  const requestedGpuArgs = args.filter(arg => !arg.startsWith('--ignore-certificate'));
  // Linux headless Edge can add its own WebGL ANGLE default after launch.
  assert.deepEqual(effectiveGpuArgs.filter(arg => fixture || glFixture || arg !== '--use-angle=swiftshader-webgl'),
    requestedGpuArgs);
  for (const fault of missingApi ? ['none'] : ['none', 'lightweight-worker', 'both-workers']) {
    const context = await browser.newContext();
    try {
      const requests = [];
      context.on('request', request => requests.push(request));
      if (missingApi) {
        // This shared module runs before both Worker probes and the real core.
        // The fixture masks browser bindings only in this disposable context.
        await context.route('**/ui/graphics.js', async route => {
          const response = await route.fetch();
          const mask = `for (let p = navigator; p; p = Object.getPrototypeOf(p)) {
            if (Object.hasOwn(p, 'gpu')) Reflect.deleteProperty(p, 'gpu');
          }
          for (const key of Object.getOwnPropertyNames(globalThis)) {
            if (/^GPU(?:[A-Z]|$)/.test(key)) Reflect.deleteProperty(globalThis, key);
          }`;
          await route.fulfill({ response, body: mask + '\n' + await response.text() });
        });
      }
      if (fault !== 'none') {
        await context.addInitScript(mode => {
          const Native = window.Worker;
          window.pvLightweightProbeAttempts = 0;
          window.Worker = class extends Native {
            constructor(url, options) {
              const target = new URL(url, location.href);
              if (target.pathname === '/ui/graphics-probe.js') window.pvLightweightProbeAttempts++;
              if (target.pathname === '/ui/graphics-probe.js' ||
                  (mode === 'both-workers' && target.searchParams.has('uiGraphicsProbe'))) {
                throw new DOMException('Unavailable probe (test fixture)', 'NetworkError');
              }
              super(url, options);
            }
          };
        }, fault);
      }
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', error => pageErrors.push(error.message));
      await page.goto(origin + '/#/diagnostics');
      await page.waitForFunction(() => document.documentElement.hasAttribute('data-public-static') &&
        document.querySelector('#retryEnvironment')?.disabled === false &&
        document.querySelector('#engine')?.contentWindow?.PVPlayback &&
        /WebGPU|WebGL2/.test(document.querySelector('#gpuBadge')?.textContent), null, { timeout: 80000 });
      const download = page.waitForEvent('download');
      await page.locator('#exportReport').click();
      const report = JSON.parse(await readFile(await (await download).path(), 'utf8'));
      const { graphics } = report;
      const { gpu } = await session.send('SystemInfo.getInfo');
      assert.equal(await page.locator('#backendWindowBox').isHidden(), true);
      assert.equal(await page.evaluate(() => window.isSecureContext && crossOriginIsolated), true);
      const healthy = report.features.find(f => f.id === 'webgpu').level === 'ok';
      const gl = graphics.adapter?.mode === 'webgl2';
      if (missingApi) {
        assert.ok(gl);
        assert.equal(graphics.webgpuFailure, 'missing-api');
        assert.equal(await page.evaluate(() => 'gpu' in navigator), false);
      }
      assert.equal(healthy, !!graphics.adapter && !gl);
      if (graphics.adapter && graphics.source === 'render-worker') {
        assert.deepEqual(graphics.history.map(check => check.context), ['render-worker']);
        assert.ok(!requests.some(req => new URL(req.url()).pathname === '/ui/graphics-probe.js'),
          'a verified game worker must not load the auxiliary probe module');
      }
      if (gl) {
        assert.equal(report.features.find(f => f.id === 'webgl2')?.level, 'ok');
        assert.equal(graphics.source, 'render-worker');
        assert.ok(graphics.webgpuFailure);
        await page.locator('#panelTabSettings').click();
        await page.waitForFunction(() => ['fsr1', 'frameflow', 'gamesr'].every(id => document.getElementById(id).disabled));
        await page.locator('#panelTabInfo').click();
      }
      if (disabledGl && fault !== 'both-workers') {
        assert.ok(!graphics.adapter, JSON.stringify(graphics.adapter));
        assert.ok(graphics.history.find(check => check.context === 'render-worker').webgl2?.reason);
        assert.equal(report.features.find(f => f.id === 'webgpu').level, 'fatal');
      }
      if ((glFixture || process.argv.includes('--expect-webgl2')) && fault !== 'both-workers') {
        assert.ok(gl);
        if (glFixture) assert.equal(graphics.adapter.software, false);
      }
      if (fixture && fault !== 'both-workers') {
        assert.equal(healthy, true);
        assert.equal(!!graphics.adapter.software, false);
        assert.equal(!!graphics.adapter.compatibility, true);
      }
      if (fault === 'lightweight-worker') {
        assert.equal(graphics.source, 'render-worker');
        if (graphics.adapter) {
          assert.equal(await page.evaluate(() => window.pvLightweightProbeAttempts), 0);
        } else {
          assert.equal(graphics.history.find(check => check.context === 'probe-worker')?.code, 'worker-failed');
          assert.equal(await page.evaluate(() => window.pvLightweightProbeAttempts), 1);
        }
        assert.ok(requests.some(req => new URL(req.url()).searchParams.get('uiGraphicsProbe') === '1'));
      }
      if (fault === 'both-workers') {
        assert.equal(healthy, false);
        assert.ok(!graphics.adapter);
        if (fixture) assert.equal(graphics.code, 'worker-unverified');
      }
      let gameplay;
      if (process.argv.includes('--game') && fault === (gl ? 'none' : 'lightweight-worker')) {
        assert.ok(gl || (healthy && !graphics.adapter.software), 'real-game check requires a verified renderer');
        const { verifyStaticGame } = await import('./static-pentagram.mjs');
        gameplay = await verifyStaticGame(page, graphics.adapter, { single: process.argv.includes('--single') });
        if (missingApi) {
          const worker = page.workers().find(w => new URL(w.url()).pathname === '/worker.js');
          assert.ok(await worker.evaluate(() => !('gpu' in navigator) && typeof GPUDevice === 'undefined'));
        }
      }
      const applicationRequests = requests.filter(r => /^https?:/.test(r.url()));
      assert.ok(applicationRequests.every(r => {
        const url = new URL(r.url());
        return url.origin === origin && ['GET','HEAD'].includes(r.method()) &&
          !/^\/__(?:local|input|bench)(?:\/|$)/.test(url.pathname);
      }), 'unexpected network access outside public static files');
      assert.deepEqual(pageErrors, []);
      const attemptResults = {};
      for (const attempt of graphics.attempts) {
        const context = attempt.context || graphics.source;
        const counts = attemptResults[context] ??= {};
        counts[attempt.result] = (counts[attempt.result] || 0) + 1;
      }
      console.log(JSON.stringify({ browser: browser.version(), fixture, glFixture, requestedGpuArgs, effectiveGpuArgs,
        ...(missingApi ? { maskedWebgpuBindings: true } : {}),
        browserGpuStatus: gpu.featureStatus?.webgpu, glRenderer: gpu.auxAttributes?.glRenderer, fault, source: graphics.source,
        outcome: graphics.code || 'device-ready', adapter: graphics.adapter,
        checks: graphics.history?.map(({context, code, adapter, webgl2}) => ({context, code: code || 'device-ready', adapter, webgl2})),
        attempts: graphics.attempts.length, attemptResults, sameOriginStaticRequests: applicationRequests.length,
        isolated: true, localApiRequests: 0, gameplay }));
    } finally { await context.close(); }
  }
} finally { await browser.close(); }

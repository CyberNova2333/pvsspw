// SPDX-License-Identifier: AGPL-3.0-only
// Slow iframe and platform-check regressions on an isolated static test origin.
// Usage: node tests/player-readiness.mjs <http-loopback-origin> <output.json>
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright-core';

const [address, destination] = process.argv.slice(2);
const base = new URL(address);
assert.equal(base.protocol, 'http:');
assert.ok(['localhost', '127.0.0.1'].includes(base.hostname));
assert.ok(destination);
const origin = base.origin;
const browser = await chromium.launch({ channel: 'msedge', headless: true,
  args: ['--use-gl=angle', '--use-angle=gl', '--use-webgpu-adapter=opengles'],
  ignoreDefaultArgs: ['--enable-unsafe-swiftshader'] });
const output = { schema: 1, browser: browser.version(), scope: 'Empty-library player readiness; controlled module evaluation delays; no game or FPS measurement',
  fixtures: [], testScriptSha256: createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex') };
async function save() {
  await mkdir(dirname(resolve(destination)), { recursive: true });
  await writeFile(resolve(destination), JSON.stringify(output, null, 2) + '\n');
}
try {
  for (const scenario of ['ready-after-timeout', 'ready-during-platform-check', 'player-never-ready']) {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 720 } });
    try {
      await context.route('**/ui/engine.js', async route => {
        const response = await route.fetch();
        const source = await response.text();
        const pending = scenario === 'player-never-ready' ? 'new Promise(() => {})'
          : 'new Promise(resolve => setTimeout(resolve, 6500))';
        const delay = 'if (crossOriginIsolated) { parent.__pvReadinessHold = { started: performance.timeOrigin + performance.now() }; await ' +
          pending + '; parent.__pvReadinessHold.released = performance.timeOrigin + performance.now(); }\n';
        await route.fulfill({ response, body: delay + source });
      });
      await context.route('**/ui/graphics-probe.js', async route => {
        const response = await route.fetch();
        const delay = 'const send = self.postMessage.bind(self); self.postMessage = (...args) => setTimeout(() => send(...args), 2000);\n';
        await route.fulfill({ response, body: delay + await response.text() });
      });
      if (scenario === 'ready-during-platform-check') {
        await context.route('**/ui/platform.js', async route => {
          const response = await route.fetch();
          const source = await response.text();
          assert.equal(source.split('export async function checkPlatform(').length, 2);
          const body = source.replace('export async function checkPlatform(', 'async function originalPlatformCheck(') +
            '\nexport async function checkPlatform(...args) { const result = await originalPlatformCheck(...args); await new Promise(resolve => setTimeout(resolve, 8500)); return result; }\n';
          await route.fulfill({ response, body });
        });
      }
      await context.addInitScript(() => {
        window.__pvReadinessEvents = [];
        const Native = window.Worker;
        window.Worker = class extends Native {
          constructor(url, options) {
            const target = new URL(url, location.href);
            const kind = target.pathname === '/ui/graphics-probe.js' ? 'auxiliary'
              : target.searchParams.get('uiGraphicsProbe') === '1' ? 'renderer' : null;
            if (kind) window.__pvReadinessEvents.push({ kind, at: performance.timeOrigin + performance.now() });
            super(url, options);
          }
        };
      });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin + '/#/diagnostics', { waitUntil: 'commit' });
      await page.waitForFunction(never => crossOriginIsolated &&
        document.querySelector('#retryEnvironment')?.disabled === false &&
        document.querySelector('#environmentResult')?.textContent &&
        !document.querySelector('#environmentResult').textContent.includes('正在检测') &&
        (never || !!document.querySelector('#engine')?.contentWindow?.vitaPlayer),
      scenario === 'player-never-ready', { timeout: 25000 });
      const download = page.waitForEvent('download');
      await page.locator('#exportReport').click();
      const report = JSON.parse(await readFile(await (await download).path(), 'utf8'));
      const state = await page.evaluate(() => ({
        events: [window, document.getElementById('engine').contentWindow].flatMap(frame => frame.__pvReadinessEvents || []),
        hold: window.__pvReadinessHold,
        message: document.getElementById('environmentResult').textContent,
        badge: document.getElementById('gpuBadge').textContent,
        readyAt: performance.timeOrigin + performance.now(),
      }));
      const row = { scenario, ...state, graphics: report.graphics, pageErrors: errors };
      output.fixtures.push(row);
      await save();
      assert.equal(state.events.filter(event => event.kind === 'auxiliary').length, 0,
        'player loading never starts auxiliary GPU work');
      if (scenario === 'player-never-ready') {
        assert.equal(report.graphics.code, 'player-loading');
        assert.equal(state.events.filter(event => event.kind === 'renderer').length, 0);
        assert.match(state.message, /加载/);
        assert.ok(!state.hold.released);
      } else {
        assert.equal(report.graphics.adapter?.mode, 'compatibility', 'late player recovers automatically');
        assert.equal(report.graphics.adapter.software, false);
        assert.equal(report.graphics.adapter.texturePipeline, true);
        assert.equal(report.graphics.adapter.drawPipeline, true);
        assert.equal(state.events.filter(event => event.kind === 'renderer').length, 1);
        assert.ok(state.hold.released - state.hold.started >= 6400);
        // Repeated ready notifications after success must not trigger more probes.
        await page.evaluate(() => {
          window.dispatchEvent(new Event('vita-ready'));
          window.dispatchEvent(new Event('vita-ready'));
        });
        const count = await page.evaluate(() => [window, document.getElementById('engine').contentWindow]
          .flatMap(frame => frame.__pvReadinessEvents || []).length);
        assert.equal(count, state.events.length);
      }
      assert.deepEqual(errors, []);
      row.passed = true;
      await save();
      console.log(scenario, report.graphics.code || report.graphics.adapter.mode,
        state.events.map(event => event.kind).join(','));
    } finally { await context.close(); }
  }
  const session = await browser.newBrowserCDPSession();
  const { gpu } = await session.send('SystemInfo.getInfo');
  output.renderer = gpu.auxAttributes?.glRenderer;
  assert.match(output.renderer, /NVIDIA.*RTX 5070 Ti Laptop/);
  output.passed = true;
  await save();
} finally { await browser.close(); }

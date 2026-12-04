// SPDX-License-Identifier: AGPL-3.0-only
// Real shell/HTML routing with in-memory titles and a controlled player.
// No GPU, Wasm, game files, OPFS or actual player startup is used.
// Usage: node tests/play-route.mjs [output.json]
// PV_PLAY_ROUTE_SHELL may select an older shell for a regression comparison.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright-core';

const web = fileURLToPath(new URL('../web/', import.meta.url));
const shellPath = resolve(process.env.PV_PLAY_ROUTE_SHELL || web + 'shell.js');
const shell = await readFile(shellPath, 'utf8');
const outputPath = resolve(process.argv[2] || 'artifacts/play-route/results.json');
const fixtureTitle = [
  { titleId: 'TEST00001', title: 'Synthetic route A', bytes: 0 },
  { titleId: 'TEST00002', title: 'Synthetic route B', bytes: 0 },
];
const unexpected = '() => { window.__routeFixture.forbidden.push("fixture side effect"); throw Error("Unexpected fixture side effect"); }';
const stubs = new Map([
  ['/store.js', [
    'export const listTitles = async () => ' + JSON.stringify(fixtureTitle) + ';',
    'export const fmtBytes = value => String(value);',
    'export const effective = async () => ({ scaling:"fit", showFps:false,',
    '  pad:{ mode:"none", opacity:0.5 }, rearTouch:false, pauseOnBlur:false });',
  ].join('\n')],
  ['/import.js', 'export const entriesFromFiles = ' + unexpected + ', entriesFromDrop = entriesFromFiles;'],
  ['/opfs.js', 'export const storageRoom = ' + unexpected + ', requestPersistence = storageRoom;'],
  ['/features.js', 'export const canPlay = features => !features.some(f => f.level === "fatal");'],
  ['/ui/library-lock.js', 'export async function storageLock(work) { window.__routeFixture.locks++; return work(); }'],
  ['/ui/platform.js', [
    'export async function checkPlatform() {',
    '  const f = window.__routeFixture; f.checks++;',
    '  await f.platformGate;',
    '  return [{ id:"fixture", level:"ok", text:"Controlled platform fixture" }];',
    '}',
  ].join('\n')],
  ['/ui/graphics.js', [
    'export async function probeGraphics(preference, {renderer}) {',
    '  const result = await renderer(preference);',
    '  return { ...result, source:"render-worker",',
    '    history:[{ context:"render-worker", ...result }] };',
    '}',
  ].join('\n')],
  ['/ui/vendor/online-games.js', 'export const initOnlineGames = () => ({ reset:' + unexpected + ' });'],
  ['/ui/library.js', 'export const install = ' + unexpected + ', patch = install, removeGame = install; export const readRepatch = async () => null;'],
  ['/ui/files.js', 'export const download = ' + unexpected + ', saves = download, exportSaves = download, restoreSaves = download, showTree = download;'],
  ['/ui/game-pages.js', 'export const createGamePages = () => ({ close(){}, details(){}, missing(){}, mapping(){} });'],
  ['/ui/idle-motion.js', 'export const mountInterfaceMotion = () => {};'],
]);
const engine = [
  '<!doctype html><html><body><script>',
  'const f = parent.__routeFixture;',
  'window.releasePlayer = () => {',
  '  if (window.vitaPlayer) throw Error("Fixture player already released");',
  '  window.vitaPlayer = { reports:{}, choosePad(){}, resume(){},',
  '    async probeGraphics(preference) {',
  '      f.probes.push(preference);',
  '      return f.failure ? { attempts:[], code:"worker-failed", reason:"Synthetic renderer failure" }',
  '        : { attempts:[], adapter:{ mode:"compatibility", vendor:"Synthetic", software:false, texturePipeline:true, drawPipeline:true } };',
  '    },',
  '    async start(title) {',
  '      f.starts.push(title.titleId);',
  '      if (f.rejectStart) throw Error("Synthetic start rejection");',
  '    },',
  '    stop() { f.stops++; parent.dispatchEvent(new Event("vita-exit")); },',
  '  };',
  '  parent.dispatchEvent(new Event("vita-ready"));',
  '};',
  'if (f.eager) window.releasePlayer();',
  '</script></body></html>',
].join('\n');
const mime = { '.js':'text/javascript; charset=utf-8', '.html':'text/html; charset=utf-8',
  '.css':'text/css; charset=utf-8', '.svg':'image/svg+xml', '.woff2':'font/woff2' };
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'GET');
    const name = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    let body, type = 'text/javascript; charset=utf-8';
    if (name === '/engine.html') { body = engine; type = mime['.html']; }
    else if (name === '/ui/shell.js') body = shell;
    else if (stubs.has(name)) body = stubs.get(name);
    else {
      const relative = name === '/' ? '/index.html' : name.startsWith('/ui/') ? name.slice(3) : null;
      assert.ok(relative, 'fixture must not load core/runtime resources: ' + name);
      const path = resolve(web, '.' + relative);
      assert.ok(path.startsWith(web.endsWith(sep) ? web : web + sep));
      body = await readFile(path);
      type = mime[extname(path)] || 'application/octet-stream';
      if (name === '/') {
        // The tiny engine fixture must have a document before the shell's
        // normal theme initialization; player readiness remains controlled.
        const original = '<script type="module" src="/ui/shell.js"></script>';
        const loader = '<script type="module">' +
          'const frame = document.getElementById("engine");' +
          'if (!frame.contentWindow.releasePlayer) await new Promise(resolve => frame.addEventListener("load", resolve, {once:true}));' +
          'await import("/ui/shell.js");</script>';
        assert.ok(body.toString().includes(original));
        body = body.toString().replace(original, loader);
      }
    }
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control':'no-store' });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
const origin = 'http://127.0.0.1:' + server.address().port;
const result = { schema:1, scope:'Real shell routing; synthetic in-memory title/platform/player; no GPU, Wasm or game startup',
  shellPath, shellSha256:createHash('sha256').update(shell).digest('hex'),
  testScriptSha256:createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex'),
  scenarios:[], passed:false };
let browser;
const tick = page => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
const snapshot = page => page.evaluate(() => ({
  starts:[...window.__routeFixture.starts], probes:[...window.__routeFixture.probes],
  checks:window.__routeFixture.checks, locks:window.__routeFixture.locks,
  stops:window.__routeFixture.stops, forbidden:[...window.__routeFixture.forbidden],
  hash:location.hash, message:document.getElementById('environmentResult').textContent,
  panelOpen:document.body.classList.contains('panel-open'),
  running:document.body.classList.contains('emulator-started'),
}));
try {
  browser = await chromium.launch({ channel:'msedge', headless:true,
    args:['--disable-gpu', '--disable-software-rasterizer', '--disable-webgl', '--disable-background-networking'] });
  result.browser = browser.version();
  for (const scenario of ['late-ready', 'navigate-away', 'replace-pending-title',
    'ready-before-platform', 'initial-ready', 'renderer-failure', 'start-reject']) {
    const context = await browser.newContext({ locale:'zh-CN', viewport:{width:1280,height:720} });
    const row = { scenario, passed:false, errors:[] };
    result.scenarios.push(row);
    try {
      await context.addInitScript(({scenario}) => {
        const recordForbidden = name => {
          (window.top.__routeFixture?.forbidden || []).push(name);
          throw Error('Forbidden runtime entry in route fixture: ' + name);
        };
        window.Worker = class { constructor() { recordForbidden('Worker'); } };
        Object.defineProperty(navigator, 'gpu', { get:() => recordForbidden('GPU') });
        const getContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (kind, ...args) {
          if (['webgl', 'webgl2', 'webgpu'].includes(kind)) recordForbidden(kind);
          return getContext.call(this, kind, ...args);
        };
        if (window !== top) return;
        const f = window.__routeFixture = {
          starts:[], probes:[], checks:0, locks:0, stops:0, forbidden:[], waitTimeouts:0,
          eager:['initial-ready', 'start-reject'].includes(scenario),
          failure:scenario === 'renderer-failure', rejectStart:scenario === 'start-reject',
        };
        f.platformGate = scenario === 'ready-before-platform'
          ? new Promise(resolve => { f.releasePlatform = resolve; }) : Promise.resolve();
        // This test verifies control flow, not wall-clock performance.
        // Only the shell's five-second player wait is accelerated.
        const schedule = window.setTimeout.bind(window);
        window.setTimeout = (callback, delay, ...args) => delay === 5000
          ? schedule(() => { f.waitTimeouts++; callback(...args); }, 30)
          : schedule(callback, delay, ...args);
      }, {scenario});
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      page.on('pageerror', error => row.errors.push(error.stack || error.message));
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.origin !== origin || /(?:\.wasm$|\/(?:pkg|pkg-threads|worker\.js)(?:\/|$))/.test(url.pathname))
          row.errors.push('Unexpected runtime request: ' + url.pathname);
      });
      await page.goto(origin + '/#/play/TEST00001', {waitUntil:'commit'});
      await page.waitForFunction(() => typeof document.getElementById('engine')?.contentWindow.releasePlayer === 'function');
      if (scenario === 'ready-before-platform') {
        await page.waitForFunction(() => window.__routeFixture.waitTimeouts === 1);
        await tick(page);
        await page.evaluate(() => document.getElementById('engine').contentWindow.releasePlayer());
        assert.equal((await snapshot(page)).probes.length, 0, 'platform result has not been committed');
        await page.evaluate(() => window.__routeFixture.releasePlatform());
      } else if (!['initial-ready', 'start-reject'].includes(scenario)) {
        await page.waitForFunction(() => document.getElementById('environmentResult').textContent.includes('仍在加载'));
        await tick(page);
        row.pending = await snapshot(page);
        assert.deepEqual(row.pending.starts, []);
        assert.equal(row.pending.locks, 0);
        if (scenario === 'navigate-away') {
          await page.evaluate(() => { location.hash = '#/about'; });
          await page.waitForFunction(() => document.querySelector('[data-tab="about"]').getAttribute('aria-selected') === 'true');
        } else if (scenario === 'replace-pending-title') {
          await page.evaluate(() => { location.hash = '#/play/TEST00002'; });
          await tick(page);
        }
        await page.evaluate(() => document.getElementById('engine').contentWindow.releasePlayer());
      }
      await page.waitForFunction(() => window.__routeFixture.probes.length > 0 &&
        !document.getElementById('environmentResult').textContent.includes('正在检测'));
      await tick(page);
      row.ready = await snapshot(page);
      const expected = ['navigate-away', 'renderer-failure'].includes(scenario) ? []
        : [scenario === 'replace-pending-title' ? 'TEST00002' : 'TEST00001'];
      assert.deepEqual(row.ready.starts, expected, 'only the still-current pending route is launched once');
      assert.equal(row.ready.locks, expected.length, 'only the in-memory fixture lock is requested');
      assert.equal(row.ready.probes.length, 1);
      const running = expected.length > 0 && scenario !== 'start-reject';
      assert.equal(row.ready.running, running, 'a successful start remains active after settings finish');
      assert.equal(row.ready.stops, scenario === 'start-reject' ? 1 : 0);
      if (row.pending) assert.equal(row.pending.panelOpen, false, 'loading play route does not prematurely call launch');
      if (scenario === 'navigate-away') assert.equal(row.ready.hash, '#/about');
      if (scenario === 'renderer-failure') assert.match(row.ready.message, /Synthetic renderer failure/);
      if (scenario === 'start-reject') {
        assert.equal(row.ready.stops, 1);
        assert.match(await page.locator('#toast').textContent(), /Synthetic start rejection/);
      }
      await page.evaluate(() => {
        window.dispatchEvent(new Event('vita-ready'));
        window.dispatchEvent(new Event('vita-ready'));
      });
      await tick(page);
      row.repeated = await snapshot(page);
      assert.deepEqual(row.repeated.starts, expected, 'repeated readiness cannot restart a consumed route');
      assert.equal(row.repeated.probes.length, 1);
      assert.equal(row.repeated.running, running);
      assert.deepEqual(row.repeated.forbidden, []);
      assert.deepEqual(row.errors, []);
      row.passed = true;
      console.log(scenario + ': ' + (expected.join(',') || 'no start'));
    } finally { await context.close(); }
  }
  result.passed = true;
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await mkdir(dirname(outputPath), {recursive:true});
  await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n');
}

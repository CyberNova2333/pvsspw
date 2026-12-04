// Compare a compatibility WebGPU backend with the game's normal browser-side selection.
// Use the same static origin and a private profile containing the locked Japanese sample and slots 0/4.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { verifyStaticGame } from '../tests/static-pentagram.mjs';
import { textureConversionShader } from '../web/graphics.js';

const [group, folder, ...options] = process.argv.slice(2);
const probeOnly = options.includes('--probe-only');
const shiftCore = options.includes('--shift-core');
const legacyDraw = process.env.PV_GRAPHICS_BASELINE_ROUNDING;
if (legacyDraw) assert.ok(group === 'virgl' && shiftCore, 'the legacy draw control needs the patched virgl fixture');
assert.ok(['virgl', 'desktop'].includes(group) && folder && options.every(o => ['--probe-only', '--shift-core'].includes(o)),
  'Usage: node bench/graphics-pipeline.mjs virgl|desktop <output> [--probe-only] [--shift-core]');
const out = resolve(folder), origin = 'http://127.0.0.1:18893', titleId = 'PCSG00214';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const endpoint = process.env.PV_GRAPHICS_CDP;
const graphicsArgs = ['--use-gl=angle', '--use-angle=gl', '--use-webgpu-adapter=opengles'];
let context;
if (group === 'virgl') {
  assert.ok(endpoint, 'Set PV_GRAPHICS_CDP to the guest Edge loopback debugging endpoint');
  const url = new URL(endpoint);
  assert.equal(url.protocol, 'http:');
  assert.equal(url.hostname, '127.0.0.1');
  const version = await (await fetch(new URL('/json/version', url))).json();
  assert.match(version.Browser, /^Edg\//);
  assert.match(version['User-Agent'], /HeadlessChrome.*Edg\//);
  const guest = await chromium.connectOverCDP(url.origin, { noDefaults: true });
  context = probeOnly ? await guest.newContext() : guest.contexts()[0];
} else {
  let profile = '';
  if (!probeOnly) {
    assert.ok(process.env.PV_GRAPHICS_PROFILE, 'Set PV_GRAPHICS_PROFILE to a disposable copy of the closed fixture');
    profile = resolve(process.env.PV_GRAPHICS_PROFILE);
    assert.ok(profile.startsWith(resolve('.cache') + '/') || profile.startsWith(resolve('artifacts') + '/'));
  }
  context = await chromium.launchPersistentContext(profile, { channel: 'msedge', headless: true,
    args: graphicsArgs,
    ignoreDefaultArgs: ['--enable-unsafe-swiftshader'], viewport: { width: 1280, height: 720 } });
}
const browser = context.browser();
const page = await context.newPage();
const json = (name, data) => writeFile(join(out, name + '.json'), JSON.stringify(data, null, 2) + '\n');

async function compileControls({ division, shift, entryPoint }) {
  const adapter = await navigator.gpu.requestAdapter({ featureLevel: 'compatibility', powerPreference: 'high-performance' });
  const device = await adapter.requestDevice();
  const results = {};
  try {
    for (const [name, code] of Object.entries({ shift, division })) {
      const module = device.createShaderModule({ code });
      const errors = (await module.getCompilationInfo()).messages.filter(m => m.type === 'error').map(m => m.message);
      try {
        await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint } });
        results[name] = { created: true, wgslErrors: errors };
      } catch (e) {
        const lines = String(e.message).split('\n');
        results[name] = { created: false, wgslErrors: errors, name: e.name, reason: e.reason,
          diagnostic: (lines.find(l => /error:/i.test(l)) || lines[0]).trim().slice(0, 240) };
      }
    }
  } finally { device.destroy(); }
  return results;
}

async function shaderControls(division, shift, entryPoint) {
  const results = await page.evaluate(async ({ body, shaders }) => {
    const source = 'onmessage = async ({ data }) => { try { postMessage(await (' + body +
      ')(data)); } catch (error) { postMessage({ error: String(error) }); } }';
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const worker = new Worker(url);
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error('Standalone pipeline check timed out')), 20000);
        worker.onmessage = e => e.data.error ? reject(Error(e.data.error)) : resolve(e.data);
        worker.onerror = e => reject(Error(e.message));
        worker.postMessage(shaders);
      });
    } finally {
      clearTimeout(timer);
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  }, { body: compileControls.toString(), shaders: { division, shift, entryPoint } });
  assert.equal(results.shift.created, true);
  assert.equal(results.division.created, group === 'desktop');
  for (const variant of Object.values(results)) assert.deepEqual(variant.wgslErrors, []);
  return results;
}

async function fullTextureControl(path) {
  const entryPoint = 'convert_yuv420p2_tex';
  const division = await readFile(path, 'utf8');
  const start = division.indexOf('fn ' + entryPoint + '(');
  assert.ok(start >= 0);
  const end = division.indexOf('\n}', start);
  assert.ok(end > start);
  const body = division.slice(start, end);
  const dimensions = /\(P\.(width|height) \+ 1u\) \/ 2u/g;
  assert.deepEqual([...body.matchAll(dimensions)].map(m => m[1]), ['width', 'height']);
  const shift = division.slice(0, start) + body.replace(dimensions, '(P.$1 + 1u) >> 1u') + division.slice(end);
  return { entryPoint, sourceSha256: hash(division), rightShiftSha256: hash(shift),
    controls: await shaderControls(division, shift, entryPoint) };
}

async function fingerprintInstalled(id) {
  const opfs = await import('/opfs.js');
  const hex = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    x => x.toString(16).padStart(2, '0')).join('');
  const files = (await opfs.listTitleFiles(id)).filter(([path]) => path.startsWith('files/') || path.startsWith('repatch/'))
    .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  let manifest = '', total = 0;
  for (const [path, handle] of files) {
    const file = await handle.getFile(), chunks = [];
    for (let start = 0; start < file.size; start += 8*1024*1024)
      chunks.push(await hex(await file.slice(start, start + 8*1024*1024).arrayBuffer()));
    manifest += path + '\t' + file.size + '\t' + chunks.join('') + '\n';
    total += file.size;
  }
  return { count: files.length, bytes: total, sha256: await hex(new TextEncoder().encode(manifest)) };
}

async function loadChapter(frame) {
  const dialog = frame.locator('#save-dialog[open]');
  const key = await frame.evaluate(async id => (await (await import('/store.js')).effective(id)).keyboard.start, titleId);
  for (let i = 0; i < 3 && !await dialog.isVisible(); i++) {
    await frame.locator('#screen').focus();
    await page.keyboard.down(key);
    try { await page.waitForTimeout(130); } finally { await page.keyboard.up(key); }
    await page.waitForTimeout(2300);
  }
  await dialog.locator('select').waitFor();
  assert.match(await dialog.innerText(), /读取游戏进度/);
  const slots = await dialog.locator('option').evaluateAll(opts => opts.map(o => o.value));
  await dialog.locator('select').selectOption('4');
  await dialog.locator('[data-action="ok"]').click();
  await dialog.getByText(/确认读取/).waitFor();
  await dialog.locator('[data-action="ok"]').click();
  await dialog.getByText(/读取完成/).waitFor();
  await dialog.locator('[data-action="ok"]').click();
  await dialog.waitFor({ state:'hidden' });
  await page.waitForTimeout(2500);
  const picture = await page.screenshot({path:join(out,'loaded-chapter.jpg'),type:'jpeg',quality:86});
  return { slots, selected:4, screenshotSha256:hash(picture) };
}

async function run() {
  await mkdir(out, { recursive:true });
  if (legacyDraw) {
    const source = await readFile(legacyDraw, 'utf8');
    assert.ok(source.includes('let normal = nb + select(0u, 1u,'));
    await context.route('**/probe-gxp-f16.wgsl', route => route.fulfill({ body: source, contentType: 'text/plain' }));
  }
  await page.setViewportSize({width:1280,height:720});
  page.setDefaultTimeout(45000);
  const cdp = await browser.newBrowserCDPSession();
  const system = await cdp.send('SystemInfo.getInfo');
  await cdp.detach();
  const gpu = system.gpu.auxAttributes.glRenderer;
  assert.match(gpu, group === 'virgl' ? /virgl.*Intel/i : /NVIDIA.*5070 Ti/i);
  const GPU_FLAG = /^--(?:use-(?:gl|angle|webgpu-adapter)|enable-unsafe-(?:webgpu|swiftshader)|ignore-gpu-blocklist|disable-(?:gpu|webgl|software-rasterizer))(?:=|$)|^--disable-blink-features=WebGPU$/;
  const effectiveArgs = system.commandLine.split(/\s+/).filter(arg => GPU_FLAG.test(arg));
  assert.deepEqual(effectiveArgs, graphicsArgs);
  const requests = [];
  // The cloned fixture already has the previous player's HTTP cache at this origin.
  if (!probeOnly) {
    const network = await context.newCDPSession(page);
    await network.send('Network.clearBrowserCache');
    await network.detach();
  }
  context.on('request', r => { if (/^https?:/.test(r.url())) requests.push([r.method(), r.url()]); });
  await page.goto(origin + '/#/diagnostics', {waitUntil:'domcontentloaded'});
  await page.waitForFunction(() => crossOriginIsolated && document.querySelector('#retryEnvironment')?.disabled === false
    && document.querySelector('#engine')?.contentWindow?.PVPlayback, null, {timeout:90000});
  assert.equal(await page.evaluate(async () => typeof (await import('/ui/graphics.js')).probeTextureConversion), 'function');
  await page.evaluate(() => {
    window.pipelineTestReport = new Promise(resolve => document.addEventListener('click', e => {
      const link = e.target.closest('a[download="pvsspw-diagnostics.json"]');
      if (link) { e.preventDefault(); resolve(fetch(link.href).then(r => r.json())); }
    }, {capture:true}));
  });
  await page.locator('#exportReport').click();
  const report = await page.evaluate(() => window.pipelineTestReport);
  await json('diagnostics', report.graphics);
  const source = await page.evaluate(async () => (await fetch('/demo-info.json')).json());
  const shiftPatch = hash(await readFile('patches/vitaslop-yuv-chroma-shift.patch'));
  assert.equal(source.testBuild, true);
  assert.equal(source.coreRevision.split('+').includes(shiftPatch), shiftCore, 'wrong core patch stack');
  const selected = report.graphics.adapter;
  assert.ok(selected && !selected.software);
  assert.equal(report.graphics.source, 'render-worker');
  if (legacyDraw) {
    assert.equal(selected.mode, 'webgl2');
    assert.equal(report.graphics.webgpuFailure, 'draw-pipeline-failed');
    assert.ok(report.graphics.attempts.some(a => a.stage === 'draw-pipeline' && /float.*uint/i.test(a.result)));
  } else if (group === 'virgl' && !shiftCore) {
    assert.equal(selected.mode,'webgl2');
    assert.equal(report.graphics.webgpuFailure,'pipeline-failed');
  } else {
    assert.equal(selected.mode,'compatibility');
    assert.equal(selected.texturePipeline,true);
    if (shiftCore) {
      assert.equal(selected.textureChroma, 'shift');
      assert.equal(selected.drawPipeline, true);
    }
  }
  const controls = await shaderControls(textureConversionShader, textureConversionShader.replace('/ 2u', '>> 1u'), 'main');
  const pipeline = { browser: browser.version(), gpu, effectiveArgs, selected, controls };
  if (legacyDraw) pipeline.drawControlSha256 = hash(await readFile(legacyDraw));
  if (probeOnly) {
    const installedTitles = await page.evaluate(async () => (await (await import('/store.js')).listTitles()).length);
    assert.equal(installedTitles, 0);
    if (process.env.PV_GRAPHICS_TEXENC) pipeline.fullTexture = await fullTextureControl(process.env.PV_GRAPHICS_TEXENC);
    await json('pipeline', { ...pipeline, installedTitles });
    console.log(group, selected.mode, 'verified without installing a game');
    return;
  }
  const installed = await page.evaluate(fingerprintInstalled,titleId);
  assert.equal(installed.count,63);
  const graphicsSha256 = await page.evaluate(async () => {
    const response = await fetch('/ui/graphics.js');
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await response.arrayBuffer()));
    return Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
  });
  await json('probe',{...pipeline,installed,graphicsSha256,source});
  await page.evaluate(async id => {
    const s=await import('/store.js');
    const old=s.titleSettings(id);
    s.saveTitleSettings(id,{...old,pad:{mode:'hidden'},knobs:{...old.knobs,VITASLOP_SMP:'1',VITASLOP_SMP_WORKERS:'3',VITASLOP_GPU_BUDGET:'1'}});
    for(const k of ['fsr1','frameflow','gamesr']) localStorage.setItem('pvsspw.'+k,'off');
  },titleId);
  const wasmPath = '/pkg-threads/vitaslop_web_bg.wasm';
  const wasmResponses = [];
  const watchWasm = response => {
    if (new URL(response.url()).pathname === wasmPath && response.status() === 200)
      wasmResponses.push(response.body().then(hash).catch(() => null));
  };
  const frame = page.frames().find(f => new URL(f.url()).pathname === '/engine.html');
  if (shiftCore) {
    context.on('response', watchWasm);
    await frame.evaluate(() => {
      const observed = window.pvShaderTrial = { reports: 0, errorReports: 0 };
      const NativeWorker = window.Worker;
      window.Worker = class extends NativeWorker {
        constructor(url, options) {
          super(url, options);
          if (new URL(url, location.href).pathname !== '/worker.js') return;
          this.addEventListener('message', ({ data }) => {
            if (data?.type !== 'report' || data.id !== 'diag') return;
            observed.reports++;
            if (/GPU(?:Validation|Internal)Error|Invalid (?:RenderPipeline|ComputePipeline|CommandBuffer)|Program compilation failed/i.test(data.text))
              observed.errorReports++;
          });
        }
      };
    });
  }
  const game = await verifyStaticGame(page,selected,{installed:true,output:out});
  context.off('response', watchWasm);
  if (shiftCore) {
    assert.match(game.adapter, legacyDraw ? /WebGL2/i : /compatibility/i);
    assert.doesNotMatch(game.adapter, /SwiftShader|llvmpipe/i);
    assert.equal(new URLSearchParams(game.gameWorkerQuery).get('uiMode'), selected.mode);
    const loaded = (await Promise.all(wasmResponses)).filter(Boolean);
    assert.ok(loaded.includes(game.wasmSha256), 'actual threaded Wasm response differs from the static manifest');
    game.loadedWasmSha256 = game.wasmSha256;
  }
  assert.equal(game.uiGraphicsSha256,graphicsSha256);
  const knobs = await frame.evaluate(() => window.__runKnobs);
  assert.equal(knobs.VITASLOP_SMP_WORKERS,'3');
  assert.equal(knobs.VITASLOP_GPU_BUDGET,'1');
  assert.equal(new URLSearchParams(game.gameWorkerQuery).get('smp'),'1');
  await json('game', game);
  const chapter = await loadChapter(frame);
  if (shiftCore) {
    chapter.renderDiagnostics = await frame.evaluate(() => window.pvShaderTrial);
    assert.ok(chapter.renderDiagnostics.reports > 0);
    assert.equal(chapter.renderDiagnostics.errorReports, 0, 'game worker reported a GPU pipeline error');
  }
  assert.ok(requests.every(([method,url]) => new URL(url).origin === origin && ['GET','HEAD'].includes(method)
    && !/^\/__(?:local|bench|input)(?:\/|$)/.test(new URL(url).pathname)), 'player used a non-static endpoint');
  await json('chapter',{...chapter,staticRequests:requests.length,threads:3,queueLagRuleMs:150});
  console.log(group,selected.mode,'verified opening and loaded slot 4');
}

try {
  await run();
} catch (error) {
  const frame = page.frames().find(f => new URL(f.url()).pathname === '/engine.html');
  if (frame && !page.isClosed()) {
    await page.screenshot({ path: join(out, 'failed.jpg'), timeout: 5000 }).catch(() => {});
    const state = await frame.evaluate(() => ({
      playback: window.PVPlayback?.result(), adapter: window.vitaPlayer?.reports.adapter,
      diag: window.vitaPlayer?.reports.diag?.slice(-5000),
    })).catch(() => null);
    await json('failure', { error: String(error), state }).catch(() => {});
  }
  throw error;
} finally {
  await page.close();
  if (group === 'virgl') {
    if (probeOnly) await context.close();
    await browser.close();
  } else await context.close();
}

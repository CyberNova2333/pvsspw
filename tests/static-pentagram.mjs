// Optional real-game check for static-graphics.mjs. Private inputs stay in the browser's file picker.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const sha = data => createHash('sha256').update(data).digest('hex');

async function samplePixels(page, screenshots) {
  return page.evaluate(async encoded => {
    const pixels = [];
    const canvas = new OffscreenCanvas(160, 90);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    for (const data of encoded) {
      const image = new Image();
      image.src = 'data:image/png;base64,' + data;
      await image.decode();
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      pixels.push(context.getImageData(0, 0, canvas.width, canvas.height).data);
    }
    let red = 0, gray = 0, difference = 0;
    for (let i = 0; i < pixels[0].length; i += 4) {
      const [r, g, b] = pixels[0].subarray(i, i + 3);
      if (r > 110 && r > 1.5 * g && g > b) red++;
      if (r > 60 && r < 190 && r === g) gray++;
      if (pixels.length === 2)
        for (let c = 0; c < 3; c++) difference += Math.abs(pixels[0][i+c] - pixels[1][i+c]);
    }
    return { red, gray, meanRgbDifference: difference / (canvas.width * canvas.height * 3) };
  }, screenshots.map(image => image.toString('base64')));
}

export async function verifyStaticGame(page, adapter, {
  single = false, installed = false, output = process.env.PV_UI_OUTPUT || 'artifacts/static-webgpu',
} = {}) {
  const archive = process.env.PV_GAME_ZIP || '.cache/pvsspw/inputs/PCSG00214.zip';
  const repatch = process.env.PV_REPATCH_ZIP || '.cache/pvsspw/inputs/vitaslop-sas.zip';
  const lock = JSON.parse(await readFile('bench/sample.lock.json'));
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(archive)) hash.update(bytes);
  const sampleSha256 = hash.digest('hex');
  assert.equal(sampleSha256, lock['PCSG00214.zip'].sha256);
  await mkdir(output, { recursive: true });

  const gpuErrors = [];
  page.on('console', message => {
    if (/GPUValidationError|(?:WebGPU|WebGL2) uncaptured error|GL_INVALID_(?:ENUM|VALUE|OPERATION|FRAMEBUFFER_OPERATION)|GL_OUT_OF_MEMORY/i.test(message.text())) gpuErrors.push(message.text());
  });
  await page.locator('#panelTabLibrary').click();
  if (!installed) {
    await page.locator('#gameFile').setInputFiles(archive);
    await page.waitForFunction(() => document.querySelector('#titles').textContent.includes('PCSG00214'));
    const choose = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: '导入 rePatch' }).click();
    await (await choose).setFiles(repatch);
  }
  await page.waitForFunction(() => document.querySelector('#titles').textContent.includes('rePatch 已启用'));
  if (single) await page.evaluate(async titleId => {
    const { titleSettings, saveTitleSettings } = await import('/store.js');
    const stored = titleSettings(titleId);
    saveTitleSettings(titleId, { ...stored, knobs: { ...stored.knobs, VITASLOP_SMP: '0' } });
  }, lock.titleId);
  await page.locator('#panelCloseBtn').click();
  if (adapter.software) page.once('dialog', dialog => dialog.accept());
  await page.locator('#idleStartBtn').click();
  const frame = page.frames().find(f => new URL(f.url()).pathname === '/engine.html');
  const sinceStart = () => frame.evaluate(() =>
    Math.round(performance.timeOrigin + performance.now() - window.PVPlayback.result().started));
  const screen = frame.locator('#screen');
  await frame.waitForFunction(() => window.PVPlayback.result().events >= 4, null, { timeout: 90000 });
  const warningEnds = Date.now() + 35000;
  let warning, warningCapturedByMs;
  while (Date.now() < warningEnds) {
    const image = await screen.screenshot();
    const capturedBy = await sinceStart();
    const { red, gray } = await samplePixels(page, [image]);
    if (red > 5 && gray > 200) {
      warning = image;
      warningCapturedByMs = capturedBy;
      break;
    }
    await page.waitForTimeout(200);
  }
  assert.ok(warning, 'Japanese warning not found on the composited game canvas');
  await writeFile(join(output, 'static-warning.png'), warning);
  console.log('Verified Japanese warning on the game canvas');
  await frame.waitForFunction(() => /SceAvPlayer: (first picture handed out|per picture)/.test(window.vitaPlayer.reports.diag),
    null, { timeout: 180000, polling: 250 });
  // Allow the movie to pass its initial fade before checking two composited frames.
  await page.waitForTimeout(7500);
  const op = await screen.screenshot();
  const opCapturedByMs = await sinceStart();
  await page.waitForTimeout(1600);
  const next = await screen.screenshot();
  const nextOpCapturedByMs = await sinceStart();
  const { meanRgbDifference } = await samplePixels(page, [op, next]);
  assert.ok(meanRgbDifference > 2, 'OP samples show insufficient visible motion');
  await writeFile(join(output, 'static-op.png'), op);
  await writeFile(join(output, 'static-op-next.png'), next);
  const state = await frame.evaluate(() => ({
    playback: window.PVPlayback.result(), adapter: window.vitaPlayer.reports.adapter,
  }));
  assert.equal(state.playback.fault, null);
  if (adapter.mode === 'webgl2') assert.match(state.adapter, /WebGL2/);
  assert.deepEqual(gpuErrors, []);
  const gameWorker = page.workers().map(w => new URL(w.url()))
    .find(url => url.pathname === '/worker.js' && !url.searchParams.has('uiGraphicsProbe'));
  assert.ok(gameWorker, 'missing production game worker');
  if (adapter.mode === 'webgl2') {
    assert.equal(gameWorker.searchParams.get('uiMode'), 'webgl2');
    for (const key of ['uiPresent', 'uiFrameflow', 'uiSr']) assert.equal(gameWorker.searchParams.has(key), false);
  }
  const core = gameWorker.searchParams.get('smp') === '1' ? 'pkg-threads' : 'pkg';
  if (single) assert.equal(core, 'pkg');
  const manifest = await page.evaluate(async () => (await fetch('/publication-files.json')).json());
  return {
    titleId: lock.titleId, sampleSha256, ...state, gameWorkerQuery: gameWorker.search,
    wasmSha256: manifest[core + '/vitaslop_web_bg.wasm'].sha256,
    uiGraphicsSha256: manifest['ui/graphics.js'].sha256,
    graphicsValidationErrors: gpuErrors.length,
    ...(adapter.mode === 'webgl2' ? {} : { webgpuValidationErrors: gpuErrors.length }),
    pictureEvidence: {
      warningSha256: sha(warning), warningCapturedByMs, openingSha256: sha(op), nextOpeningSha256: sha(next),
      opCapturedByMs, nextOpCapturedByMs, sampleWidth: 160, sampleHeight: 90, meanRgbDifference, sampleDelayRequestedMs: 1600,
    },
  };
}

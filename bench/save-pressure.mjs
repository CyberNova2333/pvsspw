// SPDX-License-Identifier: AGPL-3.0-only
// Observe only the Edge discards management page while Playwright is disconnected.
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {access, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

function inspectRows(urls) {
  const found = {};
  function visit(root) {
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) visit(element.shadowRoot);
      if (element.tagName !== 'TR') continue;
      const cells = element.cells;
      const url = cells[3]?.innerText.trim();
      if (!urls.includes(url)) continue;
      found[url] = {visibility: cells[4].innerText.trim(), loading: cells[5].innerText.trim(),
        lifecycle: cells[6].innerText.trim(), eligible: cells[7].innerText.trim().startsWith('✔'),
        restrictions: (cells[7].querySelector('.tooltip')?.textContent || '').trim(),
        discardCount: Number(cells[9].innerText.trim())};
    }
  }
  visit(document);
  return found;
}

async function openSocket(endpoint, address) {
  const targetURL = new URL(address);
  assert.equal(targetURL.host, new URL(endpoint).host);
  const ws = new WebSocket(targetURL);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
  let seq = 0;
  function send(method, params) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); ws.removeEventListener('message', handle); };
      const handle = event => {
        const reply = JSON.parse(event.data);
        if (reply.id !== id) return;
        done();
        if (reply.error || reply.result?.exceptionDetails) reject(Error('Edge could not answer ' + method));
        else resolve(reply.result);
      };
      const timer = setTimeout(() => { done(); reject(Error(method + ' timed out')); }, 10000);
      ws.addEventListener('message', handle);
      ws.send(JSON.stringify({id, method, params}));
    });
  }
  return {send, close: () => ws.close()};
}

async function monitorSession(endpoint) {
  const targets = await (await fetch(new URL('/json/list', endpoint))).json();
  const matches = targets.filter(t => t.type === 'page' && t.url === 'edge://discards/');
  assert.equal(matches.length, 1, 'one browser management page required');
  const client = await openSocket(endpoint, matches[0].webSocketDebuggerUrl);
  return {
    async rows(urls) {
      const expression = '(' + inspectRows.toString() + ')(' + JSON.stringify(urls) + ')';
      const result = await client.send('Runtime.evaluate', {expression, returnByValue: true});
      return result.result.value;
    },
    close: client.close
  };
}

export async function recordPressureHistogram(endpoint, out, stage) {
  const info = await (await fetch(new URL('/json/version', endpoint))).json();
  const client = await openSocket(endpoint, info.webSocketDebuggerUrl);
  try {
    const {histograms} = await client.send('Browser.getHistograms', {query: 'Memory.PressureLevel2'});
    await writeFile(join(out, 'browser-' + stage + '.json'), JSON.stringify({time: Date.now(), histograms}, null, 2) + '\n');
  } finally { client.close(); }
}

export async function recordScopeProcesses(endpoint, out, stage, expected) {
  const info = await (await fetch(new URL('/json/version', endpoint))).json();
  const client = await openSocket(endpoint, info.webSocketDebuggerUrl);
  try {
    const {processInfo} = await client.send('SystemInfo.getProcessInfo', {});
    const processes = [];
    for (const process of processInfo.filter(p => ['browser','renderer','GPU'].includes(p.type))) {
      let scope;
      try { scope = (await readFile('/proc/'+process.id+'/cgroup', 'utf8')).trim().replace(/^0::/, ''); }
      catch (e) { if (e.code === 'ENOENT' && process.type === 'renderer') continue; throw e; }
      assert.equal(scope, expected, 'the browser, GPU and renderer processes must share the bounded scope');
      processes.push({type:process.type, scope});
    }
    assert.ok(['browser','renderer','GPU'].every(type => processes.some(p => p.type === type)));
    await writeFile(join(out,'processes-'+stage+'.json'), JSON.stringify({time:Date.now(), processes},null,2)+'\n');
  } finally { client.close(); }
}

export async function attachPressureBrowser(chromium, endpoint) {
  const u = new URL(endpoint);
  assert.ok(u.protocol === 'http:' && u.hostname === '127.0.0.1' && u.port, 'use a loopback CDP forwarding port');
  const meta = await (await fetch(new URL('/json/version', u))).json();
  assert.match(meta.Browser, /^Edg\//);
  assert.match(meta['User-Agent'], /HeadlessChrome.*Edg\//);
  const browser = await chromium.connectOverCDP(u.origin, {noDefaults:true});
  assert.equal(browser.contexts().length, 1);
  return browser;
}

export async function guestCommandLine(cdp, context) {
  try { return (await cdp.send('Browser.getBrowserCommandLine')).arguments; }
  catch {
    const version = await context.newPage();
    try {
      await version.goto('edge://version/');
      return await version.locator('#command_line').innerText();
    } finally { await version.close(); }
  }
}

// The controller and isolated allocator share one fresh directory.
export function pressureSignals(dir, localScope = false) {
  return {
    async start() {
      const guest = JSON.parse(await readFile(join(dir,'guest.json'),'utf8'));
      const controllerBoot=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
      if(localScope) assert.ok(guest.isolation==='cgroup' && guest.bootId===controllerBoot && guest.cgroup.endsWith('.scope'));
      else assert.ok(guest.bootId && guest.bootId!==controllerBoot && guest.oomKills!==undefined,
        'pressure metrics must come from the separate guest');
      await writeFile(join(dir,'pressure.start'),'start\n',{flag:'wx'});
      return guest;
    },
    async stop() {
      await writeFile(join(dir,'pressure.stop'),'stop\n');
      for(let i=0;i<40;i++) {
        try { await access(join(dir,'released')); return; }
        catch(e) { if(e.code!=='ENOENT') throw e; }
        await sleep(500);
      }
      throw Error('The guest did not release its memory workload');
    }
  };
}

export async function observePressure({endpoint, browser, context, page, out, startGuest, stopGuest}) {
  const before = await page.evaluate(() => {
    const marker = crypto.randomUUID();
    sessionStorage.setItem('pvsspw.pressure-test', marker);
    return {marker, timeOrigin:performance.timeOrigin, url:location.href, wasDiscarded:document.wasDiscarded,
      playing:document.body.classList.contains('emulator-started')};
  });
  assert.ok(before.playing && !before.wasDiscarded);
  const control = await context.newPage();
  const controlUrl = new URL('/demo-info.json?pressure-control', before.url).href;
  await control.goto(controlUrl);
  const monitor = await context.newPage();
  await monitor.goto('edge://discards/');
  await monitor.bringToFront();
  const observer = await monitorSession(endpoint);
  const samples = [];
  const start = Date.now();
  const urls = [before.url, controlUrl];
  async function sample(phase) {
    const entries = await observer.rows(urls);
    const row = {elapsedMs:Date.now()-start, epochMs:Date.now(), phase, game:entries[urls[0]], control:entries[urls[1]]};
    assert.ok(row.game && row.control, 'missing game or comparison tab');
    samples.push(row);
    return row;
  }
  let pressureStarted = false;
  let observationError;
  try {
    await browser.close(); // disconnect a connectOverCDP client; the standalone Edge keeps running.
    let settled;
    const end = start + 660_000;
    do {
      await sleep(2000);
      const s = await sample('settle');
      assert.equal(s.game.visibility, 'hidden');
      assert.equal(s.control.visibility, 'hidden');
      if (s.control.eligible && !/DevTools|recently visible/i.test(s.game.restrictions)) { settled = s; break; }
      if (s.game.discardCount || s.control.discardCount) throw Error('Discard before test pressure');
    } while (Date.now() < end);
    assert.ok(settled && !/DevTools/i.test(settled.game.restrictions + settled.control.restrictions),
      'Edge must finish the recently-visible interval with the game debugger detached');
    assert.ok(settled.game.discardCount===0 && settled.control.discardCount===0);
    await recordPressureHistogram(endpoint, out, 'before');
    const pressureAt = Date.now();
    const startEvidence = await startGuest();
    pressureStarted = true;
    let row;
    let sampled = false;
    do {
      await sleep(1500);
      row = await sample('pressure');
      if (!sampled && Date.now()-pressureAt >= 60_000) {
        await recordPressureHistogram(endpoint, out, 'under-load');
        sampled = true;
      }
      assert.ok(!/DevTools/i.test(row.game.restrictions + row.control.restrictions), 'a target was debugged during the test');
      if (row.game.discardCount > 0) {
        assert.equal(row.game.loading, 'unloaded');
        assert.match(row.game.lifecycle, /^discarded/i);
        break;
      }
    } while (Date.now()-pressureAt < 125_000);
    await stopGuest();
    pressureStarted = false;
    const steady = await sample('release');
    await recordPressureHistogram(endpoint, out, 'after');
    return {before, controlUrl, settled, pressureAt, startEvidence, final:steady,
      gameDiscarded:steady.game.discardCount>0, samples};
  } catch (error) {
    observationError = error;
    throw error;
  } finally {
    try {
      if (pressureStarted) await stopGuest();
    } catch (cleanupError) {
      if (observationError) throw new AggregateError([observationError, cleanupError],
        observationError.message + '. Releasing the pressure workload also failed. ' + cleanupError.message);
      throw cleanupError;
    } finally {
      observer.close();
      await writeFile(join(out, 'pressure-observations.json'),JSON.stringify({before,controlUrl,samples},null,2)+'\n');
    }
  }
}

// A native LOAD dialog can stay responsive over an entirely black game canvas.
// Capture both before ending a trial that never reaches the opening movie.
export async function captureOpeningFailure({frame, shot, tap, save}) {
  const observations = [];
  await shot('opening-inspection');
  for (const stage of ['before', 'first-start', 'second-start']) {
    if (stage !== 'before') {
      await tap('start', 150);
      await sleep(stage === 'first-start' ? 3500 : 3000);
    } else {
      await sleep(2000);
    }
    await shot('virgl-' + stage);
    observations.push(await frame.evaluate(() => {
      const {events: reports, fault} = PVPlayback.result();
      const screen = document.getElementById('screen');
      const dialog = document.getElementById('save-dialog');
      return {reports, fault, screen: [screen.width, screen.height],
        dialog: dialog.open, dialogText: dialog.open ? dialog.innerText : null};
    }));
  }
  await save('startup-probe', observations);
}

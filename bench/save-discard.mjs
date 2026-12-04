// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {saveMenuSteps} from './save-handoff.mjs';

export function discardCommands(touch) {
  const {title, slot, scene, menu}=saveMenuSteps(touch);
  return [...title('source-offer'), ...slot('source-slot',4), 'dialog source-confirm ok', 'dialog source-read ok',
    ...scene('source-chapter',true), ...menu('save-menu'), ...slot('new-slot',2), 'dialog save-confirm ok',
    'dialog save-complete inspect', 'saved acknowledged', ...(touch?['touchlog source-contacts']:[]),
    'discard lifecycle', ...title('restored-offer'), ...slot('restored-slot',2), 'dialog restored-confirm ok',
    'dialog restored-read ok', ...scene('restored-chapter',true), 'saved after-load', ...(touch?['touchlog restored-contacts']:[])];
}

// Only the scratch Edge profile loads this extension. The game and published site
// use their normal storage and launch paths. Edge can replace the internal tab ID
// when it discards a renderer; activate the returned ID in the original tab strip.
export async function loadDiscardDriver(cd) {
  const path=fileURLToPath(new URL('./discard-extension/',import.meta.url));
  return (await cd.send('Extensions.loadUnpacked',{path})).id;
}

export function waitForLibrary(page) {
  return page.waitForFunction(()=>crossOriginIsolated && document.getElementById('engine')?.contentWindow?.PVPlayback &&
    document.getElementById('retryEnvironment')?.disabled===false &&
    /绘制游戏|已.*创建 WebGPU 设备|游戏工作线程已通过 WebGPU 纹理转换(?:和游戏绘制)?管线检测/.test(document.getElementById('environmentResult')?.textContent),null,{timeout:45000});
}

export async function discardAndReactivate({context, id, game, watch, playing}) {
  const before=await game.evaluate(()=>{
    const marker=crypto.randomUUID();
    sessionStorage.setItem('pvsspw.discard-test',marker);
    return {marker,url:location.href,timeOrigin:performance.timeOrigin,wasDiscarded:document.wasDiscarded,
      playing:document.body.classList.contains('emulator-started')};
  });
  assert.equal(before.playing,playing);
  assert.equal(before.wasDiscarded,false);
  const control=await context.newPage();
  let monitor;
  try {
    await control.goto(`chrome-extension://${id}/control.html`);
    monitor=await context.newPage();
    await monitor.goto('edge://discards/');
    await monitor.bringToFront();
    const row=monitor.getByRole('row').filter({has:monitor.getByRole('cell',{name:before.url,exact:true})});
    const cells=row.getByRole('cell');
    const counts=()=>cells.evaluateAll(c=>({visibility:c[4].innerText.trim(),loading:c[5].innerText.trim(),
      lifecycle:c[6].innerText.trim(),discardCount:Number(c[9].innerText.trim())}));
    await row.getByRole('cell',{name:'hidden',exact:true}).first().waitFor({timeout:10000});
    const initial=await counts();
    const tab=await control.evaluate(async url=>{
      const matches=(await chrome.tabs.query({currentWindow:true})).filter(t=>t.url===url);
      if(matches.length!==1 || matches[0].active || matches[0].discarded) throw Error('Expected one live, background game tab');
      const pick=t=>({windowId:t.windowId,index:t.index,id:t.id,url:t.url,active:t.active,discarded:t.discarded,status:t.status});
      const parked=await chrome.tabs.discard(matches[0].id);
      return {before:pick(matches[0]),parked:pick(await chrome.tabs.get(parked.id))};
    },before.url);
    assert.ok(tab.parked.discarded && !tab.parked.active && tab.parked.status==='unloaded');
    for(const key of ['url','windowId','index']) assert.equal(tab.parked[key],tab.before[key]);
    await row.getByRole('cell',{name:/^discarded/i}).waitFor({timeout:15000});
    const discarded=await counts();
    assert.equal(discarded.discardCount,initial.discardCount+1);
    assert.equal(discarded.loading,'unloaded');
    // Register before activation: a discarded tab may have no Playwright Page.
    const [restored]=await Promise.all([context.waitForEvent('page',{timeout:15000}),
      control.evaluate(id=>chrome.tabs.update(id,{active:true}),tab.parked.id)]);
    watch(restored);
    await restored.waitForURL(before.url,{waitUntil:'domcontentloaded'});
    await waitForLibrary(restored);
    const after=await restored.evaluate(()=>({marker:sessionStorage.getItem('pvsspw.discard-test'),url:location.href,
      timeOrigin:performance.timeOrigin,wasDiscarded:document.wasDiscarded,playing:document.body.classList.contains('emulator-started'),
      status:document.getElementById('statusText').textContent,home:document.getElementById('idleSubtitle').textContent,canStart:!document.getElementById('idleStartBtn').disabled}));
    assert.ok(after.wasDiscarded && after.timeOrigin>before.timeOrigin && after.marker===before.marker && after.url===before.url);
    return {page:restored,evidence:{before,tab,initial,discarded,after}};
  } finally {
    if(monitor) await monitor.close();
    await control.close();
  }
}

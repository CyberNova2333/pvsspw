// SPDX-License-Identifier: AGPL-3.0-only
// Exercise a second workbench document in the same Edge profile using its real controls.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';

export function hideWindowLocks() {
  Object.defineProperty(navigator, 'locks', {value:undefined,configurable:true});
}

export async function openPeer({context, origin, masked, touch}) {
  const peer=await context.newPage();
  if(masked) await peer.addInitScript(hideWindowLocks);
  await peer.goto(origin+'/#/diagnostics',{waitUntil:'domcontentloaded'});
  await peer.waitForFunction(()=>crossOriginIsolated && document.getElementById('retryEnvironment')?.disabled===false);
  if(touch) await peer.evaluate(()=>{
    window.pvHandoffContacts=[];
    document.addEventListener('pointerdown', e=>{
      const button=e.target.closest('button');
      if(button) window.pvHandoffContacts.push({button:button.id||button.textContent.trim(),type:e.pointerType,trusted:e.isTrusted});
    },true);
  });
  return peer;
}
async function shellState(page) {
  return page.evaluate(()=>({
    originTime:performance.timeOrigin, locks:!!navigator.locks, active:document.body.classList.contains('emulator-started'),
    status:document.getElementById('statusText').textContent, contacts:window.pvHandoffContacts?.slice(),
    playback:document.getElementById('engine').contentWindow.PVPlayback?.result()?.started ?? null,
  }));
}
export async function peerAttempt({peer,owner,action,expected,backup,stored,out,label,touch}) {
  const activate=button=>touch?button.tap():button.click();
  const occupied='另一标签页正在游玩或写入文件';
  const before=await stored(peer);
  const questions=[];
  let sourceSha256;
  if(action==='peerplay') {
    await activate(peer.locator('#panelCloseBtn'));
    await activate(peer.locator('#idleStartBtn'));
  } else {
    assert.ok(action==='peerrestore' && backup,'provide an exported save ZIP');
    const bytes=await readFile(backup);
    sourceSha256=createHash('sha256').update(bytes).digest('hex');
    if(await peer.locator('#panelToggleBtn').getAttribute('aria-expanded')!=='true') await activate(peer.locator('#panelToggleBtn'));
    await activate(peer.locator('#panelTabSaves'));
    const picker=peer.waitForEvent('filechooser');
    const card=peer.locator('#saveList article').filter({hasText:'PCSG00214'});
    await activate(card.getByRole('button',{name:'恢复此游戏'}));
    const handle=async dialog=>{
      questions.push(dialog.message());
      if(dialog.type()==='confirm' && dialog.message().includes('覆盖同名游戏的存档')) await dialog.accept();
      else await dialog.dismiss();
    };
    await peer.evaluate(()=>{
      window.pvRestoreStatus=[];
      const status=document.getElementById('statusText');
      const observer=new MutationObserver(()=>{
        window.pvRestoreStatus.push(status.textContent);
        if(status.textContent.includes('已恢复游戏存档') || status.textContent.includes('另一标签页')) observer.disconnect();
      });
      observer.observe(status,{subtree:true,childList:true,characterData:true});
    });
    peer.on('dialog',handle);
    try {
      await (await picker).setFiles(backup);
      await peer.waitForFunction(({occupied,expected})=>{
        return window.pvRestoreStatus.some(s=>s.includes(expected==='blocked'? occupied:'已恢复游戏存档'));
      },{occupied,expected},{timeout:17000});
    } finally {peer.off('dialog',handle);}
  }
  if(action==='peerplay') await peer.waitForFunction(text=>document.getElementById('statusText').textContent.includes(text),occupied,{timeout:15000});
  const primary=await shellState(owner),secondary=await shellState(peer);
  assert.notEqual(primary.originTime,secondary.originTime);
  assert.ok(primary.active && !secondary.active);
  const after=await stored(peer);
  await peer.screenshot({path:join(out,label+'.jpg'),type:'jpeg',quality:85});
  if(expected==='blocked') {
    assert.ok(secondary.status.includes(occupied));
    assert.equal(questions.length,0);
    assert.deepEqual(after.contents,before.contents);
  } else {
    assert.equal(questions.length,1);
    assert.ok(after.files.some(f=>f.path.endsWith('/gamedata.zip') && f.sha256===sourceSha256));
  }
  return {primary,secondary,questions,sourceSha256,before,after};
}
export async function stopOwner(page) {
  if(await page.locator('#panelToggleBtn').getAttribute('aria-expanded')==='true') await page.locator('#panelCloseBtn').click();
  const game=page.frameLocator('#engine');
  await game.locator('#menubtn').click();
  await game.locator('#m-quit').click();
  await game.locator('#m-confirm-yes').click();
  await page.waitForFunction(()=>!document.body.classList.contains('emulator-started'),null,{timeout:15000});
}

// Scripted runs check the same two slots at every stage. The touch path drives
// the overlay and the dialog arrows with actual contacts in the emulated viewport.
export function saveMenuSteps(touch) {
  const tap=(label,key)=>'touchkey '+label+' '+key+' 150';
  const title=label=>touch ? ['movie '+label+'-op',tap(label+'-skip','start'),'wait '+label+'-settle 2800',tap(label+'-open','start')] : ['titleload '+label];
  const slot=(label,id)=>[...(touch?['touchpick '+label+'-focus '+id]:[]),'dialog '+label+' ok '+id];
  const scene=(label,late)=>touch?['wait '+label+'-settle 2600','look '+label]:[(late?'chapter2 ':'chapter1 ')+label];
  const menu=(label,load=false)=>touch ? [tap(label+'-options','start'),'wait '+label+'-settle 1900',
    ...(load?[tap(label+'-load-option','down'),'wait '+label+'-cursor 1300']:[]),tap(label+'-open','circle')] : [(load?'openload ':'opensave ')+label];
  return {title, slot, scene, menu};
}

export function handoffCommands(locks, baseline, touch) {
  const {title, slot, scene, menu}=saveMenuSteps(touch);
  const unprotected=baseline && locks==='missing';
  const commands=['peeropen two-tabs',...title('owner-offer'),...slot('owner-source',4),'dialog load-confirm ok','dialog load-complete ok',
    ...scene('owner-late',true),...menu('owner-menu'),...slot('owner-select',2),
    ...(unprotected?[]:['peerplay second-start blocked']),'peerrestore other-restore '+(unprotected?'allowed':'blocked'),
    'dialog write-confirm ok','dialog write-complete ok','saved owner-saved'];
  if(unprotected) return [...commands,'reopen fresh-document',...title('read-offer'),'dialog final-slots inspect'];
  commands.push(...(touch?['touchlog owner-contacts']:[]),'takeover other-now-plays '+(locks==='mixed'||touch?'close':'quit'),
    ...title('peer-offer'),...slot('takeover-slot',2),'dialog takeover-confirm ok','dialog takeover-complete ok',...scene('peer-late',true));
  if(!baseline) commands.push(...menu('peer-load-menu',true),...slot('peer-early-slot',0),'dialog peer-early-confirm ok','dialog peer-early-complete ok',
    ...scene('peer-early',false),...menu('peer-menu'),...slot('peer-select',3),'dialog peer-write-confirm ok','dialog peer-write-complete ok',
    'saved peer-saved',...(touch?['touchlog peer-contacts']:[]),'reopen verify-document',...title('final-offer'),...slot('final-slot',3),
    'dialog final-confirm ok','dialog final-complete ok',...scene('final-early',false),'saved final-archive',...(touch?['touchlog final-contacts']:[]));
  return commands;
}

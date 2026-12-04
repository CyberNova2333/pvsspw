// Drive the published player in its own desktop Edge profile. Buttons use keyboard
// events. Analog movement, discrete d-pad steps and post-battle dialogue advancement
// use the player's worker input APIs so a story button cannot confirm a save slot.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {chromium} from 'playwright-core';
import {handoffCommands, hideWindowLocks, openPeer, peerAttempt, stopOwner} from './save-handoff.mjs';
import {discardCommands, discardAndReactivate, loadDiscardDriver, waitForLibrary} from './save-discard.mjs';
import {attachPressureBrowser, observePressure, pressureSignals, guestCommandLine, captureOpeningFailure, recordScopeProcesses} from './save-pressure.mjs';
import {hostMonitor} from './host-monitor.mjs';

const [mode, directory] = process.argv.slice(2);
assert.ok(['webgl2','webgpu'].includes(mode) && directory, 'Usage: node bench/pages-battle.mjs webgl2|webgpu <evidence directory>');
const out=resolve(directory), title='PCSG00214';
const origin=new URL(process.env.PV_PAGES_ORIGIN || 'https://pvsspw.cbnv.me').origin;
const local=new URL(origin).hostname==='127.0.0.1';
assert.ok(local || origin==='https://pvsspw.cbnv.me');
let release=process.env.PV_PAGES_SHA || '56a20288212ab537fd4e4745dcce0fd5c0da4e1d';
const upgrade=process.env.PV_BATTLE_UPGRADE==='1';
const touch=process.env.PV_BATTLE_TOUCH==='1';
if(upgrade) assert.ok(!local && process.env.PV_BATTLE_RESUME_PROFILE,'upgrade needs an existing public test profile');

const archive = resolve('.cache/pvsspw/inputs/PCSG00214.zip');
const overlay = resolve('.cache/pvsspw/inputs/vitaslop-sas.zip');
const lock = JSON.parse(await readFile('bench/sample.lock.json'));
const digest = async path => {
  const hash=createHash('sha256');
  for await(const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
};
assert.equal(await digest(archive), lock['PCSG00214.zip'].sha256);
const overlayHash=await digest(overlay);
assert.equal(overlayHash, '76ee9f3bb4f821588e611e2647674a211a7ef7b57d009ad821bbc41c418e3719');
await mkdir(out,{recursive:true});
const host=await hostMonitor();
host.meta.bootId=(await readFile('/proc/sys/kernel/random/boot_id','utf8')).trim();
assert.ok(host.meta.dedicated,'Run in a pvsspw-gpu-budget-*.scope dedicated to this Edge process');
const args=['--use-gl=angle','--use-angle=gl', mode==='webgl2'?'--disable-blink-features=WebGPU':'--use-webgpu-adapter=opengles'];
const proxy=process.env.PV_PAGES_PROXY==='env' && !local ? {server:new URL(process.env.HTTPS_PROXY).origin} : undefined;
const profile=process.env.PV_BATTLE_RESUME_PROFILE?resolve(process.env.PV_BATTLE_RESUME_PROFILE):
  process.env.PV_PRESSURE_CDP ? null : await mkdtemp(join(out,'edge-profile-'));
if(process.env.PV_BATTLE_RESUME_PROFILE){
  assert.ok(profile.startsWith(resolve('artifacts/pages-battle')+'/') && /\/edge-profile-[a-zA-Z0-9]+$/.test(profile));
  assert.notEqual(process.env.PV_BATTLE_AUTO,'1','timed runs start in an empty test profile');
}
const autoDiscard=process.env.PV_DISCARD_RUN==='1';
const pressureEndpoint=process.env.PV_PRESSURE_CDP;
const pressureScope=pressureEndpoint && process.env.PV_PRESSURE_ISOLATION==='cgroup';
if(pressureEndpoint) assert.ok(local && !autoDiscard && !touch && !process.env.PV_HANDOFF_RUN && !upgrade,
  'pressure runs use the prepared desktop guest profile');
const ignored=['--enable-unsafe-swiftshader'];
if(autoDiscard) {
  assert.ok(local && process.env.PV_BATTLE_RESUME_PROFILE && !process.env.PV_HANDOFF_RUN,'discard requires a local scratch test profile');
  args.push('--enable-unsafe-extension-debugging');
  ignored.push('--disable-extensions');
}
let attachedBrowser=pressureEndpoint ? await attachPressureBrowser(chromium,pressureEndpoint) : null;
let context=attachedBrowser?.contexts()[0] || await chromium.launchPersistentContext(profile,{
  channel:'msedge',headless:true,args,proxy,ignoreDefaultArgs:ignored,
  viewport:touch?{width:844,height:390}:{width:1280,height:720},deviceScaleFactor:1,isMobile:touch,hasTouch:touch,locale:'zh-CN'
});
const handoffLocks=process.env.PV_HANDOFF_LOCKS;
if(handoffLocks) assert.ok(local && ['native','missing','mixed'].includes(handoffLocks));
if(handoffLocks==='missing') await context.addInitScript(hideWindowLocks);
let peer;
if(process.env.PV_SAVE_TRACE==='1') {
  context.on('console', msg=>{
    const line=msg.text();
    if (/PV_SAVE|vitaslop::savedialog|sceSaveDataDialog|sceAppUtilSaveData(DataSave|SlotCreate|GetQuota)|\[gamedata\] restoring|savedata0:.*\.bin/.test(line)) {
      console.log('Save trace',Date.now(),line);
    }
  });
}
const storageEvents=[];
context.on('console', msg=>{
  const prefix='PV_SLOT_STORAGE ';
  if(msg.text().startsWith(prefix)) storageEvents.push(JSON.parse(msg.text().slice(prefix.length)));
});
let browser=context.browser();
assert.ok(browser,'Playwright must expose the persistent Edge browser for hardware verification');
const events=[],errors=new Map(),requests=new Map();
const noteError=s=>errors.set(s,(errors.get(s)||0)+1);
context.on('request',r=>{
  const u=new URL(r.url());
  if (!['http:','https:'].includes(u.protocol)) return;
  if(u.origin!==origin || !['GET','HEAD'].includes(r.method()) || /^\/__(input|local|bench)\b/.test(u.pathname)) noteError('Unexpected network request '+r.method()+' '+u.origin+u.pathname);
  requests.set(u.pathname,(requests.get(u.pathname)||0)+1);
});
context.on('requestfailed',r=>{
  const u=new URL(r.url());
  if(u.origin===origin) console.log('Public request failed',u.pathname,r.failure()?.errorText);
});
const cd=await browser.newBrowserCDPSession();
const discardDriver=autoDiscard ? await loadDiscardDriver(cd) : null;
const guestArguments=pressureEndpoint ? await guestCommandLine(cd,context) : null;
const gpu=(await cd.send('SystemInfo.getInfo')).gpu;
let pressureBrowserScope;
if(pressureScope) {
  assert.match(gpu.auxAttributes.glRenderer,/Intel|NVIDIA/i,'a directly attached hardware renderer is required');
  assert.doesNotMatch(gpu.auxAttributes.glRenderer,/virgl|llvmpipe|swiftshader/i);
  const {processInfo}=await cd.send('SystemInfo.getProcessInfo');
  const processId=processInfo.find(p=>p.type==='browser').id;
  pressureBrowserScope=(await readFile('/proc/'+processId+'/cgroup','utf8')).trim().replace(/^0::/,'');
  assert.match(pressureBrowserScope,/\/pvsspw-gpu-budget-pressure-direct-.*\.scope$/);
} else assert.match(gpu.auxAttributes.glRenderer,pressureEndpoint ? /virgl.*Intel/i : /NVIDIA.*5070 Ti/i);
const json=(name,x)=>writeFile(join(out,name+'.json'),JSON.stringify(x,null,2)+'\n');
const wait=ms=>new Promise(ok=>setTimeout(ok,ms));
const activate=control=>touch?control.tap():control.click();
let page,frame,mapping,lastTimeOrigin,setup;
async function publicationJson(path) {
  for(let attempt=1;;attempt++){
    try{
      return await page.evaluate(async p=>{
        const response=await fetch(p,{cache:'no-store',signal:AbortSignal.timeout(18000)});
        if(!response.ok)throw Error(p+' HTTP '+response.status);
        return response.json();
      },path);
    }catch(error){
      if(attempt===4)throw error;
      console.log('Retry public manifest',path,attempt,error.message.split('\n')[0]);
      await wait(1000*attempt);
    }
  }
}
function watchGamePage(target) {
  target.setDefaultTimeout(110000);
  target.on('pageerror',e=>noteError(e.message));
  target.on('console',m=>{if (/GPUValidationError|GL_INVALID_(ENUM|VALUE|OPERATION)|uncaptured error/i.test(m.text())) noteError(m.text().slice(0,800));});
}
async function openLibrary(reload=false) {
  if(!reload) {
    page=await context.newPage();
    watchGamePage(page);
    if(pressureEndpoint) await page.setViewportSize({width:1280,height:720});
  }
  for(let attempt=1;;attempt++){
    try{
      if(reload) await page.reload({waitUntil:'domcontentloaded'});
      else await page.goto(origin+'/#/diagnostics',{waitUntil:'domcontentloaded'});
      await page.waitForFunction(()=>document.querySelector('#retryEnvironment')?.disabled===false && document.querySelector('#engine')?.contentWindow?.PVPlayback && crossOriginIsolated,null,{timeout:45000});
      break;
    }catch(e){
      await shot('startup-retry-'+attempt);
      console.log('Static workbench startup',attempt,(await page.locator('body').innerText()).slice(0,350));
      if(attempt===3)throw e;
      await page.reload({waitUntil:'domcontentloaded'});
    }
  }
  let r;
  if(pressureEndpoint) {
    // The download directory belongs to the guest. Read the diagnostics blob
    // created by the same UI action inside its document.
    await page.evaluate(()=>{
      window.pvPressureReport=new Promise(resolve=>document.addEventListener('click',event=>{
        const link=event.target.closest('a[download="pvsspw-diagnostics.json"]');
        if(link) {event.preventDefault();resolve(fetch(link.href).then(response=>response.json()));}
      },{capture:true}));
    });
    await activate(page.locator('#exportReport'));
    r=await page.evaluate(()=>window.pvPressureReport);
  } else {
    const d=page.waitForEvent('download');
    await activate(page.locator('#exportReport'));
    r=JSON.parse(await readFile(await (await d).path(),'utf8'));
  }
  const adapter=r.graphics.adapter;
  assert.ok(adapter && !adapter.software && (mode==='webgl2'?adapter.mode==='webgl2':adapter.mode!=='webgl2'));
  const info=await publicationJson('/demo-info.json');
  assert.equal(info.sourceCommit,local?null:release); assert.equal(info.testBuild,local);
  const loadedRevision=await page.evaluate(()=>document.getElementById('engine').contentWindow.PVPlayback.result().revision);
  assert.equal(loadedRevision,info.coreRevision,'loaded player must match the site manifest');
  const firstWebGlRelease='4cd5d3047ac5efca7714851a1521e2819d743de2';
  const firstBattleRelease='56a20288212ab537fd4e4745dcce0fd5c0da4e1d';
  const patchNames=['firmware','playback','battle','fsr1','compat-depth','webgl2'];
  if(local || release!==firstWebGlRelease) patchNames.push('rtt-window-views');
  const withSaveDialog=local ? process.env.PV_SAVE_BASELINE !== '1' : ![firstWebGlRelease,firstBattleRelease].includes(release);
  if(withSaveDialog) {
    patchNames.push('save-dialog');
    const withCommit = local ? process.env.PV_SAVE_COMMIT_BASELINE !== '1' : release !== 'cd51b09406f94e545d92d4d9a022d3223054d5a3';
    if(withCommit) {
      patchNames.push('save-commit');
      if(!local || process.env.PV_HANDOFF_BASELINE !== '1') patchNames.push('save-profiles');
    }
  }
  const patchDigests=info.coreRevision.split('+').slice(1);
  // Preserve the historical save fixtures while accepting only the exact new
  // shader stack when both shader patches are present.
  if(patchNames.length===10 && patchDigests.length===12)
    patchNames.push('yuv-chroma-shift','portable-integer-shaders');
  assert.deepEqual(patchDigests,await Promise.all(patchNames.map(n=>digest(resolve('patches/vitaslop-'+n+'.patch')))));
  const wasm=(await publicationJson('/publication-files.json'))['pkg-threads/vitaslop_web_bg.wasm'];
  assert.match(wasm.sha256,/^[0-9a-f]{64}$/);
  const originTime=await page.evaluate(()=>performance.timeOrigin);
  if(lastTimeOrigin) assert.notEqual(originTime,lastTimeOrigin);
  lastTimeOrigin=originTime;
  return {adapter,info,wasm,originTime};
}
async function startGame() {
  await activate(page.locator('#panelTabLibrary'));
  if (!await page.evaluate(async id=>!!await (await import('/store.js')).readTitle(id),title)) {
    assert.ok(!pressureEndpoint && !autoDiscard && !upgrade && !(touch && process.env.PV_BATTLE_RESUME_PROFILE),'expected the installed game');
    await page.locator('#gameFile').setInputFiles(archive);
    await page.waitForFunction(id=>document.querySelector('#titles').textContent.includes(id),title);
  }
  if (!await page.evaluate(async id=>!!await (await import('/opfs.js')).readRepatch(id),title)) {
    assert.ok(!pressureEndpoint && !autoDiscard && !upgrade && !(touch && process.env.PV_BATTLE_RESUME_PROFILE),'expected the installed rePatch');
    const picker=page.waitForEvent('filechooser');
    await page.getByRole('button',{name:'导入 rePatch'}).click();
    await (await picker).setFiles(overlay);
    await page.waitForFunction(()=>document.querySelector('#titles').textContent.includes('rePatch 已启用'));
  }
  await page.evaluate(async ({id,trace,touch})=>{
    localStorage.setItem('pvsspw.output','native');
    for (const key of ['fsr1','frameflow','gamesr']) localStorage.setItem('pvsspw.'+key,'off');
    const s=await import('/store.js');
    s.saveTitleSettings(id,{...s.titleSettings(id),pad:{mode:touch?'overlay':'hidden'},showFps:false,knobs:{VITASLOP_SMP:'1',VITASLOP_SMP_WORKERS:'3',VITASLOP_GPU_BUDGET:'1',...(trace?{VITASLOP_LOG:'warn,vitaslop::savedialog=debug,vitaslop::io=debug,vitaslop::cb=debug',VITASLOP_CONSOLE:'1'}:{})}});
  },{id:title,trace:process.env.PV_SAVE_TRACE==='1',touch});
  // A failed worklet request silently disables sound for the whole game. Warm the
  // same site's static asset before starting so a transient network change can be retried.
  for(let attempt=1;;attempt++){
    try{
      await page.evaluate(async()=>{
        const response=await fetch('/audio-worklet.js',{signal:AbortSignal.timeout(18000)});
        if(!response.ok)throw Error('audio-worklet HTTP '+response.status);
        await response.arrayBuffer();
      });
      break;
    }catch(e){if(attempt===3)throw e;await wait(1000*attempt);}
  }
  return startSelectedGame();
}
async function startSelectedGame() {
  if(await page.locator('#panelToggleBtn').getAttribute('aria-expanded')==='true') await activate(page.locator('#panelCloseBtn'));
  await activate(page.locator('#idleStartBtn'));
  frame=page.frames().find(f=>new URL(f.url()).pathname==='/engine.html');
  await frame.waitForFunction(()=>PVPlayback.result().events>2 && /3 个游戏执行线程/.test(vitaPlayer.reports.threading));
  const s=await frame.evaluate(()=>({adapter:vitaPlayer.reports.adapter,threading:vitaPlayer.reports.threading,size:[document.getElementById('screen').width,document.getElementById('screen').height],hidden:document.hidden,
    knobs:window.__runKnobs,playback:PVPlayback.result(),audio:window.__audioStats?.()?.state||'unavailable',
    surface:vitaPlayer.reports.surface,originTime:performance.timeOrigin}));
  let workerUrl;
  if(pressureEndpoint) {
    // A CDP reattachment can omit an existing iframe worker from Page.workers().
    // The guest has one running game; verify the browser's worker target as well.
    const session=await browser.newBrowserCDPSession();
    try {
      const {targetInfos}=await session.send('Target.getTargets');
      const gameTargets=targetInfos.filter(t=>{
        if(t.type!=='worker') return false;
        const u=new URL(t.url);
        return u.origin===origin && u.pathname==='/worker.js' && u.searchParams.get('smp')==='1' && !u.searchParams.has('uiGraphicsProbe');
      });
      assert.equal(gameTargets.length,1,'expected one live threaded game target');
      workerUrl=gameTargets[0].url;
    } finally {await session.detach();}
  } else {
    const worker=page.workers().find(w=>{const u=new URL(w.url());return u.pathname==='/worker.js'&&!u.searchParams.has('uiGraphicsProbe');});
    assert.ok(worker);
    workerUrl=worker.url();
  }
  const url=new URL(workerUrl);
  assert.equal(url.searchParams.get('smp'),'1');
  assert.equal(url.searchParams.get('uiMode')==='webgl2',mode==='webgl2');
  assert.equal(s.hidden,false);
  if(touch) {
    const [width,height]=s.size;
    assert.ok(width>0 && height>0 && width<=960 && height<=544 && Math.abs(width/height-960/544)<0.01,'expected a fitted Vita picture');
  } else assert.deepEqual(s.size,[960,544]);
  assert.equal(s.audio,'running','audio-worklet module must have started for the audio-enabled comparison');
  assert.equal(s.knobs.VITASLOP_SMP_WORKERS,'3');assert.equal(s.knobs.VITASLOP_GPU_BUDGET,'1'); assert.equal(s.playback.fault,null);
  mapping=await frame.evaluate(async id=>(await (await import('/store.js')).effective(id)).keyboard,title);
  if(touch) await frame.evaluate(()=>{
    window.touchEvidence=[];
    for(const type of ['pointerdown','pointerup']) document.addEventListener(type,event=>{
      const node=event.target.closest('[data-btn],#save-dialog button');
      if(node) window.touchEvidence.push({type,control:node.dataset.btn||node.dataset.action,
        pointer:event.pointerType,trusted:event.isTrusted,at:performance.now()});
    },true);
  });
  return {...s,worker:workerUrl};
}
async function shot(label) {
  await page.screenshot({path:join(out,label+'.jpg'),type:'jpeg',quality:86});
}
async function tap(name,ms=95) {
  const key=mapping[name]||name;
  await frame.locator('#screen').focus(); await page.keyboard.down(key);
  try {await wait(ms);} finally {await page.keyboard.up(key);}
}
async function holdTouch(control,ms=130) {
  assert.ok(touch && ms>=50 && ms<=1000, 'use a touch context and a normal contact duration');
  await control.scrollIntoViewIfNeeded();
  const box=await control.boundingBox();
  assert.ok(box && box.width>0 && box.height>0,'touch target must be visible');
  const session=await context.newCDPSession(page);
  try {
    await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:box.x+box.width/2,y:box.y+box.height/2}]});
    try{await wait(ms);}finally{await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
  } finally {await session.detach();}
}
function gameWorker() {
  const worker = page.workers().find(worker => {
    const url = new URL(worker.url());
    return url.pathname === '/worker.js' && url.searchParams.get('smp') === '1';
  });
  assert.ok(worker, 'threaded game worker must be running');
  return worker;
}
async function dpadStep(direction) {
  const index=['up','right','down','left'].indexOf(direction);
  assert.ok(index>=0);
  await gameWorker().evaluate(async i=>(await import('/pkg-threads/vitaslop_web.js')).worker_step_direction(i),index);
}
async function waitScene(label,box,timeout=110000) {
  // Native-space RGB averages in a 6 × 4 grid of the specified crop. These
  // scene fingerprints can be used on a clean checkout without redistributing game pictures.
  const signature={
    title:'a18183b09e9ee1cdd2ddc6d09d8f97756c73b6938f9d7585c3a3b4d7b1c2ada4b3887f8ac0a885c5afa4ba9ba4c5b0babec0c39192a3ab917dd4c0b4b698a292637e8474887f9199',
    chapters:'6686746b8a767f8c84807d7b867d786b696a6a8e744b6854505754716660c2ab8aa69d859798988b8a8c4f40399a6f59cca67e755842b66b2a9266477d6369876362a7887f9b847c',
    options:'bd589a7838569557508d5e655541658e6ba57e59454b332d4b2a2b402a322e253b40315d685b4d4739332d1e23281f2b2420342324466c56454b3a34342428342833302739282742',

    chapter2:'6f6a68796f6f6e94aa679ebb6e767978697343965e438e5c3894bf568aae5a5054743e409ea0a29d9ea23882d7498ed14a56817c7f8db7dcee95b3d47b71977c6886796b8aa5a0b2',
    tutorial:'2a1f5139215149345f5038633d23525a45952a2a5d3c34643c2a5a533e68472f5c3c245c3e3e6c5c5c8258577f5c5a81605d83403c64121c51141c50151d52192154282e60262f58',
    field:'4d474656555255524e504b474b45404f4a43423e40564f544c45483737363b3b3b3d3d3b736a70897d86786c73434342464746403d3d5755535c5b595c5a5833323028282732322e'
  }[label];
  const refPath=join(process.env.PV_BATTLE_REFS||'artifacts/jump-stages',label+'.jpg');
  let ref;
  try {ref=(await readFile(refPath)).toString('base64');}
  catch(e){if(e.code!=='ENOENT'||process.env.PV_BATTLE_REFS)throw e;}
  const deadline=Date.now()+timeout;
  let score;
  do {
    const snap=await page.screenshot({type:'jpeg',quality:84});
    score=await page.evaluate(async({ref,observed,box,signature})=>{
      async function pixels(encoded) {
        const raw=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
        const bitmap=await createImageBitmap(new Blob([raw],{type:'image/jpeg'}));
        const c=new OffscreenCanvas(64,32),g=c.getContext('2d',{willReadFrequently:true});
        g.imageSmoothingQuality='high';g.drawImage(bitmap,...box,0,0,64,32);bitmap.close();
        return g.getImageData(0,0,64,32).data;
      }
      if(!ref){
        const raw=Uint8Array.from(atob(observed),c=>c.charCodeAt(0));
        const img=await createImageBitmap(new Blob([raw],{type:'image/jpeg'}));
        const [x,y,w,h]=box;
        const g=new OffscreenCanvas(w,h).getContext('2d',{willReadFrequently:true});
        g.drawImage(img,-x,-y);img.close();
        const data=g.getImageData(0,0,w,h).data;
        const expected=signature.match(/../g).map(v=>parseInt(v,16));
        let distance=0;
        for(let row=0;row<4;row++)for(let col=0;col<6;col++){
          const sums=[0,0,0];let n=0;
          for(let py=Math.round(h*row/4);py<Math.round(h*(row+1)/4);py++)
            for(let px=Math.round(w*col/6);px<Math.round(w*(col+1)/6);px++){
              const i=(w*py+px)*4;
              for(let ch=0;ch<3;ch++)sums[ch]+=data[i+ch];
              n++;
            }
          for(let ch=0;ch<3;ch++)distance+=Math.abs(sums[ch]/n-expected[(row*6+col)*3+ch]);
        }
        return distance/expected.length;
      }
      const [a,b]=await Promise.all([pixels(ref),pixels(observed)]);
      let sum=0;for(let i=0;i<a.length;i++)if(i%4!==3)sum+=Math.abs(a[i]-b[i]);
      return sum/(64*32*3);
    },{ref,observed:snap.toString('base64'),box,signature});
    if(score<(ref?16:8)){await shot('matched-'+label);console.log('Scene',label,score);return;}
    await wait(950);
  }while(Date.now()<deadline);
  await shot('unmatched-'+label);throw Error('Scene mismatch '+label+' '+score);
}
async function soleRows(screenshot) {
  return page.evaluate(async encoded=>{
    const image=await createImageBitmap(new Blob([Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))],{type:'image/jpeg'}));
    const cv=new OffscreenCanvas(640,360),g=cv.getContext('2d',{willReadFrequently:true});
    g.drawImage(image,0,0,640,360);image.close();
    const dat=g.getImageData(303,181,34,179).data,rows=[-1,-1];
    for(let y=0;y<179;y++) for(let side=0;side<2;side++){
      let hits=0;
      for(let x=side*17;x<(side+1)*17;x++){
        const i=(y*34+x)*4;
        if(dat[i]-dat[i+1]>=25 && dat[i+1]-dat[i+2]<=4)hits++;
      }
      if(hits>=3)rows[side]=y+181;
    }
    return rows;
  },screenshot.toString('base64'));
}
async function enterBattle() {
  await waitScene('tutorial',[310,94,680,151]);await tap('start');
  await waitScene('field',[270,125,730,490]);await tap('circle');await wait(3500);
  for(let i=0;i<45;i++){await tap('circle',100);await wait(320);}
  await wait(2200);
  const snap=()=>page.screenshot({type:'jpeg',quality:87});
  const ground=await snap(),base=await soleRows(ground);
  assert.ok(base.every(n=>n>290 && n<335),'character is not at the reference spawn');
  await writeFile(join(out,'before-jump.jpg'),ground);
  await tap('cross',115);
  let best,peak=0,bestRows;
  for(let i=0;i<10;i++){
    const jpg=await snap(),rows=await soleRows(jpg);
    const lift=Math.min(...rows.map((v,i)=>v>0?base[i]-v:0));
    if(lift>peak){best=jpg;peak=lift;bestRows=rows;}
    await wait(90);
  }
  assert.ok(peak>=8,'could not verify both feet above the ground');
  await writeFile(join(out,'airborne.jpg'),best);
  await wait(2400);const landed=await snap(),end=await soleRows(landed);
  await writeFile(join(out,'landed.jpg'),landed);
  assert.ok(end.every((v,i)=>Math.abs(base[i]-v)<=4),'character did not return to the spawn');
  await json('control-proof',{base,peak,bestRows,end,coordinateSpace:[640,360]});
}
async function stored(target=page) {
  return await target.evaluate(async id=>{
    const data=await import('/gamedata.js');
    const bytes=await data.read(id);
    const hash=async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),v=>v.toString(16).padStart(2,'0')).join('');
    const contents=[];
    if(bytes) for(const f of (await import('/zipstore.js')).readZip(bytes)) contents.push({name:f.name,bytes:f.bytes.length,sha256:await hash(f.bytes)});
    const files=[];
    const root=await navigator.storage.getDirectory();
    async function scan(dir,path) {
      for await(const [name,entry] of dir.entries()) {
        if(entry.kind==='directory') await scan(entry,path+'/'+name);
        else {
          const f=await entry.getFile();
          files.push({path:path+'/'+name,bytes:f.size,sha256:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await f.arrayBuffer())),v=>v.toString(16).padStart(2,'0')).join('')});
        }
      }
    }
    try{await scan(await root.getDirectoryHandle('gamedata'), 'gamedata');}catch(e){if(e.name!=='NotFoundError')throw e;}
    return {originTime:performance.timeOrigin,profile:data.currentProfile(),listed:await data.listSaved(),files,contents,exportBytes:bytes?.byteLength};
  },title);
}
// Only the local acceptance harness can hold or reject the real OPFS rename.
// This does not change the container or tell the guest what to save.
async function observeWrites(delayMs, fail) {
  assert.ok(local && Number.isInteger(delayMs) && delayMs >= 0 && delayMs <= 5000);
  await gameWorker().evaluate(({delayMs,fail})=>{
    if (!self.pvTestWrite) {
      const original=FileSystemFileHandle.prototype.move;
      if (typeof original!=='function') throw Error('OPFS rename unavailable');
      self.pvTestWrite={count:0};
      FileSystemFileHandle.prototype.move=async function(...args) {
        if(this.name !== 'gamedata.zip.part' || args.at(-1) !== 'gamedata.zip') return original.apply(this,args);
        const {delayMs,fail}=self.pvTestWrite, n=++self.pvTestWrite.count;
        const emit=phase=>console.log('PV_SLOT_STORAGE '+JSON.stringify({n,phase,epochMs:performance.timeOrigin+performance.now(),delayMs,fail}));
        emit('begin');
        if(delayMs) await new Promise(done=>setTimeout(done,delayMs));
        if(fail){emit('reject');throw new DOMException('injected test storage limit','QuotaExceededError');}
        const result=await original.apply(this,args);
        emit('committed');
        return result;
      };
    }
    Object.assign(self.pvTestWrite,{delayMs,fail});
  },{delayMs,fail});
}
async function closeOnSaved(label) {
  const view=frame.locator('#save-dialog[open]');
  const button=view.locator('[data-action="ok"]');
  const question=await view.innerText();
  assert.match(question,/确认保存这个存档|覆盖已有存档|重试保存/);
  await frame.evaluate(()=>{
    const dialog=document.querySelector('#save-dialog');
    const times=[];
    window.pvSavedVisible=new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>{watcher.disconnect();reject(Error('no save completion'));},25000);
      const watcher=new MutationObserver(()=>{
        if(!dialog.open)return;
        const text=dialog.querySelector('p').textContent;
        const epoch=()=>performance.timeOrigin+performance.now();
        if(times.at(-1)?.text!==text) times.push({text,epochMs:epoch()});
        if(text!=='保存完成')return;
        watcher.disconnect();
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
          clearTimeout(timeout);
          resolve({changes:times,afterPaintMs:epoch(),touchEvents:window.touchEvidence?.slice()});
        }));
      });
      watcher.observe(dialog,{subtree:true,childList:true,attributes:true,characterData:true});
    });
  });
  if(touch) await holdTouch(button);else await button.click();
  const visible=await frame.evaluate(()=>window.pvSavedVisible);
  const closeRequestMs=Date.now(),oldOriginTime=lastTimeOrigin;
  await page.close();
  const closedMs=Date.now(),trace=storageEvents.slice();
  const fresh=await openLibrary(),after=await stored();
  await json(label,{question,oldOriginTime,visible,closeRequestMs,closedMs,storageEvents:trace,newOriginTime:fresh.originTime,after});
  await startGame();
}
const rl=createInterface({input:process.stdin,terminal:false});
const input=rl[Symbol.asyncIterator]();
async function upgradeState(publication) {
  const doc=await page.evaluate(async id=>{
    const fs=await import('/opfs.js');
    const record=await (await import('/store.js')).readTitle(id);
    const files=await fs.listTitleFiles(id);
    const library=[];
    for(const [path,handle] of files) {
      const file=await handle.getFile();
      library.push([path,file.size]);
    }
    library.sort((a,b)=>a[0].localeCompare(b[0]));
    const toHex=buf=>Array.from(new Uint8Array(buf),n=>n.toString(16).padStart(2,'0')).join('');
    const overlay=await fs.readRepatch(id);
    const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(library)));
    const base=library.filter(([path])=>!path.startsWith('repatch/'));
    return {url:location.href,navigation:performance.getEntriesByType('navigation')[0].type,
      sw:navigator.serviceWorker.controller?.scriptURL,originTime:performance.timeOrigin,
      library:{id:record?.titleId,recordedFiles:record?.files,importedAt:record?.importedAt,complete:await fs.isComplete(id),fileCount:base.length,
        fileInventorySha256:toHex(hash),overlayGeneration:overlay?.gen,overlayEnabled:!!overlay && !overlay.disabled}};
  },title);
  const client=await context.newCDPSession(page);
  try {
    doc.tab=(await client.send('Target.getTargetInfo')).targetInfo.targetId;
  } finally {await client.detach();}
  console.log('Installed library',JSON.stringify(doc.library));
  assert.ok(doc.library.complete && doc.library.id===title && doc.library.fileCount===doc.library.recordedFiles
    && doc.library.fileCount>0 && doc.library.overlayEnabled,'incomplete installed title or rePatch');
  return {...doc,release:publication.info.sourceCommit,coreRevision:publication.info.coreRevision,
    wasmSha256:publication.wasm.sha256,save:await stored()};
}
try {
  let p=await openLibrary();
  if(upgrade) {
    const before=await upgradeState(p);
    assert.ok(before.save.contents.some(f=>f.name.endsWith('/system.bin')) && !before.save.contents.some(f=>/\/game\d+\.bin$/.test(f.name)),'expected a real old system-only save');
    await json('upgrade-before',before);
    console.log('Upgrade baseline ready',mode,before.release,before.library.fileCount,before.save.exportBytes);
    const next=await input.next();
    assert.ok(!next.done && /^upgrade [0-9a-f]{40}$/.test(next.value),'supply upgrade followed by the new public SHA');
    release=next.value.split(' ')[1];assert.notEqual(release,before.release);
    p=await openLibrary(true);
    const after=await upgradeState(p);
    assert.equal(after.navigation,'reload');assert.equal(after.tab,before.tab);
    assert.notEqual(after.originTime,before.originTime);assert.equal(after.url,before.url);
    assert.deepEqual(after.library,before.library);assert.deepEqual(after.save.files,before.save.files);
    await json('upgrade-after',after);
  }
  const initialSave=await stored();
  console.log('Library ready',mode,p.adapter,initialSave.files);
  const live=await startGame();
  setup={mode,release:local?null:release,origin,browser:browser.version(),...(pressureEndpoint ? {transport:'loopback-cdp',isolation:pressureScope?'cgroup':'vm',pressureBrowserScope,guestArguments,controllerHost:host.meta} : {args}),networkRoute:proxy?'configured HTTPS proxy':'browser default',glRenderer:gpu.auxAttributes.glRenderer,adapter:p.adapter,source:p.info,wasm:p.wasm,title,sampleSha256:lock[title+'.zip'].sha256,overlayHash,...(pressureEndpoint?{}:{host:host.meta}),initialSave,live};
  await json('setup',setup);
  console.log('Ready',mode,live.threading);
  const autoHandoff=process.env.PV_HANDOFF_RUN==='1';
  if(autoHandoff) assert.ok(handoffLocks && process.env.PV_HANDOFF_BACKUP && process.env.PV_BATTLE_RESUME_PROFILE);
  const firstSteps=pressureEndpoint ? discardCommands(false).map(c=>c==='discard lifecycle'?'pressure lifecycle':c) : autoDiscard ? discardCommands(touch) : autoHandoff ? handoffCommands(handoffLocks,process.env.PV_HANDOFF_BASELINE==='1',touch) : process.env.PV_BATTLE_AUTO==='1'?['story opening','battle first-battle','fixture known-pictures','calibrate calibration','measure ten-minutes 600']:
    process.env.PV_BATTLE_LOAD_MENU==='1'?['loadmenu save-reopened-options']:[];
  if(autoDiscard && process.env.PV_DISCARD_CONTROLS==='1') firstSteps.push('refreshcontrol ordinary-reload','discardidle idle-lifecycle');
  const automatic=new Set(firstSteps);
  let blocked=false,controllable=false,calibrated=false;
  async function* commands(){yield* firstSteps;if(!autoHandoff && !autoDiscard && !pressureEndpoint)yield* input;}
  for await (const line of commands()) {
    if(blocked && automatic.has(line)){console.log('Awaiting scene repair; skipped',line);continue;}
    const [action,label,...a]=line.trim().split(/\s+/);
    if(!action)continue;
    if(action==='exit')break;
    if(!/^[a-zA-Z0-9_-]+$/.test(label||'')){console.error('Supply an evidence label');continue;}
    try {
      if(action==='pressure') {
        assert.ok(pressureEndpoint && process.env.PV_PRESSURE_DIR);
        if(pressureScope) await recordScopeProcesses(pressureEndpoint,out,'before',pressureBrowserScope);
        const signals=pressureSignals(resolve(process.env.PV_PRESSURE_DIR),pressureScope);
        const record=await observePressure({endpoint:pressureEndpoint,browser,context,page,out,
          startGuest:signals.start,stopGuest:signals.stop});
        if(pressureScope) await recordScopeProcesses(pressureEndpoint,out,'after',pressureBrowserScope);
        attachedBrowser=await attachPressureBrowser(chromium,pressureEndpoint);
        browser=attachedBrowser;
        context=browser.contexts()[0];
        await json(label,record);
        const url=record.before.url;
        page=context.pages().find(p=>p.url()===url);
        if(record.gameDiscarded && !page) {
          const manager=context.pages().find(p=>p.url()==='edge://discards/');
          const target=manager.getByRole('row').filter({has:manager.getByRole('cell',{name:url,exact:true})});
          [page]=await Promise.all([
            context.waitForEvent('page',{timeout:20000}),
            target.getByText('[Load]',{exact:true}).click()
          ]);
        }
        assert.ok(page,'game tab lost without Edge recording a discard');
        watchGamePage(page);
        await page.bringToFront();
        await page.setViewportSize({width:1280,height:720});
        if(record.gameDiscarded) await waitForLibrary(page);
        const after=await page.evaluate(()=>({marker:sessionStorage.getItem('pvsspw.pressure-test'),url:location.href,
          timeOrigin:performance.timeOrigin,wasDiscarded:document.wasDiscarded,playing:document.body.classList.contains('emulator-started'),
          status:document.getElementById('statusText').textContent}));
        assert.equal(after.marker,record.before.marker);assert.equal(after.url,url);
        assert.equal(after.wasDiscarded,record.gameDiscarded);assert.equal(after.playing,!record.gameDiscarded);
        assert.equal(after.timeOrigin===record.before.timeOrigin,!record.gameDiscarded);
        await json('pressure-return',after);
        lastTimeOrigin=after.timeOrigin;
        await json('recovered-archive',await stored());
        if(!record.gameDiscarded) {
          frame=page.frames().find(f=>new URL(f.url()).pathname==='/engine.html');
          const dialog=frame.locator('#save-dialog[open]');
          assert.match(await dialog.innerText(),/保存完成/);
          await shot('returned-save-complete');
          await activate(dialog.locator('[data-action="ok"]'));
          await wait(1200);
          await stopOwner(page);
        }
        await json('recovered-boot',await startSelectedGame());
      } else if(action==='refreshcontrol') {
        assert.ok(autoDiscard);
        const before=await page.evaluate(()=>({origin:performance.timeOrigin,playing:document.body.classList.contains('emulator-started')}));
        assert.ok(before.playing);
        await page.reload({waitUntil:'domcontentloaded'});
        await waitForLibrary(page);
        const after=await page.evaluate(()=>({origin:performance.timeOrigin,wasDiscarded:document.wasDiscarded,
          playing:document.body.classList.contains('emulator-started'),status:document.getElementById('statusText').textContent,
          home:document.getElementById('idleSubtitle').textContent}));
        assert.ok(after.origin>before.origin && !after.wasDiscarded && !after.playing);
        await json(label,{before,after});
      } else if(action==='discard' || action==='discardidle') {
        assert.ok(autoDiscard);
        const result=await discardAndReactivate({context,id:discardDriver,game:page,watch:watchGamePage,playing:action==='discard'});
        page=result.page;
        lastTimeOrigin=result.evidence.after.timeOrigin;
        await json(label,result.evidence);
        if(action==='discard') {
          await json('recovered-archive',await stored());
          if(await page.locator('#panelToggleBtn').getAttribute('aria-expanded')==='true') await activate(page.locator('#panelCloseBtn'));
          await page.waitForFunction(()=>['#idleSubtitle','.idle-actions'].every(selector=>Number(getComputedStyle(document.querySelector(selector)).opacity)>.98));
          await shot('recovered-workbench');
          assert.ok((await page.locator('#idleSubtitle').innerText()).includes(title));
          await json('recovered-boot',await startSelectedGame());
        }
      } else if(action==='peeropen') {
        assert.ok(handoffLocks && !peer);
        peer=await openPeer({context,origin,masked:handoffLocks==='mixed',touch});
        await json(label,{ownerOrigin:lastTimeOrigin,peerOrigin:await peer.evaluate(()=>performance.timeOrigin)});
      } else if(action==='peerplay'||action==='peerrestore') {
        assert.ok(peer);
        await json(label,await peerAttempt({peer,owner:page,action,expected:a[0],backup:process.env.PV_HANDOFF_BACKUP,stored,out,label,touch}));
      } else if(action==='takeover') {
        assert.ok(peer);
        const owner=page;
        if(a[0]==='close') await owner.close(); else await stopOwner(owner);
        page=peer;peer=null;
        if(await page.locator('#panelToggleBtn').getAttribute('aria-expanded')!=='true') await page.locator('#panelToggleBtn').click();
        lastTimeOrigin=await page.evaluate(()=>performance.timeOrigin);
        const before=await stored(),boot=await startGame();
        await json(label,{originTime:lastTimeOrigin,before,boot});
      } else if(action==='battle'){await enterBattle();controllable=true;}
      else if(action==='dialog') {
        const view=frame.locator('#save-dialog[open]');
        await view.waitFor({timeout:15000});
        const select=view.getByRole('combobox');
        const choices=await select.locator('option').evaluateAll(rows=>rows.map(row=>({id:Number(row.value),label:row.textContent})));
        if(a[1]!==undefined) {
          assert.ok(await select.isVisible(),'slot choice requested outside the slot list');
          if(touch) assert.equal(await select.inputValue(),a[1],'touch run uses the actual focused slot');
          else await select.selectOption(a[1]);
        }
        const selected = choices.length ? await select.inputValue() : null;
        await json(label,{text:await view.innerText(),slots:choices,action:a[0]||'inspect',selected,originTime:lastTimeOrigin});
        await shot(label+'-before');
        if(a[0]==='ok'||a[0]==='cancel') {
          const button=view.locator('[data-action="'+a[0]+'"]');
          if(touch) await holdTouch(button);
          else await button.click();
          await wait(600);
        }
      }
      else if(action==='key') await tap(a[0],Number(a[1]||95));
      else if(action==='armwrite') {
        const delay=Number(a[0]||0),fail=a[1]==='fail';
        await observeWrites(delay,fail);
        await json(label,{delay,fail});
      } else if(action==='confirmclose') await closeOnSaved(label);
      else if(action==='storagefailure') {
        const button=frame.getByRole('button',{name:'重试保存'});
        await button.waitFor({timeout:15000});
        const text=await frame.locator('#save-dialog[open]').innerText();
        assert.match(text,/进度尚未保存/);
        await json(label,{text,storageEvents:storageEvents.slice(),stored:await stored()});
      } else if(action==='touchslot') {
        assert.ok(touch && ['previous-slot','next-slot'].includes(a[0]));
        const picker=frame.locator('#save-dialog[open] select');
        const before=await picker.evaluate(el=>el.selectedIndex);
        await holdTouch(frame.locator('#save-dialog[open] [data-action="'+a[0]+'"]'));
        const change=a[0]==='previous-slot'?-1:1;
        assert.equal(await picker.evaluate(el=>el.selectedIndex),before+change,'one contact must move exactly one slot');
        await json(label,{before,after:before+change,selected:await picker.inputValue()});
      } else if(action==='touchpick') {
        assert.ok(touch);
        const picker=frame.locator('#save-dialog[open] select');
        await picker.waitFor();
        const values=await picker.locator('option').evaluateAll(options=>options.map(o=>o.value));
        const target=values.indexOf(a[0]), start=values.indexOf(await picker.inputValue());
        assert.ok(target>=0 && start>=0);
        const delta=Math.sign(target-start),steps=[];
        for(let i=start;i!==target;i+=delta){
          await holdTouch(frame.locator('#save-dialog[open] [data-action="'+(delta<0?'previous-slot':'next-slot')+'"]'));
          assert.equal(await picker.inputValue(),values[i+delta]);
          steps.push(values[i+delta]);
        }
        await json(label,{start:values[start],steps,selected:await picker.inputValue()});
      } else if(action==='touchkey') await holdTouch(frame.locator('#pad [data-btn="'+a[0]+'"]'),Number(a[1]||130));
      else if(action==='touchlog') await json(label,await frame.evaluate(()=>({
        points:navigator.maxTouchPoints,viewport:[window.parent.innerWidth,window.parent.innerHeight],
        originTime:window.parent.performance.timeOrigin,events:window.touchEvidence})));
      else if(action==='movie') await frame.waitForFunction(()=>/SceAvPlayer: (first picture handed out|per picture)/.test(vitaPlayer.reports.diag||''),null,{timeout:180000});
      else if(action==='chord'){
        const [held,tapped,duration='180']=a;
        await frame.locator('#screen').focus();await page.keyboard.down(mapping[held]||held);
        try{await wait(100);await tap(tapped,Number(duration));}finally{await page.keyboard.up(mapping[held]||held);}
      } else if(action==='burst') for(let i=0;i<Number(a[1]);i++){await tap(a[0],Number(a[2]||100));await wait(Number(a[3]||330));}
      else if(action==='chapter2') {
        await waitScene('chapter2',[86,108,1080,475],12000);
      } else if(action==='storysave') {
        const view=frame.locator('#save-dialog[open]');
        const worker=gameWorker();
        for(let i=0;i<100 && !await view.isVisible();i++) {
          await worker.evaluate(async code => {
            const {worker_input_key} = await import('/pkg-threads/vitaslop_web.js');
            worker_input_key(code, true);
            try {await new Promise(resolve => setTimeout(resolve,95));}
            finally {worker_input_key(code,false);}
          },mapping.circle);
          await wait(350);
        }
        assert.ok(await view.isVisible(),'no post-battle save prompt');
      } else if(action==='titleload') {
        await frame.waitForFunction(()=>/SceAvPlayer: (first picture handed out|per picture)/.test(vitaPlayer.reports.diag||''),null,{timeout:180000});
        await tap('start');await waitScene('title',[95,90,1070,485]);
        await tap('start');await frame.locator('#save-dialog[open]').waitFor();
      } else if(action==='loadmenu'||action==='savemenu'){
        await frame.waitForFunction(()=>/SceAvPlayer: (first picture handed out|per picture)/.test(vitaPlayer.reports.diag||''),null,{timeout:180000});
        await tap('start');await waitScene('title',[95,90,1070,485]);
        await tap('start');await waitScene('chapters',[95,95,1090,470]);await wait(600);
        await shot(label+'-chapters');
        await tap('start',115);await waitScene('options',[70,85,1100,485]);await shot(label+'-options');
        if(action==='loadmenu'){await dpadStep('down');await wait(2600);}
      } else if(action==='opensave'||action==='openload') {
        await tap('start',115);await waitScene('options',[70,85,1100,485]);
        if(action==='openload'){await dpadStep('down');await wait(900);}
        await tap('circle');await frame.locator('#save-dialog[open] select').waitFor();
        assert.equal(await frame.locator('#save-dialog[open] h2').innerText(),action==='opensave'?'保存游戏进度':'读取游戏进度');
      } else if(action==='chapter1') {
        await waitScene('chapters',[95,95,1090,470],12000);
      } else if(action==='story'||action==='playchapter') {
        if(action==='story'){
          await frame.waitForFunction(()=>/SceAvPlayer: (first picture handed out|per picture)/.test(vitaPlayer.reports.diag||''),null,{timeout:180000});
          await tap('start');await wait(2300);await tap('start');await wait(3800);await shot(label+'-map');
        } else await waitScene('chapters',[95,95,1090,470],15000);
        await tap('circle');await wait(2900);await tap('cross',300);
        for(let i=0;i<80;i++){await tap('circle');await wait(320);}
      } else if(action==='wait') {
        const ms=Number(a[0]);
        assert.ok(Number.isFinite(ms)&&ms>=0&&ms<=30000);
        await wait(ms);
      } else if(action==='step'||action==='stick') {
        if(action==='step'){
          await dpadStep(a[0]);
        }else await gameWorker().evaluate(async ([x,y,ms])=>{
          const c=await import('/pkg-threads/vitaslop_web.js'); c.worker_input_stick(0,x,y,true);
          try{await new Promise(r=>setTimeout(r,ms));}finally{c.worker_input_stick(0,128,128,false);}
        },a.map(Number));
      } else if(action==='saved') await json(label,await stored());
      else if(action==='reopen') {
        const before=await stored();await page.close();
        const fresh=await openLibrary(),after=await stored(),boot=await startGame();
        await json(label,{before,after,originTime:fresh.originTime,boot});
      } else if(action==='diag') await json(label,await frame.evaluate(()=>({reports:vitaPlayer.reports,playback:PVPlayback.result(),size:[document.getElementById('screen').width,document.getElementById('screen').height],hidden:document.hidden})));
      else if(['calibrate','measure','pilot','fixture'].includes(action)) {
        if(action==='measure'){assert.ok(controllable&&calibrated,'verify the scene and calibrate before measuring');assert.equal(Number(a[0]),600);assert.equal(errors.size,0);await shot(label+'-before');}
        const {observe}=await import('./pages-picture.mjs?v='+Date.now());
        await observe({action,frame,page,out,label,host,setup,seconds:Number(a[0]||600)});
        if(action==='measure')assert.equal(errors.size,0);
        if(action==='calibrate')calibrated=true;
      } else if(action!=='look') throw Error('Unknown action '+action);
      if(['key','chord','burst','stick','story'].includes(action)) await wait(230);
      if(!['peerplay','peerrestore'].includes(action)) await shot(label);
      events.push({action,label,args:a,epochMs:Date.now()});await json('actions',events);
      await json('session',{errors:Object.fromEntries(errors),staticRequestCounts:Object.fromEntries(requests)});
      console.log('Done',action,label,'errors',Object.fromEntries(errors));
    } catch(e){
      if(automatic.has(line))blocked=true;
      console.error('Action failed',label,String(e.stack));
      await json(label+'-error',{message:String(e.stack)});
      if(pressureEndpoint && !pressureScope && label==='source-offer' && mode==='webgpu' && e.name==='TimeoutError') {
        await captureOpeningFailure({frame,shot,tap,save:json});
      }
      if(autoHandoff || autoDiscard || pressureEndpoint) throw e;
    }
  }
} finally {rl.close();if(pressureEndpoint) await attachedBrowser?.close();else await context.close();}

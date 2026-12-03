// SPDX-License-Identifier: AGPL-3.0-only
// Public empty-library, isolated navigation and both real WASM module checks.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const target=process.argv[2];
assert.ok(target,'usage: node tests/public-pages.mjs <static-directory|HTTPS-origin> [--msedge]');
const live=target.startsWith('https://');
let server,browser,origin;
const mime={'.js':'text/javascript; charset=utf-8','.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.wasm':'application/wasm','.woff2':'font/woff2','.svg':'image/svg+xml','.png':'image/png','.webmanifest':'application/manifest+json'};
try {
  if(live){origin=new URL(target).origin;assert.equal(origin,'https://pvsspw.cbnv.me');}
  else{
    const root=resolve(target);
    server=createServer(async(req,res)=>{
      try{
        let name=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
        if(name.endsWith('/'))name+='index.html';
        const file=resolve(root,'.'+name);assert.ok(file.startsWith(root+sep));
        const st=await stat(file);assert.ok(st.isFile());
        // No COOP/COEP/CORP; let the static player's Service Worker do its job.
        res.writeHead(200,{'Content-Type':mime[extname(file)]||'application/octet-stream','Content-Length':st.size,'Cache-Control':'no-cache'});
        if(req.method==='HEAD')res.end();else createReadStream(file).pipe(res);
      }catch{if(!res.headersSent)res.writeHead(404);res.end();}
    });
    await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
    origin='http://127.0.0.1:'+server.address().port;
  }
  const rootResponse=await fetch(origin+'/',{redirect:'error'});
  assert.equal(rootResponse.status,200);
  if(!live){
    assert.equal(rootResponse.headers.get('cross-origin-opener-policy'),null);
    assert.equal(rootResponse.headers.get('cross-origin-embedder-policy'),null);
  }
  await rootResponse.body?.cancel();
  const info=await (await fetch(origin+'/demo-info.json',{cache:'no-store',redirect:'error'})).json();
  assert.equal(info.firmwareBundled,false);assert.equal(info.gameBundled,false);
  if(live||process.env.EXPECTED_SOURCE_SHA){assert.equal(info.testBuild,false);assert.match(info.sourceCommit,/^[a-f0-9]{40}$/);}
  if(process.env.EXPECTED_SOURCE_SHA)assert.equal(info.sourceCommit,process.env.EXPECTED_SOURCE_SHA);
  const firstWebGlRelease = '4cd5d3047ac5efca7714851a1521e2819d743de2';
  const firstBattleRelease = '56a20288212ab537fd4e4745dcce0fd5c0da4e1d';
  const patchFiles = ['firmware', 'playback', 'battle', 'fsr1', 'compat-depth', 'webgl2'];
  if (info.sourceCommit !== firstWebGlRelease) patchFiles.push('rtt-window-views');
  const hasSaveDialog = ![firstWebGlRelease, firstBattleRelease].includes(info.sourceCommit);
  if (hasSaveDialog) patchFiles.push('save-dialog');
  const patchHashes = await Promise.all(patchFiles.map(async name => {
    const patch = await readFile(new URL('../patches/vitaslop-' + name + '.patch', import.meta.url));
    return createHash('sha256').update(patch).digest('hex');
  }));
  assert.deepEqual(info.coreRevision.split('+').slice(1), patchHashes, 'published core patch stack');
  const list=await (await fetch(origin+'/publication-files.json')).json();
  assert.ok(list['pkg/vitaslop_web_bg.wasm']&&list['pkg-threads/vitaslop_web_bg.wasm']);
  for (const name of ['pkg/vitaslop_web_bg.wasm','pkg-threads/vitaslop_web_bg.wasm','worker.js','coi.js','index.html']) {
    const response = await fetch(origin+'/'+name,{redirect:'error'});
    assert.equal(response.status,200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length,list[name].bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'),list[name].sha256);
  }
  for(const name of Object.keys(list))assert.ok(!/(^|\/)(?:__bench|__input|__local|resources|inputs|os0|vs0|sa0|ux0)(?:\/|$)|\.(?:zip|vpk|suprx|iso|pem|key)$/i.test(name),name);
  const args=['--disable-background-networking','--enable-unsafe-webgpu','--use-angle=swiftshader','--enable-unsafe-swiftshader'];
  const launch = process.argv.includes('--msedge') ? {channel:'msedge'} :
    (process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:'chrome'});
  browser=await chromium.launch({...launch,headless:true,args});
  const context=await browser.newContext({locale:'zh-CN',viewport:{width:1280,height:900}});
  const page=await context.newPage(), errors=[], external=[], failed=[], docs=[];
  page.on('pageerror',e=>errors.push(String(e)));
  page.on('request',r=>{const url=r.url();if(/^https?:/.test(url)&&!url.startsWith(origin+'/'))external.push(url)});
  page.on('response',r=>{if(r.request().resourceType()==='document'&&r.url().startsWith(origin+'/'))docs.push({url:r.url(),sw:r.fromServiceWorker()});if(r.status()>=400&&r.url().startsWith(origin+'/'))failed.push(r.status()+' '+r.url().slice(origin.length));});
  await page.goto(origin+'/',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>crossOriginIsolated&&navigator.serviceWorker.controller?.scriptURL.endsWith('/coi.js')&&typeof SharedArrayBuffer==='function',null,{timeout:45000});
  await page.waitForFunction(()=>document.getElementById('engine')?.contentWindow?.vitaPlayer&&document.getElementById('environmentResult')?.textContent&&!document.getElementById('environmentResult').textContent.includes('正在检测'),null,{timeout:45000});
  const state=await page.evaluate(()=>({isolated:crossOriginIsolated,frameIsolated:document.getElementById('engine').contentWindow.crossOriginIsolated,localLauncherHidden:document.getElementById('backendWindowBox').hidden,benchmarkExposed:!!document.getElementById('engine').contentWindow.PVBench,playback:document.getElementById('engine').contentWindow.PVPlayback?.result(),environment:document.getElementById('environmentResult').textContent,overflow:document.documentElement.scrollWidth>innerWidth}));
  console.log('Public player shell:',JSON.stringify(state));
  assert.equal(state.isolated,true);assert.equal(state.frameIsolated,true);
  assert.equal(state.localLauncherHidden,true);assert.equal(state.benchmarkExposed,false);assert.equal(state.playback.revision,info.coreRevision);
  assert.ok(docs.some(d=>d.sw&&d.url===origin+'/'),'no Service Worker controlled navigation observed');
  if (hasSaveDialog) {
    const answers = await page.evaluate(async () => {
      const {saveDialogView} = await import('/ui/save-dialog.js');
      const original = document.getElementById('engine').contentDocument.getElementById('save-dialog');
      const dialog = document.body.appendChild(document.importNode(original,true));
      const replies = [];
      const view = saveDialogView(dialog, message => replies.push(message));
      const press = (code,pressed) => view.padKey({code,pressed});
      view.setKeys({circle:'KeyL', cross:'KeyK', down:'ArrowDown'});
      const slots = [2,4].map(id => ({id, exists:false}));
      // A held story button can straddle the moment the native list appears.
      press('KeyL',true);
      view.show({id:1, mode:2, operation:1, slots, focus:2, buttons:1});
      press('KeyL',true);
      press('KeyL',false);
      press('ArrowDown',true);
      press('ArrowDown',false);
      press('KeyL',true);
      view.show({id:2, mode:4, operation:1, slots:[], buttons:2, messageType:3});
      press('KeyL',true);
      press('KeyL',false);
      press('KeyK',true);
      press('KeyK',false);
      dialog.remove();
      return replies;
    });
    assert.deepEqual(answers, [
      {type:'pv-save-answer',id:1,value:4},
      {type:'pv-save-answer',id:2,value:2},
    ], 'one deliberate choice per native save prompt');
  }
  // Actual wasm-bindgen initialization in dedicated Workers, with no title or firmware.
  const cores=await page.evaluate(async()=>{
    const results=[];
    for(const name of ['pkg','pkg-threads']){
      const code='import init from '+JSON.stringify(location.origin+'/'+name+'/vitaslop_web.js')+';try{const m=await init();postMessage({ok:true,bytes:m.memory.buffer.byteLength,shared:m.memory.buffer instanceof SharedArrayBuffer});}catch(e){postMessage({ok:false,error:String(e)});}';
      const url=URL.createObjectURL(new Blob([code],{type:'text/javascript'}));
      const worker=new Worker(url,{type:'module'});
      try{
        const result=await new Promise((ok,fail)=>{const timer=setTimeout(()=>fail(Error('core init timeout '+name)),60000);worker.onmessage=e=>{clearTimeout(timer);ok(e.data)};worker.onerror=e=>{clearTimeout(timer);fail(Error(e.message))};});
        results.push({name,...result});
      }finally{worker.terminate();URL.revokeObjectURL(url)}
    }
    return results;
  });
  console.log('Core initialization:',JSON.stringify(cores));
  for(const core of cores){assert.equal(core.ok,true,core.error);assert.ok(core.bytes>0);assert.equal(core.shared,core.name==='pkg-threads');}
  // Probe the empty library across several viewports, without importing commercial media.
  for(const width of [1280,768,390,320]){
    await page.setViewportSize({width,height:900});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false,'horizontal overflow at '+width);
  }
  for(const path of ['/__input/firmware.zip','/__bench/probe.js','/__local/open-edge','/core.html']){
    assert.equal((await fetch(origin+path,{redirect:'manual'})).status,404,path);
  }
  assert.deepEqual(external,[],'unexpected default external network traffic');
  assert.deepEqual(failed,[],'same-origin missing resources');
  assert.deepEqual(errors,[],'uncaught browser errors');
  await context.close();
  console.log(JSON.stringify({origin,sourceCommit:info.sourceCommit,coreRevision:info.coreRevision,rawHeaders:{coop:rootResponse.headers.get('cross-origin-opener-policy'),coep:rootResponse.headers.get('cross-origin-embedder-policy')},isolation:true,cores,externalRequests:0,gameBootTested:false}));
}finally{
  if(browser)await browser.close();
  if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}
}

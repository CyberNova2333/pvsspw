// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';

export async function checkLibraryHandoff(context, origin) {
  const pages=[];
  const pairs=[];
  async function open(maskLocks) {
    const p=await context.newPage();
    pages.push(p);
    if(maskLocks) await p.addInitScript(()=>Object.defineProperty(navigator,'locks',{value:undefined}));
    await p.goto(origin+'/demo-info.json');
    return p;
  }
  async function hold(p) {
    await p.evaluate(async()=>{
      const {storageLock}=await import('/ui/library-lock.js');
      const entered=Promise.withResolvers(),done=Promise.withResolvers();
      window.releaseTest=done.resolve;
      window.testRun=storageLock(()=>{entered.resolve();return done.promise;});
      await Promise.race([entered.promise,window.testRun]);
    });
  }
  async function release(p) {
    await p.evaluate(async()=>{window.releaseTest();await window.testRun;});
  }
  async function tryWrite(p) {
    return p.evaluate(async()=>{
      const {storageLock}=await import('/ui/library-lock.js');
      try {return await storageLock(()=> 'acquired');} catch(e){return e.message;}
    });
  }
  try {
    const native=await open(false),masked=await open(true),other=await open(true);
    for(const [a,b,label] of [[native,masked,'both-to-sync'],[masked,native,'sync-to-both'],[masked,other,'sync-to-sync']]) {
      await hold(a);
      assert.match(await tryWrite(b),/另一标签页/);
      await release(a);
      assert.equal(await tryWrite(b),'acquired');
      pairs.push(label);
    }
    await hold(masked);
    await masked.close();
    let result;
    for(let n=0;n<50;n++) {
      result=await tryWrite(native);
      if(result==='acquired')break;
      assert.match(result,/另一标签页/);
      await new Promise(r=>setTimeout(r,50));
    }
    assert.equal(result,'acquired','closing a tab releases its file handle');
    await assert.rejects(native.evaluate(async()=>{
      const {storageLock}=await import('/ui/library-lock.js');
      await storageLock(()=>{throw Error('test callback failed');});
    }),/test callback failed/);
    assert.equal(await tryWrite(other),'acquired','failed work releases the handle');

    // Exercise the capability boundary without changing the application or
    // persistent browser settings. The unavailable tab must never run its writer.
    const missingSync=async p=>p.evaluate(()=>{
      const Original=Worker;
      window.Worker=class extends Original {
        constructor(script,...opts) {
          const url=new URL(script,location.href);
          if(url.pathname==='/ui/library-lock-worker.js') {
            const src='delete FileSystemFileHandle.prototype.createSyncAccessHandle;importScripts('+JSON.stringify(url.href)+');';
            script=URL.createObjectURL(new Blob([src],{type:'text/javascript'}));
          }
          super(script,...opts);
        }
      };
    });
    await missingSync(other);
    assert.match(await tryWrite(other),/无法锁定游戏库/);
    await missingSync(native);
    assert.equal(await tryWrite(native),'acquired','native Web Lock still protects supported operations');
    const syncOnly=await open(true);
    for(const [a,b,label] of [[native,syncOnly,'writer-to-sync'],[syncOnly,native,'sync-to-writer']]) {
      await hold(a);
      assert.match(await tryWrite(b),/另一标签页/,'tabs with different file APIs still share the same marker');
      await release(a);
      assert.equal(await tryWrite(b),'acquired');
      pairs.push(label);
    }
    return {excludedThenAcquired:pairs,afterOwnerClose:result};
  } finally {
    await Promise.all(pages.map(p=>p.close()));
  }
}

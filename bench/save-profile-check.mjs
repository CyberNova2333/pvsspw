// SPDX-License-Identifier: AGPL-3.0-only
// Use a disposable COPY of the two-slot game profile and a real exported ZIP.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join,resolve,basename} from 'node:path';
import {chromium} from 'playwright-core';
const [folder,backup,version]=process.argv.slice(2);
const out=resolve(folder), title='PCSG00214', name='handoff-test';
const site=new URL(process.env.PV_PAGES_ORIGIN||'http://127.0.0.1:18893');
assert.equal(site.hostname,'127.0.0.1');
assert.ok(['baseline','candidate'].includes(version) && out.startsWith(resolve('artifacts/pages-battle')+'/') && basename(out).includes('profile'));
const backupHash=createHash('sha256').update(await readFile(backup)).digest('hex');
const context=await chromium.launchPersistentContext(join(out,'edge-profile-copy'),{
  channel:'msedge',headless:true,args:['--use-gl=angle','--use-angle=gl','--disable-blink-features=WebGPU']
});
try {
  const page=await context.newPage();
  await page.goto(site.origin+'/#/diagnostics');
  await page.waitForFunction(()=>crossOriginIsolated
    && document.querySelector('#panelTabInfo')?.getAttribute('aria-selected')==='true'
    && document.querySelector('#retryEnvironment')?.disabled===false);
  const snap=()=>page.evaluate(async({title,name})=>{
    const root=await navigator.storage.getDirectory();
    async function archive(path) {
      try {
        let dir=root;
        for(const part of path) dir=await dir.getDirectoryHandle(part);
        const bytes=new Uint8Array(await (await (await dir.getFileHandle('gamedata.zip')).getFile()).arrayBuffer());
        const sha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
        const slots=(await import('/zipstore.js')).readZip(bytes).map(e=>e.name).filter(x=>/\/game\d{4}\.bin$/.test(x));
        return {sha256,bytes:bytes.length,slots};
      } catch(e) {if(e.name==='NotFoundError')return null;throw e;}
    }
    return {default:await archive(['gamedata',title]),named:await archive(['gamedata-profiles',name,title])};
  },{title,name});
  const initial=await snap();
  assert.ok(initial.default?.slots.length===2 && !initial.named && initial.default.sha256!==backupHash,'use an isolated, unmodified copy');
  await page.goto(site.origin+'/#/settings/'+title);
  await page.locator('#gamePage input[list="pageProfiles"]').fill(name);
  await page.getByRole('button',{name:'保存设置'}).click();
  await page.waitForFunction(()=>document.getElementById('statusText').textContent==='设置已保存');
  assert.equal(await page.evaluate(async id=>(await (await import('/store.js')).effective(id)).profile,title),name);
  const row=page.locator('#saveList article').filter({hasText:title});
  async function openTitleSaves() {
    await page.goto(site.origin+'/#/title/'+title);
    await page.locator('#gamePage').getByRole('button',{name:'查看存档'}).click();
    await row.filter({hasText:name}).waitFor();
  }
  await openTitleSaves();
  const prompts=[];
  page.on('dialog',async d=>{
    prompts.push(d.message());
    if(d.type()==='confirm' && d.message().includes(name)) await d.accept();
    else await d.dismiss();
  });
  const chooser=page.waitForEvent('filechooser');
  await row.getByRole('button',{name:'恢复此游戏'}).click();
  await (await chooser).setFiles(backup);
  await page.waitForFunction(()=>document.querySelector('#statusText').textContent==='已恢复游戏存档');
  const restored=await snap();
  assert.deepEqual(restored.default,initial.default);
  assert.equal(restored.named.sha256,backupHash);
  await page.screenshot({path:join(out,'restored.jpg')});
  const remove=row.getByRole('button',{name:'删除存档'});
  await row.locator('button:not(:disabled)').filter({hasText:'删除存档'}).waitFor();
  await row.evaluate(el=>{window.pvCardBeforeDelete=el;});
  await remove.click();
  // The card is replaced only after exclusive() and its OPFS operation return.
  await page.waitForFunction(()=>!window.pvCardBeforeDelete.isConnected);
  await page.reload();
  await openTitleSaves();
  const deleted=await snap();
  if(version==='candidate') {
    assert.deepEqual(deleted.default,initial.default);
    assert.equal(deleted.named,null);
  } else {
    assert.equal(deleted.default,null);
    assert.deepEqual(deleted.named,restored.named);
  }
  assert.equal(prompts.length,2);
  await page.screenshot({path:join(out,'after-reload.jpg')});
  const receipt={version,browser:context.browser().version(),site:(await page.evaluate(async()=>await (await fetch('/demo-info.json')).json())).coreRevision,
    title,profile:name,backupHash,prompts,initial,restored,deleted};
  await writeFile(join(out,'profile.json'),JSON.stringify(receipt,null,2)+'\n');
  console.log(version,'named profile checked');
} finally {await context.close();}

// Compare the native game canvas after display transfer. The retail renderer is untouched.
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {gzipSync} from 'node:zlib';

async function makeCapture({enabled,fixture,mode}) {
  const epoch=()=>performance.timeOrigin+performance.now();
  const canvas=fixture?document.createElement('canvas'):document.getElementById('screen');
  if(fixture){canvas.width=960;canvas.height=544;}
  const capture={frames:[],errors:[],formats:new Set(),epochs:[],hidden:[],buffer:null,previous:null,active:true,collect:false};
  const visibility=()=>capture.hidden.push([epoch(),document.visibilityState]);
  document.addEventListener('visibilitychange',visibility);
  let painter,painterUrl;
  async function paint(level) {
    const reply=new Promise((ok,fail)=>{painter.onmessage=e=>e.data.error?fail(Error(e.data.error)):ok();painter.onerror=e=>fail(Error(e.message));});
    painter.postMessage({level});await reply;
  }
  if(fixture) {
    const workerCode=async function(){
      let clear;
      self.onmessage=async({data})=>{
        try {
          if(data.surface){
            const c=data.surface;
            if(data.mode==='webgl2'){
              const gl=c.getContext('webgl2',{antialias:false,alpha:false});
              if(!gl)throw Error('WebGL2 fixture context unavailable');
              clear=v=>{gl.clearColor(v,v,v,1);gl.clear(gl.COLOR_BUFFER_BIT);gl.flush();};
            }else{
              const a=await navigator.gpu.requestAdapter({featureLevel:'compatibility',powerPreference:'high-performance'});
              const d=await a.requestDevice();const g=c.getContext('webgpu');
              g.configure({device:d,format:navigator.gpu.getPreferredCanvasFormat(),alphaMode:'opaque'});
              clear=v=>{const e=d.createCommandEncoder(),pass=e.beginRenderPass({colorAttachments:[{view:g.getCurrentTexture().createView(),clearValue:{r:v,g:v,b:v,a:1},loadOp:'clear',storeOp:'store'}]});pass.end();d.queue.submit([e.finish()]);};
            }
          }else{clear(data.level/255);}
          self.postMessage({ok:true});
        }catch(e){self.postMessage({error:String(e)});}
      };
    };
    painterUrl=URL.createObjectURL(new Blob(['('+workerCode.toString()+')()'],{type:'text/javascript'}));
    painter=new Worker(painterUrl);
    const ready=new Promise((ok,fail)=>{painter.onmessage=e=>e.data.error?fail(Error(e.data.error)):ok();painter.onerror=e=>fail(Error(e.message));});
    const surface=canvas.transferControlToOffscreen();painter.postMessage({surface,mode},[surface]);await ready;
  }
  let track,reader,processor,reading;
  if(enabled) {
    const stream=canvas.captureStream(60);
    track=stream.getVideoTracks()[0];
    processor=new MediaStreamTrackProcessor({track,maxBufferSize:8});
    reader=processor.readable.getReader();
    reading=(async()=>{
      try {
        while(capture.active) {
          const {value:f,done}=await reader.read();
          if(done) break;
          const receipt=epoch();
          try {
            const native=f.format;
            const options=native?{}:{format:'RGBA'};
            let length=f.allocationSize(options);
            if(capture.buffer?.byteLength!==length){capture.buffer=new Uint8Array(length);capture.previous=null;}
            const bytes=capture.buffer;
            const layout=await f.copyTo(bytes,options);
            const fmt=JSON.stringify([native||'RGBA',f.codedWidth,f.codedHeight,f.visibleRect.width,f.visibleRect.height,layout]);
            capture.formats.add(fmt);
            const words=new Uint32Array(bytes.buffer,0,Math.floor(length/4));
            const prev=capture.previous;
            let changed=false;
            if(prev) {
              const old=new Uint32Array(prev.buffer,0,words.length);
              for(let i=0;i<words.length;i++){if(words[i]!==old[i]){changed=true;break;}}
              if(!changed)for(let i=words.length*4;i<length;i++){if(bytes[i]!==prev[i]){changed=true;break;}}
            }
            if(capture.collect) capture.frames.push([f.timestamp/1000,receipt,changed?1:0,epoch()-receipt,bytes[0]]);
            capture.previous=bytes;
            capture.buffer=prev||new Uint8Array(length);
          } finally {f.close();}
        }
      } catch(e){capture.errors.push(String(e));}
    })();
  }
  const count=()=>window.PVPlayback?.result()||{};
  const status=()=>({events:count().events,fault:count().fault,time:epoch(),total:processor?.totalFrames??null,discarded:processor?.discardedFrames??null,
    muted:track?.muted,readyState:track?.readyState,settings:track?.getSettings(),formats:[...capture.formats],errors:[...capture.errors],visibility:document.visibilityState});
  return {
    status, async fixture(){
      const delay=ms=>new Promise(r=>setTimeout(r,ms));
      for(let i=0;i<6;i++){await paint(0);track.requestFrame();await delay(50);}
      capture.frames=[];capture.collect=true;
      const paints=[];
      for(let i=0;i<42;i++){
        const distinct=Math.floor(i/2);
        await paint(distinct%2?221:51);track.requestFrame();paints.push([epoch(),distinct]);
        await delay(i===14||i===32?180:30);
      }
      await delay(130);capture.collect=false;
      return {paints,frames:capture.frames,status:status()};
    },
    async window(ms){
      const initial=status(); capture.frames=[];capture.collect=true;
      const samples=[initial];
      const interval=setInterval(()=>samples.push(status()),1000);
      const end=initial.time+ms;
      while(epoch()<end)await new Promise(r=>setTimeout(r,Math.max(1,Math.min(900,end-epoch()))));
      capture.collect=false;clearInterval(interval);
      return {initial,end:status(),deadline:end,samples,frames:capture.frames.filter(row=>row[1]>=initial.time&&row[1]<end),hidden:capture.hidden};
    },
    async close(){
      capture.active=false;capture.collect=false;
      document.removeEventListener('visibilitychange',visibility);
      try{await reader?.cancel();}finally{track?.stop();}
      await reading;
      painter?.terminate(); if(painterUrl) URL.revokeObjectURL(painterUrl);
    }
  };
}

export async function observe({action,frame,page,out,label,host,setup,seconds}) {
  const wait=ms=>new Promise(ok=>setTimeout(ok,ms));
  const raw={action,setup:setup.mode,release:setup.release,blocks:[]};
  const audio=await frame.evaluate(()=>{
    const a=window.__audioStats?.();
    return a?{ring:true,state:a.state,sampleRate:a.sampleRate}:{ring:false};
  });
  raw.audio=audio;
  if(action==='calibrate'||action==='measure')console.log('Game audio at',action,audio);
  if(action==='measure')assert.ok(audio.ring && audio.state==='running','compare both backends with the game audio ring running');
  const store=async()=>{
    await writeFile(join(out,label+'.json.gz'),gzipSync(JSON.stringify(raw)));
  };
  if(action==='fixture') {
    const h=await page.evaluateHandle(makeCapture,{enabled:true,fixture:true,mode:setup.mode});
    try {
      const result=await h.evaluate(c=>c.fixture());raw.fixture=result;
      await store();
      assert.deepEqual(result.status.errors,[]);
      const levels=result.frames.filter(r=>r[2]).map(r=>r[4]);
      console.log('Fixture',levels.length,'visible changes',levels,'formats',result.status.formats);
      assert.equal(levels.length,21,'21 distinct transitions in 42 requested paints');
      assert.equal(new Set(levels).size,2);
    }finally{await h.evaluate(c=>c.close());await h.dispose();}
    return;
  }
  const seq=action==='calibrate'?[false,true,true,false]:[true];
  const duration=action==='calibrate'?15000:(action==='pilot'?Math.min(seconds,15):seconds)*1000;
  for(const enabled of seq){
    const c=await frame.evaluateHandle(makeCapture,{enabled,fixture:false});
    const outside=[];let running=true;
    const watch=(async()=>{
      const started=Date.now();
      let nextMinute=1;
      while(running){
        outside.push(await host.sample());
        if(action==='measure' && Date.now()-started>=nextMinute*60000){
          console.log(setup.mode, 'sampling elapsed (min)', nextMinute++);
        }
        await wait(1000);
      }
    })();
    try{
      await wait(1000);
      const block=await c.evaluate((s,ms)=>s.window(ms),duration);
      running=false;await watch;
      outside.push(await host.sample());
      raw.blocks.push({...block,enabled,host:outside});
      const changed=block.frames.filter(r=>r[2]);
      await store();
      console.log('Picture block',enabled,(block.end.events-block.initial.events)*1000/duration,'submits/s',block.frames.length,changed.length,'changes',block.end.formats,'dropped',block.initial.discarded,block.end.discarded,'errors',block.end.errors);
      assert.deepEqual(block.end.errors,[]);assert.equal(block.end.fault,null);assert.deepEqual(block.hidden,[]);
      assert.equal(block.end.visibility,'visible');
      if(enabled){assert.ok(block.frames.length>2,'canvas track produced no frames');assert.ok(changed.length>1,'no visible changes on the game canvas');assert.equal(block.end.formats.length,1);}
    }finally{
      running=false;await watch;await c.evaluate(s=>s.close());await c.dispose();
    }
  }
}

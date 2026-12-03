// SPDX-License-Identifier: AGPL-3.0-only
// Production telemetry only; no test sample, benchmark controls or save markers.
import { publication } from '/ui/public/publication.js';
const epoch = () => performance.timeOrigin + performance.now();
let run = {revision:publication.coreRevision,started:null,firstFrameMs:null,events:0,fault:null};
window.PVPlayback = {
  start() { run={revision:publication.coreRevision,started:epoch(),firstFrameMs:null,events:0,fault:null}; },
  result() { return {...run}; },
};
const NativeWorker = window.Worker;
window.Worker = class extends NativeWorker {
  constructor(url, options) {
    super(url, options);
    const target = new URL(url, location.href);
    if (target.pathname !== '/worker.js' || target.searchParams.has('uiGraphicsProbe')) return;
    const current = run;
    this.addEventListener('message', ({data}) => {
      if (current !== run || current.started === null) return;
      if (data?.type === 'pvsspw-submit' && Number.isFinite(data.time) && data.time >= current.started) {
        if (!current.events) current.firstFrameMs = Math.round(data.time - current.started);
        current.events++;
      }
      if (['panic','error'].includes(data?.type)) current.fault=String(data.message||data.type).slice(0,500);
    });
    this.addEventListener('error', e => {
      if (current === run) current.fault = String(e.message || 'Worker error').slice(0,500);
    });
  }
};

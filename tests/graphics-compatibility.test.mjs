import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describeAdapter, exposeCompatibility, findGraphics, installRendererProbe, isGraphicsFailure,
  probeGraphics, probeWebGL2, requestRendererAdapter,
} from '../web/graphics.js';

const pending = () => new Promise(() => {});
const fast = { staggerMs: 4, timeoutMs: 150 };
const retry = { timeoutMs: 5, retryMs: 1 };
const adapter = (info, overrides = {}) => ({
  info, requestDevice: async () => ({ createShaderModule(desc) { return desc; },
    async createComputePipelineAsync() { return {}; }, destroy() {} }), ...overrides,
});
const pipeline = { ...fast, verifyPipeline: true };

test('a pending preferred device cannot mask a working default-power hardware device', async () => {
  let lateDevice, destroyed = 0;
  const slow = adapter({}, { requestDevice: () => new Promise(resolve => { lateDevice = resolve; }) });
  const result = await findGraphics({ requestAdapter: async o =>
    o.powerPreference ? slow : adapter({ vendor: 'nvidia' }) }, '', fast);
  assert.equal(result.adapter.vendor, 'nvidia');
  assert.equal(result.attempts[0].stage, 'device');
  lateDevice({ destroy() { destroyed++; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(destroyed, 1);
});

test('a late hardware success wins over already-verified software', async () => {
  let resolveHardware;
  const hardware = new Promise(resolve => { resolveHardware = resolve; });
  const result = await findGraphics({ requestAdapter: async o => {
    if (o.powerPreference === 'high-performance' && !o.featureLevel) return hardware;
    if (!o.powerPreference && !o.featureLevel && !o.forceFallbackAdapter) {
      setImmediate(() => resolveHardware(adapter({ vendor: 'nvidia' })));
      return adapter({ device: 'SwiftShader Device' });
    }
    return null;
  } }, '', fast);
  assert.equal(result.adapter.software, false);
  assert.equal(result.adapter.vendor, 'nvidia');
});

test('a verified software choice survives a stalled hardware probe at the deadline', async () => {
  const result = await findGraphics({ requestAdapter: async o =>
    o.powerPreference === 'high-performance' ? pending() : adapter({ device: 'llvmpipe' }) },
  '', { staggerMs: 2, timeoutMs: 25 });
  assert.equal(result.adapter.software, true);
  assert(result.attempts.some(a => a.result === '检测超时'));
});

test('forced fallback and compatibility can both be required by the browser', async () => {
  const result = await findGraphics({ requestAdapter: async o =>
    o.forceFallbackAdapter && o.featureLevel === 'compatibility' ? adapter({}) : null }, '', fast);
  assert.equal(result.adapter.mode, 'compatibility');
  assert.equal(result.adapter.compatibility, true);
  assert.equal(result.adapter.forceFallbackAdapter, true);
  assert.equal(result.adapter.software, true);
});

test('a compatibility request whose actual device still has core features is recorded', async () => {
  const result = await findGraphics({ requestAdapter: async o => o.featureLevel ? adapter({}, {
    requestDevice: async () => ({ features: new Set(['core-features-and-limits']), destroy() {} }),
  }) : null }, '', fast);
  assert.equal(result.adapter.mode, 'compatibility');
  assert.equal(result.adapter.compatibility, false);
});

test('an expired adapter whose device is already lost yields to a working adapter', async () => {
  let released = 0;
  const expired = adapter({}, {
    requestDevice: async () => ({ lost: Promise.resolve({ reason: 'unknown', message: 'GPU reset' }),
      destroy() { released++; } }),
  });
  const result = await findGraphics({ requestAdapter: async o =>
    o.powerPreference ? expired : adapter({ vendor: 'nvidia' }) }, '', fast);
  assert.equal(released, 1);
  assert.equal(result.adapter.vendor, 'nvidia');
  assert.match(result.attempts[0].result, /GPU reset/);
});

test('the runtime gets the compatibility property read by the pinned Rust core', () => {
  const legacy = adapter({});
  assert.equal(exposeCompatibility(legacy, {}), false);
  assert.equal(exposeCompatibility(legacy, { featureLevel: 'compatibility' }), true);
  assert.equal(Reflect.get(legacy, 'featureLevel'), 'compatibility');
  assert.equal(Object.hasOwn(adapter({}), 'featureLevel'), false);
  const native = adapter({ featureLevel: 'core' });
  assert.equal(exposeCompatibility(native, { featureLevel: 'compatibility' }), false);
});

test('adapter metadata can be withheld without preventing device creation', async () => {
  const hidden = adapter({});
  Object.defineProperty(hidden, 'info', { get() { throw Error('permission'); } });
  assert.equal(describeAdapter(hidden, {}).software, false);
  assert.equal(exposeCompatibility(hidden, {}), false);
  assert((await findGraphics({ requestAdapter: async () => hidden })).adapter);
});

test('runtime adapter acquisition preserves options and cannot silently switch to software', async () => {
  const options = { featureLevel: 'compatibility' };
  const hardware = adapter({ vendor: 'nvidia' });
  let n = 0;
  const result = await requestRendererAdapter(async o => {
    assert.equal(o, options);
    if (++n === 1) return pending();
    if (n === 2) return adapter({ device: 'llvmpipe' });
    return hardware;
  }, options, false, retry);
  assert.equal(n, 3);
  assert.equal(result, hardware);
  assert.equal(await requestRendererAdapter(async () => null, options, false, retry), null);
});

test('null adapters, creation failures, missing APIs and insecure origins remain distinguishable', async () => {
  assert.equal((await findGraphics(null)).code, 'missing-api');
  assert.equal((await findGraphics({ requestAdapter: async () => null })).code, 'no-adapter');
  const blocked = adapter({}, { requestDevice: async () => { throw Error('driver error'); } });
  assert.equal((await findGraphics({ requestAdapter: async () => blocked })).code, 'device-failed');
  assert.equal((await probeGraphics('')).code, 'insecure');
  assert(isGraphicsFailure('THE WebGPU DEVICE WAS LOST and every GPU object built from it is invalid'));
  assert(isGraphicsFailure('THE WebGL2 DEVICE WAS LOST and every GPU object built from it is invalid'));
  assert(isGraphicsFailure('request_device: operation error'));
  assert.equal(isGraphicsFailure('Could not load a game file'), false);
});

test('exhausted normal-mode errors preserve the upstream compatibility retry', async () => {
  const fail = async () => { throw Error('GPU process reset'); };
  assert.equal(await requestRendererAdapter(fail, {}, false, retry), null);
  await assert.rejects(requestRendererAdapter(fail, { featureLevel: 'compatibility' }, false, retry), /reset/);
});

test('a verified game worker skips auxiliary probes that could block startup', async () => {
  const result = await probeGraphics('low-power', {
    secure: true,
    lightweight: () => assert.fail('a successful game worker must not start a diagnostic worker'),
    renderer: async preference => {
      assert.equal(preference, 'low-power');
      return findGraphics({ requestAdapter: async opts => opts.featureLevel === 'compatibility' ? adapter({ vendor:'nvidia' }) : null }, preference, pipeline);
    },
    windowGpu: () => { assert.fail('a successful render worker needs no Window probe'); },
  });
  assert.equal(result.adapter.mode, 'compatibility');
  assert.equal(result.source, 'render-worker');
  assert.deepEqual(result.history.map(entry => entry.context), ['render-worker']);
  assert.ok(result.attempts.every(attempt => attempt.context === 'render-worker'));
});

test('an unresolved game worker runs before any auxiliary realm probes', async () => {
  let complete, rendererCalls = 0;
  const result = probeGraphics('', {
    secure: true,
    lightweight: () => assert.fail('do not preempt a pending game worker with diagnostics'),
    windowGpu: () => assert.fail('do not probe the Window after a verified worker result'),
    renderer: () => {
      rendererCalls++;
      return new Promise(resolve => { complete = resolve; });
    },
  });
  assert.equal(rendererCalls, 1);
  await Promise.resolve();
  complete({ attempts: [], adapter: { vendor: 'intel', software: false, texturePipeline: true, drawPipeline: true } });
  const found = await result;
  assert.equal(found.source, 'render-worker');
  assert.equal(found.adapter.vendor, 'intel');
  assert.equal(found.adapter.drawPipeline, true);
  assert.deepEqual(found.history.map(entry => entry.context), ['render-worker']);
});

test('standalone callers still use the lightweight worker without a renderer', async () => {
  let calls = 0;
  const first = { attempts: [], code: 'no-adapter', reason: 'standalone diagnostic' };
  const found = await probeGraphics('low-power', {
    secure: true,
    lightweight: async preference => { calls++; assert.equal(preference, 'low-power'); return first; },
    windowGpu: () => assert.fail('a standalone probe does not inspect the Window realm'),
  });
  assert.equal(calls, 1);
  assert.deepEqual(found, { ...first, source: 'probe-worker' });
});

test('an insecure context short-circuits all graphics realms', async () => {
  const unexpected = () => assert.fail('no graphics probe may start on an insecure context');
  const found = await probeGraphics('', {
    secure: false, renderer: unexpected, lightweight: unexpected, windowGpu: unexpected,
  });
  assert.equal(found.code, 'insecure');
  assert.deepEqual(found.attempts, []);
});

test('a loading player does not launch GPU diagnostics before its readiness retry', async () => {
  const reason = '游戏播放器仍在加载，完成后会自动重新检测。';
  const found = await probeGraphics('', {
    secure: true,
    renderer: async () => ({ attempts: [], code: 'player-loading', reason }),
    lightweight: () => assert.fail('player readiness must not start an auxiliary GPU probe'),
    windowGpu: () => assert.fail('player readiness is not a Window GPU failure'),
  });
  assert.equal(found.adapter, undefined);
  assert.equal(found.code, 'player-loading');
  assert.equal(found.reason, reason);
  assert.equal(found.source, 'render-worker');
  assert.deepEqual(found.attempts, []);
  assert.deepEqual(found.history.map(entry => [entry.context, entry.code]), [['render-worker', 'player-loading']]);
});

test('a verified renderer wins before software diagnostics while failed workers retain the software opt-in', async () => {
  const options = {
    secure: true,
    lightweight: () => findGraphics({ requestAdapter: async () => adapter({ device: 'SwiftShader' }) }, '', { ...fast, verifyPipeline: 'software' }),
    renderer: () => findGraphics({ requestAdapter: async () => adapter({ vendor: 'intel' }) }, '', pipeline),
  };
  const result = await probeGraphics('', options);
  assert.equal(result.adapter.software, false);
  assert.equal(result.adapter.vendor, 'intel');
  const fallback = await probeGraphics('', { ...options, renderer: async () =>
    ({ attempts: [], code: 'worker-failed', reason: 'module unavailable' }) });
  assert.equal(fallback.adapter.software, true);
  assert.equal(fallback.source, 'probe-worker');
  assert.deepEqual(fallback.history.map(entry => entry.context), ['render-worker', 'probe-worker']);
});

test('a timed-out game worker retains only verified software from the auxiliary worker', async () => {
  const software = { mode: 'compatibility', software: true, texturePipeline: true };
  const calls = [];
  const found = await probeGraphics('low-power', {
    secure: true,
    renderer: async preference => {
      calls.push('render-worker');
      assert.equal(preference, 'low-power');
      return { attempts: [{ stage: 'adapter', result: '检测超时' }], code: 'timeout', reason: 'game worker deadline' };
    },
    lightweight: async preference => {
      calls.push('probe-worker');
      assert.equal(preference, 'low-power');
      return { attempts: [{ stage: 'pipeline', result: '软件设备可用' }], adapter: software };
    },
    windowGpu: () => assert.fail('verified opt-in software does not need a Window probe'),
  });
  assert.deepEqual(calls, ['render-worker', 'probe-worker']);
  assert.equal(found.adapter, software);
  assert.equal(found.adapter.software, true);
  assert.equal(found.source, 'probe-worker');
  assert.deepEqual(found.attempts.map(attempt => attempt.context), calls);
  assert.equal(found.history[0].code, 'timeout');
});

test('a working Window device cannot authorize play when the render worker has no WebGPU', async () => {
  const result = await probeGraphics('', {
    secure: true, lightweight: () => findGraphics(null), renderer: () => findGraphics(null),
    windowGpu: () => ({ requestAdapter: async () => adapter({ vendor:'intel' }) }),
  });
  assert.equal(result.code, 'window-only');
  assert.equal(result.adapter, undefined);
  assert.equal(result.history.at(-1).adapter.vendor, 'intel');
});

test('an unreachable renderer is reported separately from a confirmed worker capability failure', async () => {
  const failed = async () => ({ attempts: [], code: 'worker-failed', reason: 'worker script was blocked' });
  const result = await probeGraphics('', {
    secure: true, lightweight: failed, renderer: failed,
    windowGpu: () => ({ requestAdapter: async () => adapter({}) }),
  });
  assert.equal(result.code, 'worker-unverified');
  assert.equal(result.adapter, undefined);
});

test('the real renderer probe reserves its tagged message and leaves other worker messages alone', async () => {
  const { installRendererProbe, probeRendererGraphics } = await import('../web/graphics.js');
  let ordinaryMessages = 0, stopped = 0, sent = 0, terminated = 0;
  class Worker {
    constructor(url, options) {
      assert.equal(url, '/worker.js?uiMode=core&uiGraphicsProbe=1');
      assert.equal(options.type, 'module');
      this.toWorker = null;
      const scope = {
        navigator: { gpu: { requestAdapter: async () => adapter({ vendor: 'test' }) } },
        addEventListener: (type, fn) => { assert.equal(type, 'message'); this.toWorker = fn; },
        postMessage: data => queueMicrotask(() => this.onmessage({ data })),
      };
      // An untagged runtime note arriving during start must never reach the guest.
      scope.postMessage({ type: 'note' });
      installRendererProbe(scope);
      this.toWorker({ data: { type: 'key' }, stopImmediatePropagation: () => ordinaryMessages++ });
    }
    postMessage(data) {
      sent++;
      assert.equal(data.type, 'pv-graphics-probe-request');
      this.toWorker({ data, stopImmediatePropagation: () => stopped++ });
    }
    terminate() { terminated++; }
  }
  const result = await probeRendererGraphics('low-power', Worker);
  assert.equal(result.adapter.vendor, 'test');
  assert.equal(ordinaryMessages, 0);
  assert.equal(stopped, 1);
  assert.equal(sent, 1);
  assert.equal(terminated, 1);
});

test('WebGL2 requires the expected pixel on a live worker context and releases that context', () => {
  let releaseCount = 0;
  const gl = {
    NO_ERROR: 0, getError: () => 0, isContextLost: () => false, clearColor() {}, clear() {},
    readPixels: (x, y, w, h, format, type, pixel) => pixel.set([255, 0, 255, 255]),
    getParameter: () => 'ANGLE SwiftShader',
    getExtension: name => name === 'WEBGL_lose_context' ? { loseContext: () => releaseCount++ } : null,
  };
  class Canvas { getContext(type) { assert.equal(type, 'webgl2'); return gl; } }
  assert.equal(probeWebGL2(Canvas).software, true);
  gl.isContextLost = () => true;
  assert.ok(probeWebGL2(Canvas).reason);
  gl.isContextLost = () => false;
  gl.readPixels = () => {};
  assert.ok(probeWebGL2(Canvas).reason);
  assert.equal(releaseCount, 3);
  assert.ok(probeWebGL2(undefined).reason);
});

test('the game worker only tries WebGL2 for a dual-backend build after WebGPU fails', async () => {
  let receive, reply, glCalls = 0;
  class Canvas { getContext() { glCalls++; return null; } }
  const scope = { OffscreenCanvas: Canvas, navigator: {},
    addEventListener: (_, fn) => { receive = fn; }, postMessage: msg => { reply = msg; } };
  const run = async webgl2 => {
    installRendererProbe(scope);
    await receive({ data: { type: 'pv-graphics-probe-request', webgl2 }, stopImmediatePropagation() {} });
    return reply.result;
  };
  assert.equal((await run(false)).webgl2, undefined);
  assert.ok((await run(true)).webgl2.reason);
  scope.navigator.gpu = { requestAdapter: async () => adapter({ vendor: 'intel' }) };
  assert.equal((await run(true)).adapter.vendor, 'intel');
  assert.equal(glCalls, 1);
});

test('a WebGL2 success in the game worker preserves the WebGPU failure for diagnostics', async () => {
  const gl = { mode: 'webgl2', renderer: 'SwiftShader', software: true };
  const result = await probeGraphics('', { secure: true,
    lightweight: () => assert.fail('verified worker WebGL2 must not wait for auxiliary diagnostics'),
    renderer: async () => ({ ...await findGraphics(null), webgl2: gl }),
    windowGpu: () => assert.fail('the verified worker already has a renderer') });
  assert.deepEqual(result.adapter, gl);
  assert.equal(result.webgpuFailure, 'missing-api');
  assert.equal(result.source, 'render-worker');
  assert.deepEqual(result.history.map(entry => entry.context), ['render-worker']);
  assert.deepEqual(result.history.at(-1).webgl2, gl);
});

test('a rejected WebGL2 context keeps both graphics failures visible', async () => {
  const result = await probeGraphics('', { secure: true, lightweight: () => findGraphics(null),
    renderer: async () => ({ ...await findGraphics(null), webgl2: { reason: 'WebGL2 像素校验失败' } }),
    windowGpu: () => null });
  assert.equal(result.adapter, undefined);
  assert.match(result.reason, /WebGPU.*WebGL2/);
});

test('a driver that creates a device but fails the texture pipeline yields to another hardware adapter', async () => {
  let destroyed = 0;
  const broken = adapter({}, { requestDevice: async () => ({
    createShaderModule: ({ code }) => {
      assert.match(code, /\(dimensions\.x \+ 1u\) \/ 2u/);
      return {};
    },
    createComputePipelineAsync: async () => { throw Error('#version 310 es\n0:8(2): error: cannot return uint'); },
    destroy: () => { destroyed++; },
  }) });
  const found = await findGraphics({
    requestAdapter: async opts => opts.powerPreference ? broken : adapter({ vendor: 'working' }),
  }, '', pipeline);
  assert.equal(found.adapter.vendor, 'working');
  assert.equal(found.adapter.texturePipeline, true);
  assert.equal(found.attempts[0].result, '0:8(2): error: cannot return uint');
  assert.equal(found.attempts[0].failure, 'pipeline-failed');
  assert.equal(destroyed, 1);
});

test('device-only positives cannot bypass the game worker shader failure or its verified WebGL2 fallback', async () => {
  const deviceOnly = { attempts: [], adapter: { mode: 'compatibility', software: false } };
  const broken = {
    attempts: [{ stage: 'pipeline', failure: 'pipeline-failed' }],
    code: 'pipeline-failed', reason: '纹理转换管线编译失败',
  };
  const gl = { mode: 'webgl2', software: false };
  const options = {
    secure: true, lightweight: async () => deviceOnly,
    windowGpu: () => ({ requestAdapter: async () => adapter({}) }),
  };
  const chosen = await probeGraphics('', { ...options, renderer: async () => ({ ...broken, webgl2: gl }) });
  assert.equal(chosen.adapter, gl);
  assert.equal(chosen.webgpuFailure, 'pipeline-failed');
  const failed = await probeGraphics('', {
    ...options, renderer: async () => ({ ...broken, webgl2: { reason: 'WebGL2 像素校验失败' } }),
  });
  assert.equal(failed.adapter, undefined);
  assert.equal(failed.code, 'pipeline-failed');
  assert.match(failed.reason, /纹理转换.*WebGL2/);
  assert.deepEqual(failed.history.map(entry => entry.context), ['render-worker', 'probe-worker', 'window']);
  const stale = await probeGraphics('', { ...options, renderer: async () => deviceOnly });
  assert.equal(stale.code, 'worker-unverified');
});

test('auxiliary software cannot bypass either confirmed game shader failure', async () => {
  for (const code of ['pipeline-failed', 'draw-pipeline-failed']) {
    const found = await probeGraphics('', {
      secure: true,
      renderer: async () => ({ attempts: [{ stage: code === 'draw-pipeline-failed' ? 'draw-pipeline' : 'pipeline', failure: code }],
        code, reason: 'game shader failed',
        webgl2: { reason: 'WebGL2 unavailable' } }),
      lightweight: async () => ({ attempts: [], adapter: { software: true, texturePipeline: true } }),
      windowGpu: () => null,
    });
    assert.equal(found.adapter, undefined);
    assert.equal(found.code, code);
    assert.equal(found.source, 'render-worker');
    assert.equal(found.reason, 'game shader failed。WebGL2 unavailable');
    assert.deepEqual(found.history.map(entry => entry.context), ['render-worker', 'probe-worker', 'window']);
    assert.equal(found.attempts[0].failure, code);
    assert.equal(found.attempts[0].context, 'render-worker');
  }
});

test('hardware WebGL2 takes precedence over software WebGPU, and verified software remains usable on its own', async () => {
  const software = { mode: 'compatibility', software: true, texturePipeline: true };
  const gl = { mode: 'webgl2', software: false };
  const run = webgl2 => probeGraphics('', {
    secure: true, lightweight: () => assert.fail('a verified game backend needs no auxiliary probe'),
    renderer: async () => ({ adapter: software, attempts: [], webgl2 }),
  });
  const hardware = await run(gl);
  assert.equal(hardware.adapter, gl);
  assert.equal(hardware.webgpuFailure, 'software-only');
  assert.equal((await run({ mode: 'webgl2', software: true })).adapter, software);
  assert.equal((await run(undefined)).adapter, software);
});

test('timed-out driver compilation releases the probe device and never marks that candidate verified', async () => {
  let created = 0, destroyed = 0;
  const stalled = adapter({}, { requestDevice: async () => ({
    createShaderModule: () => ({}),
    createComputePipelineAsync: () => { created++; return pending(); },
    destroy: () => { destroyed++; },
  }) });
  const result = await findGraphics({ requestAdapter: async () => stalled }, '',
    { verifyPipeline: true, timeoutMs: 40, staggerMs: 4 });
  assert.equal(result.code, 'timeout');
  assert.equal(result.adapter, undefined);
  assert.ok(created > 0);
  assert.equal(destroyed, created);
});


const roundingSource = 'fn gxp_f16b(value: f32) -> u32 { return bitcast<u32>(value); }';
const drawingAdapter = (vendor, {
  compute = async () => ({}), draw = async () => ({}), destroy = () => {},
} = {}) => adapter({ vendor }, {
  requestDevice: async () => ({
    createShaderModule: descriptor => descriptor,
    createComputePipelineAsync: compute,
    createRenderPipelineAsync: draw,
    destroy,
  }),
});

test('a rejected game draw pipeline records its stage and yields to a fully verified hardware candidate', async () => {
  let brokenTextures = 0, brokenDraws = 0, workingDraws = 0;
  const released = [];
  const broken = drawingAdapter('broken', {
    compute: async () => { brokenTextures++; return {}; },
    draw: async () => {
      brokenDraws++;
      throw Error('#version 310 es\n0:5(1): error: cannot convert float to uint');
    },
    destroy: () => released.push('broken'),
  });
  const working = drawingAdapter('working', {
    draw: async descriptor => {
      workingDraws++;
      assert.equal(descriptor.vertex.module, descriptor.fragment.module);
      assert.ok(descriptor.fragment.module.code.includes(roundingSource));
      return {};
    },
    destroy: () => released.push('working'),
  });
  const result = await findGraphics({
    requestAdapter: async options => options.powerPreference ? broken : working,
  }, '', { ...pipeline, chromaShift: true, loadDrawSource: async () => roundingSource });
  assert.equal(result.adapter.vendor, 'working');
  assert.equal(result.adapter.texturePipeline, true);
  assert.equal(result.adapter.drawPipeline, true);
  assert.equal(result.attempts[0].stage, 'draw-pipeline');
  assert.equal(result.attempts[0].failure, 'draw-pipeline-failed');
  assert.match(result.attempts[0].result, /cannot convert float to uint/);
  assert.equal(brokenTextures, 1);
  assert.equal(brokenDraws, 1);
  assert.equal(workingDraws, 1);
  assert.deepEqual(released.sort(), ['broken', 'working']);
});

test('the real worker falls back to hardware WebGL2 when YUV works but the game draw pipeline fails', async () => {
  let receive, reply, sourceRequests = 0, textures = 0, draws = 0, released = 0, glReleased = 0, stopped = 0;
  const broken = drawingAdapter('broken', {
    compute: async () => { textures++; return {}; },
    draw: async () => { draws++; throw Error('error: cannot convert float to uint'); },
    destroy: () => released++,
  });
  const gl = {
    NO_ERROR: 0, getError: () => 0, isContextLost: () => false, clearColor() {}, clear() {},
    readPixels: (x, y, width, height, format, type, pixel) => pixel.set([255, 0, 255, 255]),
    getParameter: () => 'ANGLE Intel hardware',
    getExtension: name => name === 'WEBGL_lose_context' ? { loseContext: () => glReleased++ } : null,
  };
  class Canvas { getContext(type) { assert.equal(type, 'webgl2'); return gl; } }
  const scope = {
    navigator: { gpu: { requestAdapter: async () => broken } }, OffscreenCanvas: Canvas,
    fetch: async url => {
      sourceRequests++;
      assert.equal(url, '/probe-gxp-f16.wgsl');
      return { ok: true, status: 200, text: async () => roundingSource };
    },
    addEventListener: (_, listener) => { receive = listener; },
    postMessage: message => { reply = message; },
  };
  installRendererProbe(scope, true);
  assert.equal(reply.type, 'pv-graphics-probe-ready');
  await receive({ data: { type: 'pv-graphics-probe-request', webgl2: true },
    stopImmediatePropagation() { stopped++; } });
  assert.equal(reply.type, 'pv-graphics-probe-result');
  const workerResult = reply.result;
  assert.equal(workerResult.adapter, undefined);
  assert.equal(workerResult.code, 'draw-pipeline-failed');
  assert.equal(workerResult.webgl2.mode, 'webgl2');
  assert.equal(workerResult.webgl2.software, false);
  assert.ok(workerResult.attempts.every(attempt => attempt.stage === 'draw-pipeline'
    && attempt.failure === 'draw-pipeline-failed'));
  assert.ok(draws > 1);
  assert.equal(textures, draws);
  assert.equal(released, draws);
  assert.equal(sourceRequests, 1);
  assert.equal(glReleased, 1);
  assert.equal(stopped, 1);
  const chosen = await probeGraphics('', {
    secure: true, lightweight: async () => ({ attempts: [] }), renderer: async () => workerResult,
    windowGpu: () => assert.fail('verified worker WebGL2 must not be replaced by a Window device'),
  });
  assert.equal(chosen.adapter, workerResult.webgl2);
  assert.equal(chosen.webgpuFailure, 'draw-pipeline-failed');
  assert.equal(chosen.source, 'render-worker');
});

test('a missing game shader resource cannot authorize WebGPU after successful texture compilation', async () => {
  let receive, reply, sourceRequests = 0, textures = 0, draws = 0, released = 0;
  const hardware = drawingAdapter('hardware', {
    compute: async () => { textures++; return {}; },
    draw: async () => { draws++; return {}; },
    destroy: () => released++,
  });
  const scope = {
    navigator: { gpu: { requestAdapter: async () => hardware } },
    fetch: async () => {
      sourceRequests++;
      return { ok: false, status: 404, text: () => assert.fail('an HTTP failure is not a shader') };
    },
    addEventListener: (_, listener) => { receive = listener; },
    postMessage: message => { reply = message; },
  };
  installRendererProbe(scope, true);
  await receive({ data: { type: 'pv-graphics-probe-request' }, stopImmediatePropagation() {} });
  const workerResult = reply.result;
  assert.equal(workerResult.adapter, undefined);
  assert.equal(workerResult.code, 'draw-pipeline-failed');
  assert.ok(workerResult.attempts.every(attempt => /HTTP 404/.test(attempt.result)));
  assert.ok(textures > 1);
  assert.equal(sourceRequests, 1);
  assert.equal(draws, 0);
  assert.equal(released, textures);
  const chosen = await probeGraphics('', {
    secure: true,
    lightweight: async () => ({ attempts: [], adapter: { software: false, texturePipeline: true } }),
    renderer: async () => workerResult,
    windowGpu: () => ({ requestAdapter: async () => adapter({ vendor: 'window-only' }) }),
  });
  assert.equal(chosen.adapter, undefined);
  assert.equal(chosen.code, 'draw-pipeline-failed');
  assert.equal(chosen.history.at(-1).adapter.vendor, 'window-only');
});

test('historical renderer builds do not fetch a draw shader they did not publish', async () => {
  let receive, reply, released = 0;
  const scope = {
    navigator: { gpu: { requestAdapter: async () => drawingAdapter('historical', {
      draw: () => assert.fail('historical builds have no draw probe contract'),
      destroy: () => released++,
    }) } },
    fetch: () => assert.fail('historical builds have no published draw shader'),
    addEventListener: (_, listener) => { receive = listener; },
    postMessage: message => { reply = message; },
  };
  installRendererProbe(scope);
  await receive({ data: { type: 'pv-graphics-probe-request' }, stopImmediatePropagation() {} });
  assert.equal(reply.result.adapter.vendor, 'historical');
  assert.equal(reply.result.adapter.texturePipeline, true);
  assert.equal(reply.result.adapter.textureChroma, 'division');
  assert.equal(reply.result.adapter.drawPipeline, undefined);
  assert.equal(released, 1);
});

for (const [stage, completion] of [
  ['texture', 'resolve'], ['source', 'resolve'], ['draw', 'resolve'], ['draw', 'reject'],
]) {
  test(`a timed-out ${stage} probe releases its device and ignores a late ${completion}`, async () => {
    let settle;
    const blocked = new Promise((resolve, reject) => {
      settle = completion === 'reject' ? () => reject(Error('late driver failure'))
        : () => resolve(stage === 'source' ? roundingSource : {});
    });
    const calls = { adapters: 0, texture: 0, source: 0, draw: 0, destroyed: 0 };
    const delayed = drawingAdapter('delayed', {
      compute: async () => { calls.texture++; return stage === 'texture' ? blocked : {}; },
      draw: async () => { calls.draw++; return stage === 'draw' ? blocked : {}; },
      destroy: () => calls.destroyed++,
    });
    const result = await findGraphics({
      requestAdapter: async () => ++calls.adapters === 1 ? delayed : null,
    }, '', {
      staggerMs: 1, timeoutMs: 30, verifyPipeline: true, chromaShift: true,
      loadDrawSource: async () => { calls.source++; return stage === 'source' ? blocked : roundingSource; },
    });
    assert.equal(result.code, 'timeout');
    assert.equal(result.adapter, undefined);
    assert.equal(calls.texture, 1);
    assert.equal(calls.source, stage === 'texture' ? 0 : 1);
    assert.equal(calls.draw, stage === 'draw' ? 1 : 0);
    assert.equal(calls.destroyed, 1);
    assert.equal(result.attempts[0].stage, stage === 'texture' ? 'pipeline' : 'draw-pipeline');
    const beforeResult = JSON.stringify(result), beforeCalls = { ...calls };
    settle();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(JSON.stringify(result), beforeResult);
    assert.deepEqual(calls, beforeCalls);
  });
}

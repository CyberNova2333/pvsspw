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
  info, requestDevice: async () => ({ destroy() {} }), ...overrides,
});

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

test('a failed probe module falls back to a verified device in the game iframe worker', async () => {
  const result = await probeGraphics('low-power', {
    secure: true,
    lightweight: async () => ({ attempts: [], code: 'worker-failed', reason: 'module fetch failed' }),
    renderer: async preference => {
      assert.equal(preference, 'low-power');
      return findGraphics({ requestAdapter: async opts => opts.featureLevel === 'compatibility' ? adapter({ vendor:'nvidia' }) : null }, preference);
    },
    windowGpu: () => { assert.fail('a successful render worker needs no Window probe'); },
  });
  assert.equal(result.adapter.mode, 'compatibility');
  assert.equal(result.source, 'render-worker');
  assert.deepEqual(result.history.map(entry => entry.context), ['probe-worker', 'render-worker']);
});

test('an older negative probe payload still falls through to the game worker', async () => {
  const result = await probeGraphics('', {
    secure: true, lightweight: async () => ({ attempts: [], reason: 'no adapter' }),
    renderer: () => findGraphics({ requestAdapter: async () => adapter({ vendor: 'intel' }) }),
  });
  assert.equal(result.source, 'render-worker');
  assert.equal(result.adapter.vendor, 'intel');
});

test('a software-only lightweight probe still checks for hardware in the game worker', async () => {
  const options = {
    secure: true,
    lightweight: () => findGraphics({ requestAdapter: async () => adapter({ device: 'SwiftShader' }) }),
    renderer: () => findGraphics({ requestAdapter: async () => adapter({ vendor: 'intel' }) }),
  };
  const result = await probeGraphics('', options);
  assert.equal(result.adapter.software, false);
  assert.equal(result.adapter.vendor, 'intel');
  const fallback = await probeGraphics('', { ...options, renderer: async () =>
    ({ attempts: [], code: 'worker-failed', reason: 'module unavailable' }) });
  assert.equal(fallback.adapter.software, true);
  assert.equal(fallback.source, 'probe-worker');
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
  const result = await probeGraphics('', { secure: true, lightweight: () => findGraphics(null),
    renderer: async () => ({ ...await findGraphics(null), webgl2: gl }),
    windowGpu: () => assert.fail('the verified worker already has a renderer') });
  assert.deepEqual(result.adapter, gl);
  assert.equal(result.webgpuFailure, 'missing-api');
  assert.equal(result.source, 'render-worker');
  assert.deepEqual(result.history.at(-1).webgl2, gl);
});

test('a rejected WebGL2 context keeps both graphics failures visible', async () => {
  const result = await probeGraphics('', { secure: true, lightweight: () => findGraphics(null),
    renderer: async () => ({ ...await findGraphics(null), webgl2: { reason: 'WebGL2 像素校验失败' } }),
    windowGpu: () => null });
  assert.equal(result.adapter, undefined);
  assert.match(result.reason, /WebGPU.*WebGL2/);
});

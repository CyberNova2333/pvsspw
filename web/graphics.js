// Use the renderer's Worker realm for negotiation. A cold GPU can leave one
// request pending while another power preference or feature level already works.
export function adapterOptions(mode, power, original = {}) {
  const options = { ...original };
  if (power) options.powerPreference = power;
  else delete options.powerPreference;
  if (mode === 'compatibility') options.featureLevel = 'compatibility';
  if (mode === 'fallback') options.forceFallbackAdapter = true;
  return options;
}

export function describeAdapter(adapter, options) {
  // Adapter metadata is diagnostic. A browser may withhold it for privacy.
  let info;
  try { info = adapter.info; } catch {}
  let isFallbackAdapter = info?.isFallbackAdapter;
  if (isFallbackAdapter == null) {
    try { isFallbackAdapter = adapter.isFallbackAdapter; } catch {}
  }
  const identity = [info?.vendor, info?.architecture, info?.device, info?.description].join(' ');
  const software = !!(options.forceFallbackAdapter || isFallbackAdapter ||
    /swiftshader|llvmpipe|lavapipe|softpipe|warp|basic render|microsoft basic/i.test(identity));
  return { vendor: info?.vendor, architecture: info?.architecture, isFallbackAdapter, software };
}

export async function findGraphics(gpu, preference, { staggerMs = 1200, timeoutMs = 12000 } = {}) {
  const attempts = [];
  if (!gpu?.requestAdapter)
    return { attempts, code: 'missing-api', reason: '此环境没有 WebGPU API' };

  const powers = [...new Set([preference || 'high-performance', '', 'low-power', 'high-performance'])];
  const candidates = [];
  for (const mode of ['core', 'compatibility'])
    for (const power of powers) candidates.push({ mode, power });
  candidates.push({ mode: 'fallback', power: '' }, { mode: 'compatibility', power: '', forceFallbackAdapter: true });

  let software, next = 0, pending = 0, finished = false, timer;
  return new Promise(resolve => {
    const deadline = setTimeout(() => finish(software, true), timeoutMs);
    function finish(adapter, timedOut = false) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      for (const attempt of attempts) {
        if (attempt.pending) {
          attempt.result = timedOut ? '检测超时' : '另一个设备已就绪';
          delete attempt.pending;
        }
      }
      if (adapter) return resolve({ adapter, attempts });
      const deviceFailed = attempts.some(a => a.stage === 'device');
      const code = timedOut ? 'timeout' : deviceFailed ? 'device-failed' : 'no-adapter';
      const reason = timedOut ? '图形设备检测超时，可重新检测'
        : deviceFailed ? '找到了 WebGPU 适配器，但设备创建失败'
        : '浏览器未提供可用的 WebGPU 适配器';
      resolve({ attempts, code, reason });
    }
    async function tryNext() {
      const selected = candidates[next++];
      const options = adapterOptions(selected.mode, selected.power, selected.forceFallbackAdapter ? { forceFallbackAdapter: true } : {});
      const attempt = { ...options, stage: 'adapter', pending: true };
      attempts.push(attempt);
      pending++;
      clearTimeout(timer);
      if (next < candidates.length) timer = setTimeout(tryNext, staggerMs);
      try {
        const adapter = await gpu.requestAdapter(options);
        if (finished) return;
        if (!adapter) {
          attempt.result = '未找到适配器';
          return;
        }
        const match = { ...selected, ...describeAdapter(adapter, options) };
        if (match.software && software) {
          attempt.result = '软件适配器';
          return;
        }
        attempt.stage = 'device';
        const device = await adapter.requestDevice();
        // An expired adapter can resolve requestDevice with an already-lost
        // device. Let its loss notification run before destroying the probe.
        try {
          if (device.lost) {
            const lost = await Promise.race([device.lost, new Promise(resolve => setTimeout(resolve, 0))]);
            if (lost) {
              if (!finished) attempt.result = '设备在创建时已丢失 · ' + (lost.message || lost.reason);
              return;
            }
          }
          if (selected.mode === 'compatibility')
            match.compatibility = !device.features?.has('core-features-and-limits');
        } finally {
          device.destroy();
        }
        if (finished) return;
        attempt.result = match.software ? '软件设备可用' : '设备可用';
        delete attempt.pending;
        if (!match.software) finish(match);
        else software ??= match;
      } catch (error) {
        if (!finished) attempt.result = error?.message || String(error);
      } finally {
        delete attempt.pending;
        pending--;
        if (!finished && next < candidates.length) void tryNext();
        else if (!finished && !pending) finish(software);
      }
    }
    void tryNext();
  });
}

// The pinned Rust core reflects featureLevel off this particular adapter.
// GPURequestAdapterOptions.featureLevel is standardized, GPUAdapter.featureLevel
// is not. Expose the negotiated level to the core when the browser omits it.
export function exposeCompatibility(adapter, options) {
  let level = adapter.featureLevel;
  if (level == null) {
    try { level = adapter.info?.featureLevel; } catch {}
  }
  if (level != null) return level === 'compatibility';
  if (options.featureLevel !== 'compatibility') return false;
  try { Object.defineProperty(adapter, 'featureLevel', { value: 'compatibility', configurable: true }); }
  catch { /* The upstream global remains available on a non-extensible adapter. */ }
  return true;
}

// Retry the same renderer policy after transient GPU process resets. The raw
// request can also hang, so the next request has its own deadline. The engine
// must still opt into software and set up the corresponding presentation path.
export async function requestRendererAdapter(request, options, software,
  { timeoutMs = 4000, retryMs = 350 } = {}) {
  let lastError;
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise(resolve => setTimeout(resolve, retryMs * i));
    let timer;
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });
      const adapter = await Promise.race([request(options), timeout]);
      if (adapter && describeAdapter(adapter, options).software === software) return adapter;
      lastError = null;
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  // The pinned upstream Worker retries a null core result with featureLevel
  // compatibility. A rejection would skip that path entirely.
  if (lastError && options.featureLevel === 'compatibility') throw lastError;
  return null;
}

export function isGraphicsFailure(text) {
  return /no (?:WebGPU|WebGL2) adapter|(?:WebGPU|WebGL2) device (?:was )?lost|GPU(?:Device| device).*lost|request[_ ]?device|create_surface|(?:GPU|WebGL) context lost|surface has not produced a texture/i.test(text);
}

const probeReady = 'pv-graphics-probe-ready';
const probeRequest = 'pv-graphics-probe-request';
const probeResult = 'pv-graphics-probe-result';

// Use a disposable worker canvas. The actual game owns a separate canvas and
// context, so a failed WebGPU request never locks its context type.
export function probeWebGL2(Canvas) {
  let gl;
  try {
    if (!Canvas) return { reason: '游戏线程没有离屏画布' };
    gl = new Canvas(1, 1).getContext('webgl2', { antialias: false });
    if (!gl) return { reason: '游戏线程无法创建 WebGL2 上下文' };
    gl.clearColor(1, 0, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const pixel = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR || pixel.join(',') !== '255,0,255,255')
      return { reason: 'WebGL2 画布像素校验失败' };
    let renderer = gl.getParameter(gl.RENDERER);
    try {
      const info = gl.getExtension('WEBGL_debug_renderer_info');
      if (info) renderer = gl.getParameter(info.UNMASKED_RENDERER_WEBGL) || renderer;
    } catch { /* The renderer name is optional on privacy-restricted browsers. */ }
    return { mode: 'webgl2', power: '', renderer,
      software: /swiftshader|llvmpipe|lavapipe|softpipe|basic render|\bwarp\b/i.test(renderer || '') };
  } catch (error) { return { reason: error?.message || 'WebGL2 检测失败' }; }
  finally {
    try { gl?.getExtension('WEBGL_lose_context')?.loseContext(); } catch { /* The probe worker also terminates. */ }
  }
}

// A real worker receiving an unrecognized message otherwise treats it as a game
// start. Wait for our module to identify itself before sending any probe data.
export function installRendererProbe(scope) {
  const gpu = scope.navigator.gpu;
  // Capture the original request before upstream installs its core→compat shim.
  // Each probe candidate must measure precisely the options it reports.
  const rawGpu = gpu?.requestAdapter && { requestAdapter: gpu.requestAdapter.bind(gpu) };
  scope.addEventListener('message', async event => {
    if (event.data?.type !== probeRequest) return;
    event.stopImmediatePropagation();
    const result = await findGraphics(rawGpu, event.data.preference);
    if (event.data.webgl2 && !result.adapter) result.webgl2 = probeWebGL2(scope.OffscreenCanvas);
    scope.postMessage({ type: probeResult, result });
  });
  scope.postMessage({ type: probeReady });
}

function probeWorker(preference, WorkerClass, renderer, webgl2 = false) {
  return new Promise(resolve => {
    let worker, timer, sent = false;
    const finish = result => {
      clearTimeout(timer);
      worker?.terminate();
      resolve(result);
    };
    const failed = reason => finish({ attempts: [], code: 'worker-failed', reason });
    try {
      worker = new WorkerClass(renderer ? '/worker.js?uiMode=core&uiGraphicsProbe=1' : '/ui/graphics-probe.js',
        { type: 'module' });
      timer = setTimeout(() => failed(renderer ? '游戏工作线程检测未响应' : '图形检测工作线程未响应'), 18000);
      worker.onerror = event => {
        event.preventDefault?.();
        failed(event.message || '图形检测工作线程启动失败');
      };
      worker.onmessageerror = () => failed('工作线程检测消息无法读取');
      const resultReceived = result => {
        if (Array.isArray(result?.attempts) && (result.adapter || typeof result.reason === 'string')) finish(result);
        else failed('工作线程返回了无法识别的图形检测结果');
      };
      worker.onmessage = ({ data }) => {
        if (!renderer) return resultReceived(data);
        if (data?.type === probeReady && !sent) {
          sent = true;
          worker.postMessage({ type: probeRequest, preference, webgl2 });
        } else if (sent && data?.type === probeResult) resultReceived(data.result);
      };
      if (!renderer) worker.postMessage(preference);
    } catch (error) {
      failed(error.message || '无法启动图形检测工作线程');
    }
  });
}

// The caller supplies the constructor from the game iframe, before the player
// wraps it to register its active game worker and its storage lifecycle.
export function probeRendererGraphics(preference, WorkerClass, webgl2 = false) {
  return probeWorker(preference, WorkerClass, true, webgl2);
}

export async function probeGraphics(preference, {
  secure = globalThis.isSecureContext,
  lightweight = value => probeWorker(value, Worker, false),
  renderer,
  windowGpu = () => globalThis.navigator?.gpu,
} = {}) {
  if (!secure) return { attempts: [], code: 'insecure', reason: 'WebGPU 需要安全上下文，请通过 HTTPS 或本机回环地址打开。' };

  const first = await lightweight(preference);
  if (!renderer || (first.adapter && !first.adapter.software)) return { ...first, source: 'probe-worker' };
  const history = [];
  const record = (context, result) => {
    history.push({ context, code: result.code, reason: result.reason, adapter: result.adapter, webgl2: result.webgl2 });
    return result.attempts.map(a => ({ ...a, context }));
  };
  const attempts = record('probe-worker', first);
  const actual = await renderer(preference);
  attempts.push(...record('render-worker', actual));
  if (actual.adapter) return { ...actual, attempts, history, source: 'render-worker' };
  if (actual.webgl2?.mode === 'webgl2')
    return { adapter: actual.webgl2, webgpuFailure: actual.code, attempts, history, source: 'render-worker' };
  // A blocked diagnostic worker can coexist with a usable game worker (e.g. a
  // stale worker module). Keep a verified software option behind the opt-in.
  if (first.adapter && ['worker-failed', 'timeout'].includes(actual.code))
    return { ...first, attempts, history, source: 'probe-worker' };

  const page = await findGraphics(windowGpu(), preference);
  attempts.push(...record('window', page));
  if (page.adapter) {
    // A device belongs to its realm. This core initializes wgpu and owns its
    // OffscreenCanvas, command encoders and GPUDevice inside the game worker.
    const unconfirmed = ['worker-failed', 'timeout'].includes(actual.code);
    return {
      attempts, history, source: 'render-worker', code: unconfirmed ? 'worker-unverified' : 'window-only',
      reason: unconfirmed ? '网页主线程能创建 WebGPU 设备，游戏工作线程尚未完成检测。'
        : '网页主线程能创建 WebGPU 设备，游戏工作线程无法创建设备。',
    };
  }
  const reason = actual.webgl2?.reason ? [actual.reason, actual.webgl2.reason].join('。') : actual.reason;
  return { ...actual, reason, attempts, history, source: 'render-worker' };
}

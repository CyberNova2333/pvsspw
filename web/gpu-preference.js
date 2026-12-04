import { adapterOptions, describeAdapter, exposeCompatibility, installRendererProbe, requestRendererAdapter } from './graphics.js';
const query = new URL(self.location.href).searchParams;
const mode = query.get('uiMode'),
  power = query.get('uiGpu');
if (query.get('uiGraphicsProbe') === '1') {
  installRendererProbe(self, new URL(import.meta.url).searchParams.get('yuv') === 'shift');
} else if (navigator.gpu && ['core', 'compatibility', 'fallback'].includes(mode)) {
  const software = query.get('uiPresent') === 'software';
  const request = navigator.gpu.requestAdapter.bind(navigator.gpu);
  // wgpu requests the adapter, then Rust probes it separately. If the
  // upstream shim recovered through compatibility, both must see that level.
  let compatibilityAcquired = false;
  navigator.gpu.requestAdapter = async (options) => {
    const chosen = adapterOptions(mode, power, options);
    if (compatibilityAcquired) chosen.featureLevel = 'compatibility';
    if (query.get('uiForceFallback') === '1') chosen.forceFallbackAdapter = true;
    const adapter = await requestRendererAdapter(request, chosen, software);
    if (adapter) {
      if (query.get('uiCompatCore') !== '1' && exposeCompatibility(adapter, chosen)) {
        compatibilityAcquired = true;
        self.__vitaslopWebgpuCompat = true;
      }
      self.postMessage({ type: 'pv-ui-adapter', adapter: {
        ...describeAdapter(adapter, chosen), compatibility: compatibilityAcquired,
        mode: compatibilityAcquired ? 'compatibility' : mode,
      } });
    }
    return adapter;
  };
}

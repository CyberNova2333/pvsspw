// Content-free numeric regression against the WGSL actually included in the fixed core.
// Usage: node tests/portable-shaders.mjs virgl|desktop <output.json>
// The existing loopback static server must listen on 18893. virgl uses a new empty
// context on PV_GRAPHICS_CDP (default 19893); no game library or savedata is read.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const [group, destination, ...extra] = process.argv.slice(2);
assert.ok(['virgl', 'desktop'].includes(group) && destination && !extra.length,
  'Usage: node tests/portable-shaders.mjs virgl|desktop <output.json>');
assert.equal(typeof Float16Array, 'function', 'The independent half oracle requires Float16Array (Node 26)');
const sourceRoot = new URL('../.cache/vitaslop-src/projects/', import.meta.url);
const texPath = new URL('vitaslop-platform/src/texenc.wgsl', sourceRoot);
const halfPath = new URL('vitaslop-gxp-shader/src/f16rounding/portable.wgsl', sourceRoot);
const [tex, half] = await Promise.all([readFile(texPath, 'utf8'), readFile(halfPath, 'utf8')]);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const wordsHash = words => hash(Buffer.from(words.buffer, words.byteOffset, words.byteLength));
const origin = 'http://127.0.0.1:18893';
const entries = ['convert_yuv420p2_tex', 'convert_yuv420p2', 'decode_raw', 'halve', 'decode_bc', 'decode_pvrtc', 'copy_rows'];

// Float16Array is the independent IEEE round-to-nearest-even oracle. Guest policy
// saturates finite overflow and preserves the sign of a canonical quiet NaN.
const oneF32 = new Float32Array(1), oneU32 = new Uint32Array(oneF32.buffer);
const oneF16 = new Float16Array(1), oneU16 = new Uint16Array(oneF16.buffer);
const bitsOf = value => { oneF32[0] = value; return oneU32[0]; };
const halfValue = bits => { oneU16[0] = bits; return oneF16[0]; };
function halfOracle(bits) {
  oneU32[0] = bits;
  const value = oneF32[0];
  if (Number.isNaN(value)) return ((bits >>> 16) & 0x8000) | 0x7e00;
  oneF16[0] = Number.isFinite(value) ? Math.max(-65504, Math.min(65504, value)) : value;
  return oneU16[0];
}

const halfBits = new Set();
const addBoth = bits => { halfBits.add(bits >>> 0); halfBits.add((bits | 0x80000000) >>> 0); };
for (let h = 0; h < 0x7bff; h++) {
  const a = halfValue(h), b = halfValue(h + 1);
  const middle = bitsOf((a + b) / 2);
  for (const bits of [bitsOf(a), middle - 1, middle, middle + 1]) addBoth(bits);
}
for (const bits of [
  0, 1, 0x007fffff, 0x00800000, 0x32ffffff, 0x33000000, 0x33000001,
  0x387fffff, 0x38800000, 0x477fdfff, 0x477fe000, 0x477fe001,
  0x477fefff, 0x477ff000, 0x477ff001, 0x7f7fffff, 0x7f800000,
  0x7f800001, 0x7fbfffff, 0x7fc00000, 0x7fc00001, 0x7fffffff,
]) addBoth(bits);
const halfInput = Uint32Array.from(halfBits);
const halfExpected = new Uint32Array(halfInput.length * 2);
for (let i = 0; i < halfInput.length; i++) {
  const lo = halfOracle(halfInput[i]), hi = halfOracle(halfInput[(i + 1) % halfInput.length]);
  halfExpected[i * 2] = lo;
  halfExpected[i * 2 + 1] = (lo | (hi << 16)) >>> 0;
}

const rgbInput = Uint32Array.from({ length: 65536 }, (_, i) => i);
const rgbExpected = Uint32Array.from(rgbInput, c =>
  (Math.floor((c >>> 11) * 255 / 31) |
    (Math.floor(((c >>> 5) & 63) * 255 / 63) << 8) |
    (Math.floor((c & 31) * 255 / 31) << 16) | 0xff000000) >>> 0);

const ctzValues = new Set([0, 0xffffffff]);
for (let n = 0; n < 65536; n++) ctzValues.add(n);
for (let n = 0; n < 32; n++) {
  const bit = 2 ** n;
  for (const value of [bit, 0x100000000 - bit, (bit + 2 ** 31) >>> 0]) ctzValues.add(value >>> 0);
}
const ctzInput = Uint32Array.from(ctzValues);
const ctzExpected = Uint32Array.from(ctzInput, n => {
  let zeroes = 0;
  while (zeroes < 32 && ((n >>> zeroes) & 1) === 0) zeroes++;
  return zeroes;
});

const wrapValues = [];
for (let period = 1; period <= 64; period++) {
  for (let v = 0; v <= period + 4; v++) wrapValues.push(v, period);
}
for (const period of [65, 127, 128, 129, 255, 256, 257, 4095, 4096, 8191, 8192]) {
  for (const v of [0, 1, period - 1, period, period + 1, period + 2, period + 3, period + 4]) {
    wrapValues.push(v, period);
  }
}
wrapValues.push(0, 0, 4, 0);
const wrapInput = Uint32Array.from(wrapValues);
const wrapExpected = Uint32Array.from({ length: wrapInput.length / 2 }, (_, i) =>
  wrapInput[i * 2 + 1] ? wrapInput[i * 2] % wrapInput[i * 2 + 1] : 0);

// All endpoint pairs, with selectors 0..7 repeated across all 16 texels. This
// also covers selector extraction at every byte boundary of the packed stream.
const bcInput = new Uint32Array(256 * 256 * 4);
const bcExpected = new Uint32Array(256 * 256 * 16);
let selectorBits = 0n;
for (let t = 0; t < 16; t++) selectorBits |= BigInt(t % 8) << BigInt(t * 3);
for (let a0 = 0; a0 < 256; a0++) {
  for (let a1 = 0; a1 < 256; a1++) {
    const block = a0 * 256 + a1;
    const packed = BigInt(a0 | (a1 << 8)) | (selectorBits << 16n);
    bcInput[block * 4] = Number(packed & 0xffffffffn);
    bcInput[block * 4 + 1] = Number((packed >> 32n) & 0xffffffffn);
    for (let t = 0; t < 16; t++) {
      const code = t % 8;
      let alpha;
      if (code === 0) alpha = a0;
      else if (code === 1) alpha = a1;
      else if (a0 > a1) alpha = Math.floor(((8 - code) * a0 + (code - 1) * a1) / 7);
      else if (code === 6) alpha = 0;
      else if (code === 7) alpha = 255;
      else alpha = Math.floor(((6 - code) * a0 + (code - 1) * a1) / 5);
      bcExpected[block * 16 + t] = alpha;
    }
  }
}

function testCase(name, source, input, expected, invocations, body, binding = 5) {
  // Append only bindings and calls to shipped helpers. Their implementation is
  // loaded verbatim from the core checkout; it is never copied into this test.
  const code = source + '\n' + [
    '@group(0) @binding(5) var<storage, read> pv_input: array<u32>;',
    '@group(0) @binding(6) var<storage, read_write> pv_output: array<u32>;',
    '@compute @workgroup_size(64) fn pv_numeric(@builtin(global_invocation_id) gid: vec3<u32>) {',
    '  let i = gid.x;',
    '  if (i >= ' + invocations + 'u) { return; }',
    body,
    '}',
  ].join('\n');
  return { name, code, input: Array.from(input), expected: Array.from(expected),
    invocations, binding, inputSha256: wordsHash(input), expectedSha256: wordsHash(expected) };
}
const cases = [
  testCase('f16-rounding-and-packing', half, halfInput, halfExpected, halfInput.length, [
    '  var next = i + 1u;',
    '  if (next >= ' + halfInput.length + 'u) { next = 0u; }',
    '  let lo = bitcast<f32>(pv_input[i]);',
    '  let hi = bitcast<f32>(pv_input[next]);',
    '  pv_output[i * 2u] = gxp_f16b(lo);',
    '  pv_output[i * 2u + 1u] = gxp_hpk(lo, hi);',
  ].join('\n')),
  testCase('rgb565-all-65536-colours', tex, rgbInput, rgbExpected, rgbInput.length,
    '  pv_output[i] = pack_rgba(vec4<u32>(rgb565(pv_input[i]), 255u));'),
  testCase('trailing-zero-count', tex, ctzInput, ctzExpected, ctzInput.length,
    '  pv_output[i] = trailing_zero_count(pv_input[i]);'),
  testCase('pvrtc-wrap-boundaries', tex, wrapInput, wrapExpected, wrapExpected.length,
    '  pv_output[i] = wrap_pvrtc(pv_input[i * 2u], pv_input[i * 2u + 1u]);'),
  testCase('bc3-all-endpoints-and-selectors', tex, bcInput, bcExpected, 65536, [
    '  for (var t = 0u; t < 16u; t += 1u) {',
    '    pv_output[i * 16u + t] = bc3_alpha(i * 4u, t);',
    '  }',
  ].join('\n'), 1),
];

async function runGpu({ tex, entries, cases }) {
  const output = { passed: false, compiledEntries: [], cases: [], validationErrors: [] };
  let device;
  try {
    const adapter = await navigator.gpu.requestAdapter({ featureLevel: 'compatibility', powerPreference: 'high-performance' });
    if (!adapter) throw Error('No compatibility WebGPU adapter');
    const info = adapter.info;
    output.adapter = { vendor: info.vendor, architecture: info.architecture, device: info.device,
      description: info.description, isFallbackAdapter: info.isFallbackAdapter };
    output.features = Array.from(adapter.features).sort();
    if (info.isFallbackAdapter || /swiftshader|llvmpipe|software/i.test(info.description)) {
      throw Error('This regression requires a hardware adapter');
    }
    device = await adapter.requestDevice();
    device.addEventListener('uncapturederror', event => output.validationErrors.push(event.error.message));
    device.pushErrorScope('validation');
    const module = device.createShaderModule({ label: 'shipped texenc', code: tex });
    const messages = (await module.getCompilationInfo()).messages.filter(m => m.type === 'error');
    if (messages.length) throw Error(messages.map(m => m.message).join('\n'));
    for (const entryPoint of entries) {
      await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint } });
      output.compiledEntries.push(entryPoint);
    }
    for (const item of cases) {
      const source = device.createBuffer({ size: item.input.length * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      const target = device.createBuffer({ size: item.expected.length * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const readback = device.createBuffer({ size: item.expected.length * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      try {
        device.queue.writeBuffer(source, 0, new Uint32Array(item.input));
        const shader = device.createShaderModule({ label: item.name, code: item.code });
        const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: shader, entryPoint: 'pv_numeric' } });
        const bindings = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
          { binding: item.binding, resource: { buffer: source } },
          { binding: 6, resource: { buffer: target } },
        ] });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bindings);
        pass.dispatchWorkgroups(Math.ceil(item.invocations / 64));
        pass.end();
        encoder.copyBufferToBuffer(target, 0, readback, 0, item.expected.length * 4);
        device.queue.submit([encoder.finish()]);
        // Readback is confined to this test; the production rendering path is unchanged.
        await readback.mapAsync(GPUMapMode.READ);
        const actual = new Uint32Array(readback.getMappedRange().slice(0));
        const mismatches = [];
        let mismatchCount = 0;
        for (let i = 0; i < actual.length; i++) {
          if (actual[i] !== item.expected[i]) {
            mismatchCount++;
            if (mismatches.length < 12) mismatches.push({ index: i, actual: actual[i], expected: item.expected[i] });
          }
        }
        const actualSha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', actual.buffer)),
          value => value.toString(16).padStart(2, '0')).join('');
        output.cases.push({ name: item.name, invocations: item.invocations, comparedWords: actual.length,
          inputSha256: item.inputSha256, expectedSha256: item.expectedSha256, actualSha256,
          mismatchCount, mismatches });
        readback.unmap();
      } finally { source.destroy(); target.destroy(); readback.destroy(); }
    }
    await device.queue.onSubmittedWorkDone();
    const validation = await device.popErrorScope();
    if (validation) output.validationErrors.push(validation.message);
    output.passed = output.validationErrors.length === 0 && output.cases.every(c =>
      c.mismatchCount === 0 && c.actualSha256 === c.expectedSha256);
  } catch (error) { output.error = String(error.stack ?? error); }
  finally { device?.destroy(); }
  return output;
}

let browser, context;
let report = {
  schemaVersion: 1, group, timestamp: new Date().toISOString(), node: process.version,
  source: { texenc: { path: texPath.pathname, sha256: hash(tex) }, portable: { path: halfPath.pathname, sha256: hash(half) } },
  reference: 'Node Float16Array plus guest finite saturation and signed canonical NaN; independent CPU integer division and bit counting',
  scope: 'Content-free numeric correctness only; no game assets, no frame-rate or performance claim',
  passed: false,
};
try {
  if (group === 'virgl') {
    const endpoint = new URL(process.env.PV_GRAPHICS_CDP ?? 'http://127.0.0.1:19893');
    assert.equal(endpoint.protocol, 'http:');
    assert.equal(endpoint.hostname, '127.0.0.1');
    browser = await chromium.connectOverCDP(endpoint.origin, { noDefaults: true });
  } else {
    browser = await chromium.launch({ channel: 'msedge', headless: true,
      args: ['--use-gl=angle', '--use-angle=gl', '--use-webgpu-adapter=opengles'],
      ignoreDefaultArgs: ['--enable-unsafe-swiftshader'] });
  }
  const system = await browser.newBrowserCDPSession();
  try {
    const { gpu } = await system.send('SystemInfo.getInfo');
    const attributes = gpu.auxAttributes ?? {};
    report.gpu = { devices: gpu.devices, glRenderer: attributes.glRenderer,
      glVendor: attributes.glVendor, glVersion: attributes.glVersion };
    assert.match(report.gpu.glRenderer ?? '', group === 'virgl' ? /virgl/i : /nvidia/i,
      'The browser GPU must match the selected hardware fixture');
  } finally { await system.detach(); }
  context = await browser.newContext();
  const page = await context.newPage();
  // Open a text resource in the empty context rather than executing the workbench.
  await page.goto(origin + '/ui/graphics.js', { waitUntil: 'domcontentloaded' });
  report.browser = browser.version();
  const result = await page.evaluate(async ({ body, data }) => {
    const url = URL.createObjectURL(new Blob([
      'onmessage = async ({data}) => { try { postMessage(await (' + body +
      ')(data)); } catch(error) { postMessage({passed:false,error:String(error)}); } };',
    ], { type: 'text/javascript' }));
    const worker = new Worker(url);
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error('GPU numeric worker timed out')), 180000);
        worker.onmessage = event => resolve(event.data);
        worker.onerror = event => reject(Error(event.message));
        worker.postMessage(data);
      });
    } finally { clearTimeout(timer); worker.terminate(); URL.revokeObjectURL(url); }
  }, { body: runGpu.toString(), data: { tex, entries, cases } });
  report = { ...report, ...result };
} catch (error) { report.error = String(error.stack ?? error); }
finally {
  await context?.close();
  if (group === 'desktop') await browser?.close();
}
const output = resolve(destination);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
await new Promise(resolve => process.stdout.write(JSON.stringify({
  group, passed: report.passed, compiledEntries: report.compiledEntries?.length,
  cases: report.cases?.map(({ name, comparedWords, mismatchCount }) => ({ name, comparedWords, mismatchCount })),
  error: report.error, output,
}) + '\n', resolve));
// The VM owns its browser: exiting disconnects this CDP client without closing it.
process.exit(report.passed ? 0 : 1);

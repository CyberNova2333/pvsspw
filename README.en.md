<p align="center">
  <img src="web/brand.svg" alt="PVSSPW" width="88" height="88" />
</p>

<h1 align="center">PVSSPW · WebAssembly PS Vita Emulator Workbench &amp; Benchmark Suite</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPLv3-blue.svg" alt="License: AGPL-3.0" /></a>
  <img src="https://img.shields.io/badge/Runtime-WebAssembly%20%2F%20WebGPU-0ea5e9.svg" alt="Runtime: WebAssembly / WebGPU" />
  <img src="https://img.shields.io/badge/Post%20FX-FSR%201%20%7C%20GameSR-6366f1.svg" alt="Post FX: FSR 1 | GameSR" />
  <a href="https://docs.cbnv.me/pvsspw/en/"><img src="https://img.shields.io/badge/Docs-docs.cbnv.me-0ea5e9.svg" alt="Docs" /></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> | <strong>English</strong>
</p>

<p align="center">
  <a href="https://docs.cbnv.me/pvsspw/en/docs/">Online Docs</a> · <a href="https://pvsspw.cbnv.me/">Use Online</a> · <a href="docs-site/en/api-reference/index.md">API &amp; Probes</a> · <a href="repo-docs/README.md">Source Guide (ZH)</a> · <a href="results/COMPARISON.md">Comparison Report (ZH)</a> · <a href="ASSETS_LICENSES.md">Assets &amp; Licenses (ZH)</a>
</p>

**PVSSPW** (**P**layStation **V**ita **S**imulator **S**uitable for **P**laying on the **W**eb) is an experimental browser PlayStation Vita workbench and benchmark suite pairing a patched **Vitaslop** WebGPU/Wasm core with a PPSSPW-style UI shell, reproducible **Vita3K Web** baselines, and zero-copy **FrameFlow** (`GameSR` 2× super-resolution; `GameFI` interpolation is suspended) + **FSR 1** post-processing. All device/core findings for the *Madoka Magica: The Battle Pentagram* (`PCSG00214`) baseline are archived in [`results/COMPARISON.md`](results/COMPARISON.md).

> **Distribution status (2026-12-20)**: GameFI interpolation is suspended from distribution; its weights and switch have been removed and pinned off. GameSR 2× upscaling remains available.

The online player prefers WebGPU. If the game worker cannot create a WebGPU device, it draws and reads a pixel on an offscreen WebGL2 canvas before offering WebGL2 playback. Software rendering requires confirmation. FSR 1 and GameSR require WebGPU. Headless desktop Edge on an RTX 5070 Ti Laptop reached the first playable battle and showed the character jumping and landing with both WebGL2 and compatibility WebGPU. This build supports the native save picker. On both hardware backends, the Japanese game loaded the newly unlocked “いつかの１ヶ月間” from the title screen in a new tab after the first battle. Physical Android testing is pending. [Save and reload results](results/COMPARISON.md#首战后存档与关页读回)

## Update (2026-12-04)

This update adds the locally verified changes below to the published player. The public player's `demo-info.json` identifies the deployed version.

- **Verifiable builds and saves.** The default Vitaslop build uses 12 patches. A build receipt binds the upstream source tree, patches, and both Wasm/JS bundles; public packaging rejects stale or mixed outputs. The game waits for browser persistence before reporting a completed save, keeps failed writes retryable, pins save operations to their selected profile, and uses an OPFS file lock for cross-tab exclusion. [Build contract (ZH)](repo-docs/modules/core-patching-and-smp.md) · [Save lifecycle (ZH)](repo-docs/modules/benchmark-and-workbench.md)
- **Real game-pipeline checks.** The game worker compiles texture conversion and a render pipeline using the core's actual GXP half-register code. A failure can select pixel-verified hardware WebGL2. Linux desktop RTX and virgl VM trials verified changing opening frames, slot 4 chapter loads, and zero GPU errors after the integer-shader compatibility fix. Numerical tests checked 1,690,171 output values per environment with zero mismatches. [Graphics implementation and limits (ZH)](repo-docs/modules/graphics-and-startup.md)
- **Renderer-first detection.** A successful renderer skips the auxiliary GPU probe. With an intentionally unresponsive auxiliary worker, mean detection time changed from 18,112.3 to 105.6 ms for WebGPU and from 18,171.3 to 99.2 ms for WebGL2. A slowly loaded player resumes detection automatically and continues the still-current play deep link. [Startup evidence (ZH)](results/COMPARISON.md#启动检测与播放器延迟就绪)

These timings cover graphics detection only. Ordinary startup has one sample per version and backend, so no general speedup is claimed. The timings do not measure page navigation, game first frame, or sustained FPS. Seven deep-link cases use browser stubs without GPU work or game data and are reported separately. Physical Android devices and sustained battle FPS for this update remain untested.

## Capability Scope & Explicit Non-Goals

- **What it delivers**:
  - Builds patched single- and multi-threaded Vitaslop Wasm runtimes (resolving ARM jump-table & thread wakeup bugs, `libsas` firmware overlay packaging, and adaptive SMP thread-pool sizing benchmarked per title/device);
  - Provides a local workbench UI with ZIP/VPK library imports, HTTP Range 206 resumable downloads, rePatch/DLC toggles, confirmed save ZIP export/restore, keyboard/gamepad mapping, **FSR 1** scaling, and shared-`GPUDevice` zero-copy **FrameFlow** **`GameSR 2×`** enhancement (`web/frameflow-worker.js`); **`GameFI`** interpolation is suspended and pinned off;
  - Automates cold-start, first-frame, 600-second battle FPS, and GPU pixel-diff checks in headless Edge/Chromium and Android Firefox/Chromium.
- **What it explicitly does NOT do**:
  - **Zero bundled games, Vita firmware dumps, or PSN keys**: Test ZIPs and firmware extracts stay strictly local and gitignored;
  - **Zero cloud accounts or telemetry servers**: All library entries, saves, mappings, and benchmark JSON exports stay local inside browser storage / exported files;
  - **Hardware WebGPU gating & no unverified mobile extrapolation**: Neural `GameSR` disables automatically in software rendering mode, and desktop/AVD measurements are reported separately from physical phone testing.

## Architecture Overview

```mermaid
flowchart LR
    U["Browser / Test Runner<br/>Local ZIP · VPK · Manifest"] --> W["Vitaslop / Vita3K Worker<br/>Single-thread or Adaptive SMP"]
    W --> FX["Shared-GPUDevice Zero-Copy Ring<br/>GameSR 2x / FSR 1"]
    FX --> C["OffscreenCanvas &amp; Workbench UI<br/>Touch · Mapping · Save Round-trip"]
    W --> P["Benchmark Probes<br/>results/COMPARISON.md"]
```

## Quick Start & Verification

Requires Python 3.11+ and Node.js 22+ (plus Rust `1.98.0` / `wasm-bindgen-cli 0.2.126` when rebuilding Vitaslop Wasm):

```sh
# 1. Restore locked baseline player snapshots (93 files from bench/runtime/players.tar.gz) & install test deps
python3 scripts/prepare.py players
npm ci

# 2. Run pure-JS unit tests (thread policy, graphics fallback, telemetry probes)
node --test tests/*.test.mjs

# 3. Serve the patched Vitaslop workbench (with COOP/COEP headers) on 127.0.0.1:18747
python3 scripts/serve.py vitaslop --fixed

# 4. Run headless Edge workbench checks (Intel Xe-LPG Vulkan)
VK_DRIVER_FILES=/usr/share/vulkan/icd.d/intel_icd.json node tests/workbench.mjs --intel
```

Full setup instructions for game/firmware input hashing, Vitaslop Wasm patching (`scripts/build_vitaslop.py`), Android WebDriver/CDP benchmarks, and the 600-second *Battle Pentagram* reproduction workflow are documented in [`README.md`](README.md).

## License & Upstream Acknowledgments

**Separate documentation licensing:** Original documentation content included in the official documentation site for which CyberNova holds the necessary rights is additionally licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), for publication through the [central documentation site](https://docs.cbnv.me/pvsspw/). This non-exclusive grant does not extend to software code, third-party materials, or separately licensed assets and does not revoke or restrict any existing license. See [ASSETS_LICENSES.md](ASSETS_LICENSES.md) and [CONTRIBUTING.md](CONTRIBUTING.md) for scope and contribution requirements.

- First-party shell UI, FrameFlow worker integration, scripts, tests, and documentation are licensed under [GNU AGPLv3](LICENSE) (`AGPL-3.0-only`).
- Upstream **Vitaslop** remains under the **MIT License** ([`web/vitaslop-license.txt`](web/vitaslop-license.txt), [`bench/runtime/vitaslop-LICENSE.txt`](bench/runtime/vitaslop-LICENSE.txt)); the **Vita3K Web** comparison snapshot remains under **GPL-2.0-or-later** ([`bench/runtime/vita3k-LICENSE.txt`](bench/runtime/vita3k-LICENSE.txt)).
- Vendored runtime notices, derived PPSSPW shell files, FrameFlow (`GameSR`) runtime & models (GameFI weights removed while suspended), Lucide (`ISC`), and IBM Plex Sans (`SIL OFL 1.1`) attributions are recorded in [`web/vendor/NOTICE.txt`](web/vendor/NOTICE.txt) and [`ASSETS_LICENSES.md`](ASSETS_LICENSES.md).
- **Additional Terms & Asset Rules**: First-party portions are governed under GNU AGPLv3 Section 7 by [`LICENSE-ADDITIONAL_TERMS-zh-CN.md`](LICENSE-ADDITIONAL_TERMS-zh-CN.md) (v1.6.7-r4, authoritative Chinese text; English reference in [`LICENSE-ADDITIONAL_TERMS-en.md`](LICENSE-ADDITIONAL_TERMS-en.md)) and [`IMPLEMENTATION-GUIDE.zh-en.md`](IMPLEMENTATION-GUIDE.zh-en.md). Third-party materials without express consent remain governed solely by their original licenses.

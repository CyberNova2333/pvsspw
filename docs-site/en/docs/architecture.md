# Architecture & Interactive Diagram

PVSSPW cleanly separates four runtime and tooling boundaries:

<DiagramFrame
  src="/diagrams/pvsspw-architecture.html"
  title="PVSSPW Browser Workbench, Patched Core & Shared-GPUDevice Post-FX Architecture"
  aspect="940 / 345"
  new-tab-label="Open Fullscreen ↗"
/>

## Four-Layer Responsibility Split

1. **Workbench Shell (`web/`)**: Combines `pvsspw-library` Web Locks with OPFS file-handle exclusion, pins save operations to their target profile, and reports completed saves after persistence. `platform.js` checks JSPI/OPFS; `graphics.js` verifies texture and draw pipelines in the actual game worker. A successful renderer skips auxiliary GPU probes. `shell.js` resumes a slowly loaded player and only the still-current play deep link. Adaptive SMP, Worker interception and shared-device FrameFlow remain in `thread-policy.js`, `engine.js` and `frameflow-worker.js`.
2. **Patched Upstream Core (`patches/`)**: Builds 12 ordered patches over pinned MIT Vitaslop: the original firmware/playback/battle/FSR 1 stack, compatibility depth, WebGL2, render-target views, save dialogs, committed saves, explicit save profiles, YUV shifts and portable integer shaders. Historical `--battle` retains the first four. A build receipt binds the source tree, patch hashes, both Wasm/JS bundles and actual probe WGSL; `build_public.py` rejects mismatches and keeps test previews distinct from publication.
3. **Loopback Server & Runners (`scripts/`, `bench/`)**: Enforces COOP/COEP headers, hash-verified sample prep, same-origin launcher validation, and non-intrusive GPU submit / pixel-diff probes.
4. **Tests & Verified Reports (`tests/`, `results/`)**: Fast pure-JS unit tests (`node --test tests/*.test.mjs`) alongside SHA-256-locked benchmark reports (`scripts/report.py`).

Continue to [End-to-End Walkthrough](/en/docs/walkthrough), [Code Map](/en/docs/code-map), or [Engineering Decisions](/en/docs/decisions).

## Validation Scope for the 2026-12-04 Update

Linux desktop RTX and virgl VM trials verify changing opening frames, a slot 4 chapter load and zero GPU errors; an old draw-probe shader provides the hardware WebGL2 negative control without changing the game core. Numerical GPU tests compare 1,690,171 outputs per environment. Controlled startup tests cover a silent auxiliary worker and slow player loading. Seven additional deep-link cases use browser stubs without GPU work, Wasm or game data; they validate control flow separately.

These records do not establish physical Android compatibility or sustained FPS. Startup timings cover detection, not complete navigation or the game's first frame. The deployed version is identified by the public player's `demo-info.json`. [Graphics and startup evidence (ZH)](/docs/performance#游戏图形探测与启动恢复)

# Vitaslop Patch Stack, Adaptive SMP & Workbench Contracts

## Default 12-Patch Stack (`scripts/build_vitaslop.py`)

`apply_stack()` validates complete source-tree prefixes in an isolated `GIT_INDEX_FILE`. The default player and public build apply 12 patches; historical `--battle` keeps the first four:

1. `vitaslop-firmware.patch`: Relocation & decoder fixes plus initial `libkernel` and `texenc` helpers.
2. `vitaslop-playback.patch`: Input key polling (`InputState`), `avplayer` / `iofilemgr` pacing, and overridable knobs.
3. `vitaslop-battle.patch`: ARM jump-table decoding (`lower.rs`) and fiber/kernel-thread wakeup handling (`state_threads.rs`).
4. `vitaslop-fsr1.patch`: Two-pass WGSL `Fsr1` (`fsr1-easu` -> `fsr1-rcas`) over the display texture.
5. `vitaslop-compat-depth.patch`: Depth sampling supported by compatibility devices.
6. `vitaslop-webgl2.patch`: Core WebGL2 backend and presentation accounting.
7. `vitaslop-rtt-window-views.patch`: Compatible views for render-target region copies.
8. `vitaslop-save-dialog.patch`: Game-provided save/load slots and confirmation results.
9. `vitaslop-save-commit.patch`: Wait for persistence before reporting success; keep failed writes retryable.
10. `vitaslop-save-profiles.patch`: Explicit target profiles for save operations.
11. `vitaslop-yuv-chroma-shift.patch`: Integer shifts for YUV chroma dimensions.
12. `vitaslop-portable-integer-shaders.patch`: Portable half-register and texture-decoder integer operations.

`run_core_build()` records the pinned source tree and patch hashes, clears stale receipts, builds both core variants, and writes the receipt only after successful output validation. `validate_build_receipt()` rejects changes to inputs or generated Wasm/JS/WGSL. Public packaging verifies the receipt before and after assembly, including `probe-gxp-f16.wgsl` in the publication manifest. `--preview-source` validates an existing build and marks it `testBuild`; it cannot relabel old Wasm with new patches. The public build contains no games or firmware overlay.

The game worker compiles the corresponding texture and draw probes before accepting WebGPU. A successful renderer avoids auxiliary checks; a failed pipeline keeps its failure reason and may select verified hardware WebGL2. [Architecture and validation scope](/en/docs/architecture)

## Adaptive SMP Selection (`web/thread-policy.js`)

`chooseThreadPolicy()` locks the guest thread count once before booting the scheduler:
1. `VITASLOP_SMP === '0'` -> `{ mode: 'single' }`.
2. Valid `VITASLOP_SMP_WORKERS` (`1..8`) -> `{ mode: 'manual', workers }`.
3. Measured hardware override (`PCSG00214` + `Linux x86_64` + `Edg/157.` + `24`-core/`32 GiB` + Intel `xe-lpg` `core`, non-software) -> `{ mode: 'game', workers: 3 }`.
4. Otherwise runs 1.2s bounded micro-benchmarks up to `guestWorkerLimit(cores, memoryGiB)` (reserving 2 host cores, clamped `2..6`) and selects `selectWorkerCount()` (smallest pool `>= 90%` of peak throughput), falling back to `budget` on timeout.

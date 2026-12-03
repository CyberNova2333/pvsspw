# Setup, Rebuilding & Loopback Server

Requires Python 3.11+ (plus Node.js 22+ and `npm ci` for Playwright automation).

## 1. Restore Baseline Snapshots & Extract Verified Inputs

```sh
# Extract & SHA-256 verify 93 baseline files from bench/runtime/players.tar.gz
python3 scripts/prepare.py players

# Verify local source archive hash and extract minimal PCSG00214.zip + firmware.zip
python3 scripts/prepare.py inputs --archive /path/to/TheBattlePentagram_JPN.zip
```

## 2. Rebuild Patched Single & Multi-Threaded Vitaslop Wasm

```sh
rustup toolchain install 1.98.0 --target wasm32-unknown-unknown --component rust-src
cargo +1.98.0 install --locked wasm-bindgen-cli --version 0.2.126
python3 scripts/build_vitaslop.py
```

`build_vitaslop.py` verifies a clean git prefix stack via `apply_stack()` before compiling `pkg/` + `pkg-threads/` and generating the standalone `vitaslop-sas.zip` (`libsas.suprx` SHA-256 verified) overlay.

## 3. Isolated Loopback Preview & Mobile Access

- Vitaslop listens on `127.0.0.1:18741` (or `--fixed --port 18747`); Vita3K Web uses `127.0.0.1:18742` so OPFS saves remain origin-isolated.
- Android testing forwards loopback ports over `adb reverse`, whereas LAN iPhone Safari testing requires HTTPS reverse proxies preserving COOP/COEP headers for secure-context OPFS sync handles.

## 4. Public static GitHub Pages player

With the same pinned Rust / wasm-bindgen toolchain installed, build from a clean commit:

```sh
python3 scripts/build_public.py --out /path/to/new-site
npm ci --ignore-scripts
node tests/public-pages.mjs /path/to/new-site
```

The public build restores hash-locked baseline runtime assets and fetches the pinned upstream commit into a fresh temporary checkout, applies seven source patches (firmware, playback, battle, FSR 1, compatibility depth sampling, WebGL2 and render-target window views) and compiles both Wasm variants. It never invokes local sample extraction or firmware overlay generation. No game, firmware, sample manifest or loopback control endpoint is published. Users supply their own lawfully obtained content and required firmware.

The public shell retains the real game worker, WebGPU and WebGL2 renderers, and OPFS storage. Software presentation readback is separated from hardware zero-copy presentation; playback telemetry has no benchmark controller. The same-origin isolation worker enables isolation on hosts without native headers, with at most three reload attempts. An unsupported browser is reported by the original capability checks; HTML CSP is not a replacement for all server headers.

The manual main-only player-pages.yml workflow builds and verifies the empty library, isolated iframe, both actual Wasm modules, artifact digests and absent local test endpoints before deployment. These checks are not commercial game or physical GPU compatibility/performance tests. The public player uses https://pvsspw.cbnv.me/ and central documentation uses https://docs.cbnv.me/pvsspw/. The old `/docs/` and `/en/` entry points preserve the query and fragment when forwarding to central documentation.

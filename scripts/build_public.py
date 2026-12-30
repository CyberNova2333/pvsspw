#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Build a static public player, without private game/firmware inputs."""
import argparse
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import tempfile
from build_vitaslop import (ROOT, CACHE, UPSTREAM, DEFAULT_PATCHES as PUBLIC_PATCHES,
                            GXP_PROBE_SOURCE, apply_stack, run_core_build, validate_build_receipt)
from prepare import players, sha

UPSTREAM_URL = "https://github.com/cretz/vitaslop.git"
DOMAIN = "pvsspw.cbnv.me"
ALLOWED = {".js", ".css", ".html", ".svg", ".png", ".webp", ".woff2", ".txt", ".json", ".bin", ".wasm", ".wgsl", ".webmanifest", ".md"}
DENIED = re.compile(r"(?:^|/)(?:\.git|\.env[^/]*|__input|__bench|__local|resources|inputs|os0|vs0|sa0|ux0|node_modules)(?:/|$)|\.(?:zip|suprx|vpk|self|psv|iso|cso|chd|pem|key|map|tar|gz)$", re.I)
PKG = re.compile(r"pkg(?:-threads)?/(?:build-stamp\.txt|vitaslop_web(?:_bg)?\.(?:js|wasm)|snippets/[A-Za-z0-9_-]+/inline[0-9]+\.js)\Z")
NOTICE = ("LICENSE", "LICENSE-ADDITIONAL_TERMS-zh-CN.md", "LICENSE-ADDITIONAL_TERMS-en.md", "ASSETS_LICENSES.md")

def require(ok, message):
    if not ok:
        raise ValueError(message)

def git(directory, *args):
    return subprocess.check_output(["git", "-C", str(directory), *args], text=True).strip()

def safe_name(name):
    require(isinstance(name, str) and len(name) <= 512 and not name.startswith("/") and "\\" not in name
            and all(x and x not in (".", "..") for x in name.split("/")) and not DENIED.search(name), "unsafe static file: " + str(name))
    p = PurePosixPath(name)
    require(p.suffix.lower() in ALLOWED or p.name in {"LICENSE", "LICENSE.TXT", "CNAME", ".nojekyll"}, "non-static output: " + name)
    return p

def copy(source, site, name):
    safe_name(name)
    require(source.is_file() and not source.is_symlink(), "not a regular file: " + name)
    require(source.stat().st_size <= 100*1024**2, "file exceeds static host limit: " + name)
    dst = site/name
    require(not dst.exists(), "duplicate output: " + name)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, dst)

def replace_once(data, old, new):
    require(data.count(old) == 1, "source adapter contract changed: " + old[:90])
    return data.replace(old, new, 1)

def documentation_redirects(site):
    # 只兼容已知旧文档入口；目标固定，查询与锚点不能改变目标来源或路径。
    entries = (
        ("docs", "https://docs.cbnv.me/pvsspw/docs/", "zh-CN", "文档已迁移", "打开中央文档"),
        ("en", "https://docs.cbnv.me/pvsspw/en/", "en", "Documentation moved", "Open central documentation"),
    )
    for folder, target, language, title, label in entries:
        page = site/folder
        page.mkdir()
        (page/"index.html").write_text(f"""<!doctype html>
<html lang="{language}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PVSSPW · {title}</title><link rel="canonical" href="{target}">
<meta name="referrer" content="no-referrer">
<script src="/ui/public/anti-claude.js" data-anti-claude="1"></script>
<noscript><meta http-equiv="refresh" content="0; url={target}"></noscript></head>
<body><p>{title}</p><p><a id="documentation" href="{target}">{label}</a></p>
<script>
const target = new URL({json.dumps(target)});
target.search = location.search;
target.hash = location.hash;
document.getElementById("documentation").href = target.href;
location.replace(target.href);
</script></body></html>
""", encoding="utf-8")

def build_source(source):
    require(not source.exists(), "fresh upstream checkout required")
    source.mkdir()
    subprocess.run(["git", "init", "-q", str(source)], check=True)
    subprocess.run(["git", "-C", str(source), "fetch", "--depth=1", UPSTREAM_URL, UPSTREAM["deploymentCommit"]], check=True)
    subprocess.run(["git", "-C", str(source), "checkout", "--detach", "FETCH_HEAD"], check=True)
    require(git(source, "rev-parse", "HEAD") == UPSTREAM["deploymentCommit"], "upstream revision mismatch")
    require(not git(source, "status", "--porcelain"), "upstream is not clean")
    apply_stack(["git", "-C", str(source)], PUBLIC_PATCHES)
    lock = source/"projects/Cargo.lock"
    lock_digest = sha(lock)
    env = dict(os.environ)
    for name in ("PROFILE_SYMBOLS", "RUSTFLAGS", "RUSTC_BOOTSTRAP", "CARGO_TARGET_DIR", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER"):
        env.pop(name, None)
    env["RUSTUP_TOOLCHAIN"] = "1.98.0"
    for key, tool in (("RUSTC", "rustc"), ("RUSTDOC", "rustdoc")):
        env[key] = subprocess.check_output(["rustup", "which", "--toolchain", "1.98.0", tool], text=True).strip()
    env["PATH"] = str(Path(env["RUSTC"]).parent) + os.pathsep + env["PATH"]
    require(subprocess.check_output(["wasm-bindgen", "--version"], env=env, text=True).strip() == "wasm-bindgen 0.2.126", "wrong wasm-bindgen toolchain")
    run_core_build(source, PUBLIC_PATCHES, env=env)
    require(sha(lock) == lock_digest, "Cargo.lock changed during build")

def assemble(source, out, *, test_build):
    require(git(source, "rev-parse", "HEAD") == UPSTREAM["deploymentCommit"], "wrong upstream checkout")
    receipt = validate_build_receipt(source, PUBLIC_PATCHES)
    require(not out.exists() and not out.is_symlink(), "output must not exist")
    revision = "+".join([UPSTREAM["deploymentCommit"], *(sha(x) for x in PUBLIC_PATCHES)])
    web = source/"projects/vitaslop-web/web"
    commit = git(ROOT, "rev-parse", "HEAD")
    require(re.fullmatch("[a-f0-9]{40}", commit), "invalid source revision")
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".pv-public-", dir=out.parent) as td:
        site = Path(td)/"site"
        site.mkdir()
        packaged_core = {}
        baseline = CACHE/"players/vitaslop"
        for name, expected in UPSTREAM["files"].items():
            if name.startswith(("pkg/", "pkg-threads/")) or name in ("index.html", "worker.js", "coi.js", "app.js"):
                continue
            src = baseline/name
            require(sha(src) == expected, "baseline digest mismatch: " + name)
            copy(web/name if name == "gamedata.js" else src, site, name)
        for folder in ("pkg", "pkg-threads"):
            require((web/folder/"vitaslop_web_bg.wasm").is_file(), "missing compiled core: " + folder)
            for src in sorted((web/folder).rglob("*")):
                if src.is_dir():
                    continue
                name = src.relative_to(web).as_posix()
                if src.suffix == ".ts":
                    continue
                require(PKG.fullmatch(name), "unexpected core build output: " + name)
                copy(src, site, name)
                packaged_core[name] = src.relative_to(source).as_posix()
        # Only committed product UI files, not arbitrary directory contents.
        for name in git(ROOT, "ls-files", "web").splitlines():
            rel = name.removeprefix("web/")
            if rel in ("index.html", "engine.html", "public/coi.js"):
                continue
            copy(ROOT/name, site, "ui/"+rel)
        # New static helper files must also be included in local pre-commit previews.
        for name in ("public/anti-claude.js", "public/bootstrap.js", "public/playback.js", "save-dialog.js", "library-lock.js", "library-lock-worker.js"):
            target = "ui/"+name
            if not (site/target).is_file():
                require(test_build, "untracked public module")
                copy(ROOT/"web"/name, site, target)
        copy(ROOT/"web/public/coi.js", site, "coi.js")
        # Product adaptations previously injected by the development server.
        player = (baseline/"player.js").read_text()
        player = replace_once(player, 'from "./audio.js"', 'from "./workbench-audio.js"')
        player = replace_once(player, 'from "./touchpad.js"', 'from "/ui/touch-directions.js"')
        (site/"workbench-player.js").write_text(player)
        audio = replace_once((baseline/"audio.js").read_text(), "await context.resume().catch", "void context.resume().catch")
        (site/"workbench-audio.js").write_text(audio)
        # Retain only software presentation readback, not benchmark screenshot capture.
        capture = (ROOT/"bench/capture-game.js").read_text()
        capture = replace_once(capture, "(softwarePresent || readbackQuery.has('captureGame'))", "softwarePresent")
        start = capture.index("      const surface = new OffscreenCanvas")
        end = capture.index("    } catch (error)", start)
        capture = capture[:start] + capture[end:]
        (site/"ui/public/software-present.js").write_text(capture)
        copy(ROOT/"bench/worker-probe.js", site, "ui/public/presentation-observer.js")
        worker = (web/"worker.js").read_text()
        copy(source/GXP_PROBE_SOURCE, site, "probe-gxp-f16.wgsl")
        packaged_core["probe-gxp-f16.wgsl"] = GXP_PROBE_SOURCE
        (site/"worker.js").write_text('import "/ui/gpu-preference.js?yuv=shift";\nimport "/ui/frameflow-worker.js";\nimport "/ui/public/software-present.js";\nimport "/ui/public/presentation-observer.js";\n'+worker)
        engine = (ROOT/"web/engine.html").read_text()
        engine = replace_once(engine, '<script src="/__bench/probe.js"></script>', '')
        engine = replace_once(engine, '<html lang="zh-CN">', '<html lang="zh-CN" data-public-static data-webgl2>')
        (site/"engine.html").write_text(engine)
        html = (ROOT/"web/index.html").read_text()
        html = replace_once(html, '<html lang="zh-CN">', '<html lang="zh-CN" data-public-static>')
        html = replace_once(html, '<script type="module" src="/ui/shell.js"></script>', '<script type="module" src="/ui/public/bootstrap.js"></script>')
        html = replace_once(html, 'src="/engine.html"', 'src="about:blank"')
        policy = """<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https: blob:; worker-src 'self' blob:; frame-src 'self' about:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer">"""
        html = replace_once(html, "<head>", "<head>"+policy)
        html=replace_once(html, '本地工作台沿用 PPSSPW', '公开体验站沿用 PPSSPW')
        html=replace_once(html, '<div class="about-links">', '<div class="about-links"><a href="https://docs.cbnv.me/pvsspw/" target="_blank" rel="noopener">项目文档</a><a href="/licenses/LICENSE.txt" target="_blank" rel="noopener">PVSSPW 许可</a><a href="/licenses/LICENSE-ADDITIONAL_TERMS-zh-CN.md.txt" target="_blank" rel="noopener">项目附加条款</a><a href="/licenses/ASSETS_LICENSES.md.txt" target="_blank" rel="noopener">完整资产清单</a><a href="https://github.com/CyberNova2333/pvsspw/tree/'+commit+'" target="_blank" rel="noopener">对应源码</a>')
        (site/"index.html").write_text(html)
        documentation_redirects(site)
        for name in NOTICE:
            copy(ROOT/name, site, "licenses/"+name+".txt")
        copy(ROOT/"web/vitaslop-license.txt", site, "licenses/vitaslop-license.txt")
        info = {"schema":1, "mode":"native", "sourceCommit":None if test_build else commit, "testBuild":test_build,
                "coreRevision":revision, "sourceRepository":"https://github.com/CyberNova2333/pvsspw",
                "upstream":UPSTREAM_URL, "firmwareBundled":False, "gameBundled":False}
        (site/"ui/public/publication.js").write_text("export const publication = Object.freeze("+json.dumps(info)+");\n")
        (site/"demo-info.json").write_text(json.dumps(info, indent=2)+"\n")
        (site/"CNAME").write_text(DOMAIN+"\n")
        (site/".nojekyll").touch()
        (site/"robots.txt").write_text(
            "User-agent: ClaudeBot\nDisallow: /\n\n"
            "User-agent: Claude-SearchBot\nDisallow: /\n\n"
            "User-agent: Claude-User\nDisallow: /\n\n"
            "User-agent: Claude-Web\nDisallow: /\n\n"
            "User-agent: anthropic-ai\nDisallow: /\n\n"
            "User-agent: *\nAllow: /\n",
            encoding="ascii",
        )
        files = {}
        for path in sorted(site.rglob("*")):
            if path.is_dir():
                continue
            name = path.relative_to(site).as_posix()
            safe_name(name)
            require(path.is_file() and not path.is_symlink(), "unsafe output")
            if name.endswith((".js", ".html", ".json")):
                raw = path.read_bytes()
                require(b"/__input/" not in raw and b"/__bench/" not in raw, "benchmark input/control leaked: "+name)
            files[name] = {"bytes":path.stat().st_size, "sha256":sha(path)}
        require(sum(e["bytes"] for e in files.values()) < 700*1024**2, "site exceeds size budget")
        # Verify the staged bytes too: a source replaced during copy and restored
        # afterwards can satisfy both source checks while packaging another core.
        for name, source_name in packaged_core.items():
            require(files[name]["sha256"] == receipt["outputs"].get(source_name),
                    "packaged core output does not match build receipt: " + name)
        (site/"publication-files.json").write_text(json.dumps(files, indent=2)+"\n")
        require(validate_build_receipt(source, PUBLIC_PATCHES) == receipt,
                "core build changed while assembling; retry after compilation finishes")
        site.rename(out)
    print("Verified public static site:", len(files), "files", out)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--preview-source", type=Path, help="local built source for testing; receipt is not publishable")
    args = parser.parse_args()
    out = args.out.resolve()
    require(not out.exists(), "output exists")
    if args.preview_source:
        assemble(args.preview_source.resolve(), out, test_build=True)
        return
    require(not git(ROOT, "status", "--porcelain", "--untracked-files=normal", "--", "web", "patches", "scripts", "bench", "LICENSE", "ASSETS_LICENSES.md"), "build requires clean source")
    players()
    with tempfile.TemporaryDirectory(prefix="pvsspw-public-source-") as td:
        source = Path(td)/"upstream"
        build_source(source)
        assemble(source, out, test_build=False)

if __name__ == "__main__":
    main()

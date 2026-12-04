"""Verify portable integer shaders against real game playback and the original draw-probe control."""
import argparse
import json
import re
import sys
from importlib import import_module
from pathlib import Path
from urllib.parse import parse_qs

from PIL import Image, ImageChops, ImageStat

pipeline = import_module("summarize-graphics-pipeline")
save = pipeline.save
read, require, digest = pipeline.read, pipeline.require, pipeline.digest
ROOT = Path(__file__).resolve().parents[1]
RUNS = ROOT / "results/runs"
PATCHES = ("vitaslop-yuv-chroma-shift.patch", "vitaslop-portable-integer-shaders.patch")
# portable.wgsl from the pinned Vitaslop a6bd778 upstream, before either local patch.
BASELINE_ROUNDING_SHA256 = "a34ada113259a24f68a71856bbb85091f42c790fd4bdcc5f03f62e078b23e35d"
GRAPHICS_ARGS = ["--use-gl=angle", "--use-angle=gl", "--use-webgpu-adapter=opengles"]
# Both captured numerical runs used this unchanged runner. A changed runner needs new evidence.
NUMERIC_SCRIPT_SHA256 = "f84e21fbb0e4207817bc3ee503dfcd3f1c86f7eb3153fc383488d8ff56d59a3f"
NUMERIC_ENTRIES = ["convert_yuv420p2_tex", "convert_yuv420p2", "decode_raw", "halve",
                   "decode_bc", "decode_pvrtc", "copy_rows"]
NUMERIC_CASES = {
    "f16-rounding-and-packing": (253978, 507956),
    "rgb565-all-65536-colours": (65536, 65536),
    "trailing-zero-count": (65613, 65613),
    "pvrtc-wrap-boundaries": (2490, 2490),
    "bc3-all-endpoints-and-selectors": (65536, 1048576),
}
NUMERIC_WORDS = 1690171


def numeric_validation(folder, trials, browser, revision):
    sys.path.insert(0, str(ROOT / "scripts"))
    build = import_module("build_vitaslop")
    # This checks the entire patched source tree and all built outputs without modifying the checkout.
    receipt = build.validate_build_receipt(build.SOURCE, build.DEFAULT_PATCHES)
    receipt_revision = "+".join([receipt["inputs"]["upstream"],
                                 *(patch["sha256"] for patch in receipt["inputs"]["patches"])])
    require(receipt_revision == revision, "numeric shaders have a different patch receipt")
    wasm = receipt["outputs"]["projects/vitaslop-web/web/pkg-threads/vitaslop_web_bg.wasm"]
    require(all(row["threadedWasmSha256"] == wasm for row in trials.values()),
            "numerical source receipt does not match actual game Wasm")
    script = ROOT / "tests/portable-shaders.mjs"
    require(digest(script) == NUMERIC_SCRIPT_SHA256, "numeric runner changed since the recorded runs")
    sources = {
        "texenc": "projects/vitaslop-platform/src/texenc.wgsl",
        "portable": "projects/vitaslop-gxp-shader/src/f16rounding/portable.wgsl",
    }
    shaders = {name: {"path": path, "sha256": digest(build.SOURCE / path)} for name, path in sources.items()}
    require(shaders["portable"]["sha256"] == receipt["outputs"][sources["portable"]],
            "numeric portable shader differs from the built draw probe")
    groups = {}
    reference = None
    for group in ("virgl", "desktop"):
        record = folder / ("numeric-" + group + ".json")
        data = json.loads(record.read_text())
        require(data["schemaVersion"] == 1 and data["group"] == group and data["passed"] is True
                and data["browser"] == browser and data["validationErrors"] == [],
                "numeric run did not pass: " + group)
        renderer = data["gpu"]["glRenderer"]
        require(renderer == trials[group]["renderer"] and data["adapter"]["isFallbackAdapter"] is False
                and not re.search(r"SwiftShader|llvmpipe|lavapipe|softpipe|\bwarp\b", renderer, re.I),
                "numeric run used a different or software GPU: " + group)
        require(data["compiledEntries"] == NUMERIC_ENTRIES, "missing production compute entrypoints: " + group)
        require(set(data["source"]) == set(sources), "missing numerical shader sources: " + group)
        for name, path in sources.items():
            source = data["source"][name]
            require(Path(source["path"]).resolve() == (build.SOURCE / path).resolve()
                    and source["sha256"] == shaders[name]["sha256"],
                    "numeric run used outdated WGSL: " + group + "/" + name)
        cases = data["cases"]
        require(len(cases) == len(NUMERIC_CASES) and {case["name"] for case in cases} == set(NUMERIC_CASES),
                "missing numeric test cases: " + group)
        for case in cases:
            require((case["invocations"], case["comparedWords"]) == NUMERIC_CASES[case["name"]]
                    and case["mismatchCount"] == 0 and case["mismatches"] == []
                    and case["expectedSha256"] == case["actualSha256"]
                    and all(re.fullmatch(r"[a-f0-9]{64}", case[key])
                            for key in ("inputSha256", "expectedSha256", "actualSha256")),
                    "numeric output differs from CPU reference: " + group + "/" + case["name"])
        compared_words = sum(case["comparedWords"] for case in cases)
        require(compared_words == NUMERIC_WORDS, "incomplete numeric output comparison: " + group)
        current_reference = {case["name"]: (case["inputSha256"], case["expectedSha256"]) for case in cases}
        if reference is None:
            reference = (current_reference, data["reference"], data["scope"])
        require(reference == (current_reference, data["reference"], data["scope"]),
                "numeric adapters used different inputs or CPU reference")
        groups[group] = {
            "timestamp": data["timestamp"], "browser": data["browser"], "node": data["node"],
            "renderer": renderer, "adapter": data["adapter"], "devices": data["gpu"]["devices"],
            "features": data["features"], "compiledEntries": data["compiledEntries"],
            "comparedWords": compared_words, "mismatchCount": 0, "validationErrors": [],
            "cases": [{key: case[key] for key in ("name", "invocations", "comparedWords", "inputSha256",
                                                  "expectedSha256", "actualSha256", "mismatchCount")}
                      for case in cases],
            "sourceRecordSha256": digest(record),
        }
    require(groups["virgl"]["renderer"] != groups["desktop"]["renderer"], "numeric runs used the same adapter")
    return {
        "testScript": {"path": script.relative_to(ROOT).as_posix(), "sha256": NUMERIC_SCRIPT_SHA256},
        "sourceShaders": shaders,
        "buildReceipt": {"sha256": digest(build.receipt_path(build.SOURCE)), **receipt["inputs"],
                         "threadedWasmSha256": wasm},
        "reference": reference[1], "scope": reference[2], "groups": groups,
    }


def check_pictures(folder, game, chapter, references):
    pictures = game["pictureEvidence"]
    for key, filename in (
        ("warningSha256", "static-warning.png"),
        ("openingSha256", "static-op.png"),
        ("nextOpeningSha256", "static-op-next.png"),
    ):
        require(digest(folder / filename) == pictures[key], "wrong screenshot: " + str(folder / filename))
    require(0 < pictures["warningCapturedByMs"] < pictures["opCapturedByMs"] < pictures["nextOpCapturedByMs"],
            "invalid screenshot order: " + folder.name)
    with Image.open(folder / "static-op.png") as first, Image.open(folder / "static-op-next.png") as second:
        require(first.size == second.size, "different opening frame sizes")
        mean_difference = sum(ImageStat.Stat(ImageChops.difference(first.convert("RGB"), second.convert("RGB"))).mean) / 3
    require(mean_difference > 2 and pictures["meanRgbDifference"] > 2, "opening pictures do not change")
    art = save.picture(folder / "loaded-chapter.jpg")
    distances = {name: round(save.distance(art, ref), 3) for name, ref in references.items()}
    require(chapter["slots"] == ["0", "4"] and chapter["selected"] == 4
            and art["jpegSha256"] == chapter["screenshotSha256"]
            and distances["late"] < 5 and distances["early"] > 60,
            "late chapter not visible after LOAD: " + folder.name)
    return pictures, round(mean_difference, 3), distances


def trial(folder, group, prior, installed, references, expected_revision):
    probe, diagnostics, game, chapter = (read(folder, name) for name in ("probe", "diagnostics", "game", "chapter"))
    control = group == "fallback"
    mode = "webgl2" if control else "compatibility"
    source, selected = probe["source"], probe["selected"]
    require(probe["installed"] == installed and installed["count"] == 63, "different installed game bytes: " + group)
    require(probe["effectiveArgs"] == GRAPHICS_ARGS and probe["browser"] == prior["browser"],
            "different Edge version or graphics arguments: " + group)
    expected_gpu = r"NVIDIA.*5070 Ti" if group == "desktop" else r"virgl.*Intel"
    require(re.search(expected_gpu, probe["gpu"], re.I), "unexpected GPU environment: " + group)
    require(source["testBuild"] is True and source["mode"] == "native"
            and source["gameBundled"] is False and source["firmwareBundled"] is False,
            "not a local static candidate: " + group)
    require(source["coreRevision"] == game["playback"]["revision"] == expected_revision,
            "core does not match the current patched stack: " + group)
    require(game["sampleSha256"] == prior["sampleSha256"] and game["titleId"] == prior["titleId"],
            "different title or sample: " + group)
    require(re.fullmatch(r"[a-f0-9]{64}", game["wasmSha256"])
            and game["loadedWasmSha256"] == game["wasmSha256"],
            "actual threaded Wasm response differs from the manifest: " + group)
    require(game["uiGraphicsSha256"] == probe["graphicsSha256"], "different frontend: " + group)
    require(diagnostics["source"] == "render-worker" and diagnostics["adapter"] == selected
            and selected["mode"] == mode and not selected["software"], "wrong selected renderer: " + group)
    attempts = [attempt for attempt in diagnostics["attempts"] if attempt["context"] == "render-worker"]
    draw_failures = [attempt for attempt in attempts if attempt.get("failure") == "draw-pipeline-failed"]
    if control:
        require(probe["drawControlSha256"] == BASELINE_ROUNDING_SHA256
                and diagnostics["webgpuFailure"] == "draw-pipeline-failed"
                and any(attempt["stage"] == "draw-pipeline" and re.search(r"float.*uint", attempt["result"], re.I)
                        for attempt in draw_failures),
                "original GXP draw failure did not select WebGL2")
        require(re.search(r"WebGL2", game["adapter"], re.I), "actual game did not use fallback WebGL2")
    else:
        require(selected["texturePipeline"] is True and selected["textureChroma"] == "shift"
                and selected["drawPipeline"] is True and not draw_failures and "drawControlSha256" not in probe,
                "texture/draw verification did not pass normally: " + group)
        require(any(attempt["stage"] == "draw-pipeline" and attempt["result"] == "设备可用" for attempt in attempts),
                "missing successful draw pipeline: " + group)
        require(re.search(r"compatibility", game["adapter"], re.I)
                and not re.search(r"WebGL2", game["adapter"], re.I), "actual game did not use compatibility WebGPU")
    require(not re.search(r"SwiftShader|llvmpipe|lavapipe|softpipe|\bwarp\b", game["adapter"], re.I),
            "software renderer used: " + group)
    controls = probe["controls"]
    require(controls["shift"]["created"] is True
            and controls["division"]["created"] is (group == "desktop")
            and all(not controls[name]["wgslErrors"] for name in ("shift", "division")),
            "unexpected independent YUV controls: " + group)
    query = parse_qs(game["gameWorkerQuery"].lstrip("?"))
    require(query.get("uiMode") == [mode] and query.get("smp") == ["1"]
            and chapter["threads"] == 3 and chapter["queueLagRuleMs"] == 150 and chapter["staticRequests"] > 0,
            "runtime settings or static request check differ: " + group)
    render_diagnostics = chapter["renderDiagnostics"]
    # verifyStaticGame emits the WebGPU-specific counter only for a WebGPU backend.
    require("webgpuValidationErrors" not in game if control else game["webgpuValidationErrors"] == 0,
            "unexpected WebGPU game error counter: " + group)
    require(game["playback"]["fault"] is None and game["graphicsValidationErrors"] == 0
            and render_diagnostics["reports"] > 0
            and render_diagnostics["errorReports"] == 0, "game GPU diagnostics failed: " + group)
    pictures, mean_difference, distances = check_pictures(folder, game, chapter, references)
    result = {
        "renderer": probe["gpu"], "backend": mode, "source": diagnostics["source"],
        "selected": selected, "controls": controls, "drawPipelineFailures": len(draw_failures),
        "threadedWasmSha256": game["loadedWasmSha256"], "uiGraphicsSha256": game["uiGraphicsSha256"],
        "gameWorkerQuery": game["gameWorkerQuery"], "pictureEvidence": pictures,
        "openingScreenshotMeanRgbDifference": mean_difference,
        "loadedSlot": chapter["selected"], "chapter": "いつかの１ヶ月間",
        "chapterSha256": chapter["screenshotSha256"], "chapterArtDistance": distances,
        "graphicsValidationErrorsDuringGame": game["graphicsValidationErrors"],
        "renderDiagnostics": render_diagnostics, "sameOriginStaticRequests": chapter["staticRequests"],
        "sourceRecords": {name + ".json": digest(folder / (name + ".json"))
                          for name in ("probe", "diagnostics", "game", "chapter")},
    }
    if control:
        result["drawControlSha256"] = probe["drawControlSha256"]
        result["webgpuFailure"] = diagnostics["webgpuFailure"]
    return result


def collect(root, inputs, numeric_root=None):
    prior = read(RUNS, "edge-pentagram-save-pressure")
    require(prior["site"] == "local-static" and prior["ranking"] == "original"
            and prior["gameThreads"] == 3 and prior["queueLagRuleMs"] == 150, "unexpected baseline settings")
    sample = read(ROOT / "bench", "sample.lock")
    require(prior["sampleSha256"] == sample["PCSG00214.zip"]["sha256"]
            and prior["titleId"] == sample["titleId"], "baseline sample differs from the lock")
    references = read(RUNS, "edge-pentagram-save-commit")["fixture"]["references"]
    require(save.distance(references["early"], references["late"]) > 60, "chapter references are too similar")
    installed = pipeline.reference_install(inputs, prior)
    patches = {name: digest(ROOT / "patches" / name) for name in PATCHES}
    revision = "+".join([prior["coreRevision"], *patches.values()])
    trials = {group: trial(root / group, group, prior, installed, references, revision)
              for group in ("virgl", "desktop", "fallback")}
    wasm_hashes = {row["threadedWasmSha256"] for row in trials.values()}
    ui_hashes = {row["uiGraphicsSha256"] for row in trials.values()}
    require(len(wasm_hashes) == len(ui_hashes) == 1, "trials use different Wasm or frontend builds")
    require(next(iter(ui_hashes)) == digest(ROOT / "web/graphics.js"), "trials use an outdated graphics module")
    require(trials["virgl"]["renderer"] == trials["fallback"]["renderer"], "draw control used a different GPU")
    numeric = numeric_validation(numeric_root if numeric_root is not None else root.parent,
                                 trials, prior["browser"], revision)
    return {
        "schema": 1, **{key: prior[key] for key in ("site", "titleId", "browser", "sampleSha256", "overlaySha256",
                                                   "ranking", "gameThreads", "queueLagRuleMs")},
        "physicalAndroid": False, "desktopTouchEmulation": False, "sustainedFpsMeasured": False,
        "coreRevision": revision, "threadedWasmSha256": next(iter(wasm_hashes)),
        "uiGraphicsSha256": next(iter(ui_hashes)), "patches": patches, "installed": installed,
        "drawProbeControl": {"scope": "startup-probe-only", "source": "pinned-upstream-portable.wgsl",
                             "sha256": BASELINE_ROUNDING_SHA256, "gameCoreUnchanged": True},
        "trials": trials, "numericValidation": numeric,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--inputs", type=Path, default=ROOT / ".cache/pvsspw/inputs")
    parser.add_argument("--numeric-root", type=Path,
                        help="directory containing numeric-{virgl,desktop}.json; defaults to root's parent")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    data = collect(args.root, args.inputs, args.numeric_root)
    args.out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")

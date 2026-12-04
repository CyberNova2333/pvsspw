"""Verify browser-selected backends against the installed game bytes and the captured pictures."""
import argparse
import hashlib
import json
from importlib import import_module
from pathlib import Path
from urllib.parse import parse_qs
from zipfile import ZipFile

from PIL import Image, ImageChops, ImageStat

save = import_module("summarize-save-commit")
read, require = save.read, save.require
ROOT = Path(__file__).resolve().parents[1]
RUNS = ROOT / "results/runs"


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def reference_install(inputs, prior):
    rows = []
    total = 0
    for name, expected in [("PCSG00214.zip", prior["sampleSha256"]), ("vitaslop-sas.zip", prior["overlaySha256"])]:
        path = inputs / name
        require(digest(path) == expected, "different archive: " + name)
        with ZipFile(path) as archive:
            for item in archive.infolist():
                if item.is_dir():
                    continue
                if name == "vitaslop-sas.zip":
                    require(item.filename.startswith("rePatch/PCSG00214/"), "unexpected overlay")
                    installed_path = "repatch/app/" + item.filename.removeprefix("rePatch/PCSG00214/")
                else:
                    installed_path = "files/" + item.filename
                with archive.open(item) as entry:
                    hashes = "".join(hashlib.sha256(block).hexdigest() for block in iter(lambda: entry.read(8 << 20), b""))
                rows.append(f"{installed_path}\t{item.file_size}\t{hashes}\n")
                total += item.file_size
    return {"count": len(rows), "bytes": total, "sha256": hashlib.sha256("".join(sorted(rows)).encode()).hexdigest()}


def trial(folder, mode, prior, installed, references):
    probe, diag, game, chapter = (read(folder, name) for name in ("probe", "diagnostics", "game", "chapter"))
    standalone = read(folder.with_name(folder.name + "-no-game"), "pipeline")
    require(standalone["installedTitles"] == 0 and all(standalone[k] == probe[k] for k in ("browser", "gpu", "selected", "controls"))
            and standalone["effectiveArgs"] == ["--use-gl=angle", "--use-angle=gl", "--use-webgpu-adapter=opengles"],
            "empty-profile shader control differs from game environment")
    require(probe["browser"] == prior["browser"] and probe["installed"] == installed, "browser or installed bytes differ")
    require(game["sampleSha256"] == prior["sampleSha256"] and game["titleId"] == prior["titleId"]
            and game["wasmSha256"] == prior["threadedWasmSha256"]
            and probe["source"]["coreRevision"] == game["playback"]["revision"] == prior["coreRevision"], "different game/core")
    require(probe["source"]["testBuild"] and game["uiGraphicsSha256"] == probe["graphicsSha256"], "different frontend")
    require(diag["source"] == "render-worker" and diag["adapter"] == probe["selected"]
            and diag["adapter"]["mode"] == mode and not diag["adapter"]["software"], "wrong selected renderer")
    attempts = [a for a in diag["attempts"] if a["context"] == "render-worker" and a["stage"] == "pipeline"]
    failed = [a for a in attempts if a.get("failure") == "pipeline-failed"]
    shift, division = (probe["controls"][k] for k in ("shift", "division"))
    require(shift["created"] and not shift["wgslErrors"] and not division["wgslErrors"], "control shader failed validation")
    full = standalone["fullTexture"]
    require(full["entryPoint"] == "convert_yuv420p2_tex"
            and full["sourceSha256"] == "ea02034b0f9bf033a37741a3d72a39b5991a69d45284ce3c6ffe33aa55994363"
            and full["sourceSha256"] != full["rightShiftSha256"]
            and all(full["controls"][k]["created"] == probe["controls"][k]["created"]
                    and not full["controls"][k]["wgslErrors"] for k in ("shift", "division")), "full shader control differs")
    if mode == "webgl2":
        require("virgl" in probe["gpu"] and diag["webgpuFailure"] == "pipeline-failed" and failed
                and not division["created"] and division["name"] == "GPUPipelineError"
                and division["reason"] == "internal" and all(prior["trials"]["gpu"]["driverError"] in diag["diagnostic"]
                    for diag in (division, full["controls"]["division"]))
                and any(a["result"] == division["diagnostic"] for a in failed), "missing matching driver error")
    else:
        require("5070 Ti" in probe["gpu"] and division["created"] and diag["adapter"]["texturePipeline"]
                and any(a["result"] == "设备可用" for a in attempts), "missing working desktop pipeline")
    query = parse_qs(game["gameWorkerQuery"].lstrip("?"))
    require(query["uiMode"] == [mode] and query["smp"] == ["1"] and chapter["threads"] == prior["gameThreads"]
            and chapter["queueLagRuleMs"] == prior["queueLagRuleMs"] and chapter["staticRequests"] > 0
            and game["playback"]["fault"] is None and game["graphicsValidationErrors"] == 0, "runtime failed")
    pictures = game["pictureEvidence"]
    for key, file in [("warningSha256", "static-warning.png"), ("openingSha256", "static-op.png"),
                      ("nextOpeningSha256", "static-op-next.png")]:
        require(digest(folder / file) == pictures[key], "wrong screenshot: " + file)
    require(0 < pictures["warningCapturedByMs"] < pictures["opCapturedByMs"] < pictures["nextOpCapturedByMs"],
            "invalid screenshot timestamps")
    with Image.open(folder / "static-op.png") as first, Image.open(folder / "static-op-next.png") as second:
        delta = ImageStat.Stat(ImageChops.difference(first.convert("RGB"), second.convert("RGB"))).mean
    require(sum(delta) / 3 > 2 and pictures["meanRgbDifference"] > 2, "opening pictures do not change")
    art = save.picture(folder / "loaded-chapter.jpg")
    distances = {k: round(save.distance(art, ref), 2) for k, ref in references.items()}
    require(chapter["slots"] == ["0", "4"] and chapter["selected"] == 4 and art["jpegSha256"] == chapter["screenshotSha256"]
            and distances["late"] < 5 and distances["early"] > 60, "late chapter not visible after LOAD")
    return {"renderer": probe["gpu"], "backend": mode, "source": diag["source"], "controls": probe["controls"],
            "emptyProfileInstalledTitles": standalone["installedTitles"], "graphicsArgs": standalone["effectiveArgs"],
            "fullTexture": full,
            "pipelineFailures": len(failed), "pictureEvidence": pictures, "gameWorkerQuery": game["gameWorkerQuery"],
            "graphicsValidationErrorsDuringGame": game["graphicsValidationErrors"], "loadedSlot": chapter["selected"],
            "chapterSha256": art["jpegSha256"], "chapterArtDistance": distances, "sameOriginStaticRequests": chapter["staticRequests"],
            "uiGraphicsSha256": game["uiGraphicsSha256"]}


def collect(root, inputs):
    prior = read(RUNS, "edge-pentagram-save-pressure")
    refs = read(RUNS, "edge-pentagram-save-commit")["fixture"]["references"]
    installed = reference_install(inputs, prior)
    old = prior["trials"]["gpu"]
    require(old["outcome"] == "blocked-before-pressure" and all(v["shareBelowLuma8"] == 1 for v in old["blackScreens"].values()),
            "old virgl black picture evidence missing")
    trials = {g: trial(root / g, mode, prior, installed, refs) for g, mode in [("virgl", "webgl2"), ("desktop", "compatibility")]}
    require(trials["virgl"]["uiGraphicsSha256"] == trials["desktop"]["uiGraphicsSha256"], "different UI builds")
    require(trials["virgl"]["fullTexture"]["rightShiftSha256"] == trials["desktop"]["fullTexture"]["rightShiftSha256"],
            "different complete shaders")
    return {k: prior[k] for k in ("site", "titleId", "browser", "sampleSha256", "overlaySha256", "coreRevision",
                                  "threadedWasmSha256", "ranking", "gameThreads", "queueLagRuleMs")} | {
        "physicalAndroid": False, "desktopTouchEmulation": False, "installed": installed,
        "baseline": {"sourceRecord": "edge-pentagram-save-pressure.json", "renderer": old["renderer"], "backend": old["backend"],
                     "waitSeconds": old["openingTimeoutSeconds"], "shader": old["shader"], "compilerError": old["driverError"]},
        "trials": trials}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--inputs", type=Path, default=ROOT / ".cache/pvsspw/inputs")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.write_text(json.dumps(collect(args.root, args.inputs), indent=2, ensure_ascii=False) + "\n")

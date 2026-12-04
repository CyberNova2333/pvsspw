"""Verify empty-library renderer startup timings and delayed-player readiness evidence."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import re
import statistics

ROOT = Path(__file__).resolve().parents[1]
BEFORE = ROOT / ".cache/pv-startup-20261204/before"
MEASUREMENT = "From first probe Worker construction to the final document reporting detection complete; milliseconds"
SCENARIOS = ["ready-after-timeout", "ready-during-platform-check", "player-never-ready"]
TRIAL_ORDER = [("baseline", "none"), ("candidate", "none"),
               ("baseline", "silent-auxiliary"), ("candidate", "silent-auxiliary"),
               ("candidate", "silent-auxiliary"), ("baseline", "silent-auxiliary")]


def require(value, message):
    if not value:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read(path):
    return json.loads(path.read_text())


def finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def selected_renderer(graphics, mode):
    selected = graphics.get("adapter", {})
    require(graphics["source"] == "render-worker" and selected.get("software") is False,
            "startup did not select verified hardware in the actual renderer")
    if mode == "webgpu":
        require(selected["mode"] == "compatibility" and selected["texturePipeline"] is True
                and selected["textureChroma"] == "shift" and selected["drawPipeline"] is True,
                "startup WebGPU did not verify both current shader probes")
    else:
        require(selected["mode"] == "webgl2" and graphics["webgpuFailure"] in ("missing-api", "no-adapter"),
                "startup did not select WebGL2 after WebGPU was deliberately disabled")
    return selected


def collect_mode(path, mode, graphics_hashes, script_hash):
    data = read(path)
    require(data["schema"] == 1 and data["mode"] == mode and data["measurement"] == MEASUREMENT,
            "wrong renderer startup record")
    require(data["scope"] == "Empty-library static startup detection; real renderer Worker and GPU; controlled silent auxiliary Worker; no gameplay or FPS measurement",
            "startup record has a different measurement scope")
    require(data["graphicsSha256"] == graphics_hashes and data["testScriptSha256"] == script_hash,
            "startup evidence does not match the current coordinator or benchmark")
    args = ["--use-gl=angle", "--use-angle=gl",
            "--use-webgpu-adapter=opengles" if mode == "webgpu" else "--disable-blink-features=WebGPU"]
    require(data["requestedGpuArgs"] == args, "wrong startup graphics fixture")
    renderer = data["gpu"]["renderer"]
    require(re.search(r"NVIDIA.*RTX 5070 Ti Laptop", renderer)
            and not re.search(r"swiftshader|llvmpipe|lavapipe|softpipe", renderer, re.I),
            "startup evidence did not use the expected desktop GPU")
    require([(row["version"], row["fault"]) for row in data["trials"]] == TRIAL_ORDER,
            "startup evidence needs two normal trials and balanced A/B/B/A fault trials")
    rows = []
    for trial in data["trials"]:
        version, fault = trial["version"], trial["fault"]
        require(trial["isolated"] is True and trial["pageErrors"] == [] and finite(trial["readyMs"]),
                "startup trial lacks an isolated, error-free timing")
        graphics = trial["graphics"]
        selected = selected_renderer(graphics, mode)
        events = trial["events"]
        require(events and all(event["kind"] in ("auxiliary", "renderer")
                               and event["event"] in ("start", "message", "request-received", "terminate")
                               and finite(event["at"]) for event in events), "invalid probe event trace")
        require([event["at"] for event in events] == sorted(event["at"] for event in events)
                and events[0]["event"] == "start" and events[0]["at"] == 0
                and trial["readyMs"] >= events[-1]["at"], "invalid probe event timing order")
        starts = {kind: [event for event in events if event["kind"] == kind and event["event"] == "start"]
                  for kind in ("auxiliary", "renderer")}
        require(len(starts["renderer"]) == trial["rendererWorkers"] == 1
                and len(starts["auxiliary"]) == trial["auxiliaryWorkers"] == (1 if version == "baseline" else 0),
                "duplicate or unexpected startup probe workers")
        for kind in starts:
            stopped = [event for event in events if event["kind"] == kind and event["event"] == "terminate"]
            require(len(stopped) == len(starts[kind]), "startup probe worker was not terminated")
            if stopped:
                require(stopped[0]["at"] >= starts[kind][0]["at"], "probe terminated before it started")
        contexts = [entry["context"] for entry in graphics["history"]]
        require(contexts == (["probe-worker", "render-worker"] if version == "baseline" else ["render-worker"]),
                "unexpected startup diagnostics history")
        require(all(attempt["context"] in contexts for attempt in graphics["attempts"]),
                "startup attempt came from an unrecorded realm")
        evidence = {}
        if version == "candidate":
            require(all(event["kind"] == "renderer" for event in events),
                    "candidate started auxiliary work on its successful path")
        else:
            require(events[0]["kind"] == "auxiliary", "baseline did not start the original coordinator")
            terminated = next(event for event in events if event["kind"] == "auxiliary" and event["event"] == "terminate")
            require(starts["renderer"][0]["at"] >= terminated["at"], "baseline probes were not sequential")
            if fault == "silent-auxiliary":
                received = [event for event in events if event["event"] == "request-received"]
                require(len(received) == 1 and received[0]["kind"] == "auxiliary"
                        and received[0]["at"] < terminated["at"]
                        and terminated["at"] >= 17500
                        and starts["renderer"][0]["at"] >= 17500
                        and graphics["history"][0]["code"] == "worker-failed",
                        "silent auxiliary Worker receipt and production deadline were not demonstrated")
                evidence = {"auxiliaryRequestReceivedMs": received[0]["at"],
                            "rendererStartedMs": starts["renderer"][0]["at"],
                            "waitAfterRequestMs": starts["renderer"][0]["at"] - received[0]["at"]}
        rows.append({"version": version, "fault": fault, "observedDetectionMs": trial["readyMs"],
                     "auxiliaryWorkers": trial["auxiliaryWorkers"], "rendererWorkers": trial["rendererWorkers"],
                     "selected": selected, "webgpuFailure": graphics.get("webgpuFailure"),
                     "history": graphics["history"], "attempts": graphics["attempts"],
                     "events": events, **evidence})
    means = {version + "Ms": statistics.mean(row["observedDetectionMs"] for row in rows
                                            if row["version"] == version and row["fault"] == "silent-auxiliary")
             for version in ("baseline", "candidate")}
    means["savedMs"] = means["baselineMs"] - means["candidateMs"]
    require(all(math.isclose(means[key], data["faultMeans"][key], abs_tol=1e-6) for key in means),
            "startup record means do not match individual observations")
    require(means["savedMs"] > 0, "candidate did not improve the controlled auxiliary-stall case")
    return data, {"timestamp": data["timestamp"], "requestedGpuArgs": args, "trials": rows,
                  "faultMeans": means, "sourceRecordSha256": digest(path)}


def collect_readiness(path, browser, renderer):
    data = read(path)
    script = ROOT / "tests/player-readiness.mjs"
    require(data["schema"] == 1 and data.get("passed") is True and data["browser"] == browser
            and data["renderer"] == renderer and data["testScriptSha256"] == digest(script),
            "readiness evidence does not match the current successful test")
    require(data["scope"] == "Empty-library player readiness; controlled module evaluation delays; no game or FPS measurement",
            "readiness record has a different scope")
    require([row["scenario"] for row in data["fixtures"]] == SCENARIOS,
            "missing player readiness scenarios")
    rows = []
    for row in data["fixtures"]:
        require(row.get("passed") is True and row["pageErrors"] == [], "player readiness fixture failed")
        events, hold = row["events"], row["hold"]
        require(all(event["kind"] == "renderer" and finite(event["at"]) for event in events),
                "loading player launched auxiliary work")
        require(finite(hold["started"]) and finite(row["readyAt"]) and row["readyAt"] >= hold["started"],
                "invalid readiness observation time")
        graphics = row["graphics"]
        if row["scenario"] == "player-never-ready":
            require("released" not in hold and not events and graphics["code"] == "player-loading"
                    and not graphics.get("adapter") and "加载" in row["message"],
                    "an unavailable player did not remain in the explicit loading state")
        else:
            selected_renderer(graphics, "webgpu")
            require(finite(hold["released"]) and hold["released"] - hold["started"] >= 6400
                    and len(events) == 1 and events[0]["at"] >= hold["released"]
                    and row["readyAt"] >= events[0]["at"], "late player did not recover once after module readiness")
        require([entry["context"] for entry in graphics["history"]] == ["render-worker"],
                "readiness retry used auxiliary realm diagnostics")
        rows.append({"scenario": row["scenario"], "passed": True,
                     "moduleDelayMs": hold["released"] - hold["started"] if "released" in hold else None,
                     "observedAfterModuleHoldMs": row["readyAt"] - hold["started"],
                     "rendererWorkers": len(events), "auxiliaryWorkers": 0,
                     "outcome": graphics.get("code") or graphics["adapter"]["mode"],
                     "graphics": graphics})
    return {"testScript": {"path": script.relative_to(ROOT).as_posix(), "sha256": digest(script)},
            "sourceRecordSha256": digest(path), "fixtures": rows}


def collect_play_route(path, baseline_path, browser):
    data = read(path)
    script = ROOT / "tests/play-route.mjs"
    source = ROOT / "web/shell.js"
    scope = "Real shell routing; synthetic in-memory title/platform/player; no GPU, Wasm or game startup"
    require(data["schema"] == 1 and data["passed"] is True and data["scope"] == scope
            and data["browser"] == browser and data["testScriptSha256"] == digest(script)
            and data["shellSha256"] == digest(source), "route regression does not match the current shell and test")
    targets = {
        "late-ready": ["TEST00001"], "navigate-away": [], "replace-pending-title": ["TEST00002"],
        "ready-before-platform": ["TEST00001"], "initial-ready": ["TEST00001"],
        "renderer-failure": [], "start-reject": ["TEST00001"],
    }
    delayed = {"late-ready", "navigate-away", "replace-pending-title", "renderer-failure"}
    require([row["scenario"] for row in data["scenarios"]] == list(targets),
            "missing synthetic route scenarios")
    rows = []
    def snapshot(value):
        require(value["forbidden"] == [], "route fixture reached a GPU, Worker or other forbidden runtime entry")
        return {
            "startCalls": len(value["starts"]),
            "fixtureTargets": ["B" if title == "TEST00002" else "A" for title in value["starts"]],
            "probeCalls": len(value["probes"]), "platformChecks": value["checks"],
            "lockCalls": value["locks"], "stopCalls": value["stops"],
            "running": value["running"], "panelOpen": value["panelOpen"],
        }
    for row in data["scenarios"]:
        name = row["scenario"]
        expected = targets[name]
        require(row["passed"] is True and row["errors"] == [], "synthetic route scenario failed: " + name)
        ready = row["ready"]
        expected_hash = "#/about" if name == "navigate-away" else "#/play/" + (
            "TEST00002" if name == "replace-pending-title" else "TEST00001")
        require(ready["starts"] == expected and ready["probes"] == [""]
                and ready["checks"] == (2 if name in delayed else 1)
                and ready["locks"] == len(expected) and ready["stops"] == (1 if name == "start-reject" else 0)
                and ready["running"] is (bool(expected) and name != "start-reject")
                and ready["hash"] == expected_hash and row["repeated"] == ready,
                "route target, launch count, cleanup or repeated-readiness behavior differs: " + name)
        if name in delayed:
            pending = row["pending"]
            require(pending["starts"] == pending["probes"] == []
                    and pending["locks"] == pending["stops"] == 0 and pending["checks"] == 1
                    and pending["running"] is False and pending["panelOpen"] is False,
                    "loading play route was consumed before the player was ready")
        else:
            require("pending" not in row, "unexpected delayed phase in route fixture")
        rows.append({"scenario": name, "passed": True,
                     **({"pending": snapshot(row["pending"])} if "pending" in row else {}),
                     "ready": snapshot(ready), "repeated": snapshot(row["repeated"])})
    baseline = read(baseline_path)
    require(baseline["schema"] == 1 and baseline["passed"] is False and baseline["scope"] == scope
            and baseline["browser"] == browser and baseline["testScriptSha256"] == digest(script)
            and re.fullmatch(r"[a-f0-9]{64}", baseline["shellSha256"])
            and baseline["shellSha256"] != data["shellSha256"] and len(baseline["scenarios"]) == 1,
            "invalid route baseline evidence")
    red = baseline["scenarios"][0]
    require(red["scenario"] == "late-ready" and red["passed"] is False and red["errors"] == []
            and red["pending"]["starts"] == [] and red["pending"]["probes"] == []
            and red["pending"]["panelOpen"] is True and red["ready"]["starts"] == []
            and red["ready"]["probes"] == [""] and red["ready"]["locks"] == 0
            and red["ready"]["running"] is False and red["ready"]["hash"] == "#/play/TEST00001",
            "the pre-fix late-player route did not demonstrate the expected lost launch")
    return {
        "scope": "synthetic-shell-routing-without-gpu-wasm-game-or-opfs",
        "timingMeasured": False, "gpuMeasured": False, "gameplayMeasured": False,
        "browser": browser, "testScript": {"path": script.relative_to(ROOT).as_posix(), "sha256": digest(script)},
        "shell": {"path": source.relative_to(ROOT).as_posix(), "sha256": data["shellSha256"]},
        "sourceRecordSha256": digest(path), "scenarios": rows,
        "baselineFailure": {
            "scope": "initial-player-readiness-change-in-this-iteration",
            "shellSha256": baseline["shellSha256"], "sourceRecordSha256": digest(baseline_path),
            "scenario": "late-ready", "pending": snapshot(red["pending"]), "ready": snapshot(red["ready"]),
        },
    }


def collect(root, baseline, play_route=None, play_route_baseline=None):
    hashes = {"baseline": digest(baseline), "candidate": digest(ROOT / "web/graphics.js")}
    require(hashes["baseline"] != hashes["candidate"], "baseline and candidate coordinators are identical")
    script = ROOT / "bench/renderer-startup.mjs"
    script_hash = digest(script)
    records, modes = {}, {}
    for mode in ("webgpu", "webgl2"):
        records[mode], modes[mode] = collect_mode(root / (mode + ".json"), mode, hashes, script_hash)
    first = records["webgpu"]
    require(all(record[key] == first[key] for record in records.values()
                for key in ("browser", "coreRevision", "threadedWasmSha256", "gpu")),
            "startup modes use different browser, GPU or core artifacts")
    prior = read(ROOT / "results/runs/edge-pentagram-portable-shaders.json")
    require(first["coreRevision"] == prior["coreRevision"]
            and first["threadedWasmSha256"] == prior["threadedWasmSha256"],
            "startup comparison changed the previously validated shader core")
    readiness = collect_readiness(root / "readiness.json", first["browser"], first["gpu"]["renderer"])
    result = {
        "schema": 1, "scope": "empty-library-static-startup-detection",
        "gameplayMeasured": False, "navigationTimingMeasured": False, "sustainedFpsMeasured": False,
        "physicalAndroid": False, "browser": first["browser"], "gpu": first["gpu"],
        "coreRevision": first["coreRevision"], "threadedWasmSha256": first["threadedWasmSha256"],
        "graphicsSha256": hashes,
        "benchmark": {"path": script.relative_to(ROOT).as_posix(), "sha256": script_hash,
                      "measurement": MEASUREMENT, "normalSamplesPerVersionAndMode": 1,
                      "faultSamplesPerVersionAndMode": 2, "faultOrder": ["baseline", "candidate", "candidate", "baseline"]},
        "modes": modes, "readiness": readiness,
    }
    red_path = root / "readiness-red.json"
    if red_path.exists():
        red = read(red_path)
        require(red["schema"] == 1 and red["browser"] == first["browser"] and red.get("passed") is not True,
                "invalid initial coordinator readiness failure record")
        row = red["fixtures"][0]
        require(row["scenario"] == "ready-after-timeout" and row.get("passed") is not True
                and row["graphics"]["code"] == "worker-unverified" and not row["graphics"].get("adapter")
                and row["hold"]["released"] - row["hold"]["started"] >= 6400
                and row["readyAt"] >= row["hold"]["released"] and row["pageErrors"] == [],
                "initial renderer-first readiness failure was not demonstrated")
        result["initialCoordinatorReadinessFailure"] = {
            "scope": "initial-renderer-first-change-in-this-iteration",
            "sourceRecordSha256": digest(red_path), "testScriptSha256": red["testScriptSha256"],
            "scenario": row["scenario"], "outcome": row["graphics"]["code"],
            "moduleDelayMs": row["hold"]["released"] - row["hold"]["started"],
            "rendererWorkers": sum(event["kind"] == "renderer" for event in row["events"]),
            "auxiliaryWorkers": sum(event["kind"] == "auxiliary" for event in row["events"]),
        }
    if play_route is not None:
        require(play_route_baseline is not None, "route regression requires its semantic failure baseline")
        result["playRoute"] = collect_play_route(play_route, play_route_baseline, first["browser"])
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--baseline-graphics", type=Path, default=BEFORE / "web/graphics.js")
    parser.add_argument("--play-route", type=Path, default=BEFORE.parent / "deep-link-green.json")
    parser.add_argument("--play-route-baseline", type=Path, default=BEFORE.parent / "deep-link-red.json")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    data = collect(args.root, args.baseline_graphics, args.play_route, args.play_route_baseline)
    args.out.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")

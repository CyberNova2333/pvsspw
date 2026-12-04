"""Check immediate-close trials against guest slots, real OPFS renames and chapter images."""
import argparse
import hashlib
import json
import re
from pathlib import Path

from PIL import Image


def read(folder, name):
    return json.loads((folder / (name + ".json")).read_text())


def require(condition, message):
    if not condition:
        raise ValueError(message)


def state(snapshot):
    slots = {}
    for f in snapshot["contents"]:
        match = re.fullmatch(r"files/savedata0%3A/game(\d{4})\.bin", f["name"])
        if match:
            require(f["bytes"] == 14143, "unexpected progress file size")
            slots[str(int(match[1]))] = f["sha256"]
    archive, = (f for f in snapshot["files"] if f["path"] == "gamedata/PCSG00214/gamedata.zip")
    return {"slots": slots, "bytes": archive["bytes"], "sha256": archive["sha256"]}


def picture(path):
    with Image.open(path) as im:
        viewport = im.size
        # Central chapter artwork, excluding the text, pad and workbench chrome.
        x, y, w, h = {(1280, 720): (54, 56, 1172, 664), (844, 390): (122, 50, 600, 340)}[viewport]
        box = (int(x + .54*w), int(y + .25*h), int(x + .84*w), int(y + .65*h))
        thumb = im.convert("RGB").crop(box).resize((6, 4), Image.Resampling.BOX)
        colors = bytes(channel for pixel in thumb.getdata() for channel in pixel)
    return {"jpegSha256": hashlib.sha256(path.read_bytes()).hexdigest(), "artRGB": colors.hex()}


def distance(a, b):
    left, right = (bytes.fromhex(v["artRGB"]) for v in (a, b))
    return sum(abs(x-y) for x, y in zip(left, right)) / len(left)


def collect(root):
    fixture = root / "fixture"
    refs = {chapter: picture(fixture / (chapter + "-menu.jpg")) for chapter in ("early", "late")}
    require(distance(*refs.values()) > 60, "chapter references are too similar")
    dual = state(read(fixture, "fixture-both"))
    require(set(dual["slots"]) == {"0", "4"} and len(set(dual["slots"].values())) == 2, "need two different earned saves")
    early = state(read(fixture, "initial-early"))
    require(early["slots"] == {"0": dual["slots"]["0"]}, "first fight changed the early slot")
    require("Done battle controlled errors {}" in (fixture / "run.log").read_text(), "first battle control check missing")
    groups = [
        ("old-natural", "1"), ("old-delay", "1"), ("new-natural", "1"), ("new-delay", "1"),
        ("new-dual", "0"), ("new-fault", "4"), ("touch-slots", "0"),
    ]
    fixture_setup = read(fixture, "setup")
    sample = read(Path(__file__).resolve().parent, "sample.lock")["PCSG00214.zip"]["sha256"]
    results = {}
    for name, target in groups:
        folder = root / name
        setup, closed = read(folder, "setup"), read(folder, "immediate")
        old = name.startswith("old-")
        require(setup["sampleSha256"] == sample and setup["overlayHash"] == fixture_setup["overlayHash"], name + ": inputs")
        require(setup["browser"] == fixture_setup["browser"] and not setup["adapter"]["software"] and not setup["live"]["hidden"], name + ": Edge/GPU")
        require(setup["live"]["knobs"]["VITASLOP_SMP_WORKERS"] == "3" and setup["live"]["knobs"]["VITASLOP_GPU_BUDGET"] == "1", name + ": core settings")
        require(not read(folder, "session")["errors"] and setup["source"]["testBuild"], name + ": local static run")
        before, after = state(setup["initialSave"]), state(closed["after"])
        dual_slot = name in ("new-dual", "new-fault", "touch-slots")
        if dual_slot:
            require(before == dual, name + ": different two-slot fixture")
        elif name != "old-natural":
            require(before == results["old-natural"]["before"], name + ": different single-slot fixture")
        require(read(folder, "choose-target")["selected"] == target, name + ": target slot")
        require(closed["oldOriginTime"] != closed["newOriginTime"] == closed["after"]["originTime"], name + ": new document")
        changes = closed["visible"]["changes"]
        complete, = (c["epochMs"] for c in changes if c["text"] == "保存完成")
        paint = closed["visible"]["afterPaintMs"]
        require(0 <= paint - complete and -1 <= closed["closeRequestMs"] - paint <= 100, name + ": close did not immediately follow render")
        commits = [e["epochMs"] for e in closed["storageEvents"] if e["phase"] == "committed"]
        writing = [c["epochMs"] for c in changes if "写入浏览器" in c["text"]]
        slow = name.endswith("-delay")
        if slow:
            require(any(e["phase"] == "begin" and e["delayMs"] == 1200 for e in closed["storageEvents"]), name + ": missing slow storage")
        if old:
            require(not writing, name + ": unexpected waiting prompt on baseline")
        else:
            require(len(writing) == 1 and commits and commits[-1] <= complete, name + ": completion before OPFS")
        source = "0" if name == "new-fault" else "4"
        source_choice = "choose-late" if name == "new-dual" else "choose-source"
        require(read(folder, source_choice)["selected"] == source and after["slots"][source] == before["slots"][source], name + ": changed source")
        if name == "old-delay":
            require(before == after and not commits, name + ": expected lost new slot")
        else:
            require(after["slots"].get(target) and after["slots"][target] != before["slots"].get(target), name + ": target not written")
        item = {
            "mode": setup["mode"], "adapter": setup["adapter"]["mode"], "coreRevision": setup["source"]["coreRevision"],
            "threadedWasmSha256": setup["wasm"]["sha256"], "before": before, "reopened": after,
            "sourceSlot": int(source), "targetSlot": int(target), "question": closed["question"],
            "oldOriginTime": closed["oldOriginTime"], "newOriginTime": closed["newOriginTime"],
            "changes": changes, "opfs": closed["storageEvents"], "afterPaintMs": paint,
            "closeRequestMs": closed["closeRequestMs"], "closedMs": closed["closedMs"],
            "completionMinusCommitMs": round(complete - commits[-1], 3) if commits else None,
            "waitingMs": round(complete - writing[0], 3) if writing else None,
            "closeAfterCompletionMs": round(closed["closeRequestMs"] - complete, 3),
        }
        menu = read(folder, "offered" if old else "read-target")
        offered = [s["id"] for s in menu["slots"]]
        require(set(offered) == set(map(int, after["slots"])) and menu["originTime"] == closed["newOriginTime"], name + ": LOAD list")
        item["offered"] = offered
        if not old:
            require(menu["selected"] == target and state(read(folder, "recovered")) == after, name + ": actual game LOAD")
            require("读取完成" in read(folder, "finish-read")["text"], name + ": load incomplete")
            expected = "early" if name == "new-fault" else "late"
            shot = picture(folder / ("overwritten-loaded.jpg" if name in ("new-dual", "new-fault") else "written-loaded.jpg"))
            scores = {chapter:round(distance(shot, ref), 3) for chapter, ref in refs.items()}
            require(scores[expected] < 5 and max(scores.values()) > 60, name + ": wrong chapter artwork")
            item["loaded"] = {"chapter":expected, **shot, "distance":scores}
        if name in ("new-dual", "touch-slots"):
            cancel = read(folder, "decline")
            require(cancel["action"] == "cancel" and "覆盖已有存档" in cancel["text"] and state(read(folder, "cancel-stored")) == before, name + ": cancellation changed save")
            item["cancelled"] = {"slot":int(read(folder, "select-cancel")["selected"]), "archiveSha256":before["sha256"]}
        if name == "new-fault":
            failed = read(folder, "failed-write")
            require(state(failed["stored"]) == before and "重试保存" in failed["text"] and "保存完成" not in failed["text"], "quota failure")
            require(any(e["phase"] == "reject" for e in failed["storageEvents"]), "OPFS did not reject the write")
            item["failure"] = {"prompt":failed["text"], "archiveSha256":before["sha256"], "events":failed["storageEvents"]}
        if name == "touch-slots":
            contacts = [read(folder, n) for n in ("before-close", "after-reads")]
            require(all(c["viewport"] == [844,390] and c["points"] > 0 for c in contacts), "touch viewport")
            steps = [read(folder, n) for n in ("next-one", "back-one", "load-previous")]
            require([s["selected"] for s in steps] == ["1", "0", "0"], "wrong touch stepping or LOAD target")
            require("覆盖槽位 0" in read(folder, "choose-target")["text"], "overwrite button did not name the target")
            docs = [{"originTime":closed["oldOriginTime"], "events":closed["visible"]["touchEvents"]}, contacts[1]]
            step_durations = []
            for doc in docs:
                events = doc["events"]
                require(events and len(events) % 2 == 0 and all(e["pointer"] == "touch" and e["trusted"] for e in events), "incomplete touch events")
                for down, up in zip(events[::2], events[1::2]):
                    require(down["type"] == "pointerdown" and up["type"] == "pointerup" and down["control"] == up["control"], "unpaired touch")
                    if down["control"] in ("previous-slot", "next-slot"):
                        step_durations.append(round(up["at"] - down["at"], 1))
            require(len(step_durations) == 3 and min(step_durations) >= 50, "slot stepping needs held touches")
            item["touch"] = {"viewport":contacts[0]["viewport"], "output":setup["live"]["size"], "steps":steps,
                             "stepContactMs":step_durations, "documents":docs}
        results[name] = item
    versions = {k: {row["coreRevision"] for name, row in results.items() if name.startswith("old-") == k} for k in (True, False)}
    require(all(len(v) == 1 for v in versions.values()) and next(iter(versions[False])).rsplit("+",1)[0] == next(iter(versions[True])), "unmatched builds")
    public = read(Path(__file__).resolve().parents[1] / "results/runs", "edge-pentagram-public-save-upgrade")["runs"][0]
    require(public["coreRevision"] == next(iter(versions[True])), "baseline must use the published source stack")
    return {"site":"local-static", "titleId":"PCSG00214", "sampleSha256":sample, "overlaySha256":fixture_setup["overlayHash"],
            "browser":fixture_setup["browser"], "gpu":fixture_setup["glRenderer"], "physicalAndroid":False,
            "baselinePatchStackPublicCommit":public["upgrade"]["to"], "publicThreadedWasmSha256":public["wasmSha256"],
            "fixture":{"early":early, "both":dual, "references":refs}, "trials":results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.write_text(json.dumps(collect(args.root), ensure_ascii=False, indent=2) + "\n")

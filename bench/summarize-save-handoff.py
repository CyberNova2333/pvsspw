"""Verify two-tab save ownership and profile deletion from local Edge recordings."""
import argparse
import hashlib
import json
from importlib import import_module
from pathlib import Path

previous = import_module("summarize-save-commit")
read, require, state = previous.read, previous.require, previous.state
ROOT = Path(__file__).resolve().parents[1]
CASES = {
    "old-native": (True, True), "old-missing": (False, False),
    "new-native": (True, True), "new-missing": (False, False),
    "new-mixed": (True, False), "new-touch": (False, False),
}


def artwork(folder, name, expected, refs):
    image = previous.picture(folder / (name + ".jpg"))
    distances = {k: round(previous.distance(image, ref), 3) for k, ref in refs.items()}
    require(distances[expected] < 5 and max(distances.values()) > 60, f"{folder.name}: wrong chapter at {name}")
    return {"chapter": expected, "distance": distances, **image}


def touch_proof(folder, origins, shell_contacts):
    steps, holds, counts = {}, [], []
    for name, origin in zip(("owner", "peer", "final"), origins):
        doc = read(folder, name + "-contacts")
        require(doc["originTime"] == origin and doc["points"] > 0 and doc["viewport"] == [844, 390], "touch document")
        events = doc["events"]
        require(len(events) > 0 and len(events) % 2 == 0, "incomplete touch")
        for down, up in zip(events[::2], events[1::2]):
            require(down["type"] == "pointerdown" and up["type"] == "pointerup"
                    and down["control"] == up["control"]
                    and all(e["trusted"] and e["pointer"] == "touch" for e in (down, up)), "unpaired touch")
            if down["control"] in ("previous-slot", "next-slot"):
                holds.append(round(up["at"] - down["at"], 1))
        counts.append(len(events) // 2)
    for label in ("owner-source", "owner-select", "takeover-slot", "peer-early-slot", "peer-select", "final-slot"):
        selection = read(folder, label + "-focus")
        offered = [str(s["id"]) for s in read(folder, label)["slots"]]
        path = [selection["start"], *selection["steps"]]
        require(all(abs(offered.index(a) - offered.index(b)) == 1 for a, b in zip(path, path[1:]))
                and path[-1] == selection["selected"] == read(folder, label)["selected"], "touch stepping")
        steps[label] = list(map(int, path))
    require(len(holds) == sum(len(path) - 1 for path in steps.values()) and min(holds) >= 100, "held slot steps")
    require(all(c["type"] == "touch" and c["trusted"] for c in shell_contacts)
            and {"idleStartBtn", "恢复此游戏"} <= {c["button"] for c in shell_contacts}, "peer workbench touch")
    return {"viewport": [844, 390], "gameContactsByDocument": counts, "peerWorkbenchContacts": shell_contacts,
            "slotSelections": steps, "stepHoldMs": holds}


def trial(folder, locks, prior, revisions, fixture, backup, machine):
    name = folder.name
    setup, docs, attempt = (read(folder, n) for n in ("setup", "two-tabs", "other-restore"))
    old = name.startswith("old-")
    unprotected = name == "old-missing"
    require(setup["source"]["testBuild"] and setup["source"]["coreRevision"] == revisions["baseline" if old else "candidate"]
            and setup["sampleSha256"] == prior["sampleSha256"] and setup["overlayHash"] == prior["overlaySha256"]
            and (setup["browser"], setup["glRenderer"]) == machine
            and not setup["adapter"]["software"] and not setup["live"]["hidden"], name + ": wrong environment")
    knobs = setup["live"]["knobs"]
    session = read(folder, "session")
    requests = session["staticRequestCounts"]
    require(knobs["VITASLOP_SMP_WORKERS"] == "3" and knobs["VITASLOP_GPU_BUDGET"] == "1"
            and not session["errors"] and requests["/ui/shell.js"] and requests["/gamedata.js"]
            and bool(requests.get("/ui/library-lock-worker.js")) != old, name + ": runtime configuration")
    require(setup["wasm"]["sha256"] == prior["trials"]["new-natural"]["threadedWasmSha256"], name + ": different WASM")
    owner, peer = docs["ownerOrigin"], docs["peerOrigin"]
    require(owner != peer and state(setup["initialSave"]) == fixture, name + ": different fixture or documents")
    outcomes = {}
    for stage in (["other-restore"] if unprotected else ["second-start", "other-restore"]):
        op = read(folder, stage)
        a, b = op["primary"], op["secondary"]
        require([a["originTime"], b["originTime"]] == [owner, peer] and (a["locks"], b["locks"]) == locks
                and a["active"] and a["playback"] and not b["active"] and b["playback"] is None, name + ": incorrect tab state")
        before, after = state(op["before"]), state(op["after"])
        require(before == fixture, name + ": different starting save")
        if unprotected:
            require(len(op["questions"]) == 1 and b["status"] == "已恢复游戏存档" and after["sha256"] == backup["sha256"]
                    and set(after["slots"]) == {"1", "4"}, name + ": restore did not replace the save")
        else:
            require(not op["questions"] and "另一标签页" in b["status"] and before == after, name + ": unexpected write")
        outcomes[stage] = {"status": b["status"], "confirmations": op["questions"], "after": after}
    require(attempt["sourceSha256"] == backup["sha256"] and read(folder, "owner-source")["selected"] == "4"
            and read(folder, "owner-select")["selected"] == "2" and "保存完成" in read(folder, "write-complete")["text"],
            name + ": wrong backup or first save")
    saved = state(read(folder, "owner-saved"))
    require(set(saved["slots"]) == {"0", "2", "4"} and all(saved["slots"][s] == h for s, h in fixture["slots"].items()),
            name + ": original progress changed")
    refs = prior["fixture"]["references"]
    row = {"backend": setup["adapter"]["mode"], "output": setup["live"]["size"], "windowWebLocks": list(locks),
           "documents": [owner, peer], "attempts": outcomes, "ownerSaved": saved,
           "pictures": {"owner-late": artwork(folder, "owner-late", "late", refs)}}
    if unprotected:
        fresh, menu = read(folder, "fresh-document"), read(folder, "final-slots")
        offered = [s["id"] for s in menu["slots"]]
        require(fresh["originTime"] not in (owner, peer) and fresh["originTime"] == menu["originTime"]
                and state(fresh["after"]) == saved and offered == [0, 2, 4], name + ": restored slot should be absent")
        row["documents"].append(fresh["originTime"])
        return {**row, "finalLoadSlots": offered, "lostRestoredSlot": 1}
    takeover = read(folder, "other-now-plays")
    selected = read(folder, "takeover-slot")
    offered = [s["id"] for s in selected["slots"]]
    require(takeover["originTime"] == selected["originTime"] == peer and takeover["boot"]["playback"]["started"]
            and state(takeover["before"]) == saved and offered == [0, 2, 4] and selected["selected"] == "2"
            and "读取完成" in read(folder, "takeover-complete")["text"], name + ": original peer did not load slot 2")
    action, = (a for a in read(folder, "actions") if a["action"] == "takeover")
    row["release"], = action["args"]
    require(row["release"] in ("close", "quit"), name + ": missing release")
    row["pictures"]["peer-late"] = artwork(folder, "peer-late", "late", refs)
    if old:
        return {**row, "finalLoadSlots": offered}
    for stage, slot in (("peer-early-slot", "0"), ("peer-select", "3"), ("final-slot", "3")):
        require(read(folder, stage)["selected"] == slot, name + ": wrong slot at " + stage)
    require("读取完成" in read(folder, "peer-early-complete")["text"] and "保存完成" in read(folder, "peer-write-complete")["text"]
            and "读取完成" in read(folder, "final-complete")["text"], name + ": incomplete game dialog")
    final = state(read(folder, "peer-saved"))
    reopened, menu = read(folder, "verify-document"), read(folder, "final-slot")
    row["finalLoadSlots"] = [s["id"] for s in menu["slots"]]
    require(row["finalLoadSlots"] == [0, 2, 3, 4] and set(final["slots"]) == set(map(str, row["finalLoadSlots"]))
            and all(final["slots"][s] == h for s, h in saved["slots"].items())
            and final == state(reopened["before"]) == state(reopened["after"]) == state(read(folder, "final-archive"))
            and reopened["originTime"] not in (owner, peer) and reopened["originTime"] == menu["originTime"], name + ": lost progress on reopen")
    row.update(reopened=final)
    row["documents"].append(reopened["originTime"])
    for shot in ("peer-early", "final-early"):
        row["pictures"][shot] = artwork(folder, shot, "early", refs)
    if name == "new-touch":
        row["touch"] = touch_proof(folder, row["documents"], attempt["secondary"]["contacts"])
    return row


def bundle_hashes(folder, revision, candidate):
    require(read(folder, "demo-info")["coreRevision"] == revision, "wrong static snapshot")
    manifest = read(folder, "publication-files")
    paths = ["ui/shell.js", "ui/files.js", "gamedata.js"]
    if candidate:
        paths += ["ui/library-lock.js", "ui/library-lock-worker.js"]
    hashes = {}
    for path in paths:
        hashes[path] = hashlib.sha256((folder / path).read_bytes()).hexdigest()
        require(hashes[path] == manifest[path]["sha256"], "static asset changed: " + path)
    return hashes


def collect(root, baseline_site, candidate_site):
    prior = read(ROOT / "results/runs", "edge-pentagram-save-commit")
    base = prior["trials"]["new-natural"]["coreRevision"]
    digest = hashlib.sha256((ROOT / "patches/vitaslop-save-profiles.patch").read_bytes()).hexdigest()
    revisions = {"baseline": base, "candidate": base + "+" + digest}
    reference = read(root / "old-native", "setup")
    machine = (reference["browser"], reference["glRenderer"])
    fixture = state(reference["initialSave"])
    require(set(fixture["slots"]) == {"0", "4"} and len(set(fixture["slots"].values())) == 2, "need distinct starting slots")
    backup = state(read(root / "old-missing", "other-restore")["after"])
    require(backup["sha256"] != fixture["sha256"], "need a distinct export")
    trials = {k: trial(root / k, locks, prior, revisions, fixture, backup, machine) for k, locks in CASES.items()}
    profiles = {}
    for version, folder in (("baseline", "old-profile"), ("candidate", "new-profile")):
        result = read(root / folder, "profile")
        a, b, c = (result[k] for k in ("initial", "restored", "deleted"))
        require(result["site"] == revisions[version] and result["browser"] == machine[0] and result["title"] == prior["titleId"]
                and result["version"] == version and result["backupHash"] == backup["sha256"] and result["profile"] == "handoff-test"
                and len(result["prompts"]) == 2 and all(result["profile"] in p for p in result["prompts"]), "profile actions")
        require(a["named"] is None and a["default"]["sha256"] == fixture["sha256"] and b["default"] == a["default"]
                and b["named"]["sha256"] == backup["sha256"] and c == (a if version == "candidate" else {"default": None, "named": b["named"]}),
                "wrong profile after reload")
        profiles[version] = {k: result[k] for k in ("profile", "prompts", "initial", "restored", "deleted")}
    assets = {"baseline": bundle_hashes(baseline_site, base, False),
              "candidate": bundle_hashes(candidate_site, revisions["candidate"], True)}
    lines = (root / "final-static-test.log").read_text().splitlines()
    prefix = "Save isolation checks: "
    shell, = (json.loads(line[len(prefix):]) for line in lines if line.startswith(prefix))
    require(json.loads(lines[-1])["coreRevision"] == revisions["candidate"] and shell["retainedProfile"] == "pending-profile"
            and {"writer-to-sync", "sync-to-writer"} <= set(shell["lockChecks"]["excludedThenAcquired"]), "shell checks")
    return {"site": "local-static", "browser": machine[0], "gpu": machine[1], "titleId": prior["titleId"],
            "sampleSha256": prior["sampleSha256"], "overlaySha256": prior["overlaySha256"], "physicalAndroid": False,
            "ranking": "original", "gameThreads": 3, "queueLagRuleMs": 150, "coreRevisions": revisions, "staticAssetSha256": assets,
            "threadedWasmSha256": prior["trials"]["new-natural"]["threadedWasmSha256"], "fixture": fixture,
            "exportedBackup": backup, "trials": trials, "profileDeletion": profiles, "shellChecks": shell}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--baseline-site", type=Path)
    parser.add_argument("--candidate-site", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    data = collect(args.root, args.baseline_site or args.root.parent / "slot-safety/verified-site",
                   args.candidate_site or args.root / "final-site")
    args.out.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")

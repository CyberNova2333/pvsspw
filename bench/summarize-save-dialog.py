"""Verify local post-battle saves and emit hashes, dialog events and picture fingerprints."""

import argparse
import hashlib
import json
import re
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

CHAPTER = "いつかの１ヶ月間"


def read(folder, name):
    return json.loads((folder / f"{name}.json").read_text())


def chapter_screen(path):
    # The second selected row and its blue illustration, excluding the workbench chrome.
    with Image.open(path) as image:
        screen = image.convert("RGB").crop((86, 108, 1166, 583))
    w, h = screen.size
    values = []
    for row in range(4):
        for col in range(6):
            box = (
                round(w * col / 6),
                round(h * row / 4),
                round(w * (col + 1) / 6),
                round(h * (row + 1) / 4),
            )
            values.extend(round(x) for x in ImageStat.Stat(screen.crop(box)).mean)
    return {
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "rgb": bytes(values).hex(),
    }


def require(ok, message):
    if not ok:
        raise ValueError(message)


def collect_baseline(root):
    """Read the old player's host-call trace when it accompanies the two replays."""
    path = root / "trace-gpu.log"
    if not path.exists():
        return None
    folder = root / "trace-gpu"
    setup = read(folder, "setup")
    saved = read(folder, "sys-only")
    calls = []
    for line in path.read_text().splitlines():
        match = re.search(
            r"PV_SAVE f=(\d+) (sceSaveDataDialog\w+) ret=(0x[\da-f]+)", line
        )
        if not match:
            continue
        if not calls and not (
            match[2] == "sceSaveDataDialogInit" and "details=[2, 1," in line
        ):
            continue
        calls.append(
            {"frame": int(match[1]), "call": match[2], "result": int(match[3], 16)}
        )
        if match[2] == "sceSaveDataDialogTerm":
            break
    require(
        calls and calls[-1]["call"] == "sceSaveDataDialogTerm",
        "incomplete old save call trace",
    )
    require(
        not any(c["call"] == "sceSaveDataDialogGetResult" for c in calls),
        "old dialog returned a result",
    )
    require(
        [
            f["name"].split("/")[-1]
            for f in saved["contents"]
            if f["name"].startswith("files/")
        ]
        == ["system.bin"],
        "old save unexpectedly includes game progress",
    )
    return {
        "origin": "local-seven-patch-host-call-trace",
        "browser": setup["browser"],
        "coreRevision": setup["source"]["coreRevision"],
        "wasmSha256": setup["wasm"]["sha256"],
        "sampleSha256": setup["sampleSha256"],
        "calls": calls,
        "archive": saved["files"][0],
    }


def collect_upgrade(folder, setup):
    before = read(folder, "upgrade-before")
    after = read(folder, "upgrade-after")
    require(
        before["url"] == after["url"] == "https://pvsspw.cbnv.me/#/diagnostics"
        and before["sw"] == after["sw"] == setup["origin"] + "/coi.js",
        "upgrade did not stay on the public player",
    )
    require(
        before["release"]
        != after["release"]
        == setup["source"]["sourceCommit"]
        == setup["release"]
        and after["coreRevision"].rsplit("+", 1)[0] == before["coreRevision"]
        and after["wasmSha256"] == setup["wasm"]["sha256"] != before["wasmSha256"]
        and after["coreRevision"] == setup["live"]["playback"]["revision"],
        "old and new player builds were not observed",
    )
    require(
        before["tab"] == after["tab"]
        and after["navigation"] == "reload"
        and before["originTime"] != after["originTime"],
        "expected a reload of the same tab",
    )
    library = before["library"]
    require(
        library == after["library"]
        and library["id"] == setup["title"]
        and library["recordedFiles"] == library["fileCount"] > 0
        and library["complete"]
        and library["overlayEnabled"],
        "library or rePatch changed on refresh",
    )
    stored = before["save"]
    require(
        stored["files"] == after["save"]["files"] == setup["initialSave"]["files"]
        and stored["contents"]
        == after["save"]["contents"]
        == setup["initialSave"]["contents"]
        and [
            f["name"].split("/")[-1]
            for f in stored["contents"]
            if f["name"].startswith("files/")
        ]
        == ["system.bin"],
        "old system save changed on refresh",
    )
    return {
        "from": before["release"],
        "to": after["release"],
        "origin": setup["origin"],
        "sameTab": True,
        "navigation": after["navigation"],
        "serviceWorker": after["sw"],
        "oldTimeOrigin": before["originTime"],
        "newTimeOrigin": after["originTime"],
        "oldWasmSha256": before["wasmSha256"],
        "library": library,
        "systemArchive": stored["files"][0],
    }


def collect_publication(root, runs):
    deployment = read(root, "deployment")
    commit = read(root, "commit")
    browser = json.loads((root / "public-edge.log").read_text().splitlines()[-1])
    release = deployment["head_sha"]
    wasm = browser["wasmHashes"]["threaded"]
    require(
        release == commit["sha"] == browser["sourceCommit"]
        and all(
            run["upgrade"]["to"] == release
            and run["wasmSha256"] == wasm
            and run["coreRevision"] == browser["coreRevision"]
            for run in runs
        )
        and deployment["conclusion"] == "success"
        and commit["verified"]
        and browser["origin"] == "https://pvsspw.cbnv.me"
        and browser["isolation"]
        and browser["externalRequests"] == 0
        and {c["name"] for c in browser["cores"] if c["ok"]} == {"pkg", "pkg-threads"},
        "deploy, signed source, installed player or public Edge check mismatch",
    )
    return {
        "release": release,
        "result": deployment["conclusion"],
        "workflowUrl": deployment["html_url"],
        "signatureVerified": commit["verified"],
        "coreRevision": browser["coreRevision"],
        "threadedWasmSha256": wasm,
        "browserChecks": {
            "isolation": browser["isolation"],
            "cores": browser["cores"],
            "externalRequests": browser["externalRequests"],
        },
    }


def collect_touch(folder, desktop, sample):
    setup = read(folder, "setup")
    write, load = (read(folder, n) for n in ("select-slot", "load-choice"))
    slot = int(write["selected"])
    require(
        setup["release"] == desktop["upgrade"]["to"]
        and setup["sampleSha256"] == sample
        and setup["wasm"]["sha256"] == desktop["wasmSha256"]
        and setup["mode"] == "webgl2"
        and not setup["adapter"]["software"],
        "touch emulation used a different player or game",
    )
    require(
        [r["id"] for r in write["slots"]] == list(range(8))
        and [r["id"] for r in load["slots"]] == [slot]
        and int(load["selected"]) == slot,
        "touch save and load choices differ",
    )
    reopen = read(folder, "fresh-doc")
    before, after = reopen["before"], reopen["after"]
    require(
        before["originTime"]
        == write["originTime"]
        != load["originTime"]
        == after["originTime"]
        and before["profile"] == after["profile"]
        and before["files"] == after["files"],
        "touch save must survive a new tab",
    )
    name = f"game{slot:04d}.bin"
    progress = next(f for f in before["contents"] if f["name"].endswith("/" + name))
    require(
        progress in read(folder, "after-load")["contents"]
        and not any(
            f["name"].endswith("/" + name) for f in setup["initialSave"]["contents"]
        )
        and not read(folder, "session")["errors"],
        "missing touch-written progress",
    )
    log = (folder / "run.log").read_text()
    save_record = f"sceAppUtilSaveDataDataSave file path=savedata0:/{name} size={progress['bytes']}"
    restored = f"restoring {before['files'][0]['bytes']} bytes for PCSG00214"
    require(
        save_record in log
        and restored in log[log.index(save_record) :]
        and "operation=2 slots=1" in log[log.index(restored) :],
        "missing guest touch round trip",
    )
    contacts = []
    for label, origin in (
        ("write-input", before["originTime"]),
        ("load-input", after["originTime"]),
    ):
        trace = read(folder, label)
        require(
            trace["points"] >= 1
            and trace["originTime"] == origin
            and trace["viewport"] == [844, 390],
            "wrong touch document or viewport",
        )
        events = trace["events"]
        require(
            len(events) % 2 == 0
            and sum(e["type"] == "pointerdown" and e["control"] == "ok" for e in events)
            == 3,
            "expected exactly three distinct confirmations",
        )
        for down, up in zip(events[::2], events[1::2], strict=True):
            require(
                down["trusted"]
                and up["trusted"]
                and down["type"] == "pointerdown"
                and up["type"] == "pointerup"
                and down["pointer"] == up["pointer"] == "touch"
                and down["control"] == up["control"],
                "incomplete or non-touch contact",
            )
            contacts.append(
                {
                    "document": label,
                    "control": down["control"],
                    "ms": round(up["at"] - down["at"], 1),
                }
            )
    images = [folder / (name + ".jpg") for name in ("chapters", "prologue-loaded")]
    # On the 844 × 390 landscape viewport this crop covers the selected row and its illustration.
    with Image.open(images[0]) as a, Image.open(images[1]) as b:
        require(a.size == b.size == (844, 390), "unexpected touch image sizes")
        box = (152, 76, 690, 260)
        left, right = a.convert("RGB").crop(box), b.convert("RGB").crop(box)
        distance = sum(ImageStat.Stat(ImageChops.difference(left, right)).mean) / 3
        require(
            max(ImageStat.Stat(left).stddev) > 30 and distance < 3,
            "different or blank prologue images",
        )
    return {
        "mode": "desktop-touch-emulation",
        "browser": setup["browser"],
        "viewport": [844, 390],
        "surface": setup["live"]["size"],
        "slot": slot,
        "progress": progress,
        "archive": before["files"][0],
        "oldTimeOrigin": before["originTime"],
        "newTimeOrigin": after["originTime"],
        "chapter": "わたしのはじまり",
        "contacts": contacts,
        "imageSha256": [hashlib.sha256(p.read_bytes()).hexdigest() for p in images],
        "meanImageDifference": round(distance, 3),
    }


def collect(folder, sample, reference):
    setup = read(folder, "setup")
    slot_view = read(folder, "select-slot")
    slot = int(slot_view["selected"])
    name = f"game{slot:04d}.bin"
    load_view = read(folder, "load-slot")
    require(
        setup["title"] == "PCSG00214" and setup["sampleSha256"] == sample,
        "different game input",
    )
    knobs = setup["live"]["knobs"]
    require(
        knobs["VITASLOP_SMP_WORKERS"] == "3"
        and knobs["VITASLOP_GPU_BUDGET"] == "1"
        and setup["live"]["size"] == [960, 544]
        and setup["live"]["audio"] == "running",
        "wrong player settings",
    )
    if setup["source"]["testBuild"]:
        require(
            not setup["initialSave"]["files"],
            "local game must start with an empty save profile",
        )
        upgrade = None
    else:
        upgrade = collect_upgrade(folder, setup)
    require(
        not setup["adapter"]["software"]
        and setup["adapter"]["mode"]
        == {"webgl2": "webgl2", "webgpu": "compatibility"}[setup["mode"]],
        "profile or renderer mismatch",
    )
    require(not read(folder, "session")["errors"], "browser reported errors")
    require(
        [row["id"] for row in slot_view["slots"]] == list(range(8)), "fresh save picker"
    )
    require(
        [row["id"] for row in load_view["slots"]] == [slot]
        and int(load_view["selected"]) == slot,
        "reopened picker did not offer the saved slot",
    )
    reopen = read(folder, "fresh-doc")
    before, after = reopen["before"], reopen["after"]
    require(
        before["originTime"]
        == slot_view["originTime"]
        != load_view["originTime"]
        == after["originTime"],
        "the new tab must have a distinct document",
    )
    require(
        len(before["files"]) == 1
        and before["files"] == after["files"] == read(folder, "before-close")["files"]
        and before["profile"] == after["profile"],
        "archive changed across close and reopen",
    )
    progress = next(f for f in before["contents"] if f["name"].endswith("/" + name))
    require(
        progress in read(folder, "after-load")["contents"],
        "progress bytes missing after in-game LOAD",
    )
    log = (folder / "run.log").read_text()
    # Store only diagnostics relevant to the game-owned choice and write. Guest pointers and bytes are omitted.
    patterns = (
        re.compile(r"Save trace (\d+) .*?vitaslop::savedialog: (.+)$"),
        re.compile(
            r"Save trace (\d+) .*?(sceAppUtilSaveDataDataSave file path=savedata0:/[\w.]+ size=\d+)"
        ),
        re.compile(r"Save trace (\d+) .*?(restoring \d+ bytes for PCSG00214)"),
    )
    events = []
    for line in log.splitlines():
        for pattern in patterns:
            if match := pattern.search(line):
                events.append({"epochMs": int(match[1]), "event": match[2]})
                break
    messages = [e["event"] for e in events]
    restored_archive = f"restoring {before['files'][0]['bytes']} bytes for PCSG00214"
    loaded = next(i for i, msg in enumerate(messages) if msg == restored_archive)
    selected = next(
        i
        for i, msg in enumerate(messages)
        if re.search(rf"mode=2 result=0 slot={slot} button=0$", msg)
    )
    require(
        any("operation=1 slots=8" in msg for msg in messages[:selected])
        and any(
            f"/{name} size={progress['bytes']}" in msg
            for msg in messages[selected:loaded]
        ),
        "missing guest save choice or write",
    )
    require(
        any("operation=2 slots=1" in msg for msg in messages[loaded:])
        and any(
            re.search(rf"mode=2 result=0 slot={slot} button=0$", msg)
            for msg in messages[loaded:]
        ),
        "missing guest LOAD result",
    )
    screens = {
        k: chapter_screen(folder / (k + ".jpg")) for k in ("unlocked", "loaded-chapter")
    }
    for screen in screens.values():
        rgb = bytes.fromhex(screen["rgb"])
        error = sum(abs(a - b) for a, b in zip(rgb, reference, strict=True)) / len(rgb)
        require(error < 8, f"chapter image mismatch: {error:.2f} in {folder}")
        screen["meanRgbError"] = round(error, 3)
    control = read(folder, "control-proof")
    require(
        control["peak"] >= 12 and abs(sum(control["end"]) - sum(control["base"])) < 10,
        "missing jump and landing",
    )
    return {
        "mode": setup["mode"],
        "browser": setup["browser"],
        "renderer": setup["glRenderer"],
        "coreRevision": setup["source"]["coreRevision"],
        "wasmSha256": setup["wasm"]["sha256"],
        "overlaySha256": setup["overlayHash"],
        "slot": slot,
        "saveSlotIds": [s["id"] for s in slot_view["slots"]],
        "loadSlot": load_view["slots"][0],
        "archive": before["files"][0],
        "progress": progress,
        "profile": before["profile"],
        "beforeTimeOrigin": before["originTime"],
        "afterTimeOrigin": after["originTime"],
        "control": control,
        "guestEvents": events,
        "chapter": CHAPTER,
        "screens": screens,
        **({"upgrade": upgrade} if upgrade else {}),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "root",
        type=Path,
        help="directory containing fight-final-webgl2 and fight-final-webgpu",
    )
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    bench = Path(__file__).resolve().parent
    sample = read(bench, "sample.lock")["PCSG00214.zip"]["sha256"]
    reference = bytes.fromhex(
        re.search(
            r"chapter2:'([a-f0-9]{144})'", (bench / "pages-battle.mjs").read_text()
        )[1]
    )
    runs = [
        collect(args.root / ("fight-final-" + m), sample, reference)
        for m in ("webgl2", "webgpu")
    ]
    require(
        all(
            runs[0][key] == runs[1][key]
            for key in (
                "wasmSha256",
                "coreRevision",
                "overlaySha256",
                "browser",
                "renderer",
            )
        ),
        "backends ran different core builds",
    )
    require(
        all(("upgrade" in r) == ("upgrade" in runs[0]) for r in runs),
        "mixed local and public runs",
    )
    record = {
        "site": "public-upgrade" if "upgrade" in runs[0] else "local-static",
        "physicalAndroid": False,
        "sampleSha256": sample,
        "runs": runs,
    }
    if "upgrade" in runs[0]:
        record["publication"] = collect_publication(args.root, runs)
        if (args.root / "touch").is_dir():
            record["desktopTouch"] = collect_touch(args.root / "touch", runs[0], sample)
    baseline = collect_baseline(args.root)
    if baseline:
        require(
            baseline["sampleSha256"] == sample
            and runs[0]["coreRevision"].rsplit("+", 1)[0] == baseline["coreRevision"],
            "different old source or game",
        )
        record["baseline"] = baseline
    args.out.write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()

"""Render the checked-in comparison from the selected, device-labelled trials."""
import json
import re
from urllib.parse import parse_qs, urlsplit
from prepare import ROOT, sha


def json_file(path):
    return json.loads(path.read_text())


def cell(text):
    return str(text).replace("|", "／").replace("\n", " ")


def reviewed_picture(results, run, review):
    path = results / review["image"]
    if sha(path) != review["sha256"]:
        raise ValueError("Reviewed screenshot fingerprint mismatch: " + str(path))
    if path.name.startswith("game-"):
        capture = next(c for c in run["gameCaptures"] if c["file"] == path.name)
        elapsed = round(capture["time"] - run["probe"]["started"])
    elif path.name == "first-observed.png":
        captured = run.get("firstObservedCapture")
        if not captured:
            return f"[已确认 · {review['scene']}（截图未单独计时）]({review['image']})"
        elapsed = captured["capturedMs"]
    elif "screenCaptures" in run:
        elapsed = next(c["capturedMs"] for c in run["screenCaptures"] if c["file"] == path.name)
    else:
        elapsed = int(re.fullmatch(r"canvas-(\d+)ms\.png", path.name).group(1))
    return f"[{elapsed / 1000:.3f} 秒取样 · {review['scene']}]({review['image']})"


def battle_comparison(results, record, sample, policy_record=None):
    run = json_file(results / record)
    if (run["sampleSha256"] != sample["PCSG00214.zip"]["sha256"]
            or run["scene"] != "PCSG00214-first-battle-idle-v1" or run["deviceClass"] != "desktop"
            or run["channel"] != "msedge" or not run["headless"]):
        raise ValueError("Wrong battle fixture, scene or browser")
    arms = dict(run["arms"])
    labels = {"single": "单线程", "multi": "多线程 · 固定 3 个"}
    assessment = run["assessment"]
    evidence = [f'[固定模式战斗记录]({record})', f'[OP 原始记录]({run["opEvidence"]})']
    if policy_record:
        policy = json_file(results / policy_record)
        if any(policy[k] != run[k] for k in ("titleId", "sampleSha256", "scene", "deviceClass")):
            raise ValueError("Thread policy run used a different fixture")
        auto = policy["battle"]
        if not 2 <= auto["guestWorkers"] <= 6 or auto["wasmSha256"] != arms["multi"]["wasmSha256"]:
            raise ValueError("Unexpected automatic guest pool or core binary")
        arms["auto"] = auto
        labels["auto"] = f'多线程 · CPU 测速初选 {auto["guestWorkers"]} 个'
        assessment = policy["assessment"]
        evidence.append(f'[自动线程启动核验与战斗记录]({policy_record})')
    boot = json_file(results / run["opEvidence"])["bootTiming"]
    waits = {
        "single": [r["panelToOpMs"] for r in boot["singleWorkerRuns"]],
        "multi": [r["panelToOpMs"] for r in boot["runs"] if r["arm"] == "fixed-build-boot-tuning-disabled"],
    }
    lines = ["## 桌面无头 Edge · 第一场可控战斗", "",
             f'{run["browser"]}，{run["adapter"]}。'
             '「わたしのはじまり」第一階層，目标为击败全部使魔。各轮均在出生点确认小圆原地起跳、落地，随后静置 600 秒。',
             "",
             "此前修复版的两种模式都在载入战斗时中断。本表各组使用同一份追加补丁，修正 ARM 跳转表识别和协程等待内核线程信号时的唤醒。"
             f' [载入故障记录]({run["baselineEvidence"]})',
             "", "| Vitaslop 模式 | 实际画面 FPS | 中央区域 FPS | 提交次数/秒 | 重复画面占比 | 画面更新时间间隔 P95 | 此前系统提示至 OP 彩色画面 |",
             "|---|---:|---:|---:|---:|---:|---|"]
    previous = None
    for mode, label in labels.items():
        arm = arms[mode]
        if previous and (any(arm[k] != previous[k] for k in ("browserVersion", "revision", "gpu", "surface", "overlaySha256"))
                         or any(arm["measurement"][k] != previous["measurement"][k] for k in ("width", "height", "format"))
                         or previous["measurement"]["startEpochMs"] + 600000 > arm["measurement"]["startEpochMs"]):
            raise ValueError("Battle runs must use matching conditions in non-overlapping windows")
        previous = arm
        m = arm["measurement"]
        threaded_worker = parse_qs(urlsplit(arm["worker"]).query).get("smp") == ["1"]
        if (arm["sampleSha256"] != run["sampleSha256"]
                or arm["controlVerified"] is not True or arm["sceneReviewed"] is not True
                or arm["smp"] != int(mode != "single") or threaded_worker != (mode != "single")
                or m["status"] != "complete"
                or m["seconds"] != 600 or len(m["minutes"]) != 10
                or m["submissions"] <= 0 or m["duplicates"] + m["changed"] != m["submissions"]
                or not 0 < m["centerChanged"] <= m["changed"] <= m["submissions"]
                or any(sum(b[k] for b in m["minutes"]) != m[k] for k in ("submissions", "changed", "centerChanged"))):
            raise ValueError("Incomplete or inconsistent battle observation: " + mode)
        if sha(results / arm["evidence"]) != arm["evidenceSha256"]:
            raise ValueError("Reviewed battle images have changed: " + mode)
        op = "、".join(f"{ms / 1000:.1f}" for ms in waits[mode]) + " 秒" if mode in waits else "本轮未计时"
        lines.append(f'| [{label}]({arm["evidence"]}) | **{m["changed"]/600:.2f}** | '
                     f'{m["centerChanged"]/600:.2f} | {m["submissions"]/600:.2f} | '
                     f'{100*m["duplicates"]/m["submissions"]:.1f}% | {m["p95ChangeGapMs"]:.1f} ms | {op} |')
    lines.extend(["", assessment, "",
                  "实际画面 FPS 按游戏输出中 RGB 像素发生变化的帧数除以 600。中央区域取宽、高各一半，避开边缘 HUD。"
                  f'各组均按原生上限输出，实测纹理为 {run["arms"]["single"]["measurement"]["width"]}×'
                  f'{run["arms"]["single"]["measurement"]["height"]}。'
                  "OP 等待时间沿用此前版本的逐次截图记录，起点为最后一个厂商标志之后的系统数据提示。"
                  + ' ' + ' · '.join(evidence),
                  "", "| 每分钟实际画面 FPS | " + " | ".join(str(i) for i in range(1, 11)) + " |",
                  "|---|" + "---:|" * 10])
    for mode, label in labels.items():
        minutes = arms[mode]["measurement"]["minutes"]
        lines.append("| " + label + " | " + " | ".join(f'{b["changed"]/60:.2f}' for b in minutes) + " |")
    return lines


def fsr_comparison(results, record, sample):
    run = json_file(results / record)
    if (run["sampleSha256"] != sample["PCSG00214.zip"]["sha256"]
            or run["scene"] != "PCSG00214-first-battle-idle-v1" or run["deviceClass"] != "desktop"
            or run["channel"] != "msedge" or not run["headless"]):
        raise ValueError("Wrong FSR fixture, scene or browser")
    sf = run["sameFrameEvidence"]
    for img_key, sha_key in (("offImage", "offSha256"), ("onImage", "onSha256"), ("zoomImage", "zoomSha256")):
        if sha(results / sf[img_key]) != sf[sha_key]:
            raise ValueError("Reviewed FSR same-frame image changed: " + sf[img_key])
    arms = run["arms"]
    off, on = arms["off"], arms["on"]
    if (any(off[k] != on[k] for k in ("browserVersion", "revision", "gpu", "surface", "overlaySha256", "wasmSha256", "guestWorkers"))
            or any(off["measurement"][k] != on["measurement"][k] for k in ("width", "height", "format"))
            or off["measurement"]["width"] < 960 or off["measurement"]["height"] < 544
            or off["measurement"]["width"] * off["measurement"]["height"] <= 960 * 544
            or off["measurement"]["startEpochMs"] + 600000 > on["measurement"]["startEpochMs"]):
        raise ValueError("FSR arms must use matching upscaled conditions in non-overlapping windows")
    out_w, out_h = off["measurement"]["width"], off["measurement"]["height"]
    labels = [("off", "FSR 1 关（present-scale）", sf["offImage"]),
              ("on", "FSR 1 开（EASU + RCAS）", sf["onImage"])]
    lines = ["", f"## 桌面无头 Edge · FSR 1 空间超分对照（{out_w}×{out_h}）", "",
             f'{run["browser"]}，{run["adapter"]}，固定 {run["guestWorkers"]} 个游戏执行线程。'
             f'同一份日版 `PCSG00214` 第一场可控战斗出生点，将原生 {run["nativeStage"][0]}×{run["nativeStage"][1]} '
             f'输出放大至 {out_w}×{out_h}，先在单次 WebGPU 提交内采得同帧无损对比图，再经界面开关顺序静置采样各 600 秒。',
             "",
             "| FSR 1 状态 | 输出分辨率 | 核验 GPU 通道（600 秒内） | 实际画面 FPS | 中央区域 FPS | 重复画面占比 | 画面更新时间间隔 P95 | 同帧无损原图 |",
             "|---|---|---|---:|---:|---:|---:|---|"]
    for key, label, raw_img in labels:
        arm = arms[key]
        m = arm["measurement"]
        p = arm["passes"]
        enabled = key == "on"
        if (arm["sampleSha256"] != run["sampleSha256"]
                or arm["fsr1"] is not enabled
                or arm["controlVerified"] is not True or arm["sceneReviewed"] is not True
                or m["status"] != "complete" or m["seconds"] != 600 or len(m["minutes"]) != 10
                or m["submissions"] <= 0 or m["duplicates"] + m["changed"] != m["submissions"]
                or not 0 < m["centerChanged"] <= m["changed"] <= m["submissions"]
                or any(sum(b[k] for b in m["minutes"]) != m[k] for k in ("submissions", "changed", "centerChanged"))):
            raise ValueError("Incomplete or inconsistent FSR observation: " + key)
        if enabled:
            if not (p["fsr1-easu"] > 0 and p["fsr1-easu"] == p["fsr1-rcas"] and p["present-scale"] == 0):
                raise ValueError("FSR ON pass counts inconsistent")
            pass_desc = f'EASU {p["fsr1-easu"]} / RCAS {p["fsr1-rcas"]}（present-scale 0）'
        else:
            if not (p["present-scale"] > 0 and p["fsr1-easu"] == 0 and p["fsr1-rcas"] == 0):
                raise ValueError("FSR OFF pass counts inconsistent")
            pass_desc = f'present-scale {p["present-scale"]}（FSR 0）'
        if sha(results / arm["evidence"]) != arm["evidenceSha256"]:
            raise ValueError("Reviewed FSR battle montage changed: " + key)
        lines.append(
            f'| [{label}]({arm["evidence"]}) | {m["width"]}×{m["height"]} | {pass_desc} | '
            f'**{m["changed"]/600:.2f}** | {m["centerChanged"]/600:.2f} | '
            f'{100*m["duplicates"]/m["submissions"]:.1f}% | {m["p95ChangeGapMs"]:.1f} ms | '
            f'[1440×816 原图]({raw_img}) |'
        )
    lines.extend(["", run["assessment"], "",
                  f'[2× 同帧细节放大对比]({sf["zoomImage"]}) · [FSR 关原图]({sf["offImage"]}) · '
                  f'[FSR 开原图]({sf["onImage"]}) · [原始记录与逐分钟数据]({record})',
                  "", "| 每分钟实际画面 FPS（1440×816） | " + " | ".join(str(i) for i in range(1, 11)) + " |",
                  "|---|" + "---:|" * 10])
    for key, label, _ in labels:
        minutes = arms[key]["measurement"]["minutes"]
        lines.append("| " + label + " | " + " | ".join(f'{b["changed"]/60:.2f}' for b in minutes) + " |")
    return lines


def save_dialog_comparison(results, record, sample):
    data = json_file(results / record)
    runs = {run["mode"]: run for run in data["runs"]}
    if (data["site"] != "local-static" or data["sampleSha256"] != sample["PCSG00214.zip"]["sha256"]
            or set(runs) != {"webgl2", "webgpu"} or data["physicalAndroid"]):
        raise ValueError("Unexpected game, site or device in save dialog comparison")
    first = runs["webgl2"]
    labels = {"webgl2": "桌面 RTX · 硬件 WebGL2", "webgpu": "桌面 RTX · 兼容模式 WebGPU"}
    lines = ["## 首战后存档与关页读回", "",
             f'本地纯静态候选版，Playwright 无头 Edge {first["browser"]}、RTX 5070 Ti Laptop。'
             '两种后端各从空浏览器配置导入同一份日版游戏和 rePatch，固定原排行、3 个游戏线程、'
             '150 ms GPU 队列规则和 960×544 原生输出。两轮都验证了起跳、落地，并实际打完首战。', '',
             '| 环境与版本 | 战后游戏内 SAVE | 关页、同源新标签页重开 | 从标题执行游戏内 LOAD |',
             '|---|---|---|---|']
    for mode, label in labels.items():
        run = runs[mode]
        if (run["wasmSha256"] != first["wasmSha256"] or run["beforeTimeOrigin"] == run["afterTimeOrigin"]
                or run["slot"] != run["loadSlot"]["id"]):
            raise ValueError("Unverified save or reopen for " + mode)
        name = run["progress"]["name"].split("/")[-1]
        lines.append(f'| {label} · 本地候选版 | {len(run["saveSlotIds"])} 个可选槽，选槽 {run["slot"]}，写入 '
                     f'`{name}` {run["progress"]["bytes"]:,} B | {run["archive"]["bytes"]:,} B，'
                     f'关页前后 SHA-256 一致 | 读回槽 {run["slot"]}，章节选择恢复到「{run["chapter"]}」 |')
    lines.extend(['| Android 实体手机 · Edge | 待真机实测 | 待真机实测 | 待真机实测 |',
                  '| 桌面 Edge · 手机触摸模拟 | 已验触控布局和合成存档备份 | 本轮未跑游戏内读档 | 待实测 |', '',
                  '战后最后一段剧情转场时，游戏在黑色背景上请求存档槽。确认写入后，两组都显示了序章中新解锁的第二项。'
                  '关页后只在同一浏览器配置与来源重新启动，通过游戏标题的 START 选择该槽、确认读取。'
                  '新文档的游戏画面再次高亮同一项，进度文件的摘要也与保存时一致。', ''])
    if old := data.get("baseline"):
        calls = old["calls"]
        lines.extend([f'旧版另做了本地调用跟踪。在第 {calls[0]["frame"]} 帧打开 SAVE 槽列表，'
                      f'第 {calls[-1]["frame"]} 帧就返回整个对话框已结束，游戏随即执行 Term，未调用 GetResult 取槽号。'
                      f'当时存档包为 {old["archive"]["bytes"]:,} B，游戏文件只有 `system.bin`。'
                      '本次修复分别维护整个对话框和当前步骤的状态，等玩家作出选择后才由游戏取回槽号。', ''])
    lines.extend([f'本轮多线程 Wasm 的 SHA-256 为 `{first["wasmSha256"]}`。'
                  '本节记录桌面硬件上的存读档验证。'
                  f' [存读档事件、文件摘要与画面指纹]({record}) · '
                  '[复测方法](../repo-docs/modules/benchmark-and-workbench.md#游戏内存档与关页读回)', ''])
    return lines


def save_commit_comparison(results, record, sample):
    data = json_file(results / record)
    if data["site"] != "local-static" or data["sampleSha256"] != sample["PCSG00214.zip"]["sha256"] or data["physicalAndroid"]:
        raise ValueError("wrong save commit environment")
    runs = data["trials"]
    lines = ["## 保存完成即关页与已有槽覆盖", "",
             f'同一份日版游戏，桌面 RTX 5070 Ti Laptop，Playwright 无头 Edge {data["browser"]}，'
             '原排行、3 个游戏线程、150 ms 队列规则。基线在本地重新构建，使用公网 '
             f'`{data["baselinePatchStackPublicCommit"][:7]}` 的补丁栈。以下各组均在本地纯静态站运行。', "",
             '四次 WebGL2 测试各从同一份首战后槽 4 的浏览器配置副本开始，另存到空槽 1。'
             '采集器观察到「保存完成」，等页面得到一次绘制机会，随即关页，从同源新标签页进入游戏标题 LOAD。', "",
             "| 硬件 WebGL2 · 每项一次 | 浏览器写入提示持续 | 完成提示相对最后一次 OPFS 写入回执 | 提示出现至请求关页 | 新标签页的结果 |",
             "|---|---:|---|---:|---|"]
    for key, label in (("old-natural","基线 · 正常写入"), ("new-natural","修复版 · 正常写入"),
                       ("old-delay","基线 · 人为延后 1,200 ms"), ("new-delay","修复版 · 人为延后 1,200 ms")):
        row = runs[key]
        delta = row["completionMinusCommitMs"]
        relative = "关页前未收到回执" if delta is None else f'{"提前" if delta < 0 else "晚于回执"} {abs(delta):.1f} ms'
        wait = '无此提示' if row["waitingMs"] is None else f'{row["waitingMs"]:,.1f} ms'
        offered = "、".join(map(str, row["offered"]))
        loaded = "，实读槽 1 恢复首战后章节" if row.get("loaded") else ""
        lines.append(f'| {label} | {wait} | {relative} | {row["closeAfterCompletionMs"]:.1f} ms | LOAD 列出槽 {offered}{loaded} |')
    step_ms = runs["touch-slots"]["touch"]["stepContactMs"]
    lines += ["", '另在游戏里先存序章起点到槽 0，再实际打完首战并写入槽 4。'
              '两个进度文件各 14,143 B，整包 34,150 B。下列三组分别使用这份双槽存档的独立副本。', "",
              "| 环境 | 关页前验证 | 新标签页实际读回 | 另一槽 |", "|---|---|---|---|",
              "| 桌面 · 硬件 WebGL2 | 在槽 4 的覆盖提示点「否」，整包摘要一致。重开读槽 4 后确认覆盖槽 0 | 槽 0 显示首战解锁的「いつかの１ヶ月間」 | 槽 4 摘要一致 |",
              "| 桌面 · 兼容模式 WebGPU | 用序章覆盖槽 4，在实际写入时注入配额错误。界面提示重试，旧整包摘要一致。解除故障后点「重试保存」 | 槽 4 恢复序章起点「わたしのはじまり」 | 槽 0 摘要一致 |",
              f"| 桌面 Edge · 844×390 触摸模拟 · 硬件 WebGL2 | 触屏取消覆盖槽 4，整包摘要一致。三次逐槽点按各持续 {min(step_ms):.0f}–{max(step_ms):.0f} ms，每次移动一项。确认将首战后进度覆盖到槽 0 | LOAD 默认指向槽 4，点一次上一槽，实读槽 0 恢复首战后章节 | 槽 4 摘要一致 |",
              "| Android 实体手机 · Edge | 待真机实测 | 待测 | 待测 |", "",
              '延迟与配额错误均由采集器加在浏览器 OPFS 临时文件替换正式存档的步骤。回执时间来自实际文件操作，'
              '提示时间来自页面 DOM，采集器等两次动画帧回调后关页。这轮测量用于核对先后顺序，每项只有一次样本。', "",
              f'[逐次写入事件、文档时间原点、槽位摘要与章节画面指纹]({record}) · '
              '[采集与复核步骤](../repo-docs/modules/benchmark-and-workbench.md#验证保存完成即关页)', ""]
    return lines



def save_handoff_comparison(results, record, sample):
    data = json_file(results / record)
    if data["site"] != "local-static" or data["physicalAndroid"] or data["sampleSha256"] != sample["PCSG00214.zip"]["sha256"]:
        raise ValueError("wrong save handoff environment")
    runs = data["trials"]
    lines = ["## 跨标签页存档交接与配置隔离", "",
             f'Playwright 无头 Edge {data["browser"]}，RTX 5070 Ti Laptop，原排行、3 个游戏线程、150 ms 队列规则。'
             '对照的是上一轮本地九补丁版和这次本地候选版。候选站只提供静态文件。每组从同一份日版游戏、同一份双槽存档的独立副本开始，各跑一次。', "",
             '槽 0 是序章起点，槽 4 是首战后的进度。A 页从槽 4 读入、准备另存到槽 2 时，'
             '在同源 B 页尝试启动游戏和恢复一份含槽 1、4 的真实导出备份。表中「隐藏」均为测试脚本在指定页面隐藏 Web Locks API。', "",
             "| 环境与版本 | A / B 页的 Web Locks | A 游玩时 B 启动 / 恢复 | A 保存并离开后 | 游戏 LOAD 实际验证 |",
             "|---|---|---|---|---|"]
    for key, label in (("old-native", "桌面 WebGL2 · 上一轮"), ("old-missing", "桌面 WebGL2 · 上一轮"),
                       ("new-native", "桌面 WebGL2 · 修复版"), ("new-missing", "桌面 WebGL2 · 修复版"),
                       ("new-mixed", "桌面兼容 WebGPU · 修复版"), ("new-touch", "桌面横屏触摸模拟 · WebGL2 修复版")):
        row = runs[key]
        locks = " / ".join("可用" if flag else "隐藏" for flag in row["windowWebLocks"])
        offered = "、".join(map(str, row["finalLoadSlots"]))
        if "lostRestoredSlot" in row:
            result = f'新页只列出槽 {offered}，恢复过的槽 {row["lostRestoredSlot"]} 消失'
            attempts, release = "启动未测 / 显示恢复成功", "A 保存槽 2 后关页重开"
        else:
            attempts = "均拦住，恢复确认框未出现"
            release = ("A 直接关页" if row["release"] == "close" else "A 从菜单退出") + "，原 B 页接手"
            result = "B 读槽 2 显示首战后章节"
            if "reopened" in row:
                result += f'。B 另存槽 3，重开实读为序章起点。最终槽 {offered}'
        lines.append(f"| {label} | {locks} | {attempts} | {release} | {result} |")
    touch = runs["new-touch"]["touch"]
    lines += ["| Android 实体手机 · Edge | 待测 | 待测 | 待测 | 暂无真机 |", "",
              '四组修复版中，B 写入槽 3 前后，A 的槽 2 和原有槽 0、4 的文件摘要均一致。读回的两张章节插图分别对应'
              '「いつかの１ヶ月間」和「わたしのはじまり」。'
              f'其中桌面 844×390 触摸模拟的游戏画面为 {"×".join(map(str, runs["new-touch"]["output"]))}，记录到 {sum(touch["gameContactsByDocument"])} 次游戏内触控，'
              f'逐槽触控共 {len(touch["stepHoldMs"])} 次，按住 {min(touch["stepHoldMs"]):.0f}–{max(touch["stepHoldMs"]):.0f} ms，每次移动一项。', "",
              "| 命名配置的独立复测 · 桌面 Edge | 在 handoff-test 恢复备份后 | 确认删除该配置的本作存档，刷新后 |",
              "|---|---|---|"]
    for name, label in (("baseline", "上一轮本地版"), ("candidate", "修复版")):
        deleted = data["profileDeletion"][name]["deleted"]
        outcome = ("默认配置整包摘要一致，handoff-test 已删除" if deleted["default"] and deleted["named"] is None
                   else "默认配置被误删，handoff-test 仍在")
        lines.append(f"| {label} | 默认配置保有槽 0、4，命名配置为槽 1、4 | {outcome} |")
    lines += ["", "另用独立的 Edge 界面测试，让一页仅能用 Web Lock 和异步文件写入，另一页仅能用同步文件句柄。"
              "互换持锁方后，均在前一页释放后才能接手。另在能力检测期间填写配置名，检测结束后表单保留了输入。", "",
              f'[逐页存档摘要、实际 LOAD 槽位和章节画面指纹]({record}) · '
              '[采集与重算步骤](../repo-docs/modules/benchmark-and-workbench.md#复测跨标签页存档交接)', ""]
    return lines



def save_discard_comparison(results, record, sample):
    data = json_file(results / record)
    if data["site"] != "local-static" or data["physicalAndroid"] or data["sampleSha256"] != sample["PCSG00214.zip"]["sha256"]:
        raise ValueError("wrong tab discard environment")
    trials = data["trials"]
    lines = ["## Edge 丢弃后台标签页后读档", "",
             f'Playwright 无头 Edge {data["browser"]}，RTX 5070 Ti Laptop。使用本地静态站、原排行、3 个游戏线程与 150 ms 规则。'
             '每种环境在改动前后各测一次，每轮从同一份含槽 0、4 的独立配置开始。游戏从槽 4 读入首战后的进度，另存到空槽 2。', "",
             '看到「保存完成」以后，用 Edge 的标签页接口丢弃后台游戏页。每轮都在 Edge 管理页看到 `unloaded` 和丢弃计数加一。'
             '切回原窗口的同一标签位置后，会话标记保留，文档时间原点更新，`document.wasDiscarded` 为真。随后从工作台重新启动游戏，在标题菜单选择 LOAD。', "",
             '| 环境 | 上轮本地版读回 | 本次候选版读回 | 保存完成、切回、LOAD 后的归档 | 本次切回工作台的提示 |',
             '|---|---|---|---|---|']
    labels = {'gl': '桌面硬件 WebGL2', 'gpu': '桌面兼容模式 WebGPU',
              'touch-gl': '桌面横屏触摸模拟 · WebGL2', 'touch-gpu': '桌面横屏触摸模拟 · 兼容 WebGPU'}
    for key, label in labels.items():
        old, new = (trials[version][key] for version in ('baseline', 'candidate'))
        matching = all(len(set(r['archiveSha256'].values())) == 1 for r in (old, new))
        if not matching or not all(r['pictures']['restored']['chapter'] == 'late' for r in (old, new)):
            raise ValueError('incomplete discard recovery: ' + key)
        lines.append(f'| {label} | 槽 {old["loadedSlot"]}，首战后 | 槽 {new["loadedSlot"]}，首战后 | '
                     f'两轮各自三次 SHA-256 一致，{new["archiveBytes"]:,} 字节 | 提示重新启动和游戏内读档 |')
    lines += ['| Android 实体手机 · Edge | 待真机验证 | 待真机验证 | 待真机验证 | 待真机验证 |', '',
              '四种环境的 LOAD 都列出槽 0、2、4。选槽 2 后，章节插图匹配「いつかの１ヶ月間」，原有槽 0、4 的文件摘要与起始档一致。'
              '横屏两组使用 844×390 的桌面触摸视口，选槽与确认均记录到可信触摸事件。', '',
              f'上轮本地版重新激活后显示「{trials["baseline"]["gl"]["lifecycle"]["status"]}」。本次候选版提示浏览器已回收后台游戏页，并说明重新启动后可以在游戏内读档。'
              '额外用桌面 WebGL2 做了两次对照，分别正常刷新游玩页和丢弃空闲工作台。两次均回到普通就绪提示。'
              '本轮由测试扩展主动触发浏览器回收。隔离 Linux 内存压力的结果见上节，Android 的进程回收仍待真机验证。', '',
              f'[逐轮丢弃计数、存档摘要与章节画面指纹]({record}) · '
              '[采集与重算步骤](../repo-docs/modules/benchmark-and-workbench.md#复测-edge-丢弃后台游戏页后的读档)', '']
    return lines



def graphics_pipeline_comparison(results, record, sample):
    data = json_file(results / record)
    old, trials = data["baseline"], data["trials"]
    if (data["site"] != "local-static" or data["physicalAndroid"] or data["desktopTouchEmulation"]
            or data["sampleSha256"] != sample["PCSG00214.zip"]["sha256"] or data["titleId"] != sample["titleId"]
            or trials["virgl"]["backend"] != "webgl2" or trials["desktop"]["backend"] != "compatibility"):
        raise ValueError("wrong graphics pipeline comparison")
    lines = ["## WebGPU 纹理管线与自动回退", "",
             (f'Playwright 无头 Edge {data["browser"]}，同一份日版《战斗的五芒星》与 rePatch。'
              f'两组使用相同的静态候选版、原排行、{data["gameThreads"]} 个游戏线程和 {data["queueLagRuleMs"]} ms 规则。'
              '两台 Edge 都开放兼容 WebGPU，由网页选择后端。'), "",
             "| 环境与版本 | 实际后端 | 纹理管线（无符号除法 / 右移对照） | 日文告知截图 | 两张不同 OP 截图 | 游戏内 LOAD |",
             "|---|---|---|---:|---|---|",
             (f'| Intel virgl · Linux 虚拟机 · 修复前 | 兼容 WebGPU | 核心编译失败 / 上轮未测 | 中央区域全黑 | '
              f'等待 {old["waitSeconds"]} 秒仍无可辨识片头 | 能弹出选槽框，游戏画面仍黑 |')]
    for group, label, backend in [("virgl", "Intel virgl · Linux 虚拟机", "自动转硬件 WebGL2"),
                                  ("desktop", "RTX 5070 Ti Laptop · Linux 桌面直连", "兼容 WebGPU")]:
        row = trials[group]
        p = row["pictureEvidence"]
        controls = ("通过 / 通过" if row["controls"]["division"]["created"]
                    else f'失败 / 通过，游戏 Worker 记录 {row["pipelineFailures"]} 次编译失败')
        lines.append(f'| {label} · 本地候选版 | {backend} | {controls} | {p["warningCapturedByMs"]/1000:.2f} 秒 | '
                     f'{p["opCapturedByMs"]/1000:.2f}、{p["nextOpCapturedByMs"]/1000:.2f} 秒 | '
                     f'槽 {row["loadedSlot"]} 读回「いつかの１ヶ月間」 |')
    lines += ["| Android 实体手机 · Edge | 待真机 | 待测 | 待测 | 待测 | 待测 |", "",
              ('截图时间从游戏开始计，表示最迟在该时刻已看见画面。OP 取样包含等待淡入的时间。'
               '本轮各环境各启动一次，未采持续帧率或桌面触摸数据。'), "",
              ('virgl 接受两段 WGSL，在创建计算管线时仅无符号除法报错。两段的差异是把 '
               '`(width + 1u) / 2u` 换成 `(width + 1u) >> 1u`。在空游戏库中直接编译上游完整的 '
               '`convert_yuv420p2_tex` 也复现同一错误，仅将该入口的宽、高两处除以二改成右移即可通过。'
               'RTX 上两个版本均通过。实际游玩沿用原 Wasm，'
               '在启动前复核这一算式，失败后在同一游戏 Worker 脚本中画点验证 WebGL2。'
               '两组都通过 SHA-256 核对浏览器内的 62 个游戏文件及 1 个覆盖文件，读档画面另与首战前、后的章节参照图比对。'), "",
              (f'[逐组结果与截图摘要]({record}) · [旧版黑屏记录](runs/{old["sourceRecord"]}) · '
               '[复测方法](../repo-docs/modules/benchmark-and-workbench.md#复测游戏纹理管线与自动回退)'), ""]
    return lines



def portable_shader_comparison(results, record, sample):
    data = json_file(results / record)
    trials = data["trials"]
    if (data["schema"] != 1 or data["site"] != "local-static" or data["physicalAndroid"]
            or data["desktopTouchEmulation"] or data["sustainedFpsMeasured"]
            or data["sampleSha256"] != sample["PCSG00214.zip"]["sha256"] or data["titleId"] != sample["titleId"]
            or data["ranking"] != "original" or data["gameThreads"] != 3 or data["queueLagRuleMs"] != 150
            or data["installed"]["count"] != 63 or set(trials) != {"virgl", "desktop", "fallback"}
            or data["drawProbeControl"]["scope"] != "startup-probe-only"
            or data["drawProbeControl"]["gameCoreUnchanged"] is not True):
        raise ValueError("wrong portable shader comparison")
    lines = ["## WebGPU 整数着色器兼容修复", "",
             (f'Playwright 无头 Edge {data["browser"]}，同一份日版《战斗的五芒星》与 rePatch。'
              '三组使用相同的修补后核心、图形选择模块、原排行、3 个游戏线程和 150 ms 队列规则。'
              'Intel virgl 与 RTX 组正常检测；负对照在同一 virgl 环境为启动探针提供上游旧版绘制着色器。'), "",
             "| 环境与检测条件 | 实际后端 | 日文告知截图 | 两张不同 OP 截图 | 游戏内 LOAD | 游戏诊断条数 / GPU 错误条数 |",
             "|---|---|---:|---|---|---:|"]
    labels = (
        ("virgl", "Intel virgl · Linux 虚拟机", "兼容 WebGPU"),
        ("desktop", "RTX 5070 Ti Laptop · Linux 桌面", "兼容 WebGPU"),
        ("fallback", "Intel virgl · 上游旧版绘制探针负对照", "自动转硬件 WebGL2"),
    )
    for group, label, backend in labels:
        row = trials[group]
        expected = "webgl2" if group == "fallback" else "compatibility"
        diagnostics = row["renderDiagnostics"]
        if (row["backend"] != expected or row["selected"]["software"] or row["source"] != "render-worker"
                or row["threadedWasmSha256"] != data["threadedWasmSha256"]
                or row["uiGraphicsSha256"] != data["uiGraphicsSha256"]
                or row["loadedSlot"] != 4 or row["chapter"] != "いつかの１ヶ月間"
                or diagnostics["reports"] <= 0 or diagnostics["errorReports"] != 0
                or row["graphicsValidationErrorsDuringGame"] != 0):
            raise ValueError("incomplete portable shader trial: " + group)
        if group == "fallback":
            if (row["webgpuFailure"] != "draw-pipeline-failed" or row["drawPipelineFailures"] <= 0
                    or row["drawControlSha256"] != data["drawProbeControl"]["sha256"]):
                raise ValueError("missing original draw-probe negative control")
        elif (row["selected"]["texturePipeline"] is not True or row["selected"]["textureChroma"] != "shift"
              or row["selected"]["drawPipeline"] is not True):
            raise ValueError("unverified portable shader selection")
        pictures = row["pictureEvidence"]
        lines.append(f'| {label} | {backend} | {pictures["warningCapturedByMs"]/1000:.2f} 秒 | '
                     f'{pictures["opCapturedByMs"]/1000:.2f}、{pictures["nextOpCapturedByMs"]/1000:.2f} 秒 | '
                     f'槽 {row["loadedSlot"]} 读回「いつかの１ヶ月間」 | '
                     f'{diagnostics["reports"]} / {diagnostics["errorReports"]} |')
    lines += ["| Android 实体手机 · Edge | 待真机 | 待测 | 待测 | 待测 | 待测 |", "",
              ('截图时间从游戏启动计，表示最迟在该时刻已确认画面。两张 OP 截图均有独立摘要且像素发生变化，'
               '槽 4 的章节画面另与首战前、后的参照图比对。每组完整采集一次启动与读档过程；'
               '持续游戏画面 FPS、Android 真机表现和桌面触摸操作待测。'), "",
              ('正常 virgl 与 RTX 组均通过 YUV 纹理转换和 GXP 绘制探针，实际游戏 Worker 使用兼容 WebGPU。'
               '负对照仅替换启动探针读取的原始 portable.wgsl；它在绘制管线检测时报错，网页自动选择硬件 WebGL2。'
               '三组游戏实际收到同一份修补后多线程 Wasm，并核对浏览器内的 62 个游戏文件及 1 个覆盖文件摘要。'), "",
              "### 实际 GPU 数值回读", "",
              "| 数值验证环境 | 完整生产计算入口编译 | 与独立 CPU 参照比较的输出 | 数值差异 | GPU 验证错误 |",
              "|---|---:|---:|---:|---:|"]
    numeric = data["numericValidation"]
    receipt = numeric["buildReceipt"]
    if (set(numeric["groups"]) != {"virgl", "desktop"}
            or receipt["threadedWasmSha256"] != data["threadedWasmSha256"]
            or "+".join([receipt["upstream"], *(patch["sha256"] for patch in receipt["patches"])])
            != data["coreRevision"]
            or numeric["testScript"]["path"] != "tests/portable-shaders.mjs"
            or set(numeric["sourceShaders"]) != {"texenc", "portable"}):
        raise ValueError("wrong numeric shader provenance")
    for group, label in [("virgl", "Intel virgl · Linux 虚拟机"), ("desktop", "RTX 5070 Ti Laptop · Linux 桌面")]:
        row = numeric["groups"][group]
        if (row["renderer"] != trials[group]["renderer"] or row["browser"] != data["browser"]
                or row["adapter"]["isFallbackAdapter"] is not False or len(row["compiledEntries"]) != 7
                or row["comparedWords"] != 1690171 or row["mismatchCount"] != 0 or row["validationErrors"] != []
                or len(row["cases"]) != 5 or sum(case["comparedWords"] for case in row["cases"]) != row["comparedWords"]
                or any(case["mismatchCount"] != 0 or case["expectedSha256"] != case["actualSha256"]
                       for case in row["cases"])):
            raise ValueError("incomplete GPU numeric evidence: " + group)
        lines.append(f'| {label} | {len(row["compiledEntries"])} / 7 | {row["comparedWords"]:,} | '
                     f'{row["mismatchCount"]} | {len(row["validationErrors"])} |')
    lines += ["",
              ('两组运行同一版本的独立数值测试，直接提交修补后的 WGSL 并回读计算结果。'
               '汇总时核对测试脚本、两份实际 WGSL、完整补丁构建收据与游戏实际加载的 Wasm 摘要。'
               '记录保留各案例输入、CPU 参照与 GPU 输出的摘要，测试回读不在生产渲染路径内。'), "",
              ('覆盖半精度舍入与打包的 253,978 个输入、全部 65,536 个 RGB565 颜色、'
               'BC3 全部 65,536 对 alpha 端点及 8 种选择值（在 16 个像素位置重复以覆盖跨字节提取），'
               '以及尾零计数和 PVRTC 坐标回绕的指定边界集。半精度案例使用原生 Float16Array 作为独立参照，'
               '再套用客体有限值饱和及带符号规范 NaN 规则。'
               '这些结果不覆盖全部 f32 位模式、完整纹理解码、ETC2 全部路径或游戏全部画面，'
               '也不代表 Android、持续 FPS 或性能结论。'), "",
              (f'[逐组后端、数值输出、实际 Wasm 响应、截图与诊断摘要]({record}) · '
               '[实际 GPU 数值测试](../tests/portable-shaders.mjs) · '
               '[汇总校验脚本](../bench/summarize-portable-shaders.py) · '
               '[此前仅靠纹理探针回退的记录](runs/edge-pentagram-graphics-pipeline.json)'), ""]
    return lines



def renderer_startup_comparison(results, record):
    data = json_file(results / record)
    if (data["schema"] != 1 or data["scope"] != "empty-library-static-startup-detection"
            or data["gameplayMeasured"] or data["navigationTimingMeasured"]
            or data["sustainedFpsMeasured"] or data["physicalAndroid"]
            or set(data["modes"]) != {"webgpu", "webgl2"}
            or data["benchmark"]["normalSamplesPerVersionAndMode"] != 1
            or data["benchmark"]["faultSamplesPerVersionAndMode"] != 2
            or data["benchmark"]["faultOrder"] != ["baseline", "candidate", "candidate", "baseline"]):
        raise ValueError("wrong renderer startup comparison")
    lines = ["## 启动检测与播放器延迟就绪", "",
             (f'Linux 桌面 RTX 5070 Ti Laptop、无头 Edge {data["browser"]}，使用隔离静态页面和全新空游戏库。'
              '对照只切换图形探测协调模块，两版沿用相同核心和多线程 Wasm。'
              '候选版先验证实际游戏渲染线程；线程已验证可用时，省去独立辅助探针。'), "",
             "| 目标后端 | 原串行检测：故障两轮均值 | 优先实际线程：故障两轮均值 | 观测耗时差 | 辅助 Worker：原版 → 候选 | 实际渲染 Worker：每轮 |",
             "|---|---:|---:|---:|---:|---:|"]
    normal = []
    for mode, label in [("webgpu", "兼容 WebGPU"), ("webgl2", "硬件 WebGL2（禁用 WebGPU）")]:
        row = data["modes"][mode]
        trials = row["trials"]
        if len(trials) != 6:
            raise ValueError("incomplete startup trials")
        for version in ("baseline", "candidate"):
            fault = [trial for trial in trials if trial["version"] == version and trial["fault"] == "silent-auxiliary"]
            ordinary = [trial for trial in trials if trial["version"] == version and trial["fault"] == "none"]
            if (len(fault) != 2 or len(ordinary) != 1
                    or abs(sum(trial["observedDetectionMs"] for trial in fault) / 2 - row["faultMeans"][version + "Ms"]) > 1e-6):
                raise ValueError("startup sample count or mean differs")
        if any(trial["rendererWorkers"] != 1 or trial["selected"]["software"]
               or trial["auxiliaryWorkers"] != (1 if trial["version"] == "baseline" else 0)
               or trial["selected"]["mode"] != ("compatibility" if mode == "webgpu" else "webgl2")
               for trial in trials):
            raise ValueError("startup backend or worker count differs")
        means = row["faultMeans"]
        lines.append(f'| {label} | {means["baselineMs"]:,.1f} ms | {means["candidateMs"]:,.1f} ms | '
                     f'{means["savedMs"]:,.1f} ms | 1 → 0 | 1 |')
        values = {trial["version"]: trial["observedDetectionMs"] for trial in trials if trial["fault"] == "none"}
        normal.append(f'{label}：原版 {values["baseline"]:.1f} ms、候选 {values["candidate"]:.1f} ms')
    lines += ["",
              ('故障条件让辅助 Worker 实际启动并收到探测请求，但不向生产检测器回复结果。'
               '原串行检测等待该 Worker 的 18 秒截止时间，之后才启动可正常工作的实际渲染线程；'
               '候选成功路径不创建这个辅助 Worker。故障采样按原版、候选、候选、原版顺序各取两次。'), "",
              ('表中时间从首个探针 Worker 创建起，直到页面被观测到报告检测完成，包含页面更新与观察开销。'
               '它不是网页导航总耗时、游戏首帧时间或 FPS，也不是实际游戏性能测试。'), "",
              '普通条件各版本每后端只采一次：' + '；'.join(normal) + '。这些样本只验证正常启动，不据此计算普遍提速比例。', "",
              "### 播放器慢加载时自动恢复", "",
              "| 控制条件 | 结果 | 辅助 Worker | 实际渲染 Worker |",
              "|---|---|---:|---:|"]
    labels = {
        "ready-after-timeout": ("播放器模块延迟 6.5 秒", "就绪后自动重新检测并使用兼容 WebGPU"),
        "ready-during-platform-check": ("播放器延迟 6.5 秒，平台检查延迟 8.5 秒", "提交结果前补做实际线程检测并使用兼容 WebGPU"),
        "player-never-ready": ("播放器模块始终未就绪", "保持明确的加载状态，不启动 GPU 探针"),
    }
    fixtures = data["readiness"]["fixtures"]
    if [row["scenario"] for row in fixtures] != list(labels):
        raise ValueError("missing player readiness fixtures")
    for row in fixtures:
        label, outcome = labels[row["scenario"]]
        never = row["scenario"] == "player-never-ready"
        if (row["passed"] is not True or row["auxiliaryWorkers"] != 0
                or row["rendererWorkers"] != (0 if never else 1)
                or row["outcome"] != ("player-loading" if never else "compatibility")):
            raise ValueError("failed player readiness regression")
        lines.append(f'| {label} | {outcome} | {row["auxiliaryWorkers"]} | {row["rendererWorkers"]} |')
    lines += ["",
              ('正常快路径直接使用已验证的实际线程。播放器晚到时保留加载状态，并在就绪后完成一次协调重检；'
               '实际渲染线程成功后，重复的就绪通知不启动新探针。'
               '两种后端的游戏画面、移动设备和持续帧率仍应参考各自独立的实游证据。'), ""]
    if data.get("initialCoordinatorReadinessFailure"):
        lines += [('本轮最初只调整探测顺序的版本，在播放器延迟 6.5 秒的控制条件下曾停在“游戏线程尚未验证”，'
                   '播放器随后加载完成也没有自动恢复。上面的加载状态与就绪重检修复解决了本轮发现的这个组合回归。'), ""]
    if data.get("playRoute"):
        routes = data["playRoute"]
        if (routes["scope"] != "synthetic-shell-routing-without-gpu-wasm-game-or-opfs"
                or routes["timingMeasured"] or routes["gpuMeasured"] or routes["gameplayMeasured"]
                or routes["testScript"]["path"] != "tests/play-route.mjs"
                or routes["shell"]["path"] != "web/shell.js"
                or routes["baselineFailure"]["scope"] != "initial-player-readiness-change-in-this-iteration"):
            raise ValueError("wrong synthetic play-route evidence")
        route_labels = {
            "late-ready": ("播放器晚就绪，初始链接指向 A", ["A"], "启动 A 并保持运行"),
            "navigate-away": ("等待期间离开游玩链接", [], "保留当前页面，不启动"),
            "replace-pending-title": ("等待期间把链接从 A 改为 B", ["B"], "只启动 B"),
            "ready-before-platform": ("播放器先于平台检查完成", ["A"], "平台检查完成后启动 A"),
            "initial-ready": ("播放器已就绪的初始链接", ["A"], "启动 A 并保持运行"),
            "renderer-failure": ("渲染检测返回失败", [], "显示问题，不启动"),
            "start-reject": ("模拟播放器启动抛错", ["A"], "显示错误并停止，不反复启动"),
        }
        if [row["scenario"] for row in routes["scenarios"]] != list(route_labels):
            raise ValueError("missing synthetic play-route scenarios")
        lines += ["### 等待就绪期间的游玩链接", "",
                  ('独立无 GPU 回归使用真实 shell.js 和页面，标题、平台检查、播放器均为内存中的合成替身。'
                   '测试禁止 GPU、Worker 和 WebGL 接口，并拦截核心与 Wasm 请求，不读取真实游戏或 OPFS。'
                   '就绪等待定时器经过加速，只验证控制流；下表的“启动”指合成播放器方法调用。'), "",
                  "| 合成场景 | 模拟启动次数 | 就绪后的行为 | 重复就绪通知后的累计次数 |",
                  "|---|---:|---|---:|"]
        for row in routes["scenarios"]:
            label, targets, outcome = route_labels[row["scenario"]]
            ready = row["ready"]
            if (row["passed"] is not True or ready["fixtureTargets"] != targets
                    or ready["startCalls"] != len(targets) or ready["probeCalls"] != 1
                    or row["repeated"] != ready):
                raise ValueError("failed synthetic play-route regression")
            lines.append(f'| {label} | {ready["startCalls"]} | {outcome} | {row["repeated"]["startCalls"]} |')
        lines += ["",
                  ('同一测试脚本下，本轮已处理播放器就绪、尚未修复游玩链接重放的版本，'
                   '在延迟就绪后完成了图形检测，却没有调用模拟播放器启动。'
                   '修复后只处理当时仍有效的链接；用户离开、切换目标、检测失败与启动异常均有独立断言。'
                   '记录绑定实际测试脚本和 shell 源码摘要，不将这些合成调用计入实游或性能结果。'), ""]
    lines += [(f'[启动观察、Worker 事件与加载恢复摘要]({record}) · '
               '[实际浏览器对照脚本](../bench/renderer-startup.mjs) · '
               '[慢加载回归脚本](../tests/player-readiness.mjs) · '
               '[游玩链接控制流回归](../tests/play-route.mjs) · '
               '[汇总校验脚本](../bench/summarize-renderer-startup.py)'), ""]
    return lines



def render():
    results = ROOT / "results"
    sample = json_file(ROOT / "bench/sample.lock.json")
    locks = json_file(ROOT / "bench/players.lock.json")
    cases = json_file(results / "cases.json")
    lines = ["# 《战斗的五芒星》首轮浏览器对测", "",
             f"日版 `{sample['titleId']}` v01.00。两个播放器收到相同的 {sample['PCSG00214.zip']['files']} 个游戏文件。"
             f"输入 ZIP 的 SHA-256 为 `{sample['PCSG00214.zip']['sha256']}`。", "",
             "| 设备与证据 | 核心 | 冷启动首个渲染提交 | 可辨识游戏画面 | 战斗场景持续 FPS（600 秒） | 游戏内存档 → 关闭页面 → 读回 | 实测观察 |",
             "|---|---|---|---|---|---|---|"]
    for case in cases:
        if "battleComparison" in case:
            block = battle_comparison(results, case["battleComparison"], sample, case.get("threadPolicy"))
            if case.get("saveDialogComparison"):
                block = save_dialog_comparison(results, case["saveDialogComparison"], sample) + block
            if case.get('saveCommitComparison'):
                block = save_commit_comparison(results, case['saveCommitComparison'], sample) + block
            if case.get('saveHandoffComparison'):
                block = save_handoff_comparison(results, case['saveHandoffComparison'], sample) + block
            if case.get('saveDiscardComparison'):
                block = save_discard_comparison(results, case['saveDiscardComparison'], sample) + block
            if case.get('graphicsPipelineComparison'):
                block = graphics_pipeline_comparison(results, case['graphicsPipelineComparison'], sample) + block
            if case.get('portableShaderComparison'):
                block = portable_shader_comparison(results, case['portableShaderComparison'], sample) + block
            if case.get('rendererStartupComparison'):
                block = renderer_startup_comparison(results, case['rendererStartupComparison']) + block
            if case.get("fsrComparison"):
                block.extend(fsr_comparison(results, case["fsrComparison"], sample))
            block.extend(["", "## 其他场景与设备", ""])
            lines[4:4] = block
            continue
        kind = case["class"]
        for core, entry in case["cores"].items():
            name = {"vitaslop":"Vitaslop","vita3k":"Vita3K Web"}[core]
            first = picture = fps = save = "待实测"
            note = case.get("pending","")
            label = case["device"]
            if entry and "workbench" in entry:
                trial = entry["workbench"]
                evidence = trial["evidence"]
                if not (results / evidence).is_file():
                    raise ValueError("Missing workbench evidence: " + evidence)
                label = f"[{label}]({evidence})"
                name += " 工作台"
                first, picture, fps, save, note = (trial[k] for k in
                    ("first", "picture", "battle", "save", "observation"))
            elif entry is not None:
                file = "runs/" + entry["file"]
                r = json_file(results / file)
                revision = locks[core]["deploymentCommit"]
                if "patchSha256" in entry:
                    revision += "+" + entry["patchSha256"]
                if (r["sampleSha256"] != sample["PCSG00214.zip"]["sha256"] or r["deviceClass"] != kind
                    or r["engine"] != core or r["revision"] != revision):
                    raise ValueError("Input/core/device mismatch: " + file)
                p = (r.get("probe") or {}) if "phases" in r else r
                observed = p.get("firstFrameMs")
                first = f"{observed} ms（渲染提交）" if observed is not None else (
                    "未观察到" if p.get("started") is not None else "未启动")
                if r.get("coldBoot") is False:
                    first = "非冷启动"
                confirmed = p.get("pictureConfirmed")
                confirmed_ms = p.get("pictureConfirmedMs")
                picture = ("未确认" if observed is not None else "未观察到")
                if confirmed:
                    picture = f"{confirmed_ms} ms（人工确认）" if confirmed_ms is not None else "人工已确认"
                if entry.get("review"):
                    if observed is None:
                        raise ValueError("Reviewed picture without a render submission: " + file)
                    picture = reviewed_picture(results, r, entry["review"])
                    confirmed = True
                window = p.get("fpsWindow") or {}
                valid = (window.get("scene") == "PCSG00214-first-battle-idle-v1" and
                         window.get("status") == "complete" and window.get("seconds") == 600 and confirmed)
                fps = f"{window['fps']:.2f}" if valid else ("无有效采样" if confirmed else "未进入采样场景")
                save = "未验证"
                if entry.get("reloadFile"):
                    reload_run = json_file(results / "runs" / entry["reloadFile"])
                    if any(reload_run[k] != r[k] for k in ("engine","revision","sampleSha256","deviceClass")):
                        raise ValueError("Reload evidence mismatch: " + entry["reloadFile"])
                    wrote = p.get("save") or {}
                    loaded = reload_run.get("save") or {}
                    if (wrote.get("status") == "written-by-operator" and loaded.get("status") == "read-back-by-operator"
                        and loaded.get("written") == wrote and loaded.get("readDocumentId") != wrote["documentId"]):
                        save = "游戏内读回已确认"
                label = f"[{label}]({file})"
                note = entry["observation"]
            lines.append("| " + " | ".join(map(cell,[label,name,first,picture,fps,save,note])) + " |")
    lines += ["", "首帧计时从 Play 开始。“取样”表示该时刻采得的截图已经人工核对，画面可能更早出现。"
              "持续 FPS 仅使用已确认画面的有效 600 秒采样。存读档需同一试次的写档与重开读回两份证据。"
              "虚拟机结果仅代表所列客体、浏览器和图形配置。", ""]
    return "\n".join(lines)


if __name__ == "__main__":
    (ROOT / "results/COMPARISON.md").write_text(render())

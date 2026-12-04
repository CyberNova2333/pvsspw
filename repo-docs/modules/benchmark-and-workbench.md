# 工作台存档、预览服务与自动对测

除了让游戏正常运转，PVSSPW 的重要工程目标是用同一套输入归档在桌面无头浏览器与移动设备上稳定复现对比实验，同时避免任何商业游戏包、固件或调试端点混入源码仓库及公开网页空间。

## 本地回环安全预览服务与启动接口 (`serve.py`)

静态与本地对测 HTTP 服务器严格把访问边界控制在回环网络内部与指纹白名单之中：
- **强制安全响应头与隔离域**：因为 WebAssembly 多线程与离屏音频工作流高度依赖 `SharedArrayBuffer`，服务为核心页面注入跨源隔离响应头，并固定以独立回环端口区分不同核心（如 Vitaslop 与 Vita3K Web），从浏览器同源策略层面上彻底隔开双方的持久化存储与存档区。
- **严格校验本机边缘启动请求**：`serve.py` 上的后台切换接口仅限启用启动器开关时响应，强校验 `Host`、`Origin` 均为同源本地环回地址、`Sec-Fetch-Site === 'same-origin'` 以及定制头部标识，且负载长度上限严格限制在 256 字节并由 `parse_open_edge_payload` 按硬件预设表格检验，防止任意网页跨域探测本机桌面驱动程序。

对应源码：[本地预览服务](../../scripts/serve.py) 与 [驱动参数规约](../../scripts/edge_backends.py)。

## 指纹锁定的离线快照与样本准备 (`prepare.py`)

为保障不依赖上游服务器、跨时间复测也能对齐到同一二进制核心和同一份测试帧范围，准备脚手架按 SHA-256 摘要执行两阶段解包：
- `players` 模式离线校验并展开随仓归档的 93 个对照播放器文件；
- `inputs` 模式要求操作者传入本机自备压缩归档并核对整包哈希一致，按严格固定顺序与时间戳重建最小本体镜像与对应系统模块归档，剔除无关旧存档与大型追加内容后放入被 Git 忽略的本机缓存目录。

对应源码：[准备脚本](../../scripts/prepare.py)、[核心快照清单](../../bench/players.lock.json) 与 [输入校验指纹](../../bench/sample.lock.json)。

## 存档安全检验、像素级计数与对比制表 (`files.js` / `battle.mjs` / `report.py`)

无论是在玩家桌面手工游玩，还是运行无人值守对测脚本，数据流都在离开或汇入存储前完成结构性防呆校验：

<details>
<summary>对测及存储流程关键契约说明</summary>

1. **恢复存档前的工作线程结构验证**：玩家导入单一游戏或整套全量存档压缩包时，前端把解压后的字节流按名称传给专用检查工作线程；若文件名模式不合规范、出现重名条目或检验线程报错，立即中止并拒绝写入，正式覆盖本地配置前必须经过确认对话框。
2. **战斗场景零干扰像素帧统计**：`battle.mjs` 在固定出生点场景先核验角色受控起跳、落地状态，在切入采样后开启 GPU 逐像素着色器持续运行 600 秒，把全画面变化帧率与屏幕中央区域变化率、表面提交数分开记账，防止黑屏或静帧空提交虚高帧数。
3. **带指纹核验的报告生成 (`report.py`)**：生成对比表时脚本再次计算所有待嵌入图片文件的 SHA-256 摘要，并检查自动多线程试验用的工作线程数量与核心二进制指纹一致，任何截图篡改或输入样本漂移都会引发异常阻断报告生成。

</details>

对应源码：[存档导出与校验](../../web/files.js)、[固定场景运行脚本](../../scripts/battle.mjs) 与 [报告生成器](../../scripts/report.py)。如需追溯上游核心补丁或线程池策略，回到[Vitaslop 补丁栈与自适应线程策略](core-patching-and-smp.md)或[按职责找代码](../code-map.md)。

## 游戏内存档与关页读回

用同一份日版游戏和 rePatch 进入首战，击败所有敌人，推进战后对话至存档槽列表。选择空槽并确认，记下序章中新解锁的「いつかの１ヶ月間」。关闭标签页，从同一来源及浏览器配置重新打开工作台。在游戏标题按 START，选择此前写入的槽，确认读取后核对该章节是否再次高亮。已安装游戏和 rePatch 的旧配置可直接开始。

桌面硬件 WebGL2 和兼容模式 WebGPU 分别用了槽 4 和槽 2。两份独立记录均核对了游戏写入的文件、关页前后摘要，以及 LOAD 后的章节画面。Android 实体手机待测。[对比表](../../results/COMPARISON.md#首战后存档与关页读回) · [原始事件与摘要](../../results/runs/edge-pentagram-save-dialog.json)

## 持久化确认、配置绑定与跨页所有权

本次更新将「保存完成」与实际浏览器提交绑定：核心等到存档替换完成才返回成功，写入被拒绝时由 [存档对话框](../../web/save-dialog.js) 保留重试，并明确显示覆盖槽号。桌面触摸模拟还有上一槽、下一槽按钮。关闭页面后仍需从游戏的 LOAD 菜单读档，这不是即时状态保存。

[存档接口](../../web/files.js) 显式传递目标配置，[核心数据补丁](../../patches/vitaslop-save-profiles.patch)保证列出、读取、清空和恢复使用同一配置。文件选择框打开时捕获目标，避免稍后切换配置改变操作对象。[跨页锁](../../web/library-lock.js) 同时协调 Web Locks 与专用 Worker 持有的 OPFS 句柄；缺少 Web Locks 不能绕过排他保护，标签页消失时句柄由浏览器释放。已归档的双页试验包含两页都有 Web Locks、两页都隐藏、仅一页隐藏及桌面触摸模拟，还检查了命名配置删除没有清除默认配置。[交接记录](../../results/runs/edge-pentagram-save-handoff.json)

外壳以标签页的 `sessionStorage` 标记正在游玩的标题。只有该页被浏览器回收、重建后满足 `document.wasDiscarded` 且保留标记，才提示重新启动并在游戏内 LOAD。普通刷新与空闲页回收另有对照；该机制不会恢复尚未保存的进度，也不宣称能够阻止操作系统终止浏览器。[回收记录](../../results/runs/edge-pentagram-save-discard.json)

## 验证保存完成即关页

该归档比较八段补丁基线与增加 `save-commit` 后的九段构建。使用同一来源下已退出 Edge 的专用测试配置，先准备序章起点槽 0 和首战后槽 4；正常写入、延迟、覆盖、取消与配额失败各用独立副本。游戏、固件、浏览器配置和存档 ZIP 都由操作者本地提供，不随仓库发布。

将副本放在 `artifacts/pages-battle/` 下且目录名为 `edge-profile-` 加字母数字，例如 `edge-profile-copy`。在回环地址提供对应静态构建，再启动交互采集器；下例 `trial` 与 `test_profile` 指向新建的证据目录和已关闭的测试配置副本：

```sh
systemd-run --user --scope --unit=pvsspw-gpu-budget-save-commit env \
  PV_PAGES_ORIGIN=http://127.0.0.1:18893 PV_HANDOFF_BASELINE=1 \
  PV_BATTLE_RESUME_PROFILE="$test_profile" PV_SAVE_TRACE=1 \
  node bench/pages-battle.mjs webgl2 "$trial"
```

采集器的标准输入接受 `titleload`、`dialog`、`chapter2`、`opensave`、`saved` 等步骤。从槽 4 LOAD 后另存空槽 1，在确认前输入 `armwrite slow 1200`，再用 `confirmclose immediate` 等待成功提示绘制并关闭标签页。新文档重新 LOAD 槽 1，必须辨认首战后章节。正常对照将延迟改为 0；旧八段基线另加 `PV_SAVE_COMMIT_BASELINE=1`。配额故障用 `armwrite quota 400 fail`，检查错误与旧摘要，恢复存储后重试。

归档旧版在 1.2 秒写入延迟下过早显示成功，关页后新槽缺失；修复版等待真实提交后关闭，新文档能 LOAD。验收同时检查取消覆盖、指定目标槽和触摸单步选槽。用带 Pillow 的 Python 执行 `python3 bench/summarize-save-commit.py "$root" --out "$root/replay.json"` 重算整组原始证据；它要求完整的命名试次和章节参照，不会把单个样本冒充整组结果。[实测对比](../../results/COMPARISON.md#保存完成即关页与已有槽覆盖) · [时间与摘要记录](../../results/runs/edge-pentagram-save-commit.json)

## 复测跨标签页存档交接

这一阶段比较九段与增加 `save-profiles` 后的十段构建。每轮使用上述双槽配置的独立副本，另从含槽 1、4 的测试配置导出 `backup.zip`。候选站与配置的原来源保持一致；脚本经真实工作台界面操作第二页，核对占用时拒绝恢复、所有者保存并退出后接手，以及再次关页后的实际 LOAD。

```sh
systemd-run --user --scope --unit=pvsspw-gpu-budget-save-handoff env \
  PV_PAGES_ORIGIN=http://127.0.0.1:18893 PV_HANDOFF_LOCKS=missing PV_HANDOFF_RUN=1 \
  PV_HANDOFF_BACKUP="$backup_zip" PV_BATTLE_RESUME_PROFILE="$test_profile" \
  PV_SAVE_TRACE=1 node bench/pages-battle.mjs webgl2 "$trial"
```

`native` 保留两页 Web Locks，`missing` 隐藏两页，`mixed` 只隐藏第二页并在归档中使用 `webgpu`。触摸组使用 `PV_BATTLE_TOUCH=1`。旧版另加 `PV_HANDOFF_BASELINE=1` 并提供对应九段静态构建；不能把旧标识套在新 Wasm 上。命名配置删除使用 [配置检查器](../../bench/save-profile-check.mjs)，跨接口锁释放的独立检查是 [游戏库锁回归](../../tests/library-lock-check.mjs)。

[交接汇总器](../../bench/summarize-save-handoff.py)以 `--baseline-site`、`--candidate-site` 核对两份静态清单，检查逐槽摘要、章节距离和同一页面接手记录。用 `python3 bench/summarize-save-handoff.py "$root" --baseline-site "$old_site" --candidate-site "$candidate_site" --out "$root/replay.json"` 重算完整试次。原始图片与存档留在本地。[跨页实测表](../../results/COMPARISON.md#跨标签页存档交接与配置隔离)

## 复测 Edge 丢弃后台游戏页后的读档

使用上一节同来源、已关闭的双槽测试配置副本。采集器先 LOAD 槽 4，存入空槽 2，保留成功提示；临时测试扩展调用 `chrome.tabs.discard` 丢弃后台游戏页，再激活返回的标签 ID。扩展只用于测试配置，公开播放器无需安装。

```sh
systemd-run --user --scope --unit=pvsspw-gpu-budget-save-discard env \
  PV_PAGES_ORIGIN=http://127.0.0.1:18893 PV_DISCARD_RUN=1 PV_DISCARD_CONTROLS=1 \
  PV_BATTLE_RESUME_PROFILE="$test_profile" PV_SAVE_TRACE=1 \
  node bench/pages-battle.mjs webgl2 "$trial"
```

归档覆盖 WebGL2、兼容 WebGPU 及两者的桌面触摸模拟；触摸组增加 `PV_BATTLE_TOUCH=1`。`PV_DISCARD_CONTROLS=1` 额外核对普通刷新和空闲页回收。浏览器管理页必须观察到 `unloaded`、丢弃次数加一，并保留窗口、位置、URL 和标签会话标记。新文档重新开局后实际 LOAD 槽 2，确认首战后章节及原槽 0、4；同时比较保存成功、切回和 LOAD 后的摘要。

`python3 bench/summarize-save-discard.py "$root" --baseline-site "$old_site" --site "$candidate_site" --out "$root/replay.json"` 校验完整试次，Python 需有 Pillow。此记录针对浏览器主动回收机制，不代表 Android 系统内存压力或手机后台保活。[回收后读档对比](../../results/COMPARISON.md#edge-丢弃后台标签页后读档) · [浏览器采集](../../bench/save-discard.mjs)

## 复测游戏纹理管线与自动回退

[历史管线记录](../../results/runs/edge-pentagram-graphics-pipeline.json)保留了修复整数实现前的现象：virgl 可以创建设备，但 YUV 转换编译失败，网页随后验证并选择硬件 WebGL2；RTX 的同一检查通过。当前默认 12 段核心同时修复纹理转换与实际绘制编译，复测必须增加 `--shift-core`，不能用旧构建的判据解释新产物。

先按 [构建收据契约](core-patching-and-smp.md#构建收据与公共打包)生成静态候选，在桌面与 virgl 客体同一回环来源 `http://127.0.0.1:18893` 提供相同文件。virgl 需已有带硬件 OpenGL/兼容 WebGPU 参数的专用无头 Edge，并将调试端口转发到宿主回环；桌面通过 `PV_GRAPHICS_PROFILE` 指定已关闭的双槽测试配置副本。三组顺序运行，不共享正在使用的配置：

```sh
out=artifacts/portable-shaders/final
mkdir -p "$out"
PV_GRAPHICS_CDP=http://127.0.0.1:19893 node bench/graphics-pipeline.mjs virgl "$out/virgl" --shift-core
PV_GRAPHICS_PROFILE="$test_profile" node bench/graphics-pipeline.mjs desktop "$out/desktop" --shift-core
git -C .cache/vitaslop-src show a6bd7788c9205ab9208f1970bc2de8e49e3ccd2e:projects/vitaslop-gxp-shader/src/f16rounding/portable.wgsl > "$out/portable-baseline.wgsl"
PV_GRAPHICS_CDP=http://127.0.0.1:19893 PV_GRAPHICS_BASELINE_ROUNDING="$PWD/$out/portable-baseline.wgsl" \
  node bench/graphics-pipeline.mjs virgl "$out/fallback" --shift-core
```

正常两组应通过 shift 与 draw 检查并用兼容 WebGPU 显示变化的片头和槽 4 后续章节。负对照仅替换启动绘制探针，实际核心不变，必须报告 `draw-pipeline-failed` 并回退到通过像素校验的硬件 WebGL2。另用 `tests/portable-shaders.mjs virgl|desktop <output.json>` 采集真实 GPU 数值回归，需支持 `Float16Array` 的 Node；输出命名为 `numeric-virgl.json`、`numeric-desktop.json`，放在 `final` 的父目录。

带 Pillow 的 Python 运行 `python3 bench/summarize-portable-shaders.py "$out" --out results/runs/edge-pentagram-portable-shaders.json`，会检查同一 Wasm、前端、补丁、63 个安装文件、线程数、GPU 错误、章节画面和两组数值证据；可用 `--numeric-root` 显式指定数值目录。原始截图只保存在本地。Linux 桌面与虚拟机结果、数值覆盖局限及启动复测方法见[游戏图形探测与启动恢复](graphics-and-startup.md)。

证据状态：除特别标注外，本页基于当前源码已确认；历史存档与管线记录各自绑定当时的构建，线上版本以公开站的 `demo-info.json` 为准。截图、存档与未发布 trace 不由文档提供下载。

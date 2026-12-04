# PVSSPW 代码地图

先阅读[主流程与拒绝边界](walkthroughs/one-real-run.md)，再按职责定位具体模块入口。本页只索引经过本轮源码核对的关键路径，仓库内快照归档与单次实验运行产生的 JSON 汇总遵循各自目录边界。

| 路径 | 职责 | 关键代码 | 与主流程的关系 |
| --- | --- | --- | --- |
| `web/` | 工作台外壳、环境探测、引擎桥接与 AI 后处理工作器 | `shell.js / engine.js / frameflow-worker.js` | 用户交互入口及浏览器端多线程与 GPU 后处理运行体 |
| `patches/` | 针对锁定版本 Vitaslop 的指令翻译、音视频与 FSR 1 补丁 | `vitaslop-firmware.patch / vitaslop-fsr1.patch` | 通过构建脚本编译为独立单/多线程 Wasm 核心 |
| `scripts/` | 离线素材核验、核心重编、本地服务、浏览器对测与制表 | `build_vitaslop.py / serve.py / run.mjs / report.py` | 驱动完整构建、安全预览与跨浏览器对照实验 |
| `bench/` | 基线指纹锁、图形提交探针、像素比对着色器与 FSR 三图取样 | `worker-probe.js / fsr-passes.js / fsr-comparison.mjs` | 在运行期零改动生产管线的情况下捕获真实帧信号 |
| `tests/` | 纯逻辑单元测试与工作台及 FSR 自动化回归用例 | `thread-policy.test.mjs / workbench.mjs` | 验证选线程规则、环境探测、探针计数与桌面界面 |
| `docs-site/` | 中央文档页面、部署前缀与中英文入口 | `.vitepress/theme/i18n.ts / Layout.vue / tests/i18n.test.mjs` | 文档导航与播放运行时独立发布 |
| `results/` | 经筛选验证的 JSON 运行记录、对比报告与评审截图帧 | `COMPARISON.md / cases.json / DESKTOP-FIRST-FRAME.md` | 对外呈现的实测证据与对比依据 |

## `web/`

承载独立浏览器界面的全部逻辑，覆盖游戏安装导入、浏览环境门槛拦截、手柄/触摸适配、GPU 能力试探与共享设备后处理；随包静态分发的 `vendor/frameflow/` 由 `frameflow` 仓库同步而来。

| 重要代码 | 功能 | 关键符号 | 调用方 / 使用方 |
| --- | --- | --- | --- |
| [游戏内存档槽](../web/save-dialog.js) | 接收槽列表、覆盖确认和持久化状态；写入失败保留重试，提供触摸选槽 | `pv-save-answer / pv-save-retry` | 游戏内 SAVE 和 LOAD；配合 `engine.html / engine.css` |
| [工作台外壳控制](../web/shell.js) | 管理栏目、配置绑定、回收提示和延迟播放器的单次恢复，接续仍有效的游玩深链 | `probeGameWorker / detectEnvironment / route` | 工作台主界面；`tests/player-readiness.mjs / tests/play-route.mjs` |
| [跨页游戏库锁](../web/library-lock.js) | 兼容 Web Locks 与 OPFS 排他文件句柄；页签退出后释放所有权 | `storageLock / withFileLock` | `shell.js` 排他操作与[锁 Worker](../web/library-lock-worker.js)；`tests/library-lock-check.mjs` |
| [游戏库与补丁管理](../web/library.js) | 解析压缩包元信息并登记至本地数据库，支持附加 `rePatch` 覆盖包 | `install / patch / removeGame` | 工作台外壳事件回调 |
| [游戏存档导出与检验](../web/files.js) | 以显式配置打包单游戏或全部存档，恢复前调用专用 Worker 检验内容 | `exportSaves / restoreSaves / validateSave` | 游玩配置面板与存档导出 |
| [安全上下文与 OPFS 检查](../web/platform.js) | 检测 JSPI、离屏画布、OPFS 同步文件句柄以及跨源隔离状态 | `checkPlatform / testFilesystem` | 启动前能力门禁 |
| [图形适配器试探器](../web/graphics.js) | 优先验证游戏 Worker 的纹理和绘制编译，再按需补诊断或选择像素验证的 WebGL2 | `findGraphics / probeGraphics / probeGameDraw` | 引擎启动前设备协商；`tests/graphics-compatibility.test.mjs` |
| [构建对应的图形入口](../web/gpu-preference.js) | 按 `yuv=shift` 选择与核心一致的纹理/绘制探针；拦截后端请求 | `installRendererProbe` | `serve.py / build_public.py` 生成 Worker 导入；[辅助探针](../web/graphics-probe.js)只在需要时启动 |
| [自适应线程池策略](../web/thread-policy.js) | 根据核数、内存与即时并行微基准选择最省核而无掉速的 Worker 数量 | `chooseThreadPolicy / guestWorkerLimit / selectWorkerCount` | `web/engine.js` 启动前计算 |
| [引擎同域宿主桥](../web/engine.js) | 注入 Worker 参数、统筹 `uiSr`/`fsr1` 互斥并回退呈递软件帧与菜单事件 | `start / window.vitaPlayer / postMessage` | 被加载在同源内联框架中 |
| [同设备 AI 后处理](../web/frameflow-worker.js) | 请求 `shader-f16`、构建三槽 `GPUTexture` 环并运行 `GameFI` / `GameSR` | `PRESETS / SR_PRESETS / ensureRingAndSession` | Worker 模块最先导入 |

相关验证：`tests/thread-policy.test.mjs`、`tests/graphics.test.mjs` 离线验证选核策略与适配器过滤逻辑。

## `patches/`

默认播放器应用 12 段 Git 补丁，历史 `--battle` 对测保留前四段，不检入修改后的完整上游仓库文件。完整顺序与产物收据见[补丁构建契约](modules/core-patching-and-smp.md)。

| 重要代码 | 功能 | 关键符号 | 调用方 / 使用方 |
| --- | --- | --- | --- |
| [固件重定位与系统解码补丁](../patches/vitaslop-firmware.patch) | 修复解码器与系统模块重定位并补全基础 `libkernel` 与图形编码支持 | `load / decode / clib_strnlen` | `build_vitaslop.py` 首段应用 |
| [音视频控制与输入流补丁](../patches/vitaslop-playback.patch) | 调整游戏输入控制状态、`avplayer` 与 `iofilemgr` 文件读取流控 | `InputState / fill_ctrl / worker_input_key` | 补丁栈第二段 |
| [战斗场景唤醒修复补丁](../patches/vitaslop-battle.patch) | 修补 ARM 跳转表识别及协程等待内核线程信号唤醒导致的中断问题 | `state_threads.rs / lower.rs` | 补丁栈第三段 |
| [原生 FSR 1 双通道着色器](../patches/vitaslop-fsr1.patch) | 在 `vitaslop-web` 侧增加 `fsr1-easu` 与 `fsr1-rcas` 空间上采样渲染通道 | `Fsr1 / Fsr1::encode / fsr1.wgsl` | 补丁栈第四段与工作器渲染循环 |
| [兼容深度采样](../patches/vitaslop-compat-depth.patch) | 为兼容设备选择可用的深度采样路径 | `READ_DEPTH_COMPAT` | 默认播放器与公开构建 |
| [WebGL2 核心后端](../patches/vitaslop-webgl2.patch) | 协商 WebGL2 表面、资源格式与着色器，并记录游戏显示提交 | `VITASLOP_WEBGL2 / LivePlayback` | 默认播放器与公开构建 |
| [渲染目标的局部纹理](../patches/vitaslop-rtt-window-views.patch) | 兼容设备按原格式读取复制区域，支持格式重解释的设备按需使用 sRGB 视图 | `window_srgb_view` | 场景采样与同一绘制过程中的回读 |
| [游戏存档对话框](../patches/vitaslop-save-dialog.patch)与[持久化确认](../patches/vitaslop-save-commit.patch) | 将游戏槽位交给网页，并在浏览器提交完成后才报告成功 | `pv-save-answer / pv-save-retry` | `web/save-dialog.js`；`bench/summarize-save-commit.py` |
| [存档配置绑定](../patches/vitaslop-save-profiles.patch) | 存档数据接口显式接受目标配置，避免操作错误配置 | `gamedata.js` | `web/files.js / web/shell.js` |
| [YUV 色度运算](../patches/vitaslop-yuv-chroma-shift.patch)与[整数着色器兼容](../patches/vitaslop-portable-integer-shaders.patch) | 替换已复现失败的整数编译路径，保留测试覆盖内的数值结果 | `portable.wgsl / gxp_f16b` | `tests/portable-shaders.mjs`；`bench/graphics-pipeline.mjs` |

相关验证：`scripts/build_vitaslop.py` 校验树状态递增合并，使用 `wasm-bindgen 0.2.126` 编译导出；`tests/test_build_receipt.py` 验证源码、补丁和产物收据不一致时拒绝打包。

## `scripts/`

提供零手动介入的输入校验、增量编译、隔离头预览服务以及跨端对测数据汇编工具。

| 重要代码 | 功能 | 关键符号 | 调用方 / 使用方 |
| --- | --- | --- | --- |
| [锁定基线与输入准备](../scripts/prepare.py) | 还原静态归档内 93 个播放器文件，校验源安装包抽取出同份游戏与固件压缩包 | `players / inputs / sha` | 环境初始化阶段 |
| [核心补丁重编脚本](../scripts/build_vitaslop.py) | 校验有序补丁栈并生成构建收据；本地构建另生成同版固件覆盖包 | `apply_stack / run_core_build / validate_build_receipt` | 本地和公共 Wasm 构建 |
| [公共静态构建](../scripts/build_public.py) | 验证收据后组装两套核心与实际绘制探针，保留中央文档历史入口跳转 | `build / publication-files.json / documentation_redirects` | `player-pages.yml`；预览来源标记 `testBuild` |
| [隔离预览服务与本地启动接口](../scripts/serve.py) | 仅监听回环地址并提供 COOP/COEP 头，同源 POST 触发指定图形后端浏览器 | `Player / do_POST / do_GET` | 交互预览与自动化连接目标 |
| [图形后端启动规约](../scripts/edge_backends.py) | 定义五套驱动/ANGLE 切换参数组合并负责同源 JSON 启动校验 | `BACKENDS / find_browser / parse_open_edge_payload` | `serve.py` 与桌面启动脚本 |
| [跨端自动化运行器](../scripts/run.mjs) | 通过 Playwright 控制桌面或安卓环境，核对指纹、导入测试文件并记录结果 | `parseArgs / input / phase` | 冷启动及自动化对比测试 |
| [战斗交互脚本](../scripts/battle.mjs) | 通过命令文件逐帧推进序章、跳跃校准、600 秒采样与 FSR 无损对照 | `digest / fsrTrial` | `Battle Pentagram` 固定场景试跑 |
| [实测对照制表脚本](../scripts/report.py) | 读取 `cases.json` 与实测 JSON 并校验截图哈希，生成 `COMPARISON.md` | `battle_comparison / reviewed_picture` | 实验结果更新与复核 |

相关验证：通过 `node --test tests/probe.test.mjs` 验证探针与服务校验约束，`report.py` 强制核对所有引用截图的 SHA-256 指纹。

## `docs-site/`

文档按项目子路径 `/pvsspw/` 发布到中央站。明确的英文页面与中文文档深链服从 URL；只有项目中立根首页按已存偏好或浏览器语言自动选择语言。路由监听先剥离实际部署前缀，中立根不提前覆盖偏好，其他项目的路径也不改写共享语言设置。

| 重要代码 | 功能 | 关键符号 | 调用方 / 使用方 |
| --- | --- | --- | --- |
| [语言入口与对应页面导航](../docs-site/.vitepress/theme/i18n.ts) | 区分中立根与明确语言路径，只为同项目中英文对等目的地补上遗漏的查询参数；保留目标显式查询、锚点与既有路由钩子 | `checkAndApplyLanguageRedirect / syncLanguageOnRoute / setupLanguageRouteQuery` | 主题初始化与路由监听 |
| [主题布局与初始化](../docs-site/.vitepress/theme/Layout.vue) | 向语言监听传入实际部署前缀；偏好存储不可用时继续使用默认显示模式和本页切换 | `evaluateRouteMode / toggleManual` | [主题入口](../docs-site/.vitepress/theme/index.ts)与 VitePress 布局 |
| [语言回归与构建入口](../docs-site/tests/i18n.test.mjs) | 验证相反语言偏好、部署前缀、根首页、对应页面查询参数以及原路由钩子的拒绝行为 | `node --test tests/*.test.mjs` | `docs-site/package.json` 的 `docs:build` 在构建前执行回归 |

公共播放器的 `/docs/` 与 `/en/` 历史入口由 [公共构建脚本](../scripts/build_public.py) 的 `documentation_redirects` 生成固定中央文档跳转，带 canonical 与可点击后备链接。启用脚本时保留查询参数与锚点；禁用脚本时只跳转固定目标。文档主题修复通过原文档快照流程发布，不需要重新编译或发布播放器核心。

## `bench/`

负责渲染热路径的零干扰采样与通道画质抓图，保证测量信号独立于宿主浏览器合成流程。

| 重要代码 | 功能 | 关键符号 | 调用方 / 使用方 |
| --- | --- | --- | --- |
| [GPU 提交信号拦截器](../bench/worker-probe.js) | 跟踪写入主显示表面的命令提交并发送 `pvsspw-submit` 事件 | `surfaces / views / queue.submit` | `engine.html` / 运行器预注入 |
| [FSR 双通道同帧抓图与对照](../bench/fsr-passes.js) | 在测试会话挂接 `present-scale`、`fsr1-easu`、`fsr1-rcas` 输出并对比开关帧率 | `compareFsr` | `--battle` 与 `PV_FSR_COMPARE=1` 模式 |
| [图形管线实游](../bench/graphics-pipeline.mjs) | 校验后端、片头两帧、章节读回和 GPU 错误，原始图片留在本地 | `--shift-core` | [管线汇总](../bench/summarize-graphics-pipeline.py)与[整数着色器汇总](../bench/summarize-portable-shaders.py) |
| [启动对照](../bench/renderer-startup.mjs) | 空游戏库下比较普通与辅助 Worker 不响应的检测阶段 | `webgpu / webgl2` | [启动汇总](../bench/summarize-renderer-startup.py)验证回执、摘要与路由证据 |

相关验证：通过 `tests/probe.test.mjs` 离线验证探针提交通道识别分支。

## `tests/`

不依赖完整核心重编与真实镜像即可快速验证策略与接口行为，完整工作台端到端集成测试单独触发。

| 重要代码 | 功能 | 关键符号 | 调用方 / 使用方 |
| --- | --- | --- | --- |
| [策略与服务纯单测](../tests/thread-policy.test.mjs) | 测试选核逻辑、图形过滤与对测探针逻辑 | `tests/graphics.test.mjs / tests/probe.test.mjs` | 本地 `node --test tests/*.test.mjs` |
| [桌面工作台全流程检验](../tests/workbench.mjs) | 启动带 Intel Vulkan 参数的无头 Edge 验证界面启动、设置与运行流 | `workbench.mjs` | 构建后工作台验收 |
| [图形行为与设备释放](../tests/graphics-compatibility.test.mjs) | 离线覆盖编译失败、回退、惰性辅助检查和迟到结果 | `probeGraphics / findGraphics` | 不执行真实 GPU 工作 |
| [播放器就绪](../tests/player-readiness.mjs)与[游玩深链](../tests/play-route.mjs) | 分别验证真实 Edge 的延迟加载和无 GPU 替身的七项路由状态 | `player-loading / vita-ready` | 启动回归，两种证据范围分别记录 |
| [生产着色器数值](../tests/portable-shaders.mjs) | 在真实 GPU 上比较生产计算入口与独立 CPU 参考结果 | `virgl / desktop` | 数值正确性，不测持续 FPS |
| [静态站验收](../tests/public-pages.mjs)与[图形故障组合](../tests/static-graphics.mjs) | 检查公开打包、两套 Wasm、隔离和 Worker 故障回退 | `publication-files.json` | 空库静态测试；游戏验证另走 `tests/static-pentagram.mjs` |

相关验证：全部纯 JS 策略和探针测试均可秒级离线运行。

## `results/`

存放经操作者核对过的结构化对比运行记录、首帧分析文字与带 SHA-256 校验的参照截图。

| 重要代码 | 功能 | 关键符号 | 调用方 / 使用方 |
| --- | --- | --- | --- |
| [设备与核心对比报告](../results/COMPARISON.md) | 汇总桌面无头浏览器与移动实机对比数据及 FSR 1 实验结果 | `desktop / battle / fsr-compare` | 由 `scripts/report.py` 刷新产出 |
| [对照索引与首帧记录](../results/cases.json) | 登记各组试次文件指向、截图摘要及桌面冷启动阶段统计 | `DESKTOP-FIRST-FRAME.md` | `report.py` 数据源 |

相关验证：`python3 scripts/report.py` 核对实际引用的 PNG/JPG 摘要并生成对比表。2026-12-04 的启动、整数着色器和存档交接结果只保留必要元数据、哈希与数值；原始游戏截图、存档及未发布 trace 保持在本地忽略目录，不生成下载链接。

## 覆盖范围

本代码地图范围涵盖仓库第一方界面外壳（`web/`）、补丁集（`patches/`）、准备与对测脚本（`scripts/`、`bench/`）、自动化回归入口（`tests/`）及文档主题与构建门禁（`docs-site/`）；`web/vendor/frameflow/` 具体内部网络与双端计算细节交由上游 `frameflow` 仓库维护与说明，`web/vendor/` 中源自 PPSSPW 衍生界面与第三方字体图标文件在根资产清单 `ASSETS_LICENSES.md` 中列明边界。

证据状态：除特别标注外，本页基于当前源码已确认。

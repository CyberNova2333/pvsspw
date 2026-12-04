# PVSSPW：一次真实主流程

玩家打开工作台并选中本地游戏镜像后，页面壳层必须先完成存储同步锁申请、浏览器底层特性核查、图形适配器选择以及核心工作线程池规划，才能把执行控制权交给同域引擎框架与 WebAssembly 工作线程，并在最终呈现端协调空间放大与神经网络插帧、超分。本指南沿本地启动一台游戏的真实过程追踪这些交接。

难点在于多个异步线程与共享存储之间存在严格依赖：如果另一标签页正在占用本地游戏库、浏览器缺失同步文件句柄能力、或者只有软件光栅渲染器却试图启动 AI 后处理，系统必须在核心进入渲染循环前就完成拦截、降级或清理，不能把半启动状态残留在工作线程里。

下表概括源码中主要输入与运行分支的对应关系：

| 输入或状态 | 动作与结果 |
| --- | --- |
| 具有安全上下文、OPFS 同步句柄与硬件 WebGPU | 完成安装与选线程，开启同设备渲染并允许按需启用插帧、超分或 FSR 1 |
| 浏览器仅有软件 WebGPU 适配器（SwiftShader 等） | 自动标记 `uiPresent=software` 并强制关闭 `GameFI` 与 `GameSR`，改走二维画布呈现 |
| 游戏 Worker 的 WebGPU 设备或所需管线失败，但通过 WebGL2 像素校验 | 显示「使用 WebGL2 启动」，软件设备需要确认。此模式关闭 FSR 1、GameFI 与 GameSR |
| 另一同源标签页持有游戏库锁 | 当场抛出独占冲突提示；缺少 Web Locks 的页面也须取得 OPFS 文件锁 |
| iframe 等待 5 秒后仍未就绪 | 显示 `player-loading`，就绪后自动恢复检测并接续当前仍有效的游玩深链 |
| 浏览器不支持安全上下文、JSPI 或 OPFS 同步文件句柄 | 运行环境检查返回 `fatal` 级错误条目，阻止进入游戏启动流程 |

```mermaid
flowchart TB
    UI["工作台安装与游戏库锁"] --> PF["平台与实际渲染 Worker 检测"]
    PF -->|"缺少必需能力"| RJ["显示启动诊断"]
    PF -->|"后端验证通过"| TH["选择线程并启动核心"]
    TH -->|"硬件 WebGPU"| FX["同设备后处理与显示"]
    TH -->|"软件 WebGPU，玩家确认"| SW["关闭 AI 后处理并呈现软件帧"]
    TH -->|"WebGL2"| GL["基础游戏画面"]
```

## Step 1: 导入游戏归档并锁定单一操作标签页

玩家选择游戏安装包或安装目录后，工作台先取得跨页排他锁。支持 Web Locks 时保留不等待的 `pvsspw-library` 锁，同时由专用 Worker 持有 OPFS 标记文件的排他句柄；缺少 Web Locks 时仍必须取得文件锁。另一标签页正在游戏或写入时立即拒绝本次动作，不能退化为无锁写入。拿到锁后，导入器校验归档、识别标题编号并写入本地存储。正常退出或页签消失后释放对应句柄。

导出、删除和恢复存档显式绑定目标配置。恢复文件选择框打开时就记下配置，之后切换界面不会改写这个目标；后台先验证存档结构，再显示目标配置和覆盖确认。

游戏里的 SAVE 和战后提示会打开存档槽。确认后，界面等待浏览器实际持久化，显示「保存完成」后再关闭标签页。失败会保留重试，覆盖确认显示所选槽位。使用同一来源和浏览器配置重开，从标题按 START 读回该槽；桌面日版首战的进度标志是序章第二项「いつかの１ヶ月間」。[存读档与跨页验收](../modules/benchmark-and-workbench.md#游戏内存档与关页读回)

[跨页存储锁](../../web/library-lock.js) 定位 `storageLock`；[游戏库写入逻辑](../../web/library.js) 定位 `install`、`patch`；[存档导出与校验](../../web/files.js) 定位 `exportSaves`、`restoreSaves`。

## Step 2: 核对致命运行时能力与独立图形适配器

点击启动游戏之前，平台检测模块确认安全上下文、`WebAssembly.Suspending`（JSPI）、离屏画布转移和 OPFS 同步文件句柄；缺少必需项时标为 `fatal`。并行进行的图形检查首先进入游戏 Worker，在候选设备上编译纹理转换和默认核心所需的真实 GXP 绘制源码。正常成功立即返回，不再创建辅助 GPU Worker 或 Window 设备。WebGPU 未通过时，游戏 Worker 可以绘制并读回一个 WebGL2 像素，校验成功才允许该后端启动。辅助和主线程检查只在失败路径补充诊断；仅辅助已验证的软件设备在指定 Worker 失败条件下可供玩家确认使用。

如果 iframe 5 秒后仍未提供播放器，外壳显示等待加载，并在就绪后协调一次自动检测。图形检查先结束、平台检查仍待完成的竞态也会补测真实 renderer。待启动深链在此期间保持未处理，恢复时只执行当前 URL 的有效目标；正在游戏、已经导航离开或过期检测结果都不能重新启动旧请求。[探测阶段与延迟恢复](../modules/graphics-and-startup.md)

游戏在同一渲染目标内读取局部区域时，WebGL2 和兼容模式 WebGPU 使用原纹理格式。日版首战会走到这条路径，可用角色起跳和落地核对可控画面；启动编译检查本身不替代这一实游验证。

[平台能力检查](../../web/platform.js) 定位 `checkPlatform`、`testFilesystem`；[图形适配器探测](../../web/graphics.js) 定位 `findGraphics`、`probeGraphics`。

## Step 3: 确定本局游戏执行线程数量与注入参数

在创建游戏核心 Worker 前，线程决策模块读取用户显式开关：如关闭了并行则回退单线程模式；如指定了一至八的数值则直接使用手动线程数；否则按设备逻辑核心数留出宿主余量，并在二至六的上限范围内并行启动多个短时测速 Worker，以不超过峰值吞吐九折为条件选中规模最小的线程池，对经实测的指定平台与特定日版样例则直接复用最优的三线程配置。随后引擎框架劫持 `window.Worker`，将选好的适配器偏好、硬件或软件呈现方式，以及用户保存的 `GameFI` 和 `GameSR` 预设拼接为 Worker 查询参数。

[自适应线程策略](../../web/thread-policy.js) 定位 `chooseThreadPolicy`、`guestWorkerLimit`、`selectWorkerCount`；[引擎集成封装](../../web/engine.js) 定位 `start`、`window.Worker`。

## Step 4: 在同设备计算环或软件回退通道中协调后处理

核心工作线程最先以模块方式加载后处理协调脚本。在硬件渲染路径下，该模块在探测探针和上游核心运行之前包裹原生 WebGPU 接口，只要适配器支持就自动申请 `shader-f16` 扩展，并在开启插帧或 AI 超分时把核心原本直写的交换链获取偷换为同一设备下的三槽纹理环，从而在不回读显存的前提下完成双帧光流推理、残差二倍超分以及帧间插值。若是软件渲染路径，`requestedPreset` 与 `requestedSrPreset` 强制设为关闭，工作线程改为把像素数据传回宿主以二维画布刷新。另外在同时配置缩放模式时，AI 超分开启后会自动屏蔽原生 `fsr1` 标志避免重复后处理。

[同设备后处理拦截器](../../web/frameflow-worker.js) 定位 `PRESETS`、`SR_PRESETS`、`ensureRingAndSession`；[引擎输出协商](../../web/engine.js) 定位 `postMessage` 中关于 `fsr1` 与 `srActive` 的互斥逻辑。

## Step 5: 呈现画面与捕获标准化对测指标

画面最终通过离屏画布输出，独立探针在不干预核心主循环的前提下挂载于命令队列提交端：只有当某个命令缓冲区真正渲染或拷贝进游戏表面纹理且与上一提交纹理不同，才向外发出 `pvsspw-submit` 时间信号；同时引擎侧保持窗口失焦监听、虚拟手柄状态同步以及 `flush-game-data` 显式存盘指令处理，并在用户点击退出后等待 Worker 彻底释放 OPFS 句柄才完成生命周期清理。

[GPU 提交探针](../../bench/worker-probe.js) 定位 `GPUCanvasContext`、`GPUQueue.prototype.submit` 拦截钩子；[对测对比脚本入口](../../scripts/run.mjs) 定位样本指纹校验与浏览器启动流程。

## 下一步与验证入口

排查页面壳层、核心补丁或脚本修改入口，请直接查阅[按职责找代码](../code-map.md)；如需确认后处理纹理环与原生 FSR 1 的切换与互斥边界，继续阅读[FSR 1 与 FrameFlow 同设备零拷贝管线](../modules/frameflow-and-fsr1-pipeline.md)。

可通过仓库根目录下的 `node --test tests/*.test.mjs` 验证线程策略、图形过滤与探针逻辑；完整界面流验证则需先执行 `python3 scripts/serve.py vitaslop --fixed --port 18747` 并配合 Vulkan 驱动运行 `node tests/workbench.mjs --intel`。

## 公共入口与本地对测的分界

公开入口先经 `web/public/bootstrap.js` 建立 Service Worker 同源隔离，再载入原有壳层和游戏 iframe。`scripts/build_public.py` 从固定上游与默认 12 段补丁编译，核对[构建收据](../modules/core-patching-and-smp.md#构建收据与公共打包)后静态组装模块；`web/public/playback.js` 只记录真实呈现提交与故障，不包含本地基准控制器。公共产物没有固件覆盖包或商业游戏。`tests/public-pages.mjs` 验证空库与两套 Wasm；自行提供输入的本地实游另有哈希和章节记录，不能混同两个测试范围。本地对测原服务和入口仍保留。

证据状态：除特别标注外，本页基于当前源码已确认；2026-12-04 的新增行为在本地验证，线上版本以公开站的 `demo-info.json` 为准。

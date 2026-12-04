# 游戏图形探测与启动恢复

启动前必须确认游戏工作线程能建立所需管线。网页主线程能够取得设备，不能证明游戏 Worker 中的同一接口、编译器与离屏画布也能工作。本页说明 2026-12-04 更新如何验证这个边界，以及怎样在播放器较慢加载时继续原有操作。

## 先验证游戏 Worker，再补充诊断

[图形检测器](../../web/graphics.js) 的 `probeGraphics` 先调用 iframe 提供的真实渲染探测。它在核心模式、兼容模式和后备模式中分批尝试适配器；每个候选依次创建设备、编译代表 YUV 色度宽度运算的计算管线，再编译包含当前核心 `portable.wgsl` 半精度寄存器代码的最小绘制管线。两项是启动时的编译检查，完整画面正确性另由实游验证。

默认 12 段补丁核心把色度计算改为右移，并替换容易触发部分 OpenGL 后端编译失败的整数实现。[GPU 偏好入口](../../web/gpu-preference.js) 接收构建生成的 `?yuv=shift`，同一构建的 `/probe-gxp-f16.wgsl` 提供绘制源码。资源缺失或绘制编译失败返回 `draw-pipeline-failed`，不能记为 WebGPU 通过。历史四段 `--battle` 构建保留其对应的探测路径，不能混用默认核心的成功标志。[构建收据](core-patching-and-smp.md#构建收据与公共打包)约束源码、补丁和实际文件的对应关系。

| 实际渲染探测结果 | 启动决策与诊断 |
| --- | --- |
| WebGPU 纹理及所需绘制管线通过 | 返回游戏 Worker 的适配器；不创建辅助 GPU Worker，也不调用 Window GPU |
| WebGPU 失败或仅有软件设备，硬件 WebGL2 像素检查通过 | 选择硬件 WebGL2，保留 `webgpuFailure` 与原失败阶段；关闭 FSR 1、GameFI、GameSR |
| 游戏 Worker 未响应或超时，辅助 Worker 已验证软件纹理管线 | 保留显式软件启动确认；不据此允许未经游戏 Worker 验证的硬件启动 |
| 绘制或纹理编译失败，只有 Window 设备成功 | 保留实际编译失败；Window 的结果只供排查 |
| 没有传入游戏 renderer 的独立调用 | 沿用辅助 Worker 检测接口 |

失败路径的 `history` 按实际发生顺序保留 `render-worker`、`probe-worker`、`window`；正常成功只有第一项。单个候选超时后释放已取得的设备，迟到的设备或编译结果不能更改已完成的判定。对应的行为与释放检查在 [图形兼容回归](../../tests/graphics-compatibility.test.mjs)，静态 Worker 故障组合在 [静态图形验收](../../tests/static-graphics.mjs)。

## 播放器延迟就绪与游玩深链

外壳等待 iframe 的 `vita-ready` 最多 5 秒。尚未得到播放器时，返回 `player-loading` 并显示“完成后会自动重新检测”，不启动辅助 GPU 探针。随后有两条互补恢复路径：已显示等待状态时，由就绪事件重新检测；若就绪发生在并行的平台检查完成之前，则在提交本轮结果前只重新检测一次真实 renderer。

[外壳控制器](../../web/shell.js) 的 `probeGameWorker`、`detectEnvironment` 和 `route` 共同维护这个状态。检测代次阻止旧结果覆盖新选项；正在运行游戏时不自动重检。`#/play/<titleId>` 在播放器未就绪时保持未处理，恢复后读取当前 URL 再执行；玩家已经离开该页面就取消，等待期间改选另一游戏只处理新目标。重复就绪事件不重复启动；启动拒绝仍通过既有错误提示显示。

[延迟就绪验收](../../tests/player-readiness.mjs) 使用真实桌面 Edge，覆盖引擎延迟 6.5 秒、引擎延迟且平台检查延迟 8.5 秒、引擎始终不就绪三个场景。前两项最终只做一次真实渲染探测，后一项不创建图形 Worker。就绪后的重复事件不会新增探测。

[游玩路由回归](../../tests/play-route.mjs) 另用真实浏览器加载生产外壳，以内存替身提供游戏库和播放器，禁止 GPU、Worker、WebGL、Wasm 与 OPFS，并将等待计时缩短到 30 ms。七项覆盖晚就绪、离开页面、替换待启动目标、平台检查较慢、初始已就绪、renderer 失败和启动拒绝。它验证的是控制流，不是实游或图形性能。

## 已归档的验证与局限

[整数着色器汇总](../../results/runs/edge-pentagram-portable-shaders.json) 对齐三组实际 Wasm 响应、核心补丁标识、前端摘要、63 个安装文件、3 个游戏线程与 150 ms 队列规则。Linux 桌面 RTX 与 virgl 虚拟机均使用兼容模式 WebGPU，通过变化的两帧片头、槽 4 的后续章节读回及零 GPU 错误检查；virgl 负对照仅把启动探针换为旧版绘制着色器，实际游戏核心保持一致，结果明确报告 `draw-pipeline-failed` 并以硬件 WebGL2 完成同样检查。

[GPU 数值回归](../../tests/portable-shaders.mjs) 在上述两类实际 GPU 环境各验证 1,690,171 个输出值、7 个生产计算入口，结果均为零差异、零验证错误。覆盖半精度舍入与打包边界、全部 RGB565 值、全部 BC3 alpha 端点对和指定整数边界；不等于穷举全部浮点位型、完整纹理解码器、ETC2 所有管线或游戏视觉。数值测试的 GPU 回读只在测试中使用。

[启动汇总](../../results/runs/edge-renderer-startup.json) 对同一核心做每后端四轮 ABBA 故障试验，以及每版一个普通样本。故障 Worker 已实际收到请求但不回包，旧版等到辅助检测截止，候选不创建辅助 Worker：

| 桌面 Edge 158 故障场景 | 旧版两轮平均 | 候选两轮平均 | 辅助 / 实际渲染 Worker |
| --- | ---: | ---: | --- |
| 硬件 WebGPU | 18,112.3 ms | 105.6 ms | 1 / 1 → 0 / 1 |
| 硬件 WebGL2 | 18,171.3 ms | 99.2 ms | 1 / 1 → 0 / 1 |

计时从首次探测 Worker 构造到页面观测到检测完成，不含完整导航或游戏首帧。普通样本数量不足以推断通用加速比例。本轮未测 Android 实体设备与持续游戏 FPS。报告分别列出 GPU 实游、数值计算、真实延迟加载和无 GPU 路由夹具，见[设备与核心对比](../../results/COMPARISON.md)。

## 复测入口

纯逻辑与路由回归可在安装测试依赖后运行：

```sh
node --test tests/graphics-compatibility.test.mjs
node tests/play-route.mjs artifacts/play-route/results.json
```

受控启动计时由 [启动对照脚本](../../bench/renderer-startup.mjs) 接收静态站目录、旧版 `graphics.js`、`webgpu` 或 `webgl2` 模式和输出 JSON；[启动汇总器](../../bench/summarize-renderer-startup.py) 校验同一核心、实际请求回执、最终脚本摘要与路由回归后才写版本化结果。真实游戏复测另用 [管线验收](../../bench/graphics-pipeline.mjs) 与 [整数着色器汇总器](../../bench/summarize-portable-shaders.py)，所需游戏、固件、存档夹具与截图保留在本地忽略目录，仓库只归档摘要和数值。

启动对照的旧图形模块可从本次拆分提交中取得，不依赖开发机备份。先将 `static_site` 指向按[公共构建契约](core-patching-and-smp.md#构建收据与公共打包)生成的静态目录，再在有硬件图形会话的 Linux Edge 环境顺序执行：

```sh
out=artifacts/renderer-startup
mkdir -p "$out"
git show 6b21ff11abdac45f4b3850c13fe473ee91d6f5f3:web/graphics.js > "$out/graphics-before.js"
node bench/renderer-startup.mjs "$static_site" "$out/graphics-before.js" webgpu "$out/webgpu.json"
node bench/renderer-startup.mjs "$static_site" "$out/graphics-before.js" webgl2 "$out/webgl2.json"
```

计时脚本自行创建和关闭回环服务。延迟就绪测试另在一个终端提供该静态目录，在另一个终端运行 `node tests/player-readiness.mjs <回环地址> "$out/readiness.json"`。路由绿例使用上面的 `tests/play-route.mjs`；红例是本轮慢加载组合修复中间态的独立记录，并非原配额中断时的缺陷结论。完整汇总通过 `--baseline-graphics`、`--play-route`、`--play-route-baseline` 显式传入对应文件；缺少原始红例记录时只能复测当前绿例，不应伪造或跳过汇总校验。

继续定位修改入口可查[代码地图](../code-map.md)，存档落盘与跨页切换则见[工作台存档机制](benchmark-and-workbench.md)。

证据状态：除特别标注外，本页基于当前源码已确认；设备结果来自链接中的本地验证记录，线上版本以公开站的 `demo-info.json` 为准。

# Vitaslop 补丁栈与自适应线程策略

将原版上游 Vitaslop 纳入网页对测工作台，需要解决两大工程瓶颈：原提交运行特定商业游戏时在指令译码与协程唤醒阶段直接报错中断，且多核环境盲目创建过多 WebAssembly 工作线程反而在浏览器核显场景下产生调度内耗。PVSSPW 通过递增源码补丁与启动前自适应微基准同时化解这两个问题。

## 默认 12 段补丁与历史战斗构建 (`build_vitaslop.py`)

为维持上游 MIT 代码许可边界清晰，仓库不检入修改后的完整 Vitaslop 文件，而是以锁定的上游提交 `a6bd7788c9205ab9208f1970bc2de8e49e3ccd2e` 和有序补丁重建。默认播放器与公共构建采用以下 12 段；`--battle` 保留前四段，供既有战斗对照复现：

1. **`vitaslop-firmware.patch`**：修补模块加载与重定位逻辑，并在内核映射层追加基础字符串长度等符号支持，为挂载系统外部模块扫清障碍。
2. **`vitaslop-playback.patch`**：修正输入控制键位状态同步、视音频播放句柄读取流控及外部可覆盖参数表。
3. **`vitaslop-battle.patch`**：针对 `Battle Pentagram` 战斗切入崩溃问题，修正 ARM 跳转表识别分支以及协程在等待内核线程信号唤醒时的丢失缺陷。
4. **`vitaslop-fsr1.patch`**：在显示后端接入原生两通道 WGSL 空间放大器（EASU + RCAS）。
5. **`vitaslop-compat-depth.patch`**：为兼容设备提供可用的深度采样路径。
6. **`vitaslop-webgl2.patch`**：增加核心 WebGL2 后端与真实呈现统计。
7. **`vitaslop-rtt-window-views.patch`**：按设备能力选择渲染目标局部拷贝视图，修复首战场景黑屏。
8. **`vitaslop-save-dialog.patch`**：把游戏提供的保存、读取槽及确认结果接入网页存档界面。
9. **`vitaslop-save-commit.patch`**：在实际持久化完成后才报告保存成功，写入失败保留重试。
10. **`vitaslop-save-profiles.patch`**：为存档数据接口显式绑定配置，避免跨页或切换配置后访问错误目标。
11. **`vitaslop-yuv-chroma-shift.patch`**：用整数右移计算 YUV 色度宽度，避开已复现的后端编译失败。
12. **`vitaslop-portable-integer-shaders.patch`**：替换半精度寄存器与纹理解码中的整数实现，保持已测数值结果并兼容目标 OpenGL 编译路径。

在构建期间，`apply_stack` 利用隔离的临时 Git 索引逐个预演补丁树哈希；如果开发者工作目录正停留在某一完整前缀之上，脚本只继续应用剩余未合入补丁，一旦检测到无关散乱修改即刻中止防止混淆基线。同时，`make_overlay` 会校验本地提取固件中的 `libsas.suprx` 摘要，生成结构确定的独立 `vitaslop-sas.zip` 覆盖包，保证复现测试时核心不直接夹带固件转储进入产物目录。

对应源码：[核心构建脚本](../../scripts/build_vitaslop.py) 的 `DEFAULT_PATCHES`、`BATTLE_PATCHES` 与[补丁目录](../../patches)。图形修复的实际编译、实游和数值范围见[游戏图形探测与启动恢复](graphics-and-startup.md)。

## 构建收据与公共打包

源码补丁已经存在，并不证明磁盘上的 Wasm 由这份源码构建。[构建脚本](../../scripts/build_vitaslop.py) 的 `run_core_build` 在编译前记录上游、源码树和每段补丁的摘要，并先移除旧收据；编译成功且输入未变化后才原子写入上游检出的 Git 元数据目录，文件名为 `pvsspw-build-receipt.json`。收据同时记录单线程与多线程 Wasm、JS、构建标识，以及默认核心的实际 `portable.wgsl` 输出摘要。

[公共构建器](../../scripts/build_public.py) 在组装前后调用 `validate_build_receipt`，逐项检查所需补丁、源码与产物；打包后的 `publication-files.json` 包含两套核心、`gamedata.js` 和 `probe-gxp-f16.wgsl`。旧 Wasm、过期收据、修改后的着色器或混合输出均会中止。`--preview-source` 只读验证现有完整补丁树与收据，标记 `testBuild`，不能借此给旧产物附加新补丁标识或用作正式发布来源。

本地 `make_overlay` 所需的用户固件与公共构建分离。公开入口始终不打包游戏、固件覆盖包、基准输入或本地启动器；[公共发布工作流](../../.github/workflows/player-pages.yml) 从锁定源码和补丁构建。[收据回归](../../tests/test_build_receipt.py) 与[公共打包测试](../../tests/test_public_build.py) 验证这些拒绝边界。

## 启动期自适应线程决策 (`thread-policy.js`)

核心启动时即一次性分配好共享调度器并绑定线程；一旦进入游玩便不能热更池大小。因此 `chooseThreadPolicy` 必须在每次打开游戏前依据配置优先级完成确定性选型：

```mermaid
flowchart TB
    Start["chooseThreadPolicy(knobs, device)"] --> M0{"VITASLOP_SMP === '0'?"}
    M0 -->|"是"| Single["single 模式（单线程）"]
    M0 -->|"否"| M1{"VITASLOP_SMP_WORKERS<br/>在 1..8 合法范围?"}
    M1 -->|"是"| Manual["manual 模式（按用户指定）"]
    M1 -->|"否"| Bud["计算设备线程预算 limit<br/>guestWorkerLimit(cores, memory)"]
    Bud --> BenchCase{"是否命中已知实测配置?<br/>PCSG00214 + Linux Edge 157<br/>+ 24核/32G Intel Xe-LPG core"}
    BenchCase -->|"是"| Game["game 模式（直接固定 3 线程）"]
    BenchCase -->|"否"| Probe["并行启动限额内微测速 Worker<br/>选吞吐达峰值九折的最少线程"]
    Probe -->|"测速超时或异常"| Fallback["budget 模式（按 limit 回退）"]
```

这一分层判定背后的实测动因直接记录在代码注释与单元测试中：
- `guestWorkerLimit(cores, memoryGiB)` 固定从 CPU 总核心数中减去 2（为宿主渲染呈现线程与浏览器调度留出余量），并受内存分档约束（2 GiB 以下上限 2 个、4 GiB 以下上限 4 个、更高内存上限 6 个，与 Vita 三颗应用核心各自配双工位对应），最终钳位在不低于 2 的整数上。
- `measureParallelism` 按二至上限递增及逆序双趟测算纯并行算力，再由 `selectWorkerCount` 取吞吐达到最大实测值九折时的**最小**线程池规模，避免多出的线程数只带来微弱增益却增加跨 Worker 争用。
- 如果微基准在 1.2 秒内超时或发生运行时异常，`chooseThreadPolicy` 自动退回到计算得到的 `budget` 线程上限保证启动不中断。

对应源码：[线程策略模块](../../web/thread-policy.js) 与 [策略单测](../../tests/thread-policy.test.mjs)。后续渲染呈现与同设备后处理协同细节见[FSR 1 与 FrameFlow 同设备零拷贝管线](frameflow-and-fsr1-pipeline.md)，改动定位回到[按职责找代码](../code-map.md)。

证据状态：除特别标注外，本页基于当前源码已确认；24 核 Intel Xe-LPG 三线程高于六线程的具体对战成绩依据源码注释与既有对比表。

# 指南变更记录

| Timestamp | Request | Actions | Verification | Result |
| --- | --- | --- | --- | --- |
| 2026-12-04 Asia/Shanghai | 整合持久化、图形兼容与启动恢复并准备分批发布 | 在远端文档基础上同步默认 12 段补丁、构建收据、存档配置与 OPFS 锁、实际纹理/绘制探针、renderer-first、慢 iframe 与游玩深链；保留既有中央站入口和主题 | 隔离发布树 49 项 Node、16 项 Python（4 公共构建 + 12 收据）、7 项无 GPU 路由、3 项真实 Edge 就绪场景、9 组静态图形故障组合及公共双 Wasm 验收通过；123 文件静态清单核对通过；23 项文档站测试与生产构建通过，指南校验 0 错误。复测入口新旧文案和补丁栈正反例、历史构建实际 HTTP 探针选择均通过。图形实游与数值证据见分组报告，未重跑 Android 或持续 FPS | Synced through 0a12f66ccfc9dc9910725760288c311b0dc65f49。本地验证与部署分开记录，线上版本以 `demo-info.json` 为准；历史原始 trace 与游戏截图未随本次发布新增 |
| 2026-12-03 Asia/Shanghai | 修复首战后黑屏与关页读档 | 接入由游戏驱动的存档槽、确认与结果，保存后从标题读回 | RTX 5070 Ti Laptop，Playwright 无头 Edge 158，硬件 WebGL2 槽 4 与兼容模式 WebGPU 槽 2 均在新标签页恢复相同解锁章节 | Synced through 56a20288212ab537fd4e4745dcce0fd5c0da4e1d。结果来自发布前本地构建，Android 实体手机待测 |
| 2026-12-03 Asia/Shanghai | 修复兼容设备进入首战后的黑屏 | 为两类渲染目标局部拷贝统一选择可用视图 | 同一日版样例、桌面无头 Edge、同一块 RTX，WebGL2 与兼容模式 WebGPU 均捕获角色离地及落地。32 项 Node、4 项公开构建测试和双 Wasm 静态站验收通过 | Synced through 4cd5d3047ac5efca7714851a1521e2819d743de2，记录该发布基线上的修复 |
| 2026-12-03 Asia/Shanghai | 更新纯网页渲染预览 | 默认播放器在游戏 Worker 验证并协商 WebGL2，保留 WebGPU 优先和历史战斗构建 | 32 项 Node 测试、4 项公开构建测试和 23 项文档测试通过。无头 Edge 在静态候选站完成双 Wasm 初始化，日版 PCSG00214 显示警告和两帧不同的片头画面 | Synced through db2b50a8934011bd467cc336fe8577677a2725ca，记录该基线之上的候选版本 |
| 2026-11-25 12:22 Asia/Shanghai | 同步其余文档站共享主题、`<ApiExplorer>`、`<DiagramFrame>` 架构交互图与统一样式编排 | 引入 `.vitepress/theme/`（蓝网格、纯享模式、字体与动效含 `i18n/toggle` 清理修复）、新增 `pvsspw-architecture.html` 与双语 `api-spec.ts`、统一首页/侧栏/文档分级结构，并补齐 `AGENTS.md` 与 `ASSETS_LICENSES.md` | 同步后将复跑 `validate_repo_docs.py`、`docs-site` 测试与生产构建、`meta.json`/UTF-8 及 `node --test` | Synced through 322eeb9ae057894d6012499c4e30e8e3f05098f6；本条随当前主题同步提交生效 |
| 2026-11-25 11:04 Asia/Shanghai | 补齐 PVSSPW `repo-docs/` 中文源码指南并接入 VitePress 双语文档站与 Pages 工作流 | 新建 Standard 模式源码指南（总览、五步主流程、代码地图、三篇专题模块、术语表、源码证据、读者模拟复核），更新 `AGENTS.md`/`CLAUDE.md`、`meta.json`/`README*`，并构建 `docs-site/` 与 `.github/workflows/docs-pages.yml` | `validate_repo_docs.py`（0 errors, 2既有许可文本警告）；`pnpm --dir docs-site test`（1/1 通过）；`vitepress build --base /pvsspw/`（1.75s 通过）；`node --test tests/*.test.mjs`（11/11 通过）；`meta.json` & UTF-8 校验通过 | Synced through 92b65f433d7a027f3210bbb35d71727087d04796；上述校验已于本次提交前完整实跑通过 |

## 本轮验证与范围边界

- 文档站点构建输出（VitePress 默认主题）与工作台自身运行时目录相互隔离，不打包商业样本测试产物、固件转储或大体积快照归档。
- 纯 JS 策略/探针单元测试、结构校验与 VitePress 构建已于本轮实际执行通过；重编 Vitaslop 原生 Wasm 与桌面/移动端长时游戏战斗实测仍以既有验收口径单列，未在本轮文档变更中重跑。

Synced through 92b65f433d7a027f3210bbb35d71727087d04796

- 2026-12-02：Synced through c6985f71；新增公共静态构建、隔离引导和纯播放统计；独立检出、四段补丁编译两套 WASM 与无原生隔离头的浏览器验证成功，11 项现有 Node 与 4 项新增打包单测通过。未使用游戏/固件，未进行真实游戏及物理 GPU 兼容性验收。

- 2026-12-03 17:15 Asia/Shanghai：Synced through 8a7bb3afaf1dec25e4df015a68d462b8510b2ffe；本次仅同步中央文档语言主题与代码地图。明确中英文 URL 优先，仅项目中立根首页按偏好导流；菜单在同项目对等语言路径间补回遗漏查询参数，保留原钩子与目标锚点，现有显示偏好读写处理存储限制。文档构建前执行回归，23/23 测试与实际 `/pvsspw/` 生产构建通过；旧语言实现同夹具 10 项失败，旧桌面和手机菜单均实际丢失查询参数。Edge 的 10 个正常语言/菜单场景通过；拒绝存储时英文 URL、默认阅读模式和本页切换通过，但固定 VitePress `check-dark-mode` 仍报告 1 个启动异常，未宣称整个主题零错误。文档线上快照另行核验，已通过完整 CI 的 8a7bb3a 播放器及双 WASM 不重发。

- 2026-12-04 Asia/Shanghai：Synced through 0742a53b9c07ecea96b59de14438fc5e0cd64160。生产行为锚定 `d4983792eaf322b7b5c0d47a99ccdceec56e1432`，本条继续核对拆分的复测脚本与六组新增报告；文档只同步这些直接依赖，保留旧报告与已上线主题，未加入旧性能实验原始数据。

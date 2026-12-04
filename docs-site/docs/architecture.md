---
repoGuideSource: repo-docs/README.md
---

# 架构全景与交互图谱

PVSSPW 把**工作台门禁与存档锁**、**默认 12 段补丁重编版 Vitaslop 核心**、**同设备 WebGPU 后处理纹理环**以及**离线基线对测编排**收拢在统一工程结构下，严格与商业游戏与系统固件隔离。历史 `--battle` 构建仍保留前四段补丁。

本次更新用构建收据绑定源码、补丁与实际产物；保存成功等待持久化，跨页操作由 Web Locks 与 OPFS 句柄共同保护。图形检查先验证游戏 Worker 的纹理转换与实际绘制代码，成功就跳过辅助 GPU 探针；播放器慢加载时自动恢复检测，并接续当前仍有效的游玩深链。线上版本以公开站的 `demo-info.json` 为准。

Linux 桌面 RTX 与 virgl 虚拟机已有实游和数值验证，启动对照与七项无 GPU 路由回归分别记录。Android 实体设备和本次更新的持续 FPS 待测。[图形、启动与证据边界](/docs/performance#游戏图形探测与启动恢复)

<DiagramFrame
  src="/diagrams/pvsspw-architecture.html"
  title="PVSSPW 浏览器工作台、Vitaslop 补丁核心与同设备零拷贝后处理架构图（支持平移 / 缩放 / 节点探查）"
  aspect="940 / 345"
  new-tab-label="在新窗口全屏打开 ↗"
/>

## 源码深潜入口与活文档总览

- [一次真实运行走查（源码）](/docs/walkthrough)：顺着跨页文件锁、平台与真实渲染探测、SMP 选核、同设备 AI 拦截和 `pvsspw-submit` 追踪交接与拒绝边界；
- [代码地图（按职责定位）](/docs/code-map)：按 `web/`、`patches/`、`scripts/`、`bench/`、`tests/`、`results/` 索引改动入口与验证方式；
- [工程决策与对比口径](/docs/decisions)：核对三线程特例依据、互斥边界及 `repo-docs/change-log.md` 验证台账。

---

<!--@include: ../../repo-docs/README.md-->

---

<!--@include: ../../repo-docs/glossary.md-->

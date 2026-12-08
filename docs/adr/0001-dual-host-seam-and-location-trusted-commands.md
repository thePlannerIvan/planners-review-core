---
status: accepted
---

# 双宿主同构接缝、位置信任发现与命令权责边界

`planners-review-core` 对所有业务审阅面保持零业务语义：宿主只负责呈现页面、校验路径包含性、原样落盘草稿与提交并转交唤醒，`capabilities` 始终取「宿主支持 ∩ 桥提供 ∩ 面声明 ∩（`command` 时）核心认可」的交集。命令后端不硬编码在底座或宿主插件中，而由各工作台 Skill 在自身根目录声明 `review-backend.json`（`review-backend/1`），由 `scripts/lib/review-command.mjs` 仅在受信安装根中按位置信任发现并强制校验系统与执行安全底线（入口包含、禁止 `author: "model"`、禁止路径/可执行参数覆写、字节上限与超时）。

区分浏览器可调操作与模型独占 CLI 操作本质上是业务工作台的权责边界，而非传输层系统安全问题：新后端应优先将浏览器接口与模型 CLI 子命令物理隔离；`review-backend.json` 中的 `model_only_routes` 设为可选字段（默认 `[]`），仅用于共用入口的存量后端在冷启动前预拦截模型独占路由，避免`审阅接缝（Review Seam）`与后端业务逻辑耦合漂移。

## Considered Options

- **在 `review-backend/1` 强制要求必填白名单 `browser_routes` 或必填黑名单 `model_only_routes`（否决）**：强迫本身已物理拆分浏览器路由与模型 CLI 的后端重复维护一份路由表，一旦下游增删命令（如退役 `checkout`），`审阅接缝（Review Seam）`测试便与下游状态脱节。
- **在审阅接缝彻底移除 `model_only_routes` 预拦截（否决）**：虽简化传输层，但对仍共用单一脚本入口的存量 Python 后端（如 `planners-board`）会让误触发的模型命令每次冷启动一次子进程才被拒绝，且破坏既有兼容契约。
- **在底座硬编码下游后端列表或将命令处理搬进 DSH 插件（否决）**：违反宿主不解释内容与零跨仓硬耦合边界，每次新增工作台都需发版重启宿主插件。

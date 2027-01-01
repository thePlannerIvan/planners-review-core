---
status: accepted
date: 2026-12-31
---

# 独立网页批注归 planners-annotate

在 Core 和 Dock 直接识别网页批注，要求两个宿主随单一业务同步升级。将独立 HTML 入口、浮层、资源、锚点、草稿恢复和令牌同步迁入独立 Skill 与仓库 planners-annotate，由它生成普通审阅面，两个宿主只提供通用能力。

本决策替代 [ADR-0002](0002-shadow-dom-annotate-token-sync.md) 中由 Core 持有批注资源的安排。保留原产物和 `artifact-annotations/1` 数据语义，迁移时退役 `open-artifact.mjs` 和 `annotate:true`，不保留转发入口。旧批注面须重新生成，普通审阅面继续可用。

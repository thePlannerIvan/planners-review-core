---
status: accepted
date: 2026-12-31
---

# 每个工作台实例绑定原 Agent 与原对话，提交后主动投递

文件会被多个对话打开，前台会切换，等待任务也可能先于人工审阅结束。启动时锁定原 Agent 和原对话，提交持久化后默认向该绑定排队投递。只有缺少主动投递能力时才使用已绑定的等待通道，投递结果未知时禁止切换通道补发。

Core 负责提交关联、去重、路由与回执解释。宿主适配器负责展示与投递，DSH 保留 Dock。业务工作台负责认领与完成证明。分开记录投递和处理，允许显示等待确认，避免重复执行或误报成功。沿用 [ADR-0001](0001-dual-host-seam-and-location-trusted-commands.md) 的能力交集与 [ADR-0003](0003-vendored-seam-core-mirror-and-host-hardening.md) 的安全边界及命令非重放约束。

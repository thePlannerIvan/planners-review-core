# Review Core 技术说明

[返回使用指南](README.md)

## 给自己的 Skill 接入 `review-surface/2.0.0` 双宿主审阅

1. **页面接入**：入口 HTML 推荐保留裸标记 `{{REVIEW_BRIDGE}}` 独占一行（省略时两宿主也会兜底注入，仅校验器给出警告）。
2. **编写 `review-surface.json`**：遵循 [contracts/review-surface.schema.json](contracts/review-surface.schema.json)（7 个必填字段：`contract_version`、`id`、`title`、`project_root`、`dir`、`entry`、`wake`；可选 `description`、`feedback`、`draft`、`watch`、`command_backend`、`capabilities`）。
3. **桥接口调用**：通过 `const review = await ReviewBridge.connect()` 使用 `asset()`、`readText()`、`command()`、`draft()`、`write()`、`wake()` 及 `review.on('changed', ...)`；支持 `review-backend/1`（如 `planners-note/1`、`planners-board/1`）位置信任命令发现。
4. **校验与启动**：

```bash
node scripts/validate-surface.mjs path/to/review-surface.json --text
node scripts/review-host.mjs start path/to/review-surface.json
```

更多架构与命令传输规范见：[references/architecture.md](references/architecture.md)、[references/command-transport.md](references/command-transport.md)。

## 目录结构

```text
planners-review-core/
├── SKILL.md
├── GLOSSARY.md
├── SECURITY.md
├── docs/adr/                           # 核心架构决策记录
├── contracts/
│   └── review-surface.schema.json      # review-surface/2.0.0 权威契约
├── assets/
│   └── review-bridge.js                # 双宿主运行时通信桥
├── scripts/
│   ├── validate-surface.mjs            # 审阅面结构与包含性校验门禁
│   ├── review-host.mjs                 # 本地宿主生命周期唯一 CLI
│   ├── serve-review.mjs                # 无 DSH 插件时的本地浏览器宿主
│   └── lib/                            # review-seam-core.mjs、review-command.mjs 与 Python review_host.py 封装
├── evals/                              # JS + Python 回归测试集
└── references/                         # 接缝架构、接入指南、命令传输规范
```

## 回归测试

```bash
npm test                                # JS 校验器、发现机制、命令传输、本地宿主与桥回归
npm run test:python                     # Python 传输层与宿主生命周期回归
```

## 兼容入口

已有逐页撰写流程可继续使用 [Bypage](https://github.com/thePlannerIvan/planners-bypage)。

## English Summary

Planners Review Core provides a shared bridge, local host and surface validator for workbenches. Standalone HTML annotation is available separately through Planners Annotate.

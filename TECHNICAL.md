# Review Core 技术说明

[返回使用指南](README.md)

## 单独给任意 HTML 产物开启批注模式

```bash
# 1. 为已有 HTML 生成配套 review-surface.json（不改动原 HTML 一字节，输出 artifact-annotations/1）
node scripts/open-artifact.mjs --entry path/to/your-page.html

# 2. 无 DSH 环境下打开本地浏览器宿主，并后台挂起 wait 自动唤醒
node scripts/review-host.mjs open path/to/review-surface.json
node scripts/review-host.mjs wait path/to/review-surface.json
```

## 给自己的 Skill 接入 `review-surface/2.0.0` 双宿主审阅

1. **页面接入**：入口 HTML 推荐保留裸标记 `{{REVIEW_BRIDGE}}` 独占一行（省略时两宿主也会兜底注入，仅校验器给出警告）。
2. **编写 `review-surface.json`**：遵循 [contracts/review-surface.schema.json](contracts/review-surface.schema.json)（7 个必填字段：`contract_version`、`id`、`title`、`project_root`、`dir`、`entry`、`wake`；可选 `description`、`feedback`、`draft`、`watch`、`annotate`、`command_backend`、`capabilities`）。
3. **桥接口调用**：通过 `const review = await ReviewBridge.connect()` 使用 `asset()`、`readText()`、`command()`、`draft()`、`write()`、`wake()` 及 `review.on('changed', ...)`；支持 `review-backend/1`（如 `planners-note/1`、`planners-board/1`）位置信任命令发现。
4. **校验与启动**：

```bash
node scripts/validate-surface.mjs path/to/review-surface.json --text
node scripts/review-host.mjs start path/to/review-surface.json
```

更多架构、批注与命令传输规范见：[references/architecture.md](references/architecture.md)、[references/annotate.md](references/annotate.md)、[references/command-transport.md](references/command-transport.md)。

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
│   ├── review-bridge.js                # 双宿主运行时通信桥
│   ├── workbench-tokens.css            # 工作台 Layer-1 设计令牌副本（同步至 annotate.js）
│   └── annotate/                       # 无依赖 HTML 网页批注脚本（artifact-annotations/1）
├── scripts/
│   ├── open-artifact.mjs               # 任意 HTML 一键生成网页批注审阅面入口
│   ├── validate-surface.mjs            # 审阅面结构与包含性校验门禁
│   ├── review-host.mjs                 # 本地宿主生命周期唯一 CLI
│   ├── serve-review.mjs                # 无 DSH 插件时的本地浏览器宿主
│   ├── sync-annotate-tokens.mjs        # 工作台令牌同步进 annotate.js 与零漂移守卫
│   └── lib/                            # review-seam-core.mjs、review-command.mjs 与 Python review_host.py 封装
├── evals/                              # JS + Python 回归测试集
└── references/                         # 接缝架构、接入指南、命令传输与网页批注规范
```

## 回归测试

```bash
npm test                                # JS 校验器、发现机制、命令传输、本地宿主与桥回归
npm run test:python                     # Python 传输层与宿主生命周期回归
```

## 兼容入口

已有逐页撰写流程可继续使用 [Bypage](https://github.com/thePlannerIvan/planners-bypage)。

## English Summary

Planners Review Core is the shared dual-host review seam for AI workflows and a one-command Artifact Annotation entry for any standalone HTML page. It renders interactive review surfaces inside DSH sidebars or zero-plugin local browsers, and lets users directly edit text, select elements, or draw region comments on existing HTML files without modifying the original HTML bytes.

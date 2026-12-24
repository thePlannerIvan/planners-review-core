# <img src="assets/planners-desk.svg" width="32" height="32" alt="" /> Planners Review Core

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-2563eb)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org)
[![Tests](https://github.com/thePlannerIvan/planners-review-core/actions/workflows/validate.yml/badge.svg)](https://github.com/thePlannerIvan/planners-review-core/actions/workflows/validate.yml)

**让 AI 的中间成果先弹出网页由你直接修改、圈选和拍板，再继续往下跑——同时支持任意现成 HTML 网页“不改一行源码、一键加上直接改字与框选批注栏”。**

> [Planner’s Desk](https://demyth.info/skills/) · 作者：阿祖不看 TVC（小红书同名）· [demyth.info](https://demyth.info) · [Lawyif@163.com](mailto:Lawyif@163.com)

---

<p align="center">
  <a href="https://demyth.info/skills/#planners-review-core" title="在 Planner's Desk 展厅查看完整说明与安装">
    <img src="https://demyth.info/skills/media/planners-review-core-preview-v1.webp" alt="Planners Review Core 产品交互演示：任意网页，一键框选批注" width="100%" />
  </a>
</p>

<p align="center">
  <em>任意网页，一键框选批注：不改原 HTML · 意见直回 Agent · <a href="https://demyth.info/skills/#planners-review-core">在 Planner's Desk 展厅查看完整说明与安装 ↗</a></em>
</p>

## 一句话看懂：它帮你做什么

平时让 AI 写网页、做报告或画图，最头疼的是“只能靠打字形容哪里要改”（例如“第三行左边那个蓝框往右挪一点”），或者没有桌面端侧栏插件时，交互审阅面根本打不开。

**Planners Review Core** 同时解决了这两件事：

```text
场景 A · 作为公共审阅底座（给其它 Skill 自动铺路）
  有 DSH 侧栏插件 → 审阅面直接嵌进 DSH 右侧栏，点提交自动唤醒对话
  无插件任意平台  → 启动本地浏览器审阅并在后台 wait 监听，点提交同样自动唤醒原对话

场景 B · 给任意现成 HTML 网页一键开启网页批注（零改动原文件）
  手里的报告 / 原型 / 落地页 HTML
    → 生成配套审阅面配置（原 HTML 一字节不动）
    → 在网页里直接改字、点选元素、框选区域或划词写批注
    → 点提交自动唤醒对话并交给 AI 精准返修
```

- **跨平台零门槛**：无论你用 Claude Code、Codex、Antigravity 还是 Cursor，没有 DSH 插件也能自动在本地浏览器打开完整交互审阅面。
- **暗色模式自动同步**：跟随系统深色模式或 DSH 宿主的明暗主题自动切换，无需手工调整。

---

## 什么时候选我 vs 选别的 Skill

| 你的当下场景 | 用哪个 Skill | 原因 |
| --- | --- | --- |
| 手头有现成 HTML 报告/网页/原型，想直接在页面上点选、框选或改字批注 | **本 Skill (`planners-review-core`)** | 不修改原 HTML 代码，一键开启网页批注浮栏并提交返修 |
| 作为其他审阅型 Skill（如 `planners-note`、`planners-board`）的配套运行底座 | **本 Skill (`planners-review-core`)** | 提供统一网页桥接与本地浏览器宿主能力 |
| 想编辑 Markdown 文章、提案主线并做红绿内联修订 | [`planners-note`](https://github.com/thePlannerIvan/planners-note) | 专为纯净 `.md` 文档设计的所见即所得协作编辑器 |
| 要从零制作商业信息图或可导出 PPTX 的多页提案画布 | [`planners-board`](https://github.com/thePlannerIvan/planners-board) | 专攻矢量画布、图表插槽与 PPTX/PDF 交付 |

---

## 30 秒上手与安装

### 方式一：通用 Agent 平台（Claude Code / Codex / Antigravity / Cursor，零插件本地浏览器即用）

**安装提示词（直接发给你的 Agent）**：

```text
请帮我安装 planners-review-core Skill：使用 npx skills add 安装 https://github.com/thePlannerIvan/planners-review-core。
```

或自己手动在终端运行（需 Node.js 20+，零第三方依赖）：

```bash
npx skills add https://github.com/thePlannerIvan/planners-review-core --skill planners-review-core -y
```

### 方式二：DSH（DeepSeek Harness 桌面端）用户（可选增强：原生右侧栏体验）

如果你使用 DeepSeek Harness（DSH），可以通过一键安装器 [Planners Form](https://github.com/thePlannerIvan/planners-form) 在设置页勾选安装，并配合 [DSH Review Dock](https://github.com/thePlannerIvan/dsh-review-dock) 获得原生右侧栏审阅体验；没有 DSH 也不影响任何功能，所有审阅界面会自动在本地浏览器打开。

### 装完怎么对 AI 开口？（直接复制）

```text
用 $planners-review-core 把当前目录的 report.html 打开成可批注页面，我想在网页里直接改字并框选修改意见后再让你返修。
```

---

<details>
<summary>开发者说明：CLI、契约细节、目录结构与测试（普通用户可忽略）</summary>

### 单独给任意 HTML 产物开启批注模式

```bash
# 1. 为已有 HTML 生成配套 review-surface.json（不改动原 HTML 一字节，输出 artifact-annotations/1）
node scripts/open-artifact.mjs --entry path/to/your-page.html

# 2. 无 DSH 环境下打开本地浏览器宿主，并后台挂起 wait 自动唤醒
node scripts/review-host.mjs open path/to/review-surface.json
node scripts/review-host.mjs wait path/to/review-surface.json
```

### 给自己的 Skill 接入 `review-surface/2.0.0` 双宿主审阅

1. **页面接入**：入口 HTML 推荐保留裸标记 `{{REVIEW_BRIDGE}}` 独占一行（省略时两宿主也会兜底注入，仅校验器给出警告）。
2. **编写 `review-surface.json`**：遵循 [contracts/review-surface.schema.json](contracts/review-surface.schema.json)（7 个必填字段：`contract_version`、`id`、`title`、`project_root`、`dir`、`entry`、`wake`；可选 `description`、`feedback`、`draft`、`watch`、`annotate`、`command_backend`、`capabilities`）。
3. **桥接口调用**：通过 `const review = await ReviewBridge.connect()` 使用 `asset()`、`readText()`、`command()`、`draft()`、`write()`、`wake()` 及 `review.on('changed', ...)`；支持 `review-backend/1`（如 `planners-note/1`、`planners-board/1`）位置信任命令发现。
4. **校验与启动**：

```bash
node scripts/validate-surface.mjs path/to/review-surface.json --text
node scripts/review-host.mjs start path/to/review-surface.json
```

更多架构、批注与命令传输规范见：[references/architecture.md](references/architecture.md)、[references/annotate.md](references/annotate.md)、[references/command-transport.md](references/command-transport.md)。

### 目录结构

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

### 回归测试

```bash
npm test                                # JS 校验器、发现机制、命令传输、本地宿主与桥回归
npm run test:python                     # Python 传输层与宿主生命周期回归
```

</details>

---

## 品牌边界、开源协议与商业合作

- **许可协议**：以 [AGPL-3.0-only](LICENSE) 发布；可商用，修改版或通过网络提供的服务须公开对应源码。
- **署名边界**：承载其他 Skill 审阅面时无需额外为本底座加水印；归属声明见 [NOTICE](NOTICE)，名称使用边界见 [TRADEMARK.md](TRADEMARK.md)，安全说明见 [SECURITY.md](SECURITY.md)。
- **商业合作**：私有化集成、定制工作台或闭源授权，请联系 `Lawyif@163.com` 或访问 [demyth.info](https://demyth.info)，详见 [COMMERCIAL.md](COMMERCIAL.md)。

## 相关项目

- [DSH Review Dock](https://github.com/thePlannerIvan/dsh-review-dock) —— DSH 右侧栏宿主插件（与本底座无缝配合）
- [Planners Note](https://github.com/thePlannerIvan/planners-note) —— 纯净无锚点 Markdown 协作编辑器
- [Planners Proposal](https://github.com/thePlannerIvan/planners-proposal) —— 商业提案策略共创与提案主线（Storyline）协议
- [Planners Bypage](https://github.com/thePlannerIvan/planners-bypage) —— 逐页 PPT 正文、内容示意图与核查交付协议
- [Planners Board](https://github.com/thePlannerIvan/planners-board) —— SVG / PPTX 制作与看图返修工作台

## English Summary

Planners Review Core is the shared dual-host review seam for AI workflows and a one-command Artifact Annotation entry for any standalone HTML page. It renders interactive review surfaces inside DSH sidebars or zero-plugin local browsers, and lets users directly edit text, select elements, or draw region comments on existing HTML files without modifying the original HTML bytes.

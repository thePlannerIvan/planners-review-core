---
name: planners-review-core
description: 跨 Skill 人工审阅底座与独立 HTML 网页批注入口。用于为 Skill 接入双宿主审阅界面，或在不改原 HTML 的前提下开启页面改字、点选与框选批注。
---

# Planners Review Core

> 来源：阿祖不看 TVC · [demyth.info](https://demyth.info) · `Lawyif@163.com`。保留 Skill 的来源识别；最终客户交付物的署名按项目约定处理。

术语见 [GLOSSARY.md](GLOSSARY.md)，架构裁决见 [docs/adr/](docs/adr/)。本模块是与具体业务无关的**审阅接缝（Review Seam）**：`审阅宿主（Review Host）`只负责呈现页面、校验路径包含性、原样落盘与转交唤醒，不解释审阅语义或内嵌业务工作台。

## 目标与判据（OKR）

- **目标（Objective）**：让任意上游 Skill 页面与独立静态 HTML 产物在 DSH 侧栏宿主与无插件本地宿主中，通过同一套协议完成人机协作与`网页批注（Artifact Annotation）`闭环。
- **可观察判据（Key Results）**：
  - 同一份`审阅面（Review Surface）`不改代码即可在 DSH 侧栏与本地浏览器宿主运行，草稿暂存与正式提交落盘字节完全一致，宿主不解释业务语义。
  - 为独立静态 HTML 开启`网页批注（Artifact Annotation）`时，原 HTML 保持字节零改动，批注以 `artifact-annotations/1`（含版本锚定与草稿恢复）送回模型返修。
  - 受限命令传输严守`位置信任（Location-based Trust）`与系统安全底线，业务权责与持久化并发归各自`命令后端（Command Backend）`。

## 工具（Tools）

`<R>` 为本 Skill 根目录，完整子命令与参数以各脚本 `--help` 为权威：

| 工具 | 用途与输入 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<R>/scripts/open-artifact.mjs" --entry <产物.html> --json` | 在独立静态 HTML 旁生成并校验开启网页批注的 `review-surface.json` | 路线 A：用户要求直接批注独立静态 HTML 时 | 取 JSON `surface` 路径交 `review_open` 或 `review-host.mjs open` |
| `node "<R>/scripts/validate-surface.mjs" <surface.json>` | 校验 `review-surface/2.0.0` 结构、路径包含性与注入点形态（门禁） | 路线 B：新建或修改`审阅面（Review Surface）`后 | 退出码非零即阻断挂载；按 `errors` / `warnings` 修复 |
| `node "<R>/scripts/review-host.mjs" <subcommand> <surface.json>` | 无插件本地宿主生命周期唯一 CLI（Python 侧通过 `scripts/lib/review_host.py` 薄封装调用） | 无 DSH 侧栏时打开、后台监听唤醒或管理本地宿主 | `open` 拿 URL 在浏览器打开；后台 `wait` 收到 `event: "wake"` 后读取 `feedback_path` |
| `node "<R>/scripts/serve-review.mjs" <surface.json>` | 单会话本地审阅 HTTP 服务（自动注入通信桥与网页批注脚本） | 直接调试单会话服务或由 `review-host.mjs` 拉起时 | 访问输出 `url`；收件消费 `feedback` 落盘文件 |

## 执行路线（Playbook）

### 入口分流（Mid-stream resumption）

- **用户已有静态 HTML 需要网页批注** → 走下方路线 A（原 HTML 保持字节零改动）；
- **Skill 需要接入或维护审阅面** → 走下方路线 B；
- **仅含少量选项的快速确认或开放式多轮协商** → 留在对话中完成，不接入`审阅面（Review Surface）`。

### 路线 A：独立静态 HTML 网页批注

1. **生成审阅面**：运行 `open-artifact.mjs --entry <产物.html> --json`，在产物旁写出 `review-surface.json` 并通过内置校验门禁。
   - **完成判据**：命令退出码为 `0` 且输出有效 `surface` 路径，原 HTML 保持字节零改动。
2. **挂载与监听**：有 DSH 侧栏时调用 `review_open({ surface })`；无 DSH 时运行 `review-host.mjs open <surface>` 在浏览器打开，并在后台运行 `review-host.mjs wait <surface>` 等待提交自动唤醒对话（`event: "wake"`）。
   - **完成判据**：目标宿主成功打开页面且处于可接收提交唤醒状态。
3. **收件返修**：被唤醒后按 [网页批注契约](references/annotate.md) 读取 `annotations.json`（`artifact-annotations/1`），按 `bundle_id` 去重、核对 `base.version`（版本变化时按 `quote` 重锚）并先回收未应用草稿，再局部更新原 HTML 或其上游源数据。
   - **完成判据**：当前 `bundle_id` 内全部批注项均已处理（无法可靠重锚的项已向用户确认而非猜测改写），未丢弃未应用草稿，产物更新已核对。

### 路线 B：Skill 审阅面接入与命令传输

1. **声明审阅面并过门禁**：按 [接入与运行指南](references/integration-guide.md) 与唯一真源 [contracts/review-surface.schema.json](contracts/review-surface.schema.json) 在入口留裸 `{{REVIEW_BRIDGE}}` 注入点并编写 `review-surface.json`；需要后端持久化命令时按 [命令传输协议](references/command-transport.md) 配置 `review-backend.json`。运行 `validate-surface.mjs <surface.json> --text`。
   - **完成判据**：`validate-surface.mjs` 退出码为 `0`（0 error）。
2. **接通通信桥并完成接入方验收**：按 [审阅面设计与接入规则](references/design-and-porting-rules.md) 通过 `ReviewBridge.connect()` 接入 `asset` / `readText` / `write` / `draft` / `command` / `wake`；在 DSH（`review_open({ surface })`）或无插件本地宿主（`review-host.mjs open` + 后台 `wait`）挂载实测，并运行**接入方 Skill 自身的校验与端到端测试**。
   - **完成判据**：目标宿主实际渲染预期 DOM、完成真实读写与唤醒闭环，且接入方 Skill 自身的验证全部通过。

## 按需调用

| 当前场景 | 参考资料 |
|---|---|
| 四步接入细则、双宿主暗色主题同步与多面对话隔离 | 读 [references/integration-guide.md](references/integration-guide.md) |
| `网页批注（Artifact Annotation）` 的 `artifact-annotations/1` 契约、版本防覆盖与适用边界 | 读 [references/annotate.md](references/annotate.md) |
| 受限命令通道 `review.command` 与 `review-backend/1` `位置信任（Location-based Trust）`发现协议 | 读 [references/command-transport.md](references/command-transport.md) |
| 审阅面设计原则、页面健壮性规范、旧页改接要点与跨接缝验收标准 | 读 [references/design-and-porting-rules.md](references/design-and-porting-rules.md) |

## 模块维护（仅修改本 Skill 时）

- 模块职责、安全包含性边界与变更影响矩阵见 [references/architecture.md](references/architecture.md)。
- 改动 `scripts/lib/review-seam-core.mjs` 后须字节一致同步至 `dsh-review-dock/lib/seam-core.js`（由双仓 SHA-256 零漂移守卫校验）。
- 改动 `assets/workbench-tokens.css` 后运行 `node "<R>/scripts/sync-annotate-tokens.mjs" --sync` 同步进 `annotate.js` Shadow DOM（发布前用 `--check` 确认零漂移）。
- 修改本模块源码、契约或脚本后，在本 Skill 目录运行双轨回归：`npm test && npm run test:python`。

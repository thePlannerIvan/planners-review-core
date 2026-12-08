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
  - 同一份`审阅面（Review Surface）`不改代码即可在 DSH 侧栏与本地浏览器宿主运行，`write` / `draft` 落盘字节完全一致，宿主不解释业务语义。
  - 为已有静态 HTML 开启`网页批注（Artifact Annotation）`时，原 HTML 保持字节零改动，输出规范 `artifact-annotations/1`（含版本锚定与草稿恢复）。
  - 命令传输严守`位置信任（Location-based Trust）`与系统安全底线（拒绝路径/可执行覆写与 `author: "model"`），业务权责归各自`命令后端（Command Backend）`。

## 工具（Tools）

`<R>` 为本 Skill 根目录，参数细节以 `--help` 为权威：

| 工具 | 用途与输入 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<R>/scripts/open-artifact.mjs" --entry <产物.html> --json` | 在独立 HTML 产物旁生成 `review-surface.json`（开启 `"annotate": true`） | 用户要求直接批注独立静态 HTML 时 | 取 JSON `surface` 路径交 `review_open` 或 `review-host.mjs open` |
| `node "<R>/scripts/validate-surface.mjs" <surface.json> [--text]` | 校验 `review-surface/2.0.0` 结构、路径包含性与注入点形态（门禁） | 新建或修改`审阅面（Review Surface）`后 | 退出码非零即阻断挂载；按 `errors` / `warnings` 修复 |
| `node "<R>/scripts/review-host.mjs" <open\|wait\|start\|alive\|stop\|write> <surface.json>` | 无插件本地宿主生命周期唯一 CLI（含 `wait` 后台唤醒与 Python 薄封装 `review_host.py`） | 无 DSH 侧栏时打开、后台监听唤醒或关闭本地宿主 | `open` 拿 URL 在浏览器打开；`wait` 收到 `event: "wake"` 后读取 `feedback_path` |
| `node "<R>/scripts/serve-review.mjs" <surface.json> [--port 0] [--no-open]` | 单会话本地审阅 HTTP 服务（自动注入通信桥与网页批注脚本） | 直接调试或由 `review-host.mjs` 拉起时 | 访问输出 `url`；收件消费 `feedback` 落盘文件 |
| `node "<R>/scripts/sync-annotate-tokens.mjs" [--check\|--sync]` | 将 `assets/workbench-tokens.css` 同步进 `annotate.js` Shadow DOM（令牌守卫） | 修改工作台令牌或发布前自检时 | `--check` 退出码 `0` 表示零漂移 |

## 执行路线（Playbook）

### 入口分流（Mid-stream resumption）

- **用户已有静态 HTML 需要网页批注** → 走下方路线 A（保持原 HTML 字节零改动，通过配套 `review-surface.json` 挂载）；
- **Skill 需要接入或维护审阅面** → 走下方路线 B；
- **仅含少量选项的快速确认** → 留在对话中完成，不接入`审阅面（Review Surface）`。

### 路线 A：独立静态 HTML 网页批注

1. **生成审阅面**：运行 `open-artifact.mjs --entry <产物.html> --json`，在产物旁写出 `review-surface.json`（`"annotate": true`）并自动通过校验门禁。
2. **挂载与监听**：有 DSH 侧栏时调用 `review_open({ surface })`；无 DSH 时执行 `review-host.mjs open <surface>` 在浏览器打开，并在后台运行 `review-host.mjs wait <surface>` 等待提交自动唤醒对话（`event: "wake"`）。
3. **收件返修**：被唤醒后读取 `annotations.json`（`artifact-annotations/1`），按批注项（`text-edit` / `element` / `region` / `text-comment`）对照 `base.version`（版本变化时按 `quote` 重锚）局部更新原 HTML 或其源数据；重新生成前先回收未应用草稿。

### 路线 B：Skill 审阅面接入与命令传输

1. 按 [接入与运行指南](references/integration-guide.md) 在入口留裸 `{{REVIEW_BRIDGE}}` 注入点、编写 `review-surface.json` 并通过 `validate-surface.mjs` 校验门禁；需要后端持久化命令时读 [命令传输协议](references/command-transport.md) 配置 `review-backend.json`。
2. 页面通过 `ReviewBridge.connect()` 调用 `asset` / `readText` / `write` / `draft` / `command` / `wake`；有 DSH 侧栏时调用 `review_open({ surface })`，无 DSH 时用 `review-host.mjs open <surface>` 打开本地宿主并后台挂载 `review-host.mjs wait <surface>`，最后跑通 `npm test && npm run test:python` 双轨验证。

## 按需调用

| 当前场景 | 参考资料 / 动作 |
|---|---|
| 四步接入细则、双宿主暗色主题同步、多面对话隔离与目录索引 | 读 [references/integration-guide.md](references/integration-guide.md) |
| `网页批注（Artifact Annotation）` 的 `artifact-annotations/1` 契约、版本防覆盖与适用边界 | 读 [references/annotate.md](references/annotate.md) |
| 受限命令通道 `review.command` 与 `review-backend/1` 位置信任发现协议 | 读 [references/command-transport.md](references/command-transport.md) |
| 模块职责表、安全包含性边界、DSH 宿主硬要求与本地宿主运行时不变量 | 读 [references/architecture.md](references/architecture.md) |
| 审阅面设计原则、页面健壮性规范、旧页改接要点与跨接缝验收标准 | 读 [references/design-and-porting-rules.md](references/design-and-porting-rules.md) |
| 修改本模块后跑全量回归（JS + Python 两路必跑） | 执行 `npm test && npm run test:python` |

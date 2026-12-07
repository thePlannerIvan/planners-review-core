---
name: planners-review-core
description: |
  人工审阅的公共接缝与独立 HTML 产物批注入口（双用途）：
  1. 跨 Skill 后台接缝：提供 `review-surface/2.0.0` 契约、`review-bridge.js` 通信桥、无插件本地宿主（`serve-review.mjs` / `review-host.mjs`）与位置信任命令传输，同时自动同步双宿主暗色主题。
  2. 面向用户的 HTML 空间批注入口：当 Agent 生成或用户给出任意独立静态 HTML 产物（报告、结构图、原型、落地页、SVG 页等）并要求直接在页面上改字、点选元素、框选区域或划词批注时触发；用 `scripts/open-artifact.mjs --entry <产物.html>` 一条命令生成 `review-surface.json`（`"annotate": true`），原 HTML 零改动即可挂入 DSH 侧栏或本地宿主完成空间批注（`artifact-annotations/1`）与返修闭环。
---

# Planners Review Core

> 来源：阿祖不看 TVC · [demyth.info](https://demyth.info) · `Lawyif@163.com`。保留 Skill 的来源识别；最终客户交付物的署名按项目约定处理。

术语见 [GLOSSARY.md](GLOSSARY.md)，架构裁决见 [docs/adr/](docs/adr/)。本模块是与业务无关的**公共件**：宿主只负责页面呈现、路径包含性校验、原样落盘与唤醒转交，永不解释审阅内容或内嵌业务工作台。

## 目标与判据（OKR）

- **目标（Objective）**：让任意上游 Skill 页面与独立静态 HTML 产物在 DSH 侧栏宿主与无插件本地宿主中用同一套协议完成人机协作与空间批注闭环。
- **可观察判据（Key Results）**：
  - 同一份审阅面不改一行代码即可在 DSH 侧栏与本地浏览器宿主运行，`write`/`draft` 落盘字节同构，且宿主不解释业务语义。
  - 为已有静态 HTML 加批注时原 HTML 保持字节零改动，输出规范 `artifact-annotations/1`（含版本锚定与草稿恢复）。
  - 命令传输严守位置信任与系统安全底线（禁路径/可执行覆写、禁 `author: "model"`），业务权责留在各自后端。

## 工具（Tools）

`<R>` 为本 Skill 根目录，均以 `--help` 为参数权威：

| 工具 | 用途与输入 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<R>/scripts/open-artifact.mjs" --entry <产物.html> --json` | 为独立 HTML 产物旁生成 `review-surface.json`（开启 `"annotate": true`） | 用户要求直接批注静态 HTML 产物时 | 取 JSON `surface` 路径交 `review_open` 或 `review-host.mjs start` |
| `node "<R>/scripts/validate-surface.mjs" <surface.json> [--text]` | 校验 `review-surface/2.0.0` 结构、路径包含性与注入点形态 | 新建或修改审阅面后 | 退出码非零即阻断挂载；按 `errors`/`warnings` 修复 |
| `node "<R>/scripts/review-host.mjs" <open\|wait\|start\|alive\|stop\|write> <surface.json>` | 无插件本地宿主生命周期唯一 CLI（含 `wait` 后台唤醒与 Python 薄封装 `review_host.py`） | 无 DSH 侧栏时打开、后台监听唤醒或关闭本地宿主 | `open` 拿 URL 并在浏览器打开；`wait` 收到 `event: "wake"` 后读取 `feedback_path` |
| `node "<R>/scripts/serve-review.mjs" <surface.json> [--port 0] [--no-open]` | 单会话本地审阅 HTTP 服务（自动注入桥与批注层） | 直接调试或由 `review-host.mjs` 拉起时 | 访问输出 `url`；收件消费 `feedback` 落盘文件 |
| `node "<R>/scripts/sync-annotate-tokens.mjs" [--check\|--sync]` | 将 `assets/workbench-tokens.css` 同步进 `annotate.js` Shadow DOM | 修改工作台令牌或发布前自检时 | `--check` 退出码 `0` 表示零漂移 |

## 执行路线（Playbook）

### 入口分流（Mid-stream resumption）

- **用户已有静态 HTML 需空间批注** → 走下方路线 A（**严禁**改写原 HTML 源码塞脚本）；
- **Skill 需接入或维护通用审阅面** → 走下方路线 B；
- **仅含几个选项的快速确认** → 留在对话中解决，不上审阅缝。

### 路线 A：独立静态 HTML 空间批注

1. **生成审阅面**：运行 `open-artifact.mjs --entry <产物.html> --json` 在产物旁写出 `review-surface.json`（`"annotate": true`）并自动通过校验。
2. **挂载与监听**：有 DSH 侧栏时调 `review_open({ surface })`；无 DSH 时执行 `review-host.mjs open <surface>` 在浏览器打开，并随手在后台运行 `review-host.mjs wait <surface>` 等待提交自动唤醒对话（`event: "wake"`）。
3. **收件返修**：被唤醒后读取 `annotations.json`（`artifact-annotations/1`）按批注项（`text-edit` / `element` / `region` / `text-comment`）对照 `base.version`（版本不一致按 `quote` 重锚）局部 patch 原 HTML 或其源数据；重生成前先回收未应用草稿。

### 路线 B：Skill 审阅面接入与命令传输

1. 按 [接入与运行指南](references/integration-guide.md) 在入口留裸 `{{REVIEW_BRIDGE}}` 注入点、写 `review-surface.json` 并用 `validate-surface.mjs` 过检；需要后端持久化命令时读 [命令传输协议](references/command-transport.md) 配置 `review-backend.json`。
2. 页面通过 `ReviewBridge.connect()` 调用 `asset` / `readText` / `write` / `draft` / `command` / `wake`；有 DSH 侧栏时调 `review_open({ surface })`，无 DSH 时用 `review-host.mjs open <surface>` 打开本地宿主并后台挂载 `review-host.mjs wait <surface>` 监听提交唤醒，最后通过 [双宿主测试](evals/run.mjs)（`npm test` 与 `npm run test:python`）双轨验绿。

## 按需调用

| 当前场景 | 参考资料 / 动作 |
|---|---|
| 四步接入细则、多面对话隔离语义、诚实核对规则与完整文件清单 | 读 [references/integration-guide.md](references/integration-guide.md) |
| 空间批注 `artifact-annotations/1` 字段、版本防覆盖与适用边界 | 读 [references/annotate.md](references/annotate.md) |
| 受限命令通道 `review.command` 与 `review-backend/1` 发现协议 | 读 [references/command-transport.md](references/command-transport.md) |
| 公共模块职责表、安全包含性边界与双宿主架构 | 读 [references/architecture.md](references/architecture.md) |
| 审阅缝设计五条生成规则、改造防踩坑与验收证伪标准 | 读 [references/design-and-porting-rules.md](references/design-and-porting-rules.md) 与 [GOTCHAS.md](GOTCHAS.md) |
| 修改本模块后跑全量回归（JS + Python 两路必跑） | 执行 `npm test && npm run test:python` |

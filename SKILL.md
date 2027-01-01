---
name: planners-review-core
description: 在 Codex、Antigravity 或 DSH 启动工作台，绑定原对话，处理提交与回执。支持接入审阅面、通信桥和命令传输。
---

# Planners Review Core

> 来源：阿祖不看 TVC · [demyth.info](https://demyth.info) · `Lawyif@163.com`。保留 Skill 的来源识别；最终客户交付物的署名按项目约定处理。

术语见 [GLOSSARY.md](GLOSSARY.md)，架构裁决见 [docs/adr/](docs/adr/)。本模块是与具体业务无关的**审阅接缝（Review Seam）**：`审阅宿主（Review Host）`只负责呈现页面、校验路径包含性、原样落盘与转交唤醒，不解释审阅语义或内嵌业务工作台。

## 用户说「启动工作台」时

先由业务 Skill 生成可信审阅面。每次显式启动只展示一次。不要按最近窗口猜测收件人。

- Codex 桌面在原对话执行 `node "<R>/scripts/review-host.mjs" open <surface.json> --bind-origin --no-open`。取得 URL 后立即用内置浏览器复用同址标签或新建可见标签，核对标题与交互。若宿主允许，选中并进入侧栏全屏。无法控制布局时保留可见标签并说明可手动展开。保留为本轮交付，不要随回合关闭。
- Antigravity 在启动对话执行同一命令，去掉 `--no-open`。保持原环境。投递前只读核验该对话空闲状态，无法核验则保留批次。不要用插话方式催促。
- DSH 调用 `review_open` 并核对 Dock 的目标标签。用户收起侧栏后，回执不得再次展开。
- 打开后即可结束本轮。不要为已绑定的主动通道并行启动等待任务。不能识别启动者时仅保存并说明限制。普通网页单独打开不自动绑定。
- 收到反馈通知，读取通知指定的批次和快照，按业务规则认领。使用通知中的回执命令登记 processing，核实写回后才登记 completed，明确失败登记 failed。已经处理的批次不得重复执行。将结果回复原对话。

## 目标与判据（OKR）

- **目标（Objective）**：让业务工作台通过同一套审阅协议在侧栏与本地宿主运行。
- **可观察判据（Key Results）**：
  - 同一份`审阅面（Review Surface）`不改代码即可在 DSH 侧栏与本地浏览器宿主运行，草稿暂存与正式提交落盘字节完全一致，宿主不解释业务语义。
  - 受限命令传输严守`位置信任（Location-based Trust）`与系统安全底线，业务权责与持久化并发归各自`命令后端（Command Backend）`。

## 工具（Tools）

`<R>` 为本 Skill 根目录，完整子命令与参数以各脚本 `--help` 为权威：

| 工具 | 用途与输入 | 调用时机（Seam） | 结果消费 |
|---|---|---|---|
| `node "<R>/scripts/validate-surface.mjs" <surface.json>` | 校验 `review-surface/2.0.0` 结构、路径包含性与注入点形态（门禁） | 新建或修改`审阅面（Review Surface）`后 | 退出码非零即阻断挂载；按 `errors` / `warnings` 修复 |
| `node "<R>/scripts/review-host.mjs" <subcommand> <surface.json>` | 无插件本地宿主生命周期唯一 CLI（Python 侧通过 `scripts/lib/review_host.py` 薄封装调用） | 打开、管理本地宿主或查询回执 | 绑定启动用 `open --bind-origin`，生命周期操作也带相同选项。仅在无主动能力时启用同绑定 `wait` |
| `node "<R>/scripts/serve-review.mjs" <surface.json>` | 单会话本地审阅 HTTP 服务（自动注入通信桥） | 直接调试单会话服务或由 `review-host.mjs` 拉起时 | 访问输出 `url`；收件消费 `feedback` 落盘文件 |

## 执行路线（Playbook）

### 入口分流（Mid-stream resumption）

- **用户已有静态 HTML 需要网页批注** → 转交可选的 `planners-annotate`，旧批注面需用原件重建；
- **Skill 需要接入或维护审阅面** → 按下节接入；
- **仅含少量选项的快速确认或开放式多轮协商** → 留在对话中完成，不接入`审阅面（Review Surface）`。

### Skill 审阅面接入与命令传输

1. **声明审阅面并过门禁**：按 [接入与运行指南](references/integration-guide.md) 与唯一真源 [contracts/review-surface.schema.json](contracts/review-surface.schema.json) 在入口留裸 `{{REVIEW_BRIDGE}}` 注入点并编写 `review-surface.json`；需要后端持久化命令时按 [命令传输协议](references/command-transport.md) 配置 `review-backend.json`。运行 `validate-surface.mjs <surface.json> --text`。
   - **完成判据**：`validate-surface.mjs` 退出码为 `0`（0 error）。
2. **接通通信桥并完成接入方验收**：按 [审阅面设计与接入规则](references/design-and-porting-rules.md) 通过 `ReviewBridge.connect()` 接入 `asset` / `readText` / `write` / `draft` / `command` / `wake`；在 DSH（`review_open({ surface })`）或无插件本地宿主（`review-host.mjs open <surface.json> --bind-origin`）挂载实测，并运行**接入方 Skill 自身的校验与端到端测试**。
   - **完成判据**：目标宿主实际渲染预期 DOM、完成真实读写与唤醒闭环，且接入方 Skill 自身的验证全部通过。

## 按需调用

| 当前场景 | 参考资料 |
|---|---|
| 四步接入细则、双宿主暗色主题同步与多面对话隔离 | 读 [references/integration-guide.md](references/integration-guide.md) |
| 受限命令通道 `review.command` 与 `review-backend/1` `位置信任（Location-based Trust）`发现协议 | 读 [references/command-transport.md](references/command-transport.md) |
| 审阅面设计原则、页面健壮性规范、旧页改接要点与跨接缝验收标准 | 读 [references/design-and-porting-rules.md](references/design-and-porting-rules.md) |

## 模块维护（仅修改本 Skill 时）

- 模块职责、安全包含性边界与变更影响矩阵见 [references/architecture.md](references/architecture.md)。
- 改动 `scripts/lib/review-seam-core.mjs` 后须字节一致同步至 `dsh-review-dock/lib/seam-core.js`（由双仓 SHA-256 零漂移守卫校验）。
- 修改本模块源码、契约或脚本后，在本 Skill 目录运行双轨回归：`npm test && npm run test:python`。

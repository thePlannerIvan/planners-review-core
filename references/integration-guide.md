# Skill 侧接入与运行指南

> 本文档承接 `planners-review-core` `审阅接缝（Review Seam）`的接入规范、双宿主运行机制与文件索引。术语见 [GLOSSARY.md](../GLOSSARY.md)，架构决策见 [docs/adr/](../docs/adr/)。

## 一、双宿主运行机制与职责边界

```text
有插件：  DSH 侧栏宿主 → iframe 承载页面 → postMessage → 落盘 + 唤醒对话
无插件：  本地浏览器宿主 + 后台 wait → 同一份页面（通信桥自动切 fetch）→ 落盘 + 自动唤醒原对话
```

| 归 Skill / 页面 | 归`审阅宿主（Review Host）`（DSH 侧栏 / 本地宿主） |
|---|---|
| 页面交互、审阅粒度、单位与版本计算 | 呈现页面（**一份审阅面一个标签，归属发起它的对话**） |
| `feedback` 文件的业务结构与字段（宿主永不解释） | 提供页面与资产访问（执行 `realpath` 路径包含性校验） |
| 批准是否构成交付`门禁（Gate）`及人工决定语义 | 原样写盘 `feedback` / `draft`、转发受限命令并回传真实回执 |

---

## 二、将新审阅面接入审阅接缝（四步）

1. **准备页面目录与注入点**：入口 HTML 推荐保留独占一行的裸标记 `{{REVIEW_BRIDGE}}`（前后仅允许空白）。
   - 宿主会在交付页面时将其原地替换为完整脚本标签（内联源码或本地路由脚本）；放入 `src=""` 或 `<script>` 内部会破坏标签结构（校验门禁通过 `bridge_placeholder_not_bare` 与 `bridge_placeholder_multiple` 阻断）。
   - 省略注入点时，当前双宿主会自动在 `</body>` 前补注（校验门禁仅报告 `bridge_placeholder_absent` 警告）。
   - 页面直接依赖宿主注入通信桥，不在审阅目录中保留 `review-bridge.js` 副本（插件模式下入口地址是路由而非文件路径，相对路径引用会 404）。
2. **编写 `review-surface.json`**：遵循唯一真源契约 [contracts/review-surface.schema.json](../contracts/review-surface.schema.json) 声明路径、唤醒语句与所需能力（具体必填与可选字段以该 Schema 为准）。
   - 牢记两套路径基准：页面内资产引用与 `entry` 相对 `dir`；`review-surface.json` 声明的 `feedback`、`draft`、`watch` 均相对 `review-surface.json` 所在目录。
3. **过门禁校验并启动宿主**：
   - 运行 `node "<R>/scripts/validate-surface.mjs" <surface.json> --text`，确保 0 error 后再挂载。
   - 有 DSH 侧栏时调用 `review_open({ surface })`；无 DSH 时运行 `node "<R>/scripts/review-host.mjs" open <surface.json>` 打开浏览器，并在后台挂载 `node "<R>/scripts/review-host.mjs" wait <surface.json>` 接收提交唤醒。
4. **通过通信桥收发数据与事件**：
   ```js
   const review = await ReviewBridge.connect();
   await review.write(payload);                    // 正式提交（决定）
   await review.draft(payload);                    // 草稿（刷新可恢复，不视作提交）
   const saved = await review.draftRead();         // 读回草稿
   await review.command({ op: 'save', ... });      // 可选受限命令通道（需声明 capabilities: ["command"]）
   await review.wake({ unit: 'page-03' });         // 唤醒当前对话
   const url = await review.asset('shots/p03.png', { v: 'v2' });
   const txt = await review.readText('state.json');
   review.on('baseline', () => { ... });           // 粘性事件：监听基准建立完成（晚订阅也会补发）
   review.on('changed', ({ units }) => { ... });   // 监听 watch 目标变更通知
   ```

> **双宿主暗色主题同步**：`review-bridge.js` 连接后自动将宿主当前明暗态同步到 `document.body[data-ds-dark-theme]`（DSH 侧栏随父窗口 `init` / `review/theme` 实时切换，本地宿主随 `prefers-color-scheme: dark` 切换）。需要完全自定义主题的页面可在 `ReviewBridge.connect({ theme: false })` 或 `<html data-review-theme="manual">` 显式关闭。

---

## 三、多面共处、诚实降级与审阅面形态

### 多个审阅面与多对话隔离（宿主语义）

接入方只需保持 `id` 稳定，且同一 Skill 的不同审阅面各使用独立 `id`：

| 规则 | 含义 |
|---|---|
| 一份审阅面一个标签 | 同一 `id` 再次调用 `review_open` 仅递增 `revision` 并重载该帧；不同 `id` 各占独立标签 |
| 审阅面归属发起对话 | 其他对话不可见；提交与唤醒仅回流原对话 |
| 人关闭的标签不自动弹回 | 只有再次调用 `review_open` 递增 `revision` 才会重新打开 |
| 缺少对话身份不直接拒绝 | 进入 10 秒待认领队列，由当前屏幕对话侧栏认领，过期丢弃 |

### 诚实降级：不把「未核对」汇报为「已核对」

若页面提交前依赖本地核对（例如读取快照比对版本）却读不到对应文件：
1. 在页面状态栏如实说明当前未完成版本核对；
2. 提交回执写明「已写入，但未经版本核对」，不谎报成功；
3. 在 payload 中写入 `pre_check: false`，把最终裁定权留在 Skill 收件侧，同时保持提交按钮可用。

### 常见审阅面形态

| 形态 | `feedback` | 页面要点 |
|---|---|---|
| 逐单位决定 + 单位级版本 | 声明 | 通过 `readText` 读快照、自行比对差异，仅替换变化单位资产 |
| 持续保存 / 并发编辑 | 依后端 | 声明 `command_backend` + `capabilities: ["command"]`，消费后端真实回执 |
| 整体一次 + 可选逐单位 | 声明 | 同时提供整体意见入口与逐单位入口，允许不选具体单位直接提交整体反馈 |
| 在页面上做选项挑选 | 视下游消费 | 结果仅为文字决定时可直接 `wake`；结果需供脚本消费时声明 `feedback` 落盘工件 |
| 简单几选一或需多轮追问协商 | 不接入 | 留在对话中确认，避免用静态表单截断多轮讨论 |

---

## 四、目录与文件索引

| 路径 | 用途 |
|---|---|
| `contracts/review-surface.schema.json` | `review-surface/2.0.0` 权威契约（唯一真源） |
| `assets/review-bridge.js` | 双宿主统一通信桥（由宿主注入，无副本漂移） |
| `assets/annotate/annotate.js` | 独立静态 HTML `网页批注（Artifact Annotation）`脚本（Shadow DOM、`artifact-annotations/1`） |
| `assets/workbench-tokens.css` | 工作台 Layer-1 基础视觉令牌副本（同步源：`sync-annotate-tokens.mjs`） |
| `assets/dsh-tokens.css` | 下游过渡兼容层视觉令牌（供尚未迁移的工作台内联使用） |
| `scripts/open-artifact.mjs` | 为已有 HTML 一键生成开启网页批注的 `review-surface.json` |
| `scripts/validate-surface.mjs` | 审阅面契约、路径包含性与注入点校验门禁 |
| `scripts/review-host.mjs` | 本地宿主生命周期唯一 CLI（`write`/`validate`/`open`/`wait`/`preempt`/`start`/`alive`/`stop`） |
| `scripts/serve-review.mjs` | 无 DSH 插件时的本地浏览器宿主 |
| `scripts/sync-annotate-tokens.mjs` | 将 `assets/workbench-tokens.css` 同步进 `annotate.js` Shadow DOM 并执行零漂移守卫 |
| `scripts/lib/review-command.mjs` | 位置信任 `review-backend/1` 发现与受限命令传输 |
| `scripts/lib/review_host.py` | 供 Python Skill 调用 `review-host.mjs` 的无状态薄传输封装 |
| `scripts/vendor_dsh_tokens.py` / `scripts/inline_review_tokens.py` | 下游兼容层 `dsh-tokens.css` 抽取与内联工具 |
| `evals/` | JS 全量回归（`npm test`）与 Python 传输层回归（`npm run test:python`） |

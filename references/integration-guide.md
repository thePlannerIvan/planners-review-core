# Skill 侧接入与运行指南

> 本文档承接 `planners-review-core` `审阅接缝（Review Seam）`的接入规范与双宿主运行机制。术语见 [GLOSSARY.md](../GLOSSARY.md)，模块职责与文件索引见 [architecture.md](architecture.md)，架构决策见 [docs/adr/](../docs/adr/)。

## 一、双宿主运行机制与职责边界

```text
有插件：  DSH 侧栏宿主 → iframe 承载页面 → postMessage → 落盘 + 唤醒对话
无插件：  本地浏览器宿主 + 原对话主动投递 → 同一份页面（通信桥自动切 fetch）→ 落盘 + 自动唤醒原对话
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
   - 按 [桌面启动步骤](../SKILL.md) 打开。使用 queue。旧声明中的 steer 仅作读取兼容。
4. **通过通信桥收发数据与事件**：
   ```js
   const review = await ReviewBridge.connect();
   const submissionId = crypto.randomUUID(); // 每次正式提交前生成并留存，重试复用
   await review.write(payload, { submissionId });  // 正式提交（使用稳定的外层 submissionId 供宿主去重，绝不写进反馈文件）
   await review.draft(payload);                    // 草稿（刷新可恢复，不视作提交；卸载冲刷可传 { keepalive: true }）
   const saved = await review.draftRead();         // 读回草稿
   await review.command({ op: 'save', ... });      // 可选受限命令通道（需声明 capabilities: ["command"]）
   await review.wake({ unit: 'page-03', submissionId }); // 请求原对话处理，与 write 配对
   const status = await review.receipt(submissionId);
   const url = await review.asset('shots/p03.png', { v: 'v2' });
   const txt = await review.readText('state.json');
   review.on('baseline', () => { ... });           // 粘性事件：监听基准建立完成（晚订阅也会补发）
   review.on('changed', ({ units }) => { ... });   // 监听 watch 目标变更通知
   ```

> **双宿主暗色主题同步**：`review-bridge.js` 连接后自动将宿主当前明暗态同步到 `document.body[data-ds-dark-theme]`（DSH 侧栏随父窗口 `init` / `review/theme` 实时切换，本地宿主随 `prefers-color-scheme: dark` 切换）。需要完全自定义主题的页面可在 `ReviewBridge.connect({ theme: false })` 或 `<html data-review-theme="manual">` 显式关闭。

---

## 三、多面共处、诚实降级与审阅面形态

### 绑定对话的备用等待通道

主动投递不可用时，在启动宿主的原桌面对话环境运行 `review-host.mjs wait <surface>`。等待者须匹配宿主、原对话和审阅面，`--session` 不能代替桌面身份。每次等待只接收一批。按 `wake.message` 的指引凭 `wake.requestId` 认领和回报，读取 `wake.notice` 指向的请求。若有快照，`feedback_path` 指向该批快照。等待者确认收件后页面显示已排队，处理状态另查回执。无匹配等待者时仅保存，未绑定页面沿用原有等待方式。

### 多个审阅面与多对话隔离（宿主语义）

宿主按规范后的 `review-surface.json` 文件绝对路径作为标签主键；`id`（`<skill>/<面>`）仅作逻辑面型标识用于展示与诊断：

| 规则 | 含义 |
|---|---|
| 一份规范路径的审阅面一个标签 | 同一 `review-surface.json` 路径再次调用 `review_open` 仅递增 `revision` 并重载该帧；不同路径即使 `id` 相同也各自占独立标签、互不顶掉 |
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

## 投递和处理回执

在提交前冻结内容并保存提交号。已持久化业务任务也可直接唤醒，必须带可唯一定位业务批次的标识。轮询 `review.receipt(submissionId)` 时根据原始 state 呈现状态。saved 只证明持久化，queued 证明入队，processing 表示已开始，completed 和 failed 为业务终态。accepted-unverified 或 unknown 显示等待确认。使用 `review.deliveryAction(state)` 决定操作。只有 undelivered 提供「重试通知」，其他非终态提供「检查状态」。点击后调用 `review.recoverDelivery(submissionId, state)`，桥先查同号回执，仅在点击前后均确认为未送达时调用原号 retry。桥不可用时保留已有任务，禁止重放业务写入或切换通道补发。

DSH 在原对话调用 `review_receipt({requestId, state})`，省略 state 则查询。由 Dock 校验会话并写回，无需提升工作区权限。其他桌面通过 `node scripts/review-host.mjs receipt <requestId>` 在原 Agent 查询，附加 `--result processing|completed|failed` 登记处理证据。回执关联由宿主生成，网页不能指定原对话。批次数据留在用户本机的私有状态目录中，不进入项目版本库。删除旧批次前确认已完成且不再需要重试。

第三方宿主可从 `scripts/lib/feedback.mjs` 导入 `createFeedback`，提供可信 origin（host、thread）、规范 surface 路径和异步 deliver 回调。回调接收稳定 requestId、通知 message 和不可变 snapshot 引用，仅返回可以核实的投递状态。宿主自身负责呈现和身份验证，不要从网页解析路由目标。

独立反馈不覆盖主文件时，surface 显式声明 `capabilities: ["writeSnapshot"]`，调用 `await review.writeSnapshot(payload, {submissionId})` 后按原号 wake。宿主未启用此能力时停止提交，禁止降级为 write。两种写入不可共用批次号。无绑定 HTTP 宿主将独立反馈存入 surface 旁的 `.review-snapshots/`。

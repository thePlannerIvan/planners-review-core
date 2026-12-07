# Skill 侧接入与运行指南

> 本文档承接 `planners-review-core` 公共审阅接缝的详细接入规范、双宿主行为细节与文件索引。概念术语见 [GLOSSARY.md](../GLOSSARY.md)，架构决策见 [docs/adr/](../docs/adr/)。

## 一、双宿主运行机制

```text
有插件：  DSH 侧栏插件 → iframe 承载页面 → postMessage → 落文件 + 唤醒模型
没插件：  本地浏览器宿主 + 后台 wait → 同一份页面（桥自动切 fetch）→ 落文件 + 自动唤醒原对话
```

**谁负责什么（边界地基）**：

| 归 Skill / 页面 | 归宿主（DSH 侧栏 / 本地服务器） |
|---|---|
| 页面长什么样、怎么审、单位与版本怎么算 | 呈现页面（**一份面一个标签，面归开它的对话**） |
| 反馈文件（`feedback`）的形状与字段（宿主**永不解释**） | serve 页面与资产（realpath 包含性校验） |
| 批准算不算门、人工决定语义 | 原样写 `feedback` / `draft`、受限命令传输与真实回执 |

---

## 二、把新审阅面接进来（四步）

1. **准备页面目录与注入点**：入口 HTML 推荐留一行裸的 `{{REVIEW_BRIDGE}}`（前后只有空白）。
   - **禁止**放进 `<script src="{{REVIEW_BRIDGE}}"></script>` 或 `<script>{{REVIEW_BRIDGE}}</script>`（校验器拦 `bridge_placeholder_not_bare` 与 `bridge_placeholder_multiple`）。
   - 省略注入点时，当前双宿主都会自动补在 `</body>` 前（校验器仅报 `bridge_placeholder_absent` 警告，老版本宿主会 409）。
   - **不要在页面里复制 `review-bridge.js`**：插件模式下页面地址是路由而非文件路径，相对路径会 404。
2. **编写 `review-surface.json`**：遵循 `contracts/review-surface.schema.json`（必填 7 项：`contract_version`、`id`、`title`、`project_root`、`dir`、`entry`、`wake`；可选：`description`、`feedback`、`draft`、`watch`、`annotate`、`command_backend`、`capabilities`）。
3. **本地校验与本地运行**：运行 `node scripts/validate-surface.mjs <surface.json> --text`（零 error 后再挂载）；无 DSH 侧栏时运行 `node scripts/review-host.mjs open <surface.json>` 打开浏览器并后台挂载 `node scripts/review-host.mjs wait <surface.json>` 接收提交唤醒。
4. **通过桥通信**：
   ```js
   const review = await ReviewBridge.connect();
   await review.write(payload);                    // 正式提交（决定）
   await review.draft(payload);                    // 草稿（刷新可恢复，不当成提交）
   var saved = await review.draftRead();           // 读回草稿
   await review.command({ op: 'save', ... });      // 可选受限命令通道（需声明 command）
   await review.wake({ unit: 'page-03' });         // 唤醒对话
   const url = await review.asset('shots/p03.png', { v: 'v2' });
   const txt = await review.readText('state.json');
   review.on('changed', ({ units }) => { ... });
   ```

> **双宿主暗色主题同步**：`review-bridge.js` 自动将宿主当前明暗态同步到 `document.body[data-ds-dark-theme]`（DSH 侧栏随 `init` / `review/theme` 实时切换，本地宿主随 `prefers-color-scheme: dark` 切换）。需要完全自定义主题的页面可在 `ReviewBridge.connect({ theme: false })` 或 `<html data-review-theme="manual">` 显式关闭。

---

## 三、多面共处与诚实降级规则

### 多个面、多个对话（宿主语义）

产出方只需保持 **`id` 稳定且同一 Skill 不同面各不相同**：

| 规则 | 含义 |
|---|---|
| 一份面一个标签 | 同一 `id` 再调 `review_open` 仅递增 `revision` 并重载该帧；不同 `id` 各占独立标签 |
| 面归开它的对话 | 其他对话不可见；提交与唤醒仅回原对话 |
| 人关掉的标签不自动弹回 | 只有再次调 `review_open` 走一格 `revision` 才会重新出现 |
| 缺对话身份不拒绝 | 进 10 秒待认领队列，由当前屏幕对话侧栏认领，过期丢弃 |

### 诚实规则：不把「没法核对」说成「成功」

若页面提交前依赖本地核对（如读快照比版本）却读不到对应文件：
1. 状态行当场写清；
2. 提交回执只写「已写入，但**没有**经过版本核对」，不谎称「成功」；
3. 在 payload 写入 `pre_check: false`（权威永远在产出方收件侧）。不要硬锁死提交按钮。

### 不同形状的审阅面

| 形状 | `feedback` | 页面要点 |
|---|---|---|
| 逐单位决定 + 单位级版本 | 要 | `readText` 读快照、自行 diff、仅替换变化单位资产 |
| 持续保存 / 并发编辑 | 依后端 | 声明 `command_backend` + `capabilities: ["command"]`，消费真实回执 |
| 仅整体批准 + 备注 | 可省 | 通常直接在对话里确认即可，不必上缝 |
| 在板子上挑 / 选择器 | 可省 | 用 `wake` 把选择交回对话 |

---

## 四、目录与文件索引

| 路径 | 用途 |
|---|---|
| `contracts/review-surface.schema.json` | `review-surface/2.0.0` 权威契约（唯一真源） |
| `assets/review-bridge.js` | 双宿主统一通信桥（由宿主注入，无副本漂移） |
| `assets/annotate/annotate.js` | 独立静态 HTML 产物标注脚本（Shadow DOM、`artifact-annotations/1`） |
| `assets/workbench-tokens.css` | 工作台 Layer-1 基础视觉令牌自宿主副本（同步源：`sync-annotate-tokens.mjs`） |
| `assets/dsh-tokens.css` | 下游过渡兼容层令牌（供未迁移工作台内联使用） |
| `scripts/open-artifact.mjs` | 为已有 HTML 一键生成 `review-surface.json`（`"annotate": true`） |
| `scripts/validate-surface.mjs` | 契约、路径包含性与注入点校验器 |
| `scripts/review-host.mjs` | 本地宿主生命周期唯一 CLI（`write`/`validate`/`open`/`wait`/`preempt`/`start`/`alive`/`stop`） |
| `scripts/serve-review.mjs` | 无 DSH 插件时的本地浏览器宿主 |
| `scripts/sync-annotate-tokens.mjs` | 将 `assets/workbench-tokens.css` 同步进 `annotate.js` Shadow DOM 并校验零漂移 |
| `scripts/lib/review-command.mjs` | 位置信任 `review-backend/1` 发现与受限命令传输 |
| `scripts/lib/review_host.py` | 供 Python Skill 调用 `review-host.mjs` 的无状态薄传输封装 |
| `scripts/vendor_dsh_tokens.py` / `scripts/inline_review_tokens.py` | 下游兼容层 `dsh-tokens.css` 抽取与内联工具 |
| `evals/` | JS 全量回归（`npm test`）与 Python 传输层回归（`npm run test:python`） |

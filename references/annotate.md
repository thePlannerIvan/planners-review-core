# 网页批注（Artifact Annotation）

> 面向任意独立静态 HTML 产物（报告、结构图、原型、落地页、SVG 页）的直接批注能力：在不修改原 HTML 任何字节的前提下，支持直接改正文、点选元素、框选区域与划词批注，并将结构化意见（`artifact-annotations/1`）回传给模型返修。

## 一、一键开启闭环

当用户要求直接在独立静态 HTML 上改字或圈选批注时，保持原 HTML 源码零改动，按三步完成闭环：

1. **生成审阅面**：运行 `node "<R>/scripts/open-artifact.mjs" --entry <artifact.html> --json`。
   - 脚本会在产物同目录生成 `review-surface.json`（开启 `"annotate": true`、配置 `feedback` 与 `draft`、设置 `watch` 盯住产物本身），并自动通过校验门禁。
   - 默认不覆盖已有 `review-surface.json`（需覆盖时显式传 `--force`）；默认 `id` 为 `artifact/<文件名 slug>`（需稳定标识时传 `--id <skill>/<name>`）；通常保持草稿开启以便刷新恢复（仅特殊场景使用 `--no-draft`）。
2. **挂载与监听**：
   - **有 DSH**：调用 `review_open({ surface })` 挂入右侧栏原生标签（若本地已有后台 `wait`，会自动标记为被接管并退出）。
   - **无 DSH**：执行 `node "<R>/scripts/review-host.mjs" open "<surface>"` 在浏览器打开，并后台挂载 `node "<R>/scripts/review-host.mjs" wait "<surface>"` 监听提交自动唤醒对话。
   - 脱离审阅宿主直接打开原 HTML 时，原文件保持字节零改动，纯净阅读不受影响。
3. **收件返修**：收到 `annotations.json`（`artifact-annotations/1`）后，按批注项（`text-edit` / `element` / `region` / `text-comment`）对原 HTML 或其上游结构化源数据做局部 patch。

> **主题自适应**：通信桥会自动同步双宿主明暗状态到 `body[data-ds-dark-theme]`（机制见 [integration-guide.md](integration-guide.md)）；`annotate.js` 内部 Shadow DOM 使用由 `workbench-tokens.css` 同步而来的 `--wb-*` 令牌，自动适配明暗外观而不污染原页面样式。

## 二、职责边界与开启方式

| 归宿主 | 归网页批注脚本（`assets/annotate/annotate.js`） | 归生产方（Skill / 模型） |
|---|---|---|
| 展示页面、注入脚本、落盘 `feedback`/`draft`、唤醒对话 | 采集四类批注、读取版本标记、草稿防抖保存与恢复 | 读批注、按锚点定位、局部改源、批次记账、执行交付门禁 |

在 `review-surface.json` 中声明 `{ "annotate": true }` 后，宿主会自动将 `assets/annotate/annotate.js` 内联进入口 HTML。入口页面可保留独占一行的裸标记 `{{REVIEW_ANNOTATE}}` 指定注入位置；省略时由宿主自动追加在 `</body>` 之前。

### 适用与不适用场景

| 场景 | 是否开启网页批注 |
|---|---|
| 独立静态 HTML 交付物（报告、提案页、落地页、信息图、SVG 页）需要直接指点改稿 | **开启**：零改源叠加批注能力 |
| Skill 已有专用交互工作台或审阅面（如 `planners-note`、`planners-board`、`video-craft` 审阅面） | **不叠加**：保留专用界面自身的交互与决定语义 |
| 流程明确规定纯对话确认（如定性/定量分析箱的`方案确认（Plan Sign-off）`） | **不开启**：尊重上游流程的对话裁定 |

## 三、版本锚定与防覆盖四条规则

由于产物只有一份文件，模型重生成、页面批注与并发修改可能同时发生。遵循以下四条规则避免静默覆盖：

1. **整批提交、编辑批次单号与全路径自动草稿**：仅在用户点击「提交」时触发 `write` + `wake`；提交前四类操作（含正文原地直改的 `input` / `blur`）均自动防抖写入 `draft`，并在页面关闭或切离（`pagehide`）时以 `keepalive: true`（本地宿主）或立即桥接冲刷尾笔改动。页面按编辑批次维护外层传输信封 `submissionId`（任一编辑或清空操作换新单号，失败重试或连点复用同一单号，绝不写入落盘 `annotations.json`）；同时每次提交仍带 `bundle_id` 供生产方去重记账。
2. **产物版本标记与无版本号内容指纹守卫**：生成 HTML 时推荐写入 `<meta name="artifact-version" content="…">`（时间戳、UUID 或内容哈希），每次重新生成即更新取值，页面将其写入 `base.version`。若产物未声明任何显式版本号（`<meta name="artifact-version">` 与 `data-artifact-version` 均缺失），`annotate.js` 会在挂载编辑前对原始正文计算确定性内容指纹（`base.content_hash`，仅存入草稿、提交落盘前剥离），防止产物重生成后旧草稿静默覆写新版正文；从旧版草稿恢复的批次会附带 `base.draft_stale: true`。
3. **版本漂移时以引文重锚**：`base.version` 与当前产物一致时，可直接走 `target.selector` 快路径；版本不一致或 `draft_stale: true` 时，以 `quote.exact / prefix / suffix` 与 `target.text` 重新锚定，无法确定定位则标为未锚定并向用户确认，不猜测改写。
4. **重生成先收后改、局部 patch**：重新生成产物前先读取尚未应用的批注与草稿；优先对 HTML 目标节点或上游结构化源数据做局部修改并重编，避免无意识整文件覆盖。

**侧栏与冲突提示**：
- 页面收到 `review/changed` 且存在未提交批注时，顶部提示「产物已更新，当前还有 N 条未提交批注」，由用户选择「重新加载」或「继续」，不自动丢弃。
- 刷新或重开页面时自动读取 `draft`：显式版本一致或无版本号 HTML 的 `base.content_hash` 一致时静默恢复；版本/内容指纹变化（或历史旧草稿缺少指纹）时弹出「恢复 / 忽略」提示条，绝不静默覆写新版正文，选择恢复则标记 `draft_stale: true`。
- **单产物单审阅面**：同一产物建议仅由一个活跃审阅面持有；若同一入口已在另一审阅面打开，DSH 侧 `review_open` 会在 `warnings` 中提示。宿主的 `wake-log.jsonl` 记录追加式唤醒轨迹，可用于核对提交归属。

## 四、`artifact-annotations/1` 数据结构

```json
{
  "contract": "artifact-annotations/1",
  "bundle_id": "bmwf31iw",
  "base": { "version": "v1", "captured_at": "2026-11-13T14:22:31Z", "draft_stale": false },
  "artifact": { "title": "…", "path": "/…/report.html" },
  "annotations": [
    {
      "id": "a1",
      "kind": "element",
      "intent": { "verb": "change", "severity": "normal" },
      "comment": "这个数和下面的 41% 对不上，先核口径",
      "target": {
        "selector": "section:nth-of-type(1) > div.stats > div.stat:nth-of-type(1) > b",
        "path": "0/5/3/0/0",
        "tag": "b",
        "label": "div.stat > b",
        "text": "3.2%",
        "section": "现状：三条内容线在讲同一件事",
        "rect": { "x": 20, "y": 595, "w": 220, "h": 29, "space": "page" }
      }
    },
    {
      "id": "a2",
      "kind": "region",
      "comment": "这张表只排到 W10，后两周空着",
      "region": { "x": 10, "y": 1450, "w": 460, "h": 191, "space": "page" },
      "elements": [{ "selector": "table", "tag": "table", "text": "周次 内容 …" }],
      "text": "周次 内容 要解决的问题 …"
    },
    {
      "id": "a3",
      "kind": "text-comment",
      "comment": "这半句可以删",
      "quote": { "exact": "过去三个月，", "prefix": "", "suffix": "门店、电商…", "start": 0, "end": 6, "unit": "utf16" }
    },
    {
      "id": "e4",
      "kind": "text-edit",
      "intent": { "verb": "replace" },
      "edit": {
        "before": "…是那个愿意为新鲜付出代价的具体的人。",
        "after": "…（先别下结论。）",
        "ops": [{ "t": "keep", "v": "…" }, { "t": "ins", "v": "（先别下结论。）" }],
        "markup_changed": false
      }
    }
  ],
  "stats": { "total": 4, "element": 1, "region": 1, "text": 1, "edit": 1 }
}
```

| 字段 | 用途 |
|---|---|
| `target.selector` | 最短唯一 CSS 选择器（带章节上下文），版本一致时的快路径 |
| `target.path` | 子节点索引路径，选择器失配时的次选定位 |
| `target.text` / `quote` | 内容指纹，产物重生成后重锚的权威依据 |
| `target.rect` / `region` | 页面坐标（`space: "page"`），用于空间范围理解，不作为唯一身份 |
| `elements[]` | 区域内被框选的元素清单（子元素全覆盖时收敛到父容器） |
| `edit.ops` | 逐字 `keep` / `del` / `ins` 变更序列，辅助精确替换 |
| `base.version` | 批注采集时对应的产物版本标记（页面不做可信性核验，并如实上报 `pre_check: false`） |
| `bundle_id` | 提交批次号，供生产方去重记账 |

区域批注以结构化元素清单与文本交付，不采集整页截图（避免克隆字体与跨域资源失败）。

## 五、能力边界与运行时约束

- `<canvas>` 内部绘制像素与跨域 `<iframe>` 内容不在宿主 DOM 中，无法点选。
- SVG 文本支持点选与框选，不开启就地编辑（`<text>` 节点的 `contenteditable` 行为不可靠）。
- 草稿仅保留当前一份用于刷新恢复，不维护多版本历史树。
- 脚本运行在 Shadow DOM 内，仅在编辑模式下为叶子文字块临时附加 `contenteditable`；不访问 `localStorage`（兼容严格沙箱 / 不透明 iframe 且避免跨会话串扰），所有状态保存在内存与 `draft`；通信桥握手超过 1.5s 未连接时温和提示「审阅服务未连接」并禁用提交。

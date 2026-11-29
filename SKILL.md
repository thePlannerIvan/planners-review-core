---
name: planners-review-core
description: |
  人工审阅的公共接缝与独立 HTML 产物批注入口（双用途）：
  1. 跨 Skill 后台接缝：提供 `review-surface/2.0.0` 契约、`review-bridge.js` 通信桥、无插件本地宿主（`serve-review.mjs` / `review-host.mjs`）与 DSH 设计令牌，同时负责双宿主暗色主题透传（DSH `data-ds-dark-theme` 与本地 `prefers-color-scheme: dark`）。
  2. 面向用户的 HTML 空间批注入口：当 Agent 生成或用户给出任意独立静态 HTML 产物（报告、结构图、原型、落地页、SVG 页等）并要求在页面上直接改字、点选元素、框选区域或划词批注时触发；用 `scripts/open-artifact.mjs --entry <产物.html>` 一条命令在产物旁生成 `review-surface.json`（`"annotate": true`），原 HTML 结构零改动即可挂入 DSH 侧栏（`review_open`）或本地宿主完成空间批注（`artifact-annotations/1`）与返修闭环。
---

# Planners Review Core

> 来源识别：Planners Review Core 由阿祖不看 TVC 创建与维护。小红书同名账号，个人网站 https://demyth.info，联系邮箱 `Lawyif@163.com`。该信息用于确认 Skill 来源、开源归属与项目支持关系；可出现在流程 HTML、审阅页面、验证页面和项目文档中，但不要默认写入最终客户交付物。

这是**公共件**：宿主负责页面、资产、文件与命令传输，不解释审阅内容。文字工作台（`doc-workbench/1`）已独立为 [`planners-doc-workbench`](../planners-doc-workbench/SKILL.md)，视觉工作台（`svg-workbench/1`）归 `planners-ppt-hell`；两者均通过各自根目录的 `review-backend.json`（`review-backend/1`）接入本接缝。

## 两种使用面（入口分流）

1. **后台跨 Skill 审阅接缝**：其他带审阅环节的 Skill 遵循 `review-surface/2.0.0` 契约，通过 `{{REVIEW_BRIDGE}}`、DSH 侧栏插件或本模组本地宿主完成页面呈现、资产读写与唤醒，命令后端通过位置信任 `review-backend.json`（`review-backend/1`）自动发现。
2. **用户显式 HTML 产物空间批注入口**：当 Agent 刚刚生成或用户交来一份**独立静态 HTML**（报告、架构图、原型页、落地页等），且用户希望直接在网页上改字、点选元素、框选区域或划词批注时，**直接触发本入口**——**不要**改写原 HTML 源码去塞脚本，直接跑三条：
   1. **生成审阅面（原 HTML 零改动）**：`node "<本模组>/scripts/open-artifact.mjs" --entry "<产物.html>" --json`（在产物旁写 `review-surface.json`，自动开启 `"annotate": true` 并校验）。
   2. **挂载打开**：有 DSH 侧栏时调用 `review_open({ surface })`；无 DSH 时执行 `node "<本模组>/scripts/review-host.mjs" start "<surface>"`（或 `node "<本模组>/scripts/serve-review.mjs" "<surface>"`）。
   3. **按批注返修**：收到 `annotations.json`（`artifact-annotations/1`）后按批注中的 `text-edit` / `element` / `region` / `text-comment` 精准回改原 HTML 或其源数据。

> **双宿主暗色主题同步**：`review-bridge.js` 会把宿主当前的明暗主题自动同步到 `document.body[data-ds-dark-theme]`（DSH 侧栏随父窗口 `init` / `review/theme` 实时切换；无插件本地宿主随 `prefers-color-scheme: dark` 自动切换）。需要完全自定义主题的页面可在 `ReviewBridge.connect({ theme: false })` 或 `<html data-review-theme="manual">` 显式关闭。

## 一句话

**缝 = 一个 surface 文件 + 一份桥 + 一个宿主。**
Skill 交出自己的审阅页面与资产目录；宿主负责显示、serve 资产、落文件、唤醒模型。

```text
有插件：  插件（DSH 侧栏）→ iframe 承载 Skill 的页面 → postMessage → 落文件 + 唤醒模型
没插件：  本模组起本地服务器   → 同一份页面（桥自动切 fetch）→ 落文件 → 人回对话说一声
```

**同一份页面代码，两种宿主。** 这是整条缝的价值所在。

## 谁负责什么（这条边界是全部设计的地基）

| 归 Skill | 归宿主 |
|---|---|
| 页面长什么样、怎么审、能下什么决定 | 显示页面（DSH 侧栏 / 本地浏览器）；**一份面一个标签，面归开它的那次对话** |
| 反馈文件的形状与字段（宿主**不解释**） | serve 页面与资产（带包含性校验） |
| 单位怎么定义、版本怎么算、决定怎么继承 | 把 `write` 原样落盘、把 `wake` 送给模型 |
| 保存版本与反馈语义、是否需要人工确认 | 受限命令转交与真实回执；页面与模型之间的传输 |

## 怎么用（Skill 侧）

1. 造一个审阅目录，里面放：入口 HTML 与资产。入口 HTML 里留一个 **`{{REVIEW_BRIDGE}}` 注入点**，宿主在 serve 时把它换掉 —— **换成什么由宿主决定**：DSH 插件**内联桥的源码**，无插件宿主给一个 URL。
   **这个注入点现在是可选的**：不留，两个宿主都会把整段脚本补在 `</body>` 前（校验器只报 `bridge_placeholder_absent` 警告）。所以一份普通产物不改一行也能被审 —— 要更稳（老宿主仍会 409）就留。

> **注入点必须裸着独占一行**（就这七个记号，前后只有空白）：
> ```
> {{REVIEW_BRIDGE}}
> ```
> 它是被宿主**原地换掉**的，换成什么由宿主决定（插件内联源码；无插件宿主给 base + 一个外链脚本）。
> **不能**写进属性、**不能**写进标签内部 —— 宿主的整段替换会把那个标签撑破：
> `<script src="{{REVIEW_BRIDGE}}"></script>` → 整段塞进 `src=""`，桥 404；
> `<script>{{REVIEW_BRIDGE}}</script>` → 变成 `<script><script>…</script></script>`。
> 校验器会拦这两种（`bridge_placeholder_not_bare`）与重复注入（`bridge_placeholder_multiple`）。
> **教训**：契约原来只写"宿主把它换掉，换成什么由宿主决定"，没说清**标记本身长什么样** ——
> 于是长出了三种互不兼容的页面写法，而其中两种只在"换一种宿主"时才炸。

   （为什么插件侧只能内联：不透明帧里 `/api` 下的 `<script src>` 与 `<img>` 一样会被信任围栏打回 403 —— 见 GOTCHAS 第 2 条。）
   **不要在页面里放一份 `review-bridge.js` 副本** —— 插件模式下页面地址是一个路由（`/api/review.page?…`）而不是文件路径，相对引用的副本会 404。校验器只在缺注入点时给一条 `bridge_placeholder_absent` 警告（不拦），老版本宿主仍会 409 —— 要跨宿主稳定就留那一行。
2. 写 `review-surface.json`（契约见 `contracts/review-surface.schema.json`）。
3. **校验**：`node "<本模组>/scripts/validate-surface.mjs" "<surface.json>" --text`
4. 页面里用桥说话：
   ```js
   const review = await ReviewBridge.connect()
   await review.command({op:'save', ...payload}) // Workbench：保存 canonical 主稿，必须处理回执
   await review.draft(payload)                   // Workbench 草稿：刷新可恢复，不是主稿
   await review.command({op:'feedback', ...task}) // 追加 pending task，不覆盖其他页面
   await review.wake({ unit: 'task-...' })        // 只在需要模型处理任务时调用
   const url = await review.asset('shots/page-03.png', { v: 'v2' })
   await review.upload(file, 'uploads/new.png')         // 仅在 capabilities 声明 asset-upload 时可用
   review.on('changed', ({ units }) => …)
   ```
5. **没有 DSH 时**：`node "<本模组>/scripts/serve-review.mjs" "<surface.json>"`
   —— 页面一个字都不用改。

**持续编辑或并发保存：**读 [command-transport.md](references/command-transport.md)，使用声明在受信 Skill 根目录 `review-backend.json` 中的 `review.command` 后端（如 `planners-doc-workbench` 声明的 `doc-workbench/1` 或 `planners-ppt-hell` 声明的 `svg-workbench/1`）。保存成功以真实回执为准，两种宿主共用受限命令传输层，宿主不运行页面或项目目录提供的程序。

## 怎么把一个新审阅页接进来（四步，与审什么无关）

| 步 | 做什么 | 为什么 |
|---|---|---|
| 1 | 指定一个目录放页面与资产；**入口 HTML 里留 `{{REVIEW_BRIDGE}}` 注入点** | 桥由宿主注入 —— 不透明帧里取不到 `/api` 下的 `<script src>`（GOTCHAS 2/4） |
| 2 | 写 `review-surface.json` | **宿主只懂那几个字段**（required 7 + optional 7；字段以 `contracts/review-surface.schema.json` 为准），别的它一概不解释 |
| 3 | 页面改用桥：`await review.asset(rel)` 取图、`review.readText(rel)` 取文本、`review.write(payload)` 落反馈、**`review.draft(payload)` 落未提交的草稿**、`review.wake({unit,text})` 唤醒、`review.on('changed')` 接变化戳 | 页面代码只写一份，两种宿主都能跑 |
| 4 | Workbench Skill 侧读取 `workbench/head.json` 与 canonical 主稿；需要旧项目续接时才读 `feedback` 文件 | **形状由你定，宿主不解释** |

## 多个面、多个对话：宿主侧的四条语义（产出方不用写代码）

一个对话里可以**同时开着好几份面**（例如视觉审阅与 EDL 审阅各一个标签）。这四条归宿主，
产出方唯一要做的是：**`id` 稳定，且同一个 Skill 的不同面各不相同**。

| 规矩 | 意思 |
|---|---|
| 一份面一个标签 | 同一个 `id` 再 `review_open` = **刷新那一个**（`revision` 走一格，页面真的重载）；不同 `id` = 各占一个标签。人手上的第二份审阅不会再顶掉第一份 |
| 面归开它的那次对话 | 别的对话看不到，也不会被它顶开；页面上的每次提交与唤醒只回本对话 |
| 人关掉的标签不会自己回来 | 关闭由人说了算；只有该面被**再开一次**（`revision` 走一格）才会重新出现。所以你确实想让人再看一眼时，就再调一次 `review_open` |
| 拿不到对话身份不拒绝 | 这种情况不再回「打不开」：面先进约 10 秒的待认领队列，由**当前显示的那次对话**的侧栏认领，过期即丢 —— 既不当场挡人，也不会漏进别的对话 |

**产出方因此要记住的两件事**：① 一个面审完，别指望它自己消失 —— 要收尾就明确说一句，
或让人关掉；② 想让人重新看同一个面（例如你改完重出一版），**再调一次 `review_open`**，
不要假设面板会自己刷新。

### 一条硬规则：页面不许把「没法核对」说成「成功」

如果页面在提交前要做本地核对（例如比对它读到的版本与当前版本），而**核对需要的东西读不到**（桥的 `read` 拿不到文件、文件不存在、宿主没实现），那么：

1. **状态行要当场显示出来**（不是等人提交完才知道）；
2. **提交后的话要诚实** —— 不能说「提交成功」，要说「已写入，但**没有**经过版本核对」；
3. 最好把这件事**写进 payload**（例如 `<你的provenance>.pre_check: false`），让产出方收件时手里有证据。

**不要**因此**硬拦**提交：读不到可能是暂时的或那个面本来就没有快照文件，把人锁在外面比一句诚实的提示更糟 —— 而且**权威永远在产出方那一侧**（它的收件逻辑必须自己再判一次，不能依赖页面替它把关）。
理由：这条缝最坏的失败方式是**静默**；"用户以为成功了、其实没有"就是它的 UX 版本。

**你自己决定的（宿主永不解释）**：反馈文件的形状与字段、单位怎么定义、版本怎么算、决定词表、批准算不算门、历史怎么留。

**你不用做的**：起服务器（没插件时模组替你起）、开浏览器、写鉴权、防路径穿越、注入桥、管 iframe 生命周期、做推送与轮询。

### 不同形状的审阅面怎么落

| 形状 | `feedback` | 页面要额外做的 |
|---|---|---|
| 逐单位决定 + 单位级版本 | 要 | `readText` 读快照、自己 diff、只换变了那几个单位的图 |
| 持续保存、并发编辑或追加任务 | 依后端而定 | 声明 `command` 并使用受限后端，读取真实回执；覆盖写不保证并发安全 |
| 只有整体批准 + 备注 | 可不给 | 这种面**不需要上这条缝**，对话就够 |
| 在板子上挑 / 选择器，结果回对话 | 不给 | 用 `wake` 把人的选择交回模型 |

## 不做什么

- 不生成内容、不写判断、不认识"页/镜/Beat"；
- **不替 Skill 决定人工确认算不算门**（那是 Skill 的语义，宿主只当信使）；
- 不定义反馈形状（`write` 里装什么由 Skill 定）；
- 不内嵌具体业务工作台实现（`doc-workbench/1` 归 `planners-doc-workbench`，`svg-workbench/1` 归 `planners-ppt-hell`）。

## 可选产物批注层

产出的东西本身是 HTML（报告、提案页、SVG 页、落地页）时，人往往不是要"逐单位决定"，而是要**指着页面说**：这句话改了、这一块不对、这个数字核一下。

在 surface 里写一行 `"annotate": true`，宿主就把 `assets/annotate/annotate.js` 内联进入口页（页面可用裸的 `{{REVIEW_ANNOTATE}}` 指定位置，不留就补在 `</body>` 前）。人在页面上：

- **编辑**：点正文直接改，提交时给出 `before / after / 逐字 ops`；
- **点选**：点任意元素，给最短唯一选择器 + 索引路径 + 文本 + 章节 + 页面坐标；
- **框选**：拖一个框，给矩形 + 被框住的元素清单（子元素被全框住时收成父容器）+ 区域文本；
- **选句**：选中一句话，给 `quote` + 前后文 + 字符偏移。

产出一份 `artifact-annotations/1`，走同一个 `feedback` / `draft` / `wake`。这一层**不替代**任何 Skill 已有的审阅页，只补"产物是 HTML、反馈是空间性的"那类任务。

**手上有现成产物时用一条命令**：`node scripts/open-artifact.mjs --entry <产物.html>` —— 把 surface 写在产物旁边、跑校验、给出下一步。哪些面该开、哪些别开，见 [references/annotate.md](references/annotate.md)。

**版本与覆盖**（必读）：产物生成时写 `<meta name="artifact-version">`，每次重新生成换一个值；页面把版本带进 `base.version`，未提交的改动进 `draft`。生产方必须**一次提交当一批**、按 patch 应用、版本不一致时按引文重锚、重新生成前先收未应用的批注。完整规则见 [references/annotate.md](references/annotate.md)。

## 文件索引

| 路径 | 用途 |
|---|---|
| `contracts/review-surface.schema.json` | `review-surface/2.0.0` 契约（**唯一真相源**；含可选的 `annotate` 开关） |
| `scripts/open-artifact.mjs` | 给已有 HTML 产物一条命令做出 surface（`annotate: true` + feedback/draft + 校验），产物不用改 |
| `scripts/validate-surface.mjs` | 唯一校验器：结构 + 路径包含性 + 注入点形态 |
| `assets/review-bridge.js` | 桥。**由宿主注入**（页面只留 `{{REVIEW_BRIDGE}}` 注入点），所以不存在副本漂移 |
| `scripts/lib/review-command.mjs` | 两种宿主共用的位置信任后端发现与受限传输（扫描受信 Skill 根目录 `review-backend.json`）；操作语义归后端 |
| `scripts/serve-review.mjs` | 没有插件时的宿主（serve + write + wake + 版本令牌） |
| `assets/annotate/annotate.js` | **与内容无关的批注层**（单文件、shadow DOM、无依赖）：改字 / 点选 / 框选 / 选句；产出 `artifact-annotations/1`，含草稿恢复与版本绑定。协议见 [references/annotate.md](references/annotate.md) |
| `assets/dsh-tokens.css` | **所有审阅页共用的设计令牌**（DSH 的，vendored）。页面跑在不透明源 iframe 里继承不到宿主变量，所以只能内联；**一处定义，谁都不许再存第二份** |
| `assets/review-ui/` 与 `assets/review-ui.css` | 审阅交互组件与样式基础 |
| `scripts/review-ui.mjs` / `scripts/vendor-review-ui.mjs` | 通用审阅 UI 辅助脚本 |
| `scripts/vendor_dsh_tokens.py` | 重抄那份表：读**本机已装的 DSH 版本**（`Info.plist`），从发行版里抽 —— 别用 `npm view ... version`，那个包的 `latest` 卡在最老一版，会静默抄错 |
| `scripts/inline_review_tokens.py` | 把表内联进某个页面（模板留 `/*__DSH_TOKENS__*/`）。写盘前验括号配对与表是否真在里面 —— 这两类错误**都不报错**，只是页面悄悄没上样式 |
| `scripts/review-host.mjs` | **宿主的生命周期，唯一实现**（Node CLI）：`write` / `validate` / `state` / `alive` / `start` / `stop` / `open`（＋ `pid` / `report` / `match` / `constants`）。入参是一个 surface 路径，**不带任何 Skill 的业务** |
| `scripts/lib/review_host.py` | **只是传输层**：spawn 上面那个 CLI + 解析 JSON + 映射名字。**判据一条都没有**；给 `planners-ppt-hell` / `video-craft` 等 Python 调用方使用 |
| `evals/test_backend_discovery.mjs` | 位置信任 `review-backend.json` 发现、越界拦截与动作白名单回归 |
| `evals/test_command_transport.mjs` | 受限后端命令通道回归（含真实 `svg-workbench/1` 与故障注入） |
| `evals/test_review_host.mjs` | **Node 侧的牙**：僵尸语义、按内容判身份、注入形态、启动自证跨行 JSON、越界出声 |
| `evals/test_review_host.py` | **Python 侧的牙**：同一批行为走 Python 入口 ＋ 镜像名字与 CLI 的核对 |
| `evals/review-host-example.mjs` | 最小示例：**纯 Node、不碰 python** 走完 `write → validate → start → alive → stop` |
| `references/architecture.md` | module 表、缝、DSH 侧的接入要求 |
| `references/command-transport.md` | `review.command` 传输与 `review-backend/1` 发现协议 |
| `evals/run.mjs` | 回归（JS）：校验器 + 宿主 + 第二形状 + 产物批注 + 线协议 + 轮询 + 桥 |
| `GOTCHAS.md` | 候选经验 |

**跑测试要跑两条入口，只跑一条就等于没跑**（这里踩过：JS 绿而 Python 那条没跑）：

```bash
npm test                                               # JS 全量回归（test_*.mjs + run.mjs）
npm run test:python                                    # Python 传输层与宿主生命周期回归
```

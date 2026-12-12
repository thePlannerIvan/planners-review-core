# 架构：模块职责、审阅接缝与宿主边界

> 面向维护与扩展 `planners-review-core` 及审阅宿主的开发者。术语见 [GLOSSARY.md](../GLOSSARY.md)，架构裁决见 [docs/adr/](../docs/adr/)。

## 一、全景数据流

```text
Skill 的入口页面 ──┐
Skill 的项目资产 ──┼→ 审阅宿主（DSH 侧栏宿主 / 本地宿主）→ 原样落盘 → 唤醒对话
review-bridge.js ──┘
        ↑
   review-surface.json（review-surface/2.0.0 契约）
```

## 二、模块职责表

| 模块 | 职责定位 | 唯一真源内容 | 对外接口 | 明确边界 |
|---|---|---|---|---|
| `contracts/review-surface.schema.json` | 审阅面契约 | `review-surface/2.0.0` 字段与语义 | 由校验门禁与双宿主读取 | 不表达业务审阅语义（页、章、版本、决定含义） |
| `scripts/lib/review-seam-core.mjs` | 双宿主共享接缝内核（唯一真源） | 路径包含性门禁（含悬空/循环目录软链拦截、禁止目录与根目录落点）、HTML 注入点替换、原子写盘、MIME 映射表、限流读体与宿主模块构建指纹追踪器 | 由本地宿主与校验门禁直接导入；字节一致镜像至 `dsh-review-dock/lib/seam-core.js` 并受双仓 SHA-256 零漂移守卫校验 | 零第三方与相对路径依赖，仅用 Node 内置模块 |
| `scripts/validate-surface.mjs` | 校验门禁 | 契约结构、路径包含性与注入点形态校验 | CLI 输出 JSON，并导出纯函数 `validateSurfaceFile` 供同进程直接调用（非零退出即阻断） | 不评价业务审阅设计 |
| `assets/annotate/annotate.js` | 网页批注脚本（单文件 Shadow DOM） | 四类批注采集（含正文直改自动草稿）、`pagehide` 保活冲刷、无版本号内容指纹守卫、编辑批次 `submissionId` 与 `artifact-annotations/1` | 由宿主在 `annotate: true` 时内联（规范见 [annotate.md](annotate.md)） | 不直接写盘或唤醒，全部通过通信桥收发 |
| `assets/review-bridge.js` | 统一通信桥 | `postMessage` / `fetch` 双传输、文件、资产、命令、外层信封 `submissionId`、保活草稿、唤醒与主题同步 | `window.ReviewBridge.connect()`（由宿主注入） | 不解释反馈结构或页面版本 |
| `scripts/lib/review-command.mjs` | 位置信任命令传输 | `review-backend/1` 清单发现、递归 `author`/覆写键校验、`worker_stdio` 按行 4 MiB 帧界与非重放执行器 | `runBrowserCommand(surface, payload)`（双宿主复用） | 不硬编码下游后端，不执行项目或审阅面提供的路径 |
| `scripts/open-artifact.mjs` | 独立 HTML 批注入口 | 写出 `review-surface.json`（`annotate: true`）、同进程执行校验并输出下一步指引 | CLI | 不修改原 HTML 任何字节 |
| `scripts/serve-review.mjs` | 无插件本地宿主 | 静态与 `Range` 流式服务、统一 6 端点 `POST` + CSRF 守卫、写盘 `feedback`/`draft`、唤醒日志、外层 `X-Review-Submission-Id` 与版本令牌 | CLI（支持 IPC 首帧就绪握手） | 不内置业务语义 |
| `scripts/review-host.mjs` | 本地宿主生命周期唯一实现（Node CLI） | 写/校验审阅面、按内容判活与身份复用、PID 命令行核验停服、互斥锁监听租约与唤醒日志截断/换 inode 恢复 | `write`/`validate`/`open`/`wait`/`preempt`/`start`/`alive`/`stop` 等子命令 | 不耦合任何上游 Skill 业务结构 |
| `scripts/lib/review_host.py` | Python 薄传输封装 | 按语义版本降序查找最新兼容 Node、调用 `review-host.mjs`、解析 JSON 并映射接口名 | 供 Python Skill 复用本地宿主生命周期 | 不重复实现进程判活、身份匹配或日志解析判据 |

### 独立命令后端接入（`review-backend.json`）

工作台 Skill（如 `planners-note/1`、`planners-board/1`）在各自根目录提供 `review-backend.json`（`review-backend/1`），声明 `backend_id`、`runner`、`entry`（规范路径必须落在声明 Skill 目录内）、`args`、可选 `model_only_routes` 与 `max_input_bytes`。`review-command.mjs` 仅扫描受信安装根发现这些清单，在执行前拦截 `model_only_routes`、非人工 `author` 以及路径/执行参数覆写。详见 [command-transport.md](command-transport.md)。

### 为什么宿主生命周期收口在 Node

校验门禁、本地宿主服务器与通信桥均以 Node 20+ 为共同运行底线。将生命周期逻辑唯一收口在 `scripts/review-host.mjs` 后，纯 `.mjs` 的 Skill 无需引入 `python3` 依赖，Python Skill 也通过无状态薄封装 `scripts/lib/review_host.py` 复用同一份判据，同时由 Node（libuv）自动回收子进程信号，从结构上消除跨语言副本漂移与僵尸进程误判。

## 三、跨审阅接缝的三向数据流

| 方向 | 传输内容 |
|---|---|
| Skill → 宿主 | `review-surface.json`、入口页面与 `dir` 下的项目资产 |
| 宿主 → 页面 | `init`（nonce / assetBase / surface / theme）、`review/changed`（watch 变更通知）与 `review/theme` |
| 页面 → 宿主 | `write`（正式提交）、`draft`（暂存草稿）、`command`（受限命令）与 `wake`（唤醒对话） |

保存与反馈严格分离：持续编辑走受限命令后端并由后端控制版本与并发，仅当用户确认提交反馈或下达输出请求时才唤醒模型。

## 四、安全边界与运行时不变量

### 核心安全线

1. **统一路径包含性门禁与本地 CSRF 边界（`scripts/lib/review-seam-core.mjs`）**：
   - `dir`、`entry`、`feedback`、`draft`、`watch` 与 `wake-log.jsonl` 均经共享接缝内核（`dsh-review-dock` 仓内保留字节一致镜像 `lib/seam-core.js`）执行 `realpath` 包含性校验；向上追溯缺失祖先时逐段 `lstat`，阻断悬空与循环目录符号链接，拒绝写入现有符号链接、目录或目标根目录本身，且落盘严格使用准入返回的规范真实路径。
   - 本地宿主全部 6 个状态变更端点（`/__review/write`、`POST /__review/draft`、`/__review/wake`、`/__review/upload`、`/__review/command`、`/__review/shutdown`）统一收口为 `POST` + 严格 `Host` / 同源 `Origin` / `Sec-Fetch-Site(same-origin|none)` + 非简单请求守卫（JSON 强制 `application/json`，二进制上传强制 `X-Review-Bridge: 1`，关停拒绝未带桥头的简单表单/纯文本请求），且零状态文件密钥。
2. **同源 `iframe` 沙箱与 `postMessage` 资产中转**：自 DSH Review Dock `0.2.5` 起，审阅 `iframe` 使用 `sandbox="allow-scripts allow-same-origin"`（以支持在页内再建同源子帧的嵌入式预览播放器），因此审阅面页面被视作同源可信 Skill 代码。通信桥仍由宿主在加载期直接内联注入，父子通信以 `event.source === iframe.contentWindow` 与单实例 `childNonce` 鉴权（跨版本重载时校验调用前捕获的 `childNonce` 并丢弃过期异步回执），资产字节经父页面代取后以 `postMessage(ArrayBuffer)` 传入并由子帧 `URL.createObjectURL`（`await review.asset(rel, { v })`），与无插件本地宿主保持同一接缝协议。

### DSH 侧栏宿主实现要求

- **规范路径为标签主键与多标签独立状态**：标签类型声明 `multiple: true`，每个标签从自身 navigation params 读取对应审阅面；同一对话内以规范化后的 `review-surface.json` 文件绝对路径作为标签与路由主键（同一路径重开递增 `revision` 刷新原标签，不同路径即使 `id` 相同也各自独立成签）；`id`（`<skill>/<面>`）仅作逻辑面型标识。
- **保持挂载**：注册标签时显式配置 `keepMounted: true`，避免切换标签页触发 React 卸载与 `iframe` 销毁而丢失未提交编辑。
- **路由守卫**：HTTP 端点统一注册在 `/api` 认证与同源校验下，不注册任何无鉴权路由。
- **跨副本通信桥与资产探测**：在未通过 `DSH_REVIEW_CORE_DIR` / `reviewCoreDir` 显式钉死路径时，并发（`Promise.all`）探测候选目录并按 `mtime` 选取最新版本（带 TTL 与 `mtime`/`size` 缓存，多副本并存时记录告警）；内联前核对动作表派生的必需 API 表面，缺失必需方法即拒绝内联并明示来源路径。
- **会话隔离的 2 秒轮询与轮询器回收**：为维持零无鉴权路由红线而不使用 SSE；客户端按对话维护引用计数的 2 秒轮询（`GET /api/review.current?sessionId=...`），宿主仅读取 `watch` 元数据（`mtime`/`size`，且逐项做 `realpath` 包含性门禁核验），步进 `changedSeq` 时由父页面向对应帧转发 `postMessage` `review/changed`（页面局部更新而不整帧重载）。当对话切离屏幕或该对话关联标签全部卸载时自动取消并销毁对应定时器。
- **外层信封 `submissionId` 幂等与序列核验**：宿主严守零业务语义（不解析反馈载荷任何业务字段）；支持页面在 `write(payload, { submissionId })` / `wake({ ..., submissionId })` 外层传输信封附带可选 `submissionId`（不写进落盘反馈文件），省略时仅对不透明序列化字节流做 SHA-256 哈希；送达核验记录调用前最大会话序列号 `before` 并仅认可 `seq > before` 的新证据，命中 `seq <= before` 的同 ID 历史记录时立即返回 `409 duplicate`（免除无意义等待），按「已进回合 / 已入队 / 重复 / 未核验 / 未送达」如实回传状态。

### 本地宿主与注入包维护不变量

- **流式 `Range` 与异常隔离（`serve-review.mjs`）**：非 HTML 资源先 `statSync`，对 0 字节文件与 `HEAD` 请求不建流，对 `GET` 与 `Range` 统一使用 `createReadStream` 等待 `'open'` 事件后再发响应头（首字节前读盘失败返回 500），监听连接关闭立即销毁流并静默处理正常断连（`EPIPE` / `ECONNRESET` / `ERR_STREAM_PREMATURE_CLOSE`）；请求处理外层统一捕获畸形 URI（回 400）与未捕获异常；静态桥与批注脚本文本按 `mtime`/`size` 缓存，版本令牌轮询跳过自身状态文件并带防重入门闩。
- **防云盘节点替换的日志追加（`review-host.mjs`）**：通过 `--log <path>` 传入日志路径，诊断与退出线索每次按路径重新打开并以 `appendFileSync` 写入纯文本时间戳行，防止云盘同步替换文件 inode 后旧句柄日志丢失，且不输出单行合法 JSON 以保持启动自证解析契约；后台 `wait` 同时追踪 `wake-log.jsonl` 的 inode 与偏移，日志被截断或换 inode 后自动从头恢复扫描。
- **内联包注入点自洁**：所有会被宿主内联进 HTML 的脚本（`review-bridge.js`、`annotate.js` 等），其源码与注释中不得出现自身注入点字面量（如双花括号占位文本），以免内联后触发「占位符残留」检查误报。
- **宿主模块构建指纹握手与过期写盘阻断**：双宿主在进程首次加载接缝内核与`命令后端（Command Backend）`入口及模块文件时固定内存 `loadedBuildHash`，并在打开审阅面（`review_open` / `review.surface` / `capabilities` 握手与轮询）及分发写操作时以文件 `(mtimeMs, ctimeMs, size, ino)` 零延迟快路径核对磁盘实时 `diskBuildHash`；一旦检测到内存运行旧模块，握手标记 `staleHost: true`，通信桥立即在页面顶部展示醒目中文重启横幅，全部写入口（`write`、写入 `draft`、`upload`、`wake` 与写类 `command`）统一以 HTTP `409`（`STALE_HOST_RESTART_REQUIRED`）阻断假保存。
- **双零漂移守卫**：`scripts/lib/review-seam-core.mjs` 与 `dsh-review-dock/lib/seam-core.js` 受双仓 SHA-256 逐字节零漂移测试守卫；`annotate.js` 的 Shadow DOM 令牌以 `assets/workbench-tokens.css` 为唯一真源，通过 `scripts/sync-annotate-tokens.mjs --check` 守卫零漂移（旧版过渡兼容层已按 ADR-0002 正式退役）。

## 五、变更影响矩阵

| 修改对象 | 需同步文件 | 影响范围 |
|---|---|---|
| 共享接缝内核原语 | `scripts/lib/review-seam-core.mjs` + `dsh-review-dock/lib/seam-core.js` | 双宿主路径包含性门禁、HTML 注入、原子写盘、MIME 与限流读体（受 SHA-256 零漂移守卫） |
| 审阅面契约字段 | `contracts/review-surface.schema.json` + `scripts/validate-surface.mjs` | 全部上游 Skill 审阅面与双宿主实现 |
| 通信桥 API | `assets/review-bridge.js` + `dsh-review-dock/lib/action-table.js` | 全部依赖通信桥的页面与 DSH 宿主 API 表面检查 |
| 网页批注脚本或注入点 | `assets/annotate/annotate.js` + `assets/workbench-tokens.css` | 全部 `annotate: true` 的审阅面（协议见 [annotate.md](annotate.md)） |
| 多面共处与对话隔离规则 | 本文件 + [integration-guide.md](integration-guide.md) | 属于宿主语义，不写入审阅面 Schema |

## 六、单一真源原则与已知开放缺口

- **契约唯一真源**：字段定义仅维护在 `contracts/review-surface.schema.json`，接入文档不重复缓存字段列表。
- **通信桥唯一真源**：脚本仅存于 `assets/review-bridge.js`，由宿主在加载期按入口注入点替换（接入写法见 [integration-guide.md](integration-guide.md)），杜绝页面副本漂移。
- **已知缺口**：
  - 当前 `dir` 通常取页面与引用资产的最近公共祖先（有时即项目根目录）；路径包含性校验可防越界逃逸，但尚未提供目录子树白名单或隐藏列表来进一步收窄本机回环暴露面。
  - `write` / `draft` 保持整文件覆盖语义；需要持续编辑或并发追加的场景统一走`命令后端（Command Backend）`的持久化回执。

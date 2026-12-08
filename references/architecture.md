# 架构：模块职责、审阅接缝与宿主边界

> 面向维护与扩展 `planners-review-core` 及审阅宿主的开发者。术语见 [GLOSSARY.md](../GLOSSARY.md)，架构裁决见 [docs/adr/](../docs/adr/)。

## 一、全景数据流

```text
Skill 的审阅页面 ──┐
Skill 的项目资产 ──┼→ 审阅宿主（DSH 侧栏宿主 / 本地宿主）→ 原样落盘 → 唤醒对话
review-bridge.js ──┘
        ↑
   review-surface.json（review-surface/2.0.0 契约）
```

## 二、模块职责表

| 模块 | 职责定位 | 唯一真源内容 | 对外接口 | 明确边界 |
|---|---|---|---|---|
| `contracts/review-surface.schema.json` | 审阅面契约 | `review-surface/2.0.0` 字段与语义 | 由校验门禁与双宿主读取 | 不表达业务审阅语义（页、章、版本、决定含义） |
| `scripts/validate-surface.mjs` | 校验门禁 | 契约结构、路径包含性与注入点形态校验 | CLI 输出 JSON，非零退出即阻断 | 不评价业务审阅设计 |
| `assets/annotate/annotate.js` | 网页批注脚本（单文件 Shadow DOM） | 四类批注采集、版本读取、草稿防抖保存与 `artifact-annotations/1` | 由宿主在 `annotate: true` 时内联（规范见 [annotate.md](annotate.md)） | 不直接写盘或唤醒，全部通过通信桥收发 |
| `assets/review-bridge.js` | 统一通信桥 | `postMessage` / `fetch` 双传输、文件、资产、命令、唤醒与主题同步 | `window.ReviewBridge.connect()`（由宿主注入） | 不解释反馈结构或页面版本 |
| `scripts/lib/review-command.mjs` | 位置信任命令传输 | `review-backend/1` 清单发现、`model_only_routes` 预拦截、进程限额与结构化回执 | `runBrowserCommand(surface, payload)`（双宿主复用） | 不硬编码下游后端，不执行项目或审阅面提供的路径 |
| `scripts/open-artifact.mjs` | 独立 HTML 批注入口 | 写出 `review-surface.json`（`annotate: true`）、执行校验并输出下一步指引 | CLI | 不修改原 HTML 任何字节 |
| `scripts/serve-review.mjs` | 无插件本地宿主 | 静态与 `Range` 流式服务、写盘 `feedback`/`draft`、唤醒日志与版本令牌 | CLI | 不内置业务语义 |
| `scripts/review-host.mjs` | 本地宿主生命周期唯一实现（Node CLI） | 写/校验审阅面、按内容判活与身份复用、启停、后台 `wait` 唤醒与路径越界诊断 | `write`/`validate`/`open`/`wait`/`preempt`/`start`/`alive`/`stop` 等子命令 | 不耦合任何上游 Skill 业务结构 |
| `scripts/lib/review_host.py` | Python 薄传输封装 | 调用 `review-host.mjs`、解析 JSON 并映射接口名 | 供 Python Skill 复用本地宿主生命周期 | 不重复实现进程判活、身份匹配或日志解析判据 |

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

1. **路径包含性（先存在再 `realpath`）**：`dir`、`entry`、`feedback`、`draft` 与 `watch` 均须落在 `project_root` 树内。校验顺序先判断目标是否存在，再用 `realpathSync` 比对规范路径（防止符号链接绕过字符串前缀检查）。校验门禁与双宿主各自独立执行该检查；回归测试须同时覆盖真实存在的越界目录与指向项目外的符号链接。
2. **不透明 `iframe` 隔离与资产传输**：在 `sandbox="allow-scripts"`（无 `allow-same-origin`）的不透明 `iframe` 中，`event.origin` 恒为 `"null"` 且子资源直连 `/api/*` 会被跨站同源校验以 403 拦截并剥离 Cookie。因此通信桥源码必须由宿主内联注入，消息鉴权依靠 `event.source === iframe.contentWindow` 与单实例 `nonce`，资产字节经父页面代取后以 `postMessage(ArrayBuffer)` 传入并由子帧自行 `URL.createObjectURL`（`await review.asset(rel, { v })`）。

### DSH 侧栏宿主实现要求

- **多标签独立状态**：标签类型声明 `multiple: true`，且每个标签从自身的 navigation params 读取对应的 `审阅面（Review Surface）`，防止多审阅面共享单一会话状态导致互相覆盖。
- **保持挂载**：注册标签时显式配置 `keepMounted: true`，避免切换标签页触发 React 卸载与 `iframe` 销毁而丢失未提交编辑。
- **路由守卫**：HTTP 端点统一注册在 `/api` 认证与同源校验下，避免裸前缀路由暴露于本机跨站请求。
- **跨副本通信桥校验**：当多个运行目录同时存在 `review-bridge.js` 时，按全部候选文件 `stat` 取 `mtime` 最新版本并记录告警；内联前核对桥 API 表面（`connect`/`VERSION`/`asset`/`read`/`readText`/`write`/`wake`/`upload`/`on`），缺失任何方法即拒绝内联并明示来源路径。
- **增量推送**：经宿主 SSE → 插件客户端 → 父页面 `postMessage` 转发 `review/changed`，页面按需局部更新而不整帧重载。
- **唤醒幂等与序列核验**：唤醒去重键包含本次 `write` 的 payload 哈希（无前置写入的唤醒每次分配独立标识），保证新提交不会因唤醒文案相同而被去重吞掉；送达核验记录调用前的最大会话序列号并仅认可 `seq > before` 的新记录，按「已进回合 / 已入队 / 重复 / 未送达」如实回传状态。

### 本地宿主与注入包维护不变量

- **流式 `Range` 与异常隔离（`serve-review.mjs`）**：非 HTML 资源先 `statSync`，对 0 字节文件与 `HEAD` 请求不建流，对 `GET` 与 `Range` 统一使用 `createReadStream` 等待 `'open'` 事件后再发响应头（首字节前读盘失败返回 500），监听连接关闭立即销毁流并静默处理正常断连（`EPIPE` / `ECONNRESET` / `ERR_STREAM_PREMATURE_CLOSE`）；请求处理外层统一捕获畸形 URI（回 400）与未捕获异常。
- **防云盘节点替换的日志追加（`review-host.mjs`）**：通过 `--log <path>` 传入日志路径，诊断与退出线索每次按路径重新打开并以 `appendFileSync` 写入纯文本时间戳行，防止云盘同步替换文件 inode 后旧句柄日志丢失，且不输出单行合法 JSON 以保持启动自证解析契约。
- **内联包注入点自洁**：所有会被宿主内联进 HTML 的脚本（`review-bridge.js`、`annotate.js` 等），其源码与注释中不得出现自身注入点字面量（如双花括号占位文本），以免内联后触发「占位符残留」检查误报。
- **兼容层令牌自洽检查**：维护过渡兼容层 `assets/dsh-tokens.css` 时，升级 DSH 后重新运行 `scripts/vendor_dsh_tokens.py` 解析运行时派生变量并自动核验全量 `var()` 引用闭合；`annotate.js` 的 Shadow DOM 令牌以 `assets/workbench-tokens.css` 为唯一真源，通过 `scripts/sync-annotate-tokens.mjs --check` 守卫零漂移。

## 五、变更影响矩阵

| 修改对象 | 需同步文件 | 影响范围 |
|---|---|---|
| 审阅面契约字段 | `contracts/review-surface.schema.json` + `scripts/validate-surface.mjs` | 全部上游 Skill 审阅面与双宿主实现 |
| 通信桥 API | `assets/review-bridge.js` | 全部依赖通信桥的页面与 DSH 宿主 API 表面检查 |
| 路径包含性规则 | 校验门禁 + 双宿主 | 安全边界，须补齐越界目录与符号链接回归用例 |
| 网页批注脚本或注入点 | `assets/annotate/annotate.js` + 双宿主注入逻辑 | 全部 `annotate: true` 的审阅面（协议见 [annotate.md](annotate.md)） |
| 多面共处与对话隔离规则 | 本文件 + [integration-guide.md](integration-guide.md) | 属于宿主语义，不写入审阅面 Schema |

## 六、单一真源原则与已知开放缺口

- **契约唯一真源**：字段定义仅维护在 `contracts/review-surface.schema.json`，接入文档不重复缓存字段列表。
- **通信桥唯一真源**：脚本仅存于 `assets/review-bridge.js`，由宿主在加载期按入口注入点替换（接入写法见 [integration-guide.md](integration-guide.md)），杜绝页面副本漂移。
- **已知缺口**：
  - 当前 `dir` 通常取页面与引用资产的最近公共祖先（有时即项目根目录）；路径包含性校验可防越界逃逸，但尚未提供目录子树白名单或隐藏列表来进一步收窄本机回环暴露面。
  - `write` / `draft` 保持整文件覆盖语义；需要持续编辑或并发追加的场景统一走`命令后端（Command Backend）`的持久化回执。

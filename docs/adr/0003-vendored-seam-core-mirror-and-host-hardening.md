---
status: accepted
references: 00-system/planners-review-core/docs/adr/0001-dual-host-seam-and-location-trusted-commands.md
---

# 双仓共享接缝内核镜像分发、本地宿主统一 CSRF 边界与 `worker_stdio` 非重放语义

`planners-review-core` 与 `dsh-review-dock` 在演进中重复实现了路径围栏、HTML 注入点替换、原子写盘、MIME 映射与限流读体 5 套基础原语，导致两仓共患悬空目录软链穿透且修补漂移；同时本地宿主仅对命令端点做跨站校验而让写盘、唤醒、上传与关闭暴露于本机 CSRF，`worker_stdio` 在复用进程崩溃时自动重放已发出写命令又与既有传输契约自相矛盾。本次确立三项硬架构裁决：

1. **共享接缝内核采用「Core 唯一真源 + Dock 字节级镜像 + 零漂移门禁」**：在 `planners-review-core` 提炼单一深模块承载双宿主共用的路径包含性校验（含沿途目录软链拦截与禁止根目录/目录落点）、HTML 注入、原子写盘、MIME 表与限流读体；`dsh-review-dock` 仓内保留一份字节完全一致的 vendored 镜像，由双仓测试与发布前门禁校验 SHA-256 零漂移。`review-command` 与 `preemptWaiter` 这类依赖已安装 Skill 生态的高层能力仍保留运行时位置信任发现与动态导入。
2. **本地宿主全部状态变更端点统一 CSRF 护栏且零状态文件密钥**：本地宿主所有写盘、草稿、唤醒、上传、命令与关闭端点统一改为 `POST`（废除 `GET` 关闭），共用同一校验入口——强制 `Host` 严格等于绑定回环地址、`Origin`（存在时）严格同源、`Sec-Fetch-Site`（存在时）仅放行 `same-origin`/`none`（拒绝 `cross-site` 与跨端口 `same-site`），且要求非简单请求（JSON 端点强制 `application/json`，二进制上传强制由通信桥附带自定义请求头触发 CORS 预检）。不向状态文件或日志写入任何 token，严格遵守 `SECURITY.md` 红线。
3. **`worker_stdio` 严格遵守「已发出命令永不自动重放」**：复用常驻工作进程仅在写入 `stdin` 之前已确定退出或不可写时静默重建一次；一旦请求字节已发出，后续进程崩溃、协议破损或超时一律立刻返回确定性失败回执，由页面或调用方凭原 `operation_id` 显式决定是否重试，彻底消除崩溃窗口的非幂等双写风险。

## Considered Options

- **让 `dsh-review-dock` 运行时动态导入 `planners-review-core` 的共享接缝内核、仓内不留副本（否决）**：外部用户常先装插件再装 Skill 或出现版本前后差，缺失或滞后的 Core 会让插件冷启动连基础路径围栏都失效，若再写回退实现又退回双份漂移。
- **为本地宿主增加随机持久化 `X-Review-Token` 写入状态文件（否决）**：违背 `SECURITY.md`「不在状态文件或日志保存 token」的约束，且在现代浏览器已由 `Host` + 同源 `Origin` + `Sec-Fetch-Site(same-origin)` + 非简单请求预检完全封死跨站与跨端口请求的场景下，徒增原生 CLI 与测试握手负担。
- **对携带 `operation_id` 的 `worker_stdio` 命令保留崩溃后自动重试一次（否决）**：传输层不解释业务 payload 幂等约定，且不同后端对超时与半提交的处理边界各异，静默重放比显式失败返回风险更高。

## Consequences

- `planners-review-core` 与 `dsh-review-dock` 的 5 套底层原语彻底合一，修改核心路径围栏或注入规则后必须同步更新 Dock 镜像，否则零漂移门禁立即阻断。
- 本地宿主关停链路（CLI `stop` 与测试）须改用 `POST /__review/shutdown` 或经身份核验的进程信号，不再接受 `GET` 关闭。
- `command-transport.md` 消除前后矛盾，明确发送前重建与发送后零自动重放的边界。

# Security Policy

## Supported version

安全修复优先应用于 `main` 分支的最新版本。

## 报告安全问题

请不要先创建公开 Issue。将复现条件、受影响版本、风险和建议修复方式发送至：

- Email：Lawyif@163.com

收到报告后会尽快确认。修复完成或风险得到控制后，再协商是否公开披露。

## 本模组的攻击面

Planners Review Core 会在**没有 DSH 插件**时起一个本地宿主（`scripts/serve-review.mjs`），它同时是页面服务器和文件写入端。它应当：

- 只绑定 `127.0.0.1`，不向公网暴露；
- **全部 6 个状态变更端点统一执行 `POST` + CSRF 守卫**（`/__review/write`、`POST /__review/draft`、`/__review/wake`、`/__review/upload`、`/__review/command`、`/__review/shutdown`；已废除 `GET` 关闭服务，非 `POST` 一律 405）：
  - 校验 `Host` 严格等于当前绑定的 `127.0.0.1:<port>`；
  - 当存在 `Origin` 头时必须严格等于 `http://127.0.0.1:<port>`；
  - 当存在 `Sec-Fetch-Site` 头时仅放行 `same-origin` 或 `none`（显式拒绝 `cross-site` 与跨端口 `same-site`）；
  - 强制非简单请求门禁：JSON 写端点要求 `Content-Type: application/json`，原始二进制上传要求通信桥附带 `X-Review-Bridge: 1`，关停端点拒绝未带 `X-Review-Bridge: 1` 的 CORS 简单表单/纯文本 `POST`；
- **全路径 `realpath` 包含性门禁（`scripts/lib/review-seam-core.mjs`，与 `dsh-review-dock/lib/seam-core.js` 字节一致镜像）**：把 `dir`、`entry`、`feedback`、`draft`、`watch` 与 `wake-log.jsonl` 严格限制在审阅面声明（`review-surface.json`）对应的允许目录范围之内；沿途祖先逐段执行 `lstat` 核验，拒绝指向外部或尚未解析的**悬空/循环目录符号链接**、拒绝覆写现有符号链接/目录/目标根目录本身，阻止 `draft` 与 `feedback` 经符号链接或大小写别名撞车，且所有落盘均使用准入返回的规范真实路径执行原子写入；
- 不在日志、状态文件（`review_host.json` / `review_host.log` / `wake-log.jsonl`）或反馈文件中保存 token、cookie、密码和密钥；
- 只在 `capabilities` 显式声明 `asset-upload` 时才接受上传，并流式限制大小（16 MiB 上限）；
- 审阅结束后停止不再需要的本地服务（`review-host.mjs stop` 发信号前先核验目标 PID 命令行确实属于对应审阅面的 `serve-review.mjs`，防止 PID 复用误杀无关进程；监听租约通过互斥锁序列化，防止心跳覆写 `superseded` 或误删继任者租约）。

`wake` 与 `write` 只落文件、只写本地日志，不发起任何出站网络请求。

如果 fork 改为监听 `0.0.0.0`、加入远程上传或外部数据接口，维护者必须自行补充认证、授权、CSRF、防注入、文件类型和大小限制。

## 敏感资料

不要向公开仓库提交客户 Brief、研究数据、未发布内容、审阅工作目录、环境变量、浏览器状态或内部测试材料。本仓库的审阅产物由 `.gitignore` 覆盖（`review_host.json` / `review_host.log` / `wake-log.jsonl`），请勿强行 `add -f`。

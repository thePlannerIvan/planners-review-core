# <img src="assets/planners-desk.svg" width="32" height="32" alt="" /> Planners Review Core

在原对话说「启动工作台」，由业务 Skill 生成审阅面。Codex 使用内置浏览器，Antigravity 使用会话内启动的本地宿主，DSH 使用独立 Review Dock。详见[桌面操作](SKILL.md)和[接入指南](references/integration-guide.md)。应用内全屏需要宿主支持，普通链接只提供页面访问。


[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-2563eb)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org)
[![Tests](https://github.com/thePlannerIvan/planners-review-core/actions/workflows/validate.yml/badge.svg)](https://github.com/thePlannerIvan/planners-review-core/actions/workflows/validate.yml)

为 Note、Board 和第三方工作台提供通信桥、本地宿主与审阅面校验。DSH 侧栏另装 Review Dock。

> 用 $planners-review-core 校验并打开当前目录的 review-surface.json。

独立 HTML 网页批注由 [Planners Annotate](https://github.com/thePlannerIvan/planners-annotate) 提供。旧批注面请用原件重建，沿用原反馈和草稿路径。普通审阅面无需安装批注组件。

## 清理已完成的反馈快照

在 Core 目录运行 `node scripts/review-host.mjs archive`，预览本机当前用户所有对话中已完成满 30 天的批次及快照字节数。用 `--days N` 调整保留天数，0 包含刚完成的批次。确认后给同一命令加 `--apply`，按执行时的状态重新筛选，永久删除符合条件的快照正文。异常记录见 `skipped`。

清理保留内容摘要、原通知、认领记录、回执和排队日志。同号重交仍会校验内容。失败或未完成的批次、项目文件和草稿保持原样。

## 安装

以下命令安装稳定版。试用独立网页批注请按 [Annotate 安装说明](https://github.com/thePlannerIvan/planners-annotate#安装与使用) 在隔离目录安装配套开发版 Core。

> 请在当前项目用 npx skills add 从 github.com/thePlannerIvan 下的同名仓库安装 planners-review-core，确认助手能读取每个 SKILL.md。

```sh
npx skills add https://github.com/thePlannerIvan/planners-review-core --skill planners-review-core -y
```

从项目目录运行，需要 npx。若助手未识别名称，核对安装位置并新开会话。DeepSeek Harness 用户可在 [Planners Form](https://github.com/thePlannerIvan/planners-form) 勾选本工具。

[Planner’s Desk](https://demyth.info/skills/#planners-review-core) · 阿祖不看 TVC · [demyth.info](https://demyth.info) · [Lawyif@163.com](mailto:Lawyif@163.com)

[技术说明](TECHNICAL.md) · [使用规则](SKILL.md)

## 品牌边界、开源协议与商业合作

- **许可协议**：以 [AGPL-3.0-only](LICENSE) 发布；可商用，修改版或通过网络提供的服务须公开对应源码。
- **署名边界**：承载其他 Skill 审阅面时无需额外为本底座加水印；归属声明见 [NOTICE](NOTICE)，名称使用边界见 [TRADEMARK.md](TRADEMARK.md)，安全说明见 [SECURITY.md](SECURITY.md)。
- **商业合作**：私有化集成、定制工作台或闭源授权，请联系 `Lawyif@163.com` 或访问 [demyth.info](https://demyth.info)，详见 [COMMERCIAL.md](COMMERCIAL.md)。

## 相关项目

[DSH Review Dock](https://github.com/thePlannerIvan/dsh-review-dock) · [Note](https://github.com/thePlannerIvan/planners-note) · [Proposal](https://github.com/thePlannerIvan/planners-proposal) · [Board](https://github.com/thePlannerIvan/planners-board)

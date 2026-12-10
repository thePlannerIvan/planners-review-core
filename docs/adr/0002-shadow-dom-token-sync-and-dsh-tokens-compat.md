---
status: accepted
---

# Shadow DOM 令牌单真源同步与 `dsh-tokens.css` 过渡层正式退役

`assets/annotate/annotate.js` 作为单文件 Shadow DOM 浮层叠在任意外部静态 HTML（包含无宿主离线打开与 DSH 内联）之上，无法继承外部页面作用域里的 CSS 变量；为统一对齐工作台冷峻黑白灰与明暗双宿主语义而不污染原 HTML `<head>`，`planners-review-core` 维护库级自包含 `assets/workbench-tokens.css` 副本，并通过 `scripts/sync-annotate-tokens.mjs` 将 Layer-1 `--wb-*` 明暗与减动效令牌确定性同步入 `annotate.js` 内部 `:host` / `:host-context` 样式块，同时在 `npm test` 中加入零漂移测试守卫。

本 ADR 早期版本曾保留 `assets/dsh-tokens.css`、`scripts/vendor_dsh_tokens.py` 与 `scripts/inline_review_tokens.py` 作为 `planners-board`、`video-craft` 与 `keywords` 的过渡兼容层。经全库核验（2026-12-09），`planners-board` 与 `video-craft` 均已完成令牌迁移且零引用 `dsh-tokens.css`，`inline_review_tokens.py` 全库 0 调用，`keywords` 亦已自带字节级自包含镜像且无需底座提供运行期依赖；继续在底座保留该兼容层反而导致每次升级 DSH 都需人工重跑同步脚本。因此正式整包退役 `planners-review-core` 中的 `dsh-tokens` 过渡兼容层与对应评测脚本，并摘除 `keywords` 指向本底座的可选漂移提示，使 `planners-review-core` 彻底回归纯审阅接缝定位。

## Considered Options

- **继续保留 `dsh-tokens.css` 与 `vendor_dsh_tokens.py` 直到 `keywords` 迁移（否决）**：`keywords` 已自包含镜像且独立可用，继续在审阅底座维护 1,300+ 行兼容代码与人工升级同步负担已无实质收益。
- **仅删除 0 调用的 `inline_review_tokens.py`、留着其余兼容文件（否决）**：治标不治本，DSH 每次大版本更新仍会触发旧令牌同步债。
- **由宿主往外部 HTML `<head>` 强行写入 `workbench-tokens.css`（否决）**：污染独立交付静态页面自身样式，且离线双击打开时失去令牌。

---
status: accepted
---

# Shadow DOM 令牌单真源同步与 `dsh-tokens.css` 过渡兼容层

`assets/annotate/annotate.js` 作为单文件 Shadow DOM 浮层叠在任意外部静态 HTML（包含无宿主离线打开与 DSH 内联）之上，无法继承外部页面作用域里的 CSS 变量；为统一对齐工作台冷峻黑白灰与明暗双宿主语义而不污染原 HTML `<head>`、`planners-review-core` 接入库级自包含 `assets/workbench-tokens.css` 副本，并通过 `scripts/sync-annotate-tokens.mjs` 将 Layer-1 `--wb-*` 明暗与减动效令牌确定性同步入 `annotate.js` 内部 `:host` / `:host-context` 样式块，同时在 `npm test` 中加入零漂移测试守卫。

同步退役库内已无任何活跃下游引用的旧版 `review-ui` 组件与样式资产，但明确保留 `assets/dsh-tokens.css`、`scripts/vendor_dsh_tokens.py` 与 `scripts/inline_review_tokens.py` 作为下游过渡兼容层，直到 `planners-board`、`video-craft` 与 `keywords` 各自完成令牌迁移后再统一退役。

## Considered Options

- **由宿主在注入页面时往外部 HTML `<head>` 强行写入 `workbench-tokens.css`（否决）**：会改变外部静态交付 HTML 的全局 `:root`/`body` 变量与滚动条样式，污染客户交付物本身，且双击打开本地离线 HTML 时会失去样式令牌。
- **手工复制一套 `--wb-*` 色板写死在 `annotate.js` 中（否决）**：上游更新 `workbench-tokens.css` 时会静默漂移，重新引入多套灰阶与双宿主规则分叉。
- **立即删除 `assets/dsh-tokens.css`（否决）**：当前仍有 `planners-board`、`video-craft` 与 `keywords`（含字节镜像守卫）直接依赖，直接删除会导致下游构建与库校验立即失败。

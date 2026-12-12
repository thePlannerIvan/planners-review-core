#!/usr/bin/env node
/**
 * review-surface/2.0.0 的唯一校验器。
 *
 * 用法：node validate-surface.mjs <review-surface.json> [--text]
 * 也可导入：`import { validateSurfaceFile, formatValidationText } from './validate-surface.mjs'`
 *
 * 它挡的是**任何宿主都必须在意的**东西：
 *   · 契约版本不对（不让半新半旧混跑）
 *   · id / wake 形状不对
 *   · project_root / dir / entry 不存在
 *   · **dir 落在 project_root 之外**（宿主 serve 的就是 dir，出了树就是把项目外的文件挂出去）
 *   · feedback / draft / watch 落在允许范围之外（含符号链接逃逸与悬空目录软链）
 *   · 入口里没有 {{REVIEW_BRIDGE}} 注入点（桥由宿主注入，页面不能自带副本）
 * 它**不评价**审什么、怎么审 —— 那是 Skill 的事。
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inside, landingOfSync, pathsCollideSync } from './lib/review-seam-core.mjs';

export const VERSION = 'review-surface/2.0.0';

const isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/**
 * 校验一份 `review-surface.json` 文件（纯函数，不调用 `process.exit`）。
 * 返回与 CLI JSON 输出完全同构的 `{ contract, valid, errors, warnings, checked }`。
 */
export function validateSurfaceFile(file) {
  const surfacePath = resolve(file);
  const errors = [];
  const warnings = [];
  const err = (code, message) => errors.push({ code, message });
  const warn = (code, message) => warnings.push({ code, message });
  const checked = { surface: surfacePath };

  if (!existsSync(surfacePath)) {
    err('surface_missing', `找不到 surface 文件：${surfacePath}`);
    return { contract: VERSION, valid: false, errors, warnings, checked };
  }

  let doc = null;
  try {
    doc = JSON.parse(readFileSync(surfacePath, 'utf8'));
  } catch (error) {
    err('invalid_json', `不是合法 JSON：${error.message}`);
  }

  if (doc !== null) {
    const surfaceDir = dirname(surfacePath);

    // 1) 版本与必需字段
    if (doc.contract_version !== VERSION) {
      err('contract_version', `contract_version 必须是 "${VERSION}"，实际 ${JSON.stringify(doc.contract_version)}`);
    }
    for (const key of ['id', 'title', 'project_root', 'dir', 'entry', 'wake']) {
      if (isBlank(doc[key])) err('required', `缺必需字段 ${key}`);
    }
    if (!isBlank(doc.id) && !/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(doc.id)) {
      err('id_pattern', `id 必须形如 <skill>/<面>（小写字母、数字、连字符），实际 ${JSON.stringify(doc.id)}`);
    }
    if (doc.wake && typeof doc.wake === 'object') {
      if (!['queue', 'steer'].includes(doc.wake.mode)) err('wake_mode', `wake.mode 只能是 queue 或 steer，实际 ${JSON.stringify(doc.wake.mode)}`);
      if (isBlank(doc.wake.text)) err('wake_text', 'wake.text 不能为空（人的决定要靠它回到模型）');
    } else if (!isBlank(doc.wake)) {
      err('wake_shape', 'wake 必须是 { mode, text }');
    }
    if (doc.annotate !== undefined && typeof doc.annotate !== 'boolean') {
      err('annotate_shape', `annotate 只能是 true / false，实际 ${JSON.stringify(doc.annotate)}`);
    }
    const KNOWN_CAPABILITIES = ['asset-upload', 'draft', 'command'];
    if (doc.command_backend !== undefined
        && (typeof doc.command_backend !== 'string' || !/^[a-z0-9-]+\/[0-9]+$/.test(doc.command_backend))) {
      err('command_backend', 'command_backend must match ^[a-z0-9-]+/[0-9]+$ (e.g. planners-board/1)');
    }
    if (Array.isArray(doc.capabilities) && doc.capabilities.includes('command') && doc.command_backend === undefined) {
      warn('command_backend_missing', 'command capability has no command_backend; hosts will not advertise it');
    }
    if (Array.isArray(doc.capabilities) && doc.capabilities.length) {
      const unknown = doc.capabilities.filter((c) => !KNOWN_CAPABILITIES.includes(c));
      if (unknown.length) {
        warn('capabilities_unknown', `capabilities 里有未定义的值 ${JSON.stringify(unknown)}；宿主会忽略（前向兼容），但页面不要依赖它`);
      }
    }

    // 2) 路径与包含性（只在必需字段齐了才查，避免刷噪音）
    if (!isBlank(doc.project_root) && !isBlank(doc.dir) && !isBlank(doc.entry)) {
      const projectRoot = resolve(surfaceDir, doc.project_root);
      const dirAbs = resolve(surfaceDir, doc.dir);
      checked.project_root = projectRoot;
      checked.dir = dirAbs;

      const rootReal = existsSync(projectRoot) ? realpathSync(projectRoot) : null;
      if (rootReal === null || !statSync(projectRoot).isDirectory()) {
        err('project_root_missing', `project_root 不存在或不是目录：${projectRoot}`);
      }
      const dirIsDir = existsSync(dirAbs) && statSync(dirAbs).isDirectory();
      if (!dirIsDir) {
        err('dir_missing', `dir 不存在或不是目录：${dirAbs}`);
      } else if (rootReal !== null) {
        const dirReal = realpathSync(dirAbs);
        if (!inside(rootReal, dirReal)) {
          err('dir_outside_project', `dir 的 realpath 落在 project_root 之外：${dirReal} 不在 ${rootReal} 内`);
        }
      }

      if (existsSync(dirAbs)) {
        const entryAbs = join(dirAbs, doc.entry);
        checked.entry = entryAbs;
        if (!existsSync(entryAbs) || !statSync(entryAbs).isFile()) {
          err('entry_missing', `entry 不存在：${entryAbs}`);
        } else {
          const dirReal = realpathSync(dirAbs);
          if (!inside(dirReal, realpathSync(entryAbs))) err('entry_outside_dir', `entry 的 realpath 落在 dir 之外：${entryAbs}`);

          // 桥由宿主注入：入口里必须有注入点。
          const entryHtml = readFileSync(entryAbs, 'utf8');
          const MARK = '{{REVIEW_BRIDGE}}';
          const occurrences = entryHtml.split(MARK).length - 1;
          if (occurrences === 0) {
            warn('bridge_placeholder_absent',
              'entry HTML 里没有 {{REVIEW_BRIDGE}}：新宿主会补到 </body> 前，老宿主会拒绝服务。'
              + '想跨宿主稳定，就留一行裸的注入点。');
          } else if (occurrences > 1) {
            err('bridge_placeholder_multiple', `{{REVIEW_BRIDGE}} 出现了 ${occurrences} 次 —— 只能有一个（多了会把桥注入两遍）`);
          } else if (!entryHtml.split('\n').some((line) => line.trim() === MARK)) {
            const where = (entryHtml.split('\n').find((line) => line.includes(MARK)) ?? '').trim().slice(0, 80);
            err('bridge_placeholder_not_bare',
              `{{REVIEW_BRIDGE}} 必须裸着独占一行（现在长这样：${where}）。宿主会把这个标记原地换成整段标签，`
              + '放进 src="" 里或 <script> 里都会把标签撑破。正确写法就是单独一行：{{REVIEW_BRIDGE}}');
          }

          // 2a) 批注层：`annotate: true` 时宿主内联 assets/annotate/annotate.js。
          if (doc.annotate === true) {
            const ANNOTATE_MARK = '{{REVIEW_ANNOTATE}}';
            const annotateHits = entryHtml.split(ANNOTATE_MARK).length - 1;
            if (annotateHits > 1) {
              err('annotate_placeholder_multiple', `{{REVIEW_ANNOTATE}} 出现了 ${annotateHits} 次 —— 只能有一个`);
            } else if (annotateHits === 1 && !entryHtml.split('\n').some((line) => line.trim() === ANNOTATE_MARK)) {
              err('annotate_placeholder_not_bare',
                '{{REVIEW_ANNOTATE}} 必须裸着独占一行 —— 宿主原地换成整段 <script>，放进标签里会把它撑破');
            }
          } else if (entryHtml.includes('{{REVIEW_ANNOTATE}}')) {
            warn('annotate_placeholder_without_flag',
              'entry 里有 {{REVIEW_ANNOTATE}} 但 surface 没写 "annotate": true —— 宿主不会注入批注层，标记会原样留在页面上');
          }
        }
      }

      // 2b) watch：相对 surface 文件，路径与 realpath 均不能出 dir
      if (Array.isArray(doc.watch)) {
        for (const rel of doc.watch) {
          if (typeof rel !== 'string' || rel.trim() === '') { err('watch_shape', 'watch 只能是非空字符串数组'); continue; }
          const target = resolve(surfaceDir, rel);
          if (!inside(dirAbs, target)) {
            err('watch_outside_dir', `watch 项解析后落在 dir 之外：${rel} → ${target}`);
            continue;
          }
          if (dirIsDir) {
            const landed = landingOfSync(dirAbs, target);
            if (!landed.ok && (landed.reason === 'escape' || landed.reason === 'symlink')) {
              err('watch_outside_dir', `watch 项的 realpath 落在 dir 之外：${rel} → ${target}`);
            }
          }
        }
      }

      // 3) 反馈文件：可以还不存在，但其规范落点必须在 project_root 内（含悬空目录软链校验）
      const feedbackAbs = !isBlank(doc.feedback) ? resolve(surfaceDir, doc.feedback) : null;
      if (feedbackAbs !== null) {
        checked.feedback = feedbackAbs;
        if (rootReal !== null) {
          const feedbackLanded = landingOfSync(projectRoot, feedbackAbs);
          if (!feedbackLanded.ok) {
            err('feedback_outside_project', `feedback 的位置落在 project_root 之外：${feedbackAbs}`);
          }
        }
      }

      // 3b) 草稿文件：同一条约束，且不得与 feedback 落到同一文件
      if (!isBlank(doc.draft)) {
        const draftAbs = resolve(surfaceDir, doc.draft);
        checked.draft = draftAbs;
        if (rootReal !== null) {
          const draftLanded = landingOfSync(projectRoot, draftAbs);
          if (!draftLanded.ok) {
            err('draft_outside_project', `draft 的位置落在 project_root 之外：${draftAbs}`);
          }
        }
        if (feedbackAbs !== null && pathsCollideSync(rootReal !== null ? projectRoot : null, draftAbs, feedbackAbs)) {
          err('draft_same_as_feedback', 'draft 和 feedback 是同一个文件：草稿会顶掉决定，模型会把没提交的东西当收件');
        }
      }
    }
  }

  return { contract: VERSION, valid: errors.length === 0, errors, warnings, checked };
}

export function formatValidationText(report) {
  const lines = [];
  for (const w of report.warnings) lines.push(`WARN  [${w.code}] ${w.message}`);
  for (const e of report.errors) lines.push(`ERROR [${e.code}] ${e.message}`);
  lines.push(report.valid
    ? `\n合规：${report.warnings.length} 个警告`
    : `\n不合规：${report.errors.length} 个错误、${report.warnings.length} 个警告`);
  return lines.join('\n');
}

const invokedDirectly = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  const args = process.argv.slice(2);
  const text = args.includes('--text');
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('用法：node validate-surface.mjs <review-surface.json> [--text]');
    process.exit(2);
  }
  const surfacePath = resolve(file);
  if (!existsSync(surfacePath)) {
    console.error(`找不到 surface 文件：${surfacePath}`);
    process.exit(2);
  }
  const report = validateSurfaceFile(surfacePath);
  if (text) {
    console.log(formatValidationText(report));
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
  process.exit(report.valid ? 0 : 1);
}

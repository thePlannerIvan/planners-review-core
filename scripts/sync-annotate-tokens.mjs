#!/usr/bin/env node
/**
 * Sync Layer-1 `--wb-*` tokens from `assets/workbench-tokens.css` into
 * `assets/annotate/annotate.js` Shadow DOM styles (single source of truth).
 *
 * Usage:
 *   node scripts/sync-annotate-tokens.mjs [--check | --sync] [--json]
 */
import { existsSync, readdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const TOKENS_PATH = join(ROOT, 'assets', 'workbench-tokens.css');
const ANNOTATE_PATH = join(ROOT, 'assets', 'annotate', 'annotate.js');
const BEGIN_MARKER = '    /* === WB_TOKENS_BEGIN === */';
const END_MARKER = '    /* === WB_TOKENS_END === */';

function printHelp() {
  process.stdout.write([
    'Usage: node scripts/sync-annotate-tokens.mjs [--check | --sync] [--json]',
    '',
    'Sync or verify `--wb-*` foundation tokens from assets/workbench-tokens.css',
    'into the Shadow DOM stylesheet markers inside assets/annotate/annotate.js.',
  ].join('\n') + '\n');
}

function extractCssVars(blockText) {
  const vars = [];
  const re = /^\s*(--wb-[a-z0-9-]+)\s*:\s*([^;]+);/gm;
  let match;
  while ((match = re.exec(blockText)) !== null) {
    vars.push(`${match[1]}: ${match[2].replace(/\s+/g, ' ').trim()};`);
  }
  return vars;
}

function sliceSection(css, startToken, endToken) {
  const start = css.indexOf(startToken);
  if (start < 0) throw new Error(`Missing CSS section start: ${startToken}`);
  const end = endToken ? css.indexOf(endToken, start) : css.length;
  if (end < 0) throw new Error(`Missing CSS section end: ${endToken}`);
  return css.slice(start, end);
}

function jsStringLine(text) {
  return `    '${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}',`;
}

export function buildTokenLines(tokensCss) {
  const lightSection = sliceSection(tokensCss, ':root,\nbody {', 'body[data-ds-dark-theme] {');
  const darkHostSection = sliceSection(tokensCss, 'body[data-ds-dark-theme] {', '@media (prefers-color-scheme: dark)');
  const darkMediaSection = sliceSection(tokensCss, '@media (prefers-color-scheme: dark) {', '* {\n  box-sizing: border-box;');

  const lightVars = extractCssVars(lightSection);
  const darkHostVars = extractCssVars(darkHostSection);
  const darkMediaVars = extractCssVars(darkMediaSection);

  if (lightVars.length === 0 || darkHostVars.length === 0 || darkMediaVars.length === 0) {
    throw new Error('Failed to parse --wb-* declarations from assets/workbench-tokens.css');
  }

  const lines = [
    BEGIN_MARKER,
    jsStringLine(':host{'),
    jsStringLine('  color-scheme: light;'),
    ...lightVars.map((decl) => jsStringLine(`  ${decl}`)),
    jsStringLine('}'),
    jsStringLine(':host-context(body[data-ds-dark-theme]){'),
    jsStringLine('  color-scheme: dark;'),
    ...darkHostVars.map((decl) => jsStringLine(`  ${decl}`)),
    jsStringLine('}'),
    jsStringLine('@media (prefers-color-scheme: dark){'),
    jsStringLine('  :host-context(body:not([data-ds-light-theme])){'),
    jsStringLine('    color-scheme: dark;'),
    ...darkMediaVars.map((decl) => jsStringLine(`    ${decl}`)),
    jsStringLine('  }'),
    jsStringLine('}'),
    jsStringLine('@media (prefers-reduced-motion: reduce){'),
    jsStringLine('  :host{--wb-dur-fast:1ms;--wb-dur-base:1ms;--wb-dur-slow:1ms;--wb-press-scale:1;}'),
    jsStringLine('  *,*::before,*::after{animation-duration:0.01ms !important;animation-iteration-count:1 !important;transition-duration:0.01ms !important;}'),
    jsStringLine('}'),
    END_MARKER,
  ];
  return lines.join('\n');
}

export function pruneOrphanBytecode(dir = join(ROOT, 'scripts')) {
  const pycacheDir = join(resolve(dir), '__pycache__');
  if (!existsSync(pycacheDir)) return [];
  const removed = [];
  for (const name of readdirSync(pycacheDir)) {
    if (!name.endsWith('.pyc')) continue;
    const stem = name.split('.')[0];
    if (!stem || existsSync(join(resolve(dir), `${stem}.py`))) continue;
    const target = join(pycacheDir, name);
    try {
      unlinkSync(target);
      removed.push(target);
    } catch { /* ignore concurrent removal */ }
  }
  try {
    if (readdirSync(pycacheDir).length === 0) rmdirSync(pycacheDir);
  } catch { /* ignore non-empty or already removed */ }
  return removed;
}

export function syncAnnotateTokens({ sync = false } = {}) {
  if (sync) {
    pruneOrphanBytecode(join(ROOT, 'scripts'));
  }
  const tokensCss = readFileSync(TOKENS_PATH, 'utf8');
  const annotateSrc = readFileSync(ANNOTATE_PATH, 'utf8');
  const beginIdx = annotateSrc.indexOf(BEGIN_MARKER);
  const endIdx = annotateSrc.indexOf(END_MARKER);
  if (beginIdx < 0 || endIdx < 0 || endIdx < beginIdx) {
    throw new Error('Missing WB_TOKENS_BEGIN / WB_TOKENS_END markers in assets/annotate/annotate.js');
  }
  const generated = buildTokenLines(tokensCss);
  const current = annotateSrc.slice(beginIdx, endIdx + END_MARKER.length);
  const inSync = current === generated;
  if (!inSync && sync) {
    const next = annotateSrc.slice(0, beginIdx) + generated + annotateSrc.slice(endIdx + END_MARKER.length);
    writeFileSync(ANNOTATE_PATH, next, 'utf8');
  }
  return {
    ok: sync || inSync,
    mode: sync ? 'sync' : 'check',
    drifted: !inSync,
  };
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
  const args = new Set(process.argv.slice(2));
  if (args.has('--help') || args.has('-h')) {
    printHelp();
    process.exit(0);
  }
  const sync = args.has('--sync');
  const asJson = args.has('--json');
  const result = syncAnnotateTokens({ sync });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    process.stdout.write(`OK: annotate.js tokens ${result.drifted ? 'synced' : 'in sync'} with assets/workbench-tokens.css\n`);
  } else {
    process.stderr.write('DRIFT: annotate.js Shadow DOM tokens differ from assets/workbench-tokens.css. Run: node scripts/sync-annotate-tokens.mjs --sync\n');
  }
  process.exit(result.ok ? 0 : 1);
}

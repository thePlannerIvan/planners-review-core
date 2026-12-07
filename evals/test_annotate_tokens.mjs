import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SYNC_SCRIPT = join(ROOT, 'scripts', 'sync-annotate-tokens.mjs');
const ANNOTATE_JS = join(ROOT, 'assets', 'annotate', 'annotate.js');

test('annotate.js Shadow DOM tokens stay byte-identical to assets/workbench-tokens.css', () => {
  const res = spawnSync(process.execPath, [SYNC_SCRIPT, '--check'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);
});

test('annotate.js follows DESIGN.md chrome, zero border-left strip, zero window.confirm, zero offline copy export, and zero placeholder leaks', () => {
  const src = readFileSync(ANNOTATE_JS, 'utf8');
  for (const forbidden of ['#2563eb', '#3b82f6', '--dsw-static-blue', 'border-left:', 'window.confirm', 'export-sheet', '离线批注导出', '复制内容发回对话']) {
    assert.equal(src.includes(forbidden), false, `annotate.js must not contain ${forbidden}`);
  }
  assert.equal(src.includes('{{REVIEW_ANNOTATE}}'), false, 'annotate.js must not embed literal {{REVIEW_ANNOTATE}}');
  assert.equal(src.includes('{{REVIEW_BRIDGE}}'), false, 'annotate.js must not embed literal {{REVIEW_BRIDGE}}');
  assert.equal(src.includes('isComposing'), true, 'annotate.js must guard Chinese IME composition in key handlers');
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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

test('retired dsh-tokens compat layer files stay removed and unreferenced by active docs/contracts', () => {
  const retiredPaths = [
    'assets/dsh-tokens.css',
    'assets/dsh-tokens.LICENSE.txt',
    'scripts/vendor_dsh_tokens.py',
    'scripts/inline_review_tokens.py',
    'evals/test_vendor_dsh_tokens.py',
  ];
  for (const rel of retiredPaths) {
    assert.equal(existsSync(join(ROOT, rel)), false, `retired compat file must not exist: ${rel}`);
  }

  const activeDocs = [
    'README.md',
    'SKILL.md',
    'SECURITY.md',
    'contracts/review-surface.schema.json',
    'references/architecture.md',
    'references/command-transport.md',
    'references/integration-guide.md',
    'references/annotate.md',
    'references/design-and-porting-rules.md',
  ];
  for (const rel of activeDocs) {
    const content = readFileSync(join(ROOT, rel), 'utf8');
    for (const token of ['dsh-tokens.css', 'dsh-tokens.LICENSE.txt', 'vendor_dsh_tokens.py', 'inline_review_tokens.py']) {
      assert.equal(content.includes(token), false, `${rel} must not reference retired ${token}`);
    }
  }
});

test('schema and core reference docs stay reconciled with hardened runtime contracts', () => {
  const schema = JSON.parse(readFileSync(join(ROOT, 'contracts', 'review-surface.schema.json'), 'utf8'));
  const idDesc = schema.properties.id.description;
  assert.equal(idDesc.includes('作为 tab 与路由的键'), false, 'schema id description must not claim id is tab/route key');
  assert.equal(idDesc.includes('同一个 id 再打开'), false, 'schema id description must not claim same id refreshes tab');
  assert.match(idDesc, /review-surface\.json/, 'schema id description must document canonical surface path keying');

  const arch = readFileSync(join(ROOT, 'references', 'architecture.md'), 'utf8');
  assert.equal(arch.includes('无 `allow-same-origin`'), false, 'architecture.md must not claim opaque iframe without allow-same-origin');
  assert.equal(arch.includes('经宿主 SSE'), false, 'architecture.md must not claim SSE push');
  assert.match(arch, /review-seam-core\.mjs/, 'architecture.md must document review-seam-core.mjs');
  assert.match(arch, /allow-same-origin/, 'architecture.md must document allow-same-origin');
  assert.match(arch, /\/api\/review\.current/, 'architecture.md must document review.current polling');

  const transport = readFileSync(join(ROOT, 'references', 'command-transport.md'), 'utf8');
  assert.equal(
    transport.includes('auto-respawn and retry once if a reused'),
    false,
    'command-transport.md must not claim automatic post-write retry/replay',
  );
  assert.match(transport, /stdin/, 'command-transport.md must state the pre-write vs post-write stdin boundary');

  const security = readFileSync(join(ROOT, 'SECURITY.md'), 'utf8');
  assert.match(security, /Sec-Fetch-Site/, 'SECURITY.md must document Sec-Fetch-Site CSRF fence');
  assert.match(security, /Host/, 'SECURITY.md must document Host header validation');
  assert.match(security, /Origin/, 'SECURITY.md must document Origin validation');
  assert.match(security, /POST/, 'SECURITY.md must document unified POST enforcement');
  assert.match(security, /悬空/, 'SECURITY.md must document dangling directory symlink rejection');

  const integration = readFileSync(join(ROOT, 'references', 'integration-guide.md'), 'utf8');
  assert.equal(
    integration.includes('同一 `id` 再次调用'),
    false,
    'integration-guide.md must not claim same id keys tabs',
  );
});

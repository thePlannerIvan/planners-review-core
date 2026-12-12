import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SYNC_SCRIPT = join(ROOT, 'scripts', 'sync-annotate-tokens.mjs');
const ANNOTATE_JS = join(ROOT, 'assets', 'annotate', 'annotate.js');

test('annotate.js Shadow DOM tokens stay byte-identical to assets/workbench-tokens.css (including via symlinked CLI path)', (t) => {
  const res = spawnSync(process.execPath, [SYNC_SCRIPT, '--check'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.match(res.stdout, /OK:/, 'direct --check must print non-empty OK status');

  // Symlinked runtime invocation (e.g. ~/.gemini/config/skills/... -> 02-skills-library/...)
  const symDir = mkdtempSync(join(tmpdir(), 'sync-tokens-symlink-'));
  t.after(() => rmSync(symDir, { recursive: true, force: true }));
  const linkedScript = join(symDir, 'sync-annotate-tokens.mjs');
  symlinkSync(SYNC_SCRIPT, linkedScript);

  const symCheck = spawnSync(process.execPath, [linkedScript, '--check'], { encoding: 'utf8' });
  assert.equal(symCheck.status, 0, symCheck.stderr + symCheck.stdout);
  assert.match(symCheck.stdout, /OK:/, 'symlinked --check must actually execute and emit non-empty status');

  const symJson = spawnSync(process.execPath, [linkedScript, '--check', '--json'], { encoding: 'utf8' });
  assert.equal(symJson.status, 0, symJson.stderr + symJson.stdout);
  assert.equal(symJson.stdout.trim().length > 0, true, 'symlinked --check --json must emit JSON');
  const parsed = JSON.parse(symJson.stdout);
  assert.deepEqual(parsed, { ok: true, mode: 'check', drifted: false });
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

  // Verify no orphan .pyc bytecode remains in scripts/__pycache__ from deleted Python scripts
  const scriptsDir = join(ROOT, 'scripts');
  const scriptsPycache = join(scriptsDir, '__pycache__');
  if (existsSync(scriptsPycache)) {
    for (const name of readdirSync(scriptsPycache)) {
      if (!name.endsWith('.pyc')) continue;
      const stem = name.split('.')[0];
      assert.equal(
        existsSync(join(scriptsDir, `${stem}.py`)),
        true,
        `orphan bytecode from deleted script must not remain: scripts/__pycache__/${name}`,
      );
    }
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

test('pruneOrphanBytecode removes orphan .pyc files of deleted scripts while keeping live module bytecode', async (t) => {
  const { pruneOrphanBytecode } = await import('../scripts/sync-annotate-tokens.mjs');
  assert.equal(typeof pruneOrphanBytecode, 'function');

  const sandbox = mkdtempSync(join(tmpdir(), 'orphan-pyc-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const dirA = join(sandbox, 'only-orphans');
  mkdirSync(join(dirA, '__pycache__'), { recursive: true });
  writeFileSync(join(dirA, '__pycache__', 'vendor_dsh_tokens.cpython-312.pyc'), 'dead');
  writeFileSync(join(dirA, '__pycache__', 'inline_review_tokens.cpython-314.pyc'), 'dead');
  const removedA = pruneOrphanBytecode(dirA);
  assert.equal(removedA.length, 2);
  assert.equal(existsSync(join(dirA, '__pycache__')), false, 'empty __pycache__ must be removed');

  const dirB = join(sandbox, 'mixed');
  mkdirSync(join(dirB, '__pycache__'), { recursive: true });
  writeFileSync(join(dirB, 'review_host.py'), '# live\n');
  writeFileSync(join(dirB, '__pycache__', 'review_host.cpython-312.pyc'), 'live');
  writeFileSync(join(dirB, '__pycache__', 'vendor_dsh_tokens.cpython-312.pyc'), 'dead');
  const removedB = pruneOrphanBytecode(dirB);
  assert.equal(removedB.length, 1);
  assert.equal(existsSync(join(dirB, '__pycache__', 'review_host.cpython-312.pyc')), true);
  assert.equal(existsSync(join(dirB, '__pycache__', 'vendor_dsh_tokens.cpython-312.pyc')), false);
});

test('canonical terminology guard: runtime messages, contracts, scripts, assets, and docs avoid forbidden GLOSSARY terms', async () => {
  const { admitWriteSync } = await import('../scripts/lib/review-seam-core.mjs');
  const refusal = admitWriteSync(tmpdir(), '../escape-target.json', 'feedback');
  assert.equal(refusal.ok, false);
  assert.equal(refusal.error.includes('围栏'), false, `refusal message must not use forbidden term: ${refusal.error}`);
  assert.match(refusal.error, /越出允许范围/);

  const forbiddenPattern = /审阅页|修订页|围栏|护栏|闸门|防线|功能开关|Storyline 工作台|核查工作台|ppt-hell|planners-source-index|HyperFrames|review\s+pages?/i;
  const selfPath = fileURLToPath(import.meta.url);
  const violations = [];

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '__pycache__') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (full === selfPath) continue;
      if (!/\.(mjs|js|py|md|json|css|html|txt|ya?ml)$/i.test(entry.name) && entry.name !== 'NOTICE') continue;
      let text = readFileSync(full, 'utf8');
      if (entry.name === 'GLOSSARY.md') {
        text = text
          .split('\n')
          .filter((line) => !line.trimStart().startsWith('_Avoid_:'))
          .join('\n');
      }
      const match = text.match(forbiddenPattern);
      if (match) {
        violations.push(`${full.slice(ROOT.length + 1)}: matched "${match[0]}"`);
      }
    }
  }

  walk(ROOT);
  assert.deepEqual(violations, [], `Forbidden GLOSSARY _Avoid_ terms found:\n${violations.join('\n')}`);
});

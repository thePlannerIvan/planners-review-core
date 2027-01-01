import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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

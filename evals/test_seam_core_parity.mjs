import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = resolve(HERE, '..');
const CORE_SEAM_FILE = join(CORE_ROOT, 'scripts', 'lib', 'review-seam-core.mjs');

function sha256File(filePath) {
  const bytes = readFileSync(filePath);
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function firstDiffLine(bufA, bufB) {
  const linesA = bufA.toString('utf8').split('\n');
  const linesB = bufB.toString('utf8').split('\n');
  const limit = Math.max(linesA.length, linesB.length);
  for (let i = 0; i < limit; i += 1) {
    if (linesA[i] !== linesB[i]) return i + 1;
  }
  return 0;
}

function assertByteIdentical(fileA, fileB) {
  assert.equal(existsSync(fileA), true, `missing canonical seam core: ${fileA}`);
  assert.equal(existsSync(fileB), true, `missing vendored mirror: ${fileB}`);
  const a = sha256File(fileA);
  const b = sha256File(fileB);
  if (a.sha256 !== b.sha256 || !a.bytes.equals(b.bytes)) {
    const line = firstDiffLine(a.bytes, b.bytes);
    assert.fail([
      'Shared seam-core zero-drift guard FAILED (byte mismatch):',
      `  core:   ${fileA} (${a.bytes.length} B, sha256=${a.sha256})`,
      `  mirror: ${fileB} (${b.bytes.length} B, sha256=${b.sha256})`,
      `  first differing line: ${line}`,
      'Sync scripts/lib/review-seam-core.mjs -> dsh-review-dock/lib/seam-core.js byte-identically.',
    ].join('\n'));
  }
  return a.sha256;
}

function resolveSiblingDockDir() {
  const envDir = process.env.DSH_REVIEW_DOCK_DIR;
  if (typeof envDir === 'string' && envDir.trim() !== '') {
    return { dir: resolve(envDir.trim()), explicit: true };
  }
  const candidates = [
    resolve(CORE_ROOT, '../../../dsh-review-dock'),
    resolve(CORE_ROOT, '../../../01-projects/dsh-review-dock'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'lib', 'index.js'))) {
      return { dir, explicit: false };
    }
  }
  return { dir: null, explicit: false };
}

test('canonical review-seam-core.mjs has zero external or relative imports', () => {
  const src = readFileSync(CORE_SEAM_FILE, 'utf8');
  const specifiers = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.ok(specifiers.length > 0, 'expected node:* imports');
  for (const spec of specifiers) {
    assert.ok(spec.startsWith('node:'), `review-seam-core.mjs must only import node:* built-ins, found: ${spec}`);
  }
});

test('zero-drift comparator fails hard on any 1-byte mutation', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'seam-drift-check-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const mutated = join(tmp, 'mutated.js');
  const orig = readFileSync(CORE_SEAM_FILE);
  const copy = Buffer.from(orig);
  copy[copy.length - 1] = copy[copy.length - 1] === 0x0a ? 0x20 : 0x0a;
  writeFileSync(mutated, copy);
  assert.throws(() => assertByteIdentical(CORE_SEAM_FILE, mutated), /zero-drift guard FAILED/);
});

const sibling = resolveSiblingDockDir();

test(
  'zero-drift SHA-256 guard: planners-review-core/scripts/lib/review-seam-core.mjs === dsh-review-dock/lib/seam-core.js',
  { skip: sibling.dir === null && 'standalone offline mode: no sibling dsh-review-dock checkout found' },
  () => {
    const mirrorPath = join(sibling.dir, 'lib', 'seam-core.js');
    const digest = assertByteIdentical(CORE_SEAM_FILE, mirrorPath);
    assert.match(digest, /^[0-9a-f]{64}$/);
  },
);

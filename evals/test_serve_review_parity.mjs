import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const CORE = fileURLToPath(new URL('../', import.meta.url));
const HOST = join(CORE, 'scripts', 'serve-review.mjs');

async function startHost(t, surfacePath) {
  const child = spawn(process.execPath, [HOST, surfacePath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    await exited.catch(() => {});
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`host startup timeout: ${stdout}\n${stderr}`)), 10000);
    child.on('exit', (code) => { clearTimeout(timer); fail(new Error(`host exited ${code}: ${stdout}\n${stderr}`)); });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const m = /\{[\s\S]*"url"\s*:\s*"[^"]+"[\s\S]*\}/.exec(stdout);
      if (m) {
        try {
          const info = JSON.parse(m[0]);
          clearTimeout(timer);
          done({ info, base: info.url.replace(/\/[^/]+$/, '') });
        } catch { /* wait for complete JSON */ }
      }
    });
  });
}

function makeHostFixture(t, override = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'serve-parity-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const projectRoot = join(base, 'project');
  const reviewDir = join(projectRoot, 'review');
  const outsideDir = join(base, 'outside');
  mkdirSync(reviewDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(reviewDir, 'index.html'), '<!doctype html><html><body>hi\n{{REVIEW_BRIDGE}}\n</body></html>\n', 'utf8');
  const surfacePath = join(reviewDir, 'review-surface.json');
  const doc = {
    contract_version: 'review-surface/2.0.0',
    id: 'parity/host',
    title: 'Host Parity',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'out/feedback.json',
    draft: 'out/draft.json',
    capabilities: ['asset-upload', 'draft'],
    wake: { mode: 'steer', text: '{unit} ready.' },
    ...override,
  };
  writeFileSync(surfacePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  return { base, projectRoot, reviewDir, outsideDir, surfacePath, doc };
}

test('serve-review enforces runtime realpath containment on write, draft, and upload including symlink parents and dangling symlinks', async (t) => {
  const f = makeHostFixture(t, {
    feedback: 'sub/fb/feedback.json',
    draft: 'sub/dr/draft.json',
  });
  const { base } = await startHost(t, f.surfacePath);
  mkdirSync(join(f.reviewDir, 'sub'), { recursive: true });
  mkdirSync(join(f.reviewDir, 'uploads'), { recursive: true });

  // Plant symlink parent directories AFTER startup (TOCTOU defense)
  symlinkSync(f.outsideDir, join(f.reviewDir, 'sub', 'fb'));
  symlinkSync(f.outsideDir, join(f.reviewDir, 'sub', 'dr'));
  symlinkSync(f.outsideDir, join(f.reviewDir, 'uploads', 'escape'));

  const writeRes = await fetch(`${base}/__review/write`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'escape' }),
  });
  assert.equal(writeRes.status, 403);
  assert.equal(existsSync(join(f.outsideDir, 'feedback.json')), false);

  const draftRes = await fetch(`${base}/__review/draft`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'escape-draft' }),
  });
  assert.equal(draftRes.status, 403);
  assert.equal(existsSync(join(f.outsideDir, 'draft.json')), false);

  const draftReadRes = await fetch(`${base}/__review/draft`);
  assert.equal(draftReadRes.status, 403);

  const upParentEscape = await fetch(`${base}/__review/upload?rel=uploads/escape/new.png`, {
    method: 'POST', headers: { 'X-Review-Bridge': '1' }, body: Buffer.from([1, 2, 3]),
  });
  assert.equal(upParentEscape.status, 403);
  assert.equal(existsSync(join(f.outsideDir, 'new.png')), false);

  // Dangling symlink file target for upload
  symlinkSync(join(f.outsideDir, 'dangling-target.png'), join(f.reviewDir, 'uploads', 'dangling.png'));
  const upDangling = await fetch(`${base}/__review/upload?rel=uploads/dangling.png`, {
    method: 'POST', headers: { 'X-Review-Bridge': '1' }, body: Buffer.from([1, 2, 3]),
  });
  assert.equal(upDangling.status, 403);
  assert.equal(existsSync(join(f.outsideDir, 'dangling-target.png')), false);

  // Dangling directory symlink ancestor for upload (points to nonexistent outside subdir)
  symlinkSync(join(f.outsideDir, 'future-outside-dir'), join(f.reviewDir, 'uploads', 'dangling-dir'));
  const upDanglingDir = await fetch(`${base}/__review/upload?rel=uploads/dangling-dir/deep/escape.png`, {
    method: 'POST', headers: { 'X-Review-Bridge': '1' }, body: Buffer.from([1, 2, 3]),
  });
  assert.equal(upDanglingDir.status, 403);
  assert.equal(existsSync(join(f.outsideDir, 'future-outside-dir')), false);
});

test('serve-review rejects dangling directory symlink ancestors on write and draft endpoints', async (t) => {
  const f = makeHostFixture(t, {
    feedback: 'sub/dangling-fb/nested/feedback.json',
    draft: 'sub/dangling-dr/nested/draft.json',
  });
  const { base } = await startHost(t, f.surfacePath);
  mkdirSync(join(f.reviewDir, 'sub'), { recursive: true });
  symlinkSync(join(f.outsideDir, 'future-fb'), join(f.reviewDir, 'sub', 'dangling-fb'));
  symlinkSync(join(f.outsideDir, 'future-dr'), join(f.reviewDir, 'sub', 'dangling-dr'));

  const writeRes = await fetch(`${base}/__review/write`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'dangling-dir-escape' }),
  });
  assert.equal(writeRes.status, 403);
  assert.equal(existsSync(join(f.outsideDir, 'future-fb')), false);

  const draftRes = await fetch(`${base}/__review/draft`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'dangling-dir-escape-draft' }),
  });
  assert.equal(draftRes.status, 403);
  assert.equal(existsSync(join(f.outsideDir, 'future-dr')), false);

  const draftReadRes = await fetch(`${base}/__review/draft`);
  assert.equal(draftReadRes.status, 403);
});

test('serve-review rejects draft === feedback at runtime via symlinked directory alias', async (t) => {
  const f = makeHostFixture(t, {
    feedback: 'out/shared.json',
    draft: 'alias/shared.json',
  });
  const { base } = await startHost(t, f.surfacePath);
  mkdirSync(join(f.reviewDir, 'out'), { recursive: true });
  symlinkSync(join(f.reviewDir, 'out'), join(f.reviewDir, 'alias'));

  const fb = { decision: 'approved' };
  const wRes = await fetch(`${base}/__review/write`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fb),
  });
  assert.equal(wRes.status, 200);

  const dRes = await fetch(`${base}/__review/draft`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ draft: 'overwrite' }),
  });
  assert.equal(dRes.status, 409);
  assert.deepEqual(JSON.parse(readFileSync(join(f.reviewDir, 'out', 'shared.json'), 'utf8')), fb);
});

test('serve-review enforces asset-upload capability and 16 MiB streaming cap, and writes atomically', async (t) => {
  // Without asset-upload capability -> 403
  const noCap = makeHostFixture(t, { capabilities: ['draft'] });
  const h1 = await startHost(t, noCap.surfacePath);
  const blockedUp = await fetch(`${h1.base}/__review/upload?rel=shots/no.png`, {
    method: 'POST', headers: { 'X-Review-Bridge': '1' }, body: Buffer.from([1, 2, 3]),
  });
  assert.equal(blockedUp.status, 403);
  assert.equal(existsSync(join(noCap.reviewDir, 'shots', 'no.png')), false);

  // With asset-upload capability -> allows 1 MiB, rejects >16 MiB (both Content-Length & chunked stream)
  const withCap = makeHostFixture(t, { capabilities: ['asset-upload', 'draft'] });
  const h2 = await startHost(t, withCap.surfacePath);

  const okPayload = Buffer.alloc(1024 * 1024, 0x41);
  const okUp = await fetch(`${h2.base}/__review/upload?rel=shots/ok.bin`, {
    method: 'POST', headers: { 'X-Review-Bridge': '1' }, body: okPayload,
  });
  assert.equal(okUp.status, 200);
  const okJson = await okUp.json();
  assert.equal(okJson.ok, true);
  assert.equal(okJson.bytes, okPayload.length);
  assert.equal(okJson.sha256, createHash('sha256').update(okPayload).digest('hex'));

  // >16 MiB with Content-Length
  const tooBig = Buffer.alloc(16 * 1024 * 1024 + 1, 0x42);
  const bigRes = await fetch(`${h2.base}/__review/upload?rel=shots/too-big.bin`, {
    method: 'POST', headers: { 'X-Review-Bridge': '1' }, body: tooBig,
  });
  assert.equal(bigRes.status, 413);
  assert.equal(existsSync(join(withCap.reviewDir, 'shots', 'too-big.bin')), false);

  // >16 MiB chunked stream without Content-Length
  const chunkStream = new ReadableStream({
    start(ctrl) {
      for (let i = 0; i < 33; i += 1) ctrl.enqueue(new Uint8Array(512 * 1024));
      ctrl.close();
    },
  });
  const streamRes = await fetch(`${h2.base}/__review/upload?rel=shots/too-big-stream.bin`, {
    method: 'POST', headers: { 'X-Review-Bridge': '1' }, body: chunkStream, duplex: 'half',
  });
  assert.equal(streamRes.status, 413);
  assert.equal(existsSync(join(withCap.reviewDir, 'shots', 'too-big-stream.bin')), false);

  // Atomic writes leave no .tmp files and preserve exact JSON bytes
  const wPayload = { decision: 'revise', items: [1, 2] };
  const dPayload = { draft: 'wip' };
  assert.equal((await fetch(`${h2.base}/__review/write`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(wPayload),
  })).status, 200);
  assert.equal((await fetch(`${h2.base}/__review/draft`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(dPayload),
  })).status, 200);
  const outFiles = readdirSync(join(withCap.reviewDir, 'out'));
  assert.equal(outFiles.some((n) => n.endsWith('.tmp')), false);
  assert.equal(readFileSync(join(withCap.reviewDir, 'out', 'feedback.json'), 'utf8'), JSON.stringify(wPayload, null, 2) + '\n');
  assert.equal(readFileSync(join(withCap.reviewDir, 'out', 'draft.json'), 'utf8'), JSON.stringify(dPayload, null, 2) + '\n');
});

test('serve-review unifies wake-log.jsonl under dirname(FEEDBACK) when feedback is declared, falling back to surfaceDir when absent', async (t) => {
  const f = makeHostFixture(t, { feedback: 'sub/feedback.json' });
  const h = await startHost(t, f.surfacePath);
  const expectedLog = join(f.reviewDir, 'sub', 'wake-log.jsonl');
  assert.equal(h.info.wake_log, expectedLog);

  const tokBefore = (await (await fetch(`${h.base}/__review/version`)).json()).token;
  await fetch(`${h.base}/__review/write`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ review_id: 'r1' }),
  });
  const wakeRes = await (await fetch(`${h.base}/__review/wake`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unit: 'u1' }),
  })).json();
  assert.equal(wakeRes.log, expectedLog);
  assert.equal(existsSync(join(f.reviewDir, 'wake-log.jsonl')), false, 'must not split wake-log across two locations');
  const rows = readFileSync(expectedLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.kind), ['write', 'wake']);
  assert.equal('pages' in rows[0], false, 'host write log must not snoop upper-layer pages');
  assert.equal('overall_feedback' in rows[0], false, 'host write log must not snoop upper-layer overall_feedback');
  assert.equal('review_id' in rows[0], false, 'host write log must not snoop upper-layer review_id');
  assert.equal(typeof rows[0].bytes, 'number');

  // version token must ignore the unified wake-log.jsonl and feedback.json
  const tokAfter = (await (await fetch(`${h.base}/__review/version`)).json()).token;
  assert.equal(tokAfter, tokBefore);

  // Absent feedback -> fallback to surfaceDir/wake-log.jsonl
  const noFb = makeHostFixture(t, { feedback: undefined, draft: undefined, capabilities: [] });
  const h2 = await startHost(t, noFb.surfacePath);
  const fallbackLog = join(noFb.reviewDir, 'wake-log.jsonl');
  assert.equal(h2.info.wake_log, fallbackLog);
  const wake2 = await (await fetch(`${h2.base}/__review/wake`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unit: 'u2' }),
  })).json();
  assert.equal(wake2.log, fallbackLog);
  assert.equal(existsSync(fallbackLog), true);
});

test('serve-review streams Range responses via createReadStream without readFileSync buffering', async (t) => {
  const f = makeHostFixture(t);
  const bin = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < bin.length; i += 1) bin[i] = (i * 31) & 0xff;
  writeFileSync(join(f.reviewDir, 'video.mp4'), bin);

  const src = readFileSync(HOST, 'utf8');
  assert.match(src, /createReadStream/, 'serve-review.mjs must stream Range responses with createReadStream');

  const { base } = await startHost(t, f.surfacePath);
  const r = await fetch(`${base}/video.mp4`, { headers: { range: 'bytes=1048576-1049599' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get('content-range'), `bytes 1048576-1049599/${bin.length}`);
  assert.equal(r.headers.get('content-length'), '1024');
  const slice = Buffer.from(await r.arrayBuffer());
  assert.equal(slice.equals(bin.subarray(1048576, 1049600)), true);

  const head = await fetch(`${base}/video.mp4`, { method: 'HEAD', headers: { range: 'bytes=0-99' } });
  assert.equal(head.status, 206);
  assert.equal(head.headers.get('content-length'), '100');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});

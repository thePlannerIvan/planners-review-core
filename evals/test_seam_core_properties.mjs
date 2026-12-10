import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { forAll, forAllAsync, gen } from './lib/prop.mjs';
import {
  MIME,
  admitWrite,
  admitWriteSync,
  atomicWrite,
  atomicWriteSync,
  canRead,
  canReadSync,
  canWrite,
  canWriteSync,
  injectBlock,
  injectScript,
  inside,
  landingOf,
  landingOfSync,
  lexicalTarget,
  mimeForPath,
  pathsCollide,
  pathsCollideSync,
  readBodyLimited,
  readRawLimited,
  statusForReason,
  writeFileAtomic,
} from '../scripts/lib/review-seam-core.mjs';
import { validateSurfaceFile } from '../scripts/validate-surface.mjs';

function makePathSandbox(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'seam-core-p1-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const root = join(base, 'project');
  const outside = join(base, 'outside');
  mkdirSync(join(root, 'sub', 'deep'), { recursive: true });
  mkdirSync(outside, { recursive: true });

  writeFileSync(join(root, 'inside.txt'), 'ok\n', 'utf8');
  writeFileSync(join(root, 'sub', 'nested.txt'), 'ok\n', 'utf8');
  writeFileSync(join(outside, 'secret.txt'), 'secret\n', 'utf8');

  // Root alias symlink (like macOS /tmp -> /private/tmp)
  const rootAlias = join(base, 'project-alias');
  symlinkSync(root, rootAlias);

  // Internal valid symlinks
  symlinkSync(join(root, 'sub'), join(root, 'alias-sub'));
  symlinkSync(join(root, 'inside.txt'), join(root, 'link-inside.txt'));

  // Escape symlinks (existing outside targets)
  symlinkSync(outside, join(root, 'escape-dir'));
  symlinkSync(join(outside, 'secret.txt'), join(root, 'escape-file.txt'));
  symlinkSync(join(root, 'escape-dir'), join(root, 'sub', 'chained-escape'));

  // Dangling directory symlinks (outside and inside, plus chained dangling)
  symlinkSync(join(outside, 'nonexistent-dir'), join(root, 'dangling-out-dir'));
  symlinkSync(join(root, 'nonexistent-inside'), join(root, 'dangling-in-dir'));
  symlinkSync(join(root, 'dangling-out-dir'), join(root, 'sub', 'chained-dangling'));
  symlinkSync(join(outside, 'nonexistent.txt'), join(root, 'dangling-file.txt'));

  // Symlink loops (self and mutual)
  symlinkSync(join(root, 'self-loop'), join(root, 'self-loop'));
  symlinkSync(join(root, 'loop-b'), join(root, 'loop-a'));
  symlinkSync(join(root, 'loop-a'), join(root, 'loop-b'));

  // Relative escaping symlink
  symlinkSync('../../outside', join(root, 'sub', 'rel-escape'));
  symlinkSync('../../outside/nonexistent-rel', join(root, 'sub', 'rel-dangling'));

  return { base, root, rootAlias, outside };
}

test('P1: path containment fence never admits escapes, dangling/loop symlinks, null bytes, existing dirs, or root itself (sync === async)', async (t) => {
  const fx = makePathSandbox(t);
  const realRoot = realpathSync(fx.root);

  const adversarialPrefix = gen.oneOf([
    'escape-dir',
    'sub/chained-escape',
    'sub/rel-escape',
    'dangling-out-dir',
    'dangling-in-dir',
    'sub/chained-dangling',
    'sub/rel-dangling',
    'self-loop',
    'loop-a',
    'loop-b',
  ]);

  const tailGen = gen.relativePath({ minDepth: 1, maxDepth: 4, allowTraversal: false, allowNull: false });
  const rootChoiceGen = gen.oneOf([fx.root, fx.rootAlias]);

  // Property 1a: Any path traversing an escaping, dangling, or looping symlink MUST be rejected with reason='symlink' (403)
  await forAllAsync(
    gen.record({
      rootArg: rootChoiceGen,
      prefix: adversarialPrefix,
      tail: tailGen,
    }),
    async ({ rootArg, prefix, tail }) => {
      const target = `${prefix}/${tail}`;
      const landSync = landingOfSync(rootArg, target);
      const landAsync = await landingOf(rootArg, target);
      assert.deepEqual(landSync, { ok: false, reason: 'symlink' });
      assert.deepEqual(landAsync, landSync);

      const writeSync = canWriteSync(rootArg, target);
      const writeAsync = await canWrite(rootArg, target);
      assert.deepEqual(writeSync, { ok: false, reason: 'symlink' });
      assert.deepEqual(writeAsync, writeSync);

      const admitSync = admitWriteSync(rootArg, target, 'probe');
      const admitAsync = await admitWrite(rootArg, target, 'probe');
      assert.equal(admitSync.ok, false);
      assert.equal(admitSync.status, 403);
      assert.equal(admitSync.reason, 'symlink');
      assert.deepEqual(admitAsync, admitSync);

      const readSync = canReadSync(rootArg, target);
      const readAsync = await canRead(rootArg, target);
      assert.deepEqual(readSync, { ok: false, reason: 'symlink' });
      assert.deepEqual(readAsync, readSync);
    },
    { runs: 150, name: 'p1-dangling-and-escape-symlinks' },
  );

  // Property 1b: Arbitrary random paths (with .., ., null bytes, special chars, absolute paths)
  // NEVER return ok:true with a target outside realRoot, and sync/async ALWAYS agree byte-for-byte.
  const anyPathGen = gen.choice(
    gen.relativePath({ minDepth: 1, maxDepth: 5, allowTraversal: true, allowDot: true, allowNull: true, allowSpecial: true }),
    gen.oneOf([
      '',
      '.',
      '..',
      '/',
      fx.root,
      fx.rootAlias,
      fx.outside,
      join(fx.outside, 'secret.txt'),
      join(fx.root, 'sub'),
      join(fx.root, 'sub', 'deep'),
      'sub',
      'sub/deep',
      'alias-sub',
      'link-inside.txt',
      'escape-file.txt',
      'dangling-file.txt',
      'inside.txt/child.txt',
      'escape-file.txt/child.txt',
      'sub/../inside.txt',
      'a/b/c/new.json',
      'alias-sub/new.json',
    ]),
  );

  await forAllAsync(
    gen.record({
      rootArg: rootChoiceGen,
      target: anyPathGen,
    }),
    async ({ rootArg, target }) => {
      const lSync = landingOfSync(rootArg, target);
      const lAsync = await landingOf(rootArg, target);
      assert.deepEqual(lAsync, lSync);
      if (lSync.ok) {
        assert.equal(inside(realRoot, lSync.target), true, `landing escaped realRoot: ${lSync.target}`);
      } else {
        assert.ok(['escape', 'symlink', 'missing'].includes(lSync.reason));
      }

      const wSync = canWriteSync(rootArg, target);
      const wAsync = await canWrite(rootArg, target);
      assert.deepEqual(wAsync, wSync);
      if (wSync.ok) {
        assert.equal(inside(realRoot, wSync.target), true, `write escaped realRoot: ${wSync.target}`);
        assert.notEqual(wSync.target, realRoot, 'canWrite must never admit realRoot itself');
        assert.equal(target.includes('\0'), false);
      } else {
        assert.ok([403, 404].includes(statusForReason(wSync.reason)));
      }

      const rSync = canReadSync(rootArg, target);
      const rAsync = await canRead(rootArg, target);
      assert.deepEqual(rAsync, rSync);
      if (rSync.ok) {
        assert.equal(inside(realRoot, rSync.real), true, `read escaped realRoot: ${rSync.real}`);
        assert.notEqual(rSync.real, realRoot);
      }
    },
    { runs: 250, name: 'p1-general-containment-invariant' },
  );

  // Property 1c: Direct regression assertions for existing dir, root, symlink file, and internal symlink read/write split
  assert.deepEqual(canWriteSync(fx.root, '.'), { ok: false, reason: 'escape' });
  assert.deepEqual(canWriteSync(fx.rootAlias, '.'), { ok: false, reason: 'escape' });
  assert.deepEqual(canWriteSync(fx.root, fx.root), { ok: false, reason: 'escape' });
  assert.deepEqual(canWriteSync(fx.root, 'sub'), { ok: false, reason: 'escape' });
  assert.deepEqual(canWriteSync(fx.root, 'link-inside.txt'), { ok: false, reason: 'symlink' });
  assert.deepEqual(canReadSync(fx.root, 'link-inside.txt'), { ok: true, real: join(realRoot, 'inside.txt') });
  assert.deepEqual(canWriteSync(fx.root, 'alias-sub/fresh.json'), { ok: true, target: join(realRoot, 'sub', 'fresh.json') });
  assert.deepEqual(canWriteSync(fx.root, 'escape-file.txt/child.txt'), { ok: false, reason: 'symlink' });
  assert.deepEqual(canWriteSync(fx.root, 'inside.txt/child.txt'), { ok: false, reason: 'missing' });
  assert.equal(lexicalTarget(fx.root, 'bad\0path'), null);
  assert.equal(lexicalTarget('', 'a.txt'), null);
  assert.equal(inside('/', '/etc/passwd'), true);
  assert.equal(inside('/a/b', '/a/bc'), false);
});

test('P2: HTML placeholder injection preserves structure, avoids script nesting, prevents $&-corruption, and leaves zero residual markers', () => {
  assert.equal(injectBlock, injectScript);

  const markerGen = gen.oneOf(['{{REVIEW_BRIDGE}}', '{{REVIEW_ANNOTATE}}', '{{CUSTOM.SLOT+1}}']);
  const textPieceGen = gen.string({ minLength: 0, maxLength: 24, alphabet: 'abcdef012345 \n中文-_' });
  const payloadGen = gen.string({ minLength: 1, maxLength: 24, alphabet: "abc$&'`12345\n中文" });
  const formGen = gen.oneOf([
    'bare',
    'src-double',
    'src-single',
    'src-upper',
    'inline',
    'inline-ws',
    'mixed-dup',
    'absent-body',
    'absent-body-upper',
    'absent-plain',
  ]);

  forAll(
    gen.record({
      marker: markerGen,
      before: textPieceGen,
      after: textPieceGen,
      payload: payloadGen,
      form: formGen,
    }),
    ({ marker, before, after, payload, form }) => {
      const block = `<script>window.__INJECTED__ = ${JSON.stringify(payload)};</script>`;
      let html;
      let expectedScripts = 1;
      if (form === 'bare') {
        html = `<!doctype html><html><body><p>${before}</p>\n${marker}\n<p>${after}</p></body></html>`;
      } else if (form === 'src-double') {
        html = `<!doctype html><html><body><p>${before}</p><script src="${marker}"></script><p>${after}</p></body></html>`;
      } else if (form === 'src-single') {
        html = `<!doctype html><html><body><p>${before}</p><script defer src='${marker}'></script><p>${after}</p></body></html>`;
      } else if (form === 'src-upper') {
        html = `<!doctype html><html><body><p>${before}</p><SCRIPT SRC="${marker}"> </SCRIPT><p>${after}</p></body></html>`;
      } else if (form === 'inline') {
        html = `<!doctype html><html><body><p>${before}</p><script>${marker}</script><p>${after}</p></body></html>`;
      } else if (form === 'inline-ws') {
        html = `<!doctype html><html><body><p>${before}</p><script type="text/javascript">\n  ${marker}\n</script><p>${after}</p></body></html>`;
      } else if (form === 'mixed-dup') {
        html = `<!doctype html><html><body><p>${before}</p><script src="${marker}"></script>${marker}<p>${after}</p></body></html>`;
        expectedScripts = 2;
      } else if (form === 'absent-body') {
        html = `<!doctype html><html><body><p>${before}</p><p>${after}</p></body></html>`;
      } else if (form === 'absent-body-upper') {
        html = `<!doctype html><html><body><p>${before}</p><p>${after}</p></BODY></html>`;
      } else {
        html = `<p>${before}</p><p>${after}</p>`;
      }

      const out = injectBlock(html, marker, block);
      assert.equal(out.includes(marker), false, `residual marker leaked for form=${form}`);
      assert.equal(out.includes(block), true, `injected block corrupted (e.g. $& expansion) for form=${form}`);
      assert.equal(out.includes(`<p>${before}</p>`), true);
      assert.equal(out.includes(`<p>${after}</p>`), true);

      const scriptOpenCount = (out.match(/<script\b/gi) ?? []).length;
      const scriptCloseCount = (out.match(/<\/script>/gi) ?? []).length;
      assert.equal(scriptOpenCount, expectedScripts, `nested or missing <script> for form=${form}`);
      assert.equal(scriptCloseCount, expectedScripts, `unbalanced </script> for form=${form}`);

      if (form === 'absent-body' || form === 'absent-body-upper') {
        const blockIdx = out.indexOf(block);
        const closeBodyIdx = out.search(/<\/body\s*>/i);
        assert.ok(blockIdx >= 0 && closeBodyIdx > blockIdx, 'fallback injection must appear before </body>');
      } else if (form === 'absent-plain') {
        assert.equal(out.endsWith(`\n${block}`), true);
      }
    },
    { runs: 200, name: 'p2-html-injection' },
  );
});

test('P2: atomicWrite / atomicWriteSync write exact bytes, preserve file mode, and leave zero .tmp files on error', async (t) => {
  assert.equal(atomicWrite, writeFileAtomic);

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'seam-core-p2-atomic-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  await forAllAsync(
    gen.record({
      rel: gen.relativePath({ minDepth: 1, maxDepth: 3 }),
      mode: gen.oneOf(['sync', 'async']),
      asBuffer: gen.boolean(),
      payload: gen.bytes({ minLength: 0, maxLength: 512 }),
      text: gen.string({ minLength: 0, maxLength: 128, alphabet: 'abcxyz012345\n中文😀{}[]"' }),
    }),
    async ({ rel, mode, asBuffer, payload, text }) => {
      const target = join(root, mode, rel);
      const data = asBuffer ? payload : text;
      const expected = asBuffer ? payload : Buffer.from(text, 'utf8');

      if (mode === 'sync') atomicWriteSync(target, data);
      else await atomicWrite(target, data);

      assert.equal(readFileSync(target).equals(expected), true);
      const entries = readdirSync(dirname(target));
      assert.equal(entries.some((name) => name.endsWith('.tmp')), false, `leftover .tmp in ${dirname(target)}`);
    },
    { runs: 60, name: 'p2-atomic-write-roundtrip' },
  );

  // Preserve file permissions across overwrite (POSIX)
  if (process.platform !== 'win32') {
    const permFile = join(root, 'perm-check.json');
    atomicWriteSync(permFile, 'v1\n');
    chmodSync(permFile, 0o600);
    atomicWriteSync(permFile, 'v2\n');
    assert.equal(statSync(permFile).mode & 0o777, 0o600);
    await atomicWrite(permFile, 'v3\n');
    assert.equal(statSync(permFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(permFile, 'utf8'), 'v3\n');
  }

  // Error-interruption cleanup #1: rename fails because target is an existing directory
  const dirTarget = join(root, 'occupied-dir');
  mkdirSync(dirTarget);
  assert.throws(() => atomicWriteSync(dirTarget, 'cannot overwrite dir'));
  await assert.rejects(() => atomicWrite(dirTarget, 'cannot overwrite dir'));
  assert.equal(statSync(dirTarget).isDirectory(), true);
  assert.equal(readdirSync(root).some((name) => name.endsWith('.tmp')), false, 'rename failure must clean up .tmp');

  // Error-interruption cleanup #2: write fails mid-stream (invalid payload type) BEFORE rename
  const untouched = join(root, 'untouched.json');
  writeFileSync(untouched, '{"stable":true}\n', 'utf8');
  assert.throws(() => atomicWriteSync(untouched, 12345));
  await assert.rejects(() => atomicWrite(untouched, 12345));
  assert.equal(readFileSync(untouched, 'utf8'), '{"stable":true}\n', 'failed write must not corrupt existing file');
  assert.equal(readdirSync(root).some((name) => name.endsWith('.tmp')), false, 'write failure must clean up .tmp');
});

test('P2: MIME map covers full dual-host union and mimeForPath falls back safely', () => {
  assert.equal(Object.isFrozen(MIME), true);
  const required = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.jsonl': 'application/x-ndjson; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.avif': 'image/avif',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.wav': 'audio/wav',
    '.aac': 'audio/aac',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.m4v': 'video/x-m4v',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
  };
  for (const [ext, expected] of Object.entries(required)) {
    assert.equal(MIME[ext], expected, `missing/mismatched MIME for ${ext}`);
    assert.equal(mimeForPath(`dir/file${ext.toUpperCase()}`), expected);
  }
  assert.equal(mimeForPath('file.unknownext'), 'application/octet-stream');
  assert.equal(mimeForPath('noext'), 'application/octet-stream');
});

test('P2: readRawLimited / readBodyLimited enforces byte limits identically on Node streams and Web Requests', async () => {
  assert.equal(readRawLimited, readBodyLimited);

  function makeNodeStream(bytes, chunkSize, headers = {}) {
    const slices = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      slices.push(bytes.subarray(i, i + chunkSize));
    }
    const stream = Readable.from(slices);
    stream.headers = headers;
    return stream;
  }

  function makeWebRequest(bytes, chunkSize, headers = {}) {
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += chunkSize) {
          controller.enqueue(new Uint8Array(bytes.subarray(i, i + chunkSize)));
        }
        controller.close();
      },
    });
    return new Request('http://127.0.0.1/upload', {
      method: 'POST',
      headers,
      body: stream,
      duplex: 'half',
    });
  }

  await forAllAsync(
    gen.record({
      bytes: gen.bytes({ minLength: 0, maxLength: 256 }),
      limit: gen.integer(0, 256),
      chunkSize: gen.integer(1, 64),
    }),
    async ({ bytes, limit, chunkSize }) => {
      const nodeRes = await readRawLimited(makeNodeStream(bytes, chunkSize), limit);
      const webRes = await readBodyLimited(makeWebRequest(bytes, chunkSize), limit);

      if (bytes.length <= limit) {
        assert.equal(nodeRes.tooLarge, false);
        assert.equal(webRes.tooLarge, false);
        assert.equal(nodeRes.bytes.equals(bytes), true);
        assert.equal(webRes.bytes.equals(bytes), true);
      } else {
        assert.equal(nodeRes.tooLarge, true);
        assert.equal(webRes.tooLarge, true);
        assert.ok(nodeRes.bytes > limit);
        assert.ok(webRes.bytes > limit);
      }
    },
    { runs: 100, name: 'p2-bounded-body-reader' },
  );

  // Oversized Content-Length header rejected upfront without draining body
  const lyingNode = makeNodeStream(Buffer.from('hi'), 2, { 'content-length': '999999' });
  assert.deepEqual(await readRawLimited(lyingNode, 100), { tooLarge: true, bytes: 999999 });

  const lyingWeb = new Request('http://127.0.0.1/upload', {
    method: 'POST',
    headers: { 'content-length': '999999' },
    body: new Uint8Array([1, 2]),
  });
  assert.deepEqual(await readBodyLimited(lyingWeb, 100), { tooLarge: true, bytes: 999999 });

  // Lying undersized Content-Length header still caught by streaming cap
  const smallLieNode = makeNodeStream(Buffer.alloc(200, 7), 16, { 'content-length': '10' });
  const smallLieNodeRes = await readRawLimited(smallLieNode, 50);
  assert.equal(smallLieNodeRes.tooLarge, true);
  assert.ok(smallLieNodeRes.bytes > 50);

  const smallLieWeb = makeWebRequest(Buffer.alloc(200, 7), 16, { 'content-length': '10' });
  const smallLieWebRes = await readBodyLimited(smallLieWeb, 50);
  assert.equal(smallLieWebRes.tooLarge, true);
  assert.ok(smallLieWebRes.bytes > 50);

  // Request with null body
  const emptyWeb = new Request('http://127.0.0.1/upload', { method: 'GET' });
  const emptyRes = await readBodyLimited(emptyWeb, 10);
  assert.equal(emptyRes.tooLarge, false);
  assert.equal(emptyRes.bytes.length, 0);
});

test('P1: pathsCollide / pathsCollideSync unifies 4-tier collision checks (lexical, case-fold, symlink alias, hardlink) and validate-surface enforces it', async (t) => {
  const fx = makePathSandbox(t);

  // Hardlink inside project
  const fbHard = join(fx.root, 'sub', 'fb-hard.json');
  const drHard = join(fx.root, 'sub', 'dr-hard.json');
  writeFileSync(fbHard, '{"ok":true}\n', 'utf8');
  linkSync(fbHard, drHard);

  const cases = [
    // Tier 1: lexical equality (including dot segments)
    ['sub/same.json', 'sub/./same.json', true],
    // Tier 3: canonical symlinked parent alias
    ['sub/same.json', 'alias-sub/same.json', true],
    // Tier 4: hardlink same dev/ino
    ['sub/fb-hard.json', 'sub/dr-hard.json', true],
    // Distinct non-colliding files
    ['sub/feedback.json', 'sub/draft.json', false],
    ['', 'sub/draft.json', false],
  ];
  if (process.platform === 'darwin' || process.platform === 'win32') {
    // Tier 2: case-folded lexical equality
    cases.push(['sub/Feedback.json', 'sub/feedback.json', true]);
    // Tier 3b: symlinked parent + case-folded canonical equality
    cases.push(['sub/Feedback.json', 'alias-sub/feedback.json', true]);
  }

  for (const [a, b, expected] of cases) {
    assert.equal(pathsCollideSync(fx.root, a, b), expected, `pathsCollideSync(${a}, ${b})`);
    assert.equal(await pathsCollide(fx.root, a, b), expected, `pathsCollide(${a}, ${b})`);
  }

  // validate-surface.mjs must catch case-variant (darwin/win32) and hardlink draft===feedback
  const surfDir = join(fx.root, 'surf');
  mkdirSync(join(surfDir, 'out'), { recursive: true });
  writeFileSync(join(surfDir, 'index.html'), '<!doctype html><html><body>\n{{REVIEW_BRIDGE}}\n</body></html>\n', 'utf8');
  const baseSurface = {
    contract_version: 'review-surface/2.0.0',
    id: 'test/collide',
    title: 'Collide',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    wake: { mode: 'queue', text: '{unit} done' },
  };

  // Hardlink collision caught by validateSurfaceFile
  const surfFb = join(surfDir, 'out', 'fb.json');
  const surfDrHard = join(surfDir, 'out', 'dr-hard.json');
  writeFileSync(surfFb, '{}', 'utf8');
  linkSync(surfFb, surfDrHard);
  const hardSurfacePath = join(surfDir, 'hard-surface.json');
  writeFileSync(hardSurfacePath, JSON.stringify({ ...baseSurface, feedback: 'out/fb.json', draft: 'out/dr-hard.json' }), 'utf8');
  const hardReport = validateSurfaceFile(hardSurfacePath);
  assert.equal(hardReport.valid, false);
  assert.ok(hardReport.errors.some((e) => e.code === 'draft_same_as_feedback'), JSON.stringify(hardReport.errors));

  // Case-variant collision caught by validateSurfaceFile on darwin/win32
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const caseSurfacePath = join(surfDir, 'case-surface.json');
    writeFileSync(caseSurfacePath, JSON.stringify({ ...baseSurface, feedback: 'out/Feedback.json', draft: 'out/feedback.json' }), 'utf8');
    const caseReport = validateSurfaceFile(caseSurfacePath);
    assert.equal(caseReport.valid, false);
    assert.ok(caseReport.errors.some((e) => e.code === 'draft_same_as_feedback'), JSON.stringify(caseReport.errors));
  }
});

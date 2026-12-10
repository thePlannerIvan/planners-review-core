import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import { forAllAsync, gen } from './lib/prop.mjs';

const CORE = fileURLToPath(new URL('../', import.meta.url));
const COMMAND_MOD = pathToFileURL(join(CORE, 'scripts', 'lib', 'review-command.mjs')).href;

const FORBIDDEN_OVERRIDES = [
  'root', 'project_root', 'projectRoot', 'executable', 'script',
  'processor', 'python', 'argv', 'cwd', 'command_backend',
];
const SAFE_KEYS = ['note', 'title', 'meta', 'items', 'data', 'nested', 'payload_ext', 'entries', 'config', 'attrs'];
const OUTPUT_LIMIT = 4 * 1024 * 1024;

async function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function makeTrustedBackend(base, {
  rootName = 'trusted',
  skillName,
  backendId,
  workerStdio = true,
  args,
  entryName = 'worker.mjs',
  entrySource,
}) {
  const root = join(base, rootName);
  const skillDir = join(root, skillName);
  mkdirSync(skillDir, { recursive: true });
  const entryPath = join(skillDir, entryName);
  writeFileSync(entryPath, entrySource, 'utf8');
  const manifest = {
    contract: 'review-backend/1',
    backend_id: backendId,
    runner: 'node',
    entry: entryName,
    model_only_routes: ['claim', 'complete'],
    ...(args !== undefined ? { args } : {}),
    worker_stdio: workerStdio,
  };
  writeFileSync(join(skillDir, 'review-backend.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { root, skillDir, entryPath };
}

function makeSurfaceTree(base, name = 'project') {
  const projectRoot = join(base, name);
  const dirA = join(projectRoot, 'review-a');
  const dirB = join(projectRoot, 'review-b');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  return { projectRoot, dirA, dirB };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function waitForPidDead(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return !isPidAlive(pid);
}

function wrapAtPath(steps, leaf, useBodyRoot) {
  let node = leaf;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.container === 'array') {
      const arr = [];
      for (let p = 0; p < step.prefixLen; p += 1) arr.push({ safe: p, author: 'human' });
      arr.push(node);
      for (let s = 0; s < step.suffixLen; s += 1) arr.push('ok');
      node = arr;
    } else {
      node = { safe_flag: true, [step.key]: node };
    }
  }
  if (useBodyRoot) {
    const bodyVal = Array.isArray(node) ? { list: node } : node;
    return { route: 'state', author: 'human', body: bodyVal };
  }
  return { route: 'state', author: 'human', extra: node };
}

test('P4: deep recursive validation blocks author spoofing, OVERRIDES, cycles, and excessive nesting at arbitrary depths before spawn', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-prop-sec-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const mod = await import(COMMAND_MOD);
  t.after(async () => { await mod.shutdownWorkers(); });

  const spawnLog = join(base, 'spawns.jsonl');
  const backend = makeTrustedBackend(base, {
    skillName: 'sec-worker',
    backendId: 'prop-sec/1',
    workerStdio: true,
    entrySource: `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ pid: process.pid }) + '\\n');
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: req.id, receipt: { ok: true, pid: process.pid, echoed: req.payload } }) + '\\n');
});
`,
  });

  const tree = makeSurfaceTree(base);
  const surface = {
    file: join(tree.dirA, 'surface.json'),
    base: tree.dirA,
    dir: tree.dirA,
    projectRoot: tree.projectRoot,
    host: 'dsh',
    data: { capabilities: ['command'], command_backend: 'prop-sec/1' },
  };

  const stepGen = gen.record({
    container: gen.oneOf(['object', 'array']),
    key: gen.oneOf(SAFE_KEYS),
    prefixLen: gen.integer(0, 2),
    suffixLen: gen.integer(0, 2),
  });
  const pathGen = gen.array(stepGen, { minLength: 1, maxLength: 8 });

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: backend.root }, async () => {
    mod.invalidateBackendManifestCache();

    // 1. Adversarial nested author spoofing -> ALWAYS browser_author, NEVER spawns backend.
    const badAuthorGen = gen.oneOf(['model', 'assistant', 'system', 'agent', '', null, 0, 1, true, false, [], {}]);
    await forAllAsync(
      gen.record({
        steps: pathGen,
        useBodyRoot: gen.boolean(),
        badAuthor: badAuthorGen,
      }),
      async ({ steps, useBodyRoot, badAuthor }) => {
        const payload = wrapAtPath(steps, { author: badAuthor }, useBodyRoot);
        const res = await mod.runBrowserCommand(surface, payload);
        assert.equal(res.ok, false);
        assert.equal(res.code, 'browser_author');
      },
      { runs: 80, name: 'p4-deep-author-spoof' },
    );

    // 2. Adversarial nested OVERRIDES key -> ALWAYS command_override, NEVER spawns backend.
    const overrideValGen = gen.oneOf(['/etc', '/bin/sh', 'evil', '', null, 1, ['x'], { a: 1 }]);
    await forAllAsync(
      gen.record({
        steps: pathGen,
        useBodyRoot: gen.boolean(),
        overrideKey: gen.oneOf(FORBIDDEN_OVERRIDES),
        overrideVal: overrideValGen,
      }),
      async ({ steps, useBodyRoot, overrideKey, overrideVal }) => {
        const payload = wrapAtPath(steps, { [overrideKey]: overrideVal }, useBodyRoot);
        const res = await mod.runBrowserCommand(surface, payload);
        assert.equal(res.ok, false);
        assert.equal(res.code, 'command_override');
      },
      { runs: 80, name: 'p4-deep-override-key' },
    );

    // 3. Cyclic payloads (clean or poisoned) and over-deep payloads (> 64) -> ALWAYS rejected without hang/throw/spawn.
    await forAllAsync(
      gen.record({
        depth: gen.integer(1, 10),
        withPoison: gen.boolean(),
      }),
      async ({ depth, withPoison }) => {
        const root = { route: 'state', body: {} };
        let cur = root.body;
        for (let i = 0; i < depth; i += 1) {
          cur.next = {};
          cur = cur.next;
        }
        cur.cycle = root;
        if (withPoison) cur.author = 'model';
        const res = await mod.runBrowserCommand(surface, root);
        assert.equal(res.ok, false);
        assert.equal(res.code, withPoison ? 'browser_author' : 'command_shape');
      },
      { runs: 25, name: 'p4-cyclic-payloads' },
    );

    await forAllAsync(
      gen.record({
        depth: gen.integer(66, 90),
        poisonKind: gen.oneOf(['author', 'override', 'none']),
      }),
      async ({ depth, poisonKind }) => {
        let leaf = poisonKind === 'author'
          ? { author: 'model' }
          : poisonKind === 'override'
            ? { executable: '/bin/sh' }
            : { ok: 1 };
        for (let i = 0; i < depth; i += 1) leaf = { wrap: leaf };
        const res = await mod.runBrowserCommand(surface, { route: 'state', body: leaf });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'command_shape');
      },
      { runs: 20, name: 'p4-depth-guard-fail-closed' },
    );

    assert.equal(existsSync(spawnLog), false, 'no adversarial payload may ever spawn the worker');

    // 4. Clean nested payloads (including author: "human" at arbitrary depths) MUST succeed and echo identically.
    await forAllAsync(
      gen.record({
        steps: pathGen,
        useBodyRoot: gen.boolean(),
        includeHumanAuthor: gen.boolean(),
        note: gen.string({ minLength: 0, maxLength: 12 }),
      }),
      async ({ steps, useBodyRoot, includeHumanAuthor, note }) => {
        const leaf = includeHumanAuthor ? { author: 'human', note } : { note };
        const payload = wrapAtPath(steps, leaf, useBodyRoot);
        const res = await mod.runBrowserCommand(surface, payload);
        assert.equal(res.ok, true, `clean nested payload should succeed: ${JSON.stringify(res)}`);
        assert.deepEqual(res.echoed, payload);
      },
      { runs: 25, name: 'p4-clean-nested-payloads' },
    );
  });
});

test('P4: randomized NDJSON chunk splitting, multi-line >4 MiB coalescing, single-line >4 MiB rejection, and malformed-line loop halt', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-prop-ndjson-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const mod = await import(COMMAND_MOD);
  t.after(async () => { await mod.shutdownWorkers(); });

  const backend = makeTrustedBackend(base, {
    skillName: 'ndjson-worker',
    backendId: 'prop-ndjson/1',
    workerStdio: true,
    entrySource: `
import { createInterface } from 'node:readline';
const LIMIT = ${OUTPUT_LIMIT};
const batches = new Map();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function exactByteLine(id, targetBytes, slot) {
  const shell = JSON.stringify({ id, receipt: { ok: true, pid: process.pid, slot, pad: '' } });
  const padLen = targetBytes - Buffer.byteLength(shell, 'utf8');
  return JSON.stringify({ id, receipt: { ok: true, pid: process.pid, slot, pad: 'p'.repeat(Math.max(0, padLen)) } });
}

function writeSplit(buf, splitSizes) {
  if (!splitSizes || splitSizes.length === 0) {
    process.stdout.write(buf);
    return;
  }
  let offset = 0;
  let idx = 0;
  const next = () => {
    if (offset >= buf.length) return;
    const step = splitSizes[idx % splitSizes.length];
    idx += 1;
    const end = Math.min(buf.length, offset + step);
    process.stdout.write(buf.subarray(offset, end));
    offset = end;
    if (offset < buf.length) setImmediate(next);
  };
  next();
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const p = req.payload || {};

  if (p.mode === 'split_batch') {
    const key = p.batchId;
    const list = batches.get(key) || [];
    list.push(req);
    batches.set(key, list);
    if (list.length === p.batchSize) {
      batches.delete(key);
      list.sort((a, b) => a.payload.slot - b.payload.slot);
      const parts = [];
      for (const item of list) {
        if (item.payload.blankBefore) parts.push('   ');
        parts.push(JSON.stringify({
          id: item.id,
          receipt: { ok: true, pid: process.pid, slot: item.payload.slot, text: item.payload.text },
        }));
      }
      const combined = Buffer.from(parts.join('\\n') + '\\n', 'utf8');
      writeSplit(combined, p.splitSizes);
    }
    return;
  }

  if (p.mode === 'coalesce_big') {
    const key = p.batchId;
    const list = batches.get(key) || [];
    list.push(req);
    batches.set(key, list);
    if (list.length === p.batchSize) {
      batches.delete(key);
      list.sort((a, b) => a.payload.slot - b.payload.slot);
      const lines = list.map((item) => exactByteLine(item.id, item.payload.targetBytes, item.payload.slot));
      process.stdout.write(lines.join('\\n') + '\\n');
    }
    return;
  }

  if (p.mode === 'oversize_single') {
    const lineStr = exactByteLine(req.id, LIMIT + p.extraBytes, 0);
    const full = Buffer.from(p.withNewline ? (lineStr + '\\n') : lineStr, 'utf8');
    const chunkLen = Math.max(1, Math.ceil(full.length / p.chunks));
    const splits = Array.from({ length: p.chunks }, () => chunkLen);
    writeSplit(full, splits);
    return;
  }

  if (p.mode === 'malformed_coalesce') {
    const key = p.batchId;
    const list = batches.get(key) || [];
    list.push(req);
    batches.set(key, list);
    if (list.length === p.batchSize) {
      batches.delete(key);
      list.sort((a, b) => a.payload.slot - b.payload.slot);
      const lines = [];
      for (const item of list) {
        if (item.payload.isBad) {
          lines.push(item.payload.badLine);
        } else {
          lines.push(JSON.stringify({
            id: item.id,
            receipt: { ok: true, pid: process.pid, slot: item.payload.slot },
          }));
        }
      }
      process.stdout.write(lines.join('\\n') + '\\n');
    }
    return;
  }

  process.stdout.write(JSON.stringify({ id: req.id, receipt: { ok: true, pid: process.pid } }) + '\\n');
});
`,
  });

  const tree = makeSurfaceTree(base);
  const surface = {
    file: join(tree.dirA, 'surface.json'),
    base: tree.dirA,
    dir: tree.dirA,
    projectRoot: tree.projectRoot,
    host: 'dsh',
    data: { capabilities: ['command'], command_backend: 'prop-ndjson/1' },
  };

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: backend.root }, async () => {
    mod.invalidateBackendManifestCache();

    // 1. Randomized UTF-8 multi-line chunk splitting & coalescing preserves all receipts on 1 healthy worker.
    let batchCounter = 0;
    const utf8TextGen = gen.array(
      gen.oneOf(['a', '中', '文', '🎉', '🚀', 'é', 'ß', '0', ' ', '\\"']),
      { minLength: 1, maxLength: 16 },
    ).map((arr) => arr.join(''));
    let steadyPid = null;

    await forAllAsync(
      gen.record({
        items: gen.array(
          gen.record({ text: utf8TextGen, blankBefore: gen.boolean() }),
          { minLength: 1, maxLength: 5 },
        ),
        splitSizes: gen.array(gen.oneOf([1, 2, 3, 5, 13, 64, 512]), { minLength: 0, maxLength: 4 }),
      }),
      async ({ items, splitSizes }) => {
        batchCounter += 1;
        const batchId = `split_${batchCounter}`;
        const results = await Promise.all(
          items.map((item, slot) => mod.runBrowserCommand(surface, {
            route: 'state',
            mode: 'split_batch',
            batchId,
            batchSize: items.length,
            slot,
            text: item.text,
            blankBefore: item.blankBefore,
            splitSizes,
          })),
        );
        for (let i = 0; i < items.length; i += 1) {
          assert.equal(results[i].ok, true);
          assert.equal(results[i].slot, i);
          assert.equal(results[i].text, items[i].text);
          if (steadyPid === null) steadyPid = results[i].pid;
          assert.equal(results[i].pid, steadyPid, 'valid split/coalesced NDJSON must keep worker alive');
        }
      },
      { runs: 30, name: 'p4-ndjson-split-coalesce' },
    );

    // 2. Multi-line coalesced chunk > 4 MiB total with each line <= 4 MiB succeeds and keeps worker alive.
    await forAllAsync(
      gen.record({
        firstBytes: gen.integer(3 * 1024 * 1024, OUTPUT_LIMIT),
        secondBytes: gen.integer(1200 * 1024, 1800 * 1024),
      }),
      async ({ firstBytes, secondBytes }) => {
        assert.ok(firstBytes + secondBytes > OUTPUT_LIMIT);
        batchCounter += 1;
        const batchId = `big_${batchCounter}`;
        const sizes = [firstBytes, secondBytes];
        const results = await Promise.all(
          sizes.map((targetBytes, slot) => mod.runBrowserCommand(surface, {
            route: 'state',
            mode: 'coalesce_big',
            batchId,
            batchSize: sizes.length,
            slot,
            targetBytes,
          })),
        );
        assert.equal(results[0].ok, true);
        assert.equal(results[1].ok, true);
        assert.equal(results[0].pid, steadyPid, 'multi-line >4 MiB chunk with valid lines must not kill worker');
        assert.equal(results[1].pid, steadyPid);
      },
      { runs: 5, name: 'p4-ndjson-multiline-over-4mib' },
    );

    // 3. Single line > 4 MiB (with or without newline, 1..4 chunks) ALWAYS fails with command_output_limit.
    await forAllAsync(
      gen.record({
        extraBytes: gen.integer(1, 32 * 1024),
        withNewline: gen.boolean(),
        chunks: gen.integer(1, 4),
      }),
      async ({ extraBytes, withNewline, chunks }) => {
        const res = await mod.runBrowserCommand(surface, {
          route: 'state',
          mode: 'oversize_single',
          extraBytes,
          withNewline,
          chunks,
        });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'command_output_limit');
        const recovery = await mod.runBrowserCommand(surface, { route: 'state' });
        assert.equal(recovery.ok, true);
      },
      { runs: 6, name: 'p4-ndjson-single-line-over-4mib' },
    );

    // 4. Malformed line followed by valid NDJSON line(s) in the SAME write immediately halts loop and kills worker.
    const badLineGen = gen.oneOf([
      'NOT_JSON',
      '{broken',
      'null',
      '[]',
      '123',
      '{"receipt":{"ok":true}}',
      '{"id":"","receipt":{"ok":true}}',
      '{"id":42,"receipt":{"ok":true}}',
    ]);
    await forAllAsync(
      gen.record({
        validBefore: gen.integer(0, 2),
        validAfter: gen.integer(1, 3),
        badLine: badLineGen,
      }),
      async ({ validBefore, validAfter, badLine }) => {
        batchCounter += 1;
        const batchId = `mal_${batchCounter}`;
        const total = validBefore + 1 + validAfter;
        const results = await Promise.all(
          Array.from({ length: total }, (_, slot) => mod.runBrowserCommand(surface, {
            route: 'state',
            mode: 'malformed_coalesce',
            batchId,
            batchSize: total,
            slot,
            isBad: slot === validBefore,
            badLine,
          })),
        );
        for (let i = 0; i < validBefore; i += 1) {
          assert.equal(results[i].ok, true, 'valid lines preceding malformed line succeed');
        }
        assert.equal(results[validBefore].ok, false);
        assert.equal(results[validBefore].code, 'command_invalid_response');
        for (let i = validBefore + 1; i < total; i += 1) {
          assert.equal(results[i].ok, false, 'valid lines AFTER malformed line in same chunk MUST NOT succeed');
          assert.equal(results[i].code, 'command_invalid_response');
        }
      },
      { runs: 12, name: 'p4-ndjson-malformed-loop-break' },
    );
  });
});

test('P4: stateful non-replay invariant guarantees backend executes at most once on post-write crashes and respawns only on pre-write death', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-prop-stateful-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const mod = await import(COMMAND_MOD);
  t.after(async () => { await mod.shutdownWorkers(); });

  const execLog = join(base, 'stateful-exec.jsonl');
  const readCounts = () => {
    const counts = new Map();
    if (!existsSync(execLog)) return counts;
    const lines = readFileSync(execLog, 'utf8').trim().split('\n').filter(Boolean);
    for (const line of lines) {
      const entry = JSON.parse(line);
      counts.set(entry.opId, (counts.get(entry.opId) || 0) + 1);
    }
    return counts;
  };

  const backend = makeTrustedBackend(base, {
    skillName: 'stateful-worker',
    backendId: 'prop-stateful/1',
    workerStdio: true,
    entrySource: `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const logPath = ${JSON.stringify(execLog)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const p = req.payload || {};
  appendFileSync(logPath, JSON.stringify({ opId: p.operation_id, kind: p.kind, pid: process.pid }) + '\\n');
  if (p.kind === 'post_write_crash') {
    process.exit(42);
  }
  if (p.kind === 'malformed_stdout') {
    process.stdout.write('BROKEN_FRAME\\n');
    return;
  }
  if (p.kind === 'timeout') {
    return;
  }
  if (p.kind === 'conflict') {
    process.stdout.write(JSON.stringify({
      id: req.id,
      receipt: { ok: false, code: 'conflict', error: 'Conflict', pid: process.pid },
    }) + '\\n');
    return;
  }
  if (p.kind === 'bad_receipt') {
    process.stdout.write(JSON.stringify({ id: req.id, receipt: { ok: false } }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    id: req.id,
    receipt: { ok: true, pid: process.pid, opId: p.operation_id },
  }) + '\\n');
});
`,
  });

  const tree = makeSurfaceTree(base);
  const surface = {
    file: join(tree.dirA, 'surface.json'),
    base: tree.dirA,
    dir: tree.dirA,
    projectRoot: tree.projectRoot,
    host: 'dsh',
    data: { capabilities: ['command'], command_backend: 'prop-stateful/1' },
  };

  const opGen = gen.oneOf([
    'ok',
    'ok',
    'conflict',
    'bad_receipt',
    'pre_write_kill_then_ok',
    'post_write_crash',
    'malformed_stdout',
    'timeout',
  ]);

  let opCounter = 0;

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: backend.root }, async () => {
    mod.invalidateBackendManifestCache();

    await forAllAsync(
      gen.operations(opGen, { minLength: 3, maxLength: 7 }),
      async (ops) => {
        await mod.shutdownWorkers();
        let currentPid = null;

        for (const kind of ops) {
          opCounter += 1;
          const opId = `op_${opCounter}`;

          if (kind === 'pre_write_kill_then_ok') {
            if (currentPid !== null) {
              try { process.kill(currentPid, 'SIGKILL'); } catch { /* already gone */ }
              assert.equal(await waitForPidDead(currentPid), true);
            }
            const res = await mod.runBrowserCommand(surface, { route: 'state', operation_id: opId, kind: 'ok' });
            assert.equal(res.ok, true, `pre-write dead worker must silently respawn: ${JSON.stringify(res)}`);
            if (currentPid !== null) {
              assert.notEqual(res.pid, currentPid, 'respawned worker must have a new PID');
            }
            currentPid = res.pid;
            assert.equal(readCounts().get(opId), 1);
            continue;
          }

          const callOpts = kind === 'timeout' ? { timeoutMs: currentPid === null ? 400 : 100 } : {};
          const res = await mod.runBrowserCommand(surface, { route: 'save', operation_id: opId, kind }, callOpts);
          const count = readCounts().get(opId) || 0;
          assert.equal(count, 1, `operation ${opId} (${kind}) MUST execute strictly once (no replay), saw ${count}`);

          if (kind === 'ok') {
            assert.equal(res.ok, true);
            if (currentPid !== null) assert.equal(res.pid, currentPid, 'healthy worker must be reused');
            currentPid = res.pid;
          } else if (kind === 'conflict') {
            assert.equal(res.ok, false);
            assert.equal(res.code, 'conflict');
            if (currentPid !== null) assert.equal(res.pid, currentPid, 'domain rejection keeps worker alive');
            currentPid = res.pid;
          } else if (kind === 'bad_receipt') {
            assert.equal(res.ok, false);
            assert.equal(res.code, 'command_invalid_response');
          } else if (kind === 'post_write_crash' || kind === 'malformed_stdout') {
            assert.equal(res.ok, false);
            assert.equal(res.code, 'command_invalid_response');
            if (currentPid !== null) assert.equal(await waitForPidDead(currentPid), true);
            currentPid = null;
          } else if (kind === 'timeout') {
            assert.equal(res.ok, false);
            assert.equal(res.code, 'command_timeout');
            if (currentPid !== null) assert.equal(await waitForPidDead(currentPid), true);
            currentPid = null;
          }
        }
      },
      { runs: 12, name: 'p4-stateful-non-replay' },
    );
  });
});

test('P4: manifest.args expansion, --root prepend parity, --browser isolation, and surface cache keys hold across arbitrary manifests', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-prop-args-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const mod = await import(COMMAND_MOD);
  t.after(async () => { await mod.shutdownWorkers(); });

  const tree = makeSurfaceTree(base);
  const echoWorkerSrc = `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({
    id: req.id,
    receipt: { ok: true, pid: process.pid, argv: process.argv.slice(2) },
  }) + '\\n');
});
`;

  const oneshotSrc = `
import { readFileSync } from 'node:fs';
readFileSync(0, 'utf8');
process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, argv: process.argv.slice(2) }) + '\\n');
`;

  let seq = 0;

  await forAllAsync(
    gen.record({
      subcommand: gen.oneOf([null, 'command', 'serve']),
      targetMode: gen.oneOf(['none', 'root_flag', 'root_eq', 'project_root', 'surface_flag', 'surface_file_eq', 'dir_host']),
      extraFlags: gen.array(gen.oneOf(['--strict', '--profile=fast', '--tag=v2', '--quiet']), { minLength: 0, maxLength: 3 }),
      includeLegacyCmdJson: gen.boolean(),
      includeManifestBrowser: gen.boolean(),
      includeManifestWorkerFlag: gen.boolean(),
      browserOption: gen.boolean(),
    }),
    async (cfg) => {
      seq += 1;
      const workerId = `prop-args-w-${seq}/1`;
      const oneshotId = `prop-args-o-${seq}/1`;
      const rawArgs = [];
      if (cfg.subcommand) rawArgs.push(cfg.subcommand);
      if (cfg.targetMode === 'root_flag') rawArgs.push('--root', '{root}');
      else if (cfg.targetMode === 'root_eq') rawArgs.push('--root={root}');
      else if (cfg.targetMode === 'project_root') rawArgs.push('--project={project_root}');
      else if (cfg.targetMode === 'surface_flag') rawArgs.push('--surface', '{surface}');
      else if (cfg.targetMode === 'surface_file_eq') rawArgs.push('--file={surface_file}', '--base={surface_base}');
      else if (cfg.targetMode === 'dir_host') rawArgs.push('--dir', '{dir}', '--host', '{host}');
      rawArgs.push(...cfg.extraFlags);
      if (cfg.includeLegacyCmdJson) rawArgs.push('--command-json');
      if (cfg.includeManifestBrowser) rawArgs.push('--browser');
      if (cfg.includeManifestWorkerFlag) rawArgs.push('--worker-stdio');

      const workerBackend = makeTrustedBackend(base, {
        rootName: `trusted-${seq}`,
        skillName: `skill-w-${seq}`,
        backendId: workerId,
        workerStdio: true,
        args: rawArgs,
        entrySource: echoWorkerSrc,
      });
      makeTrustedBackend(base, {
        rootName: `trusted-${seq}`,
        skillName: `skill-o-${seq}`,
        backendId: oneshotId,
        workerStdio: false,
        args: rawArgs,
        entrySource: oneshotSrc,
      });

      const makeSurf = (backendId, dir, host) => ({
        file: join(dir, 'surface.json'),
        base: dir,
        dir,
        projectRoot: tree.projectRoot,
        host,
        data: { capabilities: ['command'], command_backend: backendId },
      });
      const surfWA = makeSurf(workerId, tree.dirA, 'dsh');
      const surfWB = makeSurf(workerId, tree.dirB, 'local');
      const surfOA = makeSurf(oneshotId, tree.dirA, 'dsh');
      const surfOB = makeSurf(oneshotId, tree.dirB, 'local');

      await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: workerBackend.root }, async () => {
        mod.invalidateBackendManifestCache();
        const opts = { browser: cfg.browserOption };
        const [resWA, resWB, resOA, resOB] = await Promise.all([
          mod.runBrowserCommand(surfWA, { route: 'state' }, opts),
          mod.runBrowserCommand(surfWB, { route: 'state' }, opts),
          mod.runBrowserCommand(surfOA, { route: 'state' }, opts),
          mod.runBrowserCommand(surfOB, { route: 'state' }, opts),
        ]);
        assert.equal(resWA.ok, true);
        assert.equal(resWB.ok, true);
        assert.equal(resOA.ok, true);
        assert.equal(resOB.ok, true);

        // Differential oracle: worker_stdio non-transport argv must match one-shot expanded argv.
        const stripTransport = (argv) => argv.filter((a) => a !== '--command-json' && a !== '--worker-stdio' && a !== '--browser');
        const expectedSuffix = cfg.browserOption ? ['--worker-stdio', '--browser'] : ['--worker-stdio'];

        for (const [resW, resO, surf] of [[resWA, resOA, surfWA], [resWB, resOB, surfWB]]) {
          assert.equal(resW.argv.includes('--command-json'), false, 'worker_stdio must not pass --command-json');
          assert.deepEqual(resW.argv.slice(-expectedSuffix.length), expectedSuffix);
          assert.deepEqual(
            resW.argv.slice(0, -expectedSuffix.length),
            stripTransport(resO.argv),
            'worker_stdio expanded args must match one-shot manifest.args expansion',
          );
          // No unexpanded placeholders may remain.
          assert.equal(resW.argv.some((a) => /\{(root|project_root|dir|surface|surface_file|surface_base|host)\}/.test(a)), false);
          if (cfg.subcommand) assert.equal(resW.argv.includes(cfg.subcommand), true);
          for (const flag of cfg.extraFlags) assert.equal(resW.argv.includes(flag), true);
          if (cfg.targetMode === 'none' || cfg.targetMode === 'dir_host') {
            assert.equal(resW.argv[0], '--root');
            assert.equal(resW.argv[1], tree.projectRoot);
          }
          if (cfg.targetMode === 'surface_flag') {
            assert.equal(resW.argv.includes('--root'), false, 'explicit {surface} target must not prepend --root');
            assert.equal(resW.argv.includes(surf.file), true);
          }
        }

        const sameArgs = JSON.stringify(resWA.argv) === JSON.stringify(resWB.argv);
        if (sameArgs) {
          assert.equal(resWA.pid, resWB.pid, 'identical expanded worker args must share 1 worker PID');
        } else {
          assert.notEqual(resWA.pid, resWB.pid, 'surface-dependent expanded args must isolate worker cache entries');
        }
      });

      await mod.shutdownWorkers();
    },
    { runs: 16, name: 'p4-manifest-args-worker-stdio' },
  );
});

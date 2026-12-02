import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const CORE = fileURLToPath(new URL('../', import.meta.url));
const COMMAND_MOD = pathToFileURL(join(CORE, 'scripts', 'lib', 'review-command.mjs')).href;
const HOST = join(CORE, 'scripts', 'serve-review.mjs');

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
  skillName = 'worker-skill',
  backendId = 'worker-test/1',
  workerStdio,
  args,
  maxInputBytes,
  entryName = 'worker.mjs',
  entrySource,
} = {}) {
  const root = join(base, rootName);
  const skillDir = join(root, skillName);
  mkdirSync(skillDir, { recursive: true });
  const entryPath = join(skillDir, entryName);
  writeFileSync(entryPath, entrySource ?? 'process.stdout.write(JSON.stringify({ ok: true }) + "\\n");\n', 'utf8');
  const manifest = {
    contract: 'review-backend/1',
    backend_id: backendId,
    runner: 'node',
    entry: entryName,
    model_only_routes: ['claim', 'patch', 'complete'],
    ...(args !== undefined ? { args } : {}),
    ...(maxInputBytes !== undefined ? { max_input_bytes: maxInputBytes } : {}),
    ...(workerStdio !== undefined ? { worker_stdio: workerStdio } : {}),
  };
  const manifestPath = join(skillDir, 'review-backend.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return { root, skillDir, entryPath, manifestPath };
}

test('resolveBackendManifest caches by (backendId, rootSet) + manifest stat and supports invalidation', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-cache-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const first = makeTrustedBackend(base, {
    rootName: 'root-a',
    skillName: 'zzz-orig',
    backendId: 'cached-test/1',
    entryName: 'orig.mjs',
    maxInputBytes: 1024,
  });

  const mod = await import(COMMAND_MOD);
  assert.equal(typeof mod.invalidateBackendManifestCache, 'function', 'must export invalidateBackendManifestCache helper');

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: first.root }, async () => {
    mod.invalidateBackendManifestCache();
    const m1 = mod.resolveBackendManifest('cached-test/1');
    assert.ok(m1);
    assert.equal(m1.entry, first.entryPath);
    assert.equal(m1.maxInputBytes, 1024);

    // Plant an alphabetically earlier skill with the same backend_id in root-a.
    // A cache hit must skip directory re-scans and keep returning zzz-orig until invalidated.
    const shadow = makeTrustedBackend(base, {
      rootName: 'root-a',
      skillName: 'aaa-shadow',
      backendId: 'cached-test/1',
      entryName: 'shadow.mjs',
      maxInputBytes: 2048,
    });

    const m2 = mod.resolveBackendManifest('cached-test/1');
    assert.equal(m2.entry, first.entryPath, 'cached lookup must not re-scan root directory');

    // Changing manifest stat/mtime invalidates the entry automatically.
    const updatedManifest = JSON.parse(readFileSync(first.manifestPath, 'utf8'));
    updatedManifest.max_input_bytes = 4096;
    writeFileSync(first.manifestPath, JSON.stringify(updatedManifest, null, 2), 'utf8');
    const future = new Date(Date.now() + 5000);
    utimesSync(first.manifestPath, future, future);

    const m3 = mod.resolveBackendManifest('cached-test/1');
    assert.equal(m3.entry, shadow.entryPath, 'manifest mtime/stat change must trigger re-discovery');
    assert.equal(m3.maxInputBytes, 2048);

    // Deleting the cached manifest invalidates the stale entry and re-discovers zzz-orig.
    rmSync(shadow.skillDir, { recursive: true, force: true });
    const m4 = mod.resolveBackendManifest('cached-test/1');
    assert.equal(m4.entry, first.entryPath, 'deleted cached manifest must fall back via re-scan');
    assert.equal(m4.maxInputBytes, 4096);

    // Explicit invalidateBackendManifestCache() + { refresh: true } also re-scans cleanly.
    const shadow2 = makeTrustedBackend(base, {
      rootName: 'root-a',
      skillName: 'aaa-shadow2',
      backendId: 'cached-test/1',
      entryName: 'shadow2.mjs',
    });
    assert.equal(mod.resolveBackendManifest('cached-test/1').entry, first.entryPath);
    mod.invalidateBackendManifestCache('cached-test/1');
    assert.equal(mod.resolveBackendManifest('cached-test/1').entry, shadow2.entryPath);

    rmSync(shadow2.skillDir, { recursive: true, force: true });
    const m5 = mod.resolveBackendManifest('cached-test/1', { refresh: true });
    assert.equal(m5.entry, first.entryPath);

    rmSync(first.skillDir, { recursive: true, force: true });
    assert.equal(mod.resolveBackendManifest('cached-test/1'), null, 'when all providers are deleted, resolve returns null');
  });

  // Different rootSet gets its own cache key and does not collide with root-a.
  const other = makeTrustedBackend(base, {
    rootName: 'root-b',
    skillName: 'other-skill',
    backendId: 'cached-test/1',
    entryName: 'other.mjs',
  });

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: other.root }, async () => {
    const mb = mod.resolveBackendManifest('cached-test/1');
    assert.equal(mb.entry, other.entryPath);
  });
});

const ECHO_WORKER_SOURCE = `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.payload?.fixture_mode === 'boom') {
    process.exit(42);
  }
  if (req.payload?.fixture_mode === 'bad_receipt') {
    process.stdout.write(JSON.stringify({ id: req.id, receipt: { ok: false } }) + '\\n');
    return;
  }
  if (req.payload?.fixture_mode === 'conflict') {
    process.stdout.write(JSON.stringify({
      id: req.id,
      receipt: { ok: false, code: 'conflict', error: 'Conflict', operation_id: req.payload.operation_id },
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    id: req.id,
    receipt: {
      ok: true,
      pid: process.pid,
      argv: process.argv.slice(2),
      env: req.env,
      payload: req.payload,
    },
  }) + '\\n');
});
`;

function makeSurfaceTree(base, name = 'project') {
  const projectRoot = join(base, name);
  const dirA = join(projectRoot, 'review-a');
  const dirB = join(projectRoot, 'review-b');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  return { projectRoot, dirA, dirB };
}

test('worker_stdio: true reuses a single lazy long-lived worker per (backendId, projectRoot, browser) and retains --command-json fallback', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-worker-reuse-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const mod = await import(COMMAND_MOD);
  t.after(async () => { await mod.shutdownWorkers?.(); });

  const workerBackend = makeTrustedBackend(base, {
    rootName: 'trusted',
    skillName: 'stdio-worker',
    backendId: 'stdio-worker/1',
    workerStdio: true,
    args: ['--command-json', '--browser'],
    entryName: 'stdio-worker.mjs',
    entrySource: ECHO_WORKER_SOURCE,
  });

  const legacyBackend = makeTrustedBackend(base, {
    rootName: 'trusted',
    skillName: 'legacy-oneshot',
    backendId: 'legacy-oneshot/1',
    workerStdio: false,
    args: ['--command-json', '--browser'],
    entryName: 'oneshot.mjs',
    entrySource: `
import { readFileSync } from 'node:fs';
const payload = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, argv: process.argv.slice(2), payload }) + '\\n');
`,
  });

  const tree1 = makeSurfaceTree(base, 'proj-1');
  const tree2 = makeSurfaceTree(base, 'proj-2');

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: workerBackend.root }, async () => {
    mod.invalidateBackendManifestCache();
    const surfaceA = {
      file: join(tree1.dirA, 'surface.json'),
      base: tree1.dirA,
      dir: tree1.dirA,
      projectRoot: tree1.projectRoot,
      host: 'dsh',
      data: { capabilities: ['command'], command_backend: 'stdio-worker/1' },
    };
    const surfaceB = {
      file: join(tree1.dirB, 'surface.json'),
      base: tree1.dirB,
      dir: tree1.dirB,
      projectRoot: tree1.projectRoot,
      host: 'local',
      data: { capabilities: ['command'], command_backend: 'stdio-worker/1' },
    };
    const surfaceOtherRoot = {
      file: join(tree2.dirA, 'surface.json'),
      base: tree2.dirA,
      dir: tree2.dirA,
      projectRoot: tree2.projectRoot,
      host: 'dsh',
      data: { capabilities: ['command'], command_backend: 'stdio-worker/1' },
    };

    const r1 = await mod.runBrowserCommand(surfaceA, { route: 'open', seq: 1 });
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.argv, ['--root', tree1.projectRoot, '--worker-stdio', '--browser']);
    assert.equal(r1.env.PLANNERS_PROJECT_ROOT, tree1.projectRoot);
    assert.equal(r1.env.PLANNERS_SURFACE_DIR, tree1.dirA);
    assert.equal(r1.env.PLANNERS_SURFACE_FILE, surfaceA.file);
    assert.equal(r1.env.PLANNERS_REVIEW_HOST, 'dsh');

    // Concurrent + sequential calls on same (backendId, projectRoot, browser) reuse exact same PID,
    // even when different surfaces under the same projectRoot supply different env fields.
    const [r2, r3] = await Promise.all([
      mod.runBrowserCommand(surfaceA, { route: 'state', seq: 2 }),
      mod.runBrowserCommand(surfaceB, { route: 'state', seq: 3 }),
    ]);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    assert.equal(r2.pid, r1.pid, 'sequential/concurrent calls must reuse same worker PID');
    assert.equal(r3.pid, r1.pid, 'same projectRoot with different surface must share worker PID');
    assert.equal(r2.env.PLANNERS_SURFACE_DIR, tree1.dirA);
    assert.equal(r3.env.PLANNERS_SURFACE_DIR, tree1.dirB);
    assert.equal(r3.env.PLANNERS_REVIEW_HOST, 'local');

    // Domain ok:false receipt passes through intact without crashing the worker.
    const conflict = await mod.runBrowserCommand(surfaceA, { route: 'save', operation_id: 'op_1', fixture_mode: 'conflict' });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'conflict');
    const r4 = await mod.runBrowserCommand(surfaceA, { route: 'state', seq: 4 });
    assert.equal(r4.pid, r1.pid, 'domain rejection must keep worker alive');

    // Different projectRoot gets its own worker PID.
    const otherRes = await mod.runBrowserCommand(surfaceOtherRoot, { route: 'open', seq: 5 });
    assert.equal(otherRes.ok, true);
    assert.notEqual(otherRes.pid, r1.pid, 'different projectRoot must use a separate worker');

    // Non-worker_stdio backend retains one-shot --command-json fallback (fresh PID per call).
    const legacySurface = {
      file: join(tree1.dirA, 'legacy.json'),
      base: tree1.dirA,
      dir: tree1.dirA,
      projectRoot: tree1.projectRoot,
      host: 'dsh',
      data: { capabilities: ['command'], command_backend: 'legacy-oneshot/1' },
    };
    const l1 = await mod.runBrowserCommand(legacySurface, { route: 'open', seq: 1 });
    const l2 = await mod.runBrowserCommand(legacySurface, { route: 'open', seq: 2 });
    assert.equal(l1.ok, true);
    assert.equal(l2.ok, true);
    assert.deepEqual(l1.argv, ['--root', tree1.projectRoot, '--command-json', '--browser']);
    assert.notEqual(l1.pid, l2.pid, 'worker_stdio: false must spawn one-shot processes');
    assert.equal(legacyBackend.entryPath.endsWith('oneshot.mjs'), true);
  });
});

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
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

test('worker auto-respawns after forced kill (mid-idle and immediate race) and fails cleanly on persistent crash', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-worker-respawn-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const mod = await import(COMMAND_MOD);
  t.after(async () => { await mod.shutdownWorkers(); });

  const backend = makeTrustedBackend(base, {
    rootName: 'trusted',
    skillName: 'respawn-worker',
    backendId: 'respawn-worker/1',
    workerStdio: true,
    entryName: 'worker.mjs',
    entrySource: ECHO_WORKER_SOURCE,
  });
  const tree = makeSurfaceTree(base);
  const surface = {
    file: join(tree.dirA, 'surface.json'),
    base: tree.dirA,
    dir: tree.dirA,
    projectRoot: tree.projectRoot,
    host: 'dsh',
    data: { capabilities: ['command'], command_backend: 'respawn-worker/1' },
  };

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: backend.root }, async () => {
    mod.invalidateBackendManifestCache();

    // 1. Kill while idle and wait for child death -> next call spawns fresh worker.
    const r1 = await mod.runBrowserCommand(surface, { route: 'state', step: 1 });
    assert.equal(r1.ok, true);
    process.kill(r1.pid, 'SIGKILL');
    assert.equal(await waitForPidDead(r1.pid), true, 'killed worker should be dead');

    const r2 = await mod.runBrowserCommand(surface, { route: 'state', step: 2 });
    assert.equal(r2.ok, true);
    assert.notEqual(r2.pid, r1.pid, 'respawned worker must have new PID');

    // 2. Kill and IMMEDIATELY invoke runBrowserCommand (racing close event / EPIPE) -> single transparent respawn+retry.
    process.kill(r2.pid, 'SIGKILL');
    const r3 = await mod.runBrowserCommand(surface, { route: 'state', step: 3 });
    assert.equal(r3.ok, true, `expected transparent respawn+retry after immediate kill, got: ${JSON.stringify(r3)}`);
    assert.notEqual(r3.pid, r2.pid);

    // 3. Persistent crash on request returns command_invalid_response without infinite retry.
    const crashed = await mod.runBrowserCommand(surface, { route: 'state', fixture_mode: 'boom' });
    assert.equal(crashed.ok, false);
    assert.equal(crashed.code, 'command_invalid_response');

    // Subsequent normal request recovers cleanly.
    const r4 = await mod.runBrowserCommand(surface, { route: 'state', step: 4 });
    assert.equal(r4.ok, true);
  });
});

test('worker exits gracefully on configurable idle timeout without leaking zombies and respawns lazily', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-worker-idle-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const mod = await import(COMMAND_MOD);
  t.after(async () => { await mod.shutdownWorkers(); });

  const lifecycleLog = join(base, 'lifecycle.jsonl');
  const backend = makeTrustedBackend(base, {
    rootName: 'trusted',
    skillName: 'idle-worker',
    backendId: 'idle-worker/1',
    workerStdio: true,
    entryName: 'worker.mjs',
    entrySource: `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const logPath = ${JSON.stringify(lifecycleLog)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: req.id, receipt: { ok: true, pid: process.pid } }) + '\\n');
});
rl.on('close', () => {
  appendFileSync(logPath, JSON.stringify({ event: 'stdin_eof', pid: process.pid }) + '\\n');
  process.exit(0);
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
    data: { capabilities: ['command'], command_backend: 'idle-worker/1' },
  };

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: backend.root, PLANNERS_REVIEW_WORKER_IDLE_MS: '80' }, async () => {
    mod.invalidateBackendManifestCache();
    const r1 = await mod.runBrowserCommand(surface, { route: 'state' });
    assert.equal(r1.ok, true);
    assert.equal(isPidAlive(r1.pid), true);

    assert.equal(await waitForPidDead(r1.pid, 3000), true, 'worker must exit after idle timeout');
    const events = readFileSync(lifecycleLog, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(events, [{ event: 'stdin_eof', pid: r1.pid }], 'worker must exit via graceful stdin EOF');

    // Lazy respawn on next request after idle exit.
    const r2 = await mod.runBrowserCommand(surface, { route: 'state' }, { workerIdleMs: 5000 });
    assert.equal(r2.ok, true);
    assert.notEqual(r2.pid, r1.pid);
  });
});

test('serve-review.mjs reuses worker across high-frequency requests and shuts down workers cleanly on SIGTERM', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-host-worker-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const lifecycleLog = join(base, 'host-worker-lifecycle.jsonl');
  const backend = makeTrustedBackend(base, {
    rootName: 'trusted',
    skillName: 'host-worker',
    backendId: 'host-worker/1',
    workerStdio: true,
    entryName: 'worker.mjs',
    entrySource: `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const logPath = ${JSON.stringify(lifecycleLog)};
appendFileSync(logPath, JSON.stringify({ event: 'spawn', pid: process.pid }) + '\\n');
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({
    id: req.id,
    receipt: { ok: true, pid: process.pid, seq: req.payload.seq, host: req.env.PLANNERS_REVIEW_HOST },
  }) + '\\n');
});
rl.on('close', () => {
  appendFileSync(logPath, JSON.stringify({ event: 'stdin_eof', pid: process.pid }) + '\\n');
  process.exit(0);
});
`,
  });

  const projectRoot = join(base, 'project');
  const dir = join(projectRoot, 'review');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html>\n{{REVIEW_BRIDGE}}\n', 'utf8');
  const surfacePath = join(dir, 'review-surface.json');
  writeFileSync(surfacePath, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'demo/worker-host',
    title: 'Worker Host',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    wake: { mode: 'steer', text: '{unit}' },
    capabilities: ['command'],
    command_backend: 'host-worker/1',
  }), 'utf8');

  const child = spawn(process.execPath, [HOST, surfacePath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PLANNERS_REVIEW_SKILL_ROOTS: backend.root },
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    await exited.catch(() => {});
  });

  const origin = await new Promise((done, fail) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => fail(new Error(`host timeout: ${stderr}`)), 10000);
    child.stderr.on('data', (c) => { stderr += c; });
    child.stdout.on('data', (c) => {
      stdout += c;
      const m = /"url":\s*"([^"]+)"/.exec(stdout);
      if (m) { clearTimeout(timer); done(new URL(m[1]).origin); }
    });
  });

  const results = await Promise.all(
    Array.from({ length: 20 }, (_, seq) => fetch(`${origin}/__review/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ route: 'state', seq }),
    }).then((r) => r.json())),
  );

  assert.equal(results.every((r) => r.ok && r.host === 'local'), true);
  const pids = new Set(results.map((r) => r.pid));
  assert.equal(pids.size, 1, 'all concurrent HTTP commands must share 1 worker PID');
  const workerPid = results[0].pid;

  // SIGTERM must cleanly shut down both serve-review.mjs and its worker via shutdownWorkers().
  child.kill('SIGTERM');
  const [code] = await exited;
  assert.equal(code, 0);
  assert.equal(await waitForPidDead(workerPid, 2000), true, 'worker must exit when serve-review receives SIGTERM');

  const events = readFileSync(lifecycleLog, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events, [
    { event: 'spawn', pid: workerPid },
    { event: 'stdin_eof', pid: workerPid },
  ], 'serve-review shutdown must trigger graceful worker stdin EOF');
});

test('serve-review.mjs escalates to kill stubborn worker on SIGINT and /__review/shutdown without leaking', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-host-stubborn-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const backend = makeTrustedBackend(base, {
    rootName: 'trusted',
    skillName: 'stubborn-worker',
    backendId: 'stubborn-worker/1',
    workerStdio: true,
    entryName: 'worker.mjs',
    entrySource: `
import { createInterface } from 'node:readline';
// Deliberately keep event loop alive and ignore stdin EOF so only host shutdownWorkers() kills it.
setInterval(() => {}, 1000);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: req.id, receipt: { ok: true, pid: process.pid } }) + '\\n');
});
`,
  });

  const projectRoot = join(base, 'project');
  const dir = join(projectRoot, 'review');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html>\n{{REVIEW_BRIDGE}}\n', 'utf8');
  const surfacePath = join(dir, 'review-surface.json');
  writeFileSync(surfacePath, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'demo/stubborn-host',
    title: 'Stubborn Host',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    wake: { mode: 'steer', text: '{unit}' },
    capabilities: ['command'],
    command_backend: 'stubborn-worker/1',
  }), 'utf8');

  const start = async () => {
    const child = spawn(process.execPath, [HOST, surfacePath, '--port', '0', '--no-open'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PLANNERS_REVIEW_SKILL_ROOTS: backend.root },
    });
    const exited = once(child, 'exit');
    t.after(async () => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      await exited.catch(() => {});
    });
    const origin = await new Promise((done, fail) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => fail(new Error(`host timeout: ${stderr}`)), 10000);
      child.stderr.on('data', (c) => { stderr += c; });
      child.stdout.on('data', (c) => {
        stdout += c;
        const m = /"url":\s*"([^"]+)"/.exec(stdout);
        if (m) { clearTimeout(timer); done(new URL(m[1]).origin); }
      });
    });
    return { child, exited, origin };
  };

  // 1. SIGINT kills stubborn worker
  const h1 = await start();
  const r1 = await (await fetch(`${h1.origin}/__review/command`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ route: 'state' }),
  })).json();
  assert.equal(r1.ok, true);
  h1.child.kill('SIGINT');
  const [c1] = await h1.exited;
  assert.equal(c1, 0);
  assert.equal(await waitForPidDead(r1.pid, 2000), true, 'stubborn worker must not leak after SIGINT');

  // 2. /__review/shutdown kills stubborn worker
  const h2 = await start();
  const r2 = await (await fetch(`${h2.origin}/__review/command`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ route: 'state' }),
  })).json();
  assert.equal(r2.ok, true);
  const shutRes = await fetch(`${h2.origin}/__review/shutdown`);
  assert.equal(shutRes.status, 200);
  const [c2] = await h2.exited;
  assert.equal(c2, 0);
  assert.equal(await waitForPidDead(r2.pid, 2000), true, 'stubborn worker must not leak after /__review/shutdown');
});

test('worker enforces timeout, output limit, invalid JSON, browser flag isolation, and pre-spawn security checks', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-worker-guards-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const mod = await import(COMMAND_MOD);
  t.after(async () => { await mod.shutdownWorkers(); });

  const spawnLog = join(base, 'spawns.jsonl');
  const backend = makeTrustedBackend(base, {
    rootName: 'trusted',
    skillName: 'guarded-worker',
    backendId: 'guarded-worker/1',
    workerStdio: true,
    maxInputBytes: 512,
    entryName: 'worker.mjs',
    entrySource: `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + '\\n');
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const mode = req.payload?.fixture_mode;
  if (mode === 'hang') return;
  if (mode === 'nonjson') {
    process.stdout.write('NOT_JSON\\n');
    return;
  }
  if (mode === 'bad_receipt') {
    process.stdout.write(JSON.stringify({ id: req.id, receipt: { ok: false } }) + '\\n');
    return;
  }
  if (mode === 'overflow') {
    process.stdout.write(JSON.stringify({ id: req.id, receipt: { ok: true, pad: 'x'.repeat(5 * 1024 * 1024) } }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, receipt: { ok: true, pid: process.pid, argv: process.argv.slice(2) } }) + '\\n');
});
`,
  });

  // Invalid worker_stdio type in manifest must be rejected.
  makeTrustedBackend(base, {
    rootName: 'trusted',
    skillName: 'bad-worker-flag',
    backendId: 'bad-flag/1',
    workerStdio: 'yes',
  });

  const tree = makeSurfaceTree(base);
  const surface = {
    file: join(tree.dirA, 'surface.json'),
    base: tree.dirA,
    dir: tree.dirA,
    projectRoot: tree.projectRoot,
    host: 'dsh',
    data: { capabilities: ['command'], command_backend: 'guarded-worker/1' },
  };

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: backend.root }, async () => {
    mod.invalidateBackendManifestCache();
    assert.equal(mod.resolveBackendManifest('bad-flag/1'), null, 'non-boolean worker_stdio must be rejected');

    // Pre-spawn guards must reject without spawning worker.
    assert.equal((await mod.runBrowserCommand(surface, { route: 'claim' })).code, 'command_operation');
    assert.equal((await mod.runBrowserCommand(surface, { route: 'state', author: 'model' })).code, 'browser_author');
    assert.equal((await mod.runBrowserCommand(surface, { route: 'state', root: '/tmp' })).code, 'command_override');
    assert.equal((await mod.runBrowserCommand(surface, { route: 'state', pad: 'x'.repeat(600) })).code, 'command_input_limit');
    assert.equal(existsSync(spawnLog), false, 'blocked commands must never spawn worker');

    // Separate worker keys for browser: true vs browser: false.
    const rb = await mod.runBrowserCommand(surface, { route: 'state' });
    const rm = await mod.runBrowserCommand(surface, { route: 'state' }, { browser: false });
    assert.equal(rb.ok, true);
    assert.equal(rm.ok, true);
    assert.notEqual(rb.pid, rm.pid);
    assert.equal(rb.argv.includes('--browser'), true);
    assert.equal(rm.argv.includes('--browser'), false);

    // Invalid receipt envelope keeps worker usable.
    const badEnv = await mod.runBrowserCommand(surface, { route: 'state', fixture_mode: 'bad_receipt' });
    assert.equal(badEnv.code, 'command_invalid_response');

    // Non-JSON stdout kills broken worker and next request recovers cleanly.
    const nonJson = await mod.runBrowserCommand(surface, { route: 'state', fixture_mode: 'nonjson' });
    assert.equal(nonJson.code, 'command_invalid_response');
    const afterNonJson = await mod.runBrowserCommand(surface, { route: 'state' });
    assert.equal(afterNonJson.ok, true);
    assert.notEqual(afterNonJson.pid, rb.pid);

    // Output limit kills worker and returns command_output_limit.
    const over = await mod.runBrowserCommand(surface, { route: 'state', fixture_mode: 'overflow' });
    assert.equal(over.code, 'command_output_limit');

    // Timeout kills stalled worker and returns command_timeout.
    const timedOut = await mod.runBrowserCommand(surface, { route: 'state', fixture_mode: 'hang' }, { timeoutMs: 80 });
    assert.equal(timedOut.code, 'command_timeout');
  });
});

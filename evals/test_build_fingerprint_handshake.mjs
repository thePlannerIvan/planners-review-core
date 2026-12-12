import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import * as seamCore from '../scripts/lib/review-seam-core.mjs';

const CORE_SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  let playwright = null;
  try {
    playwright = require('playwright');
  } catch {
    const root = spawnSync('npm', ['root', '-g'], { encoding: 'utf8' }).stdout.trim();
    if (root) {
      try {
        playwright = createRequire(join(root, 'noop.js'))('playwright');
      } catch { /* unavailable */ }
    }
  }
  if (!playwright) return { available: false, reason: 'Playwright not installed locally or globally' };
  const executable = playwright.chromium.executablePath();
  if (!executable) return { available: false, reason: 'Playwright Chromium executable not installed' };
  return { available: true, playwright };
}

test('Slice 1: build fingerprint tracker pins loadedBuildHash once, stays clean on touch/runtime jsonl, and flags in-place edit, atomic rename, or new backend module as staleHost', (t) => {
  assert.equal(seamCore.STALE_HOST_CODE, 'STALE_HOST_RESTART_REQUIRED');
  assert.match(seamCore.STALE_HOST_REASON, /当前宿主仍运行旧版本/);
  assert.match(seamCore.STALE_HOST_REASON, /请先重启侧栏\/宿主再编辑/);

  const base = realpathSync(mkdtempSync(join(tmpdir(), 'build-fp-slice1-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const hostFile = join(base, 'host-kernel.mjs');
  const skillDir = join(base, 'note-skill');
  const scriptsDir = join(skillDir, 'scripts');
  const libDir = join(scriptsDir, 'lib');
  mkdirSync(libDir, { recursive: true });

  const manifestPath = join(skillDir, 'review-backend.json');
  const entryPath = join(scriptsDir, 'entry.mjs');
  const helperPath = join(libDir, 'router.mjs');

  writeFileSync(hostFile, 'export const kernelVersion = 1;\n', 'utf8');
  writeFileSync(manifestPath, JSON.stringify({ contract: 'review-backend/1', backend_id: 'demo/1', runner: 'node', entry: 'scripts/entry.mjs' }), 'utf8');
  writeFileSync(entryPath, 'import "./lib/router.mjs";\nexport const v = 1;\n', 'utf8');
  writeFileSync(helperPath, 'export const route = "v1";\n', 'utf8');

  const tracker = seamCore.createBuildFingerprintTracker();
  tracker.pinFile(hostFile);
  tracker.pinBackend('demo/1', { manifestPath, entryPath });

  // 1) Initial steady state: loadedBuildHash === diskBuildHash, staleHost === false
  const initial = tracker.check({ backendScopes: ['demo/1'] });
  assert.equal(initial.staleHost, false);
  assert.equal(initial.staleReason, '');
  assert.match(initial.loadedBuildHash, /^[0-9a-f]{64}$/);
  assert.equal(initial.diskBuildHash, initial.loadedBuildHash);

  // Re-pinning after startup MUST NOT overwrite loadedBuildHash
  writeFileSync(hostFile, 'export const kernelVersion = 2;\n', 'utf8');
  tracker.pinFile(hostFile);
  const afterKernelEdit = tracker.check({ backendScopes: ['demo/1'] });
  assert.equal(afterKernelEdit.staleHost, true);
  assert.equal(afterKernelEdit.loadedBuildHash, initial.loadedBuildHash, 'loadedBuildHash must stay fixed to startup bytes');
  assert.notEqual(afterKernelEdit.diskBuildHash, afterKernelEdit.loadedBuildHash);
  assert.equal(afterKernelEdit.staleReason, seamCore.STALE_HOST_REASON);

  // Restoring identical bytes returns to clean state; touching mtime with identical bytes stays clean
  writeFileSync(hostFile, 'export const kernelVersion = 1;\n', 'utf8');
  const future = new Date(Date.now() + 10_000);
  utimesSync(hostFile, future, future);
  const afterTouchSameBytes = tracker.check({ backendScopes: ['demo/1'] });
  assert.equal(afterTouchSameBytes.staleHost, false);
  assert.equal(afterTouchSameBytes.diskBuildHash, initial.loadedBuildHash);

  // Writing non-code runtime logs (.jsonl / .tmp / __pycache__) inside scripts/ must NOT cause false positives
  writeFileSync(join(scriptsDir, 'entry.jsonl'), '{"call":1}\n', 'utf8');
  mkdirSync(join(scriptsDir, '__pycache__'), { recursive: true });
  writeFileSync(join(scriptsDir, '__pycache__', 'store.cpython-312.pyc'), 'bytecode', 'utf8');
  const afterRuntimeLogs = tracker.check({ backendScopes: ['demo/1'] });
  assert.equal(afterRuntimeLogs.staleHost, false);

  // Atomic rename replacement of a backend lib helper (scripts/lib/router.mjs) MUST trigger staleHost: true
  const tmpReplacement = join(libDir, '.router.mjs.tmp');
  writeFileSync(tmpReplacement, 'export const route = "v2-updated";\n', 'utf8');
  renameSync(tmpReplacement, helperPath);
  const afterAtomicHelperUpdate = tracker.check({ backendScopes: ['demo/1'] });
  assert.equal(afterAtomicHelperUpdate.staleHost, true);
  assert.notEqual(afterAtomicHelperUpdate.diskBuildHash, afterAtomicHelperUpdate.loadedBuildHash);

  const failure = seamCore.staleHostFailure(afterAtomicHelperUpdate);
  assert.deepEqual(failure, {
    ok: false,
    code: 'STALE_HOST_RESTART_REQUIRED',
    staleHost: true,
    loadedBuildHash: afterAtomicHelperUpdate.loadedBuildHash,
    diskBuildHash: afterAtomicHelperUpdate.diskBuildHash,
    error: seamCore.STALE_HOST_REASON,
  });

  // Read-only vs mutating command payload classification (driven solely by backendSpec.read_only_commands; fail-closed without spec)
  assert.equal(seamCore.isReadOnlyCommandPayload({ route: 'open' }), false, 'must fail-closed when backendSpec has no read_only_commands');
  assert.equal(seamCore.isReadOnlyCommandPayload({ op: 'state' }, {}), false, 'must fail-closed on empty backendSpec');
  const sampleBackendSpec = {
    read_only_commands: {
      keys: ['verb', 'mode'],
      values: ['inspect', 'snapshot'],
    },
  };
  assert.equal(seamCore.isReadOnlyCommandPayload({ verb: 'inspect' }, sampleBackendSpec), true);
  assert.equal(seamCore.isReadOnlyCommandPayload({ mode: 'snapshot', target: 'p1' }, sampleBackendSpec), true);
  assert.equal(seamCore.isReadOnlyCommandPayload({ verb: 'mutate', body: { content: 'hi' } }, sampleBackendSpec), false);
  assert.equal(seamCore.isReadOnlyCommandPayload({ verb: 'inspect', mode: 'mutate' }, sampleBackendSpec), false);
  assert.equal(seamCore.isReadOnlyCommandPayload({ unrelated: 'inspect' }, sampleBackendSpec), false);
  assert.equal(seamCore.isReadOnlyCommandPayload({}, sampleBackendSpec), false);

  // ADR-0001 guard: neither review-seam-core.mjs nor review-bridge.js may hardcode downstream business keys/actions
  const seamSrc = readFileSync(join(CORE_SOURCE, 'scripts', 'lib', 'review-seam-core.mjs'), 'utf8');
  const bridgeAssetSrc = readFileSync(join(CORE_SOURCE, 'assets', 'review-bridge.js'), 'utf8');
  for (const [label, src] of [['review-seam-core.mjs', seamSrc], ['review-bridge.js', bridgeAssetSrc]]) {
    assert.equal(src.includes('READ_ONLY_COMMAND_ACTIONS'), false, `${label} must not hardcode READ_ONLY_COMMAND_ACTIONS`);
    assert.doesNotMatch(src, /['"](?:suggestions|notes|heartbeat|list_assets)['"]/, `${label} must not hardcode downstream business routes`);
    assert.doesNotMatch(src, /payload\.(?:route|op)\b/, `${label} must not hardcode payload.route or payload.op`);
  }
});

async function spawnIsolatedLocalHost(t, { coreDir, surfacePath, env = {} }) {
  const hostScript = join(coreDir, 'scripts', 'serve-review.mjs');
  const child = spawn(process.execPath, [hostScript, surfacePath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    await exited.catch(() => {});
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`serve-review timeout:\n${stdout}\n${stderr}`)), 10000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      fail(new Error(`serve-review exited ${code}:\n${stdout}\n${stderr}`));
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const m = /\{[\s\S]*"url"\s*:\s*"[^"]+"[\s\S]*\}/.exec(stdout);
      if (m) {
        try {
          const info = JSON.parse(m[0]);
          clearTimeout(timer);
          done({ child, exited, info, origin: new URL(info.url).origin });
        } catch { /* wait for full JSON */ }
      }
    });
  });
}

test('Slice 2: Local Host pins core & command backend build hashes at startup and blocks all writes with 409 STALE_HOST_RESTART_REQUIRED once disk modules drift', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'build-fp-slice2-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  // Copy core into temp sandbox so we can mutate core/backend scripts on disk safely
  const coreCopy = join(base, '00-system', 'planners-review-core');
  cpSync(CORE_SOURCE, coreCopy, { recursive: true });

  const skillRoot = join(base, 'trusted-skills');
  const backendDir = join(skillRoot, 'demo-note');
  mkdirSync(join(backendDir, 'scripts', 'lib'), { recursive: true });
  const backendExecLog = join(base, 'backend-exec.jsonl');
  const backendHelper = join(backendDir, 'scripts', 'lib', 'logic.mjs');
  const backendEntry = join(backendDir, 'scripts', 'worker.mjs');

  writeFileSync(backendHelper, 'export const VERSION = "v1";\n', 'utf8');
  writeFileSync(backendEntry, `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { VERSION } from './lib/logic.mjs';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  appendFileSync(${JSON.stringify(backendExecLog)}, JSON.stringify(req.payload) + '\\n');
  process.stdout.write(JSON.stringify({
    id: req.id,
    receipt: { ok: true, version: VERSION, route: req.payload.route },
  }) + '\\n');
});
`, 'utf8');
  writeFileSync(join(backendDir, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1',
    backend_id: 'demo-note/1',
    runner: 'node',
    entry: 'scripts/worker.mjs',
    worker_stdio: true,
    model_only_routes: ['claim'],
    read_only_commands: {
      keys: ['route'],
      values: ['open'],
    },
  }, null, 2), 'utf8');

  const projectRoot = join(base, 'project');
  const reviewDir = join(projectRoot, 'review');
  mkdirSync(reviewDir, { recursive: true });
  writeFileSync(join(reviewDir, 'index.html'), '<!doctype html><html><body>\n{{REVIEW_BRIDGE}}\n</body></html>\n', 'utf8');
  const surfacePath = join(reviewDir, 'review-surface.json');
  writeFileSync(surfacePath, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'demo/stale-check',
    title: 'Stale Host Check',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'out/feedback.json',
    draft: 'out/draft.json',
    capabilities: ['draft', 'asset-upload', 'command'],
    command_backend: 'demo-note/1',
    wake: { mode: 'queue', text: '{unit} 已提交' },
  }, null, 2), 'utf8');

  const host = await spawnIsolatedLocalHost(t, {
    coreDir: coreCopy,
    surfacePath,
    env: { PLANNERS_REVIEW_SKILL_ROOTS: skillRoot },
  });

  // 1) Healthy baseline: staleHost === false, writes & commands succeed
  const caps1 = await (await fetch(`${host.origin}/__review/capabilities`)).json();
  assert.equal(caps1.staleHost, false);
  assert.match(caps1.loadedBuildHash, /^[0-9a-f]{64}$/);
  assert.equal(caps1.diskBuildHash, caps1.loadedBuildHash);
  assert.deepEqual(caps1.readOnlyCommands, { keys: ['route'], values: ['open'] });

  const ver1 = await (await fetch(`${host.origin}/__review/version`)).json();
  assert.equal(ver1.staleHost, false);

  const okCmd = await fetch(`${host.origin}/__review/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ route: 'sync', body: { text: 'v1-good' } }),
  });
  assert.equal(okCmd.status, 200);
  assert.equal((await okCmd.json()).ok, true);

  const okDraft = await fetch(`${host.origin}/__review/draft`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'good-draft' }),
  });
  assert.equal(okDraft.status, 200);

  const okWrite = await fetch(`${host.origin}/__review/write`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'good-write' }),
  });
  assert.equal(okWrite.status, 200);

  // 2) Mutate backend helper on disk while host & worker_stdio stay cached in memory
  writeFileSync(backendHelper, 'export const VERSION = "v2-disk-upgrade";\n', 'utf8');

  const caps2 = await (await fetch(`${host.origin}/__review/capabilities`)).json();
  assert.equal(caps2.staleHost, true);
  assert.equal(caps2.loadedBuildHash, caps1.loadedBuildHash);
  assert.notEqual(caps2.diskBuildHash, caps2.loadedBuildHash);
  assert.match(caps2.staleReason, /当前宿主仍运行旧版本/);

  const ver2 = await (await fetch(`${host.origin}/__review/version`)).json();
  assert.equal(ver2.staleHost, true);
  assert.match(ver2.staleReason, /请先重启侧栏\/宿主再编辑/);

  // Write command MUST be blocked with 409 STALE_HOST_RESTART_REQUIRED and MUST NOT execute worker
  const execCountBefore = readFileSync(backendExecLog, 'utf8').trim().split('\n').length;
  const staleCmdRes = await fetch(`${host.origin}/__review/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ route: 'sync', body: { text: 'stale-edit-blocked' } }),
  });
  assert.equal(staleCmdRes.status, 409);
  const staleCmdBody = await staleCmdRes.json();
  assert.equal(staleCmdBody.ok, false);
  assert.equal(staleCmdBody.code, 'STALE_HOST_RESTART_REQUIRED');
  assert.equal(staleCmdBody.staleHost, true);
  assert.equal(readFileSync(backendExecLog, 'utf8').trim().split('\n').length, execCountBefore, 'stale write command must never hit worker');

  // Read-only command ('open') declared in review-backend.json remains non-destructively readable and flags staleHost: true
  const readCmdRes = await fetch(`${host.origin}/__review/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ route: 'open' }),
  });
  assert.equal(readCmdRes.status, 200);
  const readCmdBody = await readCmdRes.json();
  assert.equal(readCmdBody.ok, true);
  assert.equal(readCmdBody.staleHost, true);

  // Command NOT declared in review-backend.json read_only_commands (even if previously hardcoded like op:'state') MUST be blocked fail-closed
  const undeclaredCmdRes = await fetch(`${host.origin}/__review/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op: 'state' }),
  });
  assert.equal(undeclaredCmdRes.status, 409);
  assert.equal((await undeclaredCmdRes.json()).code, 'STALE_HOST_RESTART_REQUIRED');

  // write, draft POST, upload, and wake MUST all fail with 409 STALE_HOST_RESTART_REQUIRED and leave disk untouched
  const staleWrite = await fetch(`${host.origin}/__review/write`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'must-not-overwrite' }),
  });
  assert.equal(staleWrite.status, 409);
  assert.equal((await staleWrite.json()).code, 'STALE_HOST_RESTART_REQUIRED');
  assert.deepEqual(JSON.parse(readFileSync(join(reviewDir, 'out', 'feedback.json'), 'utf8')), { decision: 'good-write' });

  const staleDraft = await fetch(`${host.origin}/__review/draft`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'must-not-overwrite-draft' }),
  });
  assert.equal(staleDraft.status, 409);
  assert.equal((await staleDraft.json()).code, 'STALE_HOST_RESTART_REQUIRED');
  assert.deepEqual(JSON.parse(readFileSync(join(reviewDir, 'out', 'draft.json'), 'utf8')), { note: 'good-draft' });

  // GET draft remains readable
  const draftGet = await fetch(`${host.origin}/__review/draft`);
  assert.equal(draftGet.status, 200);
  assert.deepEqual((await draftGet.json()).draft, { note: 'good-draft' });

  const staleUpload = await fetch(`${host.origin}/__review/upload?rel=shots/stale.bin`, {
    method: 'POST',
    headers: { 'X-Review-Bridge': '1' },
    body: Buffer.from([1, 2, 3]),
  });
  assert.equal(staleUpload.status, 409);
  assert.equal((await staleUpload.json()).code, 'STALE_HOST_RESTART_REQUIRED');
  assert.equal(existsSync(join(reviewDir, 'shots', 'stale.bin')), false);

  const staleWake = await fetch(`${host.origin}/__review/wake`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ unit: 'page-01' }),
  });
  assert.equal(staleWake.status, 409);
  assert.equal((await staleWake.json()).code, 'STALE_HOST_RESTART_REQUIRED');

  // Shutdown still works cleanly on a stale host so it can be restarted
  const shutRes = await fetch(`${host.origin}/__review/shutdown`, { method: 'POST' });
  assert.equal(shutRes.status, 200);
  await host.exited;

  // 3) Surface WITHOUT command_backend still detects core kernel drift (e.g. review-seam-core.mjs edit)
  const plainSurfacePath = join(reviewDir, 'plain-surface.json');
  writeFileSync(plainSurfacePath, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'demo/plain-stale',
    title: 'Plain Stale Check',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'out/plain-feedback.json',
    draft: 'out/plain-draft.json',
    capabilities: ['draft'],
    wake: { mode: 'queue', text: '{unit} 已定' },
  }, null, 2), 'utf8');

    const plainHost = await spawnIsolatedLocalHost(t, { coreDir: coreCopy, surfacePath: plainSurfacePath });
  const plainCaps1 = await (await fetch(`${plainHost.origin}/__review/capabilities`)).json();
  assert.equal(plainCaps1.staleHost, false);

  // 4) review-host.mjs CLI `open --no-open` returns symmetric build fingerprint fields on both healthy start & stale reuse
  const hostCliCopy = join(coreCopy, 'scripts', 'review-host.mjs');
  const openSurfacePath = join(reviewDir, 'open-cli-surface.json');
  writeFileSync(openSurfacePath, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'demo/open-cli-fp',
    title: 'Open CLI Fingerprint',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'out/open-cli-feedback.json',
    capabilities: [],
    wake: { mode: 'queue', text: '{unit} 已定' },
  }, null, 2), 'utf8');

  const cliOpen1 = spawnSync(process.execPath, [hostCliCopy, 'open', openSurfacePath, '--port', '0', '--no-open'], {
    encoding: 'utf8',
  });
  assert.equal(cliOpen1.status, 0, cliOpen1.stderr + cliOpen1.stdout);
  const openReceipt1 = JSON.parse(cliOpen1.stdout);
  t.after(() => {
    spawnSync(process.execPath, [hostCliCopy, 'stop', openSurfacePath], { encoding: 'utf8' });
  });
  assert.equal(openReceipt1.started, true);
  assert.equal(openReceipt1.reused, false);
  assert.equal(openReceipt1.staleHost, false);
  assert.match(openReceipt1.loadedBuildHash, /^[0-9a-f]{64}$/);
  assert.equal(openReceipt1.diskBuildHash, openReceipt1.loadedBuildHash);
  assert.equal(Object.hasOwn(openReceipt1, 'staleReason'), false);

  const coreSeamCopy = join(coreCopy, 'scripts', 'lib', 'review-seam-core.mjs');
  writeFileSync(coreSeamCopy, readFileSync(coreSeamCopy, 'utf8') + '\n// disk-kernel-patch\n', 'utf8');

  const cliOpen2 = spawnSync(process.execPath, [hostCliCopy, 'open', openSurfacePath, '--port', '0', '--no-open'], {
    encoding: 'utf8',
  });
  assert.equal(cliOpen2.status, 0, cliOpen2.stderr + cliOpen2.stdout);
  const openReceipt2 = JSON.parse(cliOpen2.stdout);
  assert.equal(openReceipt2.reused, true);
  assert.equal(openReceipt2.pid, openReceipt1.pid);
  assert.equal(openReceipt2.staleHost, true);
  assert.equal(openReceipt2.loadedBuildHash, openReceipt1.loadedBuildHash);
  assert.notEqual(openReceipt2.diskBuildHash, openReceipt2.loadedBuildHash);
  assert.match(openReceipt2.staleReason, /当前宿主仍运行旧版本/);

  const plainCaps2 = await (await fetch(`${plainHost.origin}/__review/capabilities`)).json();
  assert.equal(plainCaps2.staleHost, true);
  const plainBlockedWrite = await fetch(`${plainHost.origin}/__review/write`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ok: 1 }),
  });
  assert.equal(plainBlockedWrite.status, 409);
  assert.equal((await plainBlockedWrite.json()).code, 'STALE_HOST_RESTART_REQUIRED');
  assert.equal(existsSync(join(reviewDir, 'out', 'plain-feedback.json')), false);
});

function createFakeDom() {
  const byId = new Map();
  const makeNode = (tag) => {
    const attrs = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      id: '',
      textContent: '',
      children: [],
      get firstChild() { return this.children[0] || null; },
      setAttribute(k, v) {
        const val = String(v ?? '');
        attrs.set(k, val);
        if (k === 'id') {
          this.id = val;
          byId.set(val, this);
        }
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) {
        if (k === 'id' && attrs.has('id')) byId.delete(attrs.get('id'));
        attrs.delete(k);
      },
      appendChild(child) {
        if (child.id) byId.set(child.id, child);
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        this.children.push(child);
        return child;
      },
      insertBefore(child, refNode) {
        if (child.id) byId.set(child.id, child);
        const existingIdx = this.children.indexOf(child);
        if (existingIdx >= 0) this.children.splice(existingIdx, 1);
        const refIdx = this.children.indexOf(refNode);
        if (refIdx >= 0) this.children.splice(refIdx, 0, child);
        else this.children.push(child);
        return child;
      },
    };
    return node;
  };
  const head = makeNode('head');
  const body = makeNode('body');
  const existingMain = makeNode('main');
  body.appendChild(existingMain);
  const documentElement = makeNode('html');
  const docListeners = new Map();
  return {
    readyState: 'complete',
    head,
    body,
    documentElement,
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => byId.get(id) || null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    trigger(type) {
      for (const fn of docListeners.get(type) || []) fn();
    },
  };
}

test('Slice 3: ReviewBridge renders top Chinese stale-host banner (zero jargon, zero border-left) and blocks write/draft/wake/command writes in both transports', async (t) => {
  const bridgeSrc = readFileSync(join(CORE_SOURCE, 'assets', 'review-bridge.js'), 'utf8');

  // A) postMessage transport: stale init handshake immediately mounts top banner & blocks writes at 0 network cost
  {
    const doc = createFakeDom();
    const msgListeners = [];
    const posted = [];
    const parent = { postMessage: (msg) => posted.push(msg) };
    const win = {
      parent,
      document: doc,
      crypto: globalThis.crypto,
      addEventListener: (type, fn) => { if (type === 'message') msgListeners.push(fn); },
      setTimeout: () => 0,
      clearTimeout: () => {},
      console: { warn: () => {}, error: () => {}, log: () => {} },
    };
    win.window = win;
    const Bridge = new Function('window', 'fetch', `${bridgeSrc}\nreturn window.ReviewBridge;`)(
      win,
      () => Promise.reject(new Error('postMessage transport must not fetch')),
    );
    const ready = Bridge.connect();
    const hello = posted.find((m) => m.type === 'hello');
    for (const fn of msgListeners) {
      fn({
        source: parent,
        data: {
          __review: true,
          type: 'init',
          nonce: hello.nonce,
          capabilities: ['draft', 'asset-upload', 'command'],
          readOnlyCommands: { keys: ['route'], values: ['open'] },
          staleHost: true,
          loadedBuildHash: '1111111111111111111111111111111111111111111111111111111111111111',
          diskBuildHash: '2222222222222222222222222222222222222222222222222222222222222222',
          staleReason: seamCore.STALE_HOST_REASON,
        },
      });
    }
    const review = await ready;
    assert.equal(review.staleHost, true);
    assert.equal(doc.body.getAttribute('data-review-stale-host'), 'true');

    const banner = doc.getElementById('review-stale-host-banner');
    assert.ok(banner, 'top stale-host banner must be mounted immediately on stale init');
    assert.equal(doc.body.firstChild, banner, 'banner must sit at the very top of document.body');
    assert.equal(banner.getAttribute('role'), 'alert');
    assert.match(banner.textContent, /当前宿主仍运行旧版本/);
    assert.match(banner.textContent, /请先重启侧栏\/宿主再编辑/);
    assert.equal(banner.textContent.includes('111111'), false, 'banner must contain zero hash jargon');
    assert.equal(banner.textContent.includes('STALE_HOST_RESTART_REQUIRED'), false, 'banner must contain zero error-code jargon');

    const styleEl = doc.getElementById('review-stale-host-style');
    assert.ok(styleEl, 'banner style block must be injected');
    assert.equal(styleEl.textContent.includes('border-left'), false, 'DESIGN.md forbids border-left decorative stripes');

    // Sticky stale event fires even for late subscribers
    const staleEvents = [];
    review.on('stale', (ev) => staleEvents.push(ev));
    assert.equal(staleEvents.length, 1);
    assert.equal(staleEvents[0].staleHost, true);

    // Frontend write guard blocks write, draft, wake, upload, and write command without posting calls
    const callCountBefore = posted.filter((m) => m.type === 'call').length;
    await assert.rejects(
      () => review.write({ verdict: 'revise' }),
      (err) => err.code === 'STALE_HOST_RESTART_REQUIRED' && err.staleHost === true,
    );
    await assert.rejects(
      () => review.draft({ note: 'wip' }),
      (err) => err.code === 'STALE_HOST_RESTART_REQUIRED' && err.staleHost === true,
    );
    await assert.rejects(
      () => review.wake({ unit: 'page-01' }),
      (err) => err.code === 'STALE_HOST_RESTART_REQUIRED' && err.staleHost === true,
    );
    const cmdReceipt = await review.command({ route: 'sync', body: { content: 'blocked' } });
    assert.equal(cmdReceipt.ok, false);
    assert.equal(cmdReceipt.code, 'STALE_HOST_RESTART_REQUIRED');
    assert.equal(cmdReceipt.staleHost, true);
    const undeclaredReceipt = await review.command({ route: 'notes' });
    assert.equal(undeclaredReceipt.ok, false);
    assert.equal(undeclaredReceipt.code, 'STALE_HOST_RESTART_REQUIRED');
    assert.equal(posted.filter((m) => m.type === 'call').length, callCountBefore, 'known-stale bridge must short-circuit mutating or undeclared calls');

    // Read-only command ('open') is still allowed through so existing content can be viewed
    for (const fn of msgListeners) {
      // wire auto-responder for read-only 'open'
      parent.postMessage = (msg) => {
        posted.push(msg);
        if (msg.type === 'call') {
          queueMicrotask(() => fn({
            source: parent,
            data: { __review: true, type: 'result', nonce: hello.nonce, id: msg.id, ok: true, value: { ok: true, content: '# Doc' } },
          }));
        }
      };
    }
    const openReceipt = await review.command({ route: 'open' });
    assert.equal(openReceipt.ok, true);
    assert.equal(openReceipt.content, '# Doc');
  }

  // B) HTTP transport against real Local Host: starts clean (0 banner), turns stale mid-session on disk edit,
  //    captures 409 STALE_HOST_RESTART_REQUIRED, mounts top banner, and returns structured command rejection
  {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'build-fp-slice3-http-')));
    t.after(() => rmSync(base, { recursive: true, force: true }));

    const coreCopy = join(base, '00-system', 'planners-review-core');
    cpSync(CORE_SOURCE, coreCopy, { recursive: true });
    const skillRoot = join(base, 'skills');
    const backendDir = join(skillRoot, 'note-backend');
    mkdirSync(backendDir, { recursive: true });
    const entryFile = join(backendDir, 'worker.mjs');
    writeFileSync(entryFile, `
import { readFileSync } from 'node:fs';
const p = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify({ ok: true, echoed: p }) + '\\n');
`, 'utf8');
    writeFileSync(join(backendDir, 'review-backend.json'), JSON.stringify({
      contract: 'review-backend/1',
      backend_id: 'note-backend/1',
      runner: 'node',
      entry: 'worker.mjs',
    }), 'utf8');

    const projectRoot = join(base, 'project');
    const reviewDir = join(projectRoot, 'review');
    mkdirSync(reviewDir, { recursive: true });
    writeFileSync(join(reviewDir, 'index.html'), '<!doctype html><html><body>\n{{REVIEW_BRIDGE}}\n</body></html>\n', 'utf8');
    const surfacePath = join(reviewDir, 'review-surface.json');
    writeFileSync(surfacePath, JSON.stringify({
      contract_version: 'review-surface/2.0.0',
      id: 'demo/http-bridge-stale',
      title: 'HTTP Bridge Stale',
      project_root: '..',
      dir: '.',
      entry: 'index.html',
      feedback: 'out/feedback.json',
      draft: 'out/draft.json',
      capabilities: ['draft', 'command'],
      command_backend: 'note-backend/1',
      wake: { mode: 'queue', text: '{unit} ok' },
    }, null, 2), 'utf8');

    const host = await spawnIsolatedLocalHost(t, {
      coreDir: coreCopy,
      surfacePath,
      env: { PLANNERS_REVIEW_SKILL_ROOTS: skillRoot },
    });

    const doc = createFakeDom();
    const win = {
      parent: null,
      __REVIEW_BASE__: `${host.origin}/`,
      document: doc,
      crypto: globalThis.crypto,
      addEventListener: () => {},
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      console: { warn: () => {}, error: () => {}, log: () => {} },
    };
    win.window = win;
    const liveBridgeSrc = await (await fetch(`${host.origin}/__review/bridge.js`)).text();
    const Bridge = new Function('window', 'fetch', `${liveBridgeSrc}\nreturn window.ReviewBridge;`)(win, globalThis.fetch);
    const review = await Bridge.connect();

    // Healthy at connect time: zero banner, zero stale attribute, command & draft succeed
    assert.equal(review.staleHost, false);
    assert.equal(doc.getElementById('review-stale-host-banner'), null);
    assert.equal((await review.command({ route: 'sync', body: { v: 1 } })).ok, true);
    assert.equal((await review.draft({ v: 1 })).ok, true);

    // Disk backend updated mid-session while tab is already open!
    writeFileSync(entryFile, `${readFileSync(entryFile, 'utf8')}\n// upgraded-on-disk\n`, 'utf8');

    // User edits text -> review.command({ route: 'sync' }) gets 409 from host, mounts banner, and returns structured error receipt
    const midCmd = await review.command({ route: 'sync', body: { v: 2 } });
    assert.equal(midCmd.ok, false);
    assert.equal(midCmd.code, 'STALE_HOST_RESTART_REQUIRED');
    assert.equal(midCmd.staleHost, true);
    assert.equal(review.staleHost, true);
    const midBanner = doc.getElementById('review-stale-host-banner');
    assert.ok(midBanner, 'mid-session stale refusal must immediately mount top Chinese banner');
    assert.match(midBanner.textContent, /请先重启侧栏\/宿主再编辑/);

    // Subsequent review.write / review.draft also reject cleanly with STALE_HOST_RESTART_REQUIRED
    await assert.rejects(
      () => review.write({ verdict: 'approve' }),
      (err) => err.code === 'STALE_HOST_RESTART_REQUIRED' && err.staleHost === true,
    );
    assert.equal(existsSync(join(reviewDir, 'out', 'feedback.json')), false);
  }
});

test('Slice 3b (Chromium): stale host renders visible top Chinese banner with zero border-left and blocks annotate.js submission', async (t) => {
  const pw = loadPlaywright();
  if (!pw.available) {
    t.skip(pw.reason);
    return;
  }

  const base = realpathSync(mkdtempSync(join(tmpdir(), 'build-fp-chromium-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const coreCopy = join(base, '00-system', 'planners-review-core');
  cpSync(CORE_SOURCE, coreCopy, { recursive: true });

  const docDir = join(base, 'project');
  mkdirSync(docDir, { recursive: true });
  const htmlPath = join(docDir, 'report.html');
  writeFileSync(htmlPath, '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>简报</title></head><body><main><h1 id="h1">第一条判断</h1></main></body></html>', 'utf8');

  const openRes = spawnSync(process.execPath, [join(coreCopy, 'scripts', 'open-artifact.mjs'), '--entry', htmlPath, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(openRes.status, 0, openRes.stderr + openRes.stdout);
  const { surface } = JSON.parse(openRes.stdout);

  const host = await spawnIsolatedLocalHost(t, { coreDir: coreCopy, surfacePath: surface });

  // Mutate core module on disk AFTER host process started
  const seamCopy = join(coreCopy, 'scripts', 'lib', 'review-seam-core.mjs');
  writeFileSync(seamCopy, `${readFileSync(seamCopy, 'utf8')}\n// upgraded-in-place\n`, 'utf8');

  const browser = await pw.playwright.chromium.launch({ headless: true });
  t.after(() => browser.close().catch(() => {}));
  const page = await browser.newPage();
  await page.goto(host.info.url, { waitUntil: 'load' });

  await page.waitForFunction(() => {
    const el = document.getElementById('review-stale-host-banner');
    return Boolean(el && el.offsetHeight > 0 && el.textContent.includes('当前宿主仍运行旧版本'));
  }, null, { timeout: 5000 });

  const bannerFacts = await page.evaluate(() => {
    const el = document.getElementById('review-stale-host-banner');
    const cs = getComputedStyle(el);
    return {
      text: el.textContent,
      height: el.offsetHeight,
      borderLeftWidth: cs.borderLeftWidth,
      role: el.getAttribute('role'),
    };
  });
  assert.ok(bannerFacts.height >= 24);
  assert.equal(bannerFacts.borderLeftWidth, '0px');
  assert.equal(bannerFacts.role, 'alert');
  assert.match(bannerFacts.text, /请先重启侧栏\/宿主再编辑/);

  // Attempt to add an annotation and click Submit -> must reject, show failure toast, never write annotations.json
  await page.evaluate(() => {
    document.getElementById('ra-host').shadowRoot.querySelector('[data-mode="element"]').click();
  });
  await page.locator('#h1').click();
  await page.waitForFunction(() => {
    const pop = document.getElementById('ra-host')?.shadowRoot?.querySelector('.pop');
    return pop && !pop.hidden;
  });
  await page.evaluate(() => {
    const sr = document.getElementById('ra-host').shadowRoot;
    sr.querySelector('.pop textarea').value = '尝试在旧宿主提交';
    sr.querySelector('.pop .save').click();
    sr.querySelector('.bar .submit').click();
  });

  await page.waitForFunction(() => {
    const toast = document.getElementById('ra-host')?.shadowRoot?.querySelector('.toast');
    return Boolean(toast?.classList.contains('show') && toast?.textContent?.includes('写入失败'));
  }, null, { timeout: 4000 });

  const toastText = await page.evaluate(() => document.getElementById('ra-host').shadowRoot.querySelector('.toast').textContent);
  assert.equal(toastText.includes('已提交'), false, 'must never claim submission succeeded on stale host');
  assert.equal(existsSync(join(docDir, 'annotations.json')), false, 'annotations.json must not be written by stale host');
});




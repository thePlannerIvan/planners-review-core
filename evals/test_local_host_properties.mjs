import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { forAllAsync, gen } from './lib/prop.mjs';
import * as reviewHost from '../scripts/review-host.mjs';

const CORE = fileURLToPath(new URL('../', import.meta.url));
const HOST_SCRIPT = join(CORE, 'scripts', 'serve-review.mjs');
const BRIDGE_SCRIPT = join(CORE, 'assets', 'review-bridge.js');

function makeSurfaceFixture(t, override = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'local-host-p3-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const projectRoot = join(base, 'project');
  const reviewDir = join(projectRoot, 'review');
  const outsideDir = join(base, 'outside');
  mkdirSync(reviewDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(
    join(reviewDir, 'index.html'),
    '<!doctype html><html><body><h1>P3</h1>\n{{REVIEW_BRIDGE}}\n</body></html>\n',
    'utf8',
  );
  const surfacePath = join(reviewDir, 'review-surface.json');
  const doc = {
    contract_version: 'review-surface/2.0.0',
    id: 'p3/local-host',
    title: 'P3 Local Host Fixture',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'out/feedback.json',
    draft: 'out/draft.json',
    capabilities: ['asset-upload', 'draft'],
    wake: { mode: 'steer', text: '{unit} done.' },
    ...override,
  };
  writeFileSync(surfacePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  return { base, projectRoot, reviewDir, outsideDir, surfacePath, doc };
}

async function spawnServeReview(t, surfacePath) {
  const child = spawn(process.execPath, [HOST_SCRIPT, surfacePath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch { /* gone */ }
    }
    await exited.catch(() => {});
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const info = await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`host startup timeout: ${stdout}\n${stderr}`)), 10000);
    child.on('exit', (code) => { clearTimeout(timer); fail(new Error(`host exited ${code}: ${stdout}\n${stderr}`)); });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const match = /\{[\s\S]*"url"\s*:\s*"[^"]+"[\s\S]*\}/.exec(stdout);
      if (match) {
        try {
          const parsed = JSON.parse(match[0]);
          clearTimeout(timer);
          done(parsed);
        } catch { /* wait for complete json */ }
      }
    });
  });
  const urlObj = new URL(info.url);
  return {
    child,
    exited,
    info,
    port: Number(urlObj.port),
    origin: urlObj.origin,
    hostHeader: urlObj.host,
  };
}

function rawHttp({ port, method = 'POST', path, headers = {}, body = '' }) {
  return new Promise((done, fail) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-json */ }
          done({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', fail);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
}

test('P3-CSRF: all 6 mutating local-host endpoints enforce POST, Host, Origin, Sec-Fetch-Site, and non-simple request fence', async (t) => {
  const fx = makeSurfaceFixture(t);
  const srv = await spawnServeReview(t, fx.surfacePath);
  const { port, origin, hostHeader } = srv;
  const otherPort = port === 65534 ? 65533 : port + 1;

  // 1) Non-POST methods rejected with 405 on all 6 mutating endpoints (GET /__review/draft is read-only)
  const postOnlyPaths = [
    '/__review/write',
    '/__review/wake',
    '/__review/upload?rel=shots/bad.bin',
    '/__review/command',
    '/__review/shutdown',
  ];
  for (const ep of postOnlyPaths) {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await rawHttp({
        port,
        method,
        path: ep,
        headers: { host: hostHeader },
      });
      assert.equal(res.status, 405, `${method} ${ep} must return 405, got ${res.status}`);
    }
  }
  // Draft rejects PUT/DELETE with 405 while GET remains allowed
  assert.equal((await rawHttp({ port, method: 'PUT', path: '/__review/draft', headers: { host: hostHeader } })).status, 405);
  assert.equal((await rawHttp({ port, method: 'GET', path: '/__review/draft', headers: { host: hostHeader } })).status, 200);

  // Server must still be alive after rejected GET /__review/shutdown!
  assert.equal((await rawHttp({ port, method: 'GET', path: '/__review/capabilities', headers: { host: hostHeader } })).status, 200);

  // 2) Randomized property matrix across all 6 mutating endpoints (excluding valid shutdown until the end)
  const endpoints = [
    { path: '/__review/write', mode: 'json', body: JSON.stringify({ step: 1 }) },
    { path: '/__review/draft', mode: 'json', body: JSON.stringify({ draft: 1 }) },
    { path: '/__review/wake', mode: 'json', body: JSON.stringify({ unit: 'u1' }) },
    { path: '/__review/command', mode: 'json', body: JSON.stringify({ op: 'state' }) },
    { path: '/__review/upload?rel=shots/p3.bin', mode: 'upload', body: Buffer.from([1, 2, 3]) },
    { path: '/__review/shutdown', mode: 'shutdown', body: '' },
  ];

  const hostVariants = [
    { kind: 'valid', value: hostHeader },
    { kind: 'bad', value: `localhost:${port}` },
    { kind: 'bad', value: `127.0.0.1:${otherPort}` },
    { kind: 'bad', value: 'attacker.invalid' },
  ];

  const originVariants = [
    { kind: 'absent', value: undefined },
    { kind: 'valid', value: origin },
    { kind: 'bad', value: '' },
    { kind: 'bad', value: 'null' },
    { kind: 'bad', value: `http://127.0.0.1:${otherPort}` },
    { kind: 'bad', value: `http://localhost:${port}` },
    { kind: 'bad', value: 'https://evil.example' },
  ];

  const sfsVariants = [
    { kind: 'absent', value: undefined },
    { kind: 'valid', value: 'same-origin' },
    { kind: 'valid', value: 'none' },
    { kind: 'bad', value: 'cross-site' },
    { kind: 'bad', value: 'same-site' },
    { kind: 'bad', value: '' },
  ];

  const ctVariants = [
    { kind: 'absent', value: undefined },
    { kind: 'json', value: 'application/json' },
    { kind: 'json', value: 'application/json; charset=utf-8' },
    { kind: 'simple', value: 'text/plain' },
    { kind: 'simple', value: 'text/plain; charset=utf-8' },
    { kind: 'simple', value: 'application/x-www-form-urlencoded' },
    { kind: 'simple', value: 'multipart/form-data; boundary=abc' },
    { kind: 'binary', value: 'application/octet-stream' },
  ];

  const bridgeHeaderVariants = [
    { kind: 'absent', value: undefined },
    { kind: 'valid', value: '1' },
    { kind: 'bad', value: '0' },
  ];

  await forAllAsync(
    gen.record({
      endpoint: gen.oneOf(endpoints),
      hostV: gen.oneOf(hostVariants),
      originV: gen.oneOf(originVariants),
      sfsV: gen.oneOf(sfsVariants),
      ctV: gen.oneOf(ctVariants),
      bridgeV: gen.oneOf(bridgeHeaderVariants),
    }),
    async ({ endpoint, hostV, originV, sfsV, ctV, bridgeV }) => {
      const originOk = hostV.kind === 'valid'
        && (originV.kind === 'absent' || originV.kind === 'valid')
        && (sfsV.kind === 'absent' || sfsV.kind === 'valid');

      let nonSimpleOk;
      if (endpoint.mode === 'json') {
        nonSimpleOk = ctV.kind === 'json';
      } else if (endpoint.mode === 'upload') {
        nonSimpleOk = bridgeV.kind === 'valid';
      } else {
        // shutdown: browser requests (Origin present) must carry X-Review-Bridge: 1 or application/json;
        // native CLI loopback (Origin absent) rejects CORS-safelisted Content-Type unless X-Review-Bridge: 1.
        nonSimpleOk = originV.kind !== 'absent'
          ? (bridgeV.kind === 'valid' || ctV.kind === 'json')
          : (ctV.kind !== 'simple' || bridgeV.kind === 'valid');
      }

      // Skip combinations that would legitimately shut down the shared test server mid-loop
      if (endpoint.mode === 'shutdown' && originOk && nonSimpleOk) return;

      const headers = { host: hostV.value };
      if (originV.value !== undefined) headers.origin = originV.value;
      if (sfsV.value !== undefined) headers['sec-fetch-site'] = sfsV.value;
      if (ctV.value !== undefined) headers['content-type'] = ctV.value;
      if (bridgeV.value !== undefined) headers['x-review-bridge'] = bridgeV.value;

      const res = await rawHttp({ port, method: 'POST', path: endpoint.path, headers, body: endpoint.body });

      if (!originOk) {
        assert.equal(res.status, 403, `Expected 403 for bad host/origin/sfs on ${endpoint.path}, got ${res.status}`);
      } else if (!nonSimpleOk) {
        const expected = endpoint.mode === 'upload' ? 403 : 415;
        assert.equal(res.status, expected, `Expected ${expected} for simple/missing-header request on ${endpoint.path}, got ${res.status}`);
      } else {
        assert.equal(res.status, 200, `Expected 200 for valid request on ${endpoint.path}, got ${res.status}: ${res.text}`);
      }
    },
    { runs: 180, name: 'p3-csrf-matrix' },
  );

  // 3) Explicitly verify browser shutdown (Origin present) rejects CORS-safelisted / missing / non-JSON Content-Type without X-Review-Bridge
  for (const simpleCt of [undefined, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/octet-stream']) {
    const hdrs = { host: hostHeader, origin };
    if (simpleCt !== undefined) hdrs['content-type'] = simpleCt;
    const res = await rawHttp({
      port,
      method: 'POST',
      path: '/__review/shutdown',
      headers: hdrs,
      body: simpleCt === undefined ? '' : 'x',
    });
    assert.equal(res.status, 415, `browser shutdown with content-type=${String(simpleCt)} must be 415`);
  }
  assert.equal((await rawHttp({ port, method: 'GET', path: '/__review/capabilities', headers: { host: hostHeader } })).status, 200);

  // 4) Valid native CLI loopback POST /__review/shutdown (no Origin, no Content-Type) succeeds and stops server
  const shutRes = await rawHttp({
    port,
    method: 'POST',
    path: '/__review/shutdown',
    headers: { host: hostHeader },
  });
  assert.equal(shutRes.status, 200);
  const [exitCode] = await srv.exited;
  assert.equal(exitCode, 0);

  // 5) Valid browser POST /__review/shutdown with Origin + X-Review-Bridge: 1 (or application/json) also succeeds
  const srv2 = await spawnServeReview(t, fx.surfacePath);
  const shutBrowserBridge = await rawHttp({
    port: srv2.port,
    method: 'POST',
    path: '/__review/shutdown',
    headers: { host: srv2.hostHeader, origin: srv2.origin, 'x-review-bridge': '1' },
  });
  assert.equal(shutBrowserBridge.status, 200);
  assert.equal((await srv2.exited)[0], 0);

  const srv3 = await spawnServeReview(t, fx.surfacePath);
  const shutBrowserJson = await rawHttp({
    port: srv3.port,
    method: 'POST',
    path: '/__review/shutdown',
    headers: { host: srv3.hostHeader, origin: srv3.origin, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(shutBrowserJson.status, 200);
  assert.equal((await srv3.exited)[0], 0);
});

test('P3-Bridge: local-host HTTP transport sends X-Review-Bridge: 1 on upload and application/json on JSON posts', async () => {
  const source = readFileSync(BRIDGE_SCRIPT, 'utf8');
  const calls = [];
  const win = {
    parent: null,
    crypto: globalThis.crypto,
    addEventListener: () => {},
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    console: { warn: () => {}, error: () => {}, log: () => {} },
  };
  win.window = win;
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('capabilities')) {
      return { ok: true, status: 200, json: async () => ({ capabilities: ['asset-upload', 'draft', 'command'] }) };
    }
    if (String(url).includes('version')) {
      return { ok: true, status: 200, json: async () => ({ token: 'tok-1' }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  const Bridge = new Function('window', 'fetch', `${source}\nreturn window.ReviewBridge;`)(win, fetcher);
  const review = await Bridge.connect();

  await review.write({ ok: 1 });
  await review.draft({ wip: 1 });
  await review.wake({ unit: 'u1' });
  await review.upload(new Blob(['abc']), 'shots/a.png');

  const uploadCall = calls.find((c) => c.url.includes('__review/upload'));
  assert.ok(uploadCall, 'upload must invoke __review/upload');
  assert.equal(uploadCall.init.method, 'POST');
  assert.equal(uploadCall.init.headers?.['X-Review-Bridge'], '1', 'local upload must send X-Review-Bridge: 1');

  for (const ep of ['__review/write', '__review/draft', '__review/wake']) {
    const call = calls.find((c) => c.url.includes(ep));
    assert.ok(call, `expected call to ${ep}`);
    assert.equal(call.init.headers?.['content-type'], 'application/json');
  }
});

test('P3-WatchFence: serve-review enforces realpath containment on watch targets and skips own state files in /__review/version', async (t) => {
  const fx = makeSurfaceFixture(t, { watch: ['watched-link.txt'] });
  const outsideSecret = join(fx.outsideDir, 'outside-secret.txt');
  writeFileSync(outsideSecret, 'v1\n', 'utf8');
  writeFileSync(join(fx.reviewDir, 'watched-link.txt'), 'safe-initial\n', 'utf8');

  const srv = await spawnServeReview(t, fx.surfacePath);
  const { port, hostHeader } = srv;

  // Replace watched target with symlink pointing outside project root after startup (TOCTOU)
  rmSync(join(fx.reviewDir, 'watched-link.txt'));
  symlinkSync(outsideSecret, join(fx.reviewDir, 'watched-link.txt'));

  const tok1 = (await rawHttp({ port, method: 'GET', path: '/__review/version', headers: { host: hostHeader } })).json.token;
  writeFileSync(outsideSecret, 'v2-changed-content-outside-project\n', 'utf8');
  const tok2 = (await rawHttp({ port, method: 'GET', path: '/__review/version', headers: { host: hostHeader } })).json.token;
  assert.equal(tok2, tok1, 'version token must NEVER reflect stat changes of an escaping watch symlink');

  // Now test tree-walk mode (no watch): own state files (review_host.json, review_host.log, wake-log.jsonl, review_waiter.json) must not perturb version token
  const fxTree = makeSurfaceFixture(t, { watch: undefined });
  const srv2 = await spawnServeReview(t, fxTree.surfacePath);
  const getTok = async () => (await rawHttp({ port: srv2.port, method: 'GET', path: '/__review/version', headers: { host: srv2.hostHeader } })).json.token;

  const baseTok = await getTok();
  writeFileSync(join(fxTree.reviewDir, 'review_host.json'), '{"pid":1}\n', 'utf8');
  writeFileSync(join(fxTree.reviewDir, 'review_host.log'), 'log line\n', 'utf8');
  writeFileSync(join(fxTree.reviewDir, 'wake-log.jsonl'), '{"kind":"wake"}\n', 'utf8');
  writeFileSync(join(fxTree.reviewDir, 'review_waiter.json'), '{"status":"active"}\n', 'utf8');
  mkdirSync(join(fxTree.reviewDir, '.review_waiter.json.lock'), { recursive: true });
  writeFileSync(join(fxTree.reviewDir, '.review_waiter.json.lock', 'owner.json'), '{"nonce":"x"}\n', 'utf8');
  mkdirSync(join(fxTree.reviewDir, 'out', '.review_waiter.json.lock'), { recursive: true });
  writeFileSync(join(fxTree.reviewDir, 'out', 'wake-log.jsonl'), '{"kind":"wake"}\n', 'utf8');
  writeFileSync(join(fxTree.reviewDir, 'out', 'review_waiter.json'), '{"status":"active"}\n', 'utf8');
  writeFileSync(join(fxTree.reviewDir, 'out', '.review_waiter.json.lock', 'owner.json'), '{"nonce":"y"}\n', 'utf8');

  // Concurrent burst of version polls must all agree with baseTok
  const burst = await Promise.all(Array.from({ length: 8 }, () => getTok()));
  for (const tok of burst) {
    assert.equal(tok, baseTok, 'own state files and waiter lock dir must not perturb /__review/version');
  }
});

test('P3-LeaseStateMachine: randomized interleavings preserve waiter lease atomicity and wake-log truncation/inode recovery', async (t) => {
  assert.equal(typeof reviewHost.registerWaiterLease, 'function', 'registerWaiterLease must be exported');
  assert.equal(typeof reviewHost.heartbeatWaiterLease, 'function', 'heartbeatWaiterLease must be exported');
  assert.equal(typeof reviewHost.releaseWaiterLease, 'function', 'releaseWaiterLease must be exported');
  assert.equal(typeof reviewHost.createWakeLogCursor, 'function', 'createWakeLogCursor must be exported');
  assert.equal(typeof reviewHost.scanWakeLog, 'function', 'scanWakeLog must be exported');

  const opGen = gen.oneOf([
    'register-A',
    'register-B',
    'heartbeat-A',
    'heartbeat-B',
    'preempt-1',
    'preempt-2',
    'release-A',
    'release-B',
    'log-write',
    'log-wake',
    'log-truncate-empty',
    'log-truncate-short-wake',
    'log-truncate-long-wake',
    'log-replace-inode-wake',
  ]);

  await forAllAsync(
    gen.operations(opGen, { minLength: 4, maxLength: 24 }),
    async (ops) => {
      const fx = makeSurfaceFixture(t);
      const waiterFile = reviewHost.waiterStatePath(fx.surfacePath);
      const wakeLog = reviewHost.surfacePaths(fx.surfacePath).wakeLog;
      const wakeDir = dirname(waiterFile);
      mkdirSync(wakeDir, { recursive: true });

      // Seed baseline wake log with 3 pre-existing entries
      for (let i = 0; i < 3; i += 1) {
        appendFileSync(wakeLog, JSON.stringify({ kind: 'wake', unit: `pre-${i}`, text: 'old' }) + '\n', 'utf8');
      }
      const cursor = reviewHost.createWakeLogCursor(wakeLog);
      // Baseline scan must return nothing
      assert.deepEqual(reviewHost.scanWakeLog(wakeLog, cursor), []);

      // Independent reference model for lease state on disk
      let model = null; // null | { waiter_id, status: 'active' | 'superseded', taken_by }
      let seq = 0;

      const makeLease = (id) => {
        const now = Date.now();
        return {
          contract: reviewHost.WAITER_CONTRACT,
          waiter_id: id,
          session_id: `sess-${id}`,
          pid: process.pid,
          status: 'active',
          taken_by: null,
          started_at: new Date(now).toISOString(),
          heartbeat_at: new Date(now).toISOString(),
          expires_at: new Date(now + 10000).toISOString(),
        };
      };

      const readDiskLease = () => (existsSync(waiterFile) ? JSON.parse(readFileSync(waiterFile, 'utf8')) : null);

      for (const op of ops) {
        seq += 1;
        if (op === 'register-A' || op === 'register-B') {
          const id = op === 'register-A' ? 'waiter-A' : 'waiter-B';
          reviewHost.registerWaiterLease(waiterFile, makeLease(id));
          model = { waiter_id: id, status: 'active', taken_by: null };
        } else if (op === 'heartbeat-A' || op === 'heartbeat-B') {
          const id = op === 'heartbeat-A' ? 'waiter-A' : 'waiter-B';
          const res = reviewHost.heartbeatWaiterLease(waiterFile, id, { nowMs: Date.now(), ttlMs: 10000 });
          if (model && model.waiter_id === id && model.status === 'active') {
            assert.equal(res.ok, true);
            assert.equal(res.superseded, false);
          } else {
            assert.equal(res.ok, false, `heartbeat for ${id} must fail when model=${JSON.stringify(model)}`);
            assert.equal(res.superseded, true);
          }
        } else if (op === 'preempt-1' || op === 'preempt-2') {
          const by = op === 'preempt-1' ? 'dsh:c1' : 'dsh:c2';
          const existedBefore = existsSync(waiterFile);
          const res = reviewHost.preemptWaiter(fx.surfacePath, { takenBy: by });
          if (model && model.status === 'active') {
            assert.equal(res.preempted, true);
            model = { ...model, status: 'superseded', taken_by: by };
          } else {
            assert.equal(res.preempted, false);
            if (!existedBefore) {
              assert.equal(existsSync(waiterFile), false, 'preempt must be zero-write when no waiter file exists');
            }
          }
        } else if (op === 'release-A' || op === 'release-B') {
          const id = op === 'release-A' ? 'waiter-A' : 'waiter-B';
          const res = reviewHost.releaseWaiterLease(waiterFile, id);
          if (model && model.waiter_id === id && model.status === 'active') {
            assert.equal(res.released, true);
            model = null;
          } else {
            assert.equal(res.released, false, `release for ${id} must NEVER delete lease when model=${JSON.stringify(model)}`);
          }
        } else if (op === 'log-write') {
          appendFileSync(wakeLog, JSON.stringify({ kind: 'write', id: `w-${seq}` }) + '\n', 'utf8');
          const entries = reviewHost.scanWakeLog(wakeLog, cursor);
          assert.equal(entries.some((e) => e.kind === 'wake'), false);
        } else if (op === 'log-wake') {
          const unit = `u-${seq}`;
          appendFileSync(wakeLog, JSON.stringify({ kind: 'wake', unit, text: 'go' }) + '\n', 'utf8');
          const entries = reviewHost.scanWakeLog(wakeLog, cursor);
          assert.equal(entries.some((e) => e.kind === 'wake' && e.unit === unit), true, `missed appended wake ${unit}`);
        } else if (op === 'log-truncate-empty') {
          writeFileSync(wakeLog, '', 'utf8');
          assert.deepEqual(reviewHost.scanWakeLog(wakeLog, cursor), []);
        } else if (op === 'log-truncate-short-wake') {
          const unit = `short-${seq}`;
          writeFileSync(wakeLog, JSON.stringify({ kind: 'wake', unit }) + '\n', 'utf8');
          const entries = reviewHost.scanWakeLog(wakeLog, cursor);
          assert.equal(entries.some((e) => e.kind === 'wake' && e.unit === unit), true, `missed wake after short truncate ${unit}`);
        } else if (op === 'log-truncate-long-wake') {
          const unit = `long-${seq}`;
          const pad = 'x'.repeat(256 + seq);
          writeFileSync(wakeLog, JSON.stringify({ kind: 'wake', unit, pad }) + '\n', 'utf8');
          const entries = reviewHost.scanWakeLog(wakeLog, cursor);
          assert.equal(entries.some((e) => e.kind === 'wake' && e.unit === unit), true, `missed wake after same-inode longer overwrite ${unit}`);
        } else if (op === 'log-replace-inode-wake') {
          const unit = `ino-${seq}`;
          const tmp = join(wakeDir, `.wake-swap-${seq}.tmp`);
          writeFileSync(tmp, JSON.stringify({ kind: 'wake', unit, text: 'rotated' }) + '\n', 'utf8');
          renameSync(tmp, wakeLog);
          const entries = reviewHost.scanWakeLog(wakeLog, cursor);
          assert.equal(entries.some((e) => e.kind === 'wake' && e.unit === unit), true, `missed wake after inode replacement ${unit}`);
        }

        // Verify disk lease matches reference model after every single op
        const disk = readDiskLease();
        if (model === null) {
          assert.equal(disk, null, `after ${op}, expected no lease on disk`);
        } else {
          assert.ok(disk, `after ${op}, expected lease on disk for ${model.waiter_id}`);
          assert.equal(disk.waiter_id, model.waiter_id, `after ${op}, waiter_id mismatch`);
          assert.equal(disk.status, model.status, `after ${op}, status mismatch (must never flip superseded -> active)`);
          assert.equal(disk.taken_by, model.taken_by, `after ${op}, taken_by mismatch`);
        }

        // Zero lock dirs left behind after synchronous lock operations
        const dirEntries = readdirSync(wakeDir);
        assert.equal(
          dirEntries.some((name) => name.includes('.lock')),
          false,
          `leftover lock artifact after ${op}: ${JSON.stringify(dirEntries)}`,
        );
      }
    },
    { runs: 80, name: 'p3-waiter-lease-state-machine' },
  );
});

test('P3-WaiterLiveRecovery: waitForWake recovers from wake-log truncation and inode swap, recovers stale locks, and never overwrites superseded', async (t) => {
  // 1) Stale lock recovery (dead PID in owner.json)
  {
    const fx = makeSurfaceFixture(t);
    const waiterFile = reviewHost.waiterStatePath(fx.surfacePath);
    const wakeDir = dirname(waiterFile);
    const lockDir = join(wakeDir, `.${reviewHost.WAITER_STATE_NAME}.lock`);
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, 'owner.json'),
      JSON.stringify({ pid: 99999999, nonce: 'dead-holder', acquired_at: Date.now() }),
      'utf8',
    );
    reviewHost.registerWaiterLease(waiterFile, {
      contract: reviewHost.WAITER_CONTRACT,
      waiter_id: 'after-stale',
      session_id: 's1',
      pid: process.pid,
      status: 'active',
      taken_by: null,
      started_at: new Date().toISOString(),
      heartbeat_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 10000).toISOString(),
    });
    assert.equal(existsSync(lockDir), false, 'stale lock must be recovered and cleaned up');
    assert.equal(JSON.parse(readFileSync(waiterFile, 'utf8')).waiter_id, 'after-stale');
  }

  // 2) Live waitForWake survives wake-log truncation
  {
    const fx = makeSurfaceFixture(t);
    const wakeLog = reviewHost.surfacePaths(fx.surfacePath).wakeLog;
    mkdirSync(dirname(wakeLog), { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      appendFileSync(wakeLog, JSON.stringify({ kind: 'wake', unit: `old-${i}`, text: 'old' }) + '\n', 'utf8');
    }
    const waitPromise = reviewHost.waitForWake(fx.surfacePath, {
      sessionId: 'trunc-sess',
      timeoutMs: 3000,
      ttlMs: 2000,
      fallbackMs: 80,
    });
    await new Promise((r) => setTimeout(r, 60));
    // Truncate file to 0, then write 1 new wake entry (entries.length 1 < baseline 6)
    writeFileSync(wakeLog, '', 'utf8');
    await new Promise((r) => setTimeout(r, 30));
    appendFileSync(wakeLog, JSON.stringify({ kind: 'wake', unit: 'after-trunc', text: 'recovered' }) + '\n', 'utf8');
    const result = await waitPromise;
    assert.equal(result.event, 'wake', `waitForWake went blind after truncation: ${JSON.stringify(result)}`);
    assert.equal(result.wake.unit, 'after-trunc');
  }

  // 3) Live waitForWake survives wake-log inode replacement (unlink + create)
  {
    const fx = makeSurfaceFixture(t);
    const wakeLog = reviewHost.surfacePaths(fx.surfacePath).wakeLog;
    mkdirSync(dirname(wakeLog), { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      appendFileSync(wakeLog, JSON.stringify({ kind: 'wake', unit: `old-${i}` }) + '\n', 'utf8');
    }
    const waitPromise = reviewHost.waitForWake(fx.surfacePath, {
      sessionId: 'inode-sess',
      timeoutMs: 3000,
      ttlMs: 2000,
      fallbackMs: 80,
    });
    await new Promise((r) => setTimeout(r, 60));
    unlinkSync(wakeLog);
    writeFileSync(wakeLog, JSON.stringify({ kind: 'wake', unit: 'new-inode', text: 'ok' }) + '\n', 'utf8');
    const result = await waitPromise;
    assert.equal(result.event, 'wake', `waitForWake went blind after inode replacement: ${JSON.stringify(result)}`);
    assert.equal(result.wake.unit, 'new-inode');
  }

  // 4) Live waitForWake with rapid heartbeats + preemptWaiter never flips superseded back to active
  {
    const fx = makeSurfaceFixture(t);
    const waiterFile = reviewHost.waiterStatePath(fx.surfacePath);
    const waitPromise = reviewHost.waitForWake(fx.surfacePath, {
      sessionId: 'race-sess',
      timeoutMs: 3000,
      ttlMs: 120,
      fallbackMs: 80,
    });
    await new Promise((r) => setTimeout(r, 90));
    const taken = reviewHost.preemptWaiter(fx.surfacePath, { takenBy: 'dsh:race-conv' });
    assert.equal(taken.preempted, true);
    const result = await waitPromise;
    assert.equal(result.event, 'superseded');
    assert.equal(result.taken_by, 'dsh:race-conv');
    // Wait past another heartbeat interval to confirm no stray heartbeat flipped it back
    await new Promise((r) => setTimeout(r, 120));
    const finalLease = JSON.parse(readFileSync(waiterFile, 'utf8'));
    assert.equal(finalLease.status, 'superseded');
  }
});

test('P3-PidReuseSafety: stopHost verifies serve-review.mjs + surface identity before signaling and refuses to kill unrelated or foreign-surface PIDs', async (t) => {
  const HOST_CLI = join(CORE, 'scripts', 'review-host.mjs');
  const fxA = makeSurfaceFixture(t);
  const fxB = makeSurfaceFixture(t);

  // 1) Spawn a harmless unrelated background process and plant its PID into fake review_host.json
  const decoy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  t.after(() => {
    if (decoy.exitCode === null && decoy.signalCode === null) {
      try { decoy.kill('SIGKILL'); } catch { /* gone */ }
    }
  });
  assert.equal(reviewHost.pidAlive(decoy.pid), true);

  const fakeState = {
    pid: decoy.pid,
    port: 54321,
    url: 'http://127.0.0.1:54321/index.html',
    surface: fxA.surfacePath,
    log: join(fxA.reviewDir, 'review_host.log'),
  };
  writeFileSync(reviewHost.hostStatePath(fxA.surfacePath), JSON.stringify(fakeState, null, 2) + '\n', 'utf8');

  const stoppedDecoy = await reviewHost.stopHost(fakeState, 1.0);
  assert.equal(stoppedDecoy, false, 'stopHost MUST refuse to kill an unrelated PID');
  assert.equal(reviewHost.pidAlive(decoy.pid), true, 'unrelated PID MUST remain alive after stopHost refusal');

  // CLI `stop` must also refuse and emit structured diagnostic
  const cliStop = spawnSync(process.execPath, [HOST_CLI, 'stop', fxA.surfacePath], { encoding: 'utf8' });
  assert.equal(cliStop.status, 0);
  const cliOut = JSON.parse(cliStop.stdout);
  assert.equal(cliOut.stopped, false);
  assert.equal(cliOut.refused, true);
  assert.ok(typeof cliOut.reason === 'string' && cliOut.reason.length > 0, 'CLI stop refusal must include diagnostic reason');
  assert.equal(reviewHost.pidAlive(decoy.pid), true, 'unrelated PID MUST remain alive after CLI stop');

  // 2) Cross-surface safety: start real host for surface A, plant its PID into surface B's state
  const stateA = await reviewHost.startHost(fxA.surfacePath, 0);
  t.after(() => reviewHost.stopHost(stateA));

  // Verify zero secrets/tokens written into review_host.json or review_host.log (SECURITY.md)
  const rawHostState = readFileSync(reviewHost.hostStatePath(fxA.surfacePath), 'utf8');
  const rawHostLog = readFileSync(stateA.log, 'utf8');
  for (const forbidden of [/token/i, /secret/i, /authorization/i, /cookie/i, /password/i, /bearer/i]) {
    assert.doesNotMatch(rawHostState, forbidden, `review_host.json must not contain secret-like field matching ${forbidden}`);
    assert.doesNotMatch(rawHostLog, forbidden, `review_host.log must not contain secret-like text matching ${forbidden}`);
  }

  const crossSurfaceState = { ...stateA, surface: fxB.surfacePath };
  const stoppedWrongSurface = await reviewHost.stopHost(crossSurfaceState, 1.0);
  assert.equal(stoppedWrongSurface, false, 'stopHost for surface B MUST NOT kill serve-review.mjs belonging to surface A');
  assert.equal(reviewHost.pidAlive(stateA.pid), true, 'surface A host MUST remain alive');

  // 3) Genuine stopHost for surface A DOES stop it cleanly
  const stoppedGenuine = await reviewHost.stopHost(stateA, 3.0);
  assert.equal(stoppedGenuine, true, 'genuine stopHost must stop its own serve-review.mjs');
  assert.equal(reviewHost.pidAlive(stateA.pid), false);
});

test('P3-StartupSpeedup: validateSurfaceFile works in-process matching CLI, and startHost uses IPC handshake with detached daemon survival', async (t) => {
  const VALIDATOR = join(CORE, 'scripts', 'validate-surface.mjs');
  const HOST_CLI = join(CORE, 'scripts', 'review-host.mjs');
  const OPEN_ARTIFACT = join(CORE, 'scripts', 'open-artifact.mjs');

  // 1) Importing validate-surface.mjs must NOT exit and must export validateSurfaceFile
  const validatorMod = await import('../scripts/validate-surface.mjs');
  assert.equal(typeof validatorMod.validateSurfaceFile, 'function', 'validate-surface.mjs must export validateSurfaceFile');

  const fx = makeSurfaceFixture(t);
  const inProcess = validatorMod.validateSurfaceFile(fx.surfacePath);
  const cliRun = spawnSync(process.execPath, [VALIDATOR, fx.surfacePath], { encoding: 'utf8' });
  assert.equal(cliRun.status, 0);
  const cliJson = JSON.parse(cliRun.stdout);
  assert.deepEqual(inProcess, cliJson, 'in-process validateSurfaceFile output must match CLI JSON output exactly');

  // Also verify escaping watch symlink is rejected by validateSurfaceFile
  const fxBadWatch = makeSurfaceFixture(t, { watch: ['bad-link.txt'] });
  const outSecret = join(fxBadWatch.outsideDir, 'secret.txt');
  writeFileSync(outSecret, 'x', 'utf8');
  symlinkSync(outSecret, join(fxBadWatch.reviewDir, 'bad-link.txt'));
  const badWatchReport = validatorMod.validateSurfaceFile(fxBadWatch.surfacePath);
  assert.equal(badWatchReport.valid, false);
  assert.equal(badWatchReport.errors.some((e) => e.code === 'watch_outside_dir'), true);

  // CLI --text and missing-file exit 2 behavior preserved
  const missingRun = spawnSync(process.execPath, [VALIDATOR, join(fx.reviewDir, 'missing.json')], { encoding: 'utf8' });
  assert.equal(missingRun.status, 2);
  const textRun = spawnSync(process.execPath, [VALIDATOR, fx.surfacePath, '--text'], { encoding: 'utf8' });
  assert.equal(textRun.status, 0);
  assert.match(textRun.stdout, /合规/);

  // 2) No script spawns validate-surface.mjs as a subprocess anymore
  for (const scriptPath of [HOST_CLI, HOST_SCRIPT, OPEN_ARTIFACT]) {
    const src = readFileSync(scriptPath, 'utf8');
    assert.doesNotMatch(src, /spawnSync\([^)]*VALIDAT/i, `${scriptPath} must call validateSurfaceFile in-process instead of spawning Node`);
  }

  // 3) Direct IPC spawn of serve-review.mjs receives { type: 'ready', port, url, pid } on first IPC frame
  const ipcChild = spawn(process.execPath, [HOST_SCRIPT, fx.surfacePath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const ipcExited = once(ipcChild, 'exit');
  t.after(async () => {
    if (ipcChild.exitCode === null && ipcChild.signalCode === null) {
      try { ipcChild.kill('SIGTERM'); } catch { /* gone */ }
    }
    await ipcExited.catch(() => {});
  });
  const ipcMsg = await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error('serve-review.mjs did not emit IPC ready message')), 5000);
    ipcChild.once('message', (msg) => { clearTimeout(timer); done(msg); });
    ipcChild.once('exit', (code) => { clearTimeout(timer); fail(new Error(`ipc child exited early with ${code}`)); });
  });
  assert.equal(ipcMsg.type, 'ready');
  assert.equal(typeof ipcMsg.port, 'number');
  assert.ok(ipcMsg.port > 0);
  assert.equal(ipcMsg.pid, ipcChild.pid);
  assert.equal(ipcMsg.url, `http://127.0.0.1:${ipcMsg.port}/index.html`);
  ipcChild.disconnect();
  ipcChild.unref();
  // Daemon stays alive after IPC disconnect!
  const capRes = await fetch(`http://127.0.0.1:${ipcMsg.port}/__review/capabilities`);
  assert.equal(capRes.status, 200);
  ipcChild.ref();
  ipcChild.kill('SIGTERM');
  await ipcExited;

  // 4) CLI `review-host.mjs start` completes cleanly (parent exits immediately after IPC disconnect) and daemon survives
  const fxCli = makeSurfaceFixture(t);
  const startRun = spawnSync(process.execPath, [HOST_CLI, 'start', fxCli.surfacePath, '--port', '0'], {
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.equal(startRun.status, 0, startRun.stderr + startRun.stdout);
  const startedState = JSON.parse(startRun.stdout);
  t.after(() => reviewHost.stopHost(startedState));
  assert.ok(startedState.pid > 0);
  assert.ok(startedState.port > 0);
  assert.equal(reviewHost.pidAlive(startedState.pid), true, 'detached daemon must stay alive after CLI parent exits');
  assert.equal(reviewHost.startupReport(readFileSync(startedState.log, 'utf8'))?.url, startedState.url);
  assert.equal((await reviewHost.hostAlive(fxCli.surfacePath))?.pid, startedState.pid);
});

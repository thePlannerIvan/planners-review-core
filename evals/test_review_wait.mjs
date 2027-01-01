import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import * as reviewHost from '../scripts/review-host.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(HERE, '..', 'scripts', 'review-host.mjs');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function makeSurface(t, { tag = 'wait', withWatch = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), `review-wait-${tag}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reviewDir = join(root, 'review');
  mkdirSync(reviewDir, { recursive: true });
  const entry = join(reviewDir, 'index.html');
  writeFileSync(entry, `<!doctype html><html><head>\n{{REVIEW_BRIDGE}}\n</head><body><h1>${tag}</h1></body></html>\n`, 'utf8');
  if (withWatch) {
    mkdirSync(join(root, 'timeline'), { recursive: true });
    writeFileSync(join(root, 'timeline', 'state.json'), JSON.stringify({ tag }), 'utf8');
  }
  const surface = join(reviewDir, 'review-surface.json');
  writeFileSync(surface, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: `test/${tag}`,
    title: `Wait fixture ${tag}`,
    project_root: '..',
    dir: '..',
    entry: 'review/index.html',
    feedback: 'feedback.json',
    draft: 'draft.json',
    wake: { mode: 'steer', text: '{unit} 已提交。' },
    ...(withWatch ? { watch: ['../timeline/state.json'] } : {}),
    capabilities: ['draft'],
  }, null, 2), 'utf8');
  return { root, reviewDir, surface, feedback: join(reviewDir, 'feedback.json'), wakeLog: join(reviewDir, 'wake-log.jsonl') };
}

async function startLocalHost(t, surface) {
  const state = await reviewHost.startHost(surface, 0);
  t.after(() => reviewHost.stopHost(state));
  return state;
}

function originOf(url) {
  return new URL(url).origin;
}

async function postJson(origin, path, body) {
  const res = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function getJson(origin, path) {
  const res = await fetch(`${origin}${path}`, { cache: 'no-store' });
  return { status: res.status, body: await res.json() };
}

function spawnWait(t, surface, args = []) {
  const child = spawn(process.execPath, [CLI, 'wait', surface, ...args], {
    // These fixtures exercise the unbound log reader even inside a desktop session.
    env: { ...process.env, CODEX_THREAD_ID: '', ANTIGRAVITY_CONVERSATION_ID: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  const done = new Promise((resolveDone) => {
    child.on('exit', (code, signal) => {
      let json = null;
      try { json = stdout.trim() ? JSON.parse(stdout) : null; } catch { /* inspect raw in failure */ }
      resolveDone({ code, signal, stdout, stderr, json });
    });
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  });
  return { child, done };
}

async function waitUntil(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(35);
  }
  throw new Error('Timed out waiting for condition');
}

test('online wait wakes via wake-log and local host reports honest woke:true then woke:false after exit', async (t) => {
  const fx = makeSurface(t, { tag: 'online' });
  const state = await startLocalHost(t, fx.surface);
  const origin = originOf(state.url);

  const initialCaps = await getJson(origin, '/__review/capabilities');
  assert.equal(initialCaps.body.waiter_online, false);

  const waiter = spawnWait(t, fx.surface, ['--session', 'sess-test-1', '--ttl', '2500', '--fallback', '200', '--timeout', '6000']);
  await waitUntil(async () => {
    const caps = await getJson(origin, '/__review/capabilities');
    return caps.body.waiter_online === true;
  });

  const wrote = await postJson(origin, '/__review/write', { ok: true, items: ['a'] });
  assert.equal(wrote.status, 200);
  const wakeRes = await postJson(origin, '/__review/wake', { unit: 'p1', text: '页面 1 已提交' });
  assert.equal(wakeRes.status, 200);
  assert.equal(wakeRes.body.ok, true);
  assert.equal(wakeRes.body.woke, true);
  assert.equal(wakeRes.body.via, 'waiter');

  const res = await waiter.done;
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.equal(res.json?.ok, true);
  assert.equal(res.json?.event, 'wake');
  assert.equal(res.json?.session_id, 'sess-test-1');
  assert.equal(res.json?.feedback_path, fx.feedback);
  assert.equal(res.json?.surface, fx.surface);
  assert.equal(res.json?.wake?.kind, 'wake');
  assert.equal(res.json?.wake?.unit, 'p1');

  await waitUntil(async () => (await getJson(origin, '/__review/capabilities')).body.waiter_online === false);
  const wakeAfter = await postJson(origin, '/__review/wake', { unit: 'p2' });
  assert.equal(wakeAfter.status, 200);
  assert.equal(wakeAfter.body.ok, true);
  assert.equal(wakeAfter.body.woke, false);
  assert.equal(wakeAfter.body.via, 'none');
});

test('wait ignores pre-existing wake entries and write-only entries until a new kind:wake arrives', async (t) => {
  const fx = makeSurface(t, { tag: 'baseline' });
  appendFileSync(fx.wakeLog, `${JSON.stringify({ at: '2026-01-01T00:00:00Z', kind: 'wake', unit: 'old', text: 'stale' })}\n`, 'utf8');
  const state = await startLocalHost(t, fx.surface);
  const origin = originOf(state.url);

  const waiter = spawnWait(t, fx.surface, ['--ttl', '2500', '--fallback', '200', '--timeout', '6000']);
  await waitUntil(async () => (await getJson(origin, '/__review/capabilities')).body.waiter_online === true);

  await postJson(origin, '/__review/write', { step: 1 });
  await sleep(180);
  assert.equal(waiter.child.exitCode, null, 'write-only must not wake wait before wake arrives');

  await postJson(origin, '/__review/wake', { unit: 'fresh' });
  const res = await waiter.done;
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.equal(res.json?.event, 'wake');
  assert.equal(res.json?.wake?.unit, 'fresh');
});

test('local host reports woke:false when waiter lease is expired or its PID is dead', async (t) => {
  const fx = makeSurface(t, { tag: 'honest' });
  const state = await startLocalHost(t, fx.surface);
  const origin = originOf(state.url);

  const waiterFile = reviewHost.waiterStatePath(fx.surface);
  writeFileSync(waiterFile, JSON.stringify({
    contract: 'review-waiter/1',
    waiter_id: 'expired-w',
    session_id: 's-exp',
    pid: process.pid,
    status: 'active',
    taken_by: null,
    started_at: '2020-01-01T00:00:00.000Z',
    heartbeat_at: '2020-01-01T00:00:00.000Z',
    expires_at: '2020-01-01T00:00:10.000Z',
  }), 'utf8');

  let caps = await getJson(origin, '/__review/capabilities');
  assert.equal(caps.body.waiter_online, false);
  let wakeRes = await postJson(origin, '/__review/wake', { unit: 'exp' });
  assert.equal(wakeRes.body.woke, false);

  const waiter = spawnWait(t, fx.surface, ['--ttl', '10000', '--fallback', '200', '--timeout', '10000']);
  await waitUntil(async () => (await getJson(origin, '/__review/capabilities')).body.waiter_online === true);
  waiter.child.kill('SIGKILL');
  await waiter.done;

  assert.equal(existsSync(waiterFile), true, 'SIGKILL prevents cleanup so lease file remains for PID check');
  caps = await getJson(origin, '/__review/capabilities');
  assert.equal(caps.body.waiter_online, false);
  wakeRes = await postJson(origin, '/__review/wake', { unit: 'dead' });
  assert.equal(wakeRes.body.woke, false);
});

test('newer wait supersedes older wait on the same surface without losing active lease', async (t) => {
  const fx = makeSurface(t, { tag: 'supersede' });
  const state = await startLocalHost(t, fx.surface);
  const origin = originOf(state.url);

  const first = spawnWait(t, fx.surface, ['--session', 's1', '--ttl', '2500', '--fallback', '150', '--timeout', '6000']);
  await waitUntil(async () => (await getJson(origin, '/__review/capabilities')).body.waiter_online === true);

  const second = spawnWait(t, fx.surface, ['--session', 's2', '--ttl', '2500', '--fallback', '150', '--timeout', '6000']);
  const firstRes = await first.done;
  assert.equal(firstRes.code, 0, firstRes.stderr + firstRes.stdout);
  assert.equal(firstRes.json?.event, 'superseded');

  await sleep(100);
  const caps = await getJson(origin, '/__review/capabilities');
  assert.equal(caps.body.waiter_online, true, 'first wait must not delete second wait active lease');

  const wakeRes = await postJson(origin, '/__review/wake', { unit: 'winner' });
  assert.equal(wakeRes.body.woke, true);
  const secondRes = await second.done;
  assert.equal(secondRes.code, 0);
  assert.equal(secondRes.json?.event, 'wake');
  assert.equal(secondRes.json?.session_id, 's2');
});

test('wait releases lease cleanly on timeout and SIGTERM', async (t) => {
  const fx = makeSurface(t, { tag: 'cleanup' });
  const state = await startLocalHost(t, fx.surface);
  const origin = originOf(state.url);

  const timeoutWait = spawnWait(t, fx.surface, ['--timeout', '250', '--ttl', '2000', '--fallback', '60']);
  const timeoutRes = await timeoutWait.done;
  assert.equal(timeoutRes.code, 0, timeoutRes.stderr + timeoutRes.stdout);
  assert.equal(timeoutRes.json?.event, 'timeout');
  assert.equal((await getJson(origin, '/__review/capabilities')).body.waiter_online, false);

  const sigWait = spawnWait(t, fx.surface, ['--timeout', '6000', '--ttl', '2500', '--fallback', '100']);
  await waitUntil(async () => (await getJson(origin, '/__review/capabilities')).body.waiter_online === true);
  sigWait.child.kill('SIGTERM');
  const sigRes = await sigWait.done;
  assert.equal(sigRes.code, 0, sigRes.stderr + sigRes.stdout);
  assert.equal(sigRes.json?.event, 'aborted');
  assert.equal((await getJson(origin, '/__review/capabilities')).body.waiter_online, false);
});

test('preemptWaiter is a zero-write no-op without active lease and supersedes live wait', async (t) => {
  const fx = makeSurface(t, { tag: 'preempt' });
  const waiterFile = reviewHost.waiterStatePath(fx.surface);
  const noop = reviewHost.preemptWaiter(fx.surface, { takenBy: 'dsh' });
  assert.equal(noop.ok, true);
  assert.equal(noop.preempted, false);
  assert.equal(existsSync(waiterFile), false, 'must not dirty untouched surface directory');

  const waiter = spawnWait(t, fx.surface, ['--session', 'local-1', '--ttl', '2500', '--fallback', '100', '--timeout', '6000']);
  await waitUntil(() => reviewHost.readWaiterStatus(fx.surface).online === true);

  const taken = reviewHost.preemptWaiter(fx.surface, { takenBy: 'dsh:conv-1', sessionId: 'conv-1' });
  assert.equal(taken.ok, true);
  assert.equal(taken.preempted, true);

  const res = await waiter.done;
  assert.equal(res.code, 0, res.stderr + res.stdout);
  assert.equal(res.json?.event, 'superseded');
  assert.match(String(res.json?.taken_by || ''), /^dsh/);
});

test('waiter lease updates do not perturb GET /__review/version token when watch is omitted', async (t) => {
  const fx = makeSurface(t, { tag: 'version', withWatch: false });
  const state = await startLocalHost(t, fx.surface);
  const origin = originOf(state.url);

  const before = (await getJson(origin, '/__review/version')).body.token;
  const waiter = spawnWait(t, fx.surface, ['--ttl', '1200', '--fallback', '80', '--timeout', '900']);
  await waitUntil(async () => (await getJson(origin, '/__review/capabilities')).body.waiter_online === true);
  await sleep(250);
  const during = (await getJson(origin, '/__review/version')).body.token;
  assert.equal(during, before, 'review_waiter.json heartbeats must not trigger review/changed');
  await waiter.done;
  const after = (await getJson(origin, '/__review/version')).body.token;
  assert.equal(after, before);
});

test('wait rejects invalid or negative numeric CLI flags with non-zero exit', (t) => {
  const fx = makeSurface(t, { tag: 'badflags' });
  for (const args of [['--timeout', 'abc'], ['--ttl', '-1'], ['--fallback', '0']]) {
    const res = spawnSync(process.execPath, [CLI, 'wait', fx.surface, ...args], { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `expected non-zero exit for ${args.join(' ')}`);
  }
});

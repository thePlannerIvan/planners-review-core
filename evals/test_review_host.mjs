#!/usr/bin/env node
/**
 * `scripts/review-host.mjs` Node-side behavioral tests (native `node:test`).
 *
 * Covers Node-owned lifecycle invariants directly: libuv zombie reaping,
 * content-based host identity, `servedEntryIsOurs` injection matching,
 * multiline startup self-report + cloud-sync inode swap log append,
 * platform browser launch shim (`--no-open`), and out-of-bounds validation.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_PLACEHOLDER,
  CONTRACT_VERSION,
  hostAlive,
  launchBrowser,
  openReview,
  pidAlive,
  servedEntryIsOurs,
  startHost,
  startupReport,
  stopHost,
  validateSurface,
  writeSurface,
} from '../scripts/review-host.mjs';

const CLI = fileURLToPath(new URL('../scripts/review-host.mjs', import.meta.url));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function makeProject(t, tag, { bad = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), `review-host-node-${tag}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'review'), { recursive: true });
  mkdirSync(join(root, 'timeline'), { recursive: true });
  writeFileSync(
    join(root, 'review', 'index.html'),
    `<!doctype html><html><head>\n${BRIDGE_PLACEHOLDER}\n</head><body><h1>${tag}</h1></body></html>\n`,
    'utf8',
  );
  writeFileSync(join(root, 'timeline', 'data.json'), JSON.stringify({ tag }), 'utf8');
  const surface = join(root, 'review', 'review-surface.json');
  writeSurface(surface, {
    contract_version: CONTRACT_VERSION,
    id: 'test/node-side',
    title: `fixture ${tag}`,
    project_root: '..',
    dir: bad ? '../../../..' : '..',
    entry: 'review/index.html',
    feedback: 'submissions.json',
    wake: { mode: 'queue', text: '{unit} 已定。' },
    watch: ['../timeline/data.json'],
    capabilities: [],
  });
  return surface;
}

test('libuv reaps exited child PIDs and immediate host startup failure reports exit code', async (t) => {
  const child = spawn('/bin/sh', ['-c', 'exit 7'], { stdio: 'ignore' });
  await sleep(400);
  assert.equal(pidAlive(child.pid), false);
  assert.equal(child.exitCode, 7);

  const surface = makeProject(t, 'dies', { bad: true });
  await assert.rejects(
    () => startHost(surface),
    (error) => {
      assert.match(error.message, /启动失败（退出码 \d+）/);
      assert.doesNotMatch(error.message, /没有自证/);
      return true;
    },
  );
});

test('hostAlive distinguishes concurrent hosts by content rather than port', async (t) => {
  const a = makeProject(t, 'alpha');
  const b = makeProject(t, 'beta');
  const first = await startHost(a);
  t.after(() => stopHost(first));
  const second = await startHost(b);
  t.after(() => stopHost(second));

  assert.notEqual(first.port, second.port);
  assert.equal((await hostAlive(a))?.pid, first.pid);
  assert.equal((await hostAlive(b))?.pid, second.pid);
  assert.equal(await hostAlive(b, first), null);
  assert.equal(await hostAlive(a, second), null);
  assert.notEqual(await hostAlive(b, second), null);
});

test('servedEntryIsOurs recognizes bridge-injected entries (with or without placeholder) and rejects static/foreign pages', async (t) => {
  const surface = makeProject(t, 'inject');
  const entry = join(surface, '..', 'index.html');
  const disk = readFileSync(entry, 'utf8');
  const withInjection = (what) => Buffer.from(disk.replace(BRIDGE_PLACEHOLDER, what), 'utf8');

  assert.equal(
    servedEntryIsOurs(entry, withInjection('<script>window.__REVIEW_BASE__="/"</script>\n<script src="/__review/bridge.js"></script>')),
    true,
  );
  assert.equal(servedEntryIsOurs(entry, withInjection('<script>window.ReviewBridge={};</script>')), true);
  assert.equal(servedEntryIsOurs(entry, withInjection('<script src="/x.js"></script>')), true);
  assert.equal(servedEntryIsOurs(entry, withInjection(BRIDGE_PLACEHOLDER)), false);
  assert.equal(servedEntryIsOurs(entry, withInjection('')), false);
  assert.equal(servedEntryIsOurs(entry, Buffer.from('<!doctype html><html><body>someone else</body></html>', 'utf8')), false);

  const state = await startHost(surface);
  t.after(() => stopHost(state));
  const page = Buffer.from(await (await fetch(state.url)).arrayBuffer());
  assert.equal(servedEntryIsOurs(entry, page), true);

  // Raw HTML without {{REVIEW_BRIDGE}} (e.g. open-artifact.mjs) must also be recognized and reused
  const rawSurface = makeProject(t, 'raw-inject');
  const rawEntry = join(rawSurface, '..', 'index.html');
  writeFileSync(rawEntry, '<!doctype html><html><body><h1>Unmodified Report</h1></body></html>\n', 'utf8');
  const rawState = await startHost(rawSurface);
  t.after(() => stopHost(rawState));
  const rawServed = Buffer.from(await (await fetch(rawState.url)).arrayBuffer());
  assert.equal(servedEntryIsOurs(rawEntry, rawServed), true);
  assert.notEqual(await hostAlive(rawSurface, rawState), null);
  assert.equal(servedEntryIsOurs(rawEntry, readFileSync(rawEntry)), false);
});

test('startupReport parses multiline self-report and survives cloud-sync log inode replacement on stopHost', async (t) => {
  const surface = makeProject(t, 'log');
  const state = await startHost(surface);
  t.after(() => stopHost(state));

  const raw = readFileSync(state.log, 'utf8');
  assert.ok(raw.split('\n').length > 3);
  const lines = raw.split('\n').filter((one) => one.trim());
  assert.equal(
    lines.some((one) => {
      try { JSON.parse(one); return true; } catch { return false; }
    }),
    false,
  );
  assert.equal(startupReport(raw)?.url, state.url);

  // Simulate cloud sync replacing the log file inode before shutdown
  rmSync(state.log, { force: true });
  writeFileSync(state.log, raw, 'utf8');
  assert.equal(await stopHost(state), true);

  const afterStop = readFileSync(state.log, 'utf8');
  assert.ok(afterStop.length > raw.length);
  assert.match(afterStop.slice(raw.length), /SIGTERM|signal|shutdown/i);
  assert.equal(startupReport(afterStop)?.url, state.url);
  const afterLines = afterStop.split('\n').filter((one) => one.trim());
  assert.equal(
    afterLines.some((one) => {
      try { JSON.parse(one); return true; } catch { return false; }
    }),
    false,
  );
});

test('openReview and CLI open --no-open share single platform launchBrowser behavior', async (t) => {
  assert.equal(typeof launchBrowser, 'function');
  const shimDir = mkdtempSync(join(tmpdir(), 'review-host-shim-'));
  t.after(() => rmSync(shimDir, { recursive: true, force: true }));
  const record = join(shimDir, 'opened.txt');
  for (const name of ['open', 'xdg-open']) {
    const shim = join(shimDir, name);
    writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(record)}\n`, 'utf8');
    chmodSync(shim, 0o755);
  }
  const oldPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });

  const surface = makeProject(t, 'browser');
  const state = await openReview(surface, 0, true);
  t.after(() => stopHost(state));
  assert.equal(existsSync(record), true);
  assert.equal(readFileSync(record, 'utf8').trim(), state.url);
  assert.equal(state.opened, true);

  const off = await openReview(surface, 0, false);
  assert.equal(off.opened, false);
  assert.equal(readFileSync(record, 'utf8').trim().split('\n').length, 1);
  assert.equal(off.reused, true);

  const cli = spawnSync(process.execPath, [CLI, 'open', surface, '--port', '0', '--no-open'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.opened, false);
  assert.equal(readFileSync(record, 'utf8').trim().split('\n').length, 1);
});

test('validateSurface rejects out-of-bounds surface dir', (t) => {
  const surface = makeProject(t, 'outside', { bad: true });
  assert.throws(() => validateSurface(surface), /不合规/);
});

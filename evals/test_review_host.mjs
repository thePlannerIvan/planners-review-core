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

  // Raw HTML without {{REVIEW_BRIDGE}} must also be recognized and reused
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

test('consecutive open/alive calls on ordinary surfaces 100% reuse live host across all placeholder forms', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review-host-reuse-artifact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const shapes = [
    ['bare-bridge-head', `<!doctype html><html><head>\n${BRIDGE_PLACEHOLDER}\n</head><body><h1>Shape 1</h1></body></html>\n`],
    ['both-bare', `<!doctype html><html><body><h1>Shape 2</h1>\n${BRIDGE_PLACEHOLDER}\n<script>window.Example = 1</script>\n</body></html>\n`],
    ['no-close-body', '<!doctype html><html><h1>Shape 3 without body close</h1>'],
    ['legacy-src-wrapped', '<!doctype html><html><body><h1>Shape 4</h1><script src="{{REVIEW_BRIDGE}}"></script></body></html>'],
    ['legacy-inline-wrapped', '<!doctype html><html><body><h1>Shape 5</h1><script>{{REVIEW_BRIDGE}}</script></body></html>'],
  ];

  for (const [name, html] of shapes) {
    const sub = join(dir, name);
    mkdirSync(sub, { recursive: true });
    const entryFile = join(sub, 'index.html');
    const watchedHtml = join(sub, 'companion.html');
    writeFileSync(entryFile, html, 'utf8');
    writeFileSync(watchedHtml, `<!doctype html><html><body><p>watched ${name}</p></body></html>\n`, 'utf8');
    const surf = join(sub, 'review-surface.json');
    const isLegacyWrapped = name.startsWith('legacy-');
    writeSurface(surf, {
      contract_version: CONTRACT_VERSION,
      id: `test/${name}`,
      title: name,
      project_root: '.',
      dir: '.',
      entry: 'index.html',
      watch: ['index.html', 'companion.html'],
      wake: { mode: 'steer', text: 'done' },
      capabilities: [],
    });

    if (isLegacyWrapped) {
      // Validator blocks non-bare {{REVIEW_BRIDGE}}, so test hostAlive / servedEntryIsOurs equivalence directly on running host after in-place swap
      writeFileSync(entryFile, `<!doctype html><html><body><h1>${name}</h1>\n${BRIDGE_PLACEHOLDER}\n</body></html>\n`, 'utf8');
      const started = await openReview(surf, 0, false);
      t.after(() => stopHost(started));
      writeFileSync(entryFile, html, 'utf8');
      assert.equal((await hostAlive(surf))?.pid, started.pid, `hostAlive must recognize injected HTML for ${name}`);
    } else {
      const s1 = await openReview(surf, 0, false);
      t.after(() => stopHost(s1));
      const s2 = await openReview(surf, 0, false);
      assert.equal(s2.reused, true, `second openReview must reuse host for shape ${name}`);
      assert.equal(s2.pid, s1.pid, `PID must stay identical for shape ${name}`);
      assert.equal(s2.port, s1.port, `Port must stay identical for shape ${name}`);
    }
  }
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

test('headless or missing browser launcher degrades gracefully to opened:false with accessible URL and never crashes serve-review.mjs', async (t) => {
  const SERVE_REVIEW = fileURLToPath(new URL('../scripts/serve-review.mjs', import.meta.url));

  // 1) Missing browser launcher binary (PATH="" -> ENOENT) on direct `serve-review.mjs` WITHOUT --no-open
  const directSurface = makeProject(t, 'headless-direct');
  const directChild = spawn(process.execPath, [SERVE_REVIEW, directSurface, '--port', '0'], {
    env: { ...process.env, PATH: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { directChild.kill('SIGTERM'); } catch { /* ignore */ }
  });
  const directReport = await new Promise((done, fail) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => fail(new Error(`direct serve-review timeout: ${stdout}\n${stderr}`)), 8000);
    directChild.stderr.on('data', (c) => { stderr += c; });
    directChild.on('exit', (code, sig) => {
      clearTimeout(timer);
      fail(new Error(`serve-review crashed when opener missing (code=${code}, sig=${sig}): ${stdout}\n${stderr}`));
    });
    directChild.stdout.on('data', (chunk) => {
      stdout += chunk;
      const report = startupReport(stdout);
      if (report) {
        clearTimeout(timer);
        done(report);
      }
    });
  });
  assert.equal(directReport.opened, false, 'missing opener must report opened: false');
  assert.match(directReport.url, /^http:\/\/127\.0\.0\.1:\d+\//);
  // Wait briefly to confirm no async ENOENT kills the server after startup log
  await sleep(150);
  assert.equal(directChild.exitCode, null, 'serve-review must remain running after missing opener');
  const directRes = await fetch(directReport.url);
  assert.equal(directRes.status, 200);
  directChild.kill('SIGTERM');

  // 2) CLI `review-host.mjs open` with missing launcher (PATH="") degrades to opened:false, keeps daemon alive, and reuses on second call
  const cliSurface = makeProject(t, 'headless-cli');
  const open1 = spawnSync(process.execPath, [CLI, 'open', cliSurface], {
    env: { ...process.env, PATH: '' },
    encoding: 'utf8',
  });
  let open1State = null;
  try { open1State = JSON.parse(open1.stdout); } catch { /* handled below */ }
  t.after(async () => {
    const st = (open1State && open1State.pid) ? open1State : (await hostAlive(cliSurface));
    if (st) await stopHost(st);
  });
  assert.equal(open1.status, 0, `CLI open in headless env must exit 0: ${open1.stderr}\n${open1.stdout}`);
  assert.equal(open1State.opened, false);
  assert.equal(open1State.started, true);
  assert.equal((await fetch(open1State.url)).status, 200);

  const open2 = spawnSync(process.execPath, [CLI, 'open', cliSurface], {
    env: { ...process.env, PATH: '' },
    encoding: 'utf8',
  });
  assert.equal(open2.status, 0);
  const open2State = JSON.parse(open2.stdout);
  assert.equal(open2State.opened, false);
  assert.equal(open2State.reused, true);
  assert.equal(open2State.pid, open1State.pid);

  // 3) Non-zero exit launcher shim (simulating xdg-open / open failing without GUI display) on `openReview` and `start --open`
  const failShimDir = mkdtempSync(join(tmpdir(), 'review-host-fail-shim-'));
  t.after(() => rmSync(failShimDir, { recursive: true, force: true }));
  for (const name of ['open', 'xdg-open']) {
    const shim = join(failShimDir, name);
    writeFileSync(shim, '#!/bin/sh\nexit 1\n', 'utf8');
    chmodSync(shim, 0o755);
  }
  const oldPath = process.env.PATH;
  process.env.PATH = `${failShimDir}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });

  const failOpenSurface = makeProject(t, 'headless-fail-shim');
  const degraded = await openReview(failOpenSurface, 0, true);
  t.after(() => stopHost(degraded));
  assert.equal(degraded.opened, false);
  assert.equal((await fetch(degraded.url)).status, 200);

  const startOpenSurface = makeProject(t, 'headless-start-open');
  const startOpenRes = spawnSync(process.execPath, [CLI, 'start', startOpenSurface, '--open'], {
    env: { ...process.env, PATH: `${failShimDir}:${oldPath}` },
    encoding: 'utf8',
  });
  let startOpenState = null;
  try { startOpenState = JSON.parse(startOpenRes.stdout); } catch { /* handled below */ }
  t.after(async () => {
    const st = (startOpenState && startOpenState.pid) ? startOpenState : (await hostAlive(startOpenSurface));
    if (st) await stopHost(st);
  });
  assert.equal(startOpenRes.status, 0, `CLI start --open in headless env must exit 0: ${startOpenRes.stderr}\n${startOpenRes.stdout}`);
  assert.equal(startOpenState.opened, false);
  assert.equal((await fetch(startOpenState.url)).status, 200);
});

test('host only supplies the bridge, including for legacy extension flags', async () => {
  const { renderLocalHtmlBytes } = await import('../scripts/review-host.mjs')
  const html = '<body>\n{{REVIEW_BRIDGE}}\n<script>window.Example = 1</script></body>'
  const page = String(renderLocalHtmlBytes(html, { annotate: true }))
  assert.match(page, /__review\/bridge.js/)
  assert.match(page, /window.Example = 1/)
  assert.doesNotMatch(page, /ReviewAnnotate/)
})

function startWithPreload(surface, script, options) {
  const path = join(surface, '..', 'startup.cjs');
  writeFileSync(path, script);
  const previous = process.env.NODE_OPTIONS;
  try {
    process.env.NODE_OPTIONS = '--require ' + JSON.stringify(path);
    return startHost(surface, 0, options);
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
}

test('startup handshake survives log fallback disconnecting before the ready frame completes', async t => {
  const surface = makeProject(t, 'disconnect');
  const state = await startWithPreload(surface, `
    const send = process.send.bind(process);
    process.send = (...args) => process.once('disconnect', () => {
      send(...args);
      setImmediate(() => console.log('late frame attempted'));
    });
  `);
  t.after(() => stopHost(state));
  for (let i = 0; i < 100 && !readFileSync(state.log, 'utf8').includes('late frame attempted'); i++) await sleep(20);
  const log = readFileSync(state.log, 'utf8');
  assert.match(log, /late frame attempted/);
  assert.doesNotMatch(log, /uncaughtException/);
  assert.equal((await hostAlive(surface))?.pid, state.pid);
});

test('startup deadline discards foreign PID reports and reaps the stalled child', async t => {
  const surface = makeProject(t, 'deadline');
  const marker = join(surface, '..', 'child.pid');
  const childPid = () => Number(readFileSync(marker, 'utf8'));
  t.after(() => {
    if (existsSync(marker) && pidAlive(childPid())) process.kill(childPid(), 'SIGKILL');
  });
  await assert.rejects(startWithPreload(surface, `
    require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid));
    const stale = { type: 'ready', pid: process.ppid, port: 12345, url: 'http://127.0.0.1:12345/index.html' };
    console.log(JSON.stringify(stale));
    process.send(stale);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  `, { startupTimeoutMs: 1500 }), /没有自证/);
  assert.equal(pidAlive(childPid()), false);
});

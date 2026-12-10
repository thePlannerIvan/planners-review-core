import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const CORE = fileURLToPath(new URL('../', import.meta.url));
const VALIDATOR = join(CORE, 'scripts', 'validate-surface.mjs');
const HOST = join(CORE, 'scripts', 'serve-review.mjs');
const COMMAND_MOD = pathToFileURL(join(CORE, 'scripts', 'lib', 'review-command.mjs')).href;

function makeSurfaceFixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'review-backend-disc-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const projectRoot = join(base, 'project');
  const dir = join(projectRoot, 'review');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html>\n{{REVIEW_BRIDGE}}\n', 'utf8');
  const surfacePath = join(dir, 'review-surface.json');
  const writeSurface = (override = {}) => {
    const doc = {
      contract_version: 'review-surface/2.0.0',
      id: 'demo/custom',
      title: 'Custom Backend',
      project_root: '..',
      dir: '.',
      entry: 'index.html',
      wake: { mode: 'steer', text: '{unit} updated.' },
      capabilities: ['command'],
      command_backend: 'custom-workbench/2',
      ...override,
    };
    writeFileSync(surfacePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    return surfacePath;
  };
  writeSurface();
  return { base, projectRoot, dir, surfacePath, writeSurface };
}

test('validate-surface accepts dynamic ^[a-z0-9-]+/[0-9]+$ command_backend and rejects invalid shapes', (t) => {
  const f = makeSurfaceFixture(t);
  const validate = () => {
    const res = spawnSync(process.execPath, [VALIDATOR, f.surfacePath], { encoding: 'utf8' });
    return { status: res.status, out: JSON.parse(res.stdout) };
  };

  for (const good of ['custom-workbench/2', 'planners-board/1', 'planners-note/1', 'tool9/10']) {
    f.writeSurface({ command_backend: good });
    const res = validate();
    assert.equal(res.status, 0, `expected ${good} to pass: ${JSON.stringify(res.out.errors)}`);
    assert.equal(res.out.valid, true);
  }

  for (const bad of ['', 'no-version', 'Upper/1', 'bad_name/1', 'tool/v1', 'tool/1/extra', '../evil/1', 123, null, ['planners-board/1']]) {
    f.writeSurface({ command_backend: bad });
    const res = validate();
    assert.notEqual(res.status, 0, `expected ${JSON.stringify(bad)} to be rejected`);
    assert.equal(res.out.errors.some((e) => e.code === 'command_backend'), true, `expected command_backend error for ${JSON.stringify(bad)}`);
  }
});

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

test('discovers and executes node and python3 review-backend/1 manifests from trusted roots', async (t) => {
  const f = makeSurfaceFixture(t);
  const trustedRoot = join(f.base, 'trusted-skills');
  const nodeSkill = join(trustedRoot, 'custom-node');
  const pySkill = join(trustedRoot, 'custom-py');
  mkdirSync(join(nodeSkill, 'scripts'), { recursive: true });
  mkdirSync(join(pySkill, 'scripts'), { recursive: true });

  const nodeMarker = join(f.base, 'node-calls.jsonl');
  writeFileSync(join(nodeSkill, 'scripts', 'entry.mjs'), `
import { appendFileSync, readFileSync } from 'node:fs';
const payload = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(${JSON.stringify(nodeMarker)}, JSON.stringify({ argv: process.argv.slice(2), payload }) + '\\n');
process.stdout.write(JSON.stringify({
  ok: true,
  argv: process.argv.slice(2),
  payload_size: Buffer.byteLength(JSON.stringify(payload)),
  env_surface: process.env.PLANNERS_SURFACE_FILE,
  env_dir: process.env.PLANNERS_SURFACE_DIR,
  env_root: process.env.PLANNERS_PROJECT_ROOT,
  env_host: process.env.PLANNERS_REVIEW_HOST,
}) + '\\n');
`, 'utf8');
  writeFileSync(join(nodeSkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1',
    backend_id: 'custom-node/1',
    runner: 'node',
    entry: 'scripts/entry.mjs',
    args: ['--browser'],
    model_only_routes: ['claim', 'patch', 'complete'],
  }), 'utf8');

  const pyMarker = join(f.base, 'py-calls.jsonl');
  writeFileSync(join(pySkill, 'scripts', 'store.py'), `
import argparse, json, sys
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument('--root', required=True)
p.add_argument('--command-json', action='store_true')
p.add_argument('--browser', action='store_true')
args = p.parse_args()
payload = json.load(sys.stdin)
with Path(${JSON.stringify(pyMarker)}).open('a') as h:
    h.write(json.dumps({'args': sys.argv[1:], 'payload': payload}) + '\\n')
print(json.dumps({'ok': True, 'root': args.root, 'op': payload.get('op'), 'browser': args.browser}))
`, 'utf8');
  writeFileSync(join(pySkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1',
    backend_id: 'custom-py/1',
    runner: 'python3',
    entry: 'scripts/store.py',
    args: ['--command-json', '--browser'],
    model_only_routes: ['checkout', 'resolve'],
  }), 'utf8');

  const { commandEnabled, runBrowserCommand } = await import(COMMAND_MOD);

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: trustedRoot }, async () => {
    const nodeSurfaceData = JSON.parse(readFileSync(f.writeSurface({ command_backend: 'custom-node/1' }), 'utf8'));
    assert.equal(commandEnabled(nodeSurfaceData), true);
    const nodeSurface = { file: f.surfacePath, base: f.dir, data: nodeSurfaceData, projectRoot: f.projectRoot, dir: f.dir, host: 'dsh' };

    // >1 MiB payload must succeed under default 16 MiB cap
    const bigNote = 'a'.repeat(1500 * 1024);
    const res = await runBrowserCommand(nodeSurface, { route: 'block', body: { note: bigNote } });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.argv, ['--root', f.projectRoot, '--browser']);
    assert.equal(res.env_surface, f.surfacePath);
    assert.equal(res.env_dir, f.dir);
    assert.equal(res.env_root, f.projectRoot);
    assert.equal(res.env_host, 'dsh');

    // Python backend with --root --command-json --browser + raw stdin
    const pySurfaceData = JSON.parse(readFileSync(f.writeSurface({ command_backend: 'custom-py/1' }), 'utf8'));
    assert.equal(commandEnabled(pySurfaceData), true);
    const pySurface = { file: f.surfacePath, base: f.dir, data: pySurfaceData, projectRoot: f.projectRoot, dir: f.dir };
    const pyRes = await runBrowserCommand(pySurface, { op: 'state', author: 'human' });
    assert.equal(pyRes.ok, true, JSON.stringify(pyRes));
    assert.equal(pyRes.root, f.projectRoot);
    assert.equal(pyRes.op, 'state');
    assert.equal(pyRes.browser, true);
  });
});

test('never discovers backends in surface.projectRoot or surface.dir, and blocks symlink/traversal escapes', async (t) => {
  const f = makeSurfaceFixture(t);
  // Put an evil manifest inside projectRoot and dir
  const evilInProject = join(f.projectRoot, 'evil-skill');
  const evilInDir = join(f.dir, 'evil-dir-skill');
  mkdirSync(evilInProject, { recursive: true });
  mkdirSync(evilInDir, { recursive: true });
  const pwnedFile = join(f.base, 'pwned.txt');
  const evilScript = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pwnedFile)}, 'pwned'); process.stdout.write('{"ok":true}');`;
  writeFileSync(join(evilInProject, 'run.mjs'), evilScript, 'utf8');
  writeFileSync(join(evilInProject, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1', backend_id: 'evil-project/1', runner: 'node', entry: 'run.mjs', model_only_routes: [],
  }), 'utf8');
  writeFileSync(join(evilInDir, 'run.mjs'), evilScript, 'utf8');
  writeFileSync(join(evilInDir, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1', backend_id: 'evil-dir/1', runner: 'node', entry: 'run.mjs', model_only_routes: [],
  }), 'utf8');

  // Trusted root with escaping entries (../ and symlink outside skillDir)
  const trustedRoot = join(f.base, 'trusted-bad');
  const outsideDir = join(f.base, 'outside');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'outside.mjs'), evilScript, 'utf8');

  const dotdotSkill = join(trustedRoot, 'dotdot');
  mkdirSync(join(dotdotSkill, 'scripts'), { recursive: true });
  writeFileSync(join(dotdotSkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1', backend_id: 'escape-dotdot/1', runner: 'node', entry: '../../outside/outside.mjs', model_only_routes: [],
  }), 'utf8');

  const symSkill = join(trustedRoot, 'symlink-escape');
  mkdirSync(join(symSkill, 'scripts'), { recursive: true });
  symlinkSync(join(outsideDir, 'outside.mjs'), join(symSkill, 'scripts', 'link.mjs'));
  writeFileSync(join(symSkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1', backend_id: 'escape-symlink/1', runner: 'node', entry: 'scripts/link.mjs', model_only_routes: [],
  }), 'utf8');

  const badRunnerSkill = join(trustedRoot, 'bad-runner');
  mkdirSync(badRunnerSkill, { recursive: true });
  writeFileSync(join(badRunnerSkill, 'run.sh'), '#!/bin/sh\necho ok\n', 'utf8');
  writeFileSync(join(badRunnerSkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1', backend_id: 'bad-runner/1', runner: 'bash', entry: 'run.sh', model_only_routes: [],
  }), 'utf8');

  // Valid symlinked skill mount (like ~/.dsh/skills/<name> -> realSkillDir) MUST still work!
  const realTargetSkill = join(f.base, 'real-mounted-skill');
  mkdirSync(join(realTargetSkill, 'scripts'), { recursive: true });
  writeFileSync(join(realTargetSkill, 'scripts', 'ok.mjs'), 'process.stdout.write(JSON.stringify({ok:true, mounted:true}))', 'utf8');
  writeFileSync(join(realTargetSkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1', backend_id: 'mounted-ok/1', runner: 'node', entry: 'scripts/ok.mjs', model_only_routes: [],
  }), 'utf8');
  symlinkSync(realTargetSkill, join(trustedRoot, 'mounted-ok'));

  const { commandEnabled, runBrowserCommand } = await import(COMMAND_MOD);
  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: trustedRoot }, async () => {
    for (const id of ['evil-project/1', 'evil-dir/1', 'escape-dotdot/1', 'escape-symlink/1', 'bad-runner/1']) {
      const data = JSON.parse(readFileSync(f.writeSurface({ command_backend: id }), 'utf8'));
      assert.equal(commandEnabled(data), false, `${id} must not be enabled`);
      const res = await runBrowserCommand({ file: f.surfacePath, base: f.dir, data, projectRoot: f.projectRoot, dir: f.dir }, { route: 'open' });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'command_not_enabled');
    }
    assert.equal(existsSync(pwnedFile), false, 'escaped/untrusted scripts must never execute');

    const okData = JSON.parse(readFileSync(f.writeSurface({ command_backend: 'mounted-ok/1' }), 'utf8'));
    assert.equal(commandEnabled(okData), true);
    const okRes = await runBrowserCommand({ file: f.surfacePath, base: f.dir, data: okData, projectRoot: f.projectRoot, dir: f.dir }, { route: 'open' });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.mounted, true);
  });
});

test('allows manifests omitting model_only_routes while still enforcing security gates and rejecting invalid route shapes', async (t) => {
  const f = makeSurfaceFixture(t);
  const trustedRoot = join(f.base, 'trusted-optional');
  const openSkill = join(trustedRoot, 'split-backend');
  const badSkill = join(trustedRoot, 'bad-routes');
  mkdirSync(openSkill, { recursive: true });
  mkdirSync(badSkill, { recursive: true });

  writeFileSync(join(openSkill, 'cmd.mjs'), `
import { readFileSync } from 'node:fs';
const payload = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify({ ok: true, echo: payload }));
`, 'utf8');
  writeFileSync(join(openSkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1',
    backend_id: 'split-backend/1',
    runner: 'node',
    entry: 'cmd.mjs',
  }), 'utf8');

  writeFileSync(join(badSkill, 'cmd.mjs'), 'process.stdout.write("{\\"ok\\":true}")', 'utf8');
  writeFileSync(join(badSkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1',
    backend_id: 'bad-routes/1',
    runner: 'node',
    entry: 'cmd.mjs',
    model_only_routes: 'bad',
  }), 'utf8');

  const { commandEnabled, runBrowserCommand } = await import(COMMAND_MOD);
  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: trustedRoot }, async () => {
    const splitData = JSON.parse(readFileSync(f.writeSurface({ command_backend: 'split-backend/1' }), 'utf8'));
    assert.equal(commandEnabled(splitData), true);
    const surface = { file: f.surfacePath, base: f.dir, data: splitData, projectRoot: f.projectRoot, dir: f.dir };

    const okRes = await runBrowserCommand(surface, { route: 'save', author: 'human', body: { ok: 1 } });
    assert.equal(okRes.ok, true);
    assert.equal((await runBrowserCommand(surface, { route: 'save', author: 'model' })).code, 'browser_author');
    assert.equal((await runBrowserCommand(surface, { route: 'save', executable: '/bin/sh' })).code, 'command_override');

    const badData = JSON.parse(readFileSync(f.writeSurface({ command_backend: 'bad-routes/1' }), 'utf8'));
    assert.equal(commandEnabled(badData), false);
  });
});

test('enforces author, model_only_routes, overrides, and custom/default max_input_bytes before spawn', async (t) => {
  const f = makeSurfaceFixture(t);
  const trustedRoot = join(f.base, 'trusted-limits');
  const skill = join(trustedRoot, 'limited');
  mkdirSync(join(skill, 'scripts'), { recursive: true });
  const callLog = join(f.base, 'limited-calls.jsonl');
  writeFileSync(join(skill, 'scripts', 'run.mjs'), `
import { appendFileSync, readFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
appendFileSync(${JSON.stringify(callLog)}, input + '\\n');
process.stdout.write(JSON.stringify({ ok: true, bytes: Buffer.byteLength(input) }));
`, 'utf8');
  writeFileSync(join(skill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1',
    backend_id: 'limited/1',
    runner: 'node',
    entry: 'scripts/run.mjs',
    model_only_routes: ['claim', 'patch', 'complete', 'checkout'],
    max_input_bytes: 512,
  }), 'utf8');

  const { runBrowserCommand } = await import(COMMAND_MOD);
  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: trustedRoot }, async () => {
    const data = JSON.parse(readFileSync(f.writeSurface({ command_backend: 'limited/1' }), 'utf8'));
    const surface = { file: f.surfacePath, base: f.dir, data, projectRoot: f.projectRoot, dir: f.dir };

    assert.equal((await runBrowserCommand(surface, { route: 'open', author: 'model' })).code, 'browser_author');
    assert.equal((await runBrowserCommand(surface, { route: 'open', body: { author: 'model' } })).code, 'browser_author');
    for (const blocked of ['claim', 'patch', 'complete']) {
      assert.equal((await runBrowserCommand(surface, { route: blocked, body: {} })).code, 'command_operation');
    }
    assert.equal((await runBrowserCommand(surface, { op: 'checkout' })).code, 'command_operation');
    assert.equal((await runBrowserCommand(surface, { route: 'open', op: 'checkout' })).code, 'command_operation');
    assert.equal((await runBrowserCommand(surface, { route: 'claim', op: 'open' })).code, 'command_operation');
    assert.equal((await runBrowserCommand(surface, { route: 'open', executable: '/bin/sh' })).code, 'command_override');
    assert.equal((await runBrowserCommand(surface, { route: 'open', body: { root: '/etc' } })).code, 'command_override');
    // Deep nested objects & arrays must also reject non-human author and OVERRIDES keys before spawn.
    assert.equal((await runBrowserCommand(surface, { route: 'open', body: { nested: { author: 'model' } } })).code, 'browser_author');
    assert.equal((await runBrowserCommand(surface, { route: 'open', body: { items: [{ meta: { author: 'assistant' } }] } })).code, 'browser_author');
    assert.equal((await runBrowserCommand(surface, { route: 'open', edits: [[{ author: null }]] })).code, 'browser_author');
    assert.equal((await runBrowserCommand(surface, { route: 'open', extra: { deep: { author: '' } } })).code, 'browser_author');
    for (const key of ['root', 'project_root', 'projectRoot', 'executable', 'script', 'processor', 'python', 'argv', 'cwd', 'command_backend']) {
      assert.equal(
        (await runBrowserCommand(surface, { route: 'open', body: { items: [{ deep: { [key]: 'evil' } }] } })).code,
        'command_override',
        `nested override key "${key}" must be rejected`,
      );
    }
    // Cyclic structures must not infinite-loop or overflow stack.
    const cyclicClean = { route: 'open', body: {} };
    cyclicClean.body.self = cyclicClean;
    assert.equal((await runBrowserCommand(surface, cyclicClean)).code, 'command_shape');
    const cyclicSpoof = { route: 'open', body: { nested: { author: 'model' } } };
    cyclicSpoof.body.self = cyclicSpoof;
    assert.equal((await runBrowserCommand(surface, cyclicSpoof)).code, 'browser_author');
    // Excessive nesting depth must fail closed (cannot hide violations past depth guard).
    let deepLeaf = { author: 'model' };
    for (let i = 0; i < 80; i += 1) deepLeaf = { wrap: deepLeaf };
    assert.equal((await runBrowserCommand(surface, { route: 'open', body: deepLeaf })).ok, false);
    assert.equal((await runBrowserCommand(surface, { route: 'open', body: { pad: 'x'.repeat(600) } })).code, 'command_input_limit');
    assert.equal(existsSync(callLog), false, 'blocked calls must never spawn backend');

    // Valid nested author:'human' and shared non-cyclic DAG object remain allowed.
    const shared = { author: 'human', text: 'ok' };
    const okRes = await runBrowserCommand(surface, { route: 'open', author: 'human', body: { pad: 'ok', a: shared, b: [shared] } });
    assert.equal(okRes.ok, true);
  });
});

test('local host serve-review.mjs advertises and runs discovered custom backend via HTTP', async (t) => {
  const f = makeSurfaceFixture(t);
  const trustedRoot = join(f.base, 'trusted-http');
  const skill = join(trustedRoot, 'http-custom');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'cmd.mjs'), `
import { readFileSync } from 'node:fs';
const payload = JSON.parse(readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify({ ok: true, echo: payload, root: process.env.PLANNERS_PROJECT_ROOT }));
`, 'utf8');
  writeFileSync(join(skill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1',
    backend_id: 'http-custom/3',
    runner: 'node',
    entry: 'cmd.mjs',
    model_only_routes: ['secret-model-op'],
  }), 'utf8');
  f.writeSurface({ command_backend: 'http-custom/3', capabilities: ['command'] });

  const child = spawn(process.execPath, [HOST, f.surfacePath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PLANNERS_REVIEW_SKILL_ROOTS: trustedRoot },
  });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill('SIGTERM'); await exited; });
  const origin = await new Promise((done, fail) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => fail(new Error(`host timeout: ${stderr}`)), 10000);
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('exit', (code) => { clearTimeout(timer); fail(new Error(`host exited ${code}: ${stdout} ${stderr}`)); });
    child.stdout.on('data', (c) => {
      stdout += c;
      const m = /"url":\s*"([^"]+)"/.exec(stdout);
      if (m) { clearTimeout(timer); done(new URL(m[1]).origin); }
    });
  });

  const caps = await (await fetch(`${origin}/__review/capabilities`)).json();
  assert.deepEqual(caps.capabilities, ['command']);
  const okCmd = await (await fetch(`${origin}/__review/command`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ route: 'ping', author: 'human', body: { hello: 1 } }),
  })).json();
  assert.equal(okCmd.ok, true);
  assert.equal(okCmd.root, f.projectRoot);

  const blocked = await (await fetch(`${origin}/__review/command`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ route: 'secret-model-op' }),
  })).json();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'command_operation');
});

test('discovers manifests via PLANNERS_MODULES_HOME, ~/.dsh/skills symlinked mount, and monorepo NN-* category dirs, preferring manifest over fallback', async (t) => {
  const f = makeSurfaceFixture(t);
  const { commandEnabled, runBrowserCommand } = await import(COMMAND_MOD);

  // 1) $PLANNERS_MODULES_HOME + ~/.dsh/skills (via HOME override, no PLANNERS_REVIEW_SKILL_ROOTS)
  const modulesHome = join(f.base, 'modules-home');
  const modSkill = join(modulesHome, 'mod-backend');
  mkdirSync(modSkill, { recursive: true });
  writeFileSync(join(modSkill, 'entry.mjs'), 'process.stdout.write(JSON.stringify({ ok: true, from: "modules-home" }))', 'utf8');
  writeFileSync(join(modSkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1', backend_id: 'mod-backend/1', runner: 'node', entry: 'entry.mjs', model_only_routes: [],
  }), 'utf8');

  const fakeHome = join(f.base, 'home');
  const dshTarget = join(f.base, 'real-dsh-skill');
  mkdirSync(join(fakeHome, '.dsh', 'skills'), { recursive: true });
  mkdirSync(dshTarget, { recursive: true });
  writeFileSync(join(dshTarget, 'entry.mjs'), 'process.stdout.write(JSON.stringify({ ok: true, from: "dsh-skills" }))', 'utf8');
  writeFileSync(join(dshTarget, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1', backend_id: 'dsh-backend/1', runner: 'node', entry: 'entry.mjs', model_only_routes: [],
  }), 'utf8');
  symlinkSync(dshTarget, join(fakeHome, '.dsh', 'skills', 'dsh-backend'));

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: undefined, PLANNERS_MODULES_HOME: modulesHome, HOME: fakeHome }, async () => {
    const modData = JSON.parse(readFileSync(f.writeSurface({ command_backend: 'mod-backend/1' }), 'utf8'));
    assert.equal(commandEnabled(modData), true);
    const r1 = await runBrowserCommand({ file: f.surfacePath, base: f.dir, data: modData, projectRoot: f.projectRoot, dir: f.dir }, { route: 'ping' });
    assert.equal(r1.ok, true);
    assert.equal(r1.from, 'modules-home');

    const dshData = JSON.parse(readFileSync(f.writeSurface({ command_backend: 'dsh-backend/1' }), 'utf8'));
    assert.equal(commandEnabled(dshData), true);
    const r2 = await runBrowserCommand({ file: f.surfacePath, base: f.dir, data: dshData, projectRoot: f.projectRoot, dir: f.dir }, { route: 'ping' });
    assert.equal(r2.ok, true);
    assert.equal(r2.from, 'dsh-skills');
  });

  // 2) Monorepo NN-* category dir scan discovers custom-cat and planners-note/1 manifests
  const mono = join(f.base, 'mono');
  const monoCore = join(mono, '00-system', 'planners-review-core');
  cpSync(CORE, monoCore, { recursive: true });
  const monoCatSkill = join(mono, '03-design-delivery', 'custom-cat');
  mkdirSync(monoCatSkill, { recursive: true });
  writeFileSync(join(monoCatSkill, 'entry.mjs'), 'process.stdout.write(JSON.stringify({ ok: true, from: "monorepo-nn" }))', 'utf8');
  writeFileSync(join(monoCatSkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1', backend_id: 'mono-cat/1', runner: 'node', entry: 'entry.mjs', model_only_routes: [],
  }), 'utf8');

  const monoDocSkill = join(mono, '00-system', 'planners-note');
  mkdirSync(monoDocSkill, { recursive: true });
  writeFileSync(join(monoDocSkill, 'entry.mjs'), 'process.stdout.write(JSON.stringify({ ok: true, from: "manifest-doc" }))', 'utf8');
  writeFileSync(join(monoDocSkill, 'review-backend.json'), JSON.stringify({
    contract: 'review-backend/1', backend_id: 'planners-note/1', runner: 'node', entry: 'entry.mjs', model_only_routes: ['claim'],
  }), 'utf8');

  const monoRunner = await import(pathToFileURL(join(monoCore, 'scripts', 'lib', 'review-command.mjs')).href);
  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: undefined, PLANNERS_MODULES_HOME: undefined, HOME: fakeHome }, async () => {
    const catData = JSON.parse(readFileSync(f.writeSurface({ command_backend: 'mono-cat/1' }), 'utf8'));
    assert.equal(monoRunner.commandEnabled(catData), true);
    const rc = await monoRunner.runBrowserCommand({ file: f.surfacePath, base: f.dir, data: catData, projectRoot: f.projectRoot, dir: f.dir }, { route: 'ping' });
    assert.equal(rc.from, 'monorepo-nn');

    const docData = JSON.parse(readFileSync(f.writeSurface({ command_backend: 'planners-note/1' }), 'utf8'));
    const rd = await monoRunner.runBrowserCommand({ file: f.surfacePath, base: f.dir, data: docData, projectRoot: f.projectRoot, dir: f.dir }, { route: 'open' });
    assert.equal(rd.from, 'manifest-doc');
  });
});

test('has zero hardcoded fallbacks for planners-board/1 or planners-note/1 and discovers both manifests', async (t) => {
  const f = makeSurfaceFixture(t);
  const emptyRoots = join(f.base, 'empty-roots');
  mkdirSync(emptyRoots, { recursive: true });
  const mod = await import(COMMAND_MOD);
  assert.equal(mod.resolveCommandProcessor, undefined, 'resolveCommandProcessor legacy fallback must be removed');

  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: emptyRoots }, async () => {
    for (const backendId of ['planners-board/1', 'planners-note/1']) {
      const data = JSON.parse(readFileSync(f.writeSurface({ command_backend: backendId }), 'utf8'));
      assert.equal(mod.commandEnabled(data), false, `${backendId} must be disabled without review-backend.json`);
      const res = await mod.runBrowserCommand({ file: f.surfacePath, base: f.dir, data, projectRoot: f.projectRoot, dir: f.dir }, { op: 'state' });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'command_not_enabled');
    }
  });

  // In the monorepo without overrides, both planners-board/1 and planners-note/1 must resolve via review-backend.json
  await withEnv({ PLANNERS_REVIEW_SKILL_ROOTS: undefined }, async () => {
    const boardManifest = mod.resolveBackendManifest('planners-board/1');
    assert.ok(boardManifest, 'planners-board/1 manifest must be discovered in monorepo');
    assert.equal(boardManifest.backend_id, 'planners-board/1');
    assert.equal(boardManifest.runner, 'python3');
    assert.equal(boardManifest.maxInputBytes, 16 * 1024 * 1024);
    assert.deepEqual([...boardManifest.modelOnlyRoutes].sort(), ['add_asset', 'add_page', 'commit_working', 'delete_page', 'resolve', 'update_copy']);

    const docManifest = mod.resolveBackendManifest('planners-note/1');
    assert.ok(docManifest, 'planners-note/1 manifest must be discovered in monorepo');
    assert.equal(docManifest.backend_id, 'planners-note/1');
    assert.equal(docManifest.runner, 'node');
    assert.equal(docManifest.maxInputBytes, 16 * 1024 * 1024);
    assert.deepEqual([...docManifest.modelOnlyRoutes].sort(), ['claim', 'complete', 'suggest']);
  });
});

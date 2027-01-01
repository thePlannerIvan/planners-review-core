import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createBuildFingerprintTracker,
  isReadOnlyCommandPayload,
  staleHostFailure,
} from './review-seam-core.mjs';

const CORE_DIR = fileURLToPath(new URL('../../', import.meta.url));
const coreBuildTracker = createBuildFingerprintTracker();
coreBuildTracker.pinFiles([
  join(CORE_DIR, 'scripts', 'lib', 'review-seam-core.mjs'),
  join(CORE_DIR, 'scripts', 'lib', 'review-command.mjs'),
  join(CORE_DIR, 'scripts', 'review-host.mjs'),
  join(CORE_DIR, 'scripts', 'validate-surface.mjs'),
  join(CORE_DIR, 'scripts', 'serve-review.mjs'),
]);
const pinnedBackendScopes = new Set();
const OVERRIDES = ['root', 'project_root', 'projectRoot', 'executable', 'script', 'processor', 'python', 'argv', 'cwd', 'command_backend'];
const MANIFEST_NAME = 'review-backend.json';
const MANIFEST_CONTRACT = 'review-backend/1';
const BACKEND_ID_RE = /^[a-z0-9-]+\/[0-9]+$/;
const CATEGORY_DIR_RE = /^\d{2}-/;
const DEFAULT_MAX_INPUT_BYTES = 16 * 1024 * 1024;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const MAX_PAYLOAD_DEPTH = 64;
const TIMEOUT_MS = 20000;
const DEFAULT_WORKER_IDLE_MS = 10 * 60 * 1000;
const WORKER_SHUTDOWN_GRACE_MS = 1000;
const failure = (code, error) => ({ ok: false, code, error });

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function nnCategoryDirs(parentDir) {
  try {
    return readdirSync(parentDir, { withFileTypes: true })
      .filter((d) => CATEGORY_DIR_RE.test(d.name) && (d.isDirectory() || d.isSymbolicLink()))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((d) => join(parentDir, d.name));
  } catch {
    return [];
  }
}

const manifestCache = new Map();
let trustedRootsCache = null;

function trustedRootsEnvKey() {
  return [
    process.env.PLANNERS_REVIEW_SKILL_ROOTS ?? '',
    process.env.PLANNERS_MODULES_HOME ?? '',
    process.env.HOME ?? '',
  ].join('\0');
}

// Only host-owned trusted installed Skill roots are scanned. Neither surface nor
// payload may supply an executable path, and surface.projectRoot / surface.dir are never scanned.
function trustedSkillRoots(refresh = false) {
  const envKey = trustedRootsEnvKey();
  if (!refresh && trustedRootsCache && trustedRootsCache.key === envKey) {
    return trustedRootsCache.roots;
  }
  let roots;
  if (process.env.PLANNERS_REVIEW_SKILL_ROOTS !== undefined) {
    roots = [...new Set(
      process.env.PLANNERS_REVIEW_SKILL_ROOTS
        .split(delimiter)
        .map((s) => s.trim())
        .filter(Boolean),
    )];
  } else {
    const collected = [];
    if (process.env.PLANNERS_MODULES_HOME?.trim()) {
      collected.push(process.env.PLANNERS_MODULES_HOME.trim());
    }
    const siblingRoot = dirname(CORE_DIR);
    collected.push(siblingRoot);
    if (CATEGORY_DIR_RE.test(basename(siblingRoot))) {
      collected.push(...nnCategoryDirs(dirname(siblingRoot)));
    }
    let here = CORE_DIR;
    for (let depth = 0; depth < 6; depth += 1) {
      const libraryDir = join(here, '02-skills-library');
      if (existsSync(libraryDir)) {
        collected.push(...nnCategoryDirs(libraryDir));
      }
      const parent = dirname(here);
      if (parent === here) break;
      here = parent;
    }
    const home = homedir();
    for (const runtime of ['.codex/skills', '.dsh/skills', '.claude/skills', '.agents/skills', '.gemini/config/skills', '.planners-modules']) {
      collected.push(join(home, runtime));
    }
    roots = [...new Set(collected)];
  }
  trustedRootsCache = { key: envKey, roots };
  return roots;
}

function loadBackendManifestWithMeta(skillDir) {
  const manifestPath = join(skillDir, MANIFEST_NAME);
  if (!existsSync(manifestPath)) return null;
  let realSkillDir;
  let realManifest;
  let manifestStat;
  let raw;
  try {
    realSkillDir = realpathSync(skillDir);
    if (!statSync(realSkillDir).isDirectory()) return null;
    realManifest = realpathSync(manifestPath);
    manifestStat = statSync(realManifest);
    if (!realManifest.startsWith(realSkillDir + sep) || !manifestStat.isFile()) return null;
    raw = JSON.parse(readFileSync(realManifest, 'utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(raw)) return null;
  if (raw.contract !== MANIFEST_CONTRACT) return null;
  if (typeof raw.backend_id !== 'string' || !BACKEND_ID_RE.test(raw.backend_id)) return null;
  if (raw.runner !== 'node' && raw.runner !== 'python3') return null;
  if (typeof raw.entry !== 'string' || raw.entry.length === 0 || raw.entry.includes('\0') || isAbsolute(raw.entry)) {
    return null;
  }
  if (raw.model_only_routes !== undefined && (!Array.isArray(raw.model_only_routes) || !raw.model_only_routes.every((r) => typeof r === 'string' && r.length > 0))) {
    return null;
  }
  if (raw.args !== undefined && (!Array.isArray(raw.args) || !raw.args.every((a) => typeof a === 'string'))) {
    return null;
  }
  if (raw.max_input_bytes !== undefined && (!Number.isInteger(raw.max_input_bytes) || raw.max_input_bytes <= 0)) {
    return null;
  }
  if (raw.worker_stdio !== undefined && typeof raw.worker_stdio !== 'boolean') {
    return null;
  }
  let readOnlyCommands = null;
  if (raw.read_only_commands !== undefined) {
    if (!isPlainObject(raw.read_only_commands)) return null;
    const { keys, values } = raw.read_only_commands;
    if (
      !Array.isArray(keys)
      || keys.length === 0
      || !keys.every((k) => typeof k === 'string' && k.length > 0)
      || !Array.isArray(values)
      || values.length === 0
      || !values.every((v) => typeof v === 'string' && v.length > 0)
    ) {
      return null;
    }
    readOnlyCommands = { keys: [...keys], values: [...values] };
  }

  let realEntry;
  let entryStat;
  try {
    const lexicalEntry = resolve(realSkillDir, raw.entry);
    if (!lexicalEntry.startsWith(realSkillDir + sep)) return null;
    realEntry = realpathSync(lexicalEntry);
    entryStat = statSync(realEntry);
    if (!realEntry.startsWith(realSkillDir + sep) || !entryStat.isFile()) return null;
  } catch {
    return null;
  }

  const manifest = {
    contract: raw.contract,
    backend_id: raw.backend_id,
    runner: raw.runner,
    entry: realEntry,
    manifestPath: realManifest,
    skillDir: realSkillDir,
    args: raw.args ?? [],
    modelOnlyRoutes: new Set(raw.model_only_routes ?? []),
    read_only_commands: readOnlyCommands,
    maxInputBytes: raw.max_input_bytes ?? DEFAULT_MAX_INPUT_BYTES,
    workerStdio: raw.worker_stdio === true,
  };
  return {
    manifest,
    manifestPath: realManifest,
    mtimeMs: manifestStat.mtimeMs,
    ctimeMs: manifestStat.ctimeMs,
    size: manifestStat.size,
    entryMtimeMs: entryStat.mtimeMs,
    entrySize: entryStat.size,
  };
}

function isCachedManifestFresh(cached) {
  try {
    const mStat = statSync(cached.manifestPath);
    if (!mStat.isFile()) return false;
    if (mStat.mtimeMs !== cached.mtimeMs || mStat.ctimeMs !== cached.ctimeMs || mStat.size !== cached.size) {
      return false;
    }
    const eStat = statSync(cached.manifest.entry);
    if (!eStat.isFile()) return false;
    return eStat.mtimeMs === cached.entryMtimeMs && eStat.size === cached.entrySize;
  } catch {
    return false;
  }
}

export function invalidateBackendManifestCache(backendId) {
  trustedRootsCache = null;
  if (typeof backendId === 'string') {
    const prefix = `${backendId}\0`;
    for (const key of manifestCache.keys()) {
      if (key.startsWith(prefix)) manifestCache.delete(key);
    }
    return;
  }
  manifestCache.clear();
}

export function resolveBackendManifest(backendId, options = {}) {
  if (typeof backendId !== 'string' || !BACKEND_ID_RE.test(backendId)) return null;
  const refresh = options?.refresh === true;
  const roots = trustedSkillRoots(refresh);
  const cacheKey = `${backendId}\0${roots.join('\0')}`;
  if (!refresh) {
    const cached = manifestCache.get(cacheKey);
    if (cached) {
      if (isCachedManifestFresh(cached)) return cached.manifest;
      manifestCache.delete(cacheKey);
    }
  }
  for (const root of roots) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const skillDir = join(root, entry.name);
      try {
        if (!statSync(skillDir).isDirectory()) continue;
      } catch {
        continue;
      }
      const loaded = loadBackendManifestWithMeta(skillDir);
      if (loaded && loaded.manifest.backend_id === backendId) {
        manifestCache.set(cacheKey, loaded);
        return loaded.manifest;
      }
    }
  }
  manifestCache.delete(cacheKey);
  return null;
}

export function commandEnabled(data) {
  if (!Array.isArray(data?.capabilities) || !data.capabilities.includes('command')) return false;
  if (typeof data?.command_backend !== 'string' || !BACKEND_ID_RE.test(data.command_backend)) return false;
  return resolveBackendManifest(data.command_backend) !== null;
}

export function resolveReadOnlyCommands(data) {
  if (!Array.isArray(data?.capabilities) || !data.capabilities.includes('command')) return null;
  if (typeof data?.command_backend !== 'string' || !BACKEND_ID_RE.test(data.command_backend)) return null;
  const manifest = resolveBackendManifest(data.command_backend);
  return manifest?.read_only_commands ?? null;
}

export function checkCommandBuildFingerprint(data) {
  const backendScopes = [];
  if (
    Array.isArray(data?.capabilities)
    && data.capabilities.includes('command')
    && typeof data?.command_backend === 'string'
    && BACKEND_ID_RE.test(data.command_backend)
  ) {
    const backendId = data.command_backend;
    const roots = trustedSkillRoots(false);
    const scopeKey = `${backendId}\0${roots.join('\0')}`;
    if (!pinnedBackendScopes.has(scopeKey)) {
      const manifest = resolveBackendManifest(backendId);
      if (manifest?.manifestPath && manifest?.entry) {
        coreBuildTracker.pinBackend(scopeKey, {
          manifestPath: manifest.manifestPath,
          entryPath: manifest.entry,
        });
        pinnedBackendScopes.add(scopeKey);
      }
    }
    if (pinnedBackendScopes.has(scopeKey)) {
      backendScopes.push(scopeKey);
    }
  }
  return coreBuildTracker.check({
    backendScopes,
    resolveCurrentBackend: (scopeKey) => {
      const backendId = scopeKey.split('\0', 1)[0];
      const manifest = resolveBackendManifest(backendId);
      return manifest ? { manifestPath: manifest.manifestPath, entryPath: manifest.entry } : null;
    },
  });
}

function isValidReceipt(value) {
  return Boolean(
    value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.ok === 'boolean'
    && (value.ok || (typeof value.code === 'string' && typeof value.error === 'string'))
  );
}

function runnerBin(runner) {
  return runner === 'node'
    ? process.execPath
    : (process.env.PLANNERS_REVIEW_PYTHON || process.env.PYTHON || 'python3');
}

function surfaceEnvOf(surface, root, dir) {
  const surfaceFile = typeof surface.file === 'string' ? surface.file : '';
  const surfaceBase = typeof surface.base === 'string'
    ? surface.base
    : (surfaceFile ? dirname(surfaceFile) : dir);
  const host = typeof surface.host === 'string' && surface.host ? surface.host : 'dsh';
  return {
    PLANNERS_PROJECT_ROOT: root,
    PLANNERS_SURFACE_DIR: dir,
    PLANNERS_SURFACE_FILE: surfaceFile,
    PLANNERS_SURFACE_BASE: surfaceBase,
    PLANNERS_REVIEW_HOST: host,
    PLANNERS_ORIGIN_HOST: surface.origin?.host || "",
    PLANNERS_ORIGIN_THREAD: surface.origin?.thread || "",
  };
}

function invoke(bin, args, input, { runner = 'python3', env = process.env } = {}) {
  return new Promise((done) => {
    let settled = false;
    let bytes = 0;
    const chunks = [];
    const child = spawn(bin, args, { shell: false, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const finish = (value, kill = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (kill) child.kill('SIGKILL');
      done(value);
    };
    const timer = setTimeout(() => finish(failure('command_timeout', 'Command processor timed out'), true), TIMEOUT_MS);
    child.on('error', () => finish(
      runner === 'python3'
        ? failure('python_unavailable', 'Cannot start the configured Python interpreter')
        : failure('command_unavailable', `Cannot start the configured ${runner} runner`),
    ));
    child.stdin.on('error', () => { /* close/error supplies the result, including early exits */ });
    const collect = (chunk, stdout) => {
      bytes += chunk.length;
      if (bytes > OUTPUT_LIMIT) return finish(failure('command_output_limit', 'Command processor output is too large'), true);
      if (stdout) chunks.push(chunk);
    };
    child.stdout.on('data', (chunk) => collect(chunk, true));
    child.stderr.on('data', (chunk) => collect(chunk, false));
    child.on('close', (code) => {
      if (settled) return;
      let value;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return finish(failure('command_invalid_response', 'Command processor did not return JSON')); }
      if (!isValidReceipt(value)) {
        return finish(failure('command_invalid_response', 'Command processor returned an invalid result envelope'));
      }
      if (code !== 0 && value.ok) return finish(failure('command_exit', 'Command processor exited unsuccessfully'));
      finish(value);
    });
    child.stdin.end(input);
  });
}

function expandManifestArgs(manifest, surface, root, dir) {
  const tokens = {
    '{root}': root,
    '{project_root}': root,
    '{dir}': dir,
    '{surface}': typeof surface.file === 'string' ? surface.file : '',
    '{surface_file}': typeof surface.file === 'string' ? surface.file : '',
    '{surface_base}': typeof surface.base === 'string'
      ? surface.base
      : (typeof surface.file === 'string' && surface.file ? dirname(surface.file) : dir),
    '{host}': typeof surface.host === 'string' && surface.host ? surface.host : 'dsh',
  };
  const hasExplicitTarget = manifest.args.some((arg) => (
    arg === '--root' || arg.startsWith('--root=')
    || arg.includes('{root}') || arg.includes('{project_root}')
    || arg.includes('{surface}') || arg.includes('{surface_file}')
  ));
  const expanded = manifest.args.map((arg) => {
    let out = arg;
    for (const [key, val] of Object.entries(tokens)) {
      if (out.includes(key)) out = out.replaceAll(key, val);
    }
    return out;
  });
  return hasExplicitTarget ? expanded : ['--root', root, ...expanded];
}

function buildManifestSpawn(manifest, surface, root, dir) {
  const spawnArgs = [manifest.entry, ...expandManifestArgs(manifest, surface, root, dir)];
  const bin = runnerBin(manifest.runner);
  const env = {
    ...process.env,
    ...surfaceEnvOf(surface, root, dir),
  };
  return { bin, spawnArgs, env };
}

function buildWorkerArgs(manifest, surface, root, dir, browser) {
  const expanded = expandManifestArgs(manifest, surface, root, dir)
    .filter((arg) => arg !== '--command-json' && arg !== '--worker-stdio' && arg !== '--browser');
  return [...expanded, '--worker-stdio', ...(browser ? ['--browser'] : [])];
}

const workers = new Map();
const closingWorkers = new Set();

function resolveWorkerIdleMs(options) {
  if (Number.isFinite(options?.workerIdleMs) && options.workerIdleMs > 0) {
    return options.workerIdleMs;
  }
  const envRaw = process.env.PLANNERS_REVIEW_WORKER_IDLE_MS;
  if (envRaw !== undefined && envRaw !== '') {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_WORKER_IDLE_MS;
}

function runnerUnavailableReceipt(runner) {
  return runner === 'python3'
    ? failure('python_unavailable', 'Cannot start the configured Python interpreter')
    : failure('command_unavailable', `Cannot start the configured ${runner} runner`);
}

function isWorkerDeadBeforeWrite(entry) {
  if (!entry || entry.closed || entry.closing) return true;
  const { child } = entry;
  if (!child || child.exitCode !== null || child.signalCode !== null || child.killed) return true;
  if (!child.stdin || child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) return true;
  if (typeof child.pid === 'number') {
    try {
      process.kill(child.pid, 0);
    } catch (err) {
      if (err?.code === 'ESRCH') return true;
    }
  }
  return false;
}

function settlePending(entry, outcome) {
  entry.writeQueue.length = 0;
  entry.stdinBlocked = false;
  for (const req of [...entry.pending.values()]) {
    req.settle(outcome);
  }
}

function scheduleWorkerIdle(entry) {
  clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
  if (entry.closed || entry.closing || entry.pending.size > 0) return;
  entry.child.unref?.();
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null;
    if (entry.pending.size > 0 || entry.closed || entry.closing) return;
    closeWorker(entry, 'idle');
  }, entry.idleMs);
  entry.idleTimer.unref?.();
}

function closeWorker(entry, reason = 'shutdown', { graceMs = WORKER_SHUTDOWN_GRACE_MS } = {}) {
  if (entry.closePromise) return entry.closePromise;
  entry.closing = true;
  entry.closeReason = reason;
  clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
  entry.writeQueue.length = 0;
  entry.stdinBlocked = false;
  if (workers.get(entry.key) === entry) workers.delete(entry.key);

  if (entry.pending.size > 0) {
    settlePending(entry, {
      __preWriteDead: false,
      receipt: failure('worker_shutdown', 'Command worker shut down'),
    });
  }

  if (entry.closed || entry.child.exitCode !== null || entry.child.signalCode !== null) {
    entry.closed = true;
    return Promise.resolve();
  }

  const keepAlive = reason !== 'idle';
  if (keepAlive) entry.child.ref?.();

  entry.closePromise = new Promise((done) => {
    let settled = false;
    let termTimer = null;
    let killTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      entry.closed = true;
      done();
    };
    entry.child.once('close', finish);
    try {
      entry.child.stdin?.end();
    } catch { /* ignore */ }
    termTimer = setTimeout(() => {
      if (settled) return;
      try { entry.child.kill('SIGTERM'); } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        if (settled) return;
        try { entry.child.kill('SIGKILL'); } catch { finish(); }
      }, Math.min(500, graceMs));
      if (!keepAlive) killTimer.unref?.();
    }, graceMs);
    if (!keepAlive) termTimer.unref?.();
  });
  closingWorkers.add(entry.closePromise);
  entry.closePromise.finally(() => closingWorkers.delete(entry.closePromise));
  return entry.closePromise;
}

function failAllAndKill(entry, receipt) {
  entry.closing = true;
  clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
  entry.stdoutChunks.length = 0;
  entry.stdoutLineBytes = 0;
  if (workers.get(entry.key) === entry) workers.delete(entry.key);
  settlePending(entry, { __preWriteDead: false, receipt });
  if (!entry.closed) {
    try { entry.child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

function handleWorkerLine(entry, line) {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    failAllAndKill(entry, failure('command_invalid_response', 'Command processor did not return JSON'));
    return;
  }
  if (!isPlainObject(msg) || typeof msg.id !== 'string' || !msg.id) {
    failAllAndKill(entry, failure('command_invalid_response', 'Command processor returned an invalid worker message'));
    return;
  }
  const req = entry.pending.get(msg.id);
  if (!req) return;
  if (!isValidReceipt(msg.receipt)) {
    req.settle({
      __preWriteDead: false,
      receipt: failure('command_invalid_response', 'Command processor returned an invalid result envelope'),
    });
    return;
  }
  req.settle({ __preWriteDead: false, receipt: msg.receipt });
}

function flushWriteQueue(entry) {
  while (!entry.stdinBlocked && entry.writeQueue.length > 0) {
    if (entry.closed || entry.closing) {
      entry.writeQueue.length = 0;
      return;
    }
    const req = entry.writeQueue.shift();
    if (req.settled) continue;
    if (isWorkerDeadBeforeWrite(entry)) {
      const receipt = entry.spawnError
        ? runnerUnavailableReceipt(entry.runner)
        : failure('command_invalid_response', 'Command worker stdin is closed');
      failAllAndKill(entry, receipt);
      return;
    }
    const line = req.line;
    req.line = null;
    req.written = true;
    let canContinue = false;
    try {
      // Once stdin.write is invoked, the request MUST NOT be automatically replayed.
      canContinue = entry.child.stdin.write(line, 'utf8', (err) => {
        if (!err) return;
        if (entry.child.pid === undefined && !entry.closed) return;
        const receipt = entry.spawnError
          ? runnerUnavailableReceipt(entry.runner)
          : failure('command_invalid_response', 'Command processor did not return JSON');
        failAllAndKill(entry, receipt);
      });
    } catch {
      const receipt = entry.spawnError
        ? runnerUnavailableReceipt(entry.runner)
        : failure('command_invalid_response', 'Command processor did not return JSON');
      failAllAndKill(entry, receipt);
      return;
    }
    if (entry.closing || entry.closed) return;
    if (!canContinue) {
      entry.stdinBlocked = true;
      break;
    }
  }
}

function spawnWorker(key, manifest, root, browser, idleMs, workerArgs) {
  const bin = runnerBin(manifest.runner);
  const spawnArgs = [manifest.entry, ...workerArgs];
  const env = { ...process.env, PLANNERS_PROJECT_ROOT: root };
  const child = spawn(bin, spawnArgs, { shell: false, env, stdio: ['pipe', 'pipe', 'pipe'] });

  const entry = {
    key,
    backendId: manifest.backend_id,
    root,
    browser,
    runner: manifest.runner,
    entry: manifest.entry,
    bin,
    child,
    pending: new Map(),
    writeQueue: [],
    stdinBlocked: false,
    stdoutChunks: [],
    stdoutLineBytes: 0,
    idleTimer: null,
    idleMs,
    closed: false,
    closing: false,
    closeReason: null,
    closePromise: null,
    spawnError: null,
  };

  child.on('error', () => {
    entry.spawnError = true;
    entry.closed = true;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    if (workers.get(key) === entry) workers.delete(key);
    settlePending(entry, {
      __preWriteDead: false,
      receipt: runnerUnavailableReceipt(entry.runner),
    });
  });

  child.stdin.on('error', () => { /* close/write callback settles pending requests */ });
  child.stdin.on('drain', () => {
    entry.stdinBlocked = false;
    flushWriteQueue(entry);
  });
  child.stderr.on('data', () => { /* drain stderr so child never blocks on pipe buffer */ });

  child.stdout.on('data', (rawChunk) => {
    if (entry.closing || entry.closed) return;
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
    let offset = 0;
    while (offset < chunk.length) {
      if (entry.closing || entry.closed) break;
      const nl = chunk.indexOf(0x0a, offset);
      if (nl === -1) {
        const part = offset === 0 ? chunk : chunk.subarray(offset);
        entry.stdoutLineBytes += part.length;
        if (entry.stdoutLineBytes > OUTPUT_LIMIT) {
          failAllAndKill(entry, failure('command_output_limit', 'Command processor output is too large'));
          return;
        }
        entry.stdoutChunks.push(part);
        break;
      }
      const partLen = nl - offset;
      const totalLineBytes = entry.stdoutLineBytes + partLen;
      if (totalLineBytes > OUTPUT_LIMIT) {
        failAllAndKill(entry, failure('command_output_limit', 'Command processor output is too large'));
        return;
      }
      let lineBuf;
      if (entry.stdoutChunks.length === 0) {
        lineBuf = chunk.subarray(offset, nl);
      } else {
        if (partLen > 0) entry.stdoutChunks.push(chunk.subarray(offset, nl));
        lineBuf = Buffer.concat(entry.stdoutChunks, totalLineBytes);
        entry.stdoutChunks.length = 0;
      }
      entry.stdoutLineBytes = 0;
      offset = nl + 1;

      const line = lineBuf.toString('utf8');
      if (!line.trim()) continue;
      handleWorkerLine(entry, line);
      if (entry.closing || entry.closed) break;
    }
  });

  child.on('close', () => {
    entry.closed = true;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    entry.stdoutChunks.length = 0;
    entry.stdoutLineBytes = 0;
    entry.writeQueue.length = 0;
    entry.stdinBlocked = false;
    if (workers.get(key) === entry) workers.delete(key);
    if (entry.pending.size > 0) {
      if (entry.spawnError) {
        settlePending(entry, { __preWriteDead: false, receipt: runnerUnavailableReceipt(entry.runner) });
      } else if (entry.closeReason === 'shutdown') {
        settlePending(entry, { __preWriteDead: false, receipt: failure('worker_shutdown', 'Command worker shut down') });
      } else {
        settlePending(entry, {
          __preWriteDead: false,
          receipt: failure('command_invalid_response', 'Command processor did not return JSON'),
        });
      }
    }
  });

  return entry;
}

function sendWorkerRequest(entry, requestEnv, payload, { timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolveReq) => {
    if (isWorkerDeadBeforeWrite(entry)) {
      if (workers.get(entry.key) === entry) workers.delete(entry.key);
      resolveReq({
        __preWriteDead: true,
        receipt: failure('command_invalid_response', 'Command worker stdin is closed'),
      });
      return;
    }

    let line;
    const id = randomUUID();
    try {
      line = JSON.stringify({ id, env: requestEnv, payload }) + '\n';
    } catch {
      resolveReq({ __preWriteDead: false, receipt: failure('command_shape', 'Command must be JSON serializable') });
      return;
    }

    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    entry.child.ref?.();

    const req = {
      id,
      line,
      written: false,
      settled: false,
      timer: null,
      settle(outcome) {
        if (req.settled) return;
        req.settled = true;
        req.line = null;
        clearTimeout(req.timer);
        entry.pending.delete(id);
        const qIdx = entry.writeQueue.indexOf(req);
        if (qIdx !== -1) entry.writeQueue.splice(qIdx, 1);
        if (entry.pending.size === 0 && !entry.closing && !entry.closed) {
          scheduleWorkerIdle(entry);
        }
        resolveReq(outcome);
      },
    };

    req.timer = setTimeout(() => {
      if (req.settled) return;
      req.settle({ __preWriteDead: false, receipt: failure('command_timeout', 'Command processor timed out') });
      failAllAndKill(entry, failure('command_invalid_response', 'Command worker terminated after timeout'));
    }, timeoutMs);

    entry.pending.set(id, req);
    entry.writeQueue.push(req);
    flushWriteQueue(entry);
  });
}

async function runWorkerCommand(manifest, surface, root, dir, payload, options = {}) {
  const browser = options?.browser !== false;
  const idleMs = resolveWorkerIdleMs(options);
  const timeoutMs = Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : TIMEOUT_MS;
  const workerArgs = buildWorkerArgs(manifest, surface, root, dir, browser);
  const key = `${manifest.backend_id}\0${root}\0${browser ? '1' : '0'}\0${JSON.stringify(workerArgs)}`;
  const requestEnv = surfaceEnvOf(surface, root, dir);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let entry = workers.get(key);
    if (entry && isWorkerDeadBeforeWrite(entry)) {
      if (workers.get(key) === entry) workers.delete(key);
      if (!entry.closed && !entry.closing) await closeWorker(entry, 'dead');
      entry = null;
    } else if (entry && (entry.entry !== manifest.entry || entry.runner !== manifest.runner)) {
      if (!entry.closed && !entry.closing) await closeWorker(entry, 'replaced');
      entry = null;
    }
    const reused = Boolean(entry);
    if (!entry) {
      entry = spawnWorker(key, manifest, root, browser, idleMs, workerArgs);
      workers.set(key, entry);
    } else {
      entry.idleMs = idleMs;
    }

    const outcome = await sendWorkerRequest(entry, requestEnv, payload, { timeoutMs });
    if (outcome.__preWriteDead && reused && attempt === 0) {
      if (workers.get(key) === entry) workers.delete(key);
      continue;
    }
    return outcome.receipt;
  }
  return failure('command_invalid_response', 'Command processor did not return JSON');
}

export async function shutdownWorkers({ graceMs = WORKER_SHUTDOWN_GRACE_MS } = {}) {
  const active = [...workers.values()];
  const pendingCloses = active.map((entry) => closeWorker(entry, 'shutdown', { graceMs }));
  await Promise.all([...closingWorkers, ...pendingCloses]);
}

function validatePayloadSecurity(rootPayload) {
  const visited = new Set();
  const stack = [{ value: rootPayload, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop();
    if (value === null || typeof value !== 'object') continue;
    if (depth > MAX_PAYLOAD_DEPTH) {
      return failure('command_shape', 'Command nesting depth exceeds limit');
    }
    if (visited.has(value)) continue;
    visited.add(value);

    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        const item = value[i];
        if (item !== null && typeof item === 'object') {
          stack.push({ value: item, depth: depth + 1 });
        }
      }
      continue;
    }

    if (Object.hasOwn(value, 'author') && value.author !== 'human') {
      return failure('browser_author', 'Browser commands cannot act as a model');
    }
    for (const key of OVERRIDES) {
      if (Object.hasOwn(value, key)) {
        return failure('command_override', 'Command cannot override host paths or execution settings');
      }
    }
    const keys = Object.keys(value);
    for (let i = keys.length - 1; i >= 0; i -= 1) {
      const child = value[keys[i]];
      if (child !== null && typeof child === 'object') {
        stack.push({ value: child, depth: depth + 1 });
      }
    }
  }
  return null;
}

/** Browser-only transport. Models must use the backend CLI directly. */
export async function runBrowserCommand(surface, payload, options = {}) {
  if (!commandEnabled(surface?.data)) return failure('command_not_enabled', 'Surface has no supported command capability/backend');
  if (!isPlainObject(payload)) return failure('command_shape', 'Command must be a JSON object');

  const manifest = resolveBackendManifest(surface.data.command_backend);
  if (!manifest) return failure('command_not_enabled', 'Surface has no supported command capability/backend');
  const hasBody = Object.hasOwn(payload, 'body') && payload.body !== undefined;
  const body = hasBody ? payload.body : undefined;
  if (hasBody && !isPlainObject(body)) return failure('command_shape', 'Command body must be a JSON object');

  const actionKeys = [...new Set(['route', 'op', ...(manifest.read_only_commands?.keys ?? [])])];
  const actions = [];
  for (const key of actionKeys) {
    if (Object.hasOwn(payload, key) && payload[key] !== undefined) {
      if (typeof payload[key] !== 'string' || !payload[key]) {
        return failure('command_shape', 'Command must specify a non-empty route or op');
      }
      actions.push(payload[key]);
    }
  }
  if (actions.length === 0) {
    return failure('command_shape', 'Command must specify a non-empty route or op');
  }
  const blockedAction = actions.find((name) => manifest.modelOnlyRoutes.has(name));
  if (blockedAction) {
    return failure('command_operation', `Browser commands cannot execute model-only route "${blockedAction}"`);
  }

  const securityError = validatePayloadSecurity(payload);
  if (securityError) return securityError;

  let input;
  try { input = JSON.stringify(payload); }
  catch { return failure('command_shape', 'Command must be JSON serializable'); }
  if (Buffer.byteLength(input) > manifest.maxInputBytes) return failure('command_input_limit', 'Command is too large');

  // projectRoot is resolved from the loaded surface by the host, never the body.
  let root;
  let dir;
  try {
    if (!isAbsolute(surface.projectRoot) || !isAbsolute(surface.dir)) throw new Error();
    root = await realpath(surface.projectRoot);
    dir = await realpath(surface.dir);
    if (!(await stat(root)).isDirectory() || !(await stat(dir)).isDirectory()
        || (dir !== root && !dir.startsWith(root + sep))) throw new Error();
  } catch { return failure('command_project_root', 'Surface project_root/dir must resolve to contained absolute directories'); }

  const buildStatus = checkCommandBuildFingerprint(surface.data);
  if (buildStatus.staleHost && !isReadOnlyCommandPayload(payload, manifest)) {
    return staleHostFailure(buildStatus);
  }

  const receipt = manifest.workerStdio
    ? await runWorkerCommand(manifest, surface, root, dir, payload, options)
    : await (() => {
      const { bin, spawnArgs, env } = buildManifestSpawn(manifest, surface, root, dir);
      return invoke(bin, spawnArgs, input, { runner: manifest.runner, env });
    })();
  if (buildStatus.staleHost && receipt && receipt.ok === true) {
    return {
      ...receipt,
      staleHost: true,
      staleReason: buildStatus.staleReason,
      loadedBuildHash: buildStatus.loadedBuildHash,
      diskBuildHash: buildStatus.diskBuildHash,
    };
  }
  return receipt;
}

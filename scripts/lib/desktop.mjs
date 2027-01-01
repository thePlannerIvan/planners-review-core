import { execFile } from 'node:child_process';
import { accessSync, constants, lstatSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function desktopOrigin(env = process.env) {
  const codex = env.CODEX_THREAD_ID;
  const agy = env.ANTIGRAVITY_CONVERSATION_ID;
  if (codex && agy) return null;
  const thread = codex || agy;
  if (typeof thread !== 'string' || !uuid.test(thread)) return null;
  return { host: codex ? 'codex' : 'antigravity', thread };
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

const codexPaths = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/Codex.app/Contents/Resources/codex',
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex',
];

export function desktopDelivery(origin, {
  env = process.env, available = executable, run: execute = promisify(execFile), now = () => performance.now(), sleep = delay,
} = {}) {
  const bound = desktopOrigin(env);
  if (!bound || origin?.thread !== bound.thread || origin.host !== bound.host) return null;
  const { thread } = bound;
  const launchEnv = { ...env };
  const run = (file, args, options) => execute(file, args, { ...options, env: launchEnv, shell: false });
  if (bound.host === 'antigravity') {
    if (!env.ANTIGRAVITY_LS_ADDRESS || !env.HOME || !isAbsolute(env.HOME)) return null;
    const root = join(env.HOME, '.gemini', 'antigravity');
    const file = join(root, 'bin', 'agentapi');
    if (!available(file) || !available('/usr/bin/sqlite3')) return null;
    // agentapi can report idle in the middle of a turn, including while a tool runs.
    return Object.assign(antigravityDelivery({ thread, root, file, run, now, sleep }), {
      requiresTerminal: true,
    });
  }
  const file = codexPaths.find(available);
  if (!file) return null;
  return async ({ message }) => {
    try {
      const { stdout } = await run(file, ['queue', '--thread', thread, '--message', message], { timeout: 90000 });
      const receipt = stdout.trim().match(/^Queued message (\S+) for thread (\S+)\.$/);
      return { state: receipt?.[2] === thread && uuid.test(receipt[1]) ? 'queued' : 'accepted-unverified' };
    } catch (error) {
      return sendError(error);
    }
  };
}

// Only OS spawn failures prove that the host never saw the message.
function sendError({ code }) {
  if (['ENOENT', 'EAGAIN', 'EMFILE', 'ENFILE'].includes(code)) return { state: 'undelivered', retryable: true };
  if (['EACCES', 'EPERM', 'E2BIG', 'ERR_INVALID_ARG_VALUE'].includes(code)) return { state: 'undelivered' };
  return { state: 'accepted-unverified' };
}

// agentapi can interrupt an active turn. Multiple surfaces in one host
// must share the same gate, including when the status DB lags a send.
const gates = new Map();

// immutable=1 ignores SQLite recovery files. Reject even a transient
// sidecar (directory changed), replacement DB, symlink or failed stat.
function standaloneStamp(root, db) {
  const dir = statSync(root, { bigint: true });
  const main = lstatSync(db, { bigint: true });
  if (!main.isFile()) return null;
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (lstatSync(db + suffix, { throwIfNoEntry: false })) return null;
  }
  return [dir.dev, dir.ino, dir.ctimeNs, main.dev, main.ino, main.size, main.mtimeNs, main.ctimeNs].join('/');
}

function antigravityDelivery({ thread, root, file, run, now, sleep }) {
  const db = join(root, 'conversation_summaries.db');
  const sql = `SELECT status FROM conversation_summaries WHERE conversation_id='${thread}'`;
  async function read(path) {
    const args = ['-readonly', '-init', '/dev/null', path, sql];
    const { stdout } = await run('/usr/bin/sqlite3', args, { timeout: 3000 });
    return stdout.trim();
  }

  async function status() {
    try {
      return await read(db);
    } catch (error) {
      if (error.code !== 14) throw error;
      const before = standaloneStamp(root, db);
      if (!before) return null;
      const state = await read(pathToFileURL(db).href + '?immutable=1');
      return before === standaloneStamp(root, db) ? state : null;
    }
  }

  async function stableIdle() {
    const deadline = now() + 600000;
    let idleSince;
    while (now() < deadline) {
      const state = await status();
      if (state === 'CASCADE_RUN_STATUS_RUNNING') idleSince = undefined;
      else if (state === 'CASCADE_RUN_STATUS_IDLE') {
        idleSince ??= now();
        if (now() - idleSince >= 2000) return true;
      } else return false;
      await sleep(1000);
    }
    return false;
  }

  async function observeRunning(gate) {
    const deadline = now() + 10000;
    while (now() < deadline) {
      if (await gate.pending.isSettled?.() === true) {
        gate.pending = null;
        return;
      }
      const state = await status();
      if (state === 'CASCADE_RUN_STATUS_RUNNING') {
        gate.pending = null;
        return;
      }
      if (state !== 'CASCADE_RUN_STATUS_IDLE') return;
      await sleep(500);
    }
  }

  async function send(gate, message, isSettled) {
    if (gate.pending) await observeRunning(gate).catch(() => {});
    if (gate.pending || !await stableIdle().catch(() => false)) return { state: 'undelivered' };
    try {
      await run(file, ['send-message', thread, message], { timeout: 18000 });
    } catch (error) {
      const result = sendError(error);
      if (result.state === 'undelivered') return result;
    }
    gate.pending = { isSettled };
    await observeRunning(gate).catch(() => {});
    return { state: 'accepted-unverified' };
  }

  return ({ message, isSettled }) => {
    const gate = gates.get(thread) ?? { tail: Promise.resolve() };
    gates.set(thread, gate);
    const job = gate.tail.then(() => send(gate, message, isSettled));
    gate.tail = job;
    return job.finally(() => {
      if (gate.tail === job && !gate.pending) gates.delete(thread);
    });
  };
}

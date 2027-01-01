import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopOrigin, desktopDelivery } from '../scripts/lib/desktop.mjs';

const thread = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const codex = { CODEX_THREAD_ID: thread, CODEX_SESSION_ID: other };
const agy = { ANTIGRAVITY_CONVERSATION_ID: thread, ANTIGRAVITY_LS_ADDRESS: 'local' };

test('only an unambiguous launch conversation can receive feedback', () => {
  assert.deepEqual(desktopOrigin(codex), { host: 'codex', thread });
  assert.deepEqual(desktopOrigin(agy), { host: 'antigravity', thread });
  for (const env of [{}, { CODEX_SESSION_ID: other }, { ...codex, ...agy },
    { CODEX_THREAD_ID: '--help' }, { ANTIGRAVITY_CONVERSATION_ID: "x' OR 1" }]) {
    assert.equal(desktopOrigin(env), null);
  }
});

const message = '批次 $(echo unsafe) "引用"\nA';
const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const available = () => true;

test('Codex queues one literal argument to its own thread and requires a matching receipt', async () => {
  const calls = [];
  let receipt = 'Queued message ' + other + ' for thread ' + thread + '.\n';
  const deliver = desktopDelivery(desktopOrigin(codex), {
    env: codex, available, run: async (file, args) => {
      calls.push([file, ...args]);
      return { stdout: receipt };
    },
  });
  assert.deepEqual(await deliver({ message, thread: other }), { state: 'queued' });
  assert.deepEqual(calls, [[bundled, 'queue', '--thread', thread, '--message', message]]);
  for (receipt of ['OK', 'Queued message ' + thread + ' for thread ' + other + '.']) {
    assert.deepEqual(await deliver({ message }), { state: 'accepted-unverified' });
  }
});

test('missing tools and mismatched launches disable delivery, uncertain sends never invite a retry', async () => {
  const origin = desktopOrigin(codex);
  assert.equal(desktopDelivery(origin, { env: agy, available }), null);
  assert.equal(desktopDelivery(origin, { env: { CODEX_THREAD_ID: other }, available }), null);
  assert.equal(desktopDelivery(origin, { env: codex, available: () => false }), null);
  const calls = [];
  let code = 'ETIMEDOUT';
  const deliver = desktopDelivery(origin, {
    env: codex, available: file => file !== bundled, run: async file => {
      calls.push(file);
      throw Object.assign(new Error('private'), { code });
    },
  });
  assert.deepEqual(await deliver({ message }), { state: 'accepted-unverified' });
  assert.deepEqual(calls, ['/Applications/Codex.app/Contents/Resources/codex']);
  code = 'ENOENT';
  assert.deepEqual(await deliver({ message }), { state: 'undelivered', retryable: true });
});

function antigravity(statuses) {
  const sent = [];
  const reads = [];
  let elapsed = 0;
  const options = {
    env: { ...agy, HOME: '/home/test' }, available,
    now: () => elapsed, sleep: async ms => { elapsed += ms; },
    run: async (file, args) => {
      if (file === '/usr/bin/sqlite3') {
        reads.push(args);
        const status = statuses.length > 1 ? statuses.shift() : statuses[0];
        return { stdout: 'CASCADE_RUN_STATUS_' + status + '\n' };
      }
      sent.push({ file, args, elapsed });
      return { stdout: 'OK' };
    },
  };
  return { sent, reads, deliver: desktopDelivery(desktopOrigin(agy), options) };
}

test('Antigravity waits through busy and transient idle, sends only to itself and cannot infer a receipt', async () => {
  const { deliver, sent, reads } = antigravity(['RUNNING', 'IDLE', 'RUNNING', 'IDLE', 'IDLE', 'IDLE', 'RUNNING']);
  assert.deepEqual(await deliver({ message }), { state: 'accepted-unverified' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].file, '/home/test/.gemini/antigravity/bin/agentapi');
  assert.deepEqual(sent[0].args, ['send-message', thread, message]);
  assert.ok(sent[0].elapsed >= 5000);
  assert.ok(reads[0].includes('-readonly'));
  assert.ok(reads[0].includes('/home/test/.gemini/antigravity/conversation_summaries.db'));
  assert.equal(reads[0].at(-1), "SELECT status FROM conversation_summaries WHERE conversation_id='" + thread + "'");
});

test('Antigravity never sends on prolonged busy, unsupported status, or a missing launch address', async () => {
  for (const status of ['RUNNING', 'UNKNOWN']) {
    const { deliver, sent, reads } = antigravity([status]);
    assert.deepEqual(await deliver({ message }), { state: 'undelivered' });
    assert.deepEqual(sent, []);
    if (status === 'UNKNOWN') assert.equal(reads.length, 1);
  }
  assert.equal(desktopDelivery(desktopOrigin(agy), {
    env: { ANTIGRAVITY_CONVERSATION_ID: thread, HOME: '/home/test' }, available,
  }), null);
});

test('a stale idle after send cannot release the next batch until running and idle are observed', async () => {
  const statuses = ['IDLE'];
  const { deliver, sent } = antigravity(statuses);
  const second = antigravity(statuses);
  const results = await Promise.all([deliver({ message }), second.deliver({ message: 'next' })]);
  assert.deepEqual(results, [{ state: 'accepted-unverified' }, { state: 'undelivered' }]);
  assert.equal(sent.length, 1);
  assert.deepEqual(second.sent, []);
  statuses.push('RUNNING', 'IDLE', 'IDLE', 'IDLE', 'RUNNING');
  assert.deepEqual(await second.deliver({ message: 'next' }), { state: 'accepted-unverified' });
  assert.equal(second.sent.length, 1);
  assert.equal(second.sent[0].args.at(-1), 'next');
});

test('changing ambient conversation after launch cannot relocate the transport', async () => {
  const env = { ...agy, HOME: '/home/test' };
  let launched;
  const deliver = desktopDelivery(desktopOrigin(env), {
    env, available,
    run: async (file, args, options) => {
      launched = options.env;
      throw new Error('database unavailable');
    },
  });
  env.ANTIGRAVITY_CONVERSATION_ID = other;
  env.ANTIGRAVITY_LS_ADDRESS = 'replaced';
  assert.deepEqual(await deliver({ message }), { state: 'undelivered' });
  assert.equal(launched?.ANTIGRAVITY_CONVERSATION_ID, thread);
  assert.equal(launched?.ANTIGRAVITY_LS_ADDRESS, 'local');
});

test('SQLite 14 permits immutable reads only for a stable standalone database', async t => {
  const HOME = mkdtempSync(join(tmpdir(), 'review #?'));
  t.after(() => rmSync(HOME, { recursive: true, force: true }));
  const root = join(HOME, '.gemini', 'antigravity');
  mkdirSync(root, { recursive: true });
  const db = join(root, 'conversation_summaries.db');
  writeFileSync(db, '');
  let sent = 0;
  let elapsed = 0;
  let reads = 0;
  let duringRead = () => {};
  const deliver = desktopDelivery(desktopOrigin(agy), {
    env: { ...agy, HOME }, available,
    now: () => elapsed, sleep: async ms => { elapsed += ms; },
    run: async (file, args) => {
      if (file !== '/usr/bin/sqlite3') { sent++; return {}; }
      if (args.includes(db)) throw Object.assign(new Error(), { code: 14 });
      assert.ok(args.includes(pathToFileURL(db).href + '?immutable=1'));
      reads++;
      duringRead();
      return { stdout: sent ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE' };
    },
  });
  for (const suffix of ['-wal', '-shm', '-journal']) {
    writeFileSync(db + suffix, '');
    assert.equal((await deliver({ message })).state, 'undelivered');
    assert.equal(reads, 0);
    rmSync(db + suffix);
    duringRead = () => writeFileSync(db + suffix, '');
    assert.equal((await deliver({ message })).state, 'undelivered');
    rmSync(db + suffix);
    reads = 0;
  }
  duringRead = () => writeFileSync(db, 'changed');
  assert.equal((await deliver({ message })).state, 'undelivered');
  assert.equal(sent, 0);
  duringRead = () => {};
  assert.equal((await deliver({ message })).state, 'accepted-unverified');
  assert.equal(sent, 1);
});

test('only the previous submission’s terminal receipt can release a missed running transition', async () => {
  const statuses = ['IDLE'];
  const { deliver, sent } = antigravity(statuses);
  let settled = false;
  await deliver({ message, isSettled: () => settled });
  assert.equal((await deliver({ message: 'next', isSettled: () => true })).state, 'undelivered');
  settled = true;
  statuses.push('IDLE', 'IDLE', 'RUNNING');
  assert.equal((await deliver({ message: 'next' })).state, 'accepted-unverified');
  assert.equal(sent.length, 2);
});

test('slow desktop startup has a bounded queue window independent of the page response',async()=>{
  const deliver=desktopDelivery(desktopOrigin(codex),{env:codex,available,run:async(file,args,{timeout})=>{
    // Under load the bundled CLI took more than 18s before it could submit.
    if(!Number.isFinite(timeout)||timeout<60000) throw Object.assign(Error(),{code:'ETIMEDOUT'});
    return {stdout:'Queued message '+other+' for thread '+thread+'.'};
  }});
  assert.equal((await deliver({message})).state,'queued');
});

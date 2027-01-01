import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const CORE = fileURLToPath(new URL('../', import.meta.url));
const BRIDGE_SRC = readFileSync(join(CORE, 'assets', 'review-bridge.js'), 'utf8');
const HOST = join(CORE, 'scripts', 'serve-review.mjs');

async function connectPostMessageBridge() {
  let listener;
  const posted = [];
  const parent = {
    postMessage(data) {
      posted.push(data);
      if (data.type === 'hello') {
        queueMicrotask(() => listener({
          source: parent,
          data: { __review: true, type: 'init', nonce: data.nonce, capabilities: ['draft','writeSnapshot'] },
        }));
      }
      if (data.type === 'call') {
        queueMicrotask(() => listener({
          source: parent,
          data: { __review: true, type: 'result', nonce: data.nonce, id: data.id, ok: true, value: { ok: true } },
        }));
      }
    },
  };
  const win = {
    parent,
    crypto: globalThis.crypto,
    addEventListener(_type, fn) { listener = fn; },
    setTimeout: () => 0,
    setInterval: () => 0,
  };
  const Bridge = new Function('window', 'fetch', `${BRIDGE_SRC}\nreturn window.ReviewBridge;`)(win, () => {
    throw new Error('postMessage transport must not call fetch');
  });
  const review = await Bridge.connect();
  return { review, posted };
}

async function connectHttpBridge() {
  const requests = [];
  const fetcher = async (url, init = {}) => {
    requests.push({ url, init });
    if (url.endsWith('capabilities')) return { ok: true, json: async () => ({ capabilities: ['draft','writeSnapshot'] }) };
    if (url.endsWith('version')) return { ok: true, json: async () => ({ token: 'v1' }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const win = {
    parent: null,
    crypto: globalThis.crypto,
    addEventListener() {},
    setTimeout: () => 0,
    setInterval: () => 0,
  };
  const Bridge = new Function('window', 'fetch', `${BRIDGE_SRC}\nreturn window.ReviewBridge;`)(win, fetcher);
  const review = await Bridge.connect();
  return { review, requests };
}

async function startLocalHost(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-envelope-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const reviewDir = join(base, 'review');
  mkdirSync(reviewDir, { recursive: true });
  writeFileSync(join(reviewDir, 'index.html'), '<!doctype html><html><body>\n{{REVIEW_BRIDGE}}\n</body></html>\n', 'utf8');
  const surfacePath = join(reviewDir, 'review-surface.json');
  writeFileSync(surfacePath, JSON.stringify({
    contract_version: 'review-surface/2.0.0',
    id: 'probe/envelope',
    title: 'Envelope probe',
    project_root: '..',
    dir: '.',
    entry: 'index.html',
    feedback: 'out/feedback.json',
    capabilities: [],
    wake: { mode: 'queue', text: '{unit} ready' },
  }, null, 2));

  const child = spawn(process.execPath, [HOST, surfacePath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    try { child.kill('SIGTERM'); } catch { /* gone */ }
    await exited.catch(() => {});
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const started = await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`host startup timeout: ${stdout}\n${stderr}`)), 10000);
    child.on('exit', (code) => { clearTimeout(timer); fail(new Error(`host exited ${code}: ${stdout}\n${stderr}`)); });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const m = /\{[\s\S]*"url"\s*:\s*"[^"]+"[\s\S]*\}/.exec(stdout);
      if (m) {
        try {
          const info = JSON.parse(m[0]);
          clearTimeout(timer);
          done({ info, origin: info.url.replace(/\/[^/]+$/, '') });
        } catch { /* wait for complete JSON */ }
      }
    });
  });
  return { ...started, reviewDir };
}

test('postMessage transport keeps 1-arg write(payload) identical and attaches sibling top-level submissionId on 2-arg write', async () => {
  const { review, posted } = await connectPostMessageBridge();
  const bizPayload = { verdict: 'revise', items: [{ note: 'hello' }] };
  const snapshot = structuredClone(bizPayload);

  await review.write(bizPayload);
  const legacyCall = posted.filter((m) => m.type === 'call' && m.method === 'write')[0];
  assert.deepEqual(legacyCall.payload, snapshot);
  assert.equal(Object.hasOwn(legacyCall, 'submissionId'), false, '1-arg write must not add submissionId');

  await review.write(bizPayload, { submissionId: 'batch-42' });
  const envCall = posted.filter((m) => m.type === 'call' && m.method === 'write')[1];
  assert.equal(envCall.submissionId, 'batch-42', '2-arg write must attach sibling top-level submissionId');
  assert.deepEqual(envCall.payload, snapshot, 'payload must never be wrapped or mutated');
  assert.deepEqual(bizPayload, snapshot, 'caller payload object must remain unmutated');

  await review.wake({ unit: 'page-01', text: 'done', submissionId: 'batch-42' });
  const wakeCall = posted.find((m) => m.type === 'call' && m.method === 'wake');
  assert.deepEqual(wakeCall.payload, { unit: 'page-01', text: 'done', submissionId: 'batch-42' });
});

test('http transport keeps 1-arg write(payload) identical and sends X-Review-Submission-Id header on 2-arg write', async () => {
  const { review, requests } = await connectHttpBridge();
  const bizPayload = { verdict: 'approve', count: 3 };
  const snapshot = structuredClone(bizPayload);

  await review.write(bizPayload);
  const writeReqs = () => requests.filter((r) => r.url.endsWith('__review/write'));
  assert.equal(writeReqs().length, 1);
  assert.equal(writeReqs()[0].init.body, JSON.stringify(snapshot));
  assert.equal(
    Object.keys(writeReqs()[0].init.headers).some((k) => k.toLowerCase() === 'x-review-submission-id'),
    false,
    '1-arg write must not send X-Review-Submission-Id',
  );

  await review.write(bizPayload, { submissionId: 'batch-99' });
  assert.equal(writeReqs().length, 2);
  assert.equal(writeReqs()[1].init.body, JSON.stringify(snapshot), 'body must remain raw JSON payload');
  const headerEntry = Object.entries(writeReqs()[1].init.headers).find(([k]) => k.toLowerCase() === 'x-review-submission-id');
  assert.ok(headerEntry, '2-arg write must send X-Review-Submission-Id header');
  assert.equal(headerEntry[1], 'batch-99');
  assert.deepEqual(bizPayload, snapshot);

  await review.wake({ unit: 'page-02', text: 'go', submissionId: 'batch-99' });
  const wakeReq = requests.find((r) => r.url.endsWith('__review/wake'));
  assert.deepEqual(JSON.parse(wakeReq.init.body), { unit: 'page-02', text: 'go', submissionId: 'batch-99' });
});

test('serve-review reads X-Review-Submission-Id into wake-log without polluting feedback.json or peeking payload fields', async (t) => {
  const h = await startLocalHost(t);
  const payloadWithBizSid = { verdict: 'revise', submission_id: 'biz-payload-field-ignored' };

  // 1) Without outer header: must NOT peek payload.submission_id
  const r1 = await fetch(`${h.origin}/__review/write`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payloadWithBizSid),
  });
  assert.equal(r1.status, 200);

  // 2) With outer X-Review-Submission-Id header: wake-log records header value, feedback.json stays byte-exact
  const payload2 = { verdict: 'approved', note: 'clean' };
  const r2 = await fetch(`${h.origin}/__review/write`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Review-Submission-Id': 'env-batch-7' },
    body: JSON.stringify(payload2),
  });
  assert.equal(r2.status, 200);

  const feedbackText = readFileSync(join(h.reviewDir, 'out', 'feedback.json'), 'utf8');
  assert.equal(feedbackText, `${JSON.stringify(payload2, null, 2)}\n`, 'feedback.json must never contain envelope submissionId');

  const logRows = readFileSync(join(h.reviewDir, 'out', 'wake-log.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(logRows.length, 2);
  assert.equal(logRows[0].submission_id, null, 'must not snoop payload.submission_id when header is absent');
  assert.equal(logRows[1].submission_id, 'env-batch-7', 'must record outer X-Review-Submission-Id header');
});

test('serve-review records optional submission_id on kind:wake entries in wake-log.jsonl', async (t) => {
  const h = await startLocalHost(t);

  // 1) Wake without submissionId -> submission_id: null
  const w1 = await fetch(`${h.origin}/__review/wake`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ unit: 'p1' }),
  });
  assert.equal(w1.status, 200);

  // 2) Wake with payload.submissionId -> recorded as submission_id
  const w2 = await fetch(`${h.origin}/__review/wake`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ unit: 'p2', submissionId: 'wake-batch-1' }),
  });
  assert.equal(w2.status, 200);

  // 3) Wake with X-Review-Submission-Id header -> recorded as submission_id
  const w3 = await fetch(`${h.origin}/__review/wake`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Review-Submission-Id': 'wake-hdr-2' },
    body: JSON.stringify({ unit: 'p3' }),
  });
  assert.equal(w3.status, 200);

  const wakeRows = readFileSync(join(h.reviewDir, 'out', 'wake-log.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((row) => row.kind === 'wake');
  assert.equal(wakeRows.length, 3);
  assert.equal(wakeRows[0].submission_id, null);
  assert.equal(wakeRows[1].submission_id, 'wake-batch-1');
  assert.equal(wakeRows[2].submission_id, 'wake-hdr-2');
});

test('standalone HTTP surfaces cannot claim an origin binding',async ()=>{
  const {review}=await connectHttpBridge();
  assert.equal(review.originBound,false);
});

test('independent snapshots use a dedicated route on both transports', async () => {
  const a=await connectHttpBridge(), b=await connectPostMessageBridge();
  for(const {review} of [a,b]) {
    await review.writeSnapshot({note:'slow'},{submissionId:'note'});
  }
  assert.ok(a.requests.at(-1).url.endsWith('/__review/write-snapshot'));
  assert.equal(a.requests.at(-1).init.headers['X-Review-Submission-Id'],'note');
  assert.equal(b.posted.at(-1).method,'writeSnapshot');
  assert.equal(b.posted.at(-1).submissionId,'note');
});

test('notification recovery rechecks delivery evidence and never replays commands', async () => {
  for (const {review} of [await connectPostMessageBridge(), await connectHttpBridge()]) {
    const retries = [];
    review.retry = async id => { retries.push(id); return {submissionId:id,state:'queued'}; };
    const receipt = (state, submissionId='t') => async () => ({submissionId,state});
    review.receipt = receipt('undelivered');
    assert.equal(review.deliveryAction('undelivered'), 'retry');
    assert.equal(review.deliveryAction('saved'), 'check');
    assert.equal(review.deliveryAction('failed'), null);
    assert.equal((await review.recoverDelivery('t','unknown')).state,'undelivered');
    assert.equal((await review.recoverDelivery('t','undelivered')).state,'queued');
    for (const state of ['saved','unknown','accepted-unverified','queued','processing','completed','failed']) {
      review.receipt = receipt(state);
      assert.equal((await review.recoverDelivery('t','undelivered')).state,state);
    }
    for (const read of [receipt('undelivered','other'), async () => { throw Error('offline'); }]) {
      review.receipt = read;
      assert.equal((await review.recoverDelivery('t','undelivered')).state,'unknown');
    }
    assert.deepEqual(retries,['t']);
  }
});

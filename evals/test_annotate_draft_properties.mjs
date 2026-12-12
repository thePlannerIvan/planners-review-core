import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { forAllAsync, gen } from './lib/prop.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = join(ROOT, 'assets', 'review-bridge.js');
const OPEN_ARTIFACT = join(ROOT, 'scripts', 'open-artifact.mjs');
const SERVE_REVIEW = join(ROOT, 'scripts', 'serve-review.mjs');

async function loadPlaywright() {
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
  if (!playwright) return { available: false, reason: 'Playwright not found in local or global node_modules' };
  const executable = playwright.chromium.executablePath();
  if (!executable) return { available: false, reason: 'Playwright Chromium executable not installed' };
  return { available: true, playwright };
}

async function startLocalHost(t, surfacePath) {
  const child = spawn(process.execPath, [SERVE_REVIEW, surfacePath, '--port', '0', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
    await exited.catch(() => {});
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`host startup timeout: ${stdout}\n${stderr}`)), 10000);
    child.on('exit', (code) => { clearTimeout(timer); fail(new Error(`host exited ${code}: ${stdout}\n${stderr}`)); });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const m = /\{[\s\S]*"url"\s*:\s*"[^"]+"[\s\S]*\}/.exec(stdout);
      if (m) {
        try {
          const info = JSON.parse(m[0]);
          clearTimeout(timer);
          done(info);
        } catch { /* wait for complete JSON */ }
      }
    });
  });
}

function makeArtifactHtml({ title = '无版本报告', version = null, heading = '核心结论', body = '初始正文内容。' } = {}) {
  const versionMeta = version ? `<meta name="artifact-version" content="${version}">` : '';
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    `<head><meta charset="utf-8">${versionMeta}<title>${title}</title></head>`,
    `<body><main style="padding:48px 24px"><h1 id="title">${heading}</h1><p id="para">${body}</p></main></body>`,
    '</html>',
  ].join('\n');
}

function openArtifact(entryPath) {
  const res = spawnSync(process.execPath, [OPEN_ARTIFACT, '--entry', entryPath, '--json'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  return JSON.parse(res.stdout);
}

async function waitForFile(filePath, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      try {
        last = JSON.parse(readFileSync(filePath, 'utf8'));
        if (predicate(last)) return last;
      } catch { /* mid-write */ }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${filePath}; last=${JSON.stringify(last)}`);
}

test('P6-1: direct text edit auto-persists draft on input, blur, and revert in real Chromium', async (t) => {
  const pw = await loadPlaywright();
  if (!pw.available) {
    t.skip(pw.reason);
    return;
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'p6-direct-edit-draft-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const entry = join(sandbox, 'report.html');
  writeFileSync(entry, makeArtifactHtml({ body: '原始段落文字。' }), 'utf8');
  const openInfo = openArtifact(entry);
  const draftFile = join(sandbox, 'annotations-draft.json');
  const hostInfo = await startLocalHost(t, openInfo.surface);

  const browser = await pw.playwright.chromium.launch({ headless: true });
  t.after(() => browser.close().catch(() => {}));
  const page = await browser.newPage();
  await page.goto(hostInfo.url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.ReviewAnnotate?.getState?.().connected === true);

  // Enter edit mode and directly edit #para via input event (no blur yet)
  await page.evaluate(() => {
    document.getElementById('ra-host').shadowRoot.querySelector('[data-mode="edit"]').click();
  });
  await page.evaluate(() => {
    const p = document.getElementById('para');
    p.focus();
    p.textContent = '直接改后的第一版正文。';
    p.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  });

  const savedAfterInput = await waitForFile(
    draftFile,
    (d) => Array.isArray(d?.payload?.annotations)
      && d.payload.annotations.some((item) => item.kind === 'text-edit' && item.edit?.after === '直接改后的第一版正文。'),
    3500,
  );
  assert.equal(savedAfterInput.contract, 'artifact-annotations-draft/1');

  // Edit again and blur (focusout) without waiting for input debounce
  await page.evaluate(() => {
    const p = document.getElementById('para');
    p.textContent = '失焦保存的第二版正文。';
    p.blur();
  });

  await waitForFile(
    draftFile,
    (d) => Array.isArray(d?.payload?.annotations)
      && d.payload.annotations.some((item) => item.kind === 'text-edit' && item.edit?.after === '失焦保存的第二版正文。'),
    2500,
  );

  // Revert back to original text directly in DOM + blur -> edit removed from draft
  await page.evaluate(() => {
    const p = document.getElementById('para');
    p.focus();
    p.textContent = '原始段落文字。';
    p.blur();
  });

  await waitForFile(
    draftFile,
    (d) => Array.isArray(d?.payload?.annotations) && d.payload.annotations.length === 0,
    2500,
  );
});

test('P6-2: review-bridge.js draft({ keepalive: true }) sends JSON POST with keepalive and annotate.js flushes tail edit on pagehide', async (t) => {
  // 1) Bridge HTTP transport contract
  const bridgeSrc = readFileSync(BRIDGE, 'utf8');
  const requests = [];
  const fakeFetch = async (url, init = {}) => {
    requests.push({ url, init });
    if (String(url).endsWith('capabilities')) return { ok: true, json: async () => ({ capabilities: ['draft'] }) };
    if (String(url).endsWith('version')) return { ok: true, json: async () => ({ token: 'v1' }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const win = {
    parent: null,
    crypto: globalThis.crypto,
    addEventListener() {},
    setTimeout: () => 0,
    setInterval: () => 0,
  };
  const Bridge = new Function('window', 'fetch', `${bridgeSrc}\nreturn window.ReviewBridge;`)(win, fakeFetch);
  const review = await Bridge.connect();

  await review.draft({ tag: 'normal' });
  await review.draft({ tag: 'tail' }, { keepalive: true });
  const draftReqs = requests.filter((r) => String(r.url).endsWith('__review/draft'));
  assert.equal(draftReqs.length, 2);
  assert.equal(draftReqs[0].init.keepalive, undefined, 'regular draft must not force keepalive');
  assert.equal(draftReqs[1].init.keepalive, true, 'keepalive option must propagate to fetch init');
  assert.equal(draftReqs[1].init.headers['content-type'], 'application/json', 'keepalive draft must send application/json to satisfy local CSRF');

  // 2) Real Chromium pagehide flush (before debounce timers fire)
  const pw = await loadPlaywright();
  if (!pw.available) {
    t.skip(pw.reason);
    return;
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'p6-pagehide-keepalive-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const entry = join(sandbox, 'report.html');
  writeFileSync(entry, makeArtifactHtml({ body: '关闭前原始文字。' }), 'utf8');
  const openInfo = openArtifact(entry);
  const draftFile = join(sandbox, 'annotations-draft.json');
  const hostInfo = await startLocalHost(t, openInfo.surface);

  const browser = await pw.playwright.chromium.launch({ headless: true });
  t.after(() => browser.close().catch(() => {}));
  const page = await browser.newPage();

  // Spy on window.fetch in-page without altering its behavior
  await page.addInitScript(() => {
    const origFetch = window.fetch.bind(window);
    window.__draftFetches = [];
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('__review/draft') && init?.method === 'POST') {
        window.__draftFetches.push({
          url,
          method: init.method,
          keepalive: init.keepalive === true,
          contentType: init.headers?.['content-type'] || init.headers?.['Content-Type'] || '',
        });
      }
      return origFetch(input, init);
    };
  });

  await page.goto(hostInfo.url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.ReviewAnnotate?.getState?.().connected === true);

  // Enter edit mode, mutate DOM, and immediately fire pagehide before any debounce elapses
  await page.evaluate(() => {
    document.getElementById('ra-host').shadowRoot.querySelector('[data-mode="edit"]').click();
    const p = document.getElementById('para');
    p.focus();
    p.textContent = '关页前最后 50ms 改的尾笔字。';
    p.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  });

  const keepaliveFetches = await page.evaluate(() => window.__draftFetches);
  assert.ok(keepaliveFetches.length >= 1, 'pagehide must immediately flush dirty draft');
  assert.equal(keepaliveFetches.at(-1).keepalive, true, 'pagehide draft flush must pass keepalive: true');
  assert.equal(keepaliveFetches.at(-1).contentType, 'application/json');

  await waitForFile(
    draftFile,
    (d) => Array.isArray(d?.payload?.annotations)
      && d.payload.annotations.some((item) => item.kind === 'text-edit' && item.edit?.after === '关页前最后 50ms 改的尾笔字。'),
    2500,
  );

  // Also test real browser navigation away (`page.goto('about:blank')`) which fires native Chromium pagehide
  await page.evaluate(() => {
    const p = document.getElementById('para');
    p.textContent = '真实切页瞬间保活落盘的文字。';
    p.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  });
  await page.goto('about:blank');

  await waitForFile(
    draftFile,
    (d) => Array.isArray(d?.payload?.annotations)
      && d.payload.annotations.some((item) => item.kind === 'text-edit' && item.edit?.after === '真实切页瞬间保活落盘的文字。'),
    2500,
  );
});

test('P6-3: unversioned HTML content fingerprint auto-restores identical HTML and guards changed/legacy HTML with stale notice', async (t) => {
  const pw = await loadPlaywright();
  if (!pw.available) {
    t.skip(pw.reason);
    return;
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'p6-unversioned-hash-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const entry = join(sandbox, 'report.html');
  writeFileSync(entry, makeArtifactHtml({ body: 'seed-init' }), 'utf8');
  const openInfo = openArtifact(entry);
  const draftFile = join(sandbox, 'annotations-draft.json');
  const hostInfo = await startLocalHost(t, openInfo.surface);

  const browser = await pw.playwright.chromium.launch({ headless: true });
  t.after(() => browser.close().catch(() => {}));
  const page = await browser.newPage();

  const textGen = gen.string({ minLength: 4, maxLength: 16, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789中文测试' });
  const caseGen = gen.record({
    v1Body: textGen,
    v2Suffix: gen.string({ minLength: 2, maxLength: 8, alphabet: 'abcdef012345变化' }),
    editedSuffix: gen.string({ minLength: 2, maxLength: 8, alphabet: 'xyz789改字' }),
  });

  await forAllAsync(caseGen, async ({ v1Body, v2Suffix, editedSuffix }) => {
    const v1Text = `首版-${v1Body}`;
    const v2Text = `新版-${v1Body}-${v2Suffix}`;
    const editedText = `${v1Text}-手改-${editedSuffix}`;

    rmSync(draftFile, { force: true });
    writeFileSync(entry, makeArtifactHtml({ version: null, body: v1Text }), 'utf8');

    // 1) Load unversioned v1, make direct text edit, flush via pagehide
    await page.goto(hostInfo.url, { waitUntil: 'load' });
    await page.waitForFunction(() => window.ReviewAnnotate?.getState?.().connected === true);
    await page.evaluate((nextText) => {
      document.getElementById('ra-host').shadowRoot.querySelector('[data-mode="edit"]').click();
      const p = document.getElementById('para');
      p.focus();
      p.textContent = nextText;
      p.blur();
      window.dispatchEvent(new PageTransitionEvent('pagehide'));
    }, editedText);

    const saved = await waitForFile(
      draftFile,
      (d) => d?.payload?.annotations?.some((a) => a.kind === 'text-edit' && a.edit?.after === editedText),
      2500,
    );
    assert.equal(saved.payload.base.version, null);
    assert.equal(typeof saved.payload.base.content_hash, 'string', 'draft must persist base.content_hash');
    assert.ok(saved.payload.base.content_hash.length >= 8, 'base.content_hash must be non-empty');
    const savedHash = saved.payload.base.content_hash;

    // 2) Reload identical unversioned HTML -> auto-restores without stale notice
    await page.goto(hostInfo.url, { waitUntil: 'load' });
    await page.waitForFunction((expected) => (
      window.ReviewAnnotate?.getState?.().connected === true
      && document.getElementById('para')?.textContent === expected
    ), editedText, { timeout: 4000 });
    const afterSameReload = await page.evaluate(() => {
      const sr = document.getElementById('ra-host').shadowRoot;
      const notice = sr.querySelector('.notice');
      return {
        noticeHidden: notice.hidden,
        edits: window.ReviewAnnotate.getState().edits,
      };
    });
    assert.equal(afterSameReload.noticeHidden, true, 'unchanged unversioned HTML must not show stale notice');
    assert.equal(afterSameReload.edits, 1);

    // Trigger another draft flush after restore and ensure content_hash stayed equal to pre-mutation v1 hash
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
    await new Promise((r) => setTimeout(r, 80));
    const reSaved = JSON.parse(readFileSync(draftFile, 'utf8'));
    assert.equal(reSaved.payload.base.content_hash, savedHash, 'content_hash must reflect pre-mutation page, not restored edits');

    // 3) Regenerate unversioned HTML with different body text -> MUST show stale notice and NOT overwrite DOM
    writeFileSync(entry, makeArtifactHtml({ version: null, body: v2Text }), 'utf8');
    await page.goto(hostInfo.url, { waitUntil: 'load' });
    await page.waitForFunction(() => {
      const sr = document.getElementById('ra-host')?.shadowRoot;
      const notice = sr?.querySelector('.notice');
      return window.ReviewAnnotate?.getState?.().connected === true && notice && !notice.hidden;
    }, null, { timeout: 4000 });

    const staleState = await page.evaluate(() => {
      const sr = document.getElementById('ra-host').shadowRoot;
      const notice = sr.querySelector('.notice');
      const buttons = [...notice.querySelectorAll('button')].map((b) => b.textContent);
      return {
        paraText: document.getElementById('para').textContent,
        noticeText: notice.querySelector('.msg')?.textContent || '',
        buttons,
        edits: window.ReviewAnnotate.getState().edits,
      };
    });
    assert.equal(staleState.paraText, v2Text, 'changed unversioned HTML must NOT be silently overwritten by stale draft');
    assert.equal(staleState.edits, 0);
    assert.match(staleState.noticeText, /有 1 条未提交批注基于旧版产物/);
    assert.deepEqual(staleState.buttons, ['恢复', '忽略']);
  }, { runs: 4, name: 'p6-unversioned-fingerprint' });

  // 4) Legacy draft without base.content_hash on unversioned HTML -> must also guard with stale notice
  const legacyDraft = JSON.parse(readFileSync(draftFile, 'utf8'));
  delete legacyDraft.payload.base.content_hash;
  writeFileSync(draftFile, JSON.stringify(legacyDraft, null, 2), 'utf8');
  await page.goto(hostInfo.url, { waitUntil: 'load' });
  await page.waitForFunction(() => {
    const notice = document.getElementById('ra-host')?.shadowRoot?.querySelector('.notice');
    return window.ReviewAnnotate?.getState?.().connected === true && notice && !notice.hidden;
  }, null, { timeout: 4000 });
  const legacyNotice = await page.evaluate(() => document.getElementById('ra-host').shadowRoot.querySelector('.notice .msg').textContent);
  assert.match(legacyNotice, /基于旧版产物/, 'legacy draft without content_hash must show stale notice');

  // 5) Explicit versioned HTML: matching version auto-restores, different version shows stale notice
  rmSync(draftFile, { force: true });
  writeFileSync(entry, makeArtifactHtml({ version: 'v1', body: '版本一正文' }), 'utf8');
  await page.goto(hostInfo.url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.ReviewAnnotate?.getState?.().connected === true);
  await page.evaluate(() => {
    document.getElementById('ra-host').shadowRoot.querySelector('[data-mode="edit"]').click();
    const p = document.getElementById('para');
    p.focus();
    p.textContent = '版本一改字';
    p.blur();
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  });
  await waitForFile(draftFile, (d) => d?.payload?.base?.version === 'v1', 2500);

  // Version bumped v1 -> v2 -> stale notice
  writeFileSync(entry, makeArtifactHtml({ version: 'v2', body: '版本一正文' }), 'utf8');
  await page.goto(hostInfo.url, { waitUntil: 'load' });
  await page.waitForFunction(() => {
    const notice = document.getElementById('ra-host')?.shadowRoot?.querySelector('.notice');
    return window.ReviewAnnotate?.getState?.().connected === true && notice && !notice.hidden;
  }, null, { timeout: 4000 });
  assert.equal(await page.locator('#para').textContent(), '版本一正文');
});

test('P6-4: edit-batch submissionId stays identical across retries/failures, rotates on any edit or clear, and never pollutes feedback JSON', async (t) => {
  const pw = await loadPlaywright();
  if (!pw.available) {
    t.skip(pw.reason);
    return;
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'p6-submission-id-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const entry = join(sandbox, 'report.html');
  writeFileSync(entry, makeArtifactHtml({ body: '初始段落。' }), 'utf8');
  const openInfo = openArtifact(entry);
  const feedbackFile = join(sandbox, 'annotations.json');
  const wakeLogFile = join(sandbox, 'wake-log.jsonl');
  const hostInfo = await startLocalHost(t, openInfo.surface);

  const browser = await pw.playwright.chromium.launch({ headless: true });
  t.after(() => browser.close().catch(() => {}));
  const page = await browser.newPage();

  await page.addInitScript(() => {
    const origFetch = window.fetch.bind(window);
    window.__subCalls = [];
    window.__failNextWake = false;
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : String(input?.url || '');
      if (url.includes('__review/write') && init?.method === 'POST') {
        const headers = init.headers || {};
        const sid = headers['X-Review-Submission-Id'] || headers['x-review-submission-id'] || '';
        window.__subCalls.push({ kind: 'write', submissionId: sid, body: JSON.parse(init.body || '{}') });
      }
      if (url.includes('__review/wake') && init?.method === 'POST') {
        const body = JSON.parse(init.body || '{}');
        window.__subCalls.push({ kind: 'wake', submissionId: body.submissionId || '', body });
        if (window.__failNextWake) {
          window.__failNextWake = false;
          return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'simulated wake glitch' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          }));
        }
      }
      return origFetch(input, init);
    };
  });

  await page.goto(hostInfo.url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.ReviewAnnotate?.getState?.().connected === true);

  async function addElementComment(comment) {
    await page.evaluate(() => {
      document.getElementById('ra-host').shadowRoot.querySelector('[data-mode="element"]').click();
    });
    await page.locator('#title').click();
    await page.waitForFunction(() => {
      const pop = document.getElementById('ra-host')?.shadowRoot?.querySelector('.pop');
      return pop && !pop.hidden;
    });
    await page.evaluate((text) => {
      const sr = document.getElementById('ra-host').shadowRoot;
      sr.querySelector('.pop textarea').value = text;
      sr.querySelector('.pop .save').click();
    }, comment);
  }

  async function editPara(nextText) {
    await page.evaluate((text) => {
      document.getElementById('ra-host').shadowRoot.querySelector('[data-mode="edit"]').click();
      const p = document.getElementById('para');
      p.focus();
      p.textContent = text;
      p.blur();
    }, nextText);
  }

  async function clearAll() {
    await page.evaluate(() => {
      const sr = document.getElementById('ra-host').shadowRoot;
      if (!sr.querySelector('.sheet').classList.contains('open')) {
        sr.querySelector('[data-act="sheet"]').click();
      }
      sr.querySelector('[data-act="clear"]').click();
      sr.querySelector('[data-act="close-sheet"]').click();
    });
  }

  async function runSubmit({ failWake = false } = {}) {
    const beforeCount = await page.evaluate(() => window.__subCalls.length);
    await page.evaluate((fail) => {
      window.__failNextWake = fail;
      window.ReviewAnnotate.submit();
    }, failWake);
    await page.waitForFunction((prev) => {
      const btn = document.getElementById('ra-host')?.shadowRoot?.querySelector('.bar .submit');
      return window.__subCalls.length >= prev + 2 && btn?.textContent === '提交';
    }, beforeCount, { timeout: 4000 });
    const calls = await page.evaluate((prev) => window.__subCalls.slice(prev), beforeCount);
    const writeCall = calls.find((c) => c.kind === 'write');
    const wakeCall = calls.find((c) => c.kind === 'wake');
    assert.ok(writeCall && wakeCall, 'submit must send both write and wake');
    return { writeCall, wakeCall };
  }

  // Randomized sequence of mutations, failed retries, duplicate submits, and clear+re-add
  const opGen = gen.oneOf(['add', 'edit', 'retry', 'fail-then-retry', 'clear-add']);
  const seqGen = gen.array(opGen, { minLength: 4, maxLength: 7 });

  let stepCounter = 0;
  let lastSid = '';
  let dirtySinceLastSubmit = true;
  const seenBatchIds = new Set();

  // Seed initial annotation so every sequence can submit immediately
  await addElementComment('初始批注');

  await forAllAsync(seqGen, async (ops) => {
    for (const op of ops) {
      stepCounter += 1;
      if (op === 'add') {
        await addElementComment(`批注-${stepCounter}`);
        dirtySinceLastSubmit = true;
      } else if (op === 'edit') {
        await editPara(`改后正文-${stepCounter}`);
        dirtySinceLastSubmit = true;
      } else if (op === 'clear-add') {
        await clearAll();
        await addElementComment(`清空后新批注-${stepCounter}`);
        dirtySinceLastSubmit = true;
      } else if (op === 'fail-then-retry') {
        const failed = await runSubmit({ failWake: true });
        assert.ok(failed.writeCall.submissionId, 'write must carry non-empty X-Review-Submission-Id');
        assert.equal(failed.wakeCall.submissionId, failed.writeCall.submissionId, 'wake must carry same submissionId as write');
        if (dirtySinceLastSubmit) {
          assert.notEqual(failed.writeCall.submissionId, lastSid, 'dirty mutation must allocate fresh submissionId');
          assert.equal(seenBatchIds.has(failed.writeCall.submissionId), false, 'fresh submissionId must not reuse an earlier batch id');
        } else {
          assert.equal(failed.writeCall.submissionId, lastSid, 'clean retry must reuse same submissionId');
        }
        lastSid = failed.writeCall.submissionId;
        seenBatchIds.add(lastSid);
        dirtySinceLastSubmit = false;

        // Immediate retry after failure MUST reuse exact same submissionId
        const retried = await runSubmit({ failWake: false });
        assert.equal(retried.writeCall.submissionId, lastSid, 'retry after failed wake must reuse same submissionId');
        assert.equal(retried.wakeCall.submissionId, lastSid, 'retry wake must reuse same submissionId');
        continue;
      }

      // Perform submit (for add, edit, clear-add, or retry)
      const res = await runSubmit({ failWake: false });
      const sid = res.writeCall.submissionId;
      assert.ok(typeof sid === 'string' && sid.length > 0, 'submit must send non-empty submissionId');
      assert.equal(res.wakeCall.submissionId, sid, 'write and wake must share the exact same submissionId');
      if (dirtySinceLastSubmit) {
        assert.notEqual(sid, lastSid, `dirty op "${op}" must produce a new submissionId`);
        assert.equal(seenBatchIds.has(sid), false, 'new batch must get a never-seen submissionId');
      } else {
        assert.equal(sid, lastSid, 'duplicate submit without edits must reuse same submissionId');
      }
      lastSid = sid;
      seenBatchIds.add(sid);
      dirtySinceLastSubmit = false;

      // Verify persisted annotations.json has ZERO envelope pollution or content_hash
      const feedback = JSON.parse(readFileSync(feedbackFile, 'utf8'));
      assert.equal(Object.hasOwn(feedback, 'submissionId'), false, 'feedback JSON must not contain submissionId');
      assert.equal(Object.hasOwn(feedback, 'submission_id'), false, 'feedback JSON must not contain submission_id');
      assert.equal(Object.hasOwn(feedback.base || {}, 'content_hash'), false, 'feedback JSON base must not contain draft content_hash');

      // Verify local host wake-log captured the outer X-Review-Submission-Id
      const rows = readFileSync(wakeLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const lastWriteRow = [...rows].reverse().find((r) => r.kind === 'write');
      assert.equal(lastWriteRow?.submission_id, sid, 'wake-log must record outer X-Review-Submission-Id');
    }
  }, { runs: 3, name: 'p6-submission-id-batch' });
});

test('P6-5: draft restore preserves pre-edit inline HTML snapshot, accurately detects markup_changed, and restores full inline tags on revert-edit and clear', async (t) => {
  const pw = await loadPlaywright();
  if (!pw.available) {
    t.skip(pw.reason);
    return;
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'p6-inline-html-restore-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const entry = join(sandbox, 'report.html');
  const originalRichHtml = '核心营收增长 <strong>42%</strong>，超出指引 <code class="delta">+12pt</code>（详见 <a href="#fn1">附注 1</a>）。';
  const originalPlainText = '无内联标签的普通纯文本段落。';
  writeFileSync(
    entry,
    [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<head><meta charset="utf-8"><title>内联标签保真测试</title></head>',
      `<body><main style="padding:48px 24px"><p id="rich">${originalRichHtml}</p><p id="plain">${originalPlainText}</p></main></body>`,
      '</html>',
    ].join('\n'),
    'utf8',
  );

  const openInfo = openArtifact(entry);
  const draftFile = openInfo.draft;
  const hostInfo = await startLocalHost(t, openInfo.surface);

  const browser = await pw.playwright.chromium.launch({ headless: true });
  t.after(() => browser.close().catch(() => {}));
  const page = await browser.newPage();
  await page.goto(hostInfo.url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.ReviewAnnotate?.getState?.().connected === true);

  // Edit both #rich (flattening inline tags) and #plain (no inline tags), then flush draft
  await page.evaluate(() => {
    document.getElementById('ra-host').shadowRoot.querySelector('[data-mode="edit"]').click();
    const rich = document.getElementById('rich');
    rich.focus();
    rich.textContent = '核心营收增长 48%，显著超出指引。';
    rich.blur();

    const plain = document.getElementById('plain');
    plain.focus();
    plain.textContent = '修改后的普通纯文本段落。';
    plain.blur();

    window.dispatchEvent(new PageTransitionEvent('pagehide'));
  });

  const savedDraft = await waitForFile(
    draftFile,
    (d) => Array.isArray(d?.payload?.annotations) && d.payload.annotations.length === 2,
    3000,
  );
  const savedRich = savedDraft.payload.annotations.find((a) => a.target?.selector === '#rich');
  const savedPlain = savedDraft.payload.annotations.find((a) => a.target?.selector === '#plain');
  assert.equal(savedRich?.edit?.markup_changed, true, 'flattening inline tags in #rich must report markup_changed: true');
  assert.equal(savedPlain?.edit?.markup_changed, false, 'editing plain text #plain without tags must report markup_changed: false');

  // Reload page so restoreDraft restores both edits from disk
  await page.goto(hostInfo.url, { waitUntil: 'load' });
  await page.waitForFunction(
    () => window.ReviewAnnotate?.getState?.().connected === true && window.ReviewAnnotate?.getState?.().edits === 2,
    null,
    { timeout: 4000 },
  );

  const restoredPayload = await page.evaluate(() => window.ReviewAnnotate.payload());
  const restoredRich = restoredPayload.annotations.find((a) => a.target?.selector === '#rich');
  const restoredPlain = restoredPayload.annotations.find((a) => a.target?.selector === '#plain');
  assert.equal(restoredRich?.edit?.markup_changed, true, 'after draft restore, #rich must still report markup_changed: true');
  assert.equal(restoredPlain?.edit?.markup_changed, false, 'after draft restore, #plain must still report markup_changed: false');

  // Further edit #rich after reload and confirm markup_changed remains true (originals.html was captured before restore mutation)
  await page.evaluate(() => {
    document.getElementById('ra-host').shadowRoot.querySelector('[data-mode="edit"]').click();
    const rich = document.getElementById('rich');
    rich.focus();
    rich.textContent = '核心营收增长 50%，大幅超出指引。';
    rich.blur();
  });
  const tweakedPayload = await page.evaluate(() => window.ReviewAnnotate.payload());
  const tweakedRich = tweakedPayload.annotations.find((a) => a.target?.selector === '#rich');
  assert.equal(tweakedRich?.edit?.markup_changed, true, 'further editing #rich after draft restore must still detect inline markup change');

  // Open annotation sheet and click single-item revert (`[data-act="revert-edit"]`) on #rich (editKey 0)
  await page.evaluate(() => {
    const sr = document.getElementById('ra-host').shadowRoot;
    sr.querySelector('[data-act="sheet"]').click();
    const cards = [...sr.querySelectorAll('.card.edit')];
    const richCard = cards.find((c) => c.textContent.includes('50'));
    richCard.querySelector('[data-act="revert-edit"]').click();
  });

  const afterSingleRevert = await page.evaluate(() => ({
    richHtml: document.getElementById('rich').innerHTML,
    hasStrong: Boolean(document.querySelector('#rich strong')),
    hasCode: Boolean(document.querySelector('#rich code.delta')),
    hasLink: document.querySelector('#rich a')?.getAttribute('href') || null,
    plainText: document.getElementById('plain').textContent,
    editsCount: window.ReviewAnnotate.getState().edits,
  }));
  assert.equal(afterSingleRevert.richHtml, originalRichHtml, 'single-item revert-edit must restore full original inline HTML');
  assert.equal(afterSingleRevert.hasStrong, true);
  assert.equal(afterSingleRevert.hasCode, true);
  assert.equal(afterSingleRevert.hasLink, '#fn1');
  assert.equal(afterSingleRevert.plainText, '修改后的普通纯文本段落。');
  assert.equal(afterSingleRevert.editsCount, 1);

  // Undo the revert via toast undo button -> re-applies edit, then Clear all -> restores full original inline HTML again
  await page.evaluate(() => {
    const sr = document.getElementById('ra-host').shadowRoot;
    sr.querySelector('.toast-undo').click();
  });
  assert.equal(await page.evaluate(() => window.ReviewAnnotate.getState().edits), 2);

  await page.evaluate(() => {
    const sr = document.getElementById('ra-host').shadowRoot;
    sr.querySelector('[data-act="clear"]').click();
  });
  const afterClear = await page.evaluate(() => ({
    richHtml: document.getElementById('rich').innerHTML,
    plainText: document.getElementById('plain').textContent,
    editsCount: window.ReviewAnnotate.getState().edits,
  }));
  assert.equal(afterClear.richHtml, originalRichHtml, 'clear must also restore full original inline HTML');
  assert.equal(afterClear.plainText, originalPlainText);
  assert.equal(afterClear.editsCount, 0);
});




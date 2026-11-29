import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

async function loadPlaywright() {
  const require = createRequire(import.meta.url);
  let playwright = null;
  let resolvedFrom = null;
  try {
    playwright = require('playwright');
    resolvedFrom = 'local';
  } catch {
    const root = spawnSync('npm', ['root', '-g'], { encoding: 'utf8' }).stdout.trim();
    if (root) {
      try {
        playwright = createRequire(join(root, 'noop.js'))('playwright');
        resolvedFrom = 'global';
      } catch { /* below */ }
    }
  }
  if (!playwright) return { available: false, reason: '没有找到 Playwright（本仓 node_modules 与全局 npm 根都没有）' };
  const executable = playwright.chromium.executablePath();
  if (!executable) return { available: false, reason: 'Playwright 没有 Chromium 可执行文件（未安装浏览器）' };
  return { available: true, playwright, resolvedFrom, executable };
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = join(ROOT, 'assets', 'review-bridge.js');
const OPEN_ARTIFACT = join(ROOT, 'scripts', 'open-artifact.mjs');
const SERVE_REVIEW = join(ROOT, 'scripts', 'serve-review.mjs');

function makeElement(attrs = {}) {
  const map = new Map(Object.entries(attrs).map(([k, v]) => [k, String(v)]));
  return {
    hasAttribute: (k) => map.has(k),
    getAttribute: (k) => (map.has(k) ? map.get(k) : null),
    setAttribute: (k, v) => map.set(k, String(v ?? '')),
    removeAttribute: (k) => map.delete(k),
    snapshot: () => Object.fromEntries(map),
  };
}

function makeFakeDocument({ body = makeElement(), htmlAttrs = {}, readyState = 'complete' } = {}) {
  const listeners = new Map();
  return {
    readyState,
    body,
    documentElement: makeElement(htmlAttrs),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    trigger(type) {
      for (const fn of listeners.get(type) || []) fn();
    },
  };
}

function loadIframeBridge({ doc = makeFakeDocument() } = {}) {
  const source = readFileSync(BRIDGE, 'utf8');
  const listeners = [];
  const sent = [];
  const warnings = [];
  const parent = { postMessage: (msg) => sent.push(msg) };
  const win = {
    parent,
    document: doc,
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
    console: { warn: (m) => warnings.push(String(m)), error: () => {}, log: () => {} },
  };
  win.window = win;
  const Bridge = new Function('window', 'fetch', `${source}\nreturn window.ReviewBridge;`)(
    win,
    () => Promise.reject(new Error('postMessage transport should not fetch')),
  );
  return {
    Bridge,
    doc,
    sent,
    warnings,
    parent,
    deliver(data, source = parent) {
      for (const fn of listeners) fn({ data, source });
    },
  };
}

function loadLocalBridge({ doc = makeFakeDocument(), initialDark = false } = {}) {
  const source = readFileSync(BRIDGE, 'utf8');
  const mqlListeners = [];
  const warnings = [];
  let matches = initialDark;
  const mql = {
    media: '(prefers-color-scheme: dark)',
    get matches() { return matches; },
    addEventListener(type, fn) { if (type === 'change') mqlListeners.push(fn); },
    removeEventListener(type, fn) {
      const idx = mqlListeners.indexOf(fn);
      if (idx >= 0) mqlListeners.splice(idx, 1);
    },
  };
  const win = {
    parent: null,
    document: doc,
    addEventListener: () => {},
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    crypto: globalThis.crypto,
    matchMedia: (q) => (q === '(prefers-color-scheme: dark)' ? mql : null),
    console: { warn: (m) => warnings.push(String(m)), error: () => {}, log: () => {} },
    fetch: (url) => {
      if (String(url).includes('capabilities')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ capabilities: [] }) });
      }
      if (String(url).includes('version')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ token: 't1' }) });
      }
      return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
    },
  };
  win.window = win;
  const Bridge = new Function('window', 'fetch', `${source}\nreturn window.ReviewBridge;`)(win, win.fetch);
  return {
    Bridge,
    doc,
    warnings,
    setSystemDark(next) {
      matches = next;
      for (const fn of [...mqlListeners]) fn({ matches: next, media: mql.media });
    },
  };
}

test('postMessage transport syncs data-ds-dark-theme on init and live review/theme, honoring nonce and source', async () => {
  const f = loadIframeBridge();
  const ready = f.Bridge.connect();
  const hello = f.sent.find((m) => m && m.type === 'hello');
  assert.ok(hello?.nonce);

  f.deliver({ __review: true, type: 'init', nonce: hello.nonce, capabilities: [], theme: 'dark' });
  const review = await ready;

  assert.equal(f.doc.body.hasAttribute('data-ds-dark-theme'), true);
  assert.equal(f.doc.body.getAttribute('data-ds-dark-theme'), '');
  assert.equal(review.theme, 'dark');

  const events = [];
  review.on('theme', (ev) => events.push(ev.theme));

  // Wrong nonce / foreign source must be ignored
  f.deliver({ __review: true, type: 'review/theme', nonce: 'bad', theme: 'light' });
  f.deliver({ __review: true, type: 'review/theme', nonce: hello.nonce, theme: 'light' }, {});
  assert.equal(f.doc.body.hasAttribute('data-ds-dark-theme'), true);
  assert.deepEqual(events, []);

  // Valid live toggle to light and back to dark
  f.deliver({ __review: true, type: 'review/theme', nonce: hello.nonce, theme: 'light' });
  assert.equal(f.doc.body.hasAttribute('data-ds-dark-theme'), false);
  assert.equal(f.doc.body.hasAttribute('data-ds-light-theme'), true);
  assert.equal(review.theme, 'light');

  f.deliver({ __review: true, type: 'review/theme', nonce: hello.nonce, theme: 'dark' });
  assert.equal(f.doc.body.hasAttribute('data-ds-dark-theme'), true);
  assert.equal(f.doc.body.hasAttribute('data-ds-light-theme'), false);
  assert.equal(f.doc.body.getAttribute('data-ds-dark-theme'), '');
  assert.equal(review.theme, 'dark');
  assert.deepEqual(events, ['light', 'dark']);
  assert.equal(f.warnings.some((w) => w.includes('review/theme')), false, 'review/theme must be recognized without warning');
});

test('postMessage transport handles review/init and defers body sync when connected in <head> before DOMContentLoaded', async () => {
  const doc = makeFakeDocument({ body: null, readyState: 'loading' });
  const f = loadIframeBridge({ doc });
  const ready = f.Bridge.connect();
  const hello = f.sent.find((m) => m && m.type === 'hello');

  f.deliver({ __review: true, type: 'review/init', nonce: hello.nonce, capabilities: [], theme: 'dark' });
  const review = await ready;
  assert.equal(review.theme, 'dark');

  // Body appears when DOM parses
  doc.body = makeElement();
  doc.readyState = 'interactive';
  doc.trigger('DOMContentLoaded');
  assert.equal(doc.body.hasAttribute('data-ds-dark-theme'), true);
  assert.equal(doc.body.getAttribute('data-ds-dark-theme'), '');
});

test('http transport follows prefers-color-scheme and live change events unless opted out', async () => {
  const darkHost = loadLocalBridge({ initialDark: true });
  const r1 = await darkHost.Bridge.connect();
  assert.equal(darkHost.doc.body.hasAttribute('data-ds-dark-theme'), true);
  assert.equal(darkHost.doc.body.getAttribute('data-ds-dark-theme'), '');
  assert.equal(r1.theme, 'dark');

  const events = [];
  r1.on('theme', (ev) => events.push(ev.theme));
  darkHost.setSystemDark(false);
  assert.equal(darkHost.doc.body.hasAttribute('data-ds-dark-theme'), false);
  assert.equal(r1.theme, 'light');
  darkHost.setSystemDark(true);
  assert.equal(darkHost.doc.body.hasAttribute('data-ds-dark-theme'), true);
  assert.equal(r1.theme, 'dark');
  assert.deepEqual(events, ['light', 'dark']);

  // Opt-out via connect option
  const optedOutOption = loadLocalBridge({ initialDark: true });
  await optedOutOption.Bridge.connect({ theme: false });
  assert.equal(optedOutOption.doc.body.hasAttribute('data-ds-dark-theme'), false);
  optedOutOption.setSystemDark(false);
  optedOutOption.setSystemDark(true);
  assert.equal(optedOutOption.doc.body.hasAttribute('data-ds-dark-theme'), false);

  // Opt-out via html attribute
  const optedOutAttr = loadLocalBridge({
    doc: makeFakeDocument({ htmlAttrs: { 'data-review-theme': 'manual' } }),
    initialDark: true,
  });
  await optedOutAttr.Bridge.connect();
  assert.equal(optedOutAttr.doc.body.hasAttribute('data-ds-dark-theme'), false);
});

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
    const timer = setTimeout(() => fail(new Error(`host timeout: ${stdout}\n${stderr}`)), 10000);
    child.on('exit', (code) => { clearTimeout(timer); fail(new Error(`host exited ${code}: ${stdout}\n${stderr}`)); });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const m = /\{[\s\S]*"url"\s*:\s*"[^"]+"[\s\S]*\}/.exec(stdout);
      if (m) {
        try {
          const info = JSON.parse(m[0]);
          clearTimeout(timer);
          done(info);
        } catch { /* keep waiting */ }
      }
    });
  });
}

function rgbFraction(cssColor) {
  const srgb = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(cssColor);
  if (srgb) return [Number(srgb[1]), Number(srgb[2]), Number(srgb[3])];
  const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(cssColor);
  if (rgb) return [Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(rgb[3]) / 255];
  throw new Error(`unexpected color format: ${cssColor}`);
}

test('open-artifact + serve-review syncs dark/light prefers-color-scheme in Chromium and preserves original HTML bytes', async (t) => {
  const pw = await loadPlaywright();
  if (!pw.available) {
    t.skip(pw.reason);
    return;
  }

  const sandbox = mkdtempSync(join(tmpdir(), 'review-artifact-dark-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const entry = join(sandbox, 'report.html');
  const html = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><meta name="artifact-version" content="v2"><title>暗色测试报告</title>',
    '<style>',
    '  body { background: #ffffff; color: #111827; }',
    '  body[data-ds-dark-theme] { background: #18181a; color: #e9e9ec; }',
    '</style></head>',
    '<body><main><h1>核心结论</h1><p id="target">需要核对这一段。</p></main></body>',
    '</html>',
  ].join('\n');
  writeFileSync(entry, html, 'utf8');
  const beforeBytes = readFileSync(entry);

  const openRes = spawnSync(process.execPath, [OPEN_ARTIFACT, '--entry', entry, '--json'], { encoding: 'utf8' });
  assert.equal(openRes.status, 0, openRes.stderr + openRes.stdout);
  const openJson = JSON.parse(openRes.stdout);
  assert.equal(openJson.annotate, true);

  const info = await startLocalHost(t, openJson.surface);
  const browser = await pw.playwright.chromium.launch({ headless: true });
  t.after(() => browser.close().catch(() => {}));

  const context = await browser.newContext({ colorScheme: 'dark' });
  const page = await context.newPage();
  await page.goto(info.url, { waitUntil: 'load' });
  await page.waitForFunction(() => (
    document.body.hasAttribute('data-ds-dark-theme')
    && window.ReviewAnnotate?.getState?.().connected === true
  ));

  const darkStyles = await page.evaluate(() => {
    const bar = document.getElementById('ra-host')?.shadowRoot?.querySelector('.bar');
    return {
      bodyBg: getComputedStyle(document.body).backgroundColor,
      barBg: bar ? getComputedStyle(bar).backgroundColor : '',
    };
  });
  assert.equal(darkStyles.bodyBg, 'rgb(24, 24, 26)');
  assert.notEqual(darkStyles.barBg, '');
  const darkChannels = rgbFraction(darkStyles.barBg);
  assert.ok(Math.max(...darkChannels) < 0.25, `annotate bar must be dark, got ${darkStyles.barBg}`);

  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => !document.body.hasAttribute('data-ds-dark-theme'));
  const lightStyles = await page.evaluate(() => {
    const bar = document.getElementById('ra-host')?.shadowRoot?.querySelector('.bar');
    return {
      bodyBg: getComputedStyle(document.body).backgroundColor,
      barBg: bar ? getComputedStyle(bar).backgroundColor : '',
    };
  });
  assert.equal(lightStyles.bodyBg, 'rgb(255, 255, 255)');
  const lightChannels = rgbFraction(lightStyles.barBg);
  assert.ok(Math.min(...lightChannels) > 0.9, `annotate bar must be light, got ${lightStyles.barBg}`);

  // Annotate an element via real UI click & submit
  await page.evaluate(() => {
    document.getElementById('ra-host').shadowRoot.querySelector('[data-mode="element"]').click();
  });
  await page.locator('#target').click();
  await page.waitForFunction(() => {
    const pop = document.getElementById('ra-host')?.shadowRoot?.querySelector('.pop');
    return pop && !pop.hidden;
  }, null, { timeout: 4000 });
  await page.evaluate(() => {
    const sr = document.getElementById('ra-host').shadowRoot;
    sr.querySelector('.pop textarea').value = '这里需要改数字';
    sr.querySelector('.pop .save').click();
    sr.querySelector('.bar .submit').click();
  });

  const feedbackFile = join(sandbox, 'annotations.json');
  await page.waitForFunction(() => {
    const sr = document.getElementById('ra-host')?.shadowRoot;
    return sr?.querySelector('.toast')?.textContent?.includes('已写入');
  }, null, { timeout: 4000 });
  const saved = JSON.parse(readFileSync(feedbackFile, 'utf8'));
  assert.equal(saved.contract, 'artifact-annotations/1');
  assert.equal(saved.annotations.length, 1);
  assert.equal(saved.annotations[0].comment, '这里需要改数字');
  assert.equal(Buffer.compare(readFileSync(entry), beforeBytes), 0, 'original HTML bytes must remain completely untouched');
});

test('SKILL.md / README.md / references/annotate.md expose explicit user HTML annotation entry without blanket non-trigger block', () => {
  const skill = readFileSync(join(ROOT, 'SKILL.md'), 'utf8');
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const annotateRef = readFileSync(join(ROOT, 'references', 'annotate.md'), 'utf8');

  assert.equal(skill.includes('不由用户直接触发'), false, 'SKILL.md must not block direct user invocation');
  assert.match(skill, /open-artifact\.mjs --entry/, 'SKILL.md must document open-artifact.mjs --entry');
  assert.match(skill, /artifact-annotations\/1/, 'SKILL.md must mention artifact-annotations/1');
  assert.match(readme, /open-artifact\.mjs --entry/, 'README.md must document open-artifact.mjs --entry');
  assert.match(annotateRef, /open-artifact\.mjs/, 'references/annotate.md must document open-artifact.mjs');
});

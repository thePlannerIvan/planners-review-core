import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = join(ROOT, 'assets', 'review-bridge.js');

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

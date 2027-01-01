/*!
 * review-bridge.js —— 页面与审阅宿主之间唯一的说话方式（review-surface/2.0.0）
 *
 * 同一份代码，两种宿主：
 *   有插件：页面在 DSH 侧栏的 iframe 里（sandbox="allow-scripts"，不透明源）→ postMessage
 *   没插件：页面是公共模组起的本地服务器的顶层文档              → fetch
 *
 * 用法：
 *   const review = await ReviewBridge.connect()
 *   await review.write(payload)                 // 写进 surface 的 feedback 文件（**这是决定**）
 *   await review.draft(payload)                 // 写进 surface 的 draft 文件（**这是草稿**，不唤醒、模型不当它是收件）
 *   var saved = await review.draftRead()        // 读回草稿（刷新/重开恢复用；没有就是 { draft: null }）
 *   await review.wake({ unit: 'page-03' })      // 唤醒模型
 *   img.src = await review.asset('shots/page-03.png', { v: 'v2' })   // 资产：两种宿主都可用
 *   var snap = JSON.parse(await review.readText('state.json'))   // 取非图片资产（文本）
 *   review.on('changed', (payload) => …)      // 宿主推来的「变了」（payload 形状由 Skill 定，宿主不解释）
 *   review.theme                                // 当前宿主主题：'dark' | 'light'（桥自动同步 body[data-ds-dark-theme]）
 *   review.on('theme', ({ theme }) => …)       // 宿主或系统明暗主题实时切换
 *
 * 刻意不做的事：不碰 localStorage / sessionStorage（不透明源下会抛），不解释反馈的形状，
 * 不知道「页」「镜」「Beat」是什么。
 */
(function () {
  'use strict';

  var VERSION = '2.0.0';
  var DARK_ATTR = 'data-ds-dark-theme';
  var LIGHT_ATTR = 'data-ds-light-theme';
  var STALE_HOST_CODE = 'STALE_HOST_RESTART_REQUIRED';
  var DEFAULT_STALE_REASON = '审阅底座或工作台代码已更新，当前宿主仍运行旧版本；请先重启侧栏/宿主再编辑，以免修改无法生效';
  var STALE_BANNER_ID = 'review-stale-host-banner';
  var STALE_STYLE_ID = 'review-stale-host-style';
  var STALE_BODY_ATTR = 'data-review-stale-host';

  function getDoc() {
    return window.document || (typeof document !== 'undefined' ? document : null);
  }

  function normalizeTheme(value) {
    return value === 'dark' ? 'dark' : 'light';
  }

  function readBodyTheme() {
    var doc = getDoc();
    var body = doc && doc.body;
    return body && typeof body.hasAttribute === 'function' && body.hasAttribute(DARK_ATTR) ? 'dark' : 'light';
  }

  function themeOptedOut(options) {
    if (options && (options.theme === false || options.followSystemTheme === false || options.syncTheme === false)) {
      return true;
    }
    var doc = getDoc();
    if (!doc) return false;
    var rootAttr = doc.documentElement && typeof doc.documentElement.getAttribute === 'function'
      ? doc.documentElement.getAttribute('data-review-theme')
      : null;
    var bodyAttr = doc.body && typeof doc.body.getAttribute === 'function'
      ? doc.body.getAttribute('data-review-theme')
      : null;
    return rootAttr === 'off' || rootAttr === 'manual' || bodyAttr === 'off' || bodyAttr === 'manual';
  }

  function createThemeSync(options) {
    var current = readBodyTheme();
    var pending = null;
    var wiredReady = false;

    function applyToBody(theme) {
      var doc = getDoc();
      var body = doc && doc.body;
      if (!body) {
        pending = theme;
        if (!wiredReady && doc && typeof doc.addEventListener === 'function') {
          wiredReady = true;
          doc.addEventListener('DOMContentLoaded', function () {
            if (pending !== null) {
              var next = pending;
              pending = null;
              applyToBody(next);
            }
          });
        }
        return;
      }
      pending = null;
      if (theme === 'dark') {
        if (typeof body.setAttribute === 'function') body.setAttribute(DARK_ATTR, '');
        if (typeof body.removeAttribute === 'function') body.removeAttribute(LIGHT_ATTR);
      } else {
        if (typeof body.removeAttribute === 'function') body.removeAttribute(DARK_ATTR);
        if (typeof body.setAttribute === 'function') body.setAttribute(LIGHT_ATTR, '');
      }
    }

    return {
      get: function () { return current; },
      set: function (value) {
        current = normalizeTheme(value);
        if (!themeOptedOut(options)) applyToBody(current);
        return current;
      }
    };
  }

  function withDeliveryRecovery(api) {
    // Reading an uncertain receipt must never turn into a send on the same click.
    api.deliveryAction = function (state) {
      if (state === 'completed' || state === 'failed') return null;
      return state === 'undelivered' && !api.staleHost ? 'retry' : 'check';
    };
    api.recoverDelivery = async function (id, previousState) {
      var unknown = { submissionId: id, state: 'unknown' };
      try {
        var result = await api.receipt(id);
        if (!result || result.submissionId !== id) return unknown;
        if (api.deliveryAction(previousState) === 'retry' && result.state === 'undelivered') {
          result = await api.retry(id);
        }
        return result && result.submissionId === id ? result : unknown;
      } catch { return unknown; }
    };
    return api;
  }

  function withThemeProperty(api, theme, stale) {
    withDeliveryRecovery(api);
    Object.defineProperty(api, 'theme', {
      enumerable: true,
      get: function () { return theme.get(); }
    });
    if (stale) {
      Object.defineProperty(api, 'staleHost', {
        enumerable: true,
        get: function () { return stale.isActive(); }
      });
      Object.defineProperty(api, 'staleReason', {
        enumerable: true,
        get: function () { return stale.getReason(); }
      });
      Object.defineProperty(api, 'buildFingerprint', {
        enumerable: true,
        get: function () { return stale.snapshot(); }
      });
    }
    return api;
  }

  function normalizeReadOnlyCommands(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    var desc = raw.read_only_commands || raw.readOnlyCommands || raw;
    if (!desc || typeof desc !== 'object' || Array.isArray(desc)) return null;
    if (!Array.isArray(desc.keys) || !desc.keys.length || !Array.isArray(desc.values) || !desc.values.length) return null;
    var keys = [];
    for (var i = 0; i < desc.keys.length; i += 1) {
      if (typeof desc.keys[i] !== 'string' || desc.keys[i] === '') return null;
      keys.push(desc.keys[i]);
    }
    var allowed = Object.create(null);
    for (var j = 0; j < desc.values.length; j += 1) {
      if (typeof desc.values[j] !== 'string' || desc.values[j] === '') return null;
      allowed[desc.values[j]] = 1;
    }
    return { keys: keys, allowed: allowed };
  }

  function isReadOnlyCommand(payload, rule) {
    if (!rule || !payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    var count = 0;
    for (var i = 0; i < rule.keys.length; i += 1) {
      var k = rule.keys[i];
      if (Object.prototype.hasOwnProperty.call(payload, k) && payload[k] !== undefined) {
        var v = payload[k];
        if (typeof v !== 'string' || v === '' || !rule.allowed[v]) return false;
        count += 1;
      }
    }
    return count > 0;
  }

  function createStaleHostGuard(emit) {
    var active = false;
    var reason = '';
    var loadedHash = '';
    var diskHash = '';
    var wiredReady = false;

    function snapshot() {
      return {
        staleHost: active,
        loadedBuildHash: loadedHash,
        diskBuildHash: diskHash,
        reason: reason
      };
    }

    function renderBanner() {
      if (!active) return;
      var doc = getDoc();
      if (!doc) return;
      var body = doc.body;
      if (!body) {
        if (!wiredReady && typeof doc.addEventListener === 'function') {
          wiredReady = true;
          doc.addEventListener('DOMContentLoaded', function () {
            if (active) renderBanner();
          });
        }
        return;
      }
      if (typeof body.setAttribute === 'function') {
        body.setAttribute(STALE_BODY_ATTR, 'true');
      }
      if (typeof doc.createElement !== 'function' || typeof body.appendChild !== 'function') return;

      var existingStyle = typeof doc.getElementById === 'function' ? doc.getElementById(STALE_STYLE_ID) : null;
      if (!existingStyle) {
        var styleEl = doc.createElement('style');
        if (typeof styleEl.setAttribute === 'function') styleEl.setAttribute('id', STALE_STYLE_ID);
        else styleEl.id = STALE_STYLE_ID;
        styleEl.textContent = [
          '#' + STALE_BANNER_ID + ' {',
          '  position: sticky; top: 0; left: 0; right: 0; z-index: 2147483646;',
          '  width: 100%; box-sizing: border-box; flex: none;',
          '  display: flex; align-items: center; justify-content: center; gap: 8px;',
          '  padding: 9px 16px;',
          '  background: #FEF8EC; color: #78350F;',
          '  border-bottom: 1px solid #E9D5AA;',
          '  font: 500 13px/1.5 "Source Han Sans SC", "Noto Sans CJK SC", -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;',
          '  text-align: center; letter-spacing: 0.01em;',
          '}',
          'body[' + DARK_ATTR + '] #' + STALE_BANNER_ID + ' {',
          '  background: #282015; color: #F8E7C9; border-bottom-color: #4F3C22;',
          '}',
          '@media (prefers-color-scheme: dark) {',
          '  body:not([' + LIGHT_ATTR + ']) #' + STALE_BANNER_ID + ' {',
          '    background: #282015; color: #F8E7C9; border-bottom-color: #4F3C22;',
          '  }',
          '}'
        ].join('\n');
        var styleHost = (doc.head && typeof doc.head.appendChild === 'function') ? doc.head : body;
        styleHost.appendChild(styleEl);
      }

      var banner = typeof doc.getElementById === 'function' ? doc.getElementById(STALE_BANNER_ID) : null;
      if (!banner) {
        banner = doc.createElement('div');
        if (typeof banner.setAttribute === 'function') {
          banner.setAttribute('id', STALE_BANNER_ID);
          banner.setAttribute('data-review-stale-banner', 'true');
          banner.setAttribute('role', 'alert');
          banner.setAttribute('aria-live', 'assertive');
        } else {
          banner.id = STALE_BANNER_ID;
        }
        if (typeof body.insertBefore === 'function' && body.firstChild) {
          body.insertBefore(banner, body.firstChild);
        } else {
          body.appendChild(banner);
        }
      }
      banner.textContent = reason || DEFAULT_STALE_REASON;
    }

    function observe(info) {
      if (!info || typeof info !== 'object') return false;
      if (typeof info.loadedBuildHash === 'string' && info.loadedBuildHash !== '') loadedHash = info.loadedBuildHash;
      if (typeof info.diskBuildHash === 'string' && info.diskBuildHash !== '') diskHash = info.diskBuildHash;
      var mismatch = (loadedHash !== '' && diskHash !== '' && loadedHash !== diskHash);
      var flagged = info.staleHost === true || info.code === STALE_HOST_CODE || mismatch;
      if (!flagged) return false;
      var nextReason = (typeof info.staleReason === 'string' && info.staleReason !== '')
        ? info.staleReason
        : ((typeof info.error === 'string' && info.code === STALE_HOST_CODE && info.error !== '')
          ? info.error
          : (reason || DEFAULT_STALE_REASON));
      var wasActive = active;
      active = true;
      reason = nextReason;
      renderBanner();
      if (!wasActive && typeof emit === 'function') emit('stale', snapshot());
      return true;
    }

    function makeError() {
      var err = new Error(reason || DEFAULT_STALE_REASON);
      err.code = STALE_HOST_CODE;
      err.staleHost = true;
      err.loadedBuildHash = loadedHash;
      err.diskBuildHash = diskHash;
      return err;
    }

    function makeCommandReceipt() {
      return {
        ok: false,
        code: STALE_HOST_CODE,
        staleHost: true,
        loadedBuildHash: loadedHash,
        diskBuildHash: diskHash,
        error: reason || DEFAULT_STALE_REASON
      };
    }

    return {
      isActive: function () { return active; },
      getReason: function () { return reason; },
      snapshot: snapshot,
      observe: observe,
      renderBanner: renderBanner,
      makeError: makeError,
      makeCommandReceipt: makeCommandReceipt
    };
  }

  function nonce() {
    var bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (var i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    return Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  function connect(options) {
    options = options || {};
    var inFrame = window.parent && window.parent !== window;

    return (inFrame ? postMessageTransport(options) : httpTransport(options));
  }

  /* ---------------- 宿主是插件：走 postMessage ---------------- */

  function postMessageTransport(options) {
    var myNonce = nonce();
    var seq = 0;
    var pending = {};
    var listeners = {};
    var hostAssetBase = './';
    var surfaceInfo = null;
    var capabilities = [];
    var readOnlyRule = normalizeReadOnlyCommands(options && (options.readOnlyCommands || options.read_only_commands));
    var assetCache = {};
    var settled = null;
    var theme = createThemeSync(options);

    var sticky = {};
    function emit(event, payload) {
      // baseline 是"一次性、但可能早于页面订阅"的事件 —— 做成粘性：晚订阅的也补发
      if (event === 'baseline') sticky.baseline = payload;
      if (event === 'stale') sticky.stale = payload;
      (listeners[event] || []).forEach(function (fn) {
        try { fn(payload); } catch (error) { if (window.console) console.error('[review-bridge]', error); }
      });
    }
    var stale = createStaleHostGuard(emit);

    function send(message) {
      // targetOrigin 必须是 '*'：不透明源里拿不到父窗口的源，传具体值会直接 SyntaxError
      window.parent.postMessage(Object.assign({ __review: true, nonce: myNonce }, message), '*');
    }

    function call(method, payload, extra) {
      return new Promise(function (resolve, reject) {
        var id = 'c' + (seq += 1);
        pending[id] = { resolve: resolve, reject: reject };
        var msg = { type: 'call', id: id, method: method, payload: payload };
        var sid = extra && typeof extra.submissionId === 'string' ? extra.submissionId.trim() : '';
        if (sid) msg.submissionId = sid;
        send(msg);
        window.setTimeout(function () {
          if (pending[id]) { delete pending[id]; reject(new Error('review 宿主没有回应 ' + method + '（超时）')); }
        }, 30000);
      });
    }

    window.addEventListener('message', function (event) {
      var data = event.data;
      if (!data || data.__review !== true) return;
      // 反向防冒充：不透明源的 event.origin 是 "null"，不可鉴权；只能比对 source
      if (event.source !== window.parent) return;
      if (data.type === 'init' || data.type === 'review/init') {
        if (data.nonce !== myNonce) return;
        hostAssetBase = data.assetBase || './';
        surfaceInfo = data.surface || null;
        capabilities = data.capabilities || [];
        readOnlyRule = normalizeReadOnlyCommands(data.readOnlyCommands || data.read_only_commands) || readOnlyRule;
        if (data.theme === 'dark' || data.theme === 'light') {
          theme.set(data.theme);
        }
        stale.observe(data);
        if (settled) settled();
        emit('ready', { host: data.host || null, surface: surfaceInfo, theme: theme.get(), staleHost: stale.isActive() });
        return;
      }
      if (data.nonce !== myNonce) return;
      if (data.type === 'result') {
        var slot = pending[data.id];
        if (!slot) return;
        delete pending[data.id];
        if (data.ok) {
          stale.observe(data.value);
          slot.resolve(data.value);
        } else if (data.code === STALE_HOST_CODE || data.staleHost === true || (typeof data.error === 'string' && data.error.indexOf('当前宿主仍运行旧版本') >= 0)) {
          stale.observe({ code: STALE_HOST_CODE, staleHost: true, error: data.error, loadedBuildHash: data.loadedBuildHash, diskBuildHash: data.diskBuildHash });
          slot.reject(stale.makeError());
        } else {
          slot.reject(new Error(data.error || 'review 宿主拒绝了这次调用'));
        }
        return;
      }
      if (data.type === 'review/stale') {
        stale.observe(data.payload || data);
        return;
      }
      if (data.type === 'review/theme') {
        var nextTheme = (data.payload && data.payload.theme) || data.theme;
        if (nextTheme === 'dark' || nextTheme === 'light') {
          emit('theme', { theme: theme.set(nextTheme) });
        }
        return;
      }
      // 规范拼法是 review/changed（宿主 → 页面的一条"戳"）。旧拼法 changed 容忍但会出声 ——
      // 静默不触发是这条线最坏的失败方式（曾经真的发生过：插件发 review/changed，桥只认 changed，
      // 页面一动不动，没有任何报错）。
      if (data.type === 'review/changed' || data.type === 'changed') {
        if (data.type === 'changed' && window.console && window.console.warn) {
          window.console.warn('[review-bridge] 收到旧拼法 "changed"；规范是 "review/changed"');
        }
        emit('changed', data.payload || { units: data.units || [] });
        return;
      }
      if (window.console && window.console.warn && typeof data.type === 'string' && data.type.indexOf('review/') === 0) {
        window.console.warn('[review-bridge] 不认识的宿主消息类型：' + data.type);
      }
    });

    var ready = new Promise(function (resolve) { settled = resolve; });
    send({ type: 'hello', bridge: VERSION, surface: options.surface || null });

    return ready.then(function () {
      return withThemeProperty({
        transport: 'postMessage',
        bridgeVersion: VERSION,
        surface: surfaceInfo,
        capabilities: capabilities,
        // 资产在**不透明帧里不能直接走 HTTP**（实测：/api 下的子资源请求被判 cross-site → 403，且不带 cookie）。
        // 所以由父页面（同源、带 cookie）代取字节，postMessage 递进来，子帧自己造 blob。
        // 二进制走结构化克隆，不用 base64。
        asset: function (rel, extra) {
          var key = String(rel) + (extra && extra.v ? '?v=' + extra.v : '');
          if (!assetCache[key]) {
            assetCache[key] = call('asset', { rel: String(rel), v: (extra && extra.v) || null }).then(function (value) {
              var blob = new Blob([value.bytes], { type: value.type || 'application/octet-stream' });
              var url = URL.createObjectURL(blob);
              // 同一个 rel 的旧版本放开，别攒内存
              Object.keys(assetCache).forEach(function (other) {
                if (other !== key && other.indexOf(String(rel) + '?') === 0) {
                  assetCache[other].then(function (old) { try { URL.revokeObjectURL(old); } catch (e) { /* 已经没了 */ } });
                  delete assetCache[other];
                }
              });
              return url;
            });
          }
          return assetCache[key];
        },
        writeSnapshot: function (payload, opts) {
          if (stale.isActive()) { stale.renderBanner(); return Promise.reject(stale.makeError()); }
          if (capabilities.indexOf('writeSnapshot') < 0 || !opts || typeof opts.submissionId !== 'string' || !opts.submissionId.trim())
            return Promise.reject(new Error('宿主未启用独立快照或缺少批次号'));
          return call('writeSnapshot', payload, opts);
        },
        write: function (payload, opts) {
          if (stale.isActive()) { stale.renderBanner(); return Promise.reject(stale.makeError()); }
          return call('write', payload, opts);
        },
        command: function (payload) {
          if (capabilities.indexOf('command') < 0) return Promise.resolve({ ok: false, code: 'command_not_enabled', error: 'Host has no command capability' });
          if (stale.isActive() && !isReadOnlyCommand(payload, readOnlyRule)) {
            stale.renderBanner();
            return Promise.resolve(stale.makeCommandReceipt());
          }
          return call('command', payload);
        },
        draft: function (payload, opts) {
          if (capabilities.indexOf('draft') < 0) return Promise.reject(new Error('这个宿主没有声明 draft 能力'));
          if (stale.isActive()) { stale.renderBanner(); return Promise.reject(stale.makeError()); }
          return call('draft', payload);
        },
        // 读回草稿：刷新、切标签、产物被重新生成之后，未提交的批注还能回到页面上。
        draftRead: function () {
          if (capabilities.indexOf('draft') < 0) return Promise.reject(new Error('这个宿主没有声明 draft 能力'));
          return call('draftRead');
        },
        retry: function (id) { return call('retry',{submissionId:id}); },
        receipt: function (id) { return call('receipt',{submissionId:id}); },
        wake: function (payload) {
          if (stale.isActive()) { stale.renderBanner(); return Promise.reject(stale.makeError()); }
          return call('wake', payload || {});
        },
        upload: function (file, rel) {
          if (capabilities.indexOf('asset-upload') < 0) return Promise.reject(new Error('这个宿主没有声明 asset-upload 能力'));
          if (stale.isActive()) { stale.renderBanner(); return Promise.reject(stale.makeError()); }
          return file.arrayBuffer().then(function (bytes) {
            return call('upload', { rel: rel, name: file.name || '', bytes: bytes });
          });
        },
        // 取原始字节（给 JSON 这类非图片资产用）。不动缓存：调用方自己决定怎么存。
        read: function (rel, extra) {
          return call('read', { rel: String(rel), optional: !!(extra && extra.optional) });
        },
        readText: function (rel, extra) {
          return call('read', { rel: String(rel), optional: !!(extra && extra.optional) }).then(function (value) {
            return new TextDecoder('utf-8').decode(new Uint8Array(value.bytes));
          });
        },
        on: function (event, handler) {
          (listeners[event] = listeners[event] || []).push(handler);
          if (event === 'baseline' && sticky.baseline) {
            try { handler(sticky.baseline); } catch (error) { if (window.console) console.error('[review-bridge]', error); }
          }
          if (event === 'stale' && sticky.stale) {
            try { handler(sticky.stale); } catch (error) { if (window.console) console.error('[review-bridge]', error); }
          }
          return function () { listeners[event] = (listeners[event] || []).filter(function (f) { return f !== handler; }); };
        }
      }, theme, stale);
    });
  }

  /* ---------------- 没有插件：走本地服务器 ---------------- */

  function httpTransport(options) {
    var listeners = {};
    var assetCache = {};
    var capabilities = (options && options.capabilities) || [];
    var readOnlyRule = normalizeReadOnlyCommands(options && (options.readOnlyCommands || options.read_only_commands));
    var theme = createThemeSync(options);
    // 契约里页面的 `rel` 相对 `dir`，而**页面自己那一层不一定就是 dir**（第二家 video-craft
    // 的页面在 `<project>/review/` 下，dir 是项目根 → './' 会指向 /review/，与插件侧不一致）。
    // 所以宿主在注入桥的时候顺带注入真正的 base；没有就用页面自己那一层（页面就在 dir 根时两者相同）。
    var base = (typeof window.__REVIEW_BASE__ === 'string' && window.__REVIEW_BASE__ !== '')
      ? window.__REVIEW_BASE__
      : (options.base || './');
    var lastToken = null;

    var sticky = {};
    function emit(event, payload) {
      if (event === 'baseline') sticky.baseline = payload;
      if (event === 'stale') sticky.stale = payload;
      (listeners[event] || []).forEach(function (fn) {
        try { fn(payload); } catch (error) { if (window.console) console.error('[review-bridge]', error); }
      });
    }
    var stale = createStaleHostGuard(emit);

    var generation;
    function post(path, body, structured, extraHeaders, fetchOpts) {
      var headers = { 'content-type': 'application/json' };
      if (generation) headers['X-Review-Generation']=generation;
      if (extraHeaders) {
        Object.keys(extraHeaders).forEach(function (k) { headers[k] = extraHeaders[k]; });
      }
      var init = {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(body || {})
      };
      if (fetchOpts && fetchOpts.keepalive) init.keepalive = true;
      return fetch(base + '__review/' + path, init).then(function (response) {
        return response.json().then(function (value) {
          stale.observe(value);
          if (structured && value && (value.code === STALE_HOST_CODE || value.staleHost === true) && value.ok === false) {
            return value;
          }
          if (!response.ok || (!structured && value.ok === false)) {
            if (value && (value.code === STALE_HOST_CODE || value.staleHost === true)) throw stale.makeError();
            throw new Error(value.error || ('本地审阅服务器返回 ' + response.status));
          }
          return value;
        });
      });
    }

    // 没有插件就没有推送通道：轮询版本令牌，变了就告诉页面（页面自己决定要不要刷新）。
    // **第一次采样立刻做**：只建立基准，但它把"页面刚加载就改了文件"的窗口从 2 秒缩到毫秒 ——
    // 原来第一次采样要等 2 秒，那期间的变化永远不会被算成"变了"（实测踩到过，见 GOTCHAS 第 5 条）。
    function sample() {
      fetch(base + '__review/version', { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (value) {
          stale.observe(value);
          if (lastToken === null) { lastToken = value.token; emit('baseline', { token: value.token }); return; }
          if (value.token !== lastToken) { lastToken = value.token; emit('changed', { units: null }); }
        })
        .catch(function () { /* 服务器关了就算了，别刷错误 */ });
    }
    sample();
    window.setInterval(sample, 2000);

    // 无插件本地宿主随系统 prefers-color-scheme 自动同步 data-ds-dark-theme（除非页面显式关闭）
    var mql = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
    if (mql && !themeOptedOut(options)) {
      theme.set(mql.matches ? 'dark' : 'light');
      var onMediaChange = function (ev) {
        if (themeOptedOut(options)) return;
        emit('theme', { theme: theme.set(ev && ev.matches ? 'dark' : 'light') });
      };
      if (typeof mql.addEventListener === 'function') mql.addEventListener('change', onMediaChange);
      else if (typeof mql.addListener === 'function') mql.addListener(onMediaChange);
    }

    // 先问宿主支持什么能力，**再交出对象**。曾经不是这样：返回对象时取了当时的空数组，
    // 而后到的 fetch 重新绑定了变量（不是改数组内容），于是 review.capabilities 永远是 [] —— 
    // upload() 走闭包所以能用，属性却是空的（实测抓到过）。
    var capabilitiesReady = fetch(base + '__review/capabilities', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (value) {
        capabilities = value.capabilities || [];
        readOnlyRule = normalizeReadOnlyCommands(value.readOnlyCommands || value.read_only_commands) || readOnlyRule;
        stale.observe(value);
        if(value.originBound) return post('attach',{}).then(function(result){generation=result.generation;});
      })
      .catch(function () { /* 拿不到就当作不支持 */ });

    return capabilitiesReady.then(function () { return withThemeProperty({
      transport: 'http',
      originBound: Boolean(generation),
      bridgeVersion: VERSION,
      surface: null,
      capabilities: capabilities,
      // 没有插件时页面就是顶层文档，同源，资产直接走 HTTP（浏览器自己缓存）
      asset: function (rel, extra) {
        var url = base + String(rel);
        if (extra && extra.v) url += '?v=' + encodeURIComponent(String(extra.v));
        return Promise.resolve(url);
      },
      writeSnapshot: function (payload, opts) {
        if (stale.isActive()) { stale.renderBanner(); return Promise.reject(stale.makeError()); }
        if (capabilities.indexOf('writeSnapshot') < 0 || !opts || typeof opts.submissionId !== 'string' || !opts.submissionId.trim())
          return Promise.reject(new Error('宿主未启用独立快照或缺少批次号'));
        return post('write-snapshot', payload, false, { 'X-Review-Submission-Id': opts.submissionId.trim() });
      },
      write: function (payload, opts) {
        if (stale.isActive()) { stale.renderBanner(); return Promise.reject(stale.makeError()); }
        var sid = opts && typeof opts.submissionId === 'string' ? opts.submissionId.trim() : '';
        return post('write', payload, false, sid ? { 'X-Review-Submission-Id': sid } : null);
      },
      command: function (payload) {
        if (capabilities.indexOf('command') < 0) return Promise.resolve({ ok: false, code: 'command_not_enabled', error: 'Host has no command capability' });
        if (stale.isActive() && !isReadOnlyCommand(payload, readOnlyRule)) {
          stale.renderBanner();
          return Promise.resolve(stale.makeCommandReceipt());
        }
        return post('command', payload, true);
      },
      draft: function (payload, opts) {
        if (capabilities.indexOf('draft') < 0) return Promise.reject(new Error('这个宿主没有声明 draft 能力'));
        if (stale.isActive()) { stale.renderBanner(); return Promise.reject(stale.makeError()); }
        return post('draft', payload, false, null, opts && opts.keepalive ? { keepalive: true } : null);
      },
      draftRead: function () {
        if (capabilities.indexOf('draft') < 0) return Promise.reject(new Error('这个宿主没有声明 draft 能力'));
        return fetch(base + '__review/draft', { cache: 'no-store' })
          .then(function (response) { return response.ok ? response.json() : { draft: null }; })
          .catch(function () { return { draft: null }; });
      },
      retry: function (id) { return generation ? post('retry',{submissionId:id}) : Promise.resolve({state:'unknown'}); },
      receipt: function (id) { return generation ? post('receipt',{submissionId:id}) : Promise.resolve({state:'unknown'}); },
      wake: function (payload) {
        if (stale.isActive()) { stale.renderBanner(); return Promise.reject(stale.makeError()); }
        return post('wake', payload || {});
      },
      upload: function (file, rel) {
        if (capabilities.indexOf('asset-upload') < 0) return Promise.reject(new Error('这个宿主没有声明 asset-upload 能力'));
        if (stale.isActive()) { stale.renderBanner(); return Promise.reject(stale.makeError()); }
        return fetch(base + '__review/upload?rel=' + encodeURIComponent(rel), {
          method: 'POST',
          headers: generation ? { 'X-Review-Bridge': '1', 'X-Review-Generation': generation } : { 'X-Review-Bridge': '1' },
          body: file
        })
          .then(function (response) {
            return response.json().then(function (value) {
              stale.observe(value);
              if (!response.ok || value.ok === false) {
                if (value && (value.code === STALE_HOST_CODE || value.staleHost === true)) throw stale.makeError();
                throw new Error(value.error || ('上传失败 ' + response.status));
              }
              return value;
            });
          });
      },
      // 同源，直接取
      read: function (rel, extra) {
        return fetch(base + String(rel), { cache: 'no-store' }).then(function (r) {
          if (r.status === 404 && extra && extra.optional) return { bytes: new ArrayBuffer(0), missing: true };
          if (!r.ok) throw new Error('读取资产失败 HTTP ' + r.status);
          return r.arrayBuffer().then(function (bytes) { return { bytes: bytes }; });
        });
      },
      readText: function (rel, extra) {
        return fetch(base + String(rel), { cache: 'no-store' }).then(function (r) {
          if (r.status === 404 && extra && extra.optional) return '';
          if (!r.ok) throw new Error('读取资产失败 HTTP ' + r.status);
          return r.text();
        });
      },
      on: function (event, handler) {
        (listeners[event] = listeners[event] || []).push(handler);
        if (event === 'baseline' && sticky.baseline) {
          try { handler(sticky.baseline); } catch (error) { if (window.console) console.error('[review-bridge]', error); }
        }
        if (event === 'stale' && sticky.stale) {
          try { handler(sticky.stale); } catch (error) { if (window.console) console.error('[review-bridge]', error); }
        }
        return function () { listeners[event] = (listeners[event] || []).filter(function (f) { return f !== handler; }); };
      }
    }, theme, stale); });
  }

  if (typeof window === 'undefined') module.exports = { withDeliveryRecovery };
  else window.ReviewBridge = { connect: connect, VERSION: VERSION };
})();

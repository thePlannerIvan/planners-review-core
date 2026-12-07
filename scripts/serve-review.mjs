#!/usr/bin/env node
/**
 * 没有插件时的审阅宿主（review-surface/2.0.0）。
 *
 * 用法：node serve-review.mjs <review-surface.json> [--port 0] [--no-open] [--idle-hours 4] [--log <path>]
 *
 * 做四件事，与 DSH 插件那边**同构**：serve `dir`、写 feedback、收 wake、报版本令牌。
 * 区别只有一个：这里没有 Agent 可以唤醒 —— 人回对话说一声。所以 wake 落一行日志并打印提示。
 *
 * 页面完全不用改：它引用的 review-bridge.js 会自动发现"没有父窗口"，切到 fetch 通道。
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, closeSync, createReadStream, existsSync, fsyncSync,
  lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { commandEnabled, runBrowserCommand, shutdownWorkers } from './lib/review-command.mjs';
import { WAITER_STATE_NAME, readWaiterStatus } from './review-host.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const VALIDATOR = join(HERE, 'validate-surface.mjs');
const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const MAX_BODY_BYTES = 32 * 1024 * 1024;

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
};
const VALUE_FLAGS = new Set(['--port', '--idle-hours', '--log']);
const surfaceArg = argv.find((a, i) => !a.startsWith('--') && !/^\d+$/.test(a) && (i === 0 || !VALUE_FLAGS.has(argv[i - 1])));
if (!surfaceArg) {
  console.error('用法：node serve-review.mjs <review-surface.json> [--port 0] [--no-open] [--idle-hours 4] [--log <path>]');
  process.exit(2);
}
const logArg = flag('--log', null);
const LOG_PATH = logArg ? resolve(logArg) : null;

function formatDetail(detail) {
  if (detail === undefined || detail === null) return '';
  const raw = detail instanceof Error
    ? (detail.stack || detail.message || String(detail))
    : String(detail);
  return raw.replace(/\s*\r?\n\s*/g, ' | ').trim();
}

/** 按路径重新打开并追加纯文本诊断行（抗云盘替换日志文件 inode，且绝不输出单行合法 JSON）。 */
function appendDiag(event, detail) {
  const msg = formatDetail(detail);
  const line = `[${new Date().toISOString()}] [diag] ${event}${msg ? ': ' + msg : ''}\n`;
  try {
    if (LOG_PATH) appendFileSync(LOG_PATH, line, 'utf8');
    else process.stderr.write(line);
  } catch { /* 诊断落盘失败不拖垮主流程 */ }
}
const surfacePath = resolve(surfaceArg);
if (!existsSync(surfacePath)) { console.error(`找不到 surface：${surfacePath}`); process.exit(2); }

// 先校验：宿主不替坏 surface 兜底
const verdict = spawnSync(process.execPath, [VALIDATOR, surfacePath], { encoding: 'utf8' });
if (verdict.status !== 0) {
  console.error(verdict.stdout || verdict.stderr);
  console.error('surface 不合规，拒绝起服务。');
  process.exit(1);
}

const doc = JSON.parse(readFileSync(surfacePath, 'utf8'));
const surfaceDir = dirname(surfacePath);
const PROJECT_ROOT_LEXICAL = resolve(surfaceDir, doc.project_root);
const ROOT_LEXICAL = resolve(surfaceDir, doc.dir);
const PROJECT_ROOT = realpathSync(PROJECT_ROOT_LEXICAL);
const ROOT = realpathSync(ROOT_LEXICAL);
// 没有插件：命令后端按 host=local 走「落收件箱」，页面不会假装唤醒了模型。
const COMMAND_SURFACE = {
  data: doc, file: surfacePath, base: surfaceDir, host: 'local',
  projectRoot: PROJECT_ROOT, dir: ROOT,
};
const ENTRY = doc.entry;
// 与内容无关的批注层：`annotate: true` 时把公共件的 annotate.js 内联进页面。
// 不透明帧里取不到 /assets 下的脚本（和桥同一个原因），所以只能内联。
const ANNOTATE = doc.annotate === true;
const FEEDBACK = doc.feedback ? resolve(surfaceDir, doc.feedback) : null;
// 草稿：和 feedback 分开两个文件。feedback 是**决定**（人点了提交、模型要收件），
// draft 是**还没提交的草稿**（页面拿它做「刷新不丢」，模型不当它是收件）。
const DRAFT = doc.draft ? resolve(surfaceDir, doc.draft) : null;
const WAKE_LOG = FEEDBACK ? join(dirname(FEEDBACK), 'wake-log.jsonl') : join(surfaceDir, 'wake-log.jsonl');
const WAITER_FILE = join(dirname(WAKE_LOG), WAITER_STATE_NAME);
const idleMs = Number(flag('--idle-hours', 4)) * 60 * 60 * 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.aac': 'audio/aac',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
  // 剪接素材那一族：宿主原先没有这两个 → 会给 application/octet-stream，
  // <video> 拿它就放不出来。真项目现在都是 .mp4，所以这是**潜伏**的一条，一起收。
  '.mov': 'video/quicktime', '.m4v': 'video/x-m4v',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.csv': 'text/csv; charset=utf-8'
};

const statusForReason = (reason) => (reason === 'missing' ? 404 : 403);

function lexicalTarget(root, target) {
  if (typeof target !== 'string' || target === '' || target.includes('\0')) return null;
  const lexicalRoot = resolve(root);
  const candidate = isAbsolute(target) ? resolve(target) : resolve(lexicalRoot, target);
  if (candidate !== lexicalRoot && !candidate.startsWith(lexicalRoot + sep)) return null;
  return { lexicalRoot, candidate };
}

function realLanding(file) {
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing) {
    try { return realpathSync(file); } catch { return null; }
  }
  let dir = dirname(file);
  const tail = [basename(file)];
  for (;;) {
    try {
      return join(realpathSync(dir), ...tail);
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return null;
      tail.unshift(basename(dir));
      dir = parent;
    }
  }
}

function landingOf(root, target) {
  const lexical = lexicalTarget(root, target);
  if (lexical === null) return { ok: false, reason: 'escape' };
  let realRoot;
  try { realRoot = realpathSync(lexical.lexicalRoot); } catch { return { ok: false, reason: 'missing' }; }
  const existing = lstatSync(lexical.candidate, { throwIfNoEntry: false });
  const real = realLanding(lexical.candidate);
  if (real === null) return { ok: false, reason: existing?.isSymbolicLink() ? 'symlink' : 'missing' };
  if (real !== realRoot && !real.startsWith(realRoot + sep)) return { ok: false, reason: 'symlink' };
  return { ok: true, target: real };
}

function canWrite(root, target) {
  const lexical = lexicalTarget(root, target);
  if (lexical === null) return { ok: false, reason: 'escape' };
  const existing = lstatSync(lexical.candidate, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (existing?.isDirectory()) return { ok: false, reason: 'escape' };
  const landed = landingOf(root, target);
  if (!landed.ok) return landed;
  let realRoot;
  try { realRoot = realpathSync(lexical.lexicalRoot); } catch { return { ok: false, reason: 'missing' }; }
  if (landed.target === realRoot) return { ok: false, reason: 'escape' };
  return landed;
}

function admitWrite(root, target, subject) {
  const landed = canWrite(root, target);
  if (landed.ok) return landed;
  const why = landed.reason === 'symlink'
    ? `${subject} 经过符号链接落在围栏之外`
    : landed.reason === 'escape'
      ? `${subject} 越出围栏`
      : `${subject} 的落点不存在`;
  return { ok: false, status: statusForReason(landed.reason), error: `${why}，拒绝写入` };
}

function atomicWrite(filePath, data) {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true });
  const mode = existsSync(filePath) ? (statSync(filePath).mode & 0o777) : 0o644;
  const temp = join(directory, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx', mode);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, filePath);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* ignore cleanup error */ }
    throw error;
  }
}

/** 把一段完整标签放进页面：三种写法都容忍，缺注入点就补到 </body> 前。 */
function injectBlock(html, marker, block) {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const srcElement = new RegExp('<script\\b[^>]*\\bsrc\\s*=\\s*["\']' + escaped + '["\'][^>]*>\\s*<\\/script>', 'i');
  const inlineElement = new RegExp('<script\\b[^>]*>\\s*' + escaped + '\\s*<\\/script>', 'i');
  if (srcElement.test(html)) return html.replace(srcElement, block);
  if (inlineElement.test(html)) return html.replace(inlineElement, block);
  if (html.includes(marker)) return html.replaceAll(marker, block);
  const at = html.search(/<\/body\s*>/i);
  return at >= 0 ? html.slice(0, at) + block + '\n' + html.slice(at) : html + '\n' + block;
}

function resolveInRoot(urlPath) {
  const clean = decodeURIComponent(urlPath.split('?')[0]);
  const target = resolve(normalize(join(ROOT, clean)));
  if (target !== ROOT && !target.startsWith(ROOT + sep)) return null;      // 路径穿越
  if (!existsSync(target)) return null;
  let real;
  try { real = realpathSync(target); } catch { return null; }              // 符号链接
  if (real !== ROOT && !real.startsWith(ROOT + sep)) return null;
  return real;
}

// watch（相对 surface 文件）：有声明就**只盯那几个文件**，与插件侧同义；没声明才按整棵树摘要。
/** 宿主**真的**能做什么。广告出去就等于承诺 —— 页面会照着它摆控件。 */
const HOST_CAPABILITIES = ['asset-upload', 'draft', ...(commandEnabled(doc) ? ['command'] : [])];
/** surface 声明它**要**什么（可省，默认什么都不要）。 */
const DECLARED_CAPABILITIES = Array.isArray(doc.capabilities) ? doc.capabilities : [];
const EFFECTIVE_CAPABILITIES = HOST_CAPABILITIES.filter((c) => DECLARED_CAPABILITIES.includes(c));

const WATCH = (Array.isArray(doc.watch) ? doc.watch : []).map((rel) => resolve(surfaceDir, rel));

function versionToken() {
  const hash = createHash('sha256');
  // 宿主自己写的文件（反馈、草稿、接入日志）不能算进"产物变了"：否则每次自动保存草稿
  // 都会让页面收到一次"变了"，页面上就会弹"产物已更新" —— 自己踩自己的脚。
  const ownFiles = new Set();
  for (const candidate of [FEEDBACK, DRAFT, WAKE_LOG, WAITER_FILE]) {
    if (!candidate) continue;
    ownFiles.add(candidate);
    const landed = landingOf(PROJECT_ROOT_LEXICAL, candidate);
    if (landed.ok) ownFiles.add(landed.target);
  }
  if (WATCH.length) {
    for (const abs of WATCH) {
      try { const st = statSync(abs); hash.update(`${abs}:${st.size}:${st.mtimeMs}\n`); }
      catch { hash.update(`${abs}:absent\n`); }
    }
    return hash.digest('hex');
  }
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = join(dir, name.name);
      if (name.isDirectory()) walk(abs);
      else if (name.isFile()) {
        if (ownFiles.has(abs)) continue;
        if (name.name.startsWith(`.${WAITER_STATE_NAME}.`) && name.name.endsWith('.tmp')) continue;
        const st = statSync(abs);
        hash.update(`${abs.slice(ROOT.length)}:${st.size}:${st.mtimeMs}\n`);
      }
    }
  };
  walk(ROOT);
  return hash.digest('hex');
}

const readRawLimited = (req, limit) => new Promise((done, fail) => {
  const declared = Number(req.headers['content-length'] ?? '');
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    done({ tooLarge: true, bytes: declared });
    return;
  }
  const chunks = [];
  let size = 0;
  let settled = false;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (settled) {
      if (size > limit * 4) req.destroy();
      return;
    }
    if (size > limit) {
      settled = true;
      chunks.length = 0;
      done({ tooLarge: true, bytes: size });
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (!settled) { settled = true; done({ tooLarge: false, bytes: Buffer.concat(chunks) }); }
  });
  req.on('error', (err) => {
    if (!settled) { settled = true; fail(err); }
  });
});

const readBody = async (req) => {
  const result = await readRawLimited(req, MAX_BODY_BYTES);
  if (result.tooLarge) throw new Error('body 过大');
  return result.bytes.toString('utf8');
};

const json = (res, code, value) => {
  if (res.headersSent || res.destroyed) return;
  const body = JSON.stringify(value);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
};

const EXPECTED_ABORT_CODES = new Set(['EPIPE', 'ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE']);

function send416(res, type, size) {
  res.writeHead(416, {
    'content-type': type,
    'content-range': `bytes */${size}`,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
  });
  res.end();
}

function sendStreamOrRequestError(res, error, tag, context = '') {
  if (EXPECTED_ABORT_CODES.has(error?.code)) {
    if (!res.destroyed) res.destroy();
    return;
  }
  const detail = context ? `${context} -> ${formatDetail(error)}` : formatDetail(error);
  appendDiag(tag, detail);
  if (!res.headersSent && !res.destroyed) {
    json(res, 500, { ok: false, error: error?.message || 'Internal server error' });
  } else if (!res.destroyed) {
    res.destroy();
  }
}

/**
 * 流式发送非 HTML 静态与媒体资源：
 * 直接处理 HEAD 与 0 字节响应；其余先等 `'open'` 拿到文件描述符再写响应头
 * （首字节前读盘失败可干净回 500），客户端提前断开或响应出错时立即销毁文件流，
 * 避免句柄泄漏与整文件入内存。
 */
function streamFile(req, res, target, statusCode, headers, streamOpts = null) {
  if (req.method === 'HEAD' || headers['content-length'] === 0) {
    res.writeHead(statusCode, headers);
    res.end();
    return;
  }
  const stream = streamOpts ? createReadStream(target, streamOpts) : createReadStream(target);
  let opened = false;
  const destroyStream = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.once('close', destroyStream);
  res.once('error', (err) => {
    if (!EXPECTED_ABORT_CODES.has(err?.code)) {
      appendDiag('res_error', `${req.method} ${req.url} -> ${formatDetail(err)}`);
    }
    destroyStream();
  });
  stream.once('open', () => {
    opened = true;
    if (res.destroyed || res.writableEnded) {
      destroyStream();
      return;
    }
    res.writeHead(statusCode, headers);
    stream.pipe(res);
  });
  stream.on('error', (err) => {
    destroyStream();
    if (opened && !res.destroyed) {
      appendDiag('stream_error', `${req.method} ${req.url} -> ${formatDetail(err)}`);
      res.destroy();
      return;
    }
    sendStreamOrRequestError(res, err, 'stream_error', `${req.method} ${req.url}`);
  });
}

let lastTouch = Date.now();
const server = createServer(async (req, res) => {
  try {
    lastTouch = Date.now();
    const url = req.url || '/';

    if (url.startsWith('/__review/')) {
      if (url.split('?')[0] === '/__review/command') {
        if (req.method !== 'POST') return json(res, 405, { ok: false, code: 'command_method', error: 'Use POST for commands' });
        const allowedOrigin = `http://127.0.0.1:${server.address().port}`;
        if (req.headers.host !== `127.0.0.1:${server.address().port}`
            || (req.headers.origin !== undefined && req.headers.origin !== allowedOrigin)
            || req.headers['sec-fetch-site'] === 'cross-site') {
          return json(res, 403, { ok: false, code: 'command_origin', error: 'Cross-origin commands are not allowed' });
        }
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
          return json(res, 415, { ok: false, code: 'command_content_type', error: 'Command requires application/json' });
        }
        try {
          return json(res, 200, await runBrowserCommand(COMMAND_SURFACE, JSON.parse(await readBody(req))));
        } catch (error) { return json(res, 400, { ok: false, code: 'command_request', error: error.message }); }
      }
      if (url.startsWith('/__review/version')) return json(res, 200, { token: versionToken() });
      if (url.startsWith('/__review/shutdown')) {
        json(res, 200, { ok: true });
        return setTimeout(() => shutdownWithReason('shutdown', 'requested via /__review/shutdown', 0), 20);
      }
      if (url.startsWith('/__review/write') && req.method === 'POST') {
        if (FEEDBACK === null) return json(res, 409, { ok: false, error: '这个面没有 feedback 文件（surface 里没写 feedback）' });
        const admitted = admitWrite(PROJECT_ROOT_LEXICAL, FEEDBACK, 'feedback');
        if (!admitted.ok) return json(res, admitted.status, { ok: false, error: admitted.error });
        try {
          const rawBody = await readBody(req);
          const payload = JSON.parse(rawBody);
          mkdirSync(dirname(admitted.target), { recursive: true });
          // 接入日志（append-only）：只记宿主自身投递回执与载荷字节，不窥探或复写上层业务字段。
          try {
            const logTarget = join(dirname(admitted.target), 'wake-log.jsonl');
            const logAdmitted = canWrite(PROJECT_ROOT, logTarget);
            if (logAdmitted.ok) {
              const submissionId = typeof payload?.submission_id === 'string' && payload.submission_id
                ? payload.submission_id
                : null;
              appendFileSync(logAdmitted.target, JSON.stringify({
                at: new Date().toISOString(),
                kind: 'write',
                id: randomUUID(),
                submission_id: submissionId,
                bytes: Buffer.byteLength(rawBody, 'utf8'),
              }) + '\n', 'utf8');
            }
          } catch { /* 兜底，不是主路径 */ }
          atomicWrite(admitted.target, JSON.stringify(payload, null, 2) + '\n');
          console.log(`反馈已写入 ${admitted.target}`);
          return json(res, 200, { ok: true, path: admitted.target, persisted: true });
        } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
      }
      if (url.split('?')[0] === '/__review/draft' && req.method === 'GET') {
        // 读回草稿：刷新 / 重开之后，未提交的批注还在。读不到就是 null，不是错误。
        if (DRAFT === null) return json(res, 200, { draft: null, note: '这个面没有声明 draft' });
        const landed = landingOf(PROJECT_ROOT_LEXICAL, DRAFT);
        if (!landed.ok) {
          return json(res, statusForReason(landed.reason), { draft: null, error: 'draft 越出 project_root 或经过越界符号链接，拒绝读取' });
        }
        try {
          return json(res, 200, { draft: JSON.parse(readFileSync(landed.target, 'utf8')) });
        } catch {
          return json(res, 200, { draft: null });
        }
      }
      if (url.startsWith('/__review/draft') && req.method === 'POST') {
        if (DRAFT === null) return json(res, 409, { ok: false, error: '这个面没有 draft 文件（surface 里没写 draft）' });
        const admitted = admitWrite(PROJECT_ROOT_LEXICAL, DRAFT, 'draft');
        if (!admitted.ok) return json(res, admitted.status, { ok: false, error: admitted.error });
        if (FEEDBACK !== null) {
          const fbLanding = landingOf(PROJECT_ROOT_LEXICAL, FEEDBACK);
          if (DRAFT === FEEDBACK || (fbLanding.ok && admitted.target === fbLanding.target)) {
            return json(res, 409, { ok: false, error: 'draft 和 feedback 是同一个文件：草稿会顶掉决定' });
          }
        }
        try {
          const payload = JSON.parse(await readBody(req));
          atomicWrite(admitted.target, JSON.stringify(payload, null, 2) + '\n');
          return json(res, 200, { ok: true, path: admitted.target });
        } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
      }
      if (url.startsWith('/__review/capabilities')) {
        // `capabilities` 的含义是「**这个面现在真正能用的**」= 宿主支持 ∩ surface 声明。
        return json(res, 200, {
          capabilities: EFFECTIVE_CAPABILITIES,
          waiter_online: readWaiterStatus(surfacePath).online,
        });
      }
      if (url.startsWith('/__review/bridge.js')) {
        const bridge = readFileSync(join(HERE, '..', 'assets', 'review-bridge.js'));
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'content-length': bridge.length, 'cache-control': 'no-store' });
        return res.end(bridge);
      }
      if (url.startsWith('/__review/upload') && req.method === 'POST') {
        if (!EFFECTIVE_CAPABILITIES.includes('asset-upload')) {
          return json(res, 403, { ok: false, error: '这个 surface 没有声明 asset-upload 能力，拒绝上传' });
        }
        const rel = new URL(url, 'http://127.0.0.1').searchParams.get('rel') || '';
        if (!rel) return json(res, 400, { ok: false, error: '缺少 rel' });
        if (isAbsolute(rel)) return json(res, 403, { ok: false, error: '上传目标落在 dir 之外' });
        const admitted = admitWrite(ROOT_LEXICAL, rel, '上传目标');
        if (!admitted.ok) return json(res, admitted.status, { ok: false, error: admitted.error });
        if (!admitted.target.startsWith(PROJECT_ROOT + sep)) {
          return json(res, 403, { ok: false, error: '上传目标落在 project_root 之外，拒绝写入' });
        }
        try {
          const read = await readRawLimited(req, MAX_UPLOAD_BYTES);
          if (read.tooLarge) {
            return json(res, 413, {
              ok: false,
              error: `上传超过上限：${read.bytes} 字节 > ${MAX_UPLOAD_BYTES} 字节（16 MiB）`,
              limit: MAX_UPLOAD_BYTES,
              bytes: read.bytes,
            });
          }
          const bytes = read.bytes;
          if (bytes.length === 0) return json(res, 400, { ok: false, error: '上传内容为空' });
          atomicWrite(admitted.target, bytes);
          return json(res, 200, {
            ok: true,
            path: admitted.target,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            bytes: bytes.length,
          });
        } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
      }
      if (url.startsWith('/__review/wake') && req.method === 'POST') {
        const wakeAdmitted = admitWrite(PROJECT_ROOT_LEXICAL, WAKE_LOG, 'wake-log');
        if (!wakeAdmitted.ok) return json(res, wakeAdmitted.status, { ok: false, error: wakeAdmitted.error });
        try {
          const payload = JSON.parse((await readBody(req)) || '{}');
          // 页面可以用整句覆盖（例如"整套提交"要说的不是"只重出这一页"）
          const template = payload.text ? String(payload.text) : String(doc.wake.text);
          const text = template.replace('{unit}', String(payload.unit ?? ''));
          mkdirSync(dirname(wakeAdmitted.target), { recursive: true });
          appendFileSync(wakeAdmitted.target, JSON.stringify({ at: new Date().toISOString(), kind: 'wake', unit: payload.unit ?? null, text }) + '\n', 'utf8');
          const waiterStatus = readWaiterStatus(surfacePath);
          if (waiterStatus.online) {
            console.log(`\n>>> 这一页定了（${payload.unit ?? '未指名'}）：${text}\n>>> 已通知在线监听的对话（wait）。\n`);
            return json(res, 200, { ok: true, woke: true, via: 'waiter', log: wakeAdmitted.target });
          }
          console.log(`\n>>> 这一页定了（${payload.unit ?? '未指名'}）：${text}\n>>> 当前没有在线监听的对话，请回到对话说一声「已完成」。\n`);
          return json(res, 200, { ok: true, woke: false, via: 'none', note: '反馈已落盘；当前没有在线监听的对话，回到对话说一声即可', log: wakeAdmitted.target });
        } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
      }
      return json(res, 404, { ok: false, error: 'unknown review endpoint' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false, error: 'method not allowed' });
    const target = resolveInRoot(req.url === '/' ? `/${ENTRY}` : url);
    if (target === null) { res.writeHead(404); res.end('not found'); return; }
    let st;
    try {
      st = statSync(target);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      throw err;
    }
    if (!st.isFile()) { res.writeHead(404); res.end('not found'); return; }

    const type = MIME[extname(target).toLowerCase()] ?? 'application/octet-stream';
    if (type.startsWith('text/html')) {
      // 桥由宿主注入：页面里那个注入点在这一步被换掉
      // 注入了桥的 HTML 不认 Range：字节偏移对应的是磁盘上那一份，切一半会把注入点切坏。
      const block = '<script>window.__REVIEW_BASE__="/"</script>\n<script src="/__review/bridge.js"></script>';
      let html = injectBlock(readFileSync(target, 'utf8'), '{{REVIEW_BRIDGE}}', block);
      if (ANNOTATE) {
        const annotateSource = readFileSync(join(HERE, '..', 'assets', 'annotate', 'annotate.js'), 'utf8')
          .replaceAll('</script', '<\\/script');
        html = injectBlock(html, '{{REVIEW_ANNOTATE}}', '<script>\n' + annotateSource + '\n</script>');
      }
      const bytes = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'content-type': type,
        'content-length': bytes.length,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : bytes);
      return;
    }

    const size = st.size;
    const rangeHeader = String(req.headers.range ?? '').trim();
    if (size === 0) {
      if (rangeHeader) {
        send416(res, type, 0);
        return;
      }
      streamFile(req, res, target, 200, {
        'content-type': type,
        'content-length': 0,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      });
      return;
    }

    const single = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    if (single && (single[1] !== '' || single[2] !== '')) {
      // 单区间。多区间（`bytes=0-9,20-29` → multipart/byteranges）故意不支持：
      // <video> seek 只用单区间，而 multipart 写错会静默截断。
      let start;
      let end;
      if (single[1] === '' && single[2] !== '') {
        const suffix = Number(single[2]);
        if (!Number.isFinite(suffix) || suffix <= 0) {
          start = size;
          end = -1;
        } else {
          start = Math.max(0, size - suffix);               // `bytes=-N` → 最后 N 字节
          end = size - 1;
        }
      } else {
        start = Number(single[1]);
        end = single[2] === '' ? size - 1 : Number(single[2]);
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || start > end) {
        // 不可满足：必须回 416 + `bytes */<total>`，浏览器据此知道真实长度并放弃
        send416(res, type, size);
        return;
      }
      const last = Math.min(end, size - 1);
      streamFile(req, res, target, 206, {
        'content-type': type,
        'content-length': last - start + 1,
        'content-range': `bytes ${start}-${last}/${size}`,
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      }, { start, end: last });
      return;
    }

    streamFile(req, res, target, 200, {
      'content-type': type,
      'content-length': size,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    });
  } catch (error) {
    if (error instanceof URIError) {
      json(res, 400, { ok: false, error: 'Malformed URI' });
      return;
    }
    sendStreamOrRequestError(res, error, 'req_error', `${req.method} ${req.url}`);
  }
});

let shuttingDown = false;
function shutdownWithReason(event, detail, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  appendDiag(event, detail);
  const closeServer = new Promise((done) => server.close(done));
  server.closeAllConnections?.();
  const force = setTimeout(() => process.exit(exitCode), 1000);
  force.unref?.();
  Promise.allSettled([closeServer, shutdownWorkers({ graceMs: 300 })]).then(() => {
    process.exit(exitCode);
  });
}

server.on('close', () => {
  void shutdownWorkers({ graceMs: 300 });
});

const idleTimer = setInterval(() => {
  if (Date.now() - lastTouch > idleMs) {
    console.log(`空闲超过 ${idleMs / 3600000} 小时，关闭审阅服务。`);
    shutdownWithReason('idle_timeout', `idle > ${idleMs}ms`);
  }
}, 60000);
idleTimer.unref?.();

const portArg = Number(flag('--port', 0));
server.listen(portArg, '127.0.0.1', () => {
  const actual = server.address().port;
  const url = `http://127.0.0.1:${actual}/${ENTRY}`;
  let opened = false;
  if (!argv.includes('--no-open')) {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    opened = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' }).unref() !== null;
  }
  console.log(JSON.stringify({
    valid: true, status: 'waiting_for_human', opened, url,
    surface: doc.id, feedback_path: FEEDBACK, wake_log: WAKE_LOG,
    next_action_zh: '可后台挂载 review-host.mjs wait 自动唤醒；若未监听，审完回到对话说一声即可。'
  }, null, 2));
});

process.on('unhandledRejection', (reason) => {
  appendDiag('unhandledRejection', reason);
});
process.on('uncaughtException', (error) => {
  appendDiag('uncaughtException', error);
  shutdownWorkers({ graceMs: 200 }).finally(() => process.exit(1));
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => shutdownWithReason('signal', signal));
}

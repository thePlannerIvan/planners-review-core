#!/usr/bin/env node
/**
 * 没有插件时的审阅宿主（review-surface/2.0.0）。
 *
 * 用法：node serve-review.mjs <review-surface.json> [--port 0] [--no-open] [--idle-hours 4] [--log <path>]
 *
 * 做四件事，与 DSH 插件那边**同构**：serve `dir`、写 feedback、收 wake、报版本令牌。
 * 绑定原对话后由宿主投递。无绑定时仅保存或交给显式等待者。
 *
 * 页面完全不用改：它引用的 review-bridge.js 会自动发现"没有父窗口"，切到 fetch 通道。
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, createReadStream, existsSync, mkdirSync,
  readFileSync, realpathSync, statSync,
} from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkCommandBuildFingerprint,
  commandEnabled,
  resolveReadOnlyCommands,
  runBrowserCommand,
  shutdownWorkers,
} from './lib/review-command.mjs';
import {
  MIME,
  STALE_HOST_CODE,
  admitWriteSync as admitWrite,
  atomicWriteSync as atomicWrite,
  canReadSync as canRead,
  canWriteSync as canWrite,
  inside,
  landingOf as landingOfAsync,
  landingOfSync as landingOf,
  pathsCollideSync as pathsCollide,
  readRawLimited,
  staleHostFailure,
  statusForReason,
} from './lib/review-seam-core.mjs';
import {
  HOST_LOG_NAME,
  HOST_STATE_NAME,
  WAITER_STATE_NAME,
  WAKE_LOG_NAME,
  launchBrowser,
  readWaiterStatus,
  withWaiterLockSync,
  renderLocalHtmlBytes,
} from './review-host.mjs';
import { validateSurfaceFile } from './validate-surface.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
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

// 先校验（同进程直接调用，省去额外 Node 冷启）：宿主不替坏 surface 兜底
const verdict = validateSurfaceFile(surfacePath);
if (!verdict.valid) {
  console.error(JSON.stringify(verdict, null, 2));
  console.error('surface 不合规，拒绝起服务。');
  process.exit(1);
}

const doc = JSON.parse(readFileSync(surfacePath, 'utf8'));
const surfaceDir = dirname(surfacePath);
import {createFeedback} from './lib/feedback.mjs';
import {desktopOrigin,desktopDelivery} from './lib/desktop.mjs';
const origin = process.env.PLANNERS_REVIEW_BIND==='1' ? desktopOrigin() : null;
const deliver = origin && desktopDelivery(origin);
const feedback = origin && createFeedback({origin,surface:surfacePath,deliver});
let generation;

const PROJECT_ROOT_LEXICAL = resolve(surfaceDir, doc.project_root);
const ROOT_LEXICAL = resolve(surfaceDir, doc.dir);
const PROJECT_ROOT = realpathSync(PROJECT_ROOT_LEXICAL);
const ROOT = realpathSync(ROOT_LEXICAL);
// 没有插件：命令后端按 host=local 走「落收件箱」，页面不会假装唤醒了模型。
const COMMAND_SURFACE = {
  data: doc, file: surfacePath, base: surfaceDir, origin, host: 'local',
  projectRoot: PROJECT_ROOT, dir: ROOT,
};
const ENTRY = doc.entry;
const FEEDBACK = doc.feedback ? resolve(surfaceDir, doc.feedback) : null;
// 草稿：和 feedback 分开两个文件。feedback 是**决定**（人点了提交、模型要收件），
// draft 是**还没提交的草稿**（页面拿它做「刷新不丢」，模型不当它是收件）。
const DRAFT = doc.draft ? resolve(surfaceDir, doc.draft) : null;
const WAKE_LOG = FEEDBACK ? join(dirname(FEEDBACK), WAKE_LOG_NAME) : join(surfaceDir, WAKE_LOG_NAME);
const WAITER_FILE = join(dirname(WAKE_LOG), WAITER_STATE_NAME);
function matchingWaiter() {
  const {online,lease}=readWaiterStatus(surfacePath,{waiterFile:WAITER_FILE});
  if(!online || !lease.waiter_id) return null;
  if(!feedback && lease.binding) return null;
  if(feedback && (lease.binding!==feedback.binding || lease.session_id!==origin.thread)) return null;
  return lease.waiter_id;
}

function dispatchBox(unit=null) {
  if(deliver) return {box:feedback,via:origin.host};
  const waiter=matchingWaiter();
  if(!waiter) return {box:feedback,via:'none'};
  const box=createFeedback({origin,surface:surfacePath,deliver:async ({submissionId})=>{
    const target=admitWrite(PROJECT_ROOT_LEXICAL,WAKE_LOG,'wake-log');
    if(!target.ok) return {state:'undelivered'};
    const offered=withWaiterLockSync(WAITER_FILE,()=>{
      if(matchingWaiter()!==waiter || !feedback.offer(waiter,submissionId,unit)) return false;
      // Only signal the watcher. No request contents or private paths in the shared log.
      appendFileSync(target.target,JSON.stringify({kind:'waiter-ready',waiter_id:waiter})+'\n');
      return true;
    });
    if(!offered) return {state:'undelivered'};
    for(let i=0;i<40;i++){
      const receipt=feedback.receipt(submissionId);
      if(receipt.via==='waiter') return receipt;
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    return {state:'accepted-unverified'};
  }});
  return {box,via:'waiter'};
}

const SURFACE_DIR_REAL = realpathSync(surfaceDir);
const HOST_STATE_FILE = join(surfaceDir, HOST_STATE_NAME);
const HOST_LOG_FILE = join(surfaceDir, HOST_LOG_NAME);
const BRIDGE_ASSET_PATH = join(HERE, '..', 'assets', 'review-bridge.js');
const idleMs = Number(flag('--idle-hours', 4)) * 60 * 60 * 1000;

const assetCache = new Map();
function readCachedAsset(filePath, transform = null) {
  const st = statSync(filePath);
  const prev = assetCache.get(filePath);
  if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
    return prev.value;
  }
  const value = transform ? transform(readFileSync(filePath, 'utf8')) : readFileSync(filePath);
  assetCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value });
  return value;
}

const OWN_FILES = new Set();
for (const candidate of [
  FEEDBACK,
  DRAFT,
  WAKE_LOG,
  WAITER_FILE,
  HOST_STATE_FILE,
  HOST_LOG_FILE,
  join(surfaceDir, WAKE_LOG_NAME),
  join(surfaceDir, WAITER_STATE_NAME),
  LOG_PATH,
]) {
  if (!candidate) continue;
  OWN_FILES.add(candidate);
  const landed = landingOf(PROJECT_ROOT_LEXICAL, candidate);
  if (landed.ok) OWN_FILES.add(landed.target);
}
const warnedWatchEscapes = new Set();

function isOwnStateArtifactName(name) {
  if (name === WAITER_STATE_NAME || name === HOST_STATE_NAME || name === HOST_LOG_NAME || name === WAKE_LOG_NAME) return true;
  if (name.startsWith(`.${WAITER_STATE_NAME}.`)) return true;
  if (name.startsWith(`.${HOST_STATE_NAME}.`) && name.endsWith('.tmp')) return true;
  return false;
}

function resolveInRoot(urlPath) {
  const clean = decodeURIComponent(urlPath.split('?')[0]);
  if (!clean.startsWith('/')) return null;
  const read = canRead(ROOT, clean.slice(1));
  return read.ok ? read.real : null;
}

// watch（相对 surface 文件）：有声明就**只盯那几个文件**，与插件侧同义；没声明才按整棵树摘要。
/** 宿主**真的**能做什么。广告出去就等于承诺 —— 页面会照着它摆控件。 */
const HOST_CAPABILITIES = ['asset-upload', 'draft', 'writeSnapshot', ...(commandEnabled(doc) ? ['command'] : [])];
/** surface 声明它**要**什么（可省，默认什么都不要）。 */
const DECLARED_CAPABILITIES = Array.isArray(doc.capabilities) ? doc.capabilities : [];
const EFFECTIVE_CAPABILITIES = HOST_CAPABILITIES.filter((c) => DECLARED_CAPABILITIES.includes(c));
const hostBuildStatus = () => checkCommandBuildFingerprint(doc);
// Pin active core & discovered command-backend build fingerprints at host startup.
hostBuildStatus();

const WATCH = (Array.isArray(doc.watch) ? doc.watch : []).map((rel) => resolve(surfaceDir, rel));

async function computeVersionToken() {
  const hash = createHash('sha256');
  if (WATCH.length) {
    for (const abs of WATCH) {
      const landed = await landingOfAsync(ROOT_LEXICAL, abs);
      if (!landed.ok || !inside(PROJECT_ROOT, landed.target)) {
        if (!warnedWatchEscapes.has(abs)) {
          warnedWatchEscapes.add(abs);
          appendDiag('watch_escape', `${abs} (${landed.ok ? 'outside_project_root' : landed.reason})`);
        }
        hash.update(`${abs}:blocked\n`);
        continue;
      }
      try {
        const st = await stat(landed.target);
        hash.update(`${landed.target}:${st.size}:${st.mtimeMs}\n`);
      } catch {
        hash.update(`${landed.target}:absent\n`);
      }
    }
    return hash.digest('hex');
  }
  const walk = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (OWN_FILES.has(abs)) continue;
      if (entry.name.startsWith(`.${WAITER_STATE_NAME}.`)) continue;
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile()) {
        if (isOwnStateArtifactName(entry.name) && dirname(abs) === SURFACE_DIR_REAL) continue;
        try {
          const st = await stat(abs);
          hash.update(`${abs.slice(ROOT.length)}:${st.size}:${st.mtimeMs}\n`);
        } catch { /* transient file disappeared during walk */ }
      }
    }
  };
  await walk(ROOT);
  return hash.digest('hex');
}

let versionScanInFlight = null;
function versionToken() {
  if (!versionScanInFlight) {
    versionScanInFlight = computeVersionToken().finally(() => {
      versionScanInFlight = null;
    });
  }
  return versionScanInFlight;
}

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

const CORS_SAFELISTED_TYPES = new Set([
  'text/plain',
  'application/x-www-form-urlencoded',
  'multipart/form-data',
]);

function baseContentType(raw) {
  if (typeof raw !== 'string') return '';
  return raw.split(';')[0].trim().toLowerCase();
}

/**
 * Unified CSRF & non-simple request fence shared by all 6 mutating local-host routes:
 * `/__review/write`, `/__review/draft` (POST), `/__review/wake`, `/__review/upload`,
 * `/__review/command`, `/__review/shutdown`.
 *
 * Returns `true` when admitted; otherwise sends 405 / 403 / 415 and returns `false`.
 */
function guardLocalMutation(req, res, mode) {
  if (req.method !== 'POST') {
    json(res, 405, { ok: false, code: 'method_not_allowed', error: 'Mutating review endpoints require POST' });
    return false;
  }
  const boundPort = server.address()?.port;
  const expectedHost = `127.0.0.1:${boundPort}`;
  const allowedOrigin = `http://${expectedHost}`;
  if (req.headers.host !== expectedHost) {
    json(res, 403, { ok: false, code: 'csrf_host', error: 'Invalid Host header for local review host' });
    return false;
  }
  if (req.headers.origin !== undefined && req.headers.origin !== allowedOrigin) {
    json(res, 403, { ok: false, code: 'csrf_origin', error: 'Cross-origin requests are not allowed' });
    return false;
  }
  if (req.headers['sec-fetch-site'] !== undefined) {
    const sfs = String(req.headers['sec-fetch-site']).trim().toLowerCase();
    if (sfs !== 'same-origin' && sfs !== 'none') {
      json(res, 403, { ok: false, code: 'csrf_fetch_site', error: 'Cross-site or cross-port browser requests are not allowed' });
      return false;
    }
  }
  const hasBridgeHeader = req.headers['x-review-bridge'] === '1';
  const isJsonContentType = /^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '');
  if (mode === 'json') {
    if (!isJsonContentType) {
      json(res, 415, { ok: false, code: 'unsupported_media_type', error: 'Endpoint requires Content-Type: application/json' });
      return false;
    }
  } else if (mode === 'upload') {
    if (!hasBridgeHeader) {
      json(res, 403, { ok: false, code: 'csrf_bridge_header', error: 'Upload requires X-Review-Bridge: 1 header' });
      return false;
    }
  } else if (mode === 'shutdown') {
    const mediaType = baseContentType(req.headers['content-type']);
    if (req.headers.origin !== undefined && !hasBridgeHeader && !isJsonContentType) {
      json(res, 415, { ok: false, code: 'unsupported_media_type', error: 'Browser shutdown POST requires X-Review-Bridge: 1 or Content-Type: application/json' });
      return false;
    }
    if (CORS_SAFELISTED_TYPES.has(mediaType) && !hasBridgeHeader) {
      json(res, 415, { ok: false, code: 'unsupported_media_type', error: 'Simple CORS-safelisted POST requires X-Review-Bridge: 1' });
      return false;
    }
  }
  return true;
}

let lastTouch = Date.now();
const server = createServer(async (req, res) => {
  try {
    lastTouch = Date.now();
    const url = req.url || '/';

    if (url.startsWith('/__review/')) {
      const pathname = url.split('?')[0];
      if (feedback && pathname === '/__review/attach') {
        if (!guardLocalMutation(req,res,'json')) return;
        generation=randomUUID();
        return json(res,200,{generation});
      }
      if (feedback && req.method==='POST' && pathname!=='/__review/shutdown'
          && (!generation || req.headers['x-review-generation']!==generation)) {
        return json(res,409,{ok:false,error:'该工作台已重新打开，请使用最新标签'});
      }
      if (feedback && ['/__review/receipt','/__review/retry'].includes(pathname)) {
        if (!guardLocalMutation(req,res,'json')) return;
        const {submissionId}=JSON.parse(await readBody(req));
        if (pathname==='/__review/retry') {
          const build=hostBuildStatus();
          if(build.staleHost) return json(res,409,staleHostFailure(build));
          return json(res,200,await dispatchBox().box.retry(submissionId));
        }
        return json(res,200,feedback.receipt(submissionId));
      }
      if (pathname === '/__review/command') {
        if (!guardLocalMutation(req, res, 'json')) return;
        try {
          const receipt = await runBrowserCommand(COMMAND_SURFACE, JSON.parse(await readBody(req)));
          return json(res, receipt?.code === STALE_HOST_CODE ? 409 : 200, receipt);
        } catch (error) { return json(res, 400, { ok: false, code: 'command_request', error: error.message }); }
      }
      if (pathname === '/__review/version') {
        const build = hostBuildStatus();
        return json(res, 200, {
          token: await versionToken(),
          staleHost: build.staleHost,
          ...(build.staleHost
            ? {
              staleReason: build.staleReason,
              loadedBuildHash: build.loadedBuildHash,
              diskBuildHash: build.diskBuildHash,
            }
            : {}),
        });
      }
      if (pathname === '/__review/shutdown') {
        if (!guardLocalMutation(req, res, 'shutdown')) return;
        json(res, 200, { ok: true });
        return setTimeout(() => shutdownWithReason('shutdown', 'requested via /__review/shutdown', 0), 20);
      }
      if (pathname === '/__review/write-snapshot') {
        if (!guardLocalMutation(req,res,'json')) return;
        if (!EFFECTIVE_CAPABILITIES.includes('writeSnapshot'))
          return json(res,403,{ok:false,error:'writeSnapshot not enabled'});
        const build=hostBuildStatus();
        if (build.staleHost) return json(res,409,staleHostFailure(build));
        try {
          const sid=req.headers['x-review-submission-id']?.trim();
          if (!sid || sid.length>512) throw Error('invalid submissionId');
          const payload=JSON.parse(await readBody(req));
          if (feedback) return json(res,200,{ok:true,persisted:true,duplicate:!feedback.saveSnapshot(sid,payload)});
          const key=createHash('sha256').update(sid).digest('hex');
          const path=join(surfaceDir,'.review-snapshots',key+'.json');
          const admitted=admitWrite(PROJECT_ROOT_LEXICAL,path,'snapshot');
          if (!admitted.ok) return json(res,admitted.status,{ok:false,error:admitted.error});
          if ([FEEDBACK,DRAFT].some(p=>p && pathsCollide(PROJECT_ROOT_LEXICAL,path,p)))
            throw Error('snapshot path conflict');
          const bytes=JSON.stringify(payload,null,2)+'\n';
          const duplicate=existsSync(admitted.target);
          if (duplicate && readFileSync(admitted.target,'utf8')!==bytes) throw Error('submission conflict');
          if (!duplicate) {
            mkdirSync(dirname(admitted.target),{recursive:true});
            atomicWrite(admitted.target,bytes);
          }
          return json(res,200,{ok:true,persisted:true,duplicate});
        } catch(error) { return json(res,400,{ok:false,error:error.message}); }
      }
      if (pathname === '/__review/write') {
        if (!guardLocalMutation(req, res, 'json')) return;
        if (FEEDBACK === null) return json(res, 409, { ok: false, error: '这个面没有 feedback 文件（surface 里没写 feedback）' });
        const build = hostBuildStatus();
        if (build.staleHost) {
          req.resume?.();
          return json(res, 409, staleHostFailure(build));
        }
        try {
          const rawBody = await readBody(req);
          const payload = JSON.parse(rawBody);
          const sid=req.headers['x-review-submission-id']?.trim();
          if(feedback && sid) {
            if(!feedback.prepare(sid,payload))
              return json(res,200,{ok:true,persisted:true,duplicate:true});
          }
          const admitted = admitWrite(PROJECT_ROOT_LEXICAL, FEEDBACK, 'feedback');
          if (!admitted.ok) return json(res, admitted.status, { ok: false, error: admitted.error });
          mkdirSync(dirname(admitted.target), { recursive: true });
          // 接入日志（append-only）：只记宿主自身投递回执与载荷字节，不窥探或复写上层业务字段。
          try {
            const logTarget = join(dirname(admitted.target), 'wake-log.jsonl');
            const logAdmitted = canWrite(PROJECT_ROOT, logTarget);
            if (logAdmitted.ok) {
              const headerSid = typeof req.headers['x-review-submission-id'] === 'string'
                ? req.headers['x-review-submission-id'].trim()
                : '';
              const submissionId = headerSid || null;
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
          if(feedback && sid) feedback.confirm(sid);
          console.log(`反馈已写入 ${admitted.target}`);
          return json(res, 200, { ok: true, path: admitted.target, persisted: true });
        } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
      }
      if (pathname === '/__review/draft') {
        if (req.method === 'GET') {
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
        if (!guardLocalMutation(req, res, 'json')) return;
        if (DRAFT === null) return json(res, 409, { ok: false, error: '这个面没有 draft 文件（surface 里没写 draft）' });
        const build = hostBuildStatus();
        if (build.staleHost) {
          req.resume?.();
          return json(res, 409, staleHostFailure(build));
        }
        const admitted = admitWrite(PROJECT_ROOT_LEXICAL, DRAFT, 'draft');
        if (!admitted.ok) return json(res, admitted.status, { ok: false, error: admitted.error });
        if (FEEDBACK !== null && pathsCollide(PROJECT_ROOT_LEXICAL, DRAFT, FEEDBACK)) {
          return json(res, 409, { ok: false, error: 'draft 和 feedback 是同一个文件：草稿会顶掉决定' });
        }
        try {
          const payload = JSON.parse(await readBody(req));
          atomicWrite(admitted.target, JSON.stringify(payload, null, 2) + '\n');
          return json(res, 200, { ok: true, path: admitted.target });
        } catch (error) { return json(res, 400, { ok: false, error: error.message }); }
      }
      if (pathname === '/__review/capabilities') {
        // `capabilities` 的含义是「**这个面现在真正能用的**」= 宿主支持 ∩ surface 声明。
        const build = hostBuildStatus();
        const readOnlyCommands = EFFECTIVE_CAPABILITIES.includes('command') ? resolveReadOnlyCommands(doc) : null;
        return json(res, 200, {
          capabilities: EFFECTIVE_CAPABILITIES,
          originBound: Boolean(feedback),
          ...(readOnlyCommands ? { readOnlyCommands } : {}),
          waiter_online: Boolean(matchingWaiter()),
          staleHost: build.staleHost,
          loadedBuildHash: build.loadedBuildHash,
          diskBuildHash: build.diskBuildHash,
          ...(build.staleHost ? { staleReason: build.staleReason } : {}),
        });
      }
      if (pathname === '/__review/bridge.js') {
        const bridge = readCachedAsset(BRIDGE_ASSET_PATH);
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'content-length': bridge.length, 'cache-control': 'no-store' });
        return res.end(bridge);
      }
      if (pathname === '/__review/upload') {
        if (!guardLocalMutation(req, res, 'upload')) return;
        if (!EFFECTIVE_CAPABILITIES.includes('asset-upload')) {
          return json(res, 403, { ok: false, error: '这个 surface 没有声明 asset-upload 能力，拒绝上传' });
        }
        const build = hostBuildStatus();
        if (build.staleHost) {
          req.resume?.();
          return json(res, 409, staleHostFailure(build));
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
      if (pathname === '/__review/wake') {
        if (!guardLocalMutation(req, res, 'json')) return;
        const build = hostBuildStatus();
        if (build.staleHost) {
          req.resume?.();
          return json(res, 409, staleHostFailure(build));
        }
        const wakeAdmitted = admitWrite(PROJECT_ROOT_LEXICAL, WAKE_LOG, 'wake-log');
        if (!wakeAdmitted.ok) return json(res, wakeAdmitted.status, { ok: false, error: wakeAdmitted.error });
        try {
          const payload = JSON.parse((await readBody(req)) || '{}');
          const unit = String(payload.unit ?? '');
          // 页面可以用整句覆盖（例如"整套提交"要说的不是"只重出这一页"）
          const template = typeof payload.text === 'string' && payload.text !== '' ? payload.text : String(doc.wake.text);
          const text = template.replace('{unit}', () => unit).trim();
          if (text === '') {
            return json(res, 409, { ok: false, error: '唤醒文案为空，拒绝发一句空话' });
          }
          const bodySid = typeof payload.submissionId === 'string' ? payload.submissionId.trim() : '';
          const headerSid = typeof req.headers['x-review-submission-id'] === 'string'
            ? req.headers['x-review-submission-id'].trim()
            : '';
          const submissionId = bodySid || headerSid || null;
          if (feedback) {
            const id=submissionId || randomUUID();
            feedback.assertConfirmed(id, Boolean(submissionId && FEEDBACK && !EFFECTIVE_CAPABILITIES.includes('command')));
            const {box,via}=dispatchBox(payload.unit);
            const delivery=box.submit(id,text);
            const result=await Promise.race([delivery,new Promise(resolve=>{
              const timer=setTimeout(()=>resolve(feedback.receipt(id)),1200);
              timer.unref();
            })]);
            return json(res,200,{ok:true,via,woke:result.state==='queued',...result});
          }
          const waiterId=matchingWaiter();
          mkdirSync(dirname(wakeAdmitted.target), { recursive: true });
          appendFileSync(wakeAdmitted.target, JSON.stringify({
            at: new Date().toISOString(),
            kind: 'wake',
            ...(waiterId?{waiter_id:waiterId}:{}),
            unit: payload.unit ?? null,
            text,
            submission_id: submissionId,
          }) + '\n', 'utf8');
          if (waiterId) {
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
      const bytes = renderLocalHtmlBytes(readFileSync(target, 'utf8'));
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
  const opened = !argv.includes('--no-open') ? launchBrowser(url) : false;
  console.log(JSON.stringify({
    valid: true, status: 'waiting_for_human', opened, url,
    pid: process.pid, port: actual,
    surface: doc.id, feedback_path: FEEDBACK, wake_log: WAKE_LOG,
    next_action_zh: '可后台挂载 review-host.mjs wait 自动唤醒；若未监听，审完回到对话说一声即可。'
  }, null, 2));
  if (typeof process.send === 'function' && process.connected) {
    try {
      // The parent can consume the log and disconnect while this frame is in flight.
      process.send({ type: 'ready', port: actual, url, pid: process.pid }, () => {});
    } catch { /* parent disconnected or non-IPC */ }
  }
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

import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const CORE_DIR = fileURLToPath(new URL('../../', import.meta.url));
const OVERRIDES = ['root', 'project_root', 'projectRoot', 'executable', 'script', 'processor', 'python', 'argv', 'cwd', 'command_backend'];
const MANIFEST_NAME = 'review-backend.json';
const MANIFEST_CONTRACT = 'review-backend/1';
const BACKEND_ID_RE = /^[a-z0-9-]+\/[0-9]+$/;
const CATEGORY_DIR_RE = /^\d{2}-/;
const DEFAULT_MAX_INPUT_BYTES = 16 * 1024 * 1024;
const OUTPUT_LIMIT = 4 * 1024 * 1024;
const TIMEOUT_MS = 20000;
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

// Only host-owned trusted installed Skill roots are scanned. Neither surface nor
// payload may supply an executable path, and surface.projectRoot / surface.dir are never scanned.
function trustedSkillRoots() {
  if (process.env.PLANNERS_REVIEW_SKILL_ROOTS !== undefined) {
    return [...new Set(
      process.env.PLANNERS_REVIEW_SKILL_ROOTS
        .split(delimiter)
        .map((s) => s.trim())
        .filter(Boolean),
    )];
  }
  const roots = [];
  if (process.env.PLANNERS_MODULES_HOME?.trim()) {
    roots.push(process.env.PLANNERS_MODULES_HOME.trim());
  }
  const siblingRoot = dirname(CORE_DIR);
  roots.push(siblingRoot);
  if (CATEGORY_DIR_RE.test(basename(siblingRoot))) {
    roots.push(...nnCategoryDirs(dirname(siblingRoot)));
  }
  let here = CORE_DIR;
  for (let depth = 0; depth < 6; depth += 1) {
    const libraryDir = join(here, '02-skills-library');
    if (existsSync(libraryDir)) {
      roots.push(...nnCategoryDirs(libraryDir));
    }
    const parent = dirname(here);
    if (parent === here) break;
    here = parent;
  }
  const home = homedir();
  for (const runtime of ['.codex/skills', '.dsh/skills', '.claude/skills', '.agents/skills', '.gemini/config/skills', '.planners-modules']) {
    roots.push(join(home, runtime));
  }
  return [...new Set(roots)];
}

function loadBackendManifest(skillDir) {
  const manifestPath = join(skillDir, MANIFEST_NAME);
  if (!existsSync(manifestPath)) return null;
  let realSkillDir;
  let realManifest;
  let raw;
  try {
    realSkillDir = realpathSync(skillDir);
    if (!statSync(realSkillDir).isDirectory()) return null;
    realManifest = realpathSync(manifestPath);
    if (!realManifest.startsWith(realSkillDir + sep) || !statSync(realManifest).isFile()) return null;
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
  if (!Array.isArray(raw.model_only_routes) || !raw.model_only_routes.every((r) => typeof r === 'string' && r.length > 0)) {
    return null;
  }
  if (raw.args !== undefined && (!Array.isArray(raw.args) || !raw.args.every((a) => typeof a === 'string'))) {
    return null;
  }
  if (raw.max_input_bytes !== undefined && (!Number.isInteger(raw.max_input_bytes) || raw.max_input_bytes <= 0)) {
    return null;
  }

  let realEntry;
  try {
    const lexicalEntry = resolve(realSkillDir, raw.entry);
    if (!lexicalEntry.startsWith(realSkillDir + sep)) return null;
    realEntry = realpathSync(lexicalEntry);
    if (!realEntry.startsWith(realSkillDir + sep) || !statSync(realEntry).isFile()) return null;
  } catch {
    return null;
  }

  return {
    contract: raw.contract,
    backend_id: raw.backend_id,
    runner: raw.runner,
    entry: realEntry,
    skillDir: realSkillDir,
    args: raw.args ?? [],
    modelOnlyRoutes: new Set(raw.model_only_routes),
    maxInputBytes: raw.max_input_bytes ?? DEFAULT_MAX_INPUT_BYTES,
  };
}

export function resolveBackendManifest(backendId) {
  if (typeof backendId !== 'string' || !BACKEND_ID_RE.test(backendId)) return null;
  for (const root of trustedSkillRoots()) {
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
      const manifest = loadBackendManifest(skillDir);
      if (manifest && manifest.backend_id === backendId) return manifest;
    }
  }
  return null;
}

export function commandEnabled(data) {
  if (!Array.isArray(data?.capabilities) || !data.capabilities.includes('command')) return false;
  if (typeof data?.command_backend !== 'string' || !BACKEND_ID_RE.test(data.command_backend)) return false;
  return resolveBackendManifest(data.command_backend) !== null;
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
      if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.ok !== 'boolean'
          || (!value.ok && (typeof value.code !== 'string' || typeof value.error !== 'string'))) {
        return finish(failure('command_invalid_response', 'Command processor returned an invalid result envelope'));
      }
      if (code !== 0 && value.ok) return finish(failure('command_exit', 'Command processor exited unsuccessfully'));
      finish(value);
    });
    child.stdin.end(input);
  });
}

function buildManifestSpawn(manifest, surface, root, dir) {
  const surfaceFile = typeof surface.file === 'string' ? surface.file : '';
  const surfaceBase = typeof surface.base === 'string'
    ? surface.base
    : (surfaceFile ? dirname(surfaceFile) : dir);
  const host = typeof surface.host === 'string' && surface.host ? surface.host : 'dsh';
  const tokens = {
    '{root}': root,
    '{project_root}': root,
    '{dir}': dir,
    '{surface}': surfaceFile,
    '{surface_file}': surfaceFile,
    '{surface_base}': surfaceBase,
    '{host}': host,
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
  const spawnArgs = hasExplicitTarget
    ? [manifest.entry, ...expanded]
    : [manifest.entry, '--root', root, ...expanded];
  const bin = manifest.runner === 'node'
    ? process.execPath
    : (process.env.PLANNERS_REVIEW_PYTHON || process.env.PYTHON || 'python3');
  const env = {
    ...process.env,
    PLANNERS_PROJECT_ROOT: root,
    PLANNERS_SURFACE_DIR: dir,
    PLANNERS_SURFACE_FILE: surfaceFile,
    PLANNERS_SURFACE_BASE: surfaceBase,
    PLANNERS_REVIEW_HOST: host,
  };
  return { bin, spawnArgs, env };
}

/** Browser-only transport. Models must use the backend CLI directly. */
export async function runBrowserCommand(surface, payload) {
  if (!commandEnabled(surface?.data)) return failure('command_not_enabled', 'Surface has no supported command capability/backend');
  if (!isPlainObject(payload)) return failure('command_shape', 'Command must be a JSON object');

  const manifest = resolveBackendManifest(surface.data.command_backend);
  if (!manifest) return failure('command_not_enabled', 'Surface has no supported command capability/backend');
  const hasBody = Object.hasOwn(payload, 'body') && payload.body !== undefined;
  const body = hasBody ? payload.body : undefined;
  if (hasBody && !isPlainObject(body)) return failure('command_shape', 'Command body must be a JSON object');

  const hasRoute = Object.hasOwn(payload, 'route') && payload.route !== undefined;
  const hasOp = Object.hasOwn(payload, 'op') && payload.op !== undefined;
  if ((hasRoute && (typeof payload.route !== 'string' || !payload.route))
      || (hasOp && (typeof payload.op !== 'string' || !payload.op))
      || (!hasRoute && !hasOp)) {
    return failure('command_shape', 'Command must specify a non-empty route or op');
  }
  const actions = [...(hasRoute ? [payload.route] : []), ...(hasOp ? [payload.op] : [])];
  const blockedAction = actions.find((name) => manifest.modelOnlyRoutes.has(name));
  if (blockedAction) {
    return failure('command_operation', `Browser commands cannot execute model-only route "${blockedAction}"`);
  }

  if ((Object.hasOwn(payload, 'author') && payload.author !== 'human')
      || (body !== undefined && Object.hasOwn(body, 'author') && body.author !== 'human')) {
    return failure('browser_author', 'Browser commands cannot act as a model');
  }
  if (OVERRIDES.some((key) => Object.hasOwn(payload, key))
      || (body !== undefined && OVERRIDES.some((key) => Object.hasOwn(body, key)))) {
    return failure('command_override', 'Command cannot override host paths or execution settings');
  }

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

  const { bin, spawnArgs, env } = buildManifestSpawn(manifest, surface, root, dir);
  return invoke(bin, spawnArgs, input, { runner: manifest.runner, env });
}

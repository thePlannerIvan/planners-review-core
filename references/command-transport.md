# Command Transport

> Canonical terminology lives in [GLOSSARY.md](../GLOSSARY.md) — in particular **`命令后端（Command Backend）`** and **`位置信任（Location-based Trust）`**.

Use `review.command(payload)` when a `审阅面（Review Surface）` needs a durable command receipt
from a **`命令后端（Command Backend）`** discovered via **`位置信任（Location-based Trust）`**
instead of overwriting a feedback file. The same
bridge method works in the DSH sidebar and the local review server. Core owns
transport only; revisions, edits, feedback authorization, ordering, snapshots
and restore semantics belong to the `命令后端（Command Backend）`.

## Surface Declaration

Add these optional fields to an otherwise valid `review-surface/2.0.0`:

```json
{
  "command_backend": "planners-board/1",
  "capabilities": ["command"]
}
```

Both hosts advertise the capability intersection. A missing or unconfigured
backend identifier does not enable command. The validator checks the syntax
(`^[a-z0-9-]+/[0-9]+$`), while `scripts/lib/review-command.mjs` enables command
only when a valid `review-backend.json` (`review-backend/1`) manifest for that
`backend_id` is discovered under **`位置信任（Location-based Trust）`** (trusted installed Skill directories). DSH also
requires a Core bridge and shared runner that both provide command; older
installations do not advertise it.

`命令后端（Command Backend）` implementations such as `planners-note/1` (`planners-note`) and
`planners-board/1` (`planners-board`) live in their own Skills and declare a
root `review-backend.json` (`contract: "review-backend/1"`, `backend_id`,
`runner` `'node'|'python3'`, `entry` contained inside the declaring Skill's
realpath, optional `args`, optional `model_only_routes`, and optional `max_input_bytes`). `位置信任（Location-based Trust）`
discovery scans only `PLANNERS_REVIEW_SKILL_ROOTS`, `$PLANNERS_MODULES_HOME`,
monorepo `NN-*` sibling category directories, and installed runtime Skill
directories — never `surface.projectRoot`, `surface.dir`, or request-supplied
paths.

Transport security vs. `命令后端（Command Backend）` role boundary:
- **System & execution security (enforced by `review-command.mjs`)**: `位置信任（Location-based Trust）`
  manifest discovery, entry containment, `author !== "model"`, blocked host/path/executable
  overrides, payload byte limits, and timeouts.
- **Human vs. model operation boundary (owned by the `命令后端（Command Backend）`)**: preferred design is
  physically separating browser command handlers from model CLI subcommands so no route
  list is needed at all. Backends sharing one entry point may optionally declare
  `model_only_routes` in `review-backend.json` (checked against `payload.route ?? payload.op`)
  so `review-command.mjs` rejects model-only routes before spawning. All other payloads
  pass through to stdin unchanged and are verified by the backend under `--browser`.

Selection of Python for `runner: "python3"` is host-owned:
`PLANNERS_REVIEW_PYTHON`, then `PYTHON`, then `python3` on PATH. Node backends
use `process.execPath`. Invocation uses no shell; if `args` omits `--root` or
`{root}` / `{surface}` placeholders, `--root <canonical surface.project_root>`
is prepended before the manifest's configured `args`:

```text
<backend runner> <manifest.entry> [--root <canonical surface.project_root>] [...expanded args]
```

The command JSON goes to stdin unchanged. Root is resolved from the loaded
surface file, made absolute/canonical and checked to contain `surface.dir`.
Command-level path/executable/root overrides are rejected.

### Discovery Caching & Lazy `worker_stdio` Transport

`scripts/lib/review-command.mjs` caches `resolveBackendManifest()` by
`(backendId, trustedRootSet)` and verifies the resolved manifest/entry file
stats (`mtimeMs`/`ctimeMs`/`size`), avoiding repeated synchronous directory
scans on every request (`invalidateBackendManifestCache()` clears the cache).

When a backend manifest sets `"worker_stdio": true`, `runBrowserCommand` spawns
one lazy long-lived stdio NDJSON worker per `(backendId, canonical projectRoot,
browser)` instead of cold-starting a process per request:

```text
<backend runner> <manifest.entry> --root <canonical surface.project_root> --worker-stdio [--browser]
```

Each request is sent as a JSON line `{ "id": "...", "env": { ... }, "payload": { ... } }`
on stdin (carrying `PLANNERS_PROJECT_ROOT`, `PLANNERS_SURFACE_DIR`,
`PLANNERS_SURFACE_FILE`, `PLANNERS_SURFACE_BASE`, and `PLANNERS_REVIEW_HOST`),
and the worker replies with `{ "id": "...", "receipt": { ... } }` on stdout.
Idle workers exit gracefully via stdin EOF after 10 minutes by default
(`PLANNERS_REVIEW_WORKER_IDLE_MS`), auto-respawn and retry once if a reused
worker crashes unexpectedly, and are explicitly drained on host exit via
`shutdownWorkers()`. Backends without `worker_stdio: true` retain the one-shot
`--command-json` fallback.

## Browser Calls

Payloads depend on the declared backend (for instance `{op, ...}` for
`planners-board/1` or `{route, body}` for `planners-note/1`):

```js
const review = await ReviewBridge.connect();
if (!review.capabilities.includes('command')) throw new Error('Command unavailable');
const receipt = await review.command({
  op: 'save',
  operation_id: 'human_save_001',
  page_key: 'page_01',
  base_revision: currentRevision,
  author: 'human',
  edits: [{ element_id: 'title', kind: 'text', value: 'Updated title' }],
  notes: 'Updated speaker notes'
});
if (!receipt.ok) {
  // Conflict details remain available; refresh/reconcile in the surface UI.
  console.error(receipt.code, receipt.error, receipt.current_revision);
}
```

Allowed browser operations are defined and enforced by each backend under
`--browser` (for example `get`, `state`, `save`, `feedback`, `snapshot`,
`restore`, `history`, and `order` in `planners-board/1`). Transport always
rejects `author: "model"` and host/executable overrides, and pre-rejects any
route listed in optional `model_only_routes`; unknown or disallowed operations
are rejected by the backend itself (`ok: false`). Feedback rewrite authorization
is a human backend operation, not an identity rewrite performed by transport.

The sidebar surface supplies per-page feedback controls. Transport adds no
whole-deck sidebar control and does not invent or restrict domain feedback scope.
`command` does not automatically call `write` or `wake`; the surface decides
whether to wake after a successful durable feedback receipt.

Backend `{ok:true,...}` and `{ok:false,code,error,...}` envelopes are returned
unchanged, including expected `ok:false` with CLI exit code 1. Domain rejection
is HTTP 200 / a successful postMessage result carrying `ok:false`, not a rejected
Promise that discards conflict fields. Invalid HTTP requests and bridge failures
still reject the call. A missing capability returns `command_not_enabled`.

Use the same `operation_id` and identical payload when retrying an uncertain
write. Transport never generates or rewrites that identity and never retries
automatically. Requests are limited to 16 MiB by default (configurable via
`max_input_bytes` in `review-backend.json`), processor output to 4 MiB, and
processing to 20 seconds (below the bridge's 30-second deadline). On timeout,
retry with the original operation ID: the backend may already have committed.

## Host Integration

Local host: run `scripts/serve-review.mjs <surface> --no-open`
or its lifecycle CLI. The endpoint is `POST /__review/command` with the command
itself as its JSON body. It accepts only the bound `127.0.0.1:<port>` Host and,
when present, exactly that HTTP Origin. Null, empty and cross-origin Origin,
cross-site fetch metadata, bad Host and non-JSON content types are refused.
Missing Origin remains available to native clients; this is not model identity
authentication.

DSH: use a command-capable Review Dock plugin and the same current Core for
its bridge and runner. For isolated testing, `reviewCoreDir` or
`DSH_REVIEW_CORE_DIR` pins Core's absolute directory; an explicit pin takes
precedence over runtime copy timestamps. Reload plugin activation after
updating its implementation or pin. `POST /api/review.command`
receives `{surface: <absolute surface file>, payload: <command>}` from the
authenticated parent; Connection's browser-trust/session fence remains in force.
The plugin resolves and imports `scripts/lib/review-command.mjs` from the same
Core that supplies its bridge. It has no second command runner implementation.

Use isolated imports and host tests before updating the installed plugin.

## Model Calls

Models use the fixed Store CLI directly, with JSON stdin and without `--browser`:

```text
<backend runner> --root <absolute project> --command-json
```

There is no DSH model command tool and no browser switch for becoming a model.
The backend owns model candidates, task resolution, and protected-edit rules
(ideally separated physically from browser routes or guarded under `--browser`).
No model is required for a human command/save receipt.

## Verification

Run in the Core directory:

```bash
npm test
npm run test:python
```

The transport and discovery suites create isolated trusted Skill layouts and
temporary mock/stateful backends inside each test, so `planners-review-core`
validates standalone with zero dependency on downstream Skills. Local suites
need loopback-listen permission. Integration against live DSH Review Dock runs
in `dsh-review-dock` (`npm test`), and downstream backend integration (`planners-note/1`,
`planners-board/1`) lives in `planners-note` and `planners-board`.

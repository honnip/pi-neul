# Kernel contracts

This document defines the concrete formats and interfaces that Stage 1 establishes: the state directory layout, canonical refs, the SQLite ledger and command/event envelopes, and the minimal plugin contract.

## State directories (XDG Base Directory layout)

Neul stores runtime files under the XDG Base Directory Specification (ignoring non-absolute `XDG_*_HOME` values). For isolated runs and tests, `--state-dir <dir>` or `NEUL_STATE_DIR` places every directory under one root `<dir>/`:

```text
$XDG_CONFIG_HOME/neul/              # default ~/.config/neul/
└── config/                         # owner settings, model catalog config, passkey metadata (in single-root override)
# (In XDG mode, $XDG_CONFIG_HOME/neul/ itself holds owner settings, model catalog config, and passkey metadata.)

$XDG_DATA_HOME/neul/                # default ~/.local/share/neul/
├── ledger/
│   ├── neul.db                     # Neul SQLite ledger (WAL mode, synchronous = FULL)
│   └── sessions/                   # Pi Durable session store
├── artifacts/                      # immutable blobs (0400; full tool output, research reports, patches)
├── secrets/                        # scoped secret files (0700 dir, 0600 files)
└── projects/<slug>/                # harness-owned Git clones

$XDG_STATE_HOME/neul/               # default ~/.local/state/neul/
├── worktrees/
│   ├── <task-id>/
│   └── <task-id>-<impl-id>/
└── snapshot/                       # accepted release metadata for Neul self-changes

$XDG_CACHE_HOME/neul/               # default ~/.cache/neul/ (disposable caches)
```

- Neul uses Node.js's built-in `node:sqlite` (`WAL` mode, `synchronous = FULL`) for `neul.db`, requiring no external database or extra npm dependency.
- Large outputs and reports live as immutable files under `artifacts/` and are referenced from the ledger by `artifact:<uuid>`, keeping `neul.db` compact.

## Refs

Every durable object has an immutable canonical ref of the form `<kind>:<id>`:

| Kind | Canonical ref | ID rule | UI display alias |
|---|---|---|---|
| Project | `project:<slug>` | Owner-chosen slug (`^[a-z0-9][a-z0-9-]{0,62}$`) | `#<slug>` |
| Conversation | `chat:<uuid>` | `crypto.randomUUID()` | `chat:<first-8>` |
| Task | `task:<uuid>` | `crypto.randomUUID()` | `#<slug>/<first-8>` |
| Worker | `worker:<uuid>` | `crypto.randomUUID()` | `@<role>/<first-8>` |
| Job | `job:<uuid>` | `crypto.randomUUID()` | `job/<first-8>` |
| Artifact | `artifact:<uuid>` | `crypto.randomUUID()` | `artifact/<first-8>` |
| Decision | `decision:<uuid>` | `crypto.randomUUID()` | `decision/<first-8>` |

- Using `:` instead of `/` avoids path-segment escaping in URLs, prevents confusion with file paths, and guarantees a single delimiter since neither slugs nor UUIDs contain `:`.
- Canonical refs with the full UUID are used in the ledger, commands, events and tool responses. UI display aliases truncate the UUID to its first 8 hex characters (and may attach a UI-only link scheme if needed), always mapping back to one canonical ref.
- Holding a ref grants no access. `resolveRef(ref, callerScope)` checks caller authorization and privacy tier before returning metadata or a bounded excerpt.

## Command and event envelopes

```ts
interface CommandRecord {
  id: string;                 // caller-generated idempotency key (e.g. UUID)
  scope: string;              // caller or target scope (e.g. "owner", "chat:<uuid>", "task:<uuid>")
  type: string;               // namespaced verb (e.g. "file.edit", "task.create")
  payloadHash: string;        // SHA-256 of canonical JSON payload
  expectedVersion: number | null;
  status: "recorded" | "dispatched" | "completed" | "uncertain" | "failed";
  result: unknown | null;
  createdAt: string;          // ISO 8601 UTC
  updatedAt: string;
}

interface EventRecord {
  seq: number;                // SQLite INTEGER PRIMARY KEY AUTOINCREMENT
  ts: string;                 // ISO 8601 UTC
  type: string;
  ref: string;                // canonical ref of the affected entity
  commandId: string | null;
  data: unknown;
}
```

- Deduplication key is `(scope, id)`. A retry with the same `payloadHash` returns the stored record without re-dispatching; a different `payloadHash` is rejected as a conflict.
- Recording a command (`status = "recorded"`), checking `expectedVersion`, and appending its initial event happen inside a single SQLite transaction before any side effect is dispatched.
- Completing a command updates `status` and `result` and appends the completion event in one transaction. Restart reconciliation follows [recovery](recovery.md#restart).

## Minimal plugin contract

Each plugin exports a manifest and `register` function from `plugin.ts`:

```ts
type Capability = "fs.read" | "fs.write" | "process.spawn" | "net.egress";

interface PluginManifest {
  name: string;               // unique lowercase kebab-case
  contractVersion: 1;
  privacyTier: "public" | "private";
  capabilities: Capability[];
  requires?: string[];        // versioned service names
  provides?: string[];        // versioned service names
}

interface NeulPlugin {
  manifest: PluginManifest;
  register(ctx: PluginContext): void | Promise<void>;
}
```

- Before activating plugins, the kernel validates `contractVersion`, unique names, capability grants and service dependencies.
- The kernel installs its `beforeTool` gate ahead of all plugins. Every tool call is checked against the kernel's tool-to-capability map (`read`/`grep`/`find` → `fs.read`, `edit`/`write` → `fs.write`, `bash` → `process.spawn`, plus scope-checked kernel/orchestration tools such as `resolve_ref` and `ask_owner`; unmapped tools are denied), role capability ceilings ([orchestration](orchestration.md#role-permissions)), protected path guards (`config`, `ledger`, `secrets`, `snapshot` across Neul's XDG directories), and privacy tier rules.

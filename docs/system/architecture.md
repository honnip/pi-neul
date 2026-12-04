# Architecture

One application server runs TypeScript on Node.js, and a no-build Preact, `@preact/signals` and `htm` client renders the installable web app—served directly from TypeScript via Node.js's built-in `stripTypeScriptTypes` and a local `/vendor/` import map (no bundler, no external CDN).

```mermaid
flowchart LR
    PWA["Owner (Preact PWA, passkey)"] <-->|HTTPS / SSE| Kernel["Durable kernel (Node.js)"]
    Kernel <--> Durable["Pi Durable & ledger"]
    Kernel <--> Plugins["Plugins (board, projects, tools, policy, routing, audits, UI)"]
    Plugins --> Worktrees["Git worktrees ($XDG_STATE_HOME/neul/worktrees/)"]
    Kernel -. scoped credentials .-> Secrets["Secret store"]
```

## Dependencies

- Keep dependencies few, with no frontend bundler or build step.
- Pin every direct dependency to an exact version and commit the lockfile.
- A dependency check rejects version ranges, and installation uses the lockfile.
- Required external CLI programs are `git` (clones, worktrees, diffs, integration), `rg` (ripgrep, backing `grep`), and `fd` (backing `find`), plus `tailscale` (`tailscale serve`) when exposing Neul over HTTPS on a tailnet. Ask the owner before adding any other required external program.

## Durable kernel

An adapter wraps Pi Durable's session creation, continuation, cancellation and event subscriptions. The kernel records conversations, turns, tool intents, observed results and background job refs as they happen. It owns authenticated dispatch, capability checks, refs, version selection and the ordered event stream.

The server streams those events to the UI over SSE. A dropped connection does not cancel anything. [Recovery](recovery.md) explains the difference between a recorded intent and a confirmed effect.

## Refs

Projects, conversations, tasks, workers, jobs, artifacts and decisions each have a stable typed ref. A ref is an address and grants nothing: Neul resolves it within the caller's authorized scope. Tools return bounded output plus a ref to the full result, so a long transcript is not loaded into every prompt. See [kernel contracts](kernel-contracts.md) for the directory layout, SQLite ledger, ref format, command/event envelopes and plugin manifest types.

## Conversations

Each principal conversation is an independent durable session with its own history, turn queue, model and privacy tier. Conversations share no implicit context; [conversations](../owner/conversations.md) has the details.

## Plugins

Everything outside the kernel is a plugin: projects, the board, shell jobs, file tools, LSP, web search, models, spending controls, privacy policy, scheduling, audit and the web UI.

- A plugin's entry point is `plugin.ts`. Its manifest names the plugin, its contract revision, capabilities, privacy tier, and the services it requires and provides.
- A plugin can register tools, prompt sections, services and event subscriptions.
- Neul validates compatibility, names and grants before activating a plugin.
- Plugins never import each other's code. They call each other through versioned services and observe completed transitions through events. A static check (`check:plugins`, part of `npm run check`) rejects direct static or dynamic imports across `src/plugins/*/` and imports of host internals outside the kernel contract.
- Only a durable command authorizes a side effect. Receiving an event does not.
- The kernel enforces grants at dispatch. If a required policy service is missing, the request is denied.
- The kernel owns the mapping from tool to capabilities (`read`, `grep` and `find` need `fs.read`, `write` and `edit` need `fs.write`, `bash` needs `process.spawn`; kernel-mapped lookup and orchestration tools such as `resolve_ref` and `ask_owner` are authorized by caller scope, role policy and privacy tier). Its `beforeTool` gate is installed before every plugin and blocks a call unless every plugin that registers or wraps that tool is granted those capabilities. A tool with no mapping is denied.
- Role prompts and skills do not enforce security.
- Code changes (kernel or plugins) take effect on a clean server restart rather than runtime module hot-swapping; durable recovery resumes active sessions across the restart. Markdown roles and skills are read on each new run.

## Tool contracts

- At the start of a run, the worker sees its role, effective grants (including the names and paths of any secrets scoped to its task and role, never their values), chosen model and the tool constraints that matter most. Full schemas, examples, contract revision and provenance are available on request.
- Editing uses line anchors or exact strings, whichever suits the model. The run stays pinned to the contract it started with, and the caller does not have to name the revision.
- Neul records the validator revision that actually ran and the reason for a rejection, such as a missing anchor versus a stale one.
- Tools never invent evidence they do not have.
- Long results are truncated with a scoped ref to the full output. Long commands move to durable background jobs (`job:<uuid>`) instead of sleep loops, returning the job ref immediately and recording exit status, duration, bounded output and an `artifact:<uuid>` ref when finished.

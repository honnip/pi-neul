# Roadmap

| Stage | Scope | Status |
|---|---|---|
| [Stage 1](#stage-1-durable-loop) | Durable loop | DONE |
| [Stage 2](#stage-2-owner-and-board) | Owner and board | DONE |
| [Stage 3](#stage-3-delegation-and-integration) | Delegation and integration | TODO |
| [Stage 4](#stage-4-routing-and-policy) | Routing and policy | TODO |
| [Stage 5](#stage-5-self-improvement) | Self-improvement | TODO |

This document is the only record of implementation status and planned work. Neul pins `@earendil-works/pi-durable` 1.7.0 and needs Node.js 22.19 or later (tested on 22.23) plus `git`, `rg` and `fd` on `PATH` (and `tailscale serve` for remote tailnet HTTPS). The design does not assume a service manager, a frontend bundler or an external database. Every stage uses synthetic fixtures and synthetic projects for automated checks (and only `public` synthetic projects for live provider runs) until the stage 4 privacy gate passes.

Each stage lists what it delivers and the checks it must pass before the next stage starts.

## Stage 1: durable loop

Delivers one manually launched TypeScript host on Node.js, one pinned Pi Durable version, one worker, file and shell tools, refs and a minimal plugin contract. This stage has no UI; the [recovery fixture](#recovery-fixture) drives it.

- The recovery fixture passes.
- A live edit of protected state is denied before dispatch ([orchestration](system/orchestration.md#changes-to-neul)).
- The dependency check rejects version ranges, and installation uses the lockfile ([architecture](system/architecture.md#dependencies)).

## Stage 2: owner and board

Delivers library-backed passkey login (`@simplewebauthn/server`), loopback HTTP behind `tailscale serve` tailnet HTTPS (`--public-origin`), the no-build Preact + `@preact/signals` + `htm` PWA (TypeScript served via `stripTypeScriptTypes` and local `/vendor/` import maps), real `@earendil-works/pi-ai` provider wiring alongside `faux` automated tests, projects, principal conversations, the board, a task lead, worktrees, read-only search and ref tools (`grep`, `find`, `resolve_ref`), `Question` decisions (`ask_owner`) and static plugin import-boundary enforcement.

- First start prints one enrollment link, a second device enrolls through an enrolled one, and revoking a device's passkey invalidates its sessions while protecting the last passkey ([first run](owner/first-run.md)).
- A tailnet client that is not signed in can neither act nor read events.
- A conversation with no classified model explains how to fix it.
- The owner creates a task from a conversation, reconnects a phone, reviews the diff, and answers the same uncertain-write decision once from two devices ([decisions](policy/decisions.md#one-id-per-decision)).
- A task created from the board reports to the board and inbox, not to a conversation ([tasks](owner/tasks.md#origin)).
- Projects register from a Git URL and from a server path ([projects](owner/projects.md#sources)):
  - the server path is unchanged after a task completes;
  - a server path inside Neul's XDG managed directories is rejected;
  - remote projects fetch before starting a task, and manual Sync updates the project clone;
  - both SHA-1 (40-hex) and SHA-256 (64-hex) Git repositories are supported without assuming 40-character commit hashes.
- Two conversations run at the same time ([conversations](owner/conversations.md)):
  - a task created in one leaves the other's history and queue unchanged;
  - task reports append without starting a turn;
  - each conversation replays from its own sequence after reconnecting;
  - steering sent after its turn ends is not applied to another turn or conversation;
  - the principal's duplicate notice changes no task.
- From a progress report on a phone, the owner can address one task's lead and see which turn received the instruction. An ordinary reply in the same chat goes to the principal. Late steering shows a missed turn.
- Screens match the [visual design](ui/visual-design.md) specification.
- A static plugin-boundary check (`check:plugins`, wired into `npm run check`) rejects direct imports between plugins under `src/plugins/*/` (static `import`, `export ... from` and dynamic `import()`) as well as plugin imports of host internals outside the kernel contract ([architecture](system/architecture.md#plugins)).
- Read-only search tools (`grep` backed by `rg` and `find` backed by `fd`, requiring `fs.read`) and the model-facing `resolve_ref` tool work across workspace and project scopes while refusing `$XDG_DATA_HOME/neul/secrets/`, bounding long output with `artifact:<uuid>` refs and enforcing caller scope and privacy tier ([architecture](system/architecture.md#plugins), [security](policy/security.md#secret-store)).
- A task lead can open a durable `Question` decision via `ask_owner` that marks the task as waiting on the owner in the board and inbox, triggers one notification, accepts a single answer across devices and resumes waiting work ([decisions](policy/decisions.md#decision-types)).
- The no-build PWA serves TypeScript via Node.js `stripTypeScriptTypes` and pinned local `/vendor/` ESM imports (zero bundler, no external CDN, sanitized Markdown and code blocks), and Settings configures live `@earendil-works/pi-ai` providers for manual runs while automated checks use `faux` ([ui](ui/interaction.md), [architecture](system/architecture.md)).

## Stage 3: delegation and integration

Delivers Markdown roles (including trigger-based critic), skills loaded on demand, background jobs, lead judgment, `impl` worktrees with automatic integration, the merge queue, per-role reasoning effort, the task roster (with `impl` detail views) and job rows in the transcript.

- A `researcher` subagent delegated with `background: true` from a conversation survives a restart via its `job:<uuid>` ref and returns one summary and one `artifact:<uuid>` ref.
- Long-running shell commands run as durable background jobs with a `job:<uuid>` ref instead of blocking or polling in a sleep loop: the worker gets the job ref immediately, completion records exit status, duration, bounded output and an `artifact:<uuid>` ref (grouped under the original transcript row), cancelling the job or task terminates its process group (`SIGTERM` then `SIGKILL`), and a host restart reconciles interrupted background jobs without re-running them automatically or leaving them stuck running ([architecture](system/architecture.md#tool-contracts), [recovery](system/recovery.md#restart)).
- Parallel tasks get separate worktrees.
- Two `impl` workers delegated together run at the same time in separate worktrees, and their clean results are integrated in the order their answers were recorded.
- A conflicting `impl` worker leaves the task worktree unchanged, is marked not integrated, and returns its commit and conflicting files to the lead so the lead can re-delegate or resolve it once no `impl` worker is running.
- A crash during an integration never integrates a change twice.
- Integration and guarded conflict/branch operations run no hooks, merge drivers or filters.
- The lead cannot write to the task's worktree while an `impl` worker runs.
- An optional extra review never bypasses the project's full check.
- Moving the base invalidates the check ([orchestration](system/orchestration.md#checks-and-the-merge-queue)).
- In a project without `checkCommand`, a candidate is recorded as unchecked and merges only after the owner confirms it. A moved base asks again.
- A candidate that edits `checkCommand` is checked with the accepted command.
- Cancelling a task removes only its own verified worktree. A paused task keeps its uncommitted files ([tasks](owner/tasks.md#pause-and-cancellation)).
- Push and pull request delivery fail without the project's grant, and no credential appears in a prompt, transcript or the ledger ([security](policy/security.md#secret-store)).

## Stage 4: routing and policy

Delivers the model catalog, per-role outcome records, privacy enforcement, rate limits and budget controls.

- Before any real private data is used, an under-tier provider or plugin is denied, including on audit and fallback routes ([privacy tiers](policy/privacy-tiers.md#the-check)).
- A conversation's tier never goes down, a task created from it starts at no lower tier, a higher-tier ref is not opened without an explicit raise, and a delegated `researcher` cannot read above its fixed tier ([privacy tiers](policy/privacy-tiers.md#conversations)).
- Concurrent workers stay within the configured budgets, usage is counted once, and reaching a cap opens one inbox decision ([routing](system/routing.md#spend)).

- With a synthetic private project, the readiness summary distinguishes a missing eligible model, a missing check command and a missing PR grant. Only the first prevents model work. A draft recomputes model eligibility if conversation content raises the tier.
- Exercise local merge, remote branch push, PR opening and completion without delivery. Verify the exact destination before approval and the recorded effect afterward, including the PR link. An uncertain delivery must not appear as a success.

## Stage 5: self-improvement

Delivers audit findings as proposal tasks, the errors plugin, built-in scheduled owner rules, independent verification, candidate evaluation, owner acceptance and Settings-triggered Apply & Restart.

- Repeated evidence produces one proposal ([self-improvement](system/self-improvement.md#audits)).
- A changed candidate cannot reuse an earlier acceptance ([decisions](policy/decisions.md#decision-types)).
- Accepted Markdown role/skill changes apply on the next run; accepted code changes apply cleanly after a manual restart from Settings, and reverting to the previous revision preserves all task worktrees.

## Recovery fixture

The fixture uses a disposable sample repository, fixed model responses and a real host running in the foreground, with no external model calls. It exercises one edit without the board UI. Each case interrupts the host at a fixed point and checks both the durable state and a handler counter kept outside the ledger.

1. After the intent is stored and before dispatch: the restart resumes the command once, with one edit and no duplicate session.
2. After the file write and before the result is stored: the file stays, and one decision is open. Replaying the command writes nothing and opens no second decision. Keeping the current state closes the decision without another call.
3. After the result is stored and before the reply: resubmitting the same command returns the stored result without another dispatch. The same ID with a different payload is rejected.

## Later checks

- Check the board and transcript against [visual design](ui/visual-design.md) at phone and desktop widths. Verify installation, reconnect and replay, rendering of Markdown, math, Mermaid and charts, and usable error states. A notification links to the item that is waiting, and reconnecting does not repeat it.
- Treat a submitted revision, its integration base, its check result and its acceptance as separate objects. A correction may not need another reviewer, but it cannot inherit a check or an approval given to a different candidate.
- Before Neul updates itself for real, validate trusted plugin loading, contracts, privacy tiers, guarded writes and clean restart/revert under the single-user threat model.
- Add LSP, model-aware editing, search and automated model ranking as plugins/enhancements after the basic loop is reliable.
- First-version recovery covers a restart on an intact disk. Disaster recovery is out of scope.

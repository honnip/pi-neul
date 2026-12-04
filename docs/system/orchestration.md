# Orchestration

## Roles and skills

Principal, lead, planner, impl, reviewer, researcher and critic are Markdown role files. A skill is a set of instructions a worker loads when it needs them. Neither is a kernel subsystem.

- **Critic** is a read-only watchdog invoked only when mechanical anomaly signals occur (such as repeated test or tool failures, repeated edits to the same file, or turn/cost thresholds). It inspects the running worker's transcript and either steers it or advises the lead to pause or change approach—incurring zero cost and zero interference during normal progress.

### Role permissions

Role capability ceilings and allowed tools are defined in harness policy (code), enforced at runtime by the kernel's `beforeTool` gate and each run's offered tool set (`Agent.tools`), and take effect only on a clean server restart after owner acceptance (like other harness code changes). Markdown files under `roles/` supply behavioral guidance (read on each new run without a restart) and never widen policy grants; at run start, the kernel injects each worker's effective grants derived from policy so prompt guidance and enforcement stay aligned.

| Role | Capabilities | File & shell tools | Orchestration / other tools | Constraints |
|---|---|---|---|---|
| `principal` | `fs.read`, `fs.write`, `process.spawn`, conditional `net.egress` | `read`, `grep`, `find`, `write`, `edit`, `bash` | `create_task`, `instruct_task` (Queue/Steer), `delegate` (`researcher` role only, supports `background: true`), `resolve_ref`, search plugins (within conversation tier) | Writes scoped to the harness home directory (`~`), excluding Neul's XDG managed directories (`$XDG_CONFIG_HOME/neul/`, `$XDG_DATA_HOME/neul/`, `$XDG_STATE_HOME/neul/`, `$XDG_CACHE_HOME/neul/`, including protected state, project clones, and task worktrees); project work goes through `create_task`; reading registered projects enforces privacy tier; can only delegate the `researcher` role (no worktree; supports `background: true`) |
| `lead` | `fs.read`, conditional `fs.write` & `process.spawn` | `read`, `grep`, `find`; `edit`, `write`, `bash` only while no `impl` worker is running | `delegate` (sync or `background: true`), `integrate_impl`, `ask_owner`, `resolve_ref` | Writes to the task worktree are refused while any `impl` worker is running; only the lead opens task `Question` decisions (`ask_owner`) |
| `planner` | `fs.read` | `read`, `grep`, `find` only | `resolve_ref` | Read-only; cannot delegate |
| `impl` | `fs.read`, `fs.write`, `process.spawn` | `read`, `grep`, `find`, `edit`, `write`, `bash` | `resolve_ref` | Scoped to its own `impl` worktree; cannot delegate |
| `reviewer` | `fs.read` | `read`, `grep`, `find` only | `resolve_ref`, read-only verification request | Reads only the integrated task worktree; no writable shell; cannot delegate |
| `researcher` | `fs.read`, conditional `net.egress` | `read`, `grep`, `find` (no `edit`, `write`, or `bash`) | `resolve_ref`, search plugins (within fixed tier) | No worktree; privacy tier fixed at start and cannot rise; cannot delegate |
| `critic` | `fs.read` | `read`, `grep`, `find` only | `resolve_ref`, target worker transcript inspection, steer/lead advisory | Read-only watchdog; invoked only on mechanical anomaly signals; cannot delegate |

## Delegation

```mermaid
flowchart TD
    Owner["Owner"] --> Principal["Principal conversation"]
    Owner --> Board["Board / Owner rule"]
    Principal --> PrincipalResearcher["Researcher subagent (no worktree, background job)"]
    Principal --> Lead["Task lead (task worktree)"]
    Board --> Lead
    Lead --> Planner["Planner"]
    Lead --> Impl["Impl workers (own worktrees)"]
    Lead --> Reviewer["Reviewer / Critic"]
    Lead --> TaskResearcher["Researcher"]
```

- A principal conversation turns the owner's request into a task, or delegates a `researcher` subagent (with `background: true`, tracked by a durable `job:<uuid>` ref) for research that needs no worktree; see [conversations](../owner/conversations.md).
- Several principal conversations can run at once. Each is an ordinary worker for budgets and policy.
- Each task gets a lead, refs and a worktree. The lead delegates to other workers and reports evidence and results. A feature might go from planner to `impl` to reviewer; a quick fix can skip roles it does not need.
- Inside a task, the lead uses the same `researcher` role and `delegate` mechanism that conversations use.
- Every worktree has one writer at a time. The task's worktree holds the integrated work; each `impl` worker works in its own.
- A child worker's permissions cover only its assignment. Delegated workers cannot delegate further.

## Impl workers and integration

- Each `impl` worker works in its own worktree, branched from the task branch's head when it starts: worktree `worktrees/<task>-<impl>`, branch `neul/<task>/<impl>`. An `impl` worker that starts after another's work was integrated begins from that work, so sequential steps such as fixing review findings build on each other.
- `delegate` takes one unit or a list of units. Units in one call start at the same time and the call waits for all of them, so parallel work does not depend on the model issuing several tool calls in one turn. `impl` workers from separate calls in one turn also run at the same time, because tool calls run in parallel by default.
- A setting caps the `impl` workers running at once per task (default 4); further units wait for a free slot.
- A unit that needs another unit's result is delegated only after that unit's `delegate` call returns, so it starts from the integrated head. The plan lists these dependencies.
- The task's worktree is written only by integration, and by the lead itself while no `impl` worker is running. Neul refuses a lead's write while an `impl` worker runs.
- When an `impl` worker answers, Neul records the order of its answer. An `impl` worker may create commits in its own worktree; Neul commits any remaining tracked or untracked changes not ignored by `.gitignore` (author `Neul <neul@localhost>`, message `<impl ref>: <first line of the instruction>`, with hooks and filters disabled) before integrating the `impl` branch. An `impl` worker that changed nothing is recorded as integrated with no changes, and the lead is told so.
- Neul integrates `impl` workers one at a time, in the order their answers were recorded, also after a restart. Integration uses `merge-tree`, moves the task branch with a compare-and-set, and then syncs the task's worktree to the new branch HEAD, so the worktree changes only when the merge is clean. It is idempotent: Neul records the `impl` commit first, and if the task branch already contains it, integration skips the merge and only verifies that the task worktree is synced to the task branch HEAD.
- Integration takes the task's Git lock, the same one the diff, the delivery commit and worktree cleanup take.
- A `delegate` call returns once each of its `impl` workers has either been integrated cleanly or stopped with a conflict.
- An integrated `impl` worker's worktree is removed at once, with the same safety check as a task's worktree. Its commits stay reachable on its branch. An `impl` worker that was not integrated keeps its worktree until the task finishes.
- If the lead's run ends while an `impl` worker is running, Neul cancels the `impl` worker and marks it not integrated, so a finished lead never leaves an `impl` worker behind.
- Each `impl` worker's model is checked against the task's tier before it resumes after a restart, as a lead's is. The protected-state guard applies in `impl` worktrees as everywhere else.

### Conflicts

- Clean merges are automatic, deterministic (`merge-tree` + compare-and-set with hooks, merge drivers and filters disabled), and idempotent.
- If an `impl` worker's commit conflicts with the task head, the task's worktree is left unchanged and no automatic conflict-resolution loop runs. Neul keeps the `impl` commit on its branch, leaves its worktree in place, marks the `impl` worker "not integrated", and returns the conflicting files, `impl` ref, commit and conflict summary to the lead.
- The lead chooses how to proceed: re-delegate against the current integrated head (asking an `impl` worker to adapt or splitting the work differently), resolve directly in the task worktree once no `impl` worker is running, or integrate a resolved `impl` branch via Neul's guarded integration tool (which enforces the task Git lock, disabled hooks/merge drivers/filters, and idempotency rather than raw shell `git merge`).
- Work that was never integrated is not in the task's worktree, and the roster marks it "not integrated", so it cannot reach review unnoticed. Its diff, conflicting files, commit and transcript remain inspectable from the `impl` detail view via its ref.
- A conflict goes to the owner (via a **Question** decision, [decisions](../policy/decisions.md#decision-types)) only when it needs a product choice, such as two `impl` workers implementing different behaviour where the requirements decide which is right.
- Changes that merge cleanly but break together are caught by review of the integrated worktree and by the project's check on the exact candidate.

### Keeping conflicts rare

- The planner splits a plan into units that touch separate files, lists the files each unit changes, and lists the dependencies between units. The lead starts independent units in one `delegate` call.
- When two running `impl` workers have changed the same file, the roster shows an overlap marker. Neul computes it from each running `impl` worker's changed files since its start, refreshed when an `impl` worker's turn ends and before each integration. It is advisory.
- Neul records how many `impl` workers each task ran at the same time, as a metric for audits.

## Review

The lead decides whether a change needs independent review. A new revision does not trigger another review by itself. Reviewers, the Diff tab, the candidate and the check read only the task's worktree at its integrated head; `impl` work that was not integrated is never part of a candidate. Request changes starts new `impl` workers from that head.

- When review is needed, start with one reviewer who did not write the change. A different eligible model may catch different errors.
- Honor the owner's request for a specific reviewer if privacy and budget policy allow it.
- If reviewers disagree, the author responds and the lead judges against the task's acceptance criteria.
- Stop reviewing once another round adds no evidence.
- Product choices go to the owner through a **Question** decision (`ask_owner`, [decisions](../policy/decisions.md#decision-types)); delegated workers report ambiguities to the lead rather than opening inbox decisions directly.
- A reviewer in a read-only session can ask for verification without running a shell that can write.

## Checks and the merge queue

A validation job runs the project's full `checkCommand` (format, lint, types and tests, as the project defines them) on the exact candidate, away from the author's working copy. It records the command, revision, base, exit status and a ref to the output.

- The merge queue admits a passing candidate, or an unchecked one the owner has confirmed.
- `checkCommand` comes from the target's accepted project configuration, never from the candidate. A candidate that changes it is checked with the accepted command and flagged as a policy change.
- In a project without `checkCommand`, a candidate is recorded as unchecked, never as passing, and needs an **Unchecked merge** decision.
- Neul's own repository always needs a check.
- If the target moves, Neul rebuilds the candidate and runs the check again. Review evidence can be reused; an old check result cannot.

## Changes to Neul

A change to Neul is a task in Neul's repository. Agents edit a proposal, never the active code.

- Ordinary edit and write tools refuse paths under Neul's protected state directories (`$XDG_CONFIG_HOME/neul/`, `$XDG_DATA_HOME/neul/{ledger,secrets}/`, `$XDG_STATE_HOME/neul/snapshot/`), and the read tool refuses `secrets/`. This guards against accidents; it is not a sandbox.
- Accepted Markdown role and skill changes take effect on the next run without a restart.
- Accepted code changes (kernel or plugins) merge into Neul's repository and take effect when the owner triggers a clean restart (via the **Apply & Restart** button in Settings or directly on the server); durable recovery resumes active worktrees and conversations afterward.
- Only the owner can accept the exact self-change, even after a passing check and the lead's approval; see [decisions](../policy/decisions.md#decision-types).
- Rollback reverts the active checkout to the last known good revision and restarts, without deleting any task worktrees.

# Recovery

Neul records each command before acting on it, so a restart can tell what happened. A record cannot make a filesystem write or an external process atomic with the ledger, so some cases need the owner to confirm.

## Commands

- Every command has an ID, a scope, a payload identity and an expected version.
- Neul stores the intent and the state transition together before dispatch.
- It stores each tool result and model turn before anything uses it.
- Deduplication is scoped to the caller and the command.

## Restart

On restart, Neul reconciles every conversation, session, job and worktree by ref. Conversations recover independently, so one conversation waiting for confirmation does not hold up another.

| Interrupted | Recovery |
|---|---|
| After the intent was stored, before dispatch | The command resumes once. |
| After the effect, before its result was stored | Neul reconciles from evidence it can trust. If the effect is uncertain, it opens one **Uncertain write** decision ([decisions](../policy/decisions.md#decision-types)) and does not repeat the action. |
| After the result was stored | A lost reply is served from the stored result. |
| During an `impl` worker's integration | Neul checks whether the task branch already contains the `impl` worker's recorded commit before acting, so a change is never integrated twice, and syncs the task worktree cleanly to the task branch HEAD if a crash occurred between ref update and worktree sync. |
| While a background shell job was running | Neul reconciles the job from its recorded state and captured output: a process killed by the crash is marked interrupted with whatever output was captured and is never re-run automatically, while a job that already finished delivers its exit status and artifact ref once. |

Replay never revives an operation that was stopped or cancelled.

## Events and duplicates

- Events carry sequence numbers. A client reconnects from the last sequence it saw, or reloads a snapshot if that sequence has expired.
- A duplicate delivery never causes another notification, model charge, task, worktree or merge.
- Closing a tab does not stop anything.
- Stop blocks new dispatch, Pause keeps work in place, and task cancellation follows the rules in [tasks](../owner/tasks.md#pause-and-cancellation).

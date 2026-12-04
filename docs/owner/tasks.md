# Tasks

A task is one unit of project work on the board. It has one project, one lead, one task worktree and one origin, and each `impl` worker it delegates to gets a temporary worktree of its own.

```mermaid
stateDiagram-v2
    [*] --> Queued
    [*] --> Blocked: has prerequisite tasks
    Blocked --> Queued: prerequisites finished
    Queued --> Running: start, worktree allocated
    Running --> Paused: Pause
    Paused --> Running: resume
    Running --> Failed: unrecoverable error
    Failed --> Running: retry
    Running --> Candidate: revision ready (Review / Queued for merging)
    Candidate --> Running: changes requested
    Candidate --> Delivered: merge, push or pull request
    Candidate --> Completed: complete without delivery
    Blocked --> Cancelled: Cancel task
    Queued --> Cancelled: Cancel task
    Running --> Cancelled: Cancel task
    Paused --> Cancelled: Cancel task
    Failed --> Cancelled: Cancel task
    Candidate --> Cancelled: Cancel task
```

### Board mapping

| Task state | Board section |
|---|---|
| `Queued` | To do |
| `Blocked` | Blocked (hidden behind filter toggle) |
| `Running`, `Paused`, `Failed` | In progress (with status indicator) |
| `Candidate` (in review) | Review |
| `Candidate` (queued for delivery) | Queued for merging |
| `Delivered`, `Completed` | Done |
| `Cancelled` | Cancelled (hidden behind filter toggle) |

## Origin

A task records where it came from: a [principal conversation](conversations.md#from-a-request-to-a-task), the board's **New task** action, or an owner rule. A task from a conversation reports there. A task from the board or a rule reports to the board and the decision inbox.

## Starting

A task can wait in the queue before it runs. When it starts, Neul pins the requested commit or resolves the selected branch once, records the provisioning intent and allocates the worktree, all before any agent starts.

- Tasks that change files use separate worktrees. A task that only reads inspects a specific revision.
- No two conversations share a checkout with uncommitted changes, and no task writes to the owner's personal clone.

## Running

The lead delegates to other roles and reports evidence and results. Each `impl` worker works in its own worktree and its finished work is integrated into the task's worktree; see [orchestration](../system/orchestration.md#impl-workers-and-integration) for integration, conflict handling and write locking. The owner can send the lead instructions with Queue or Steer from the task detail.

When a revision is ready, it becomes a candidate. Review, the check and delivery follow the rules in [orchestration](../system/orchestration.md#review) and [decisions](../policy/decisions.md).

## Pause and cancellation

- Pause keeps the task's worktree and every `impl` worktree as they are, including untracked files, so the task can resume. Nothing writes to the task's worktree while it is paused.
- Cancellation is explicit and final. Before it, Neul names the worktree it will remove and warns that uncommitted and untracked files will be deleted. A task still in the queue has no worktree, so it gets no file warning.
- When a task finishes, Neul removes its worktree only if nothing is left in it. The check counts ignored files too, so a worktree holding something like `node_modules` is kept, not removed, and the task's activity says so. Cancellation is the only way that removes it regardless.
- To cancel, Neul stops every writer (sending `SIGTERM` to each running shell job's process group, escalating to `SIGKILL` after a grace period), waits up to a bounded timeout for any integration in progress to finish, closes any pending decisions tied to the task as cancelled, verifies which worktrees belong to the task, and removes the task's worktree and every `impl` worktree even if they have uncommitted changes. The task record stays.

## Restart

A crash does not cancel anything. Neul resumes from recorded task and `impl` state without integrating any change twice, and asks the owner instead of resetting files if ownership or an external effect is uncertain; see [recovery](../system/recovery.md#restart). Before any lead or `impl` worker resumes, Neul checks that its model still meets the project's privacy tier; if it does not, the task is paused with a note naming the tier and the model settings, and nothing runs. The same check holds a chat whose command was waiting for a model that no longer qualifies: the command is marked unanswered with the reason, and the next message there is checked again.

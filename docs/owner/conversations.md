# Conversations

## Principal conversations

The owner can open any number of principal conversations. Each is an independent durable session of the principal role, with its own history, turn queue, model and privacy tier. A conversation needs no project and can answer questions or use the harness account's home directory (`~`, outside Neul's XDG managed directories) as a general workspace for reading, writing, and running commands right away.

- Conversations share no context implicitly. One conversation reaches another conversation or a task only through a ref, resolved in the owner's scope, and gets a bounded excerpt back. Memory shared across conversations is not part of the kernel; if it is added later, it will be a plugin whose entries carry a privacy tier.
- Conversations cannot be deleted, so every task's origin stays resolvable. An idle conversation runs nothing and costs nothing.
- The model control offers automatic selection, the default, or any model eligible for the conversation's tier. If the chosen model cannot run, the conversation says so; it does not switch to another model.
- A new conversation starts at the owner's default tier (`public` unless configured otherwise) and raises explicitly to `private` when connecting a private project or higher-tier content; see [privacy tiers](../policy/privacy-tiers.md#conversations).
- Each conversation is a worker for budget purposes, and conversations running at the same time share the same caps.

## From a request to a task

- When the owner explicitly asks for project work, the principal creates a [task](tasks.md) whose origin is the conversation. It does not edit registered project clones (`$XDG_DATA_HOME/neul/projects/`) or task worktrees (`$XDG_STATE_HOME/neul/worktrees/`) directly.
- When the owner sends a follow-up about an existing task linked to the conversation, the principal can forward the instruction (Queue or Steer) to that task's lead rather than creating a duplicate task. If it is ambiguous whether to update the existing task or start a new one, the principal asks first.
- When the request is ambiguous, or the task would raise the conversation's tier, the principal shows a task draft with the project, title and resulting tier. The owner confirms it in one step.
- The task appends its progress reports to the conversation. A report does not start a turn.
- Other conversations can mention the task by ref; mentioning it does not change its origin.
- Similar requests from two different conversations create two tasks. The principal can point out a likely duplicate, but only the owner can link or cancel one.

## Research

Research that needs no worktree uses the same `delegate` subagent mechanism as tasks—delegating a `researcher` worker with `background: true` (tracked via a durable `job:<uuid>` ref) so the conversation stays usable meanwhile.

- The delegated `researcher` worker keeps its own transcript and returns a summary with an artifact ref (`artifact:<uuid>`), so the conversation does not fill up with raw output.
- Its privacy tier is fixed when it starts and cannot be raised; see [privacy tiers](../policy/privacy-tiers.md#delegated-research-and-audits).
- The researcher worker's spend counts as a child of the conversation's worker.
- The conversation list marks a conversation that has a running background job. When the job finishes, Neul sends one notification linking to the conversation and the result.

Research becomes a task only when it has to run something in a repository, such as a build, a benchmark or an experimental branch, or when its result will be committed to a project.

## Sending while a turn runs

Each conversation has its own queue, so a busy conversation does not block the others. While a turn is running, every device offers two send actions:

- **Queue for next turn** holds the instruction until the turn ends. Queued instructions are visible and can be cancelled before dispatch.
- **Steer current turn** delivers the instruction at the next safe tool boundary. It does not interrupt or undo a write already in progress.

- Both devices show which turn received the instruction. If the intended turn has already ended, Neul does not apply the steering to another turn or conversation.
- Each task progress report in its origin conversation offers **Instruct this task**, opening an inline composer labeled with the task title and lead while ordinary chat messages still go to the principal.
- That composer uses the task detail's Queue and Steer actions and the same turn-boundary rules, showing the target task and whether the instruction is queued, awaiting a safe boundary, received, or missed because its intended turn ended.
- Once the task finishes, the report links to its result and the inline composer is closed to new instructions.
- Neither Queue nor Steer replaces Pause or an approval decision.

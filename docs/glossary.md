# Glossary

Artifact
: A stored result, such as a research report, that a ref can point to.

Candidate
: Short for integration candidate: the exact revision proposed for delivery, built against the current target. A check, a review judgment and an owner acceptance each belong to one candidate.

Check
: A run of the project's `checkCommand` on a candidate. Its result is passing, failing or, for a project without a check command, unchecked.

Decision
: A durable question for the owner with a single ID, shown in the inbox, the board, conversations and notifications. The types are listed in [decisions](policy/decisions.md).

Delivery
: How an accepted candidate leaves its task: a merge into the harness-owned clone, a push to a remote, or a pull request.

Harness account
: The dedicated non-root Linux user that runs the server and every tool. Its files live under Neul's XDG Base Directory paths (`$XDG_CONFIG_HOME/neul/`, `$XDG_DATA_HOME/neul/`, `$XDG_STATE_HOME/neul/`, `$XDG_CACHE_HOME/neul/`).

Job
: Background work tracked by ID (`job:<uuid>`), such as a long shell command, a validation run, or a subagent delegated with `background: true`.

Lead
: The worker that runs a task: it delegates to other roles and reports evidence.

Ledger
: The durable append-only record of commands, tool intents, observed results and events kept under `$XDG_DATA_HOME/neul/ledger/`.

Merge queue
: The per-project delivery queue that checks an exact candidate against the current target before merging or delivering it.

Origin
: Where a task came from: a principal conversation, the board, or an owner rule.

Owner
: The one person who owns Neul and signs in with a passkey.

Owner rule
: An automation the owner writes, triggered by an internal event (such as grouped errors) or a built-in schedule (such as a periodic audit or fetch). It records what it would do until the owner enables it.

Plugin
: A modular extension outside the durable kernel, declared with a manifest of capabilities, privacy tier and versioned services.

Principal conversation
: A durable chat with the principal role. The owner can have any number of them.

Privacy tier
: Either `public` or `private`. Data carries a minimum tier and receivers carry a trust tier; see [privacy tiers](policy/privacy-tiers.md).

Project
: A Git repository owned by the harness account.

Queue and steer
: Actions for sending instructions while a turn runs: Queue holds the message for the next turn, and Steer delivers it at the next safe tool boundary.

Receiver
: A model, provider or plugin that data is sent to.

Ref
: A stable typed reference to a project, conversation, task, worker, job, artifact or decision. A ref is an address; holding one grants nothing.

Role
: A Markdown file of instructions: principal, lead, planner, impl, reviewer, researcher or critic.

Self-change
: A change to Neul's own repository. Only the owner can accept one.

Skill
: Instructions a worker loads when it needs them.

Task
: A unit of project work on the board, with one project, one lead, one task worktree and one origin, plus a temporary worktree for each `impl` worker it delegates to.

Worker
: A running agent session with a role, a model and its own cost record. Principal conversations, task leads and their delegates are all workers.

Worktree
: A Git working copy owned by Neul: a task's worktree holds its integrated work, and each `impl` worker of the task has its own while it works.

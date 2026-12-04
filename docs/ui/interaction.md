# Interaction

The web client is a no-build installable Preact, `@preact/signals` and `htm` PWA served directly from TypeScript via Node.js `stripTypeScriptTypes` and a local `/vendor/` import map (zero bundler, no external CDN). The owner signs in with a passkey.

## Navigation

The app has four top-level views: **Chats**, **Board**, **Inbox** and **Settings**. Wide screens show them as a left rail, and narrow screens as a bottom tab bar. Inbox shows the number of pending decisions as a badge.

- On opening, the app restores the last view, or opens the Board if there is no last view.
- A pending decision does not redirect the app. Opening its notification goes straight to that decision.
- On a wide screen, each view shows a list on the left and the selected conversation or task on the right.
- On a narrow screen, the selected item replaces the list. The back action restores the list's filter and scroll position.

## Chats

- The list orders principal conversations by latest activity and offers **New chat**, rename and search. Conversations cannot be deleted; the UI may hide idle conversations from the default list while keeping them reachable by search, ref or origin link, and surfacing them again on new task activity or decisions.
- The list marks a conversation that has a running job.
- The conversation header shows the model, privacy tier, cost, linked tasks and jobs. The model control offers automatic selection or any model eligible for the tier.
- When a request becomes project work, the conversation links to the new task. Its progress reports offer **Instruct this task** in place, including on a phone. The composer names the task and lead before sending and shows delivery status beside the instruction. Ordinary follow-up messages about a linked task can also be forwarded to its lead by the principal.
- [Conversations](../owner/conversations.md) describes queueing and steering.

## Board

- The board uses vertically stacked status sections matching the [board mapping](../owner/tasks.md#board-mapping), each with a count, plus compact project and status filters and a **New task** action.
- The board header names the project, shows its description and offers a manual **Sync** action. For Neul's own repository the description says that changes are checked and need the owner's approval.
- Blocked and cancelled tasks are hidden behind filter toggles. Empty sections that matter for delivery collapse into one line, such as "Nothing in Review or Queued for merging".
- A card shows its title first. Its second line holds the task reference (`#project/task`), the role handoff (`impl → reviewer`), the model, and the latest update with its author, such as "kanban: Blocked by #…" or "impl: Unit tests pass".
- A finished card's latest update is the delivery outcome, such as "Accepted: merged; restart in Settings to apply".
- A task blocked by others says it starts on its own once they finish.
- A blocker appears as a labeled badge that links to the prerequisite task.
- Choosing a project from **New task** shows its [readiness summary](../owner/projects.md#project-readiness), with links to resolve individual items.
- An empty board offers a direct path to a new chat, with no project registration required.

## Task detail

- The header shows status, title, each role with its model and reasoning effort (`lead · opus · medium → reviewer · gpt · high`), the effective privacy tier (`public` or `private`), spend, check state and primary actions; secondary metadata (lead ref, worktree, revision, origin and mentioning conversations) collapses cleanly on narrow screens.
- Before a task starts, the owner can change each role's model and reasoning effort from the header, add blockers, and start it.
- The roster lists every worker that worked on the task by ref (`@lead/4d9f49a3`, `@impl/42d6a978`) with its model, effort and state (running, answered, cancelled), and sums them up, as in "31 subagents, all finished". Spend expands into a per-worker breakdown.
- An `impl` worker's roster entry also shows its worktree and integration state: waiting, integrated, or not integrated (with conflict details when conflicted). Clicking any `impl` ref opens a detail view showing that `impl` worker's diff, conflicting files, commit and transcript, even when its work was not integrated. Two running `impl` workers that changed the same file show an overlap marker.
- A self-change shows its risk notices by category: kernel or tooling files touched and safety tests changed, each as a red rule listing the files; then, quieter, whether applying it requires a server restart.
- Delivery approvals name the action and destination on the button. The delivery result appears in **Activity**, and the origin conversation's completion report links to it. Local merges and completions without delivery also offer **Download `.patch`** and a copyable `git fetch` command. The [delivery rules](../owner/projects.md#delivery) define the details for each outcome.
- **Activity**, **Diff** and **Transcript** tabs follow the header. In **Diff**, selecting lines lets the owner attach inline comments that bundle as structured mentions into a **Request changes** message to the lead. The transcript uses compact outlined tool rows with collapsible output.
- In the transcript, a command that moved to the background shows "backgrounded" with its job ref as a chip (`job/17e1e190`). When the job ends, its outcome ("exited with code 0 after 8s") and the prompt that started it appear under the original row, grouped by a vertical rule, not as separate cards.
- Thinking is a collapsed "Thinking (N words)" disclosure, and a run of more than three tool calls collapses into one line such as "8 tool calls: codemode ×5, read, grep, edit".
- Queue and Steer are available here too and go to the task's lead.
- **Pause** and **Cancel task** are separate actions. Before cancellation, the app names the task's worktree and each `impl` worktree and warns that their uncommitted and untracked files will be deleted. A queued task has no worktree yet and gets no file warning.

## Inbox

- One inbox holds the decisions from every conversation and task—including approvals, uncertain writes, budget caps and `Question` decisions (with optional choices and free-text reply). Each entry links to the task or conversation that opened it, and affected tasks show a waiting-on-owner state until answered.
- A notification links to a pending decision or result. Opening a notification does not approve anything.

## Settings

- Manages model providers, API keys (stored in `$XDG_DATA_HOME/neul/secrets/`) and privacy tiers (`public` or `private`).
- Manages registered projects (sync, check command, delivery mode, optional auto-delivery, remote grants), enrolled passkeys/devices, budget caps, scoped secrets and owner rules.
- Offers a manual **Apply & Restart Neul** button when an accepted self-change needs a server restart.

## Rendering

- Stage 2 renders sanitized Markdown and code blocks; math, Mermaid diagrams and charts are added incrementally afterward ([roadmap](../roadmap.md#later-checks)).
- Rendered content is untrusted, and scripts inside messages never run.

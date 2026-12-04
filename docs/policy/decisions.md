# Decisions

## Command authority

- Neul authenticates the owner and checks scope before it discloses any command result.
- A retry with the same command ID and payload returns the existing outcome and costs nothing more. A different payload under the same ID is a conflict; see [recovery](../system/recovery.md#commands).
- A new command is checked against the expected version, capabilities, privacy tier and configured limits.

## Owner rules

- An enabled owner rule can create scoped tasks in response to internal events (such as grouped errors) or built-in scheduled triggers (cron/interval, such as periodic audits or remote fetches). Each such task records the rule as its origin.
- A new or edited rule records what it would do until the owner enables it. Enabling it does not replay old observations.
- An audit finding on its own never authorizes a fix. When there is evidence, a proposed change and a way to measure success, Neul presents an experiment for the owner to decide on.

## Decision types

Each decision is about one specific thing.

| Decision | Rule |
|---|---|
| Review | The lead records whether a revision meets the task's criteria and which evidence supports that judgment. A reviewer's message does not open an approval on its own. |
| Merge | Neul checks the exact candidate. Passing makes the candidate eligible to merge; it does not force a merge (unless the owner enabled per-project auto-delivery). The owner can attach inline diff comments as mentions in a **Request changes** message or complete without delivery. |
| Unchecked merge | In a project without `checkCommand`, Neul asks once whether to merge the exact candidate, together with the delivery question. The answer is bound to the candidate and base, and Neul asks again if either changes. |
| Self-change | Neul shows the candidate, base, diff, full check, any privacy or capability changes, and whether applying it requires a server restart (code change) or takes effect on the next run (Markdown roles/skills). The owner's acceptance is bound to the candidate and base and lapses if either changes; the lead then decides what further review is needed. A candidate cannot approve its own policy change. Risk notices are grouped: files that touch the kernel or tooling, and changed safety tests, are listed first; restart note follows. |
| Uncertain write | Neul shows the intent, the expected change and the observed state. Keeping the current state closes the decision without another write, and a new edit needs a new read. A matching final hash alone does not prove success. |
| Budget cap | Opened when spending reaches a cap, offering **Raise cap**, **Wait** (auto-resumes on period reset) or **Stop**; see [routing](../system/routing.md#spend). |
| Question | Opened by a task lead via `ask_owner` when ambiguous requirements, product choices or conflicting approaches need the owner's input (delegated subagents report questions to the lead rather than opening inbox items directly). Shows the question, scoped context/refs and optional structured choices plus a free-text reply, marking the task as waiting on the owner until answered once; cancelling the task closes the pending question as cancelled. |

## One ID per decision

- A decision keeps one durable ID across the board, the inbox, every conversation that mentions it, and notifications.
- A late answer from another device cannot replace an answer already recorded.
- Cancelling a task automatically closes any pending decisions tied to that task as cancelled so they disappear from the inbox and cannot be approved afterward.
- While a decision is pending, independent research can continue. Work that depends on the answer waits.

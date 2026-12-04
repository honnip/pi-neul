# Self-improvement

Neul can observe its own runs and errors to propose fixes and improvements as tasks on Neul's own project. Observation never authorizes a change on its own; every resulting change goes through the normal task, check and owner acceptance flow in [orchestration](orchestration.md#changes-to-neul) and [decisions](../policy/decisions.md#owner-rules).

## Audits

Tool-specific code extracts structured summaries, and the server orders and redacts them locally. An enabled audit rule can send eligible task outcomes to a low-cost model, including runs that succeeded but wasted effort, but only if that model's tier qualifies.

- An audit sends the goal, scoped excerpts and tool summaries. It never sends whole transcripts, raw output or secret values.
- The auditor's own activity is excluded, and evidence is deduplicated by event key.
- The auditor proposes observations and never fixes anything on its own.
- Counts stay honest. For example, missing anchors are counted only among distinct calls whose contract required one, stale anchors are counted separately, and missing telemetry stays unknown.
- Related evidence becomes one finding.
- A proposed change is compared with the baseline on comparable tasks, including successful edits, cost and how often the owner had to step in.
- Any resulting change to Neul goes through the normal task, check and owner acceptance.
- A finding worth acting on becomes a proposal task on Neul's own project, opened by the auditor's worker ref (for example `@keeper/cac06c02`) and titled "Proposal: …". Its body states the problem with the evidence counted above, the proposed change and how success will be measured. It waits in To do until the owner starts it.

## Errors

The errors plugin collects errors Neul's own client and server log, and groups them by kind, such as "client: layout" or "server: kernel/agents".

- It works as an owner rule: until the owner enables it, it only records the task it would have opened.
- Once enabled, it opens one fix task per kind, with steps to reproduce the group from its error refs, add a failing test, fix it and run the full check.
- New groups of a kind already being fixed are attached to that task as a comment, at most once an hour, instead of opening another task.
- Error records go through the same redaction and privacy checks as audit summaries.

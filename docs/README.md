# Neul (늘)

Neul is a long-running personal agent for coding and general help. One Node.js process runs it on the owner's Linux server, and the owner uses it through an installable web app. The owner talks to principal conversations and can open as many as they like. Project work runs as tasks on a board and keeps going after the browser disconnects.

## Reading order

Start with the [glossary](glossary.md) and the [principles](principles.md). Then read the owner documents for what Neul does, and the system and policy documents for how it does it. The [roadmap](roadmap.md) is the only record of implementation status.

## Owner

| Document | Contents |
|---|---|
| [First run](owner/first-run.md) | HTTPS host name, passkey enrollment, first model classification |
| [Conversations](owner/conversations.md) | Principal conversations, tasks from requests, background research subagents, sending while busy |
| [Projects](owner/projects.md) | Project sources, default tier, check command, delivery |
| [Tasks](owner/tasks.md) | Task lifecycle, pause, cancellation, restart |

## System

| Document | Contents |
|---|---|
| [Architecture](system/architecture.md) | Stack, durable kernel, refs, plugin and tool contracts |
| [Kernel contracts](system/kernel-contracts.md) | Directory layout, SQLite ledger, ref format, command/event and plugin schemas |
| [Orchestration](system/orchestration.md) | Roles, delegation, review, checks, merge queue, self-changes |
| [Recovery](system/recovery.md) | Command identity, restart, replay |
| [Routing](system/routing.md) | Model catalog, reasoning effort, budgets and spend |
| [Self-improvement](system/self-improvement.md) | Audits, proposal tasks, error grouping |

## Policy

| Document | Contents |
|---|---|
| [Security](policy/security.md) | Host account, authentication, secret store |
| [Privacy tiers](policy/privacy-tiers.md) | Tier definitions and every rule that uses them |
| [Decisions](policy/decisions.md) | Command authority, owner rules, decision types |

## UI

| Document | Contents |
|---|---|
| [Interaction](ui/interaction.md) | Navigation, layout, task detail, notifications |
| [Visual design](ui/visual-design.md) | Palette, type, component styling |

[References](references.md) lists the design sources.

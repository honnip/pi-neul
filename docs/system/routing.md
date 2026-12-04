# Routing and spend

## Model catalog

The catalog lists each model's provider, model ID, privacy tier, price and role-specific ratings. For each role it records first-pass acceptance, cost, sample count and check outcomes.

Neul picks a model for each worker:

1. Filter by privacy tier, capabilities, available rate limit and budget.
2. Choose by role default (or the owner's explicit override). Outcome records (first-pass acceptance, cost, sample count and check outcomes) are collected per role so automated ranking can be enabled later once sufficient data exists.
3. Show the reason for the choice.

Each worker also runs at a reasoning effort, such as low, medium or high, which a role sets by default and the owner can change per role before a task starts. A model that does not support the chosen effort runs at the nearest one it supports, and the task header shows the effort actually used.

If a model the owner named cannot run, Neul says so and does not substitute another. Estimates are kept apart from actual charges, and an unknown price is not recorded as zero.

## Spend

- Neul tracks tokens and cost per worker and adds each child's cost to its parent once.
- Each principal conversation is a worker. Conversations running at the same time share the same budget reservations and caps.
- Caps support global period limits (daily and monthly) plus optional per-task caps.
- Before each concurrent call, the budgets plugin reserves a conservative upper bound (input tokens plus maximum output tokens), then settles the reservation to actual recorded usage when the call finishes—or releases the full reservation if the call fails or is cancelled. Provider rate limits are tracked separately.
- Reaching a cap pauses new dispatch and opens one inbox decision listing the paused conversations and tasks with three actions: **Raise cap**, **Wait** (automatically resumes paused runs when the period resets), or **Stop** (keeps tasks paused and cancels waiting chat commands so nothing resumes unexpectedly).
- Resuming or replaying a completed call is not charged again.

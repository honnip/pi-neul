# Principles

These rules settle cases the other documents do not cover.

## Authority

- One person owns Neul. Agents have roles, not accounts, and act only on authority the owner gives.
- Work needs a direct request from the owner or an owner rule the owner has enabled. A repository event or an audit finding can suggest work but cannot authorize it.
- A new or edited owner rule records what it would have done until the owner enables it.
- Only the owner can accept a change to Neul itself.

## Attention

- The owner can inspect any result without watching each tool call.
- Neul notifies the owner about decisions, failures that need action, and results they can use. Routine progress stays on the timeline.
- A notification links to the decision it concerns and never opens a second one.

## Where work lives

- A question can be answered in a conversation, and the owner can open as many conversations as they want.
- Work that runs in a repository and delivers a result is a task on the board. Conversations stay short, and the work outlives the browser session.

## Evidence

- A lead decides how to review a change. A passing review says nothing about whether tests pass.
- A check result belongs to one exact candidate and does not transfer to another.

## Design

- Prefer a small kernel and useful defaults to a growing list of required settings.

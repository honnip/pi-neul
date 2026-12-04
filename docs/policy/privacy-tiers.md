# Privacy tiers

Data carries a minimum tier, and every receiver (a model, provider or plugin) carries a trust tier. Data goes only to a receiver whose tier is equal or higher.

## Definitions

From least to most trusted:

| Tier | A receiver qualifies when | Data at this tier |
|---|---|---|
| `public` | Its terms are known and may allow retention or training on submitted data | Public or open-source material the owner is fine sending to any classified provider |
| `private` | Its terms exclude training on submitted data (retention for operation or abuse review may remain) | Private material that must not train a model |

The owner assigns each receiver's tier from its current terms, not its brand. When the terms change, the receiver has to be classified again.

## The check

```mermaid
flowchart LR
    P[Project minimum] --> T[Data tier]
    C[Conversation content passed in] --> T
    T --> Q{Receiver tier at least the data tier?}
    Q -- yes --> S[Send]
    Q -- no, or unclassified --> D[Deny and offer a compatible receiver]
```

- Neul compares tiers before every dispatch or transfer, against every receiving plugin, provider and model.
- The same check covers delegated jobs, tool output, ref resolution, audit summaries and fallback routes.
- An unclassified receiver cannot handle `private` work.
- A cheaper model, or one the owner prefers, gets no exception. Neul shows the tier that does not match and offers a receiver that does.
- Redacting a secret is necessary, but the remaining text keeps its tier.

## Projects and tasks

- A project sets the minimum tier for its tasks. Registration preselects `public` for unauthenticated public Git URLs and `private` for every other source, and the owner confirms it in one step; see [projects](../owner/projects.md#privacy-tier).
- A task can raise its tier above the project's minimum but never lower it silently.
- A task starts at the higher of its project's minimum and the tier of any conversation content passed to it.

## Conversations

- A new principal conversation starts at the owner's default tier, `public` unless configured otherwise.
- Reading private project content, opening a `private` ref, or creating a task in a `private` project raises the conversation to `private`.
- Every raise is explicit. A task draft shows the resulting tier, and opening a ref to higher-tier content asks first.
- A conversation's tier never goes down.
- If a task's tier rises above its origin conversation's tier while running, Neul does not append higher-tier report text into the lower-tier conversation; it appends a brief notice linking to the task and offering to raise the conversation's tier.
- If a raise would change which models or plugins the conversation can use, Neul also offers to continue in a new conversation.
- If the conversation's model no longer qualifies, Neul shows the mismatch and offers a model that qualifies.

## Delegated research and audits

- A delegated `researcher` worker's tier is fixed to its parent's tier when it starts (whether run synchronously by a lead or with `background: true` from a conversation), and it cannot raise that tier. Content above that tier is denied, and the result reports the denial.
- An audit rule sends task outcomes only to a model whose tier qualifies; see [self-improvement](../system/self-improvement.md#audits).

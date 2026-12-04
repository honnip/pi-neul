# Projects

Every project is a Git repository owned by the harness account, which keeps its projects under `$XDG_DATA_HOME/neul/projects/` (default `~/.local/share/neul/projects/`) and its worktrees under `$XDG_STATE_HOME/neul/worktrees/`. The owner develops in a separate personal clone. Neul never uses that clone as a task destination and never merges into it.

A project has a name and a one-line description that the board shows under its title.

Registering a project grants no permission to merge or push. Neul's own repository is also a project; its accepted code and configuration stay separate from any task copy that proposes a change.

## Sources

| Source | How it is imported |
|---|---|
| New empty project | An empty repository |
| `https` or `ssh` Git URL | Clone of committed history |
| Server path that is a Git repository | Clone of committed history |
| Server path that is a plain directory | Snapshot |

- A clone skips submodules and LFS content and records them as unresolved. It does not copy uncommitted changes, hooks or local Git configuration.
- A snapshot commits the source's files as the initial commit, leaving out any `.git` directory and any paths the owner excludes. Symlinks that resolve outside the source root are rejected.
- A server path must be readable by the harness account and must lie outside Neul's XDG managed directories (`$XDG_CONFIG_HOME/neul/`, `$XDG_DATA_HOME/neul/`, `$XDG_STATE_HOME/neul/`, `$XDG_CACHE_HOME/neul/`).
- A private Git URL uses a credential from the [secret store](../policy/security.md#secret-store).
- Registration never runs anything from the source or writes to it. During registration, the owner confirms the project's privacy tier and execution trust in one step; see [security](../policy/security.md#host-account).
- Neul records the repository identity, source, task branch, base commit and path.
- Neul supports both SHA-1 (40-hex) and SHA-256 (64-hex) Git repositories, preserving each repository's native object format and never hardcoding 40-character commit hashes.

## Syncing with updates

- For a project cloned from a Git remote, Neul fetches from the remote before starting a task so new tasks branch from current history. The owner can also trigger a manual **Sync** from the project header or Settings.
- For a project imported from a server path, the owner can trigger a manual **Sync** to pull new commits (or re-snapshot) from that source path; Neul still never writes back to the source path.

## Privacy tier

The owner confirms the project's tier (`public` or `private`) during registration, before any model or plugin reads the imported files. Registration preselects `public` for a Git URL that clones without credentials and `private` for every other source. The project's tier is the minimum for all of its tasks; see [privacy tiers](../policy/privacy-tiers.md).

## Check command

A project can set a `checkCommand` that runs format, lint, type and test steps. A project without one produces unchecked candidates, which merge only through an **Unchecked merge** decision. Neul's own repository always needs a check. The rules are in [orchestration](../system/orchestration.md#checks-and-the-merge-queue).

## Project readiness

After registration, the project page shows what the owner can do next. The same summary is available when choosing a project for a task. Each row names the setting the owner can open to resolve it.

| Item | What the owner sees |
|---|---|
| Source | The imported revision, or the step that prevented import. For a private remote, point to its credential setting if authentication failed. |
| Model | Whether any configured model qualifies for the project's privacy tier. In a task draft, use the task's effective tier, including any conversation content passed to it. |
| Checks | The configured check command, or “No check configured.” Configuring a command does not mark a candidate as passing. |
| Delivery | The selected mode and destination. For remote delivery, show whether the required project grant is present. Report unverified remote access as unknown. |

For example, a project with an imported revision and an eligible model can say “Ready for work · PR delivery needs permission.” A missing check command or remote grant still allows work to start. Opening this summary runs no project code and makes no remote changes.

## Delivery

Delivery is a project setting with three modes:

1. Merge into the harness-owned project clone. This is the default.
2. Push the task branch to the project's remote.
3. Open a pull request on the remote.

- By default Neul asks for owner approval on each candidate. For convenience, the owner may enable per-project auto-delivery for local merges or pushes to non-default branches once the project's check passes.
- Pushing to a remote's default branch, unchecked merges and self-changes always require an explicit owner decision for that candidate.
- The owner grants push and pull request delivery for each project and remote separately.
- Each delivery names its source revision and destination. The approval button describes the action, for example “Merge into Neul's server clone (main),” “Push feature/login to origin,” or “Open PR against owner/repo:main.” An unchecked merge also labels the missing check before approval.
- After delivery, the task shows a result card based on the recorded outcome. A local merge names the server clone and branch, states that no remote change was made, and offers a **Download `.patch`** action plus a copyable `git fetch` command so the owner can pull the result into a personal clone. A push names the remote branch and delivered commit. An opened pull request shows its number, link and target branch. Completing without delivery keeps the commit and diff reachable and offers the same `.patch` download and `git fetch` command. A failed or uncertain attempt shows its actual status until the outcome is known.
- The merge queue tests the candidate against the current target. It does not overwrite dirty files or silently replace a target that has moved.

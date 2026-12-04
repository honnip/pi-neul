# Security

## Host account

The server and every tool run as one dedicated non-root Linux user without sudo, separate from the owner's login. Tool calls do not get their own sandbox or VM. Worktrees and capability declarations stop ordinary mistakes, but they cannot contain malicious code running as the same user. Neul runs only code that is trusted with that account's privileges; the owner confirms execution trust together with privacy tier when registering a project.

## Authentication

- The single owner signs in with a passkey (WebAuthn), verified on the server using a pinned WebAuthn library (`@simplewebauthn/server`). [First run](../owner/first-run.md) covers enrollment, extra devices, revocation and recovery.
- Neul binds only to loopback (`127.0.0.1`) HTTP and has no public ingress; remote access goes through `tailscale serve` reverse-proxying HTTPS on the tailnet to loopback, with Neul validating `Origin` and WebAuthn RP ID against its configured public origin.
- `tailscale serve` limits who can reach the server; it does not identify the owner. Reaching the port or holding a ref does not authorize anything.
- Neul protects passkey enrollment, authenticated sessions, event streams and the origin of every command.
- Sessions have a bounded lifetime with sliding renewal and explicit sign-out. Revoking a passkey immediately invalidates all sessions issued for that device. Sensitive actions (enrolling or revoking a passkey, accepting a self-change) require recent passkey re-authentication.

## Secret store

Credentials, API keys and tokens live in `$XDG_DATA_HOME/neul/secrets/` (default `~/.local/share/neul/secrets/`), scoped to the project, remote, role or tool that uses them. Secrets are designed never to enter a model's context:

- Workers receive only the names, paths and brief descriptions of secrets scoped to their project, task and role—never the values. When a lead delegates, a child worker receives at most a subset of the secrets granted to the task.
- For Neul-managed operations (such as Git clone, push or PR delivery), the server injects the credential directly into the process or request. For general shell commands that need a secret, the command reads it at execution time (for example `TOKEN=$(cat "$XDG_DATA_HOME/neul/secrets/gh-token")`) rather than receiving the value in a prompt or tool argument.
- Ordinary file and search tools (`read`, `grep`, `find`, `edit`, `write`) refuse paths under `$XDG_DATA_HOME/neul/secrets/`.
- Before sending tool output to a model or persisting transcripts and ledger entries, Neul redacts all known secret values in the store—along with common encodings such as base64 and percent-encoding—so credentials do not enter model context or logs through accidental output. (Because tools share the harness Linux account, scoping and redaction prevent accidental exposure and cross-project mix-ups rather than isolating hostile code.)
- Having a credential lets Neul reach a remote. Each push still needs the project's delivery grant.
- Notification previews never include credentials or source snippets by default.

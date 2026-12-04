# First run

Neul binds to loopback (`127.0.0.1`) HTTP only and has no public ingress. For remote access over HTTPS on a stable host name, `tailscale serve` terminates TLS on the machine's Tailscale `ts.net` name and forwards to Neul's loopback port, while Neul verifies WebAuthn RP ID and request origins against its configured `--public-origin` (`https://<host>.ts.net`, or loopback origin locally). Passkeys are bound to the host name, so changing the name means enrolling every device again.

## Enrolling devices

1. On first start, with no passkey enrolled, the server prints a single-use enrollment link to its console and refuses every other request.
2. The owner opens the link and registers a passkey.
3. To add a phone or another computer, the owner creates a short-lived link from a device that is already enrolled.
4. From settings, the owner can inspect enrolled devices and revoke any individual passkey except the last remaining one. Revoking a passkey immediately invalidates that device's active sessions.
5. If every passkey is lost, a command run as the harness account prints a new enrollment link.

Reaching the port does not let anyone act or read events; see [security](../policy/security.md).

## Classifying a model

After enrollment, setup guides the owner to add at least one model provider API key (stored in `$XDG_DATA_HOME/neul/secrets/`, default `~/.local/share/neul/secrets/`) and classify the provider's privacy tier (`public` or `private`). New conversations start at `public`, and an unclassified receiver cannot handle `private` work, so no conversation can run until at least one model is configured. A conversation with no eligible model says so and links to Settings.

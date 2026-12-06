---
name: code-review
description: Evidence-based read-only review checklist for correctness, security, and edge cases.
---

- Keep the review read-only. Trace the change through its entry points and verify each requirement against the implementation.
- Check boundary inputs, existing data, and error paths for incorrect results or partial updates.
- Check permission boundaries and verify that secrets are redacted in errors, logs, and returned data.
- Cite exact file names and line numbers. For each finding, explain the triggering conditions and impact.
- Report which checks ran and what they showed. Mark unrun tests as unverified.

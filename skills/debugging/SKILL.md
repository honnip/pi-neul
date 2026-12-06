---
name: debugging
description: Systematic root-cause debugging before proposing edits or rerunning tests.
---

1. Reproduce the failure with the exact command, working directory, and inputs. Record the relevant output.
2. Read the failing lines and tracebacks. Trace the failing value or state back to where it was produced.
3. Inspect the actual inputs and state before changing code. Use a targeted check to confirm the suspected cause before proposing an edit.
4. Make the smallest fix that addresses the confirmed cause. Verify it once with the original failing command and report the result.

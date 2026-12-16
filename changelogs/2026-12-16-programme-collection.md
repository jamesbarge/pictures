# Schedule listing collection and verify publication

**PR**: #888
**Date**: 2026-12-16

## Changes

Collect twice daily outside HTTP requests. Check each active direct venue against actual upcoming writes in a separate read-only run.

Collection skips the ratings wave and limits L-CUT inserts to active feed-only cinemas. Paid fetch credentials and bulk repairs stay out of this job.

## Impact

Fail the check when a branch goes missing, fails, loses writes or reports zero over an existing programme.

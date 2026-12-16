# Schedule listing collection and verify publication

**PR**: #888
**Date**: 2026-12-16

## Changes

Collect twice daily outside HTTP requests. Check each active direct venue against actual upcoming writes in a separate read-only run.

Collection skips the ratings wave and limits L-CUT inserts to active feed-only cinemas. Paid fetch credentials and bulk repairs stay out of this job.

Measure upcoming screenings at the start of the attempt, so a show starting before the watchdog runs still counts. Bound each observation query to 15 seconds.

## Impact

Fail the check when a branch goes missing, fails, loses writes or reports zero over an existing programme.

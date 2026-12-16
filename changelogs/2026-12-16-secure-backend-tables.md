# Restrict three backend tables to server access

**PR**: #887
**Date**: 2026-12-16

## Changes
- Migration `0016_secure_backend_tables.sql` enables row-level security and revokes grants from `PUBLIC`, `anon` and `authenticated` on `daily_picks`, `data_issues` and `enrichment_corrections` in one transaction.
- The Drizzle definitions also enable RLS so schema changes retain the setting.
- Apply the SQL file directly on other Supabase databases after migration 0015. The Drizzle journal stops at 0006.

## Impact
- The backend and service role retain access. The website reads daily picks through the backend. Existing film and screening policies are unchanged.
- Verified client read denials and checked write permissions with `EXPLAIN` without executing writes. Confirmed the server roles could plan the same operations and the live daily picks endpoint returned precomputed picks.

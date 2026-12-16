# Restore complete listing windows and distant dates

**PR**: #890
**Date**: 2026-12-16

## Changes

Use the complete bounded screenings response for Tonight, This Weekend and Reachable. Fetch missing London dates when the home calendar goes beyond the initial fortnight.

Cancel superseded requests, distinguish a failed request from an empty programme and let visitors reveal more dates. Align the inclusive calendar with the exclusive search end date. Remove the silent 100 and 200 row caps on a single film or cinema, keeping the upcoming filter and ordering equal times by ID. Load each film once on the server, and let optional recommendations keep their own cache lifetime. After London midnight, extend the rolling fortnight without hiding dates already loaded.

## Impact

Keep later screenings visible on busy days and make every published date selectable on detail pages.

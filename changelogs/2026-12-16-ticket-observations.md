# Keep sold-out shows visible and label ticket checks

**PR**: #891
**Date**: 2026-12-16

## Changes

Carry explicit availability and its observation time through the programme, film, cinema and festival responses. Keep the Lexi programme intact when a single link is malformed. Preserve Lexi sell-outs, interpret Savoy, Picturehouse and Curzon flags and keep insert, duplicate and conflict updates consistent.

Use the venue as the source of current inventory. Keep links for checking returns, skip last-reported sell-outs when suggesting a showing and exclude sold-out and returns-only screenings from departure advice.

## Impact

A missing status cannot silently reopen a sold-out show.

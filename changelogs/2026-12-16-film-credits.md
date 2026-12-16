# Use venue release credits to separate same-title films

**PR**: #889
**Date**: 2026-12-16

## Changes

Extract the Prince Charles release year, runtime and director from separate Jacro fields. Carry reviewed Close-Up credits only for the matching programme page and title.

A conflicting or undated linked film requires a year-checked lookup. A missing candidate gets a dated record without inferred artwork. A timeout is reported as a failed write.

When Close-Up adds a ticket ID, identify the original screening by its exact calendar key, venue and time. For a retime or retitle, accept the programme URL only when unique on the London day on both sides. Canonicalise the programme page. Flag competing stored rows for review and continue processing the other dates for that film. Keep the internal ID and preserve a dated namesake if the same source later loses its year, including alias lookups.

## Impact

Correct the identity on the next successful observation without a global title merge.

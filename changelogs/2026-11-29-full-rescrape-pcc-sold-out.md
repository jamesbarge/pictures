# Full re-scrape, sold-out PCC shows, decisions re-applied after cleanup

**PR**: #861
**Date**: 2026-11-29

## Changes
- **Data refresh.** First full `npm run scrape:unified` since 2026-11-05. Before → after:
  - 3,651 → 9,320 upcoming screenings
  - 2,881 → 7,701 screenings in the next 30 days
  - 31/31 scrapers OK, 0 failed
  - Firecrawl: 32 pages; Browserbase: 0 sessions
- **Prince Charles sold-out showtimes** (`src/scrapers/cinemas/prince-charles.ts`). The sold-out anchor `a.soldfilm_book_button` now has no `href`. `parseShowtimeLi` returned `null` for it, so every sold-out show disappeared.
  - The parser now uses the film page URL (`.liveeventtitle` href) as the booking URL and keeps `availabilityStatus: "sold_out"`.
  - The source id falls back to the composite `prince-charles-<slug>-<iso>`. The pipeline's ±2-minute Layer 1.5 duplicate check means a show that later becomes bookable updates the same row.
  - A non-sold-out anchor without an `href` is still skipped.
  - New test: `prince-charles-sold-out.test.ts`. It fails without the fix.
- **Second decisions pass** (`src/scripts/run-scrape-and-enrich.ts`). `cleanup:upcoming` rewrites some titles after the first re-apply has run, e.g. "Met Opera Encore 2026-27: Manon" → "Encore 2026-27: Manon" → "2026-27: Manon". On this run the first pass therefore reclassified 0 of 40 saved reclassifications.
  - A new phase, `decisions-post`, re-applies `data/enrichment/manual-decisions.json` after cleanup.
  - Like the sleeper phase, it is idempotent (~10 s) and not checkpointed.
- **L-CUT venue map.** The key `"ibraaz"` became `"ibraaz london"` to match L-CUT's current label. The capture test was updated to the same label.
- **Claude Code enrichment review.** 58 matches and 25 reclassifications were merged into `manual-decisions.json`, which now holds 106 matches and 63 reclassifications:
  - **New releases matched:** In Waves, The Cat in the Hat, Artificial, The Trip to the Northern Lights, An Eye for an Eye, Orwell: 2+2=5.
  - **Previews and re-releases merged into the base film:** Dune re-releases and previews, Coward.
  - **BFI season titles matched:** the Merle Oberon, Hamaguchi and Cronenberg seasons.
  - **Reclassified as `live_broadcast`:** Met Opera, RBO, ballet, panto and Exhibitions on Screen.
  - **Reclassified as `event`:** quizzes, talks and album playbacks.
  - **Coverage:** TMDB 94.1% → 98.2%, poster 98.1% → 99.1%, Letterboxd 56.9% → 60%.

## Impact
- pictures.london listings are current again, with at least 30 days of horizon for 55 of 73 venues. The rest publish less far ahead: the Everyman venues and Electric White City were checked against their own feeds and match.
- Sold-out PCC screenings show on the calendar again.

## Known gaps (follow-ups)
- **Small venues L-CUT doesn't list.** Deptford Cinema (Squarespace JSON), Good Shepherd Studios (Squarespace JSON) and SET Social (events API) each have 1–2 upcoming screenings that only a small first-party scraper would capture.
- **Probably dormant.** Project Loop and Metroland Studios.
- **Stale PCC rows.** About 56 future PCC rows weren't re-seen today. They need a reviewed reconcile pass (`npm run reconcile:plan`).
- **Barbican.** The LIAF titles keep their prefix and lose their tail, and a Young Barbican event isn't on the cinema listing.
- **Firecrawl Hobby rate limit.** It is 11 requests a minute. Close-Up lost its last 3 days to an HTTP 429.

## Follow-up: 30 spot checks and fixes (same day)
- **Spot checks.** 30 venue-days in total (20 independents, 10 chain venues), each compared both ways with the venue's own listings or the API its site calls.
  - Result: 92 of 93 screenings correct.
  - Booking IDs matched exactly wherever the venue exposes them.
  - `api.pictures.london` serves the refreshed rows.
- **Wrong film at the Nickel.** "DIAL CODE: SANTA CLAUSE" (René Manzor, 1989) was being cut to "SANTA CLAUSE" by the generic short-prefix colon rule in `film-title-cleaner.ts`, so it matched The Santa Clause (1994).
  - `dial code` is added to the colon-title allowlist, with a test that fails without the fix.
  - A Nickel re-scrape re-pointed both screenings by source id.
  - They are now matched to TMDB 46959 via `enrich:apply`, and the decision is persisted.
- **The Arzner first-party scraper** (`cinemas/arzner.ts`) runs on the shared Savoy modern-JSON parser.
  - sourceId: `the-arzner-{event.ID}-{perf.ID}`.
  - The registry moves the venue to the Cheerio wave, so L-CUT treats it as report-only. The source-only set is now 6.
  - The live run found 119 screenings; the L-CUT feed had 64.
  - Strand prefixes went into `prefixesToStrip` so those films match TMDB.
  - The 14 superseded `lcut-*` rows were deleted by exact source id after review, and a re-scrape left 0 duplicate times and 0 stale rows.
- **Stale rows** (scraped earlier but absent from today's scrapes). There were 137 across 33 venues.
  - After a fresh all-venue scrape, `reconcile:plan` was reviewed per venue (6 PCC rows were checked against the live page) and `reconcile:apply` run for 31 venues, removing 116 rows.
  - With the 14 Arzner rows, 130 stale rows were removed in total.
  - **BFI excluded.** The second BFI scrape was Cloudflare-blocked, and the Browserbase fallback returned HTTP 402 because the account is on the free plan. The pipeline's LARGE_DROP guard correctly refused the PDF-only result.
  - **8 rows remain:** 5 at BFI, plus 3 at ArtHouse that were re-timed between today's two scrapes.

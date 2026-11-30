# Scrape v2 review fixes: pool sizing, BFI time budget, narrower Firecrawl escalation

**PR**: #880
**Date**: 2026-11-30

## Changes
- **Pool sizing** (`src/lib/jobs/scrape-all.ts`). The new `planScrapeConcurrency(poolMax, override)` sizes both pools to fit `DB_POOL_MAX - 1`. A non-numeric `DB_POOL_MAX` counts as 1. The "no headroom" warning fires only when the plan cannot fit.
  - pool 1–2 (the Vercel admin route default): one venue at a time, independents then chains;
  - pool 6: 4 independents + 1 chain;
  - pool 12 or more: the full 8 + 3 in parallel.
  - `SCRAPE_CONCURRENCY` sets the independents pool, clamped so the total still fits. The run logs the plan it chose.
  - Before this, v2 ran 8 + 3 concurrently whatever the pool size, and on pool 1 that reproduces the 2026-09-20 cascade (25 of 31 venues lost).
- **BFI time budget** (`src/scrapers/cinemas/bfi.ts`). `VENUE_TIMEOUT_MS` moved to `src/scrapers/constants.ts` so the scraper can budget inside the cap.
  - The browser path gets the cap minus 180s (PDF fallback + pipeline; a clean Southbank run took 222s, ~150s of it in the pipeline) minus a 60s health-check margin. That is 360s by default.
  - Runner retries of the same venue run share that budget; it resets only after a full cap has passed. If the budget is smaller than one attempt, the scraper logs it and goes straight to the PDF fallback.
  - Step order is local → Browserbase → local → local. Any step whose worst case (155s local, 185s Browserbase) no longer fits is skipped.
  - Before this, Browserbase ran only after all three local attempts (worst case ~490s), so the cap could fire before the PDF fallback and leave a billed session running.
- **Block detection** (`src/scrapers/fetch/tiered-fetch.ts`). A 403, 429 or 503 is a bot block only with `cf-mitigated` or a challenge page. A 403 also counts when its body is a WAF block page (Cloudflare 1020 "used Cloudflare to restrict access", Akamai "Access Denied … Reference #", Imperva/Incapsula, Sucuri).
  - Close-Up's block (403, `cf-mitigated: challenge`, "Just a moment...") still escalates. It was the only venue that escalated on 2026-11-29.
- **Firecrawl failure handling.** A block page returned by Firecrawl itself stops escalation for the host at once. Transient failures (transport error, timeout, 5xx, 429) stop it after two, so one blip is retried but an outage can't make every page wait ~75s. A Firecrawl 402 (out of credits) stops escalation for every host. On 2026-11-29 a single Firecrawl 429 had turned Close-Up's escalation off for the rest of the run.

## Tests
- `scrape-all.test.ts`: the planner never exceeds `poolMax - 1` (with or without an override), keeps the 8 + 3 shape at 12, and treats a non-numeric pool as 1.
- `tiered-fetch.test.ts`:
  - a plain 403/429 does not escalate, while a Cloudflare-marked 429 and 403 WAF pages (1020, Akamai) do;
  - one transient Firecrawl error retries, two stop the host, and a 402 stops every host;
  - a Firecrawl block page stops the host.
- `bfi-browser-budget.test.ts`: step order, steps skipped when the budget is short, and the budget shared across runner retries.
- **Live check (2026-11-30):** Close-Up still escalated on its Cloudflare 403 and found 41 screenings; BFI cleared Cloudflare on its first attempt (Southbank 486, IMAX 146).
- Suite: 2,461 tests pass.
- Code-reviewed before the PR. All 9 findings (pool override and NaN, transient-retry cost, WAF 403s, shared BFI budget, health-check margin, docs, warning noise) are addressed.

## Impact
- Admin-triggered full scrapes on Vercel no longer overload the single DB connection.
- BFI blocks degrade to the PDF fallback instead of a capped, empty venue run.
- Paid Firecrawl pages are spent only on real Cloudflare blocks.

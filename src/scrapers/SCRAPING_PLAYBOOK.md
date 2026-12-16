# Scraping Playbook

Operational guide for scraper changes and incident response.

## Repertory credits

Prince Charles `/whats-on/` uses `.running-time span` for standalone year and minutes and `.film-info span` for director credits. Ignore dates and durations in marketing copy. Close-Up has no release fields on its calendar. Use `data/enrichment/programme-credits.json` for verified credits keyed to both the official programme URL and title. The JSON `film_url` and day listing link identify the same page, even when TicketSource handles booking. Only the observed screening is reassigned. Match ticket handoffs by exact calendar key first. After a retitle or reschedule, require the programme URL to be unique on that London day on both sides. Compare the canonical page without its trailing slash or query. If both a ticket and a calendar row are already stored, flag a failed write for manual reconciliation. A later missing year cannot override a dated namesake on the same source ID, including original-title aliases.

When a venue supplies a past release year, an undated TMDB link or a namesake more than a year away requires a new match. Missing candidates keep the venue evidence without inferred art. Timeouts count as failed writes. Check the next observation for any unresolved screening.

## When To Update This File
Update this playbook whenever you:
- Change selectors or extraction logic in a scraper
- Change date/time parsing behavior
- Add a new scraper command or runner
- Discover a recurring site-specific failure mode

## Availability observations

Savoy reports `IsSoldOut: "Y"` even on performances with `IsOpenForSale: true`. The sell-out wins. Only an explicit `"N"` with open sales confirms availability. Keep published Lexi sell-outs, using the film link when there is no valid performance link. Fall back to the Lexi homepage if both URLs fail. Continue to exclude closed Lexi events without a sell-out signal. Missing and unknown observations leave stored status and its timestamp untouched. A later positive observation reopens sales. Curzon requires a boolean and Picturehouse requires a numeric 0 or 1.

## Scrape v2: fetch tiers, runner, horizon, Claude review (2026-11-05)
- **Fetch tiers** (`src/scrapers/fetch/tiered-fetch.ts`): `BaseScraper.fetchUrl` tries a direct fetch first and escalates to **Firecrawl** (`/v2/scrape`, `formats: ["rawHtml"]`, `proxy: "auto"`, GB) only on a bot block: 403/429/503, `cf-mitigated: challenge`, or a Cloudflare interstitial `<title>`. JSON endpoints come back wrapped in Chromium's `<pre>`; `unwrapRenderedJson` strips it. Never request Firecrawl's LLM formats (json/summary/extract); the no-hosted-LLM rule applies. Without `FIRECRAWL_API_KEY`, or once `SCRAPE_FIRECRAWL_MAX_PAGES` (default 300) is spent, the original `HTTP <status>` error is thrown unchanged, so Close-Up's challenge classification and the deferred challenge retry behave as before. Scrapers that call `fetch` directly (chains, Lexi, Castle, Coldharbour, JW3, Genesis, Peckhamplex, Cinema Museum) do not escalate; none of them were blocked as of 2026-11-05.
- **Browserbase** (`createRemoteBrowserPage` in `utils/browser.ts`): a hosted Chromium on a GB residential proxy, attached with `chromium.connectOverCDP`, so there is no SDK. BFI uses it once, after all local persistent-profile attempts end in `BlockedByCloudflareError`. Needs `BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID`; capped by `SCRAPE_BROWSERBASE_MAX_SESSIONS` (default 10).
- **Paid-proxy policy changed**: the older "Do NOT add a paid proxy" notes below (Close-Up, BFI) predate this and are superseded. The free paths still run first, every time.
- **Recording**: `scraper_runs.metadata.fetchTiers` counts requests per tier for each venue run, and `proxyUsed` is true when a paid tier served any of them. The run summary has `paidUsage`.
- **Runner** (`src/lib/jobs/scrape-all.ts`): the independents pool (concurrency `SCRAPE_CONCURRENCY`, default 8) and the chains pool (3) start together, so independents never wait behind chains. `DB_POOL_MAX` must exceed 11; use 12.
- **Horizon** (`src/lib/scrape-horizon.ts`): the unified run reports active cinemas whose furthest upcoming screening is under 30 days away. Measured 2026-11-05: The Nickel (64 rows, API ignores paging) and Coldharbour Blue (17 events, 1 page) publish short, and neither is a scraper cap. `/scrape` has Claude Code check each short independent's site to classify it as publishes-short or scraper-short.
- **Claude review**: `npm run enrich:gaps` writes `tmp/enrichment-gaps.json` (screening-weighted coverage and unmatched `film` rows with TMDB candidates). Claude Code writes `tmp/enrichment-decisions.json`; `npm run enrich:apply` dry-runs and applies it. Approved decisions accumulate in `data/enrichment/manual-decisions.json`, and every run re-applies them ("decisions" phase) so merges undone by a re-scrape are redone.

## Programme collection on Actions

On main, `programme.yml` runs at 05:27 and 17:27 UTC. A separate 08:43 and 20:43 UTC check reads completed venue attempts since the latest scheduled start and rows that were upcoming at the start of each attempt. Each observation query has a 15-second deadline. Actions serialises writers. A manual dispatch defaults to `check`. Choose `refresh` only for an approved collection and avoid overlapping a local job. Verify the repository secrets `DATABASE_URL` (current Supabase pooler) and `TMDB_API_KEY` before enabling writes by merging. The job checks the SHA-256 of the public Supabase project reference and TMDB configuration before writing. On a project move, review the fingerprint in the workflow alongside the secret change. No paid fallback keys are supplied.

The job uses the normal direct adapters with five independent and three chain workers and a twelve-connection pool. It limits L-CUT writes to active feed-only venues. Ratings, bulk cleanup, rematching sweeps and deletions are excluded. Only registry IDs and counts appear in the public summary. Inspect failed venues privately in `scraper_runs`. A success with zero rows over an empty calendar is listed as quiet. Missing receipts, partial writes, unexpected zeros or no fresh programme fail the job. The writer reports individual feed-only gaps and fails when none of those venues appear. If Actions itself is disabled, both schedules stop.

To check without writing, run `node --env-file=.env.local --import tsx src/scripts/refresh-programme.ts --check`. Check mode excludes the feed-only venues, which do not produce individual direct-run receipts.

## Shared Rules
- **Resume is not necessarily a one-venue retry**: after a failed scrape phase, only completed scraper entries can be skipped. Checkpointed L-CUT/cleanup/audit phases are honored only as a contiguous prefix of completed phases; if scrape did not complete, these downstream phases rerun. The September 9 checkpoint records L-CUT/cleanup/audit but not scrape, so `--resume` does not mean "only Close-Up runs." Checkpoint age/argument validation can instead trigger a full run. Inspect the checkpoint and startup messages before choosing a retry; do not retry a known source block merely to make the run green.
- **Scrape diff is a comparison, not a mutation ledger** (2026-09-10): `scrape-diff.ts` compares trimmed/lowercased film titles plus UTC instants within the next 30 days. Its unmatched incoming/existing rows do not prove inserts, cancellations or deletions. Raw scraper titles can differ from enriched DB titles, including unsafe sequel matches; inspect identities before drawing conclusions. `scraped_at` means last refresh, not creation. The `RECENTLY_REFRESHED_NOT_MATCHED` warning replaces the misleading `RECENTLY_ADDED_THEN_REMOVED`; null refresh timestamps are unknown, not recent. Legacy result fields `added`/`removed` remain comparison-only. Empty-capture blocking and matching behavior are unchanged.
- **L-CUT parity aliases** (2026-09-10): observed labels `Genesis Cinema`, `Bertha DocHouse`, `Coldharbour Blue`, `Peckhamplex` and `BFI IMAX` resolve to their canonical first-party scraper IDs. The scheduled gap-fill's eight source-only write targets are unchanged; these five are parity/report-only. Keep the real-registry classification and no-write orchestration tests when adding aliases. Supervised CLI `--execute` without `--targets` remains broader and is not a safe verification command.
- **Title decorations and reviewed wrappers are shared by both title paths** (2026-09-26): `TERMINAL_DECORATION_SUFFIXES` and `REVIEWED_WRAPPER_PREFIXES` in `src/lib/title-extraction/patterns.ts` feed both `extractFilmTitleSync` (enrichment) and `cleanFilmTitleWithMetadata` (scraper pipeline). A complete decoration such as `(London Premiere + Q&A)`, `(VHS Screening)` or `(B&W)` is removed as one unit before the generic `+ Q&A` rule, which used to cut it at the plus sign and leave `Casablanca (London Premiere`. Wrappers cover `Relaxed Screening:`, `Senior Community Cinema[ x Partner]:`, `Cine-Real presents`, `LAFS presents` and `Funeral Parade presents`; the scraper also unwraps one pair of quotes left behind a stripped wrapper. Add a new wrapper here only when it names a strand anchored at the start of the title, and add a test to both paths. The paths still differ on release years on purpose: the scraper moves `(1954)` into `extractedYear`, the sync extractor keeps it. The scraper strips `(16mm)`/`(35mm)`/`(70mm)` since 2026-10-04.
- **Festival tags, strand prefixes and season codes live in code** (2026-10-04): 534 upcoming films were unmatched, many because their decoration never reached TMDB. `cleanFilmTitleWithMetadata` now strips festival tags (` FFFL`, ` - LIFF`, `(LPFF)`, `(LoLaFF)`, `(London Breeze Film Festival …` even when unclosed), festival and strand prefixes (`LPFF 2026 Short Session:`, `UKJFF:`, `London Palestine Film Festival 2026:`, `Classroom Cinema:`, `Babykino:`, `Members' Screening:`, `Opening Night:`, generic `<Org> presents:`), format and version notes (`on 16mm`, `(ON 16MM`, `(Re-release)`, `(Theatrical Cut)`, the 4K family, `• 4K Restoration • …`), extras (`+ pre-recorded intro`, `+ Q+A`, `plus Q&A`, `with Live Score`, `- Preview`, bare `25th Anniversary`, `(aka …)`, `(BIA)`), venue part markers (`Liberté (Pt2)`, `Resistance - part1`), `Black History Month 2026:`, `Special Preview of X with Guest Name`, `Ken Russell's The Devils: The Director's Cut`, the glued `UK PREMIEREThe …` and opera season codes (`Met Opera 2026-27:`, `RBO Encore 2026-27:`, bare `2026-27:`). Extras other than `+ intro` count only at the end of the title or before a describing word (`with`, `by`, `presented`, `TBC`), so `Tony Takitani + Talk Radio` keeps its second film. A trailing year after another `(YYYY)` stays in the title: it belongs to the second film of a double bill. The learnings file is gitignored and absent in CI, so a recurring decoration belongs in code with a test. Every rule has a preservation test (`Opening Night`, `Preview`, `30th Anniversary`, `The Odyssey`, `The Meaning of Liff`, `Mockingjay - Part 2`, `Che - Part 2`, `Kill Bill: Vol. 2`, `Lee Cronin's The Mummy`), and the 534 titles of that day are a fixture for an idempotency test. Canonical part naming (`- Part 2`, `: Part Two`) is the film's identity and stays; a possessive credit is only dropped with a director's cut, because TMDB keeps some (`Lee Cronin's The Mummy`). Rejected on purpose: `• Double Feature` (it exposed the second film's year as the hint for a double bill). Known limitation: once a prefix is stripped, the old two-word colon heuristic can still cut a title's own main title (`presents Dawson City: Frozen Time` → `Frozen Time`), the same thing it already does to the bare title.
- **Colon suffixes that only describe the screening** (2026-10-16): `SCREENING_NOISE_COLON_SUFFIX` strips a colon suffix of two or more screening words (ordinals, 4K, 16/35/70mm, VHS, IMAX, anniversary, restoration, restored, remastered, uncut, roadshow, tour, marathon, screening, premiere, joined by an optional `and`/`&`) before the two-word colon heuristic runs, so `Short Cuts : 35mm Roadshow Tour` keeps `Short Cuts` and `Dracula: 4K Restoration (1931)` keeps `Dracula`. One word is a possible title and survives (`Film Club: Restoration`). The franchise list now also keeps `Halloween III:`, `Halloween H20:` and an exact `Dracula:`, `Elvis:` or `Evangelion:` whole, so a venue season literally called `Elvis:` would stay whole too. The colon heuristic itself is unchanged; the durable fix (try TMDB with the full title before splitting) is deferred.
- **Season subtitles and the Trans Awareness dash** (2026-10-25): the short-name colon heuristic no longer replaces a title when the right side is `Series`/`Season` plus a number (digits or one–twelve). `Heated Rivalry: Season One All-Dayer` stays whole; `Mystery Strand: Carrie` still becomes `Carrie`. `Halloween III: Season of the Witch` was already kept by the franchise list. A spaced dash now peels the same strand as the pipe form: `Ponyboi - Trans Awareness programme 2026` → `Ponyboi`, and `programmeStrandNote` copies `Trans Awareness programme 2026` into `eventDescription` when the scraper left it empty. BFI's `bfiDirectorCredit` drops a director equal to the raw listing or containing `:` or `+`, so `Be My Baby + intro by programmer Anton Bitel` is an intro, not a credit. A comma-separated stats line still yields the name.
- **Named preview and festival prefixes** (2026-10-24): `cleanFilmTitleWithMetadata` strips `BFI IMAX exclusive preview:`, `exclusive preview:`, `Special preview:` (colon required, so `Special Preview of Fatherland` still uses the earlier "preview of" rule) and `Women and the World Festival:` only. There is no general `X Festival: Y` strip: `Sundance Film Festival: The First 25 Years`, `Dracula: Prince of Darkness` and `Dune: Part Two` stay whole. `listingEventNote` copies just those four prefixes into `eventDescription` when the screening has none. The BFI scraper still stores the prefixed string as `filmTitle` so its source id stays stable; the pipeline cleaner is what matches the film. A BFI director equal to the raw title, or containing `:` or `+`, is dropped in `bfi.ts` (the shared metadata parser is left to draft #829).
- **The film cache also answers to original titles** (2026-10-04): `initFilmCache` indexes each film under `normalizeTitle(original_title)` too, so a venue listing `Le Boucher`, `Festen` or `Minotaure` finds the row TMDB titled `The Butcher`, `The Celebration` or `Minotaur`. A title key always wins, an alias two different films share is indexed for neither, and a film with a blocklisted TMDB id gets no alias. On 2026-10-04 that added 677 aliases. Known risk: an alias can catch a different film of the same name that has no row yet (`Hanabi`, the original title of the 2026 `Fire Flower`, would also catch Kitano's `Hana-bi`). The same is true of any title key when the scraper sends no release year.
- **The film cache picks namesakes by release year** (2026-10-16): `FilmCache.namesakes` keeps every film under a normalized title, and `lookupFilmInCache(cache, title, scraperYear)` returns the one closest to the scraper's release year, within a year; screenings are grouped by title plus that year, so one venue can show both versions. Only a year before the current one counts (`releaseYearHint`), because many scrapers send the screening year, and a decoration year (`(2025 Re-release)`) never picks a namesake. When every cached namesake disagrees, `getOrCreateFilm` asks TMDB with that year and accepts the match only if its year agrees (`requireYearAgreement`), a missing candidate keeps a dated unresolved film and an 8-second timeout reports a failed write. A listing with no year gets the namesake with the most upcoming screenings, then TMDB data, then load order: the film the title already resolves to. Never switch this to "newest" or "first created": measured on 2026-10-16 those moved 12 and 43 titles (Picturehouse's Blade, 38 chain Nutcracker screenings). On 2026-10-16 this moves PCC's Heat, Tenet, Blue Velvet, Possession and Halloween off the 1972, 2026, 2011, 2012 and 2007 namesakes; Everyman and Picturehouse send no year and keep their current matches; their default follows once year-sending venues have moved. Riverside now sends year and director from its feed (`riversideFilmMetadata`), so its Hammer `Dracula` (1958) stops landing on Radu Jude's 2025 film.
- **Current GB releases unlock ambiguous new titles** (2026-10-04): the ambiguity gate needs a year for a single-word title, and year discipline drops any current-year hint, so `Digger`, `Verity` and `Pressure` could never match from a chain. `matchFilmToTMDB` now accepts the match when exactly one film in TMDB's GB `now_playing` + `upcoming` lists has that exact title (or original title), within a year of any year hint, and not blocklisted. Only first-run venues opt in (`allowsCurrentReleaseMatching`: programming focus has `mainstream` and not `repertory`), so a bare `Frankenstein` at a repertory venue never attaches to a new release; the pipeline also takes a past release year from behind a decoration (`Frankenstein (1931) on 35mm`). It records `match_strategy = "current-release"` at confidence 0.75. `TMDBClient.getCurrentReleases()` caches the dozen pages for six hours per process. Zero or several namesakes keep the skip.
- Always capture full time strings including AM/PM context.
- If a time is `1-9` with no AM/PM, default to PM.
- Treat times before `10:00` as likely parse errors and log warnings.
- Use `src/scrapers/utils/date-parser.ts` for shared parsing behavior.
- Dates passed to `combineDateAndTime()` must be UTC-midnight dates from `parseScreeningDate()` or `Date.UTC(...)`; `date-fns/parse()` returns runtime-local midnight and can shift the screening to the previous day when `combineDateAndTime()` reads UTC components.
- **Yearless dates resolve against today's Europe/London calendar DAY, not the reference instant** (fixed 2026-09-09). `parseScreeningDate("Wednesday 9th September")` keeps the current year all day; only a genuinely earlier calendar day rolls to next year. The old check compared the reference instant with the parsed day's UTC midnight, so from 00:00 onwards *today* looked past: a listing read at 17:00 on 9 September resolved to 2027 and the 90-day horizon then discarded that day's screenings. Worst at New Year's Eve, which jumped a full year. If you add a date format, route it through `parseScreeningDate()` rather than re-deriving a default year from `referenceDate.getFullYear()` — that is host-TZ dependent.

- **Never use `new Date(year, month, day, hours, minutes)` to construct screening datetimes.** That ctor interprets numeric args as the runtime's local timezone, which silently produces +1h offsets during BST when the scraper runs under `TZ=UTC` (cron, CI, container). Always call `ukLocalToUTC(...)` from `utils/date-parser.ts` — it builds UTC explicitly and applies BST. Same goes for `parseUKLocalDateTime()` for ISO-like strings without a timezone suffix.
- After fixing time parsing bugs, verify and clean bad historical screenings (`00:00-09:59`) only when confirmed wrong.
- **`BaseScraper.healthCheck()` retries** (2026-05-15): 3 attempts, 10s timeout each, 4s backoff between attempts. Fast-fails on 4xx (contract issue), retries on 5xx + network errors. Subclasses can override for cheaper/different checks (e.g. Curzon HEADs the API endpoint with a 401-is-healthy contract). Background: Close-Up was failing 33% of runs at 03:17-03:21 UTC because of brief nightly-maintenance windows.
- **Do not turn fetch/parse exceptions into successful empty results.** A valid zero-screening chain venue must remain present in the returned `Map` with `[]`; a failed venue must be omitted and recorded in `venueErrors`. The shared runner marks any requested venue missing from the result map as failed. Multi-page independent scrapers must throw when any required page fails so partial coverage is not persisted as a successful run.
- **Time provenance (plan 010, 2026-06-12; extended 2026-09-10)**: `RawScreening.timeSource` tells the validator what kind of clock it is looking at. It answers TWO separate questions and they must not be conflated. **(1) Can this clock carry an AM/PM error?** Only text parsing can, so both `"iso"` and `"local-24h"` turn `suspicious_time_early` (<10:00) into warn-not-reject. **(2) How far ahead may this source publish?** That is a property of the venue's programming, not of the clock format, so **only `"iso"`** raises `too_far_future` from 90 to 180 days — the chains' API feeds genuinely carry long-lead event cinema (Met Opera 2026-27). `"local-24h"` keeps 90. Unset means `"text"`: full strictness, because a bare 1-9 hour may really be PM. `"iso"` set by: Curzon (Vista API), Picturehouse (API), Everyman (boxofficeapi), Rich Mix (Spektrix `startUtc`), Castle/Castle Sidcup (`data-start-time`), INDY. `"local-24h"` set by: **BFI IMAX only** — its structured clock column, gated per-venue on `clockFormatVerified` and per-field on an anchored range check. **BFI Southbank is NOT set**: its format is unverified (Cloudflare blocked two captures on 2026-09-10). See the BFI section. **Never label a local wall clock `"iso"` to get past an early-time rejection — that silently doubles the venue's date horizon.**
- **Runtime capture (plan 006, 2026-06-12)**: when a source exposes the film's runtime, forward it as `RawScreening.runtime` (minutes) — the TMDB matcher uses it to reject junk stubs and penalize wrong-era matches. Always pass the raw value through `sanitizeRuntime()` (`src/scrapers/utils/metadata-parser.ts`): coerces numeric strings, guards to the 1–600 minute band, returns `undefined` otherwise. Currently emitted by Rio, ICA, Garden Cinema, and Curzon. Caveat: venue runtimes may include event padding (intros/Q&As). Padding within 30 min is tolerated; beyond that the matcher applies a −0.15 confidence penalty, which strong matches (e.g. exact-year classics) usually survive but borderline ones may not. An asymmetric tolerance (venue-above-TMDB is padding, venue-below-TMDB is a wrong-film signal) is a candidate plan-005 scoring follow-up.

## sourceId Schemes (plan 009, 2026-06-12)

`screenings.source_id` is the stable per-row dedup key behind the partial
unique index `(cinema_id, source_id) WHERE source_id IS NOT NULL`. The
pipeline is upsert-only — rows that vanish from a source are never deleted —
so **changing a scraper's sourceId scheme strands every existing row as a
phantom**. This table is what makes the next scheme change detectable.

Rules:
- Every scraper must set `sourceId` on **every** emitted `RawScreening` —
  unconditionally (no regex-miss `undefined` paths).
- Prefer an upstream booking-system id; otherwise derive a deterministic
  composite (`{prefix}-{slugify(title)}-{datetime.toISOString()}` using
  `slugify` from `src/scrapers/utils/url.ts`). Derived ids change when the
  source retitles or moves a screening — that is expected, and the reconcile
  sweep cleans the strays.
- **If you change any scheme below, you MUST update this table and run the
  reconcile sequence for that cinema in the same session:**
  scrape venue once → `npm run reconcile:plan -- <cinemaId>` → review →
  `npm run reconcile:apply -- <cinemaId>`. Otherwise every pre-change row
  becomes a permanent phantom.

| Scraper (file) | cinema_id(s) | Scheme | Key source |
|---|---|---|---|
| Curzon (`chains/curzon.ts`) | `curzon-*` | `curzon-{showtime.id}` | Vista OCAPI showtime id |
| Picturehouse (`chains/picturehouse.ts`) | `picturehouse-*` | `picturehouse-{venue.id}-{ShowTime.SessionId}` | API SessionId |
| Everyman (`chains/everyman.ts`) | `everyman-*` | `everyman-{venue.id}-{showtime.id}` | boxofficeapi showtime id |
| BFI (`cinemas/bfi.ts` → `bfi-pdf/bfi-source-id.ts`) | `bfi-southbank`, `bfi-imax` | `bfi-{cinemaId}-{titleSlug}-{screen}-{ISO}` | derived, path-agnostic across Playwright/PDF (PR #640) |
| Barbican (`cinemas/barbican.ts`) | `barbican` | `barbican-{YYYY-MM-DD}-{HHMM}-{titleSlug}` | derived |
| Phoenix (`cinemas/phoenix.ts`) | `phoenix-east-finchley` | `phoenix-{titleSlug}-{ISO}` | derived |
| Electric (`cinemas/electric-v2.ts`) | `electric-portobello`, `electric-white-city` | `electric-{screeningId}` | site JSON screening key |
| Lexi (`cinemas/lexi.ts`) | `lexi` | `lexi-{film.ID}-{perf.ID}` | Savoy modern-JSON perf ids (NOT Admit One — corrected 2026-07-14) |
| Regent Street (`cinemas/regent-street.ts` → `platforms/indy.ts`) | `regent-street` | `regent-street-{showing.id}` | INDY GraphQL showing id (circuit 19 / site 85) |
| Chiswick (`cinemas/chiswick.ts` → `platforms/indy.ts`) | `chiswick-cinema` | `chiswick-cinema-{showing.id}` | INDY GraphQL showing id (circuit 56 / site 170) |
| Rich Mix (`cinemas/rich-mix-v2.ts`) | `rich-mix` | `richmix-{inst.id}` | Spektrix v3 API instance id (scheme changed 2026-07-13 with the API rewrite; no reconcile needed — 0 upcoming rows existed, old WP endpoint dead since site restructure) |
| JW3 (`cinemas/jw3.ts`) | `jw3` | `jw3-{inst.id}` | API instance id |
| Castle (`cinemas/castle.ts` → `castle-calendar.ts`) | `castle` | `castle-{perfId}` | Jacro perf id |
| Castle Sidcup (`cinemas/castle-sidcup.ts` → `castle-calendar.ts`) | `castle-sidcup` | `castle-sidcup-{perfId}` | Jacro perf id |
| Rio (`cinemas/rio.ts` → `platforms/savoy.ts`) | `rio-dalston` | `rio-dalston-{event.ID}-{ISO}` | Savoy modern-JSON event id + datetime |
| Prince Charles (`cinemas/prince-charles.ts`) | `prince-charles` | `{perfId}` (bare digits from `booknow/(\d+)`); fallback `prince-charles-{titleSlug}-{ISO}` | Jacro perf id; derived fallback added 2026-06-12 so sourceId is never undefined. Bare-digit primary kept deliberately — prefixing would strand all existing rows |
| ICA (`cinemas/ica.ts`) | `ica` | `ica-{titleSlug}-{ISO}` | derived (lowercase, whitespace→dash, punctuation kept) |
| Genesis (`cinemas/genesis.ts`) | `genesis` | `genesis-{perfCode}` | site perfCode |
| Peckhamplex (`cinemas/peckhamplex.ts`) | `peckhamplex` | `peckhamplex-{titleSlug}-{ISO}` | derived; identical whether the film came from `/films/out-now` or `/films/coming-soon`, so the two listings cannot double-insert |
| Nickel (`cinemas/nickel-v2.ts`) | `the-nickel` | `nickel-{item.id}` | API item id |
| Garden (`cinemas/garden.ts`) | `garden` | `garden-{slugify(title)}-{ISO}` | derived |
| Close-Up (`cinemas/close-up.ts`) | `close-up-cinema` | `close-up-{show.id}-{ISO}` (embedded JSON), `close-up-search-{ISO}-{titleSlug}` | JSON show id; derived on the search-page path. `close-up-html-*` was retired 2026-09-20 — the homepage listing is a title lookup now, not a screening source. |
| Bertha DocHouse (`cinemas/bertha-dochouse.ts`) | `bertha-dochouse` | `bertha-{ticketId}` | ticket id (`BLO1-XXXXXX`) |
| Cinema Museum (`cinemas/cinema-museum.ts`) | `cinema-museum` | `cinema-museum-{ev.uid}` | ICS event uid |
| Ciné Lumière (`cinemas/cine-lumiere.ts`) | `cine-lumiere` | `cine-lumiere-{titleSlug}-{ISO}` | derived (lowercase, whitespace→dash, punctuation kept) |
| ArtHouse Crouch End (`cinemas/arthouse-crouch-end.ts`) | `arthouse-crouch-end` | `arthouse-{titleSlug}-{ISO}` | derived (lowercase, whitespace→dash, punctuation kept) |
| Coldharbour Blue (`cinemas/coldharbour-blue.ts`) | `coldharbour-blue` | `coldharbour-{event.id}` | API event id |
| Olympic (`cinemas/olympic.ts`) | `olympic-studios` | `olympic-{bookingId}-{ISO}` | booking id from URL (`""` when absent; ISO keeps it unique) |
| David Lean (`cinemas/david-lean.ts`) | `david-lean-cinema` | `david-lean-{eventId}` | TicketSolve event id (since 2026-10-04; before that `david-lean-{titleSlug≤30}-{ISO}`, derived) |
| Riverside (`cinemas/riverside-v2.ts`) | `riverside-studios` | `riverside-{event.id}-{perf.timestamp}` | event id + perf timestamp |
| Ibraaz (`cinemas/ibraaz.ts`) | `ibraaz` | `ibraaz-{slug}-{ISO}` | derived; slug from the event page's canonical URL, percent-decoded so it matches the raw-Unicode listing link |
| L-CUT gap-fill (`scripts/lcut-gapfill.ts`) | multiple (real venues, incl. `horse-hospital`, `good-shepherd-studios`, `project-loop`, `deptford-cinema`, `metroland-studios`, `set-social-peckham`) | `lcut-{lcutMongoId}` | L-CUT API film id (`https://lcutlondon.com/api/films/date/DD-MM-YYYY?page=N`) |

### Phantom reconcile (`src/scripts/reconcile-phantom-screenings.ts`)

Generalized, default-dry sweep for rows the source no longer lists. It
**supersedes the one-off `src/scripts/_bfi_reconcile.ts`** staging script
(untracked; delete it when encountered — its logic now lives here,
parameterized per cinema). Unlike the BFI one-off it does not scrape: run the
venue's scraper first, then reconcile while the run is < 2h fresh.

- `npm run reconcile:plan -- <cinemaId>` — prints every doomed row; no writes.
- `npm run reconcile:apply -- <cinemaId>` — deletes the planned rows.
- Hard guards (all enforced, unit-tested pure functions): single registry-known
  cinema per invocation; successful `scraper_runs` entry completed < 2h ago
  AND with a non-zero screening count (an empty "success" scrape is refused,
  never overridable); candidates limited to `datetime >= now()` AND
  `scraped_at < run start` AND `datetime <= scrape horizon` (the latest
  datetime the run actually refreshed — stale rows beyond demonstrated
  coverage are printed as EXCLUDED, never deleted); re-guarded inside the
  DELETE; refusal above a 40% deletion cap (`--force-large` overrides with a
  red warning); batched (100) deletes in a single transaction.
- Limitation: accepts canonical registry cinema IDs only — rows under legacy
  cinema IDs are not swept.

## Health & Flakiness Detection
The `/scrape` slash command runs read-only detectors against `scraper_runs`: three in pre-flight (`detectSilentBreakers`, `detectFlakyCinemas`, `detectYieldDrop`), plus `detectYieldDeltaSinceBaseline` and `detectStaleCinemas` in the post-run report.
- **`detectSilentBreakers`** (`src/lib/scrape-quarantine.ts`) — Prowlarr-pattern: flags cinemas with ≥N *consecutive* `success+0` runs.
- **`detectFlakyCinemas`** (same file, added 2026-05-15) — ratio-based: flags cinemas whose last `lookback` runs have ≥X% `success+0` or `failed`. Catches alternating empty/non-empty patterns that the consecutive detector misses. Default thresholds: `emptyRatioWarn=0.3, emptyRatioCritical=0.5, failedRatioWarn=0.3, failedRatioCritical=0.5, minRuns=4, lookback=10, maxAgeDays=30`. Implemented as a single windowed SQL (ROW_NUMBER OVER PARTITION).
  - `lookback` is a *count* window, so on its own it spanned a low-volume cinema's whole lifetime and fixed failures never aged out (Cinema Museum read 38% flaky off three June failures fixed on 2026-06-12 by PR #671, out of 8 lifetime runs). `maxAgeDays` is applied **inside** the ranking CTE, before `ROW_NUMBER()`, so out-of-window runs cannot consume a `lookback` slot. Effective window is `min(lookback, runs in the last maxAgeDays)`, which makes `minRuns` a recency gate too.
  - `detectYieldDrop` and `detectYieldDeltaSinceBaseline` still have no age bound (see below).
- **`detectYieldDrop`** (same file, added 2026-05-15) — compares recent avg `screening_count` against a trailing baseline. Catches "success+low-but-non-zero" regressions that look healthy to the other two detectors (e.g. BFI PDF parser silently dropping one venue's screenings — 200 → 30). Default thresholds: `recentWindow=5, baselineWindow=20, minBaselineAvg=20, dropRatioWarn=0.5, dropRatioCritical=0.3`. Only considers `status='success'` rows so failures/empties don't pollute the math.
  - **Known gap (unfixed):** no age bound, and because it skips non-success rows the "recent" window can be arbitrarily old. Measured 2026-08-09: Rich Mix's recent window reached back 54.7 days against a baseline reaching 71.7 days; BFI IMAX/Southbank 23.7 days against 59. It fires on nothing today, but do not read its output as "recent".
- **`detectYieldDeltaSinceBaseline`** — post-run "current vs 7-day mean" surfacer. **Known gap (unfixed):** its `latest` anchor is the most recent successful run *of any age*, while the report header says "in latest run". Measured 2026-08-09: it treated 20-day-old runs as "latest" for Phoenix, Rich Mix, Bertha DocHouse and Chiswick.
- Pure analyzers: `analyzeRunsForFlakiness(runs, thresholds)` and `analyzeYieldDrop(successRuns, thresholds)` — DB-free, unit-testable, internally sort by `startedAt` DESC so callers may pass any order.

## Primary Entrypoints
- Unified CLI: `src/scrapers/cli.ts` (`npm run scrape -- <slug>`)
- Scraper registry: `src/scrapers/registry.ts` is the single source of truth for orchestrator tasks and the unified CLI. Add new scrapers there; use `cliAliases` only to preserve established CLI slugs.
- Pipeline orchestration: `src/scrapers/pipeline.ts`
- Base contract: `src/scrapers/base.ts`
- Shared runner helper: `src/scrapers/runner-factory.ts`

## Scraper Families
- Chains (multi-venue): `src/scrapers/chains/`
- Independent cinemas: `src/scrapers/cinemas/`
- Season scraping: `src/scrapers/seasons/` (one runner, `run-seasons.ts <venue>`, behind the five `npm run scrape:<venue>-seasons` scripts)
- BFI PDF import flow: `src/scrapers/bfi-pdf/`

## Change Checklist
1. Confirm extractor output against live source pages.
2. Run targeted scraper command(s) for affected cinemas.
3. Validate saved DB values (not just screening counts).
4. Check times are sensible (mostly `10:00-23:59`).
5. Add/update tests when parser logic changes.
6. Record site-specific notes below.

## Date Parser Notes
- **Olympic (2026-06-09):** Date labels are parsed through `parseScreeningDate()` before combining with UK-local times. Do not reintroduce `date-fns/parse()` for these paths. (David Lean was on this list until 2026-10-04; it now reads offset-bearing ISO instants from TicketSolve, cross-checked with `parseUKLocalDateTime()`. Phoenix moved to Savoy JSON `StartDate`/`StartTime` the same day.)
- **Genesis (2026-06-09):** Time labels use `parseScreeningTime()` so ambiguous `1:00-9:59` values default to PM.
- **Close-Up (2026-06-09):** Search-page date-only values are UTC-midnight dates; combine them with `ukLocalToUTC()` using UTC date components.

## Site Note Template
Use this format when recording cinema-specific quirks:

```markdown
### <Cinema Name>
- Source URL pattern:
- Scraper file:
- Date/time format:
- Key selectors:
- Known pitfalls:
- Last verified (YYYY-MM-DD):
```

## High-Impact Sources (Current)
### BFI
- Scrapers: `src/scrapers/cinemas/bfi.ts` (**Playwright single-wide-search — PRIMARY, working as of 2026-05-30**), `src/scrapers/bfi-pdf/` (PDF importer — **fallback only**)
- Manual run: `npm run scrape:bfi` (Playwright path, both venues via `cli.ts` + runner-factory; `npm run scrape:bfi -- imax` for one venue). `npm run scrape:bfi-pdf` still runs the PDF importer directly if ever needed.
- Date/time format: structured columns from the embedded `searchResults` array — feed `[11]`/`[10]`/`[9]` + `HH:MM` from `[8]` straight into `ukLocalToUTC`. 24h times, no AM/PM ambiguity.

- **✅ CORRECTION (2026-05-30): the Playwright path WAS NOT impossible. The prior "needs a paid proxy (ScraperAPI)" conclusion was WRONG — caused by (a) firing many navigations per session and (b) a parser bug.** The single-wide-search stealth method below works headless from a local IP, both venues, every run. No proxy, no paid service. `SCRAPER_API_KEY` / ScraperAPI is NOT used and NOT needed.

- **The winning method — ONE navigation per venue, large `page_size`:**
  - The site is AudienceView "Online" (Vista Classic), server-rendered `.asp`, no JSON/XHR API. Data is inline in the HTML as `searchNames : [...97 col names...]` + `searchResults : [ [...], ... ]` (object-literal properties — **colon-assigned, NOT `= ...;`, and NOT window globals**; `window.searchResults` is `undefined`). Parse by bracket-matching the array out of `await page.content()` — see `parseSearchResultsArray()` in `cinemas/bfi-parse.ts` (pure, unit-tested). A non-greedy regex fails on the nested arrays; walk to the matching `]`.
  - **Date-range search URL with a big page size returns the WHOLE window in page 1 (`totalPages=1`):**
    `default.asp?doWork::WScontent::search=1&BOparam::WScontent::search::article_search_id=<GUID>&BOset::WScontent::SearchCriteria::search_from=DD/MM/YYYY&BOset::WScontent::SearchCriteria::search_to=DD/MM/YYYY&BOset::WScontent::SearchResultsInfo::page_size=2000`
    GUIDs: Southbank `25E7EA2E-291F-44F9-8EBC-E560154FDAEB`, IMAX `49C49C83-6BA0-420C-A784-9B485E36E2E0`.
  - **Why ONE navigation matters (this was the prior agent's mistake):** the search GET on the allowed `default.asp` path passes Cloudflare cold (HTTP 200, real title "Search results | BFI Southbank", full `searchResults`). But the fingerprint/IP reputation degrades after the FIRST navigation — verified live 2026-05-30: nav 1 (page_size=500) passed with 500 rows; nav 2 (`current_page=2`) AND nav 3 (page 1 again) BOTH returned `title="Just a moment..."`. So **do not paginate** (the old weekly-chunked / per-page approach = 6-12 navigations = guaranteed mid-session block). Instead set `page_size=2000` so all results land on page 1 in a single navigation. `totalPages=1` confirms full coverage.
  - **Implementation:** for each venue, open a FRESH `createPersistentPage(<unique-per-run profileKey>)` (timestamped userDataDir → always cold), navigate once to the wide-search URL, `waitForCloudflare(page, 60)`, extract + bracket-match `searchResults`, map rows, filter by column `[2]`. Retry up to 3× with fresh cold contexts + 10s/30s/60s backoff if the (transient) IP-reputation block hits. Each retry cleans its `/tmp` profile dir. Between the two venues a fresh context isolates Southbank's nav from IMAX's.
  - **Authoritative column indices (from `searchNames`, verified against live data 2026-05-30):** `[2]` type = venue — **`"BFI Southbank"` and `"IMAX"` (NOT "BFI IMAX" — the bare string `"IMAX"`; filter on this)**; `[5]`/`[6]` = film title; `[7]` start_date = "Saturday 30 May 2026 20:30" (UK local); `[8]` time = "20:30"; `[9]`/`[10]`/`[11]` = day / month (**0-indexed**) / year; `[15]` availability_status; `[18]` additional_info = booking/article URL of the form `default.asp?doWork::WScontent::loadArticle=Load&BOparam::WScontent::loadArticle::article_id=<GUID>&...context_id=<GUID>` (the `loadArticle=Load` token is the work ACTION, **not** an id — extract `article_id=`/`context_id=` for a stable sourceId, never `loadArticle=`); `[63]` = "Southbank - NFT3" (screen); `[64]` = "Screen NFT3".
  - **sourceId scheme:** `bfi-<cinemaId>-<articleId-or-titleslug>-<datetime.toISOString()>`. Article-id keeps it stable across re-scrapes; datetime keeps it unique per screening. Re-runs UPDATE in place via the (cinema_id, source_id) partial unique index — verified idempotent (run 2: Southbank 484 updated/28 added, IMAX 94 updated/0 added).
  - **Non-film filter:** building tours (e.g. "BFI Southbank and BFI IMAX Tour" @ 09:45) appear in the same feed — `isNonFilmEvent()` drops `/\btour\b/i` plus the usual library/workshop/membership patterns. The validator also rejects times before 10:00 (caught one malformed "The Odyssey @ 1:00" IMAX row).
  - **Verified live 2026-05-30 (npm run scrape:bfi → DB):** bfi-southbank **512** future screenings through 2026-07-31 (0 suspicious times); bfi-imax **94** future through 2026-07-19 (0 suspicious). Both reach past 2026-06-30. Times match the site (e.g. "Black God, White Devil" 30 May 20:30 NFT3). Stale old PDF/changes rows (hour-shifted, non-matching sourceIds) were cleaned in the same pass; DB is now 100% Playwright-sourced.

- **PDF importer (fallback only, still intact):** `getOrLoadBFIScreenings()` in `cinemas/bfi.ts` routes to `bfi-pdf/`'s `loadBFIScreenings()` and is invoked **only if all 3 Playwright attempts fail** (e.g. a genuinely / persistently flagged IP). It throws when both PDF + programme-changes sources fail (yield gate), so the runner records `status=failed` rather than masking a block behind `success+0`. PDF can be RETIRED once the Playwright path has a few weeks of healthy production runs; kept for now as a safety net.
- **⚠️ Legacy `bfi-changes-` cluster rows — recurring failure mode (incident 2026-06-21):** the programme-changes fallback historically (pre-#640) minted `bfi-changes-<slug>-<iso>` sourceIds and had a `getFollowingText` bug that stamped **every film in a shared `<p>` with every sibling's showtimes** (e.g. ~12 films all at 19:00/19:05/21:45/21:50). #640 (2026-06-01) fixed both — the changes path now uses `buildBfiSourceId()` (`bfi-<cinemaId>-…`) and `getFollowingText` is bounded by the next bold title — so **current code can NOT emit `bfi-changes-` sourceIds at all**. If you ever see `bfi-changes-` rows in the DB again, it means **a pre-#640 checkout/scheduler ran the scrape** (the orchestrator runs separately from Vercel; a stale local checkout or a long-running scheduler started before 06-01 holds old code in memory). The fix is: (1) ensure the machine running the scrape is on `main` ≥ commit `dc5cf639`, re-run `npm run scrape:bfi`; (2) the upsert key is `(cinema_id, source_id)` and `cleanup-superseded` only prunes **within** a sourceId scheme, so legacy rows are orphaned and must be deleted explicitly — `npm run`-less SQL (tsx wedges locally; use psql):
  ```sql
  DELETE FROM screenings WHERE cinema_id IN ('bfi-southbank','bfi-imax') AND source_id LIKE 'bfi-changes-%';
  ```
  Verified harmless: a fresh Playwright scrape re-sources every real screening under the `bfi-<cinema>-` scheme; the `bfi-changes-` rows are 100% fabrications/duplicates. 2026-06-21 cleanup removed 1,054 such rows (143 future) and restored the intended **100% Playwright-sourced** state.
- **`createPersistentPage()` minimal-stealth bypass (2026-05-14, still true):** only `launchPersistentContext` + the single webdriver-flag eviction passes; the full `createPage()` anti-detection suite trips fingerprint-inconsistency detection. The shared `getBrowser()` singleton triggers the challenge cold and times out — do not use it for BFI.
- **PDF binaries are NOT Cloudflare-protected**: `core-cms.bfi.org.uk/media/*/download` serves directly via plain `fetch()`. Only the PDF discovery page needs the bypass.
- **PDF text comes as one continuous string** (no newlines). `pdf-parser.ts` calls `segmentBFIText()` to insert newlines at screening-pattern and metadata-pattern boundaries before line-based parsing.
- **`Promise.try` polyfill**: `unpdf@1.4.0` requires `Promise.try` (Node ≥22.7 / V8 13.3). `pdf-parser.ts` has a top-of-file polyfill that runs BEFORE the unpdf import to keep older Node versions working.

### Picturehouse
- Scraper: `src/scrapers/chains/picturehouse.ts`
- Notes: API-based flow; generally highest reliability.
- Failure handling: HTTP errors and invalid API envelopes are recorded in `venueErrors`; failed venues are omitted from the result map.

### Curzon
- Scraper: `src/scrapers/chains/curzon.ts`
- Source URL pattern: `https://www.curzon.com/venues/{slug}/`
- API: `https://digital-api.curzon.com/ocapi/v1/` (Vista OCAPI)
- Auth: JWT embedded in SSR HTML at `window.initialData.api.authToken`
  - Primary extraction: `page.evaluate()` reads the token from the JS context
  - Fallback: request interception on `digital-api.curzon.com` requests
  - Token issuer: `https://auth.moviexchange.com/` (Vista Connect)
- Date/time format: TZ-less ISO 8601 from API (`schedule.startsAt`, e.g. `"2026-05-13T14:15:00"`) — UK local time. Must use `parseUKLocalDateTime()` (NOT `new Date()`).
- Known pitfalls:
  - **Cloudflare protection**: Raw fetch returns 403; requires Playwright with stealth plugin
  - **networkidle never fires**: Curzon SPA loads analytics/chunks indefinitely. Use `domcontentloaded`.
  - **API domain migration (2026-02-22)**: Changed from `vwc.curzon.com` to `digital-api.curzon.com`
  - **Booking URL format change (2026-03-01)**: Moved from path-based to `?sessionId=` query param
  - **Headless detection**: Without stealth plugin + `--disable-blink-features=AutomationControlled`, the Vista SDK does not initialize and no API calls are made
  - **healthCheck**: Cloudflare blocks HEAD to `www.curzon.com`; use API endpoint instead (401 = healthy)
  - **BST timezone (fixed 2026-05-12)**: `schedule.startsAt` is TZ-less. Original `new Date(startsAt)` silently added 1h under `TZ=UTC` during BST. Migrated to `parseUKLocalDateTime`. Duplicate-pair probe confirmed 15 ghost rows existed; cleaned in same change. Same fix class as #484 (Everyman) and #485 (Picturehouse).
  - **Failure handling**: total auth failure throws; failed venue/date API calls are recorded as venue failures rather than successful empty results.
  - **"Boutique venue shows only ~2 films live" is NOT under-scraping (audit 2026-07-20):**
    Mayfair's `curzon.com/venues/mayfair/` day-view surfaces only first-run films ~1 week out
    and returns "NO SHOWTIMES AVAILABLE" further out, but the Vista API for `MAY1` genuinely
    publishes event cinema months ahead (Met Opera, Curzon Film 50 season, RBO ballet). Live
    probe: MAY1 → 57 screenings / 19 films through Nov, matching our DB. All sourceIds are
    `curzon-MAY1-*` (attribution is correct — the `showtimes/by-business-date?siteIds=MAY1`
    filter is honoured; showtime ids are venue-prefixed). A verification pass that reads only
    the venue day-view will mis-flag our correct rows as a stale over-count. Confirm against
    the API before any cleanup.
  - **Horizon is a CALENDAR cap, not a date-count cap (fixed 2026-08-10).** `scrapeVenueViaApi`
    now keeps every published business date within `HORIZON_DAYS = 70`
    (`dates.filter(d => d <= cutoff)`), replacing `dates.slice(0, 30)`.
    Why the old cap was actively harmful: Vista returns only dates that have something
    programmed, so a count cap made the horizon vary *inversely* with how busy a venue is.
    A venue screening something nearly every day spent its 30 entries in ~30 days, while a
    venue whose list is mostly sparse advance-sale opera dates spread 30 entries across a
    year. Measured 2026-08-09: **Bloomsbury published 58 dates and we stopped at day 38**,
    dropping 12 screenings inside the next 60 days (NT Live, Met Opera, DocHouse strands),
    while **Mayfair reached day 167**. The busiest venue got the shortest horizon — the
    exact opposite of intent. After the fix Bloomsbury went 159 → 315 rows and 29 → 39
    dates (to 2026-10-17), and Soho gained the one date it was short (2026-09-30); Aldgate,
    which publishes only 20 dates, is unchanged because it was already taking everything.
    Chain re-scrape: 10/10 venues, +901 added / 805 updated. Filtering by date is also
    self-bounding — at most `HORIZON_DAYS + 1` showtime requests per venue.
  - **Known trade-off of the calendar cap:** rows beyond 70 days are no longer refreshed, so
    a far-future one-off (a Met Opera date in January, say) persists from whenever it was
    last scraped and will not be removed if cancelled. Pre-existing rows past the cutoff
    were deliberately left in place — they are valid published screenings and
    `.claude/rules/database.md` forbids deleting valid future ones. If that staleness
    matters, take the union of "within 70 days" and "first N dates" rather than raising
    `HORIZON_DAYS`, which would multiply requests for the dense venues without helping the
    sparse ones.
  - **Do not run the weekly scrape on a Sunday.** Curzon publishes each Friday→Thursday week
    early in the preceding week. A run at 20:58 on Sunday 2026-08-09 captured only 1–2
    advance showtimes for 08-14..08-20, while a replay 26h later (Monday evening) returned
    16/day across that same window — 99 missing screenings at Aldgate alone, with
    `ghosts: 0`, i.e. nothing had been lost, the data simply did not exist yet. Mid-week
    (Wed–Thu) is the right cadence for the release-driven chains, and this is worth more
    coverage than several scraper fixes.
  - `siteIds` in `showtimes/by-business-date/{date}?siteIds=X` is plural. If it accepts a
    comma-separated list, one request per date could cover all 10 venues and cut chain
    request volume roughly 10x while keeping the wider horizon. Unverified — worth testing.
- Metadata: `relatedData.films[].runtimeInMinutes` (integer minutes) is forwarded as `RawScreening.runtime` via `sanitizeRuntime()` (plan 006, 2026-06-12). Year comes from `releaseDate`, director from `castAndCrew` cross-referenced against `relatedData.castAndCrew`.
- Last verified (2026-03-18): SSR token extraction working, all venues returning data

### Barbican
- Scraper: `src/scrapers/cinemas/barbican.ts`
- Source URL pattern: `https://www.barbican.org.uk/whats-on/cinema?day=YYYY-MM-DD`
- Approach: Daily cinema listing page (Cheerio, static HTML). One sequential request per day, 3s apart; 70 days measured at ~222s wall clock (2026-08-09), inside `VENUE_TIMEOUT_MS` (10 min).
- **No browser needed.** The `?day=` endpoint is server-rendered and returns 200 to a plain `fetch` with the standard scraper headers — verified for every date from +0 to +145 (2026-08-09), zero Cloudflare challenges. The "Barbican needs vision/Playwright for its React grid" note in the root CLAUDE.md is about a *different* surface and does not apply here.
- Date/time format: Times displayed as "12.00pm", "5.55pm" (dot separator, 12-hour with am/pm). `parseScreeningTime()` accepts both `.` and `:` separators; the scraper's `.replace(".", ":")` is belt-and-braces.
- Key selectors:
  - `.cinema-listing-card` — film card container
  - `.cinema-listing-card__title a` — film title + event URL (href to `/whats-on/YYYY/event/slug`)
  - `.cinema-instance-list__instance` — individual showtime
  - `a[href*="tickets.barbican"], a[href*="choose-seats"]` — booking link (text is the time)
  - Sold out: no booking link; `<span>` contains "X.XXpm (Sold out)"
- Known pitfalls:
  - **BST timezone**: Displayed times are UK local. Must use `ukLocalToUTC()` to convert.
  - **Sold-out screenings**: Have no `<a>` tag, only a `<span>` with "(Sold out)" appended to the time.
  - **Coverage**: The `/whats-on/cinema?day=` page covers ALL cinema series (New Releases, Cold War Visions, Relaxed Screenings, London Soundtrack Festival, etc.). The old `/whats-on/series/new-releases` page only covered one series.
  - **Day range**: The nav shows ~7 days but the `?day=` parameter accepts any future date. We scrape **70 days ahead** (`DAYS_AHEAD`). Was 30, which capped the venue at ~28 days of coverage; a 2026-08-09 replay went 25 days → 44 days and 75 → 103 screenings on the bump. Barbican publishes further still (furthest listing seen 2026-11-22, ~105 days out) — 70 is a deliberate stop at the ~2-month product target, since every extra day is another sequential request.
  - **Time lives in a nested span**: the booking `<a>` contains `<span><svg/></span><span>2.15pm</span>`. Read the **`<a>`'s** full `.text()` — an inner-node read can lose the meridiem, and the surrounding `.cinema-instance-list__instance` text is polluted with accessibility tooltip prose ("CAP Captioning assists…"), which breaks `parseScreeningTime()`'s anchored regexes.
  - **Walk London days, not UTC days**: `new Date().toISOString().split("T")[0]` is the *UTC* date. Run between 23:00 and 00:00 London during BST it starts the walk on yesterday — one wasted request on a day whose screenings all fail `validate()` as past, and one day lost off the far end. `barbican.ts` (like `chains/curzon.ts` and `platforms/indy.ts`) uses `addDaysToDateString(londonDateString(now), i)` from `src/lib/london-date.ts`, which anchors at noon UTC so stepping is DST-safe.
  - **No pagination**: day pages render every card for that day; there is no pager or "load more" (checked `.pager`, `[rel=next]`, `a[href*='page=']` — no matches).
  - **Failure handling**: each day page gets `FETCH_ATTEMPTS = 2` (one retry, 4s backoff) so a single 5xx/reset cannot cost the venue its whole run; any day still failing after that fails the run, so a partial scrape is never recorded as success. `MAX_CONSECUTIVE_FAILURES = 3` aborts the walk early when the site is down or rate-limiting, bounding worst-case wall clock under the per-venue cap.
  - **Silent drops are logged**: instances yielding no readable time are counted and warned per day. Measured 0 across 12 days sampled +0…+69 (2026-08-09) and 0 across a full 70-day run, so any warning means the markup moved.
  - **Old performances endpoint**: The `/whats-on/event/{nodeId}/performances` page still works but its `datetime` attribute has a misleading `Z` suffix — the values are actually UK local time, not UTC. The old scraper used `new Date(attr)` which was off by 1 hour during BST.
  - **BBFC certificate in titles**: Raw titles carry a trailing certificate like `"(12A)"`, which the title cleaner strips. Deliberately NOT captured (plan 006 YAGNI decision, 2026-06-12): `RawScreening` has no certificate field, the matcher doesn't consume certificates, and `films.certification` is filled by TMDB enrichment. Revisit only if a consumer lands.
- Last verified (2026-08-09): 70-day `?day=` walk replayed live — 103 valid screenings over 44 distinct days, furthest 2026-10-17 16:00 London, 0 screenings before 10:00, 0 unreadable instances, 103/103 distinct sourceIds. Far-edge spot check against the site: 2026-10-17 shows Kiki's Delivery Service 11.00am, King Kong vs. Godzilla 2.00pm, King Kong Escapes 4.00pm — matches the scrape exactly.
- Last verified (2026-04-10): Rewrote to use daily listing approach. 9 screenings parsed from April 10 test page, matching website exactly.

### Castle Cinema (Hackney) and Castle Sidcup
- Scrapers: `src/scrapers/cinemas/castle.ts`, `src/scrapers/cinemas/castle-sidcup.ts`
- Shared parser: `src/scrapers/cinemas/castle-calendar.ts`
- Source URL pattern: `<baseUrl>/calendar/` (Hackney: `https://thecastlecinema.com/calendar/`, Sidcup: `https://castlesidcup.com/calendar/`)
- Approach: One static HTML fetch per venue. Parse `.performance-button` elements (one per screening) and resolve film title from the most recent preceding `<h1>` in document order, scoped to the calendar block.
- Key selectors / attributes:
  - `<h3 class="date">Wed, 6 May</h3>` — day section heading. The first `<h3 class="date">` anchors the calendar block; any `<h1>` before it (page chrome, header) is ignored.
  - `<h1>Film Title</h1>` — film card title heading inside the calendar block
  - `<a class="performance-button" data-perf-id="…" data-start-time="2026-05-06T16:00:00" href="/bookings/…/">` — one per screening. Attribute order is fixed in the Wagtail template.
- Date/time format: `data-start-time` is UK local time with no timezone suffix. Use `parseUKLocalDateTime()` to handle BST correctly.
- sourceId format: `castle-{perfId}` for Hackney, `castle-sidcup-{perfId}` for Sidcup.
- Known pitfalls:
  - **Homepage JSON-LD only surfaces ~7 days of programming.** The previous (pre-2026-05-06) scrapers used homepage JSON-LD and missed ~89 screenings combined. Always use `/calendar/`.
  - **Document-order title resolution is sensitive to in-calendar `<h1>` tags.** The parser scopes `<h1>` collection to the calendar block (everything after the first `<h3 class="date">`), so page-chrome `<h1>` tags can't bleed in. Any *new* `<h1>` introduced inside the calendar — e.g. a per-section banner — would be picked up as a film title and mis-attribute screenings.
  - **Attribute-order coupling**: the structured regex requires `class → data-perf-id → data-start-time → href`. The parser detects template drift (any `class="performance-button"` opening tag with zero structured matches) and throws a hard error rather than returning empty silently.
  - **HTML entities** in titles (`&apos;`, `&amp;`, `&ndash;`, `&#8217;` etc.) are decoded inline by the parser; the downstream `cleanFilmTitleWithMetadata` handles further normalization.
  - **Nested tags inside `<h1>`** (e.g. `<h1>Title <em>part</em></h1>`) would break the `[^<]+` capture. Not seen in current templates; if it appears, switch to a tag-tolerant capture.
- Last verified (2026-05-06): Castle Hackney 91 screenings (23 distinct dates through 2026-10-22), Castle Sidcup 132 screenings (17 distinct dates through 2026-06-25).

### Everyman
- Scraper: `src/scrapers/chains/everyman.ts`
- Notes: pure `fetch` against Everyman's `gatsby-source-boxofficeapi` — **no Playwright, no browser**,
  so it runs under plain `tsx`. (The registry lists `scraperType: "playwright"` for these venues,
  which is a stale label; nothing in the scraper launches a browser.)
- Failure handling: scheduled-movie, movie-detail, and schedule API errors are recorded in `venueErrors`; a valid empty schedule remains a successful `[]` result.
- **URL patterns** (3 calls per venue, in order):
  - `GET /api/gatsby-source-boxofficeapi/scheduledMovies?theaterId={ID}`
    → `{ movieIds: { titleAsc[], releaseAsc[], releaseDesc[] }, scheduledDays: { [movieId]: ["YYYY-MM-DD", …] } }`.
    **`scheduledDays` is keyed by movie id, not by date** — the values are the dates. This is the
    cheapest way to read a venue's publication horizon (~0.5–5KB, one request, no schedule call).
  - `GET /api/gatsby-source-boxofficeapi/movies?basic=false&castingLimit=0&ids=…&ids=…` → `MovieInfo[]`.
  - `GET /api/gatsby-source-boxofficeapi/schedule?from={ISO}&to={ISO}&theaters={urlencoded JSON}`
    where `theaters` = `{"id":"X0X5P","timeZone":"Europe/London"}`. Response is
    `{ [theaterId]: { schedule: { [movieId]: { "YYYY-MM-DD": ShowtimeData[] } } } }`.
- **Schedule window — 70 days, ONE call, no chunking (measured 2026-08-09):**
  `SCHEDULE_WINDOW_DAYS` was 45; that was **our** cap, not the venue's. Empirically:
  - A single schedule call accepts a 70-day range, and a 110-day range, with **no range capping
    and no chunking required** — `dates`/`max date` in the response grow monotonically with `to`.
  - Payload and latency growth are negligible: King's Cross `X0X5P` 53.4KB→54.1KB (+1.3%),
    Barnet `X06SI` 119.4KB→120.9KB (+1.3%); durations 0.1–1.8s, dominated by jitter not range width.
  - Chain-wide effect of 45→70: **1214 → 1225 screenings (+11, +0.9%)**, furthest date
    2026-09-23 → 2026-10-17, distinct dates 36 → 40. Verified a strict superset (0 rows lost,
    0 datetime drift, 0 duplicate `sourceId`s).
  - The gain is small in count but is exactly the content worth having: all 11 new rows are
    advance-booking live broadcasts (`National Theatre Live: The Misanthrope` across 8 venues,
    `Met Opera 2026-27: Così fan tutte` / `Macbeth`). Regular film programming genuinely stops
    at ~6 weeks ("new films every Tuesday"), so raising the window mainly rescues event cinema.
  - Venues that gained at 70d: barnet +2, belsize-park +2, brentford/hampstead/kings-cross/
    maida-vale/muswell-hill/screen-on-the-green/stratford +1 each. Flat: baker-street,
    borough-yards, broadgate, canary-wharf, chelsea, crystal-palace, the-whiteley.
  - **More is available but deliberately not fetched.** Per-venue horizons from `scheduledDays`:
    most venues publish to ~2026-11-24 (~107 days); barnet/belsize-park/brentford/hampstead/
    muswell-hill list isolated dates into 2027-05/06. Two venues publish far less than 70 days
    (baker-street ~27d to 2026-09-05, broadgate ~42d to 2026-09-20) — that is the venue's own
    horizon, not clipping. Target horizon is ~70 days; don't widen further for the sparse tail.
- **Everyman Walthamstow is permanently closed — `active: false` is correct (confirmed 2026-08-09).**
  It IS present in `EVERYMAN_VENUES` and in `THEATER_IDS` (`walthamstow` → `X0WT1`), and
  `cinema-registry.ts` carries `chainVenueId: "X0WT1"`, so nothing is "missing from the venue list".
  Its 0 upcoming screenings are the correct state, not a scraper bug:
  - `scheduledMovies?theaterId=X0WT1` → **HTTP 500**, body `null`. `schedule` with `X0WT1` → **HTTP 500**, body `null`.
    An identical schedule call for `X0712` returns HTTP 200 with data, so the request form is right —
    the theater id itself is dead in Everyman's system.
  - `https://www.everymancinema.com/venues-list/x0wt1-everyman-walthamstow` → **HTTP 404**
    (`<title>Page Not Found — Everyman Cinema`), no "walthamstow" string in the body.
  - `/venues-list/` lists **48 Everyman venues UK-wide and no Walthamstow entry at all**, so there is
    no replacement theater id to migrate to. Do not invent one. If it ever reopens it will appear
    in `/venues-list/` with a real id; only then flip `active: true` in both `everyman.ts` and
    `cinema-registry.ts`.
  - The 48-venue list also confirms our London coverage is complete: the 16 London venues on
    Everyman's own site are exactly our 16 active ones (Egham/Gerrards Cross/Esher/Walton/Oxted/
    Reigate etc. are outside London).
- **Screen on the Green venue-website slug (fixed 2026-07-20):** the display
  `website` in `src/config/cinema-registry.ts` was `.../venues-list/x077o-screen-on-the-green`
  (missing the `everyman-` segment every other Everyman venue has), which 404s. Corrected to
  `.../venues-list/x077o-everyman-screen-on-the-green`. This is the DISPLAY field only — the
  scraper itself keys off the boxofficeapi `theaterId` (`X077O` in `THEATER_IDS`), not the
  website URL, so coverage was never affected. NB `scripts/data-check.ts` builds its Everyman
  verification URL as `venues-list/${cinema_id.replace("everyman-","")}` which yields a broken
  slug for ALL Everyman venues (pre-existing, separate from this fix; not the display field).
- **"Far-out event cinema is real, not stale" (audit 2026-07-20):** the venue's own booking
  widget only surfaces the immediate ~10-day window ("new films every Tuesday"), but the
  boxofficeapi genuinely publishes special/event screenings (Mitski, MUBI Secret, anniversary
  screenings, Q&As) weeks ahead. A live-verification pass that only reads the venue day-view
  will UNDER-count and mis-flag our correct rows as a stale over-count — confirm against the
  API (`scrapeVenue`) before deleting. Same pattern as Curzon below.

### JW3 (Finchley Road)
- Scraper: `src/scrapers/cinemas/jw3.ts` (fetch-based, no browser — runnable under tsx).
- Ticketing: Spektrix, client `jw3`. Public read API base: `https://ticket.jw3.org.uk/jw3/api/v3`.
- Strategy (2 calls): `GET /events` → keep `attribute_Genre == "Cinema"` plus named film nights
  from other genres (below; excludes the centre's talks/languages/classes/music/walks);
  `GET /instances?startFrom=YYYY-MM-DD&startTo=YYYY-MM-DD` → join to those events by `event.id`.
- Dates: `instance.startUtc` is UTC **without** a trailing `Z` — append `Z` before `new Date(...)`.
  No `ukLocalToUTC` needed (Spektrix already converts), so the BST off-by-one cannot occur here.
- Booking URL: `https://www.jw3.org.uk/spektrix/ChooseSeats?EventInstanceId=<instance.id>` (verified 200).
- `sourceId`: `jw3-<instance.id>`; poster from `event.imageUrl`; availability from `instance.isOnSale`.
- Known: NT Live / live broadcasts also carry `attribute_Genre = "Cinema"` and flow through; the
  data-quality pipeline classifies `content_type` downstream.
- Film nights outside the Cinema genre (added 2026-10-04, `jw3FilmTitle()`): Young JW3 files its
  film nights under `Young Professionals`, e.g. `Young JW3 Queer Movie & Pizza Night: Call Me By Your
  Name` (21 Oct) and `...: Theater Camp` (16 Dec). Nothing structured marks them. Checked on
  2026-10-04 across all 287 events: genre, every `attribute_*` field and the instance `planId` match
  the surrounding workshops (both nights use the general plan `202AVG...`, shared with 117 non-film
  instances; the cinema plan `4401APL...` carries only Cinema plus one talk). Description keywords
  are unsafe: talks about film stars, "film clips" and a TV episode screening all mention film. The
  rule is name-only: for a non-Cinema event, the segment before the last colon must match
  `/\b(movie|film)\b.*\b(night|club)\b/i`, and the film title is the text after that colon. It
  keeps 3 of 214 non-Cinema events (the two above plus the past `Young JW3 x Young UJIA: Film Club:
  Entebbe`) and drops `Young Jury Award for Best Short Film 2026` (a UKJF shorts awards evening).
  A renamed strand will silently fall out again, so recheck this list when JW3 coverage looks low.
- The film-night instance `start` is the doors/pizza time (18:30); the description gives the film
  start ("7.15pm - Film starts"). The row keeps the ticketed 18:30 start.

### Cinema Museum (Kennington, SE11)
- Scraper: `src/scrapers/cinemas/cinema-museum.ts` (fetch-based iCal, runnable under tsx).
- Source URL pattern: `https://cinemamuseum.org.uk/schedule/?ical=1` (The Events Calendar WP plugin iCal feed).
- Date/time format: timezone-aware `DTSTART;TZID=Europe/London`, parsed via `parseVEvents()` → `ukLocalToUTC()`.
- `sourceId`: `cinema-museum-<UID>`. Excludes `Tours` / `Bazaar(s)` categories.
- **WAF / User-Agent (UPDATED 2026-06-12 — behaviour INVERTED since the scraper was written):**
  - The site is behind a SiteGround WAF. Verified live 2026-06-12 against `?ical=1`:
    - **403** to browser-fingerprint UAs (anything containing `Chrome` or a full desktop UA string).
    - **403** to the OLD self-identifying UA `Mozilla/5.0 (compatible; pictures-cinema-museum-scraper/1.0; +https://pictures.london)` that this scraper used to send — the WAF now blocks it too. THIS was the breakage.
    - **200** to plain non-browser calendar-client UAs (`curl/*`, empty UA, `Googlebot`, Node's default fetch UA, and `Google-Calendar-Importer`).
  - Fix: both `fetchPages()` and `healthCheck()` now send `CALENDAR_CLIENT_USER_AGENT` (`"Google-Calendar-Importer"`, in `src/scrapers/constants.ts`). **Do NOT switch this to a Chrome UA — that is the blocked class.**
  - Note: the original code comment claimed browser UAs were blocked while the self-id UA was allowed. The first half is still true; the second half is no longer — hence the inverted-behaviour warning.
- Verified live 2026-06-12: `healthCheck()` true, `scrape()` → 25 screenings, 0 suspect (<09:00 UTC) times. Cross-checked "The Night of the Hunter (1955)" 19:30 BST (→18:30 UTC) against the feed `DTSTART;TZID=Europe/London:20260617T193000`.

### Close-Up Film Centre (Shoreditch) — ⚠️ INTERMITTENTLY BLOCKED (Cloudflare challenge, ~19-min windows)
- Scraper: `src/scrapers/cinemas/close-up.ts` (fetch + Cheerio; embedded `var shows ='[...]'` JSON on the homepage + `/search_film_programmes/?date=DD-MM-YYYY` pages).
- Date/time format: JSON `show_time` is `"YYYY-MM-DD HH:MM:SS"` (UK local, 24h) → `ukLocalToUTC()`. Search-page date-only values are UTC-midnight → combine with `ukLocalToUTC()` using UTC components.
- **Status as of 2026-06-12: BLOCKED, scraper left UNCHANGED (fails loudly rather than silently).**
  - `https://www.closeupfilmcentre.com` and EVERY path probed (`/`, `/search_film_programmes/?date=...`, `/?ical=1`, `/whats_on/?ical=1`, `/feed/`, `/calendar.ics`, `/whatson.ics`, `/events.ics`) return **403 with `cf-mitigated: challenge`** regardless of UA (browser UA and plain UA both blocked). There is NO unprotected iCal endpoint to fall back to.
  - The challenge is an **interactive Cloudflare Turnstile** ("Verify you are human" checkbox) — confirmed by screenshot — NOT the automatic JS challenge the BFI `createPersistentPage` + `waitForCloudflare` pattern clears. Three attempts failed: (1) headless persistent context (challenge never cleared in 60s); (2) headed persistent context (title stuck on "Just a moment..." for 120s, automated checkbox clicks ignored); (3) warm two-pass headed profile reusing the on-disk `cf_clearance` dir (both passes still "Just a moment..."). rebrowser-playwright's automation fingerprint cannot solve the Turnstile checkbox.
  - The BFI pattern works because BFI uses the *non-interactive managed challenge*; Close-Up's interactive Turnstile is a different, harder class. Options for a future fix (all require approval / new deps): a CAPTCHA-solving service, a residential-proxy + warmed-cookie pipeline, or Camoufox/Patchright (already noted as candidates in `utils/browser.ts`). STOPPED here per the 3-attempt rule.
- **⚠️ CORRECTED 2026-09-20 — it is not a day-scale toggle, it is a ~19-minute window.** Earlier
  sessions only ever sampled it once or twice per day, so day-scale flips were all they could see,
  and "wait for the venue to flip it back off" became the standing advice. Continuous polling
  (20s, then 60s) on 2026-09-20 shows it cycling several times an hour:

  | time (UTC) | result |
  |---|---|
  | 16:17:54 | nightly `/scrape` run → **403**, venue recorded failed, 0 screenings |
  | 16:36:44 | single GET → **200** |
  | 16:38–16:39 | full 11-page scrape → **200 × 11**, 28 raw screenings |
  | 16:41:00 → 16:59:12 | **403** on every one of 57 consecutive polls |
  | 17:00:18 onward | **200**, and a full scrape succeeded again at 17:05 (23 screenings) |

  Two ~19-minute blocks inside one hour, each clearing on its own. **A retry 20-30 minutes after a
  403 is the single highest-value change available for this venue** — far more than anything that
  can be done inside the scraper. That belongs to the scheduler/runner, not this file.
- **Do not re-test the request shape. It was re-measured 2026-09-20 DURING a live block** and every
  variant failed inside the same minute: current scraper headers, Chrome 131 UA, Chrome 120/131 +
  `Sec-CH-UA*` client hints + `Sec-Fetch-*` + `Upgrade-Insecure-Requests`, Googlebot UA, and no
  headers at all → **all 403**. `createPersistentPage()` + `waitForCloudflare()` sat on
  `"Just a moment..."` for 60s **headless and headed**. The mitigation is IP/session-scoped; nothing
  we send changes it. (This also supersedes the "richer headers for Close-Up's `healthCheck()`"
  remedy some notes still carry — the override was already removed 2026-08-09 for this reason.)
- Historic timeline, for context: BLOCKED 2026-06-12 → **OFF** 2026-08-05 → **ON** 2026-08-09 →
  403 on the nightly runs of 2026-09-08, 09-09 and 09-20 (`scraper_runs`, all
  `precheckFailed: true`, all 78.5-79.6s). The venue is not permanently lost and the scraper is
  not broken.
- **Re-measured 2026-08-09 (~21:00Z), all four probes 403 `cf-mitigated: challenge`, `server: cloudflare`:**
  1. Plain fetch, exact `fetchUrl` headers → **403**, `title="Just a moment..."`, 5.7KB.
  2. Plain fetch on `/search_film_programmes/?date=…` → **403**, same shape.
  3. Plain fetch with a *fuller* browser header set (`Sec-Fetch-*`, `sec-ch-ua*`, `Upgrade-Insecure-Requests`, `Accept-Encoding`) → **403**. Header shape is NOT the lever; it never was.
  4. Stealth: `createPersistentPage()` + `waitForCloudflare()` → `goto` **403**, title stuck on
     `"Just a moment..."` for the full 120s poll; `createPage()` (full anti-detection suite) →
     identical. Challenge HTML carries `cType: 'managed'` + `cf-turnstile` + `_cf_chl_opt`, and the
     screenshot shows the interactive **"Verify you are human" checkbox**. Same result as the three
     approaches tried 2026-06-12 (headless persistent, headed persistent, warm two-pass profile).
  **Do NOT switch this scraper to the browser path.** It fails identically and would add a
  Playwright dependency (11 navigations per run) for zero screenings. Do NOT add a paid proxy.
- **It is Close-Up's own config, not our IP's Cloudflare reputation** — the obvious competing
  hypothesis, and it is wrong. One GET per host across all 25 plain-fetch venue base URLs
  (2026-08-09, 4s apart): **25/25 → HTTP 200, zero `cf-mitigated`**, including six Cloudflare-fronted
  hosts (barbican.org.uk, chiswickcinema.co.uk, everymancinema.com, olympiccinema.com,
  picturehouses.com, richmix.org.uk) and a `bfi.org.uk` control. Close-Up was the only 403 in the
  sweep. **No other venue is affected — do not "fix" any of them.**
- **TicketSource is not a usable fallback**: booking URLs point at `www.ticketsource.com/close-up-cinema/e-{code}`,
  but that organiser listing and an individual event page both return **403 `cf-mitigated: challenge`**
  (`cType: 'managed'`) to plain fetch too — TicketSource's own bot policy, unrelated to the venue.
- **L-CUT already covers this venue and IS reachable — the recommended fallback.** `scripts/lcut-gapfill.ts`
  maps `"close-up film centre"` → `close-up-cinema`, and the L-CUT API returns Close-Up rows with real
  `timestamp`s and the venue's own `closeupfilmcentre.com` film URLs. Sampled 2026-08-09 (8 dates):
  day+1 → 3, +3 → 2, +7 → 3, +14 → 2, +21 → 4, and **0 at day+30/+45/+60** — i.e. L-CUT's Close-Up
  horizon ends ~2026-08-31, matching the venue's genuine ~3-week publication window. So gap-fill would
  restore essentially FULL coverage, not a degraded subset. It does not do so today only because
  `classifyLcutTargets()` inserts for *source-only* venues and treats a venue with a first-party
  scraper as a regression signal instead. Wiring a "first-party scraper is hard-blocked → promote to
  source-only" path is the fix worth doing; it is out of scope here (it touches `scripts/lcut-gapfill.ts`
  and the pipeline, not this scraper).
- **Failure behaviour:** the homepage is fetched first and outside any per-week `try`, so a block
  throws before any screening is produced — a partial batch can never reach `processScreenings`, so
  superseded-cleanup cannot delete the venue's existing rows. Keep that property.
- **Blocked runs no longer hammer the WAF (2026-09-20).** `scrape()` used to throw after 18.6s /
  3 requests *per attempt*, and `runSingleVenue` re-attempts a failed venue `retryAttempts + 1` = 4
  times against the same scraper instance: **13 requests over ~79s**, which is exactly the
  78.5-79.6s recorded on every blocked run. None could ever have succeeded — the block outlasts the
  whole budget by an order of magnitude. `CloseUpCinemaScraper` now recognises the challenge
  (`HTTP 403` from this host is always `cf-mitigated: challenge`), fails on the FIRST request
  instead of retrying, and latches `challengeSeen` so the runner's remaining three attempts return
  without touching the network. One request, sub-second, same honest failure.
- **Parsing rules (fixed 2026-09-20; before/after measured on identical saved pages, 23 → 19 rows,
  4 bad rows removed and 0 real screenings lost):**
  - The embedded `var shows` JSON is served on **every** page, not just the homepage, and it is the
    authority for title, start time and booking link (`blink` → TicketSource). It is read from all
    pages now.
  - The homepage's `.inner_block_3 h2 a` list is **not** a screening source. It is hand-written copy
    that contradicts the booking system ("Tue 22 September, 4pm" vs `show_time` 16:30), abbreviates
    titles ("One Minute Vol 1" vs "One Minute Volume 1", "Last Things" vs "Beyond Human Time: Last
    Things") and links the film page rather than the booking page. It is read **only** as a
    start-instant → title lookup, which is the one thing it is needed for: the site does emit
    `"title": null` in the JSON (id 59730, "Alice Doesn't Live Here Anymore", 2026-09-26) and those
    shows are otherwise dropped.
  - **Dedupe on the start instant alone.** Close-Up is single-screen, so two entries at the same
    minute are always one screening described twice. Keying on title as well let every spelling
    variant through as its own row.
  - **Year inference goes through `parseScreeningDate()`.** The local copy compared the parsed day's
    UTC midnight against `now`, so from 00:00 onwards *today* read as past and tonight's screening
    rolled a full year forward — "Sun 20 September, 6pm" resolved to `2027-09-20T17:00Z`. Same
    defect as #750; this scraper had its own copy of it.
- **Coverage: the sweep steps ONE DAY, and its length is derived, not guessed (fixed 2026-09-21).**
  `/search_film_programmes/?date=DD-MM-YYYY` returns a single day. The old loop stepped 7 days for
  10 iterations, so past the JSON window it saw about one day in seven. Measured baseline on
  2026-09-21: 11 requests sampling 28-09, 05-10, 12-10, 19-10, 26-10, then 02-11 … 30-11 — and the
  last five of those fell beyond the venue's actual horizon, so half the search budget could not
  return anything.

  **The sweep is an explicit day list planned from `/film_programmes/` (2026-10-04).** The
  2026-09-21 version walked every day from the JSON's last day to the published horizon and gave up
  after 5 empty days. The 2026-10-04 horizon audit found it missing two screenings on a typical
  programme: it never swept 22 Oct (Vicky Smith – Animated Matter) because that day sat inside the
  JSON window, and it stopped at 5 Nov ("5 consecutive listing-free days … stopping 12 day(s)
  early") on the way to a one-off on 17 Nov (Jenny Baines – Action Films). `planSweepDays` now
  fetches a day only when a programme screens on it AND the JSON cannot account for it:
  1. **Range programmes** ("3 - 31 October 2026: Winter Sleep", "28 September - 3 October 2026: …"):
     every day from the JSON's last day, or the range's first day if later, to the range's end. A
     range screens on some of its days and not others; only a search page says which. The JSON's
     own last day is included because a truncated array could cut it in half. A start that omits
     its month or year borrows the end's, stepping the year back for a December-to-January span; a
     heading prefix in any other shape is read as already running.
  2. **One-day programmes** ("17 November 2026: Jenny Baines – Action Films followed by Q&A"): their
     day, unless the JSON already names a show on it; on the JSON's own last day they are always
     fetched, for the same truncation reason. A start after its end ("28 - 5 November") is read as
     already running. Title matching is deliberately avoided (the
     heading adds "followed by Q&A"; the listing does not).
  3. **Unnamed JSON shows**: any day where the JSON lists a future show as `"title": null` and the
     homepage's h2 list cannot name it. That list only runs about a week ahead, so a null-title show
     later in the month was silently dropped. 22 Oct 20:15 was exactly this: it IS in the JSON.

  The JSON is ordered and complete up to its final entry (verified 2026-09-20: its four 27 September
  shows are exactly the four the 27 September search page lists), which is why days it covers need
  no request beyond the three cases above. Headings that carry no readable date are logged as a
  warning, since each is a programme the plan cannot see. The index page is fetched for planning
  ONLY and is kept out of the pages handed to `parsePages` (it carries no `date=` param and no timed
  spans, so it would be inert, but keeping it out means `extractPageDate` can never latch onto one of
  its programme dates).

  **Measured live 2026-10-04: 6 search requests (18 planned) → 3 (22 Oct, 31 Oct, 17 Nov), and 38
  validated screenings → 40**, last date 31 Oct → 17 Nov. The contiguous walk stopped after 6 of its
  18 planned days and reached neither miss. Fewer requests matter doubly here: every request is one
  more chance to land inside a Cloudflare window.

  Bounds that still apply:
  - **Cap** at `MAX_SEARCH_REQUESTS = 45` (near-term days first, the list is ascending), so a
    misreported horizon cannot become hundreds of requests.
  - **Fallback**: when the index is unreadable or lists nothing current, the plan is every day from
    the JSON's last day to `FALLBACK_HORIZON_DAYS = 42` (plus any unnamed-show days), and ONLY then
    does `MAX_EMPTY_DAY_STREAK = 5` end the walk early. ⚠️ That threshold must NOT be lowered
    towards 1. Close-Up goes dark on scattered SINGLE days — 6, 15, 23 and 29 October 2026 all
    returned zero listings inside a programme running to 31 October — so stopping on the first
    empty day would have truncated at 6 October and lost **34 of 59** screenings. With the
    published horizon in hand the streak is not applied at all: a dark run there is a gap in the
    programme.
  - **`SWEEP_BUDGET_MS = 300_000`** wall-clock ceiling, unchanged.

  History: on 2026-09-21 the contiguous walk replaced a 7-day stride (11 requests → 33, 24
  screenings → 59 across 35 distinct days). The stride had sampled about one day in seven past the
  JSON window, and its last five probes fell beyond the venue's horizon.
- **A challenge part-way through the sweep KEEPS what has been fetched (do not "fix" this to
  throw).** On 2026-09-21 the contiguous sweep was ~33 requests over ~114s; the planned sweep is
  usually a handful of requests now, and a block still lasts ~19-27 minutes, so interruption
  happens: on 2026-09-21 a window opened at 10:00:23 and closed during request 10 of 33. Throwing
  there discarded 9 good pages AND the homepage JSON for zero screenings. It is safe to keep them
  because near-term coverage comes from the JSON (request #1, covering everything up to the sweep
  start) and because **nothing downstream deletes on a partial batch** —
  `reportSupersededScreeningCandidates` is a `SELECT COUNT(*)` with "No runtime opt-in to deletion"
  (`pipeline.ts:359`) and `pipeline.ts` contains no DELETE at all. A challenge on the programme
  index likewise keeps the homepage and skips the sweep, since the index request doubles as a probe.
  Non-challenge failures keep a required/optional split. Search-only coverage starts at the JSON's
  last day, so a day from there to `REQUIRED_DAYS = 14` calendar days later must succeed or the run
  fails. Later days only shorten the horizon. A day BEFORE the JSON's last day is fetched only to
  name an unnamed show, so its failure costs that one title and is optional: throwing there would
  discard the homepage JSON and every other page, and send runner retries into the WAF.
- **⚠️ The venue publishes am/pm typos, and we drop those screenings rather than guess.** Found
  2026-09-21 once daily sweeping made the whole programme visible: `26-10-2026` renders
  `04:30 am : Winter Sleep` (a 196-minute film) and `27-10-2026` renders
  `08:15 am : Khrustalyov, My Car!`. Both are confirmed on the programme pages, and Khrustalyov's
  own page lists `8:15 pm / 8:15 pm / 8:15 am`, so the third is plainly meant to be pm. The scraper
  parses them faithfully and `screening-validator.ts` then rejects both as `suspicious_time_early`
  errors, because Close-Up sets no `timeSource` so `clockIsUnambiguous` is false. Verified: 2
  rejected, a 20:15 control kept. Net effect is 57 of 59 rows persisted. **Do not add an
  "am must mean pm" correction** — overriding an explicit AM/PM marker is exactly the guesswork the
  time-parsing rules forbid, and one missing row beats a wrong one.
- **`healthCheck()` override removed 2026-08-09.** Both halves of its rationale had become false:
  `BaseScraper.healthCheck` now sends `fetchUrl`'s exact headers with the same 30s timeout, and a 403
  here is a *real* block, not a false negative. It also had nothing left to defend — the
  `runner-factory` precheck is advisory-only and cannot veto a scrape. All it bought was 3 doomed
  attempts plus 12s of backoff on a 403 that base fast-fails in one request: measured
  **`healthCheck()` 16.4s / 3 requests → 0.2s / 1 request, same `false`**.

### The David Lean Cinema (Croydon Clocktower)
- Scraper: `src/scrapers/cinemas/david-lean.ts` (`BaseScraper`, plain fetch + Cheerio in `xml` mode; no browser).
- **Source (since 2026-10-04): the public TicketSolve XML feed** `https://davidleancinema.ticketsolve.com/shows.xml`.
  A plain fetch returns 200 (~127KB, no queue-it hop) with every published event: 58 on 2026-10-04,
  4 Oct to 28 Nov. Shape: `venues > venue > shows > show > events > event`; show `name` and
  `description` are CDATA; each event has `date_time_iso`, a booking `url` (`…/events/{id}/seats`),
  a `status` (`available` / `sold out`) and `feed > url` pointing at its own XML.
- **Time**: `date_time_iso` carries TicketSolve's own UTC offset (`+01:00` before the 25 Oct 2026
  change, `+00:00` after; the `zone="GMT"` attribute is wrong, ignore it). It is read as an absolute
  instant (`timeSource:"iso"`) and its wall-clock half is re-read through `parseUKLocalDateTime()`
  as a check. If they ever disagree, TicketSolve's venue timezone is misconfigured and the London
  reading wins, labelled `"local-24h"`. An offset-less value is read as London time whatever the
  runtime's zone.
- **Availability: TicketSolve says "sold out" for events not yet on sale.** On 2026-10-04 all 27
  November events read `sold out` in `shows.xml`; their per-event XML said `available` 68 of
  `capacity` 68 with `onsale_time` 2026-10-08 09:00 BST. `shows.xml` carries no `onsale_time`, so the
  scraper fetches the per-event XML for future `sold out` events only (27 extra requests, ~10s
  total) and sets `availabilityStatus:"sold_out"` only when `onsale_time` is present and past AND
  `available` is 0. A future or missing `onsale_time`, seats left, or an unread detail all leave it
  unset. `available` maps to `"available"`. The frontend renders `sold_out` as a SOLD OUT tag, so a
  false positive hides a whole month of bookable shows.
- **Detail fetches are budgeted.** They stop at the first failure (one hung endpoint usually means
  all of them) and after `DETAIL_BUDGET_MS = 60_000`. Each `fetchUrl` can take 30s, so 27 hung
  endpoints would otherwise run past the runner's 600s venue cap. Screenings are published either
  way; only availability is given up.
- **Titles**: show `name` as published, which is ALL CAPS ("LATE FAME", "COYOTE Vs ACME"). A
  trailing screening-type parenthetical moves to `eventDescription`: "SCHOOL OF ROCK (Dementia-Friendly
  Screening)" → "SCHOOL OF ROCK" + "Dementia-Friendly Screening"; also "(Relaxed Screening)",
  "(Babes-In-Arms)". A relaxed note also sets `eventType:"relaxed"`, because title classification
  only ever sees the stripped title; `classifyScreening()` seeds `isRelaxedScreening` from that
  event type, which keeps the RELAXED search filter working. Year and runtime come from the description's stats line ("UK | 1958 | 83 mins");
  the description's divs run together as text ("112 minsDirector:"), so that regex has no trailing
  word boundary. 17 of 34 shows carried it on 2026-10-04; 15 (mostly November) had an empty
  description.
- **⚠️ Colon titles meet the pipeline's colon heuristic.** `cleanFilmTitle()` strips a short
  before-colon prefix, so "DRACULA: PRINCE OF DARKNESS" (1966) matches as "Prince of Darkness", which
  is how the 9 Sep scrape attached the 31 Oct 20:30 show to Carpenter's 1987 film. "ELVIS: THAT'S THE
  WAY IT IS" is exposed the same way. The film-cache lookup is title-only, so the year the scraper
  now passes does not prevent it. That is a pipeline issue; check these rows after a scrape.
- Venue filter: only `venue` elements whose name matches /david lean/i are read, since one TicketSolve
  account can sell for several venues. A response with no such venue THROWS: a 200 challenge page,
  maintenance page or renamed venue would otherwise record a successful run with 0 screenings.
- `healthCheck()` HEADs the feed, the one dependency the scrape has.
- **sourceId switch leaves legacy rows behind.** `pipeline.ts` never rewrites `source_id` on update,
  so rows keyed `david-lean-{slug}-{ISO}` that Layer 1 of `checkForDuplicate` re-matches keep that key,
  and rows whose title now resolves differently (the ENB "PRESENTS" title, the 10 Oct "TBC"
  placeholder, the stale 31 Oct 20:30 Dracula copy) stay beside their replacements. Delete future
  `david-lean-cinema` rows whose `source_id !~ '^david-lean-[0-9]+$'` immediately BEFORE the first
  persist, which then re-inserts every event under its new key. Deleting after the persist removes
  the ~28 rows Layer 1 had updated in place, until the next scrape. SQL in
  `changelogs/2026-10-04-david-lean-ticketsolve.md`.
- **History**: until 2026-10-04 this was a Playwright scrape of the Divi homepage (`networkidle`
  wait, innerText regexes over `.et_pb_text_inner` blocks, a slider title→URL matcher). It reached
  only the homepage's current month (30 screenings, last 31 Oct, on 2026-10-04) and read doors times
  as start times: Animal Shorts on 4 Oct was written "from 10.30am" for a 12:00 start. Its 2026-06-12
  and 2026-07-20 fixes (full month names, bare-hour times, special-screening blocks) went with that
  parser.
- Verified live 2026-10-04 (dry parse, no DB writes): 58 screenings (30 before), last date 28 Nov
  (31 Oct before), all 27 November events ingested with availability unset, 0 `sold_out`, 31
  `available`, 0 before 10:00 London, Animal Shorts at 12:00 BST (11:00Z).

### Rio Cinema (Dalston)
- Scraper: `src/scrapers/cinemas/rio.ts`
- Source URL pattern: homepage `https://riocinema.org.uk` (redirects to `/Rio.dll/Home`)
- Approach: all event data is embedded as JSON in the page — `var Events = {"Events": [...]};` — extracted by bracket-matching (the JSON contains HTML strings, so naive regex slicing breaks).
- Date/time format: `Performances[].StartDate` = `"YYYY-MM-DD"`, `StartTime` = `"HHMM"` (24-hour, e.g. `"1800"`). Combined via `combineDateAndTime()` on a UTC-midnight date.
- Metadata per event: `Director` (string), `Year` (string, parsed to int), `RunningTime` (JSON number, minutes — forwarded as `RawScreening.runtime` via `sanitizeRuntime()`, plan 006). RunningTime tolerates string-shaped values defensively.
- Booking URL: film page `https://riocinema.org.uk/Rio.dll/WhatsOn?f={event.ID}` (stable) — NOT `Performances[].URL` (session params expire).
- sourceId format: `rio-dalston-{event.ID}-{ISO datetime}`.
- Known pitfalls:
  - `RunningTime` is the venue's stated event length: for event screenings (film + Q&A/intro) it can exceed the film's true runtime (e.g. "LITTLE SHOP OF HORRORS + event" = 150 vs the film's 94 — a 56 min gap that exceeds the matcher's 30 min tolerance and triggers the −0.15 penalty; exact-year matches typically survive it). See the shared runtime-capture rule above for the asymmetric-tolerance follow-up idea.
  - Titles often carry event prefixes ("Classic Matinee:", "Pink Palace:") — handled downstream by title cleaning.
- Last verified (2026-06-12): live run — 38/38 films emitted runtime, all within 1–600; JAWS=124, RINGU=96 match the venue JSON and canonical runtimes.

### ICA
- Scraper: `src/scrapers/cinemas/ica.ts`
- Discovery (rewritten 2026-10-04, see below for why). Three sources, deduplicated by the URL's final path segment:
  1. `https://www.ica.art/films`: every `.item > a` tile, whatever its type. ICA files some film screenings under Live or Exhibitions and still tiles them on /films (`/live/tg50-heathen-earth`, `/exhibitions/artists-film-picks-*`).
  2. `https://www.ica.art/upcoming`: the site's own day-by-day calendar ("Everything"), ~30 days ahead. `.item.films > a` only; the same page also lists talks, live music and exhibitions. Best-effort: a failure warns and the run continues from /films and its hubs (on 2026-10-04 it contributed one page nothing else linked, `lff-minotaur`). A /films failure throws.
  3. One level of hub expansion. A depth-0 page with no `.performance-list .performance` is a season/festival hub (`/films/imamura`, `/films/bfi-london-film-festival-2026`, `/films/london-palestine-film-festival-2026`, ...). Its children are the `a[href]` inside `#detail-body`/`#detail-side`, **skipping anything inside `<details>`** (that is where hubs keep their archive: Off-Circuit's ~50 past releases, Long Takes' past seasons). Children that are themselves hubs are not expanded.
- Child URL forms seen: `https://www.ica.art/imamura-stolen-desire` (top-level slug), `/films/bfi-london-film-festival-2026/lff-lali` (nested), `https://ica.art/off-circuit-mirage` (no `www`). All canonicalise to `https://www.ica.art{path}`. Links to `/book/`, `/open-records-generator/` (a CMS edit link that leaks onto the LFF hub), `/static/`, `/media/`, calendar day paths (`/2026-10-28`) and scheme-less externals (`www.docnrollfestival.com`) are dropped.
- Rate: `fetchUrl` waits `delayBetweenRequests` (60000 / `REQUESTS_PER_MINUTE` = 1000ms) before every request; there is no second per-page delay any more (the old code waited 3s twice per page). Measured cost is ~1.77s per fetch.
- Budgets: discovery stops queuing fetches at `MAX_PAGE_FETCHES = 170` or `DISCOVERY_TIME_BUDGET_MS = 300000`, whichever comes first, and logs every queued URL it skipped. The 10-minute venue wall-clock cap covers the pipeline too, and ICA hit it on 2026-09-02. Hub children are queued in the order their hubs appear among the /films tiles, so a budget stop drops the children of the last hubs. 2026-10-04 live run: 147 fetches, 133 event pages, 11 hubs, ~263s, 198 screenings (was 43 fetches, 85 screenings, ~318s), which leaves about 15% headroom on each budget.
- `FestivalDetector.preload()` runs in `initialize()`, before any fetch, so a database blip fails the run before the crawl starts.
- Approach: Cheerio over each event page. Hub pages are discovery-only and never reach `parsePages`.
- Screens: only performances whose `.venue` starts with "Cinema" are kept (ICA screens are Cinema 1 and Cinema 2). Talks and gigs use the same `.performance-list .performance` markup with venue "Stage" (`/talks/my-tragedy`, `/live/gilla-band`), and top-level slugs carry no section to filter on. A page whose performances are all skipped logs `skipped performances outside a cinema (...)`.
- Key selectors:
  - `span.title`: film title (nested `.tag/.badge/.label/.flag` removed first, and `br` replaced with a space, to avoid concatenation; live pages use a malformed `</br>` between a strapline and the title)
  - `#colophon` — metadata line, format `"<i>Title</i>, dir Director Name, Country Year, Runtime mins."`
  - `.performance-list .performance` with `.time` (`"04:15 pm"`), `.date` (`"Fri, 19 Dec 2025"`), `.venue`
  - Booking: the "Book tickets" button's `onclick='location.href="/book/{eventId}"'`. `{eventId}` is the numeric prefix of the Spektrix event id (event `765601ACLV…` ↔ `/book/765601`). BFI London Film Festival pages point the button at `https://whatson.bfi.org.uk/lff/Online/article/…` instead, sometimes with a leading space inside the quotes (`/films/lff-florid`, `/films/lff-cadences-of-resistance`); that URL is used when no `/book/` link exists (before 2026-10-04 they fell back to `og:url`, which is the ICA homepage).
- Metadata from `#colophon`: director (`dir X`), year (4-digit), runtime (`"(\d+)\s*mins?"` — forwarded as `RawScreening.runtime` via `sanitizeRuntime()`, plan 006), country. This is why ICA stays an HTML scraper: the Spektrix API below carries no director or year, and ICA's repertory titles are ambiguous without them (Imamura's *Black Rain* and Ridley Scott's are both 1989).
- sourceId format: `ica-{slugified title}-{ISO datetime}`. A title change on ica.art therefore mints a new sourceId; the old row is left behind and is reported (never deleted) by the superseded-candidate check.
- Spektrix (ticketing) public API, used for verification only: `https://system.spektrix.com/ica/api/v3/events` (filter `attribute_Category == "Films"`) and `/instances?startFrom=YYYY-MM-DD` (`startUtc` has no trailing `Z`). On 2026-10-04 the scraper's 198 rows all matched a Spektrix film instance to the minute, and 25 of 224 future Spektrix film instances had no linked page on ica.art (Pereda season, LKFF 26, Pushkin House, two Independent screenings, "LFF: Best of Fest"). `/films/london-korean-film-festival-2026` exists but nothing links to it. Those are reachable only through the API.
- Known pitfalls:
  - **The pre-2026-10-04 scraper read only `.item.films` tiles under `/films/` and never followed hub links.** Season and festival programmes (LFF, London Latino FF, Imamura, The Independent, Doc'n'Roll, NFTS Collective Visions, LPFF) were invisible to it: 85 of ~200 screenings. L-CUT parity showed 18 missing, and 46 more were masked by `lcut-` rows a gap-fill run inserted on 2026-09-20.
  - Excluded listing URLs (year archives, `/films/today`, etc.) are filtered in `isExcludedUrl` — keep in sync if ICA adds new non-film listing pages.
  - A season reachable only through another hub (e.g. a future Long Takes season with no /films tile) is not expanded; its dates still arrive through `/upcoming` once they are within ~30 days.
  - A full run costs ~150 requests; don't loop live runs.
  - Failed page fetches are logged one by one and summarised in one warning per run (`N page fetch(es) failed (...); this run's programme is incomplete`). A failed seed may have been a hub, which hides all its children. **Do not run `reconcile-phantom-screenings` for ICA after a run with that warning or a `Discovery stopped at the ... budget` warning**: rows on the pages it missed look like phantoms and would be deleted.
- Last verified (2026-10-04): live run without persistence, 198 screenings, 0 before 10:00, 188 with year+director, all 36 LFF screenings on BFI booking links; L-CUT 144/147 by the parity matcher (the 3 misses are the same screenings under different titles: "Prison (Excerpt)", "I.K.U", "Throbbing Gristle: Recording Heathen Earth").

### Garden Cinema (Covent Garden)
- Scraper: `src/scrapers/cinemas/garden.ts`
- Source URL pattern: homepage `https://thegardencinema.co.uk` (all dates on one page)
- Approach: Cheerio; `div.date-block[data-date="YYYY-MM-DD"]` → `.films-list__by-date__film` cards → `a.screening` time links (24-hour `"HH:MM"`).
- Key selectors:
  - `.films-list__by-date__film__title a` — title (trailing BBFC rating span flattens into the text; stripped end-anchored via `cleanTitle`)
  - `.films-list__by-date__film__stats` — stats line `"Director, Country, Year, Runtime"` (e.g. `"Greta Gerwig, USA, 2019, 135m."`)
  - `.films-list__by-date__film__thumb` — poster `src`
- Metadata from stats line: director (first comma part unless country/year), year (4-digit), runtime (`"135m."`/`"117 mins"` — unit suffix required so the bare year can't match; forwarded as `RawScreening.runtime` via `sanitizeRuntime()`, plan 006).
- sourceId format: `garden-{slug(title)}-{ISO datetime}`.
- Known pitfalls:
  - Rating strip must stay end-anchored (regression: `"What's Up, Doc? U"` → `"What's p, Doc?"` with substring replace).
  - A Savoy `TcsPerformance_{id}` is one showing. On 24 Oct 2026 the homepage listed `6266328` under both The Social Reckoning (15:45) and Fatherland (16:00). The booking page (`h1.title` + `p.perf-time`) says that id is The Social Reckoning (15), Tuesday 27 Oct 2026, 3:45pm. Fatherland that day is `6266332` at 3:30pm and `6266334` at 5:50pm. When one id is emitted for two film/time pairs, the scraper reads the booking page and drops the rows that are not that film at that London time. A failed lookup keeps every row. `scripts/repair-listings-qa-2026-10-24.ts` deletes the stored extra; it is a dry run unless `--execute`.
- Last verified (2026-06-12): live run — 88/88 films emitted runtime, all within 1–600; His Girl Friday=92 matches canonical.

### Ibraaz (Fitzrovia, W1)
- Scraper: `src/scrapers/cinemas/ibraaz.ts` (Cheerio, fetch-based, runnable under tsx). Cheerio wave,
  task `scraper-ibraaz`. Was an L-CUT source-only venue until 2026-10-04; L-CUT never listed it, so
  it had 0 rows ever. L-CUT now treats it as report-only.
- Site: Nuxt SSR over Craft CMS + Solspace Calendar. Every page is fully server-rendered.
- Source URL pattern: listing `https://ibraaz.org/whats-on`, detail `https://ibraaz.org/whats-on/<slug>`.
  The site has a `?category=film` filter, but robots.txt disallows `/*?`, so read the unfiltered
  listing and filter on tags. The listing holds every upcoming event (17 on 2026-10-04, through
  6 Dec plus exhibitions into 2027); no pagination seen. Past events live at `/events-archive`.
- Key selectors:
  - Listing: `article.card`; slug from its first `a[href^="/whats-on/"]`; tags from `.card__info .tag`.
    A nav block repeats some links outside `article.card`, and the "Related" strip repeats cards, so
    dedupe by slug.
  - Detail: `h1` (title); `dl.summary dt` whose text is "Date and Time:" then its `dd`, one `<p>` per
    line; `link[rel=canonical]` (slug, percent-encoded with lowercase hex); `meta[property=og:image]`
    (poster, a still); Ticket Tailor widget `a[href^="https://tickets.ibraaz.org/events/"]`. Skip the
    widget's `https://www.tickettailor.com?rf=...` "Sell tickets online" link.
- Film selection: a card must carry "Film", and every other tag must be `Library-in-Residence` or
  `Talk`. Co-tags across 31 archived Film events + the live programme on 2026-10-04:
  - kept: `Film` alone; `Film` + `Library-in-Residence` ("Library Transmission" screenings with an
    intro); `Film` + `Talk` (The Last Responders, a documentary then a conversation).
  - rejected: `Film` + `Performance` (The Glass Essays performance lecture), `Film` + `Workshop`
    (Rihla, a lecture with excerpts), `Film` + `Music` (a cassette-archive day with a separate
    evening performance). An unseen co-tag is rejected until reviewed; the scraper logs each
    skipped Film card with its tags.
- Date/time format: yearless free text in the CMS `datesText` field. Seen: `Sun 18 Oct, 3–4.30pm`,
  `Sunday 7 June, 3–4.30pm`, `Wednesday 3 Dec, 6.30-8pm`, `Sunday 19 Jul, 3—4:30 pm`,
  `Sunday 15 Feb, 2 – 3.30 pm`, `Wednesday 21 Jan 2026, 6-8pm`, `Saturday 27 June, 1–3pm and 7–8pm`.
  `parseIbraazDateTimes()` splits on the first comma, runs the day/month through
  `parseScreeningDate()` (shared year inference, explicit year wins) and each start through
  `parseScreeningTime()` + `combineDateAndTime()` for BST/GMT. The start of a range usually has no
  meridiem and borrows the end's, flipped when it would land after the end (`11–1pm` is 11am).
  `X and Y` gives one start per range. The weekday must match the inferred date, which catches a
  stale listing rolled into next year. Any other shape returns nothing and logs a warning.
- **Do not trust `time[datetime]` or the payload `startDate`.** Both carry `+00:00` and editors fill
  them inconsistently: Foragers (3pm BST, 18 Oct 2026) is `15:00:00+00:00`, a 4pm instant, while the
  archived "A Summer in La Goulette" (3pm BST) is `14:00:00+00:00`, the true instant. Ticket Tailor
  shows 3:00 PM for Foragers and MILISUTHANDO, matching the human string.
- Failure policy: zero `article.card` on the listing throws (exhibitions are always listed, so
  zero means the markup changed). A single failed event page is skipped with a warning; when more
  than half of the selected pages fail (including all of them), the scrape throws so the runner
  retries the venue and the run is visibly failed rather than short.
- sourceId `ibraaz-{slug}-{ISO}` embeds the start instant, so if Ibraaz moves a session's time the
  new time gets a new row and the old row stays listed until its time passes (superseded cleanup
  is report-only). Fix by hand if a moved session matters before then.
- Booking: Ticket Tailor widget URL (`/events/ibraaz/<id>/select-date?ref=website_widget`, returned
  200 with a Chrome UA on 2026-10-04). Archived pages drop the widget, so the event page is the
  fallback. Times are text-sourced (`timeSource` unset); all seen starts are 13:00-18:30.
- Last verified (2026-10-04): live dry parse, 3 rows: Foragers 2026-10-18 15:00 BST (14:00Z),
  MILISUTHANDO 2026-10-25 15:00 GMT (the changeover Sunday), Yugantar 2026-11-15 15:00 GMT; The Glass
  Essays skipped. All 31 archived Film pages parse to the times their date strings show.

### L-CUT gap-fill (`scripts/lcut-gapfill.ts`, 2026-07-13)
- **What**: L-CUT (https://lcutlondon.com) is a third-party repertory listings guide with an
  unauthenticated JSON API: `GET /api/films/date/DD-MM-YYYY?page=N` → `{films, hasMore}`.
  We diff its listings against our DB and insert only missing screenings, attributed to the
  REAL venue via `VENUE_MAP` (never to an "L-CUT" cinema).
- **Why**: covers venues we don't scrape directly (the source-only set below) and acts as a
  coverage benchmark for venues we do.
- **The Arzner ≠ ArtHouse Crouch End** — it's a distinct LGBTQ+ cinema at 10 Bermondsey
  Square SE1 3UN (Jacro-style booking at thearzner.com/TheArzner.dll — direct-scraper
  candidate later). Mapping this wrong would cross-contaminate two venues' programmes.
- **Run**: dry by default; `--execute` to insert; `--days N` horizon (default 35).
  `npx dotenv -e .env.local -- npx tsx -r tsconfig-paths/register scripts/lcut-gapfill.ts`
- **Dedup**: skip if same venue has a screening within ±20 min with normalized-title
  equality/containment, or if `sourceId lcut-{id}` already exists. BFI rows are deduped against
  BOTH `bfi-southbank` and `bfi-imax` (L-CUT labels both "British Film Institute").
- **Times**: uses the row's ISO UTC `timestamp` (`timeSource: "iso"`); rows before 09:00
  London are skipped as bad upstream data (seen: "Blue Heron" @ Phoenix 06:00).
- **Pitfalls**: venue names carry emoji/diacritics ("The Arzner 🏳️‍🌈", "Ciné Lumière") —
  normalized before mapping; unmapped venue names are warned loudly, never guessed.
- **Scheduled** (2026-07-14) as a phase in the weekly `/scrape` orchestrator
  (`src/scripts/run-scrape-and-enrich.ts`, "Phase 1b") — runs AFTER the scrape wave (so
  parity reflects fresh data) and BEFORE cleanup (so inserted rows get enriched). There is
  no cron in this repo by policy ("nothing runs off the Mac"); `/scrape` IS the weekly
  cadence. The reusable core is `runLcutGapfill()`; `scripts/lcut-gapfill.ts` is the
  supervised CLI (`npm run lcut:gapfill`, `--targets id1,id2` to narrow the execute set).
- **Source-only vs scraped** (the scheduled phase's key rule): venues WITHOUT a first-party
  scraper are auto-inserted; venues we DO scrape are **report-only** — a scraped venue >5
  missing vs L-CUT is a scraper-regression signal (warn-level Telegram). Auto-inserting
  scraped venues would mask the regression, so we don't. The split is derived at runtime from
  the scraper registry (`getScrapedCinemaIds`), so a venue auto-reclassifies when it gains a
  scraper. Source-only set as of 2026-11-29 (6 venues): `horse-hospital`,
  `good-shepherd-studios`, `project-loop`, `deptford-cinema`, `metroland-studios`,
  `set-social-peckham`. `ibraaz` left the set on 2026-10-04 (`cinemas/ibraaz.ts`) and
  `the-arzner` on 2026-11-29 (`cinemas/arzner.ts`).

#### Adding a venue to the gap-fill (no scraper) — the 2-file recipe
Worked example: the four venues added 2026-08-09. Nothing else is needed; there is no
scraper module, no `SCRAPER_REGISTRY` entry, and no wave assignment.
1. `src/config/cinema-registry.ts` — append to the "Venues sourced via the L-CUT gap-fill"
   block with `scraperType: "api"`, `scraperModule: "external/lcut-gapfill"`,
   `scraperFactory: "lcutGapfill"`, `active: true`. `scraperModule`/`scraperFactory` are
   documentation only here — nothing imports that path.
2. `scripts/lcut-gapfill.ts` `VENUE_MAP` — key is `normalizeVenueName(rawLcutName)`
   (lowercase, diacritics + emoji stripped, whitespace collapsed). Never hand-compute it;
   print it. Without this key the venue stays in the "UNMAPPED L-CUT venues" warning and
   nothing is inserted, registry entry or not.
3. Then `npm run db:seed -- --cinemas` before the next gap-fill run — `processScreenings`
   inserts against the `cinemas` FK, so an unseeded venue loses its rows. `seed-cli.ts` reads
   the registry via `getCinemasSeedData()` (since 2026-07-14), so there is no second list to
   edit. The older "seed-cli does not read cinema-registry" note is stale.
`scripts/lcut-gapfill.test.ts` pins the source-only set against the real registry, so both
files must move together or the build goes red.

#### The 2026-08-09 additions — first-party scraper notes (deliberately not built)
All four were L-CUT-sourced only. Each has a cheap scrape path if the gap-fill under-covers it;
none was judged to pay for itself at ~12-20 screenings a year. Ibraaz got a scraper on 2026-10-04
because L-CUT carried none of its screenings.
- **`deptford-cinema`** (Deptford Cinema, deptfordcinema.org) — Squarespace. Events JSON at
  `/new-events?format=json&month=August-2026` → `items[]` with `title`, `startDate`/`endDate`
  (epoch ms), `excerpt`, `categories`, `fullUrl`, `pagination.nextPage` to walk months. No
  browser needed. Booking is TicketSource — **403 Cloudflare on plain curl, don't scrape it**;
  take the booking URL from the event body only. The strong argument for a scraper here is not
  volume but the per-event `location` object: this collective has **no fixed address** (it gave
  up its premises in 2020; currently a monthly residency at The Brookmill, previously The Ivy
  House in Nunhead), so the registry's static pin will go stale and only the JSON tracks it.
  L-CUT was carrying 2 of the 4 screenings the venue advertised at time of adding.
- **`ibraaz`**: built 2026-10-04, see "Ibraaz (Fitzrovia, W1)" above. Two claims from this note
  turned out wrong on 2026-10-04: `/events-archive` holds past events, and `tickets.ibraaz.org`
  returned 200 to a Chrome UA.
- **`metroland-studios`** (Metroland Cultures, metrolandcultures.com) — WordPress with an open
  REST API and a custom post type: `/wp-json/wp/v2/event?per_page=100&orderby=date`. **A
  venue-site scraper would miss nearly all the film**: the monthly Majlis Film Club is
  programmed and ticketed by the resident collective Other Cinemas on Eventbrite, and the
  venue's own `event` feed had nothing newer than 2026-01-08. If this ever needs a scraper the
  target is the Other Cinemas Eventbrite organiser feed — i.e. a *promoter* scraper, not a
  venue one.
- **`set-social-peckham`** (SET Social, setspace.uk) — WordPress + The Events Calendar with a
  live public REST API: `/wp-json/tribe/events/v1/events?categories=Screening` gives `title`,
  `start_date`, `utc_start_date`, `url`, `cost`, `categories[]` and a nested `venue` object.
  **Filter on `venue.venue === "SET Social"`** — the same feed serves SET Vault/Woolwich,
  Lewisham, Wimbledon and Vauxhall. The `Screening` category is not film-clean (it carried
  four 2026 World Cup football screenings), so a non-film exclusion pass is required. Booking
  fans out to Outsavvy and Eventbrite, so the Tribe API is the only aggregation point.
  Revisit if the Nov–Dec 2026 SET Film Festival (five weeks) lands and L-CUT misses part of it.

### Rich Mix — Spektrix v3 API (rewritten 2026-07-13)
- Old WP JSON endpoint (`/whats-on/cinema/?ajax=1&json=1`) removed in a site restructure
  (301 → `/cinema/`, params dropped). Scraper now reads the public Spektrix API:
  `https://system.spektrix.com/richmix/api/v3/events` + `/instances?startFrom=YYYY-MM-DD`.
- Film events: `attribute_COGEventProgramme === "FILM"` (venue also hosts music/theatre).
- `startUtc` omits the trailing `Z` — append before `new Date()`. `timeSource: "iso"`.
- **Booking URL: `/book/instance/{numericId}`** where `{numericId}` is the LEADING numeric run
  of the Spektrix instance id (`1904605ACPR…` → `/book/instance/1904605`). This is the stable
  per-screening deep link the live `/cinema/` listing itself uses; it always resolves (200).
  Do NOT guess `/cinema/{slugified event name}/` — that 404'd for a large fraction of the venue
  (fixed 2026-07-20). Rich Mix sets WP slugs independently of the Spektrix event name and the two
  disagree on the BBFC rating (`The Odyssey (15)` → WP `the-odyssey-12a`; `Spider-Man: Brand New
  Day (12A)` → WP `spider-man-brand-new-day-u`), plus Spektrix carries pre-launch staging events
  (`TEST The Invite`) with no WP page. `attribute_VENUE` = screen. `duration` = runtime.
- **healthCheck retries 3× (4s backoff)** — the earlier single-shot probe was the root cause of
  Rich Mix's "critical flaky" status (nearly every ~03:xx-UTC run failed at "site not accessible"
  when one probe to `system.spektrix.com` blipped — it occasionally serves an HTML error page
  instead of JSON — even though the venue recovers within seconds; manual daytime runs succeeded).
  It hits the Spektrix events endpoint (the real dependency), not the WP site.
- **A 2026-09-09 read-only capture of what the source held.** The 2026-09-08 baseline parsed ONE
  screening; one parsed screening identifies no layer on its own. Captured that day:
  `/instances?startFrom=2026-09-09` returned **12 instances in its response** — no pagination
  headers, `content-length` equal to the body, `&startTo=+60d` returned the identical 12, and a
  re-check 11 minutes later was byte-identical — of which exactly **one** sat on a FILM event
  (9 LIVE, 2 CE). `/events` carried **354 events, 262 FILM**. Six sampled FILM events (The
  Odyssey, Spider-Man: Brand New Day, Wuthering Heights and three others, all `isOnSale`) each
  returned **zero** future instances via `/events/{id}/instances`; the newest film instance in
  that sample was **2026-08-27**.
- **Endpoint contract, from the vendor docs — not from missing headers.**
  [apieventfiltering](https://integrate.spektrix.com/docs/apieventfiltering) describes
  `v3/instances` as a collection query and recommends bounded date filters to limit response
  size (`startFrom`, `startTo`, `eventName`, `attribute_*`, `eventattribute_*`), and
  [API3](https://integrate.spektrix.com/docs/API3) describes collection resources as exposing all
  of a resource type subject to the query. No pagination mechanism is documented; the stated
  caveat is response **size**, not truncation. So `?startFrom=<today>` is documented to return
  every future instance. Absent `Link`/`Content-Range` and a matching `content-length` only
  corroborate that the body arrived whole — on their own they would prove nothing about
  exhaustiveness. Documentation is a vendor statement, not a measurement of this tenant's data.
  Our `/events/{id}/instances` probes passed no parameters and so returned each event's full
  history, which matches what we saw.
- **Independent discovery check (route not the Spektrix API).** `robots.txt` allows it;
  `sitemap.xml`, regenerated `2026-09-09T20:15:49+01:00`, carries 53 URLs and exactly **one**
  `/cinema/<detail>` page — `premiere-we-set-the-house-on-fire`, the same single film the API
  returned — plus 7 `/live-events/<detail>` pages, consistent with the API's 9 LIVE instances.
  Read this as **corroboration from a second route**, nothing stronger: a sitemap is a
  CMS-generated index and need not enumerate everything a site publishes, so it cannot prove the
  website is not advertising a programme the API misses. No other route is ruled out and no
  cause is established.
- **What that does and does not show.** It records the source state on 2026-09-09 and the
  parser's behaviour on it. It does **not** show what the source held on 2026-09-08 — that
  payload was never captured — so it cannot establish whether the baseline run's extraction was
  right or wrong. Nor does a low denominator by itself establish a cause: an unpublished
  calendar, a changed publishing route and a discovery fault elsewhere would all look like this
  from here. The latest instance among six sampled catalogue films was 2026-08-27,
  not a venue-wide cutoff: the response also includes a different film on 2026-09-09.
- No extraction fault was demonstrated, so none was fixed and no detection heuristic was added.
  `parsePages` logs stage counts only — `N events (M film), P future instances (Q on film
  events)` — so the next reader can see where the funnel narrows without re-deriving it. The
  counts assert no cause and change nothing about which screenings are emitted.
- Offline replay fixture: `src/scrapers/cinemas/__fixtures__/rich-mix/` (the real 2026-09-09
  responses with URLs, status, byte counts and sha256 in `PROVENANCE.json`; events reduced to 40
  of 354, instances complete). `rich-mix-v2.test.ts` replays them through the production
  `parsePages`, never a copy.
- `/events/{id}/instances` returns one event's full instance history — the endpoint that settled
  the per-film question here, and the one to reach for next time.
- **CAUSE ESTABLISHED 2026-09-20: the venue paused its cinema programme. Scraper deactivated.**
  The 2026-09-09 capture above recorded the shape without a cause. The cause is that Rich Mix
  stopped programming film on **2026-08-27** for an 18-month, £2.2m Arts Council-funded
  redevelopment, reopening the cinema in **autumn 2027** (Time Out 2026-09-17; Tower Hamlets
  Slice; the venue's own capital-investment news post).
  Measured 2026-09-20: `v3/instances?startFrom=2026-06-01&startTo=2026-12-31` returned 811
  instances, 689 on FILM events, distributed Jun 258 / Jul 239 / Aug 191 / **Sep 1** — holding
  7-8/day until 2026-08-27, then one on Aug 28, one on Sep 9, zero after. That cliff reproduces
  the health check's numbers exactly: a 67.6 baseline is ~8-9 forward days at 7-8/day.
  `?startFrom=2026-09-20` returned 11 instances, **0 on FILM** (9 LIVE, 2 CE), and
  `richmix.org.uk/cinema/` server-renders "There are no films coming soon".
  **The decisive control**: the same endpoint returns current, correct *non-film* inventory that
  the CMS sitemap independently corroborates (Dance Umbrella 24 Oct, Irene Taylor Trust 22 Oct in
  both). That rules out a dead tenant, a moved route and a discovery fault. Only film is absent.
  The `bec5d63b` stage counts did their job here: they pin the funnel to "calendar has no film
  instances" instead of "parser is dropping rows".
  Registry `active` set to **false** (`src/config/cinema-registry.ts`), which drops it from the
  scrape roster and `src/lib/scraper-health/index.ts`. The frontend map is unaffected (that reads
  the DB cinema row). **REVIEW 2026-08**: flip back to true and confirm film instances returned.
  Nothing re-checks the venue while the flag is false.
  Sitemap now carries one `/cinema/` page, `into-film-festival-2026` (9 free schools-only
  screenings 17-19 Nov booked via Into Film, not Spektrix), so expect L-CUT rather than the
  scraper to surface anything in that window.

### BFI IMAX — structured clock provenance (2026-09-10). Southbank NOT included.
- **Scope: IMAX only.** `mapRows` is shared by both BFI venues, but only IMAX's clock format has
  been captured. Southbank keeps full text strictness and earns no provenance.
- `mapRows` reads AudienceView's embedded `searchResults` array. Column **[8] is a zero-padded
  24-hour LOCAL wall clock** (`"09:00"`, `"20:30"`); [9]/[10]/[11] are day / 0-indexed month /
  year, fed to `ukLocalToUTC`. Column [7] is the display string
  (`"Saturday 12 September 2026 09:00"`) and is only a fallback.
- **Format evidence (bounded read-only capture, 2026-09-10, HTTP 200, full-page sha256 in
  `src/scrapers/cinemas/__fixtures__/bfi/PROVENANCE.json`).** Across all 91 IMAX rows the hour
  histogram was `{9:12, 10:6, 11:3, 13:13, 14:8, 15:1, 17:17, 18:5, 19:2, 20:19, 21:2, 22:1,
  23:2}`. Hours up to **23** occur, so a 12-hour clock is excluded; sub-ten values are written
  `09:00`, never `9:00`; no am/pm text appears in the column. **`09:00` here is unambiguously
  morning.**
- **Why this mattered.** The 2026-09-09 run found 91 IMAX rows and rejected **12** — every one
  "The Odyssey" at hour 9 — as `suspicious_time_early`
  (`scrape-full-20260909-221554.log:6845-6857`, `Total: 91 | Valid: 79 | Rejected: 12`). Those
  are consistent with the validator rejecting genuine morning shows, given the next-day
  format evidence; the historical response was not captured, so their correctness is inferred.
- The structured path sets **`timeSource: "local-24h"`** behind **two** gates, so those screenings
  are kept with a warning:
  1. **Per-venue** — `BFIVenueConfig.clockFormatVerified`, set for **IMAX only**. `mapRows` is
     shared, and evidence from one venue's feed is not evidence about the other's. Two bounded
     Southbank captures on 2026-09-10 hit Cloudflare (HTTP 403, "Just a moment...", no
     `searchResults`), so **Southbank keeps full strictness** until a capture succeeds.
  2. **Per-field** — `isUnambiguous24hClock()`, anchored and range-checked
     (`^([01]\d|2[0-3]):([0-5]\d)$`). The datetime parse still uses the original unanchored
     prefix regex `^(\d{1,2}):(\d{2})`, which also matches `"09:00 PM"` (really 21:00) and
     `"29:99"` — awarding provenance on that would trust the very AM/PM error the guard exists to
     catch. Parsing and mapper output cardinality are unchanged; the provenance changes which
     early mapped rows pass downstream validation.
- The display-text fallback deliberately sets **nothing** and keeps full strictness.
- **Do NOT change this to `"iso"`.** It is a local wall clock, not an instant, and `"iso"` would
  also lift BFI's `too_far_future` cap from 90 to 180 days — a horizon change nobody has evidence
  for. Regression tests in `bfi-time-provenance.test.ts` pin the 90-day cap for `local-24h`.
- Today's capture establishes the source **format**, a stable property of the feed. It does not
  establish the contents of any past run, so it cannot prove which 12 records were rejected then.

### Bertha DocHouse — stable booking URL (fixed 2026-07-20)
- Detail page `https://dochouse.org/event/<slug>/` lists each screening as
  `<a href="https://www.curzon.com/ticketing/seats/BLO1-XXXXXX">`. That Curzon href is a
  **transient seat-selection URL** (expires with the checkout session → 404), so it must NOT be
  persisted as `booking_url`. Keep `BLO1-XXXXXX` only as the `sourceId` (`bertha-{ticketId}`).
- **Booking URL = the event page itself**, read from its `<link rel="canonical">` / `og:url`
  meta (present on every event page). This keeps the fix inside BaseScraper's `string[] → string[]`
  page contract — no need to thread the fetched URL into `parseDetailPage`. Same trap the Curzon
  chain avoids by linking to the film page, not the `?sessionId` deep link.
- **Trailing strand labels in the showtime anchor (fixed 2026-08-09)** — anchor text is
  `"<Wkdy> <D><ord> <Mon> <HH>:<MM>"` and MAY carry a label after the time: `"Q&A"`, `"Intro"`,
  `"Summer Sessions"`. The old END-anchored regex `/(\d{1,2}:\d{2})\s*$/` skipped every labelled
  showtime — **34 of 122 anchors (17 of 62 unique) on 2026-08-09**, and because DocHouse labels
  nearly all of its far-future previews, that was the whole Sep 6 → Oct 21 tail. Now split on the
  FIRST `HH:MM` (`/^(.*?)(\d{1,2}:\d{2})(?!\d)/`): the date prefix never contains a colon-time,
  so match 1 is the date and anything after the time is a label we ignore.
  Replaying `scrape()` on the same 25 cached pages: **44 → 61 screenings, 26 → 34 distinct days,
  max 2026-09-22 → 2026-10-21**. Zero extra requests — the showtimes were already on pages we fetch.
- Horizon: 4 list pages (`/whats-on/`, `/whats-on/page/2..3/` yield URLs; page 4 returns 200 with 0
  new → natural stop) → 25 event pages → **~73 days** (2026-08-09 → 2026-10-21). That is the site's
  full published range at ~29 requests total, so `MAX_LIST_PAGES = 10` is not the binding constraint
  and no window widening is needed.
- **Watch for stale data, not just parse bugs**: on 2026-08-09 the DB held only 9 upcoming rows,
  every one `scraped_at = 2026-07-20` (the last `scraper_runs` row for this venue), and 7 of the 9
  were the very "Summer Sessions" screenings the regex can no longer parse — i.e. the labels were
  added to the site after 2026-07-20. When a venue's coverage looks truncated, check
  `MAX(scraped_at)` before blaming the parser: here both were true.
- Verify without writing: instantiate `BerthaDochouseScraper`, override `fetchUrl` to cache to disk,
  and call `scrape()` under `DATABASE_URL=disabled`. `parsePages` makes no DB call (the unused
  `FestivalDetector.preload()` was removed 2026-10-04). Any DB query against the `max: 0`
  placeholder client never settles and the process **exits silently with code 0**, so stub DB
  calls in probes.

### Close-Up — WAF burst-403s (hardened 2026-07-13)
- The WAF intermittently 403s bursts of `/search_film_programmes/?date=` requests, then
  serves the same URLs fine minutes later. Scraper now retries each page (3 attempts,
  linear backoff) and only weeks 1–4 are load-bearing: far-future page failures shorten
  the horizon with a warning instead of failing the run (homepage embedded `var shows`
  JSON covers the current programme regardless).
- ~~`healthCheck()` overridden to reuse `fetchUrl`'s full browser headers — the BaseScraper
  UA-only GET gets 403'd even when the real scrape works (known false-negative class).~~
  **Override removed 2026-08-09** — base now sends identical headers, the precheck is advisory-only,
  and 403s here turned out to be real blocks. See the Close-Up section above.
- Horizon: `weeksToFetch = 10` → the last search page is ~70 days out, which is already the
  ~60–70-day target. The homepage `var shows` JSON plus L-CUT sampling both show the venue only
  publishes ~3 weeks ahead, so the extra pages return nothing new; they cost 6 requests, not data.
  Do not raise the window.

### INDY Systems platform (`src/scrapers/platforms/indy.ts`, 2026-07-14)
- **What**: INDY Cinema Group booking platform ("powered by Fandango"). Shared GraphQL
  client used by multiple London venues. Each venue proxies `/graphql` on its OWN domain.
- **Direct fetch, no browser**: the endpoint is OPEN — a plain `POST /graphql` with two
  identifying headers returns showings. No auth token / cookie / CSRF. This replaced the old
  Regent Street Playwright response-interception (which waited on fragile 20s/3s timers).
- **Required headers**: `circuit-id`, `site-id` (both mandatory — either alone → `{"error":
  {"message":"Site not found. (Code: 104)"}}`), plus `client-type: consumer` and
  `accept: application/graphql-response+json,application/json;q=0.9`.
- **Query**: `showingsForDate(date: "YYYY-MM-DD", siteIds: [<siteId>])` → `data[]` of
  `{ id, time (ISO UTC "…Z"), published, past, private, isPreview, screenId, movie{ id, name,
  urlSlug, duration, rating, releaseDate } }`. Loop dates today…+N (one POST per day). The
  response `{ data, count }` never paginates (verified: `count === data.length` on every date),
  so a single POST per date is complete.
- **Horizon** (`IndyVenue.horizonDays`, default `DEFAULT_HORIZON_DAYS`=35): per-venue, since
  the loop makes ONE POST per day so this is the exact request count. **Set it to exceed a
  venue's real publication window** — commercial INDY cinemas publish event cinema (opera,
  NT Live, repertory) months out. **Chiswick=200** (2026-07-20 audit: publishes to ~mid-Dec;
  the 35-day default captured only 16 of 66 distinct films, dropping the entire Sep+ tail incl.
  Fargo, Rear Window, Met Opera). **Regent Street=120** (2026-10-04 horizon audit: kept showings
  to day offset 48, the London Baltic Film Festival 13-21 Nov plus Q&A one-offs; the 35-day
  default dropped 6-7 of 33 depending on run date). When adding an INDY venue, probe how far
  its `showingsForDate` returns data and set `horizonDays` accordingly. Note that showings past
  day 90 only survive validation because INDY sets `timeSource:"iso"` (180-day cap).
- **Map**: filmTitle=`movie.name`; datetime=`new Date(time)` (`timeSource:"iso"` — true UTC,
  no BST mislabel); runtime=`movie.duration`; year=`movie.releaseDate` year;
  bookingUrl=`{baseUrl}/checkout/showing/{id}`; **sourceId=`{cinemaId}-{showing.id}`**.
  Keep only `published && !past && !private && !isPreview` future showings; dedupe by id.
- **Failure semantics**: `postShowingsForDate` retries (3×) then THROWS on HTTP/GraphQL/INDY
  error — never swallowed as empty success.
- **Known venues** (`circuit-id`/`site-id`): Regent Street 19/85, Chiswick 56/170. Discover a
  new venue's ids from the `circuit-id`/`site-id` headers on any `/graphql` request it makes.
- **NOT INDY**: Phoenix Cinema (East Finchley) is an ASP.NET `.dll` system
  (`PhoenixCinemaLondon.dll`), despite an old comment claiming otherwise — see cinemas/phoenix.ts.

### The Arzner (`cinemas/arzner.ts`, 2026-11-29, replaces its L-CUT feed)
- **Platform**: Savoy Systems MODERN JSON (`TheArzner.dll`). One request to
  `/TheArzner.dll/Home`, shared `parseSavoyEvents`, Cheerio wave. Same shape as Phoenix.
- **Why**: on 2026-11-29 a spot check found L-CUT missing 2 of 5 shows on 10 Dec, and L-CUT
  had *Big Girls Don't Cry* in a 2 Dec slot the venue lists as *La bola negra*. The blob held
  42 events / 122 performances vs L-CUT's 64 rows.
- **sourceId**: `the-arzner-{event.ID}-{perf.ID}` (Lexi shape). Booking URL: `perf.URL`
  resolved against `/TheArzner.dll/`.
- **`TypeDescription` is a strand** ("Best of 2026", "Super-Homo", "Merry Queermas"), not a
  film flag, so every event is kept and the pipeline classifies non-films.
- **Strand prefixes** with a year or 4+ words ("Best of 2026: ", "The Staff's Favourite Film of
  2026: ", "World AIDS Day Preview: ") are in `prefixesToStrip` in
  `.claude/data-check-learnings.json`. Short ones ("Super-Homo:", "Lights, Camera, Coffee:")
  fall to the generic colon rule. Next year's "Best of 2027: " needs adding.
- **Old L-CUT rows** (`lcut-*`) were left behind at times where the first-party film resolved
  differently; remove them with `reconcile:plan`/`reconcile:apply -- the-arzner` after a scrape.

### Phoenix Cinema (`cinemas/phoenix.ts`, rewritten 2026-10-04 onto `platforms/savoy.ts`)
- **Platform**: Savoy Systems MODERN JSON template (`PhoenixCinemaLondon.dll`). `/whats-on/`
  301-redirects to `/PhoenixCinemaLondon.dll/Home`, which embeds `var Events = {"Events":[...]}`
  holding every bookable event and all of its performances. The scraper is a `BaseScraper` that
  fetches that one page (fetch follows the redirect; do not hard-code `.dll/Home`) and hands it to
  `parseSavoyEvents`. Registry: `scraperType: "cheerio"`, Cheerio wave. No browser, one request.
- **ROOT CAUSE of the old coverage gap (fixed 2026-10-04): the site's own grid stops at 16
  events.** The programme grid (`#whats-on-list`) is built client-side by `Populate()`, which
  wraps `AddEventBoxToList` in `if (TheNumEventsDisplayed <= 15)`. The old Playwright scraper
  discovered films from rendered `.film-title` nodes, so it only ever saw the first 16 events by
  date and silently dropped the rest. Measured 2026-10-04: 16 of 40 events, 32 of 57 future
  performances, horizon 14 days (to 18 Oct) where the blob runs to 5 Jun 2027. The run history
  swinging between 32 and 68 screenings since July was this cap meeting a changing mix (a busy
  multi-showing film in the first 16 lifts the count; one-off opera and NT Live nights lower it).
  The 2026-08-09 note that "~25 days / 16 films is the site ceiling" was this cap, misread.
- **Do NOT go back to DOM scraping** of `/Home` or the per-film `WhatsOn?f={id}` pages for
  discovery. If the blob ever disappears, `extractSavoyEventsJson` throws (never empty-as-success).
- **Blob fields used**: event `Title` (HTML-encoded, e.g. `Q&amp;A`; sometimes padded with
  leading or double spaces), `Year`, `Director` (sometimes leading-space padded), `RunningTime`,
  `URL` (film page); performance `StartDate` ("YYYY-MM-DD") + `StartTime` ("HHMM", 24h UK-local,
  so there is no AM/PM ambiguity, hence `timeSource: "local-24h"`), `AuditoriumName`, `URL`. The
  scraper emits every future performance, `IsOpenForSale:false` ones included.
- **Phoenix clean-up on top of the shared parser** (`parsePages`): titles go through
  `decodeHtmlEntities(...).trim()`; directors are trimmed; `AuditoriumName` "Screen 1 Oversell"
  (Savoy's allocation for free events) is reported as "Screen 1".
- **sourceId is unchanged** from the DOM scraper: `phoenix-{slug(decoded title)}-{ISO}`. Verified
  2026-10-04: all 32 screenings the old scraper returned have identical sourceIds AND booking URLs
  under the new code, so existing rows upsert in place and no reconcile is needed.
- **Booking URLs**: `perf.URL` is that performance's own deep link. Savoy ticketing gives a relative
  `Booking?Booking=...TcsPerformance_{id}...`, resolved against `/PhoenixCinemaLondon.dll/`.
  Partner-ticketed events give an absolute URL (cinematik.app, eidocinema.com, japanesefilm.club),
  kept as-is. A missing or malformed `perf.URL` (partner links are hand-typed, and `new URL`
  throws on e.g. "https:// host") falls back to the event's film page with a warning.
- **Mixed programme**: Film, Documentaries, Phoenix Classics, Opera, Theatre, Ballet & Dance and
  Art Live are all kept, as before; the pipeline classifies non-film events.
  `TypeDescription` lives on the EVENT here, not the performance.
- **Ground truth**: count FUTURE `Performances[]` across the blob (the raw count includes today's
  already-started shows: 62 raw against 57 future on 2026-10-04). One performance = one screening.
  Distinct `TcsPerformance_{id}` values cover Savoy-ticketed performances only and miss partner
  links.
- **Horizon**: set by the venue's booking window, which is long for event cinema (Met Opera and
  RBO seasons) and short for new releases. 2026-10-04: film and documentary listings to 14 Nov,
  live events to 5 Jun 2027. **The pipeline's 90-day validator cap** (`screening-validator.ts`,
  `too_far_future`; only `timeSource:"iso"` gets 180) holds back performances further out: 7 of
  57 on 2026-10-04 (Met Opera / RBO, 23 Jan to 5 Jun 2027). They show as validation rejections
  each run and land once inside 90 days. Raising the cap for Savoy is a validator policy call.
- **Title-cleaning follow-ups seen in the DB (pipeline, not this scraper):** "Met Opera 2026-27:
  Macbeth" was stored as "2026-27: Macbeth"; "75 Years of Contemporary Films: Mahanagar (The Big
  City)" kept its season prefix, so it failed to merge with the L-CUT row for the same showing
  and the venue showed it twice.

### Savoy Systems platform (`src/scrapers/platforms/savoy.ts`, 2026-07-14)
- **Two DISTINCT front-end templates** — do not conflate them:
  - **Modern JSON** — homepage (root → `/{Dll}.dll/Home`) embeds `var Events = {"Events":[…]};`.
    Films carry `Performances[]` with `StartDate` ("YYYY-MM-DD") + `StartTime` ("HHMM", UK-local),
    `AuditoriumName`, `URL`, and (Lexi/Arzner) `TypeDescription`. Venues: **Rio, Lexi, The Arzner,
    Phoenix**.
  - **Legacy HTML-table** — `/{Dll}.dll/` renders server-side `div.programme` / `TcsProgramme_`
    title links / `td.PeformanceListDate` / `StartTimeAndStatus`, with **NO `var Events`**. Venues:
    **Ciné Lumière, ArtHouse Crouch End**. These need a SEPARATE table parser (not savoy.ts).
- **`platforms/savoy.ts`** handles ONLY the modern-JSON template: `extractSavoyEventsJson` (brace-
  matched blob extraction, THROWS if absent — never empty-as-success) + `parseSavoyEvents` (maps
  future performances, `combineDateAndTime` for UK-local HHMM, festival detection). Per-venue
  variation via `SavoyVenue` builders (sourceId, booking URL).
- **Label corrections (verified live 2026-07-14):** Lexi is Savoy modern-JSON, NOT "Admit One";
  The Arzner is Savoy modern-JSON (`TheArzner.dll`), NOT "Jacro" — a direct scraper is trivial and
  is the intended replacement for its L-CUT gap-fill feed; Castle is Wagtail + Admit One, NOT Savoy.
- **`.dll` name per venue**: Rio→`Rio`, Lexi→`TheLexiCinema`, Arzner→`TheArzner`,
  Phoenix→`PhoenixCinemaLondon`.

### Peckhamplex (`cinemas/peckhamplex.ts`, coming-soon added 2026-08-09)
- **Source URL patterns** — two listings, both unpaginated (verified: zero pagination links,
  complete set in one response). Declared in `LISTING_PAGES`:
  - `/films/out-now` — `required: true`. The current programming week ONLY.
  - `/films/coming-soon` — `required: false`. Dated event-cinema bookings 3-8 weeks out.
  - Film pages: `/film/{slug}`, absolute hrefs on the listings.
- **Why out-now alone gave ~4 days of coverage (the bug):** Peckhamplex turns its programme over
  weekly (Fri→Thu), so out-now publishes only to the coming Thursday — 1-7 days depending on which
  day you scrape. It is NOT a hardcoded window in our code, and it is not fixable: the venue does
  not publish regular-run showtimes further ahead. Measured 2026-08-09 (a Sunday): out-now covered
  08-09→08-13, i.e. 5 dates.
- **coming-soon is MIXED, and that is the whole point** — some entries are real dated screenings,
  some are pure release announcements:
  - On sale → has a `.book-tickets` section with `time[datetime]`, e.g. La Traviata on Sydney
    Harbour (2026-09-02 19:45), NT Live:The Misanthrope (09-22 19:30), Radiohead X Nosferatu
    (10-01 20:30), Our Land (10-05 18:30). These are legitimate screenings and are ingested.
  - Announcement only → **no `.book-tickets` element at all** (e.g. Never Had a Chance, Solo Mio,
    The Strangers - Chapter 3). The existing extraction is a `$(".book-tickets time[datetime]")`
    loop, so these yield zero screenings with no extra guard needed. Do **not** synthesise a
    screening from a release date — we store screenings, not release announcements.
  - Ratio on 2026-08-09: 4 of 7 coming-soon entries had showtimes. Result: horizon 08-13 → **10-05**
    (4 days → 57 days), 109 → 113 screenings, 5 → 9 distinct dates.
- **Horizon is site-limited, not window-limited.** 2026-10-05 is the furthest date the site
  publishes anywhere. There is nothing to gain from a wider window; do not add date-parameterised
  requests (no such endpoint exists — no date form/select on any listing).
- **Key selectors** (unchanged, reused for both listings — there is ONE parser):
  - Film URLs: `a[href*="/film/"]`
  - Showtimes: `.book-tickets time[datetime]`, attribute format `YYYY-MM-DDTHH:MM`, **UK-local**
    (converted via `ukLocalToUTC`, never the runtime TZ). Times live in
    `.date-wrapper > .btn-group > a.btn.btn-info > time`.
  - Title: `h1.page-title[itemprop="name"]` first, then fallbacks.
- **Dedup across listings:** `sourceId` is `peckhamplex-{titleSlug}-{ISO}` — derived from title +
  datetime, so it is byte-identical regardless of which listing led us to the film page. `scrape()`
  also unions film URLs through a `Set` before fetching, so a film on both listings costs one
  request, and `validate()` still dedupes on `sourceId` as a backstop. Verified: 0 duplicate
  sourceIds across the combined run.
- **Time provenance (verified 2026-09-10, regression-tested):** the `time[datetime]` attribute is
  London local with no zone designator, and on every captured showtime it agrees with the visible
  clock and with the button's analytics label (`'... : Thursday 10th September 2026 at 16:45'`).
  `parseDateTime` → `ukLocalToUTC` therefore stores 16:45 local as `15:45Z` in BST and `16:45Z` in
  GMT; `sourceId` embeds that UTC ISO. `cinemas/peckhamplex.test.ts` pins this through `scrape()`
  with fixtures reduced from a real capture (`__fixtures__/peckhamplex/PROVENANCE.json`) and a
  pinned clock (the GMT fixture is synthetic: real markup, December dates). On 2026-09-10, 20
  production rows (Spider-Man, Tony) were verified one hour later than the captured clock for the
  same film, date and Veezi purchase id, carrying a last-refresh `scraped_at` of ~06:06Z (a
  timestamp cohort, not an identified process) with no `scraper_runs` entry for that time; the 09-08 and
  09-09 diffs showed the same one-hour pattern against the same-day rescrape. The writer's origin is
  **unresolved** and out of scope for scraper work. Do not "fix" the conversion to match such rows,
  and treat a same-film-same-date one-hour diff pair at this venue as a provenance question, not a
  rekey.
- **Known pitfalls:**
  - **Dead film pages 200 and render the listing.** Retired `/film/{slug}` URLs (e.g. the 6
    `tfff-*` festival slugs linked from `/the-final-film-festival`) return HTTP 200 but serve the
    out-now listing markup, so `extractFilmTitle`'s h1 fallback yields the literal title
    **"Films Out Now"**. Harmless today only because those pages carry no `.book-tickets` element
    and therefore emit zero rows. If you ever add a listing source that links retired slugs, guard
    the title against listing headings.
  - **`/the-final-film-festival` is not a usable source.** It links 6 film pages on neither
    listing, but all 6 are the dead pages above (0 showtimes). It is also a one-off promo route,
    not a stable listing pattern — deliberately not added to `LISTING_PAGES`.
  - Accessibility strands (`/films/autism-friendly`, `/films/hard-of-hearing`,
    `/films/watch-with-baby`) and `/site-map` surface no film URLs beyond the two listings — checked
    2026-08-09, nothing to gain.
  - Site-side titles can be dirty (`NT Live:The Misanthrope` is missing a space after the colon);
    leave that to downstream title cleanup, not the scraper.
  - out-now legitimately contains films with no showtimes yet (e.g. Spa Weekend) — logged as
    "no screenings found", not an error.
- **Required vs optional:** an out-now fetch failure throws (losing the whole near-term schedule
  must fail loudly rather than persist a partial batch — same rule as Close-Up's near-term pages);
  a coming-soon failure only warns and shortens the horizon for that run.
- **Verification without touching the DB:** instantiate `createPeckhamplexScraper()` and call
  `scrape()` under `DATABASE_URL=disabled` — it returns `RawScreening[]` and performs no writes.
- Last verified (live): 2026-08-09.

### Genesis Cinema (`cinemas/genesis.ts`, Mile End, coverage audit 2026-10-04)
- **Source URL pattern:** `/whats-on/` for the film list, then one `/event/{eventCode}` page per
  film. Film links come from the hidden search list (`a[href*='/event/']` with a leading `/`; the
  visible cards use relative `event/N` hrefs, which the extractor deliberately skips as duplicates).
  Booking links are `https://genesis.admit-one.co.uk/seats/?perfCode=N` → `sourceId`
  `genesis-{perfCode}`.
- **Completeness (verified 2026-10-04):** the scraper captures every published showing. 113 of 113
  perfCodes on `/whats-on/`, and the union across all 54 event pages is the same 113. The category
  strands (`/whatson/all`, `/events`, `/filmfestival`, `/35mm`, `/qanda`, `/subtitled`,
  `/studio-screenings`, `/bartrash`, `/seasons`, `/pro-wrestling`) are subsets with no extra event
  or perfCode, so festival (LIFF) and event listings need no separate source. All 95 future L-CUT
  Genesis listings had a scraped showing at the exact same instant.
- **Date/time format:** dates come from panel ids `panel_YYYYMMDD` (explicit year); times are
  24-hour button text (`16:00`) parsed with `parseScreeningTime()`. A past date only rolls into
  next year when the date had no year (the text fallback, "13 Jan"); dated panels never roll.
- **Encoding:** pages are **Windows-1252** bytes sent as `content-type: text/html;
  charset=ISO-8859-1`, under a `<meta charset="UTF-8">` that is wrong. `fetchPage` decodes with
  the header's charset via `decodeBody()`; `response.text()` would decode UTF-8 and store U+FFFD for
  every ’ £ – (9 Genesis film rows carried it as of 2026-10-04, e.g. `I�m Still Here`, which then
  missed TMDB).
- **Known pitfalls:**
  - Festival titles carry a trailing tag: `Shorts Block 3 - LIFF`. Film identity relies on the
    shared trailing-number guard peeling that tag (see the sequel-safe section below); before the
    2026-10-04 fix, Shorts Blocks 2-12 all merged into one `Shorts Block 11 - LIFF` film, and
    L-CUT parity reported them as 9-10 "missing" even though every showing was in the DB.
  - L-CUT lists the 25 Oct event as `Steel on Film`; Genesis's own title is
    `Steel of Film (in 35 mm) + Q&A`. We store the venue's title, so L-CUT parity will keep
    reporting that one row as missing. It is a source-side spelling difference.
  - The `festivals` table holds no LIFF row (seed data says April; the 2026 edition ran at Genesis
    3-11 Oct), so LIFF showings are stored with `is_festival_screening = false`.
- **Verification without touching the DB:** call `createGenesisScraper().scrape()` from a script
  and print the result; `FestivalDetector.preload()` only reads.
- Last verified (live): 2026-10-04.

## 2026-09-08 audit integration: shared safeguards

- The screening pipeline resolves known cinema aliases and rejects unknown IDs before writes. Standalone Close-Up/Olympic IDs are canonical; metadata consolidation remains deferred.
- Superseded same-day proximity matches are **report-only**. The pipeline counts and retains candidates; no automatic deletion is available through this path. Existing `skipSupersededCleanup` still suppresses the diagnostic for partial batches. A clean write batch is not proof of complete source capture.
- Candidate counts are logged when nonzero and returned as `PipelineResult.supersededCandidates`. An unavailable report is `undefined`, not zero; reporting is best-effort and has a client-side 10-second ceiling. No row identities are captured by this count-only diagnostic.
- Validator hour/date policy uses Europe/London, not the host timezone. Bare 1–9-hour PM interpretation (including zero-padded inputs), early-time rejection, and 90/180-day horizons are unchanged pending source-aware design.
- Source excerpts live in `utils/fixtures/time-source-2026-09-08.json`. Ciné Lumière's captured `08:00` is marked Closed for Booking. PCC's captured times include AM/PM; Genesis uses 24-hour booking text; DocHouse's small sample contains afternoon/evening times. These are source observations, not evidence of stored production rows or universal historical formats.

---

## 2026-09-09 screening-loss accounting: counted units and stage boundaries

Every stage reports in one unit and every unknown is `"unavailable"`. An unmeasured
count is never written as zero. Types and conservation live in
`utils/screening-accounting.ts`; assembly across the runner seam lives in
`utils/screening-accounting-report.ts`.

**Where it is wired today: `runSingleVenue` only.** Single-venue scrapes log an
`[Accounting]` line and store the record under `scraper_runs.metadata.accounting`.
The chain per-venue path (Curzon, Picturehouse, Everyman) does **not** — it threads
`postWriteFailures` but builds no accounting, so those venues have no accounting line
and no stored record. Nothing prevents it; it is simply not wired yet. Per-venue
`parsed`, `preFiltered` and `fetchedPayloads` would be `"unavailable"` for a chain
anyway, since one `validate()` covers every venue in it.

**Counted unit.** One screening candidate — a single `RawScreening` as emitted by a
scraper. The same unit flows through every stage except fetch, whose unit is a payload.

**Stage boundaries.**

| Stage | Field | Source |
|---|---|---|
| fetch | `fetchedPayloads` | `BaseScraper.getFetchedPayloadCount()` |
| parse | `parsed` | `BaseScraper.getPreFilterReport().parsed` |
| pre-filter | `preFiltered`, `preFilteredByReason` | `BaseScraper.validate()` |
| validate | `validationRejected`, `validationRejectedByReason` | `validateScreenings` |
| accept | `accepted` | `PipelineResult.accepted` |
| write | `write.{upserted,updated,unchanged,failed}` | the pipeline write loop |
| post-write | `postWriteFailures` | `PipelineResult.postWriteFailures` |

**`fetchedPayloads` is not a request count.** It is the length of the `string[]` that
`fetchPages()` returns. A subclass hitting a bundled JSON API, or concatenating a
paginated fetch before returning, makes several HTTP calls per entry. HTTP request
volume is not measured anywhere.

**Pre-filter reason codes** (`PreFilterReason`, one per dropped candidate, evaluated
in this order): `missing_title`, `invalid_datetime`, `past_screening`,
`missing_booking_url`, `duplicate_source_id`, plus `subclass_filter`. The filter
predicates, their order and the surviving set are unchanged from before the
accounting; only the tally is new.

`subclass_filter` covers drops the base class cannot name. `validate()` is
overridable and `nickel-v2.ts` calls `super.validate()` and then drops
`MYSTERY MOVIE` titles. `scrape()` reconciles the report against what
`validate()` actually returned and attributes any shortfall here, so a Nickel batch
of one mystery screening reports `accepted: 0` instead of claiming it kept a
candidate that never left the scraper. An override returning MORE than the base
filter kept cannot be described by the report at all, so it goes `"unavailable"`.
**If you add a `validate()` override that drops rows, you need no extra work** — the
reconciliation is automatic. Do not update the counts by hand.
A scraper implementing `CinemaScraper` without extending `BaseScraper` (for example
`cinemas/lexi.ts`) reports `parsed`, `preFiltered` and `fetchedPayloads` as
`"unavailable"`. Detection is duck-typed in `asPreFilterSource`.

**Write outcomes.** `upserted` means the `INSERT ... ON CONFLICT DO UPDATE` statement
ran; Postgres inserted or updated and the statement does not say which, so the
split is not recorded. `updated` means an
`UPDATE ... WHERE id = ?` completed on a row `checkForDuplicate` had just identified.
`unchanged` means the duplicate check said skip, or a 23505 collision left the row
untouched.

`failed` means **"write outcome could not be established"**. It is a compatibility
counter, and two stronger readings are unsupported.

It does **not** prove no row persisted. `withDbTimeout` is a `Promise.race` and does
not cancel, so a statement abandoned at the 15s ceiling can commit afterwards; the
same note on `retryDeferredWrites` records that a late original insert makes the
retry hit the unique index and "fail" while the row is in the table. The legacy zero
counters on the runner's exception and cap paths carry the same caveat: zero there is
a compatibility value, not evidence that nothing was written.

It is also wider than a write failure. Three paths feed it — the write threw or was
dropped for a full deferred queue; `getOrCreateFilm` returned no id, so the whole
film group is charged without a write being attempted (a film-resolution loss, for
instance broken TMDB matching); or the film-level catch charged the batch remainder,
screenings abandoned before being attempted. So a venue whose title matching is
broken reports its loss here and can be misread as a persistence problem. Splitting
out `filmUnresolved` and `abandoned` is the honest fix and both are already distinct
code paths; it is a known follow-up.

**No write bucket proves a row reached the table.** Neither statement carries
`RETURNING` or reads a row count, so a row deleted concurrently between
`checkForDuplicate` and the `UPDATE` yields zero affected rows and still completes.
The helper is therefore named `completedWrites`. Establishing the true count needs a
`RETURNING` on both production write statements.

**Conservation.** `checkAccounting` verifies each boundary and **skips rather than
fails** when an input is `"unavailable"` — an unknown count cannot disprove
conservation, and failing on it would push callers back to fabricating zeros.
`accepted` is measured at the write loop's input, independently of the buckets, so a
candidate that reaches no write outcome is reported instead of cancelling out. A
blocked batch is validated and then refused: it reports `accepted: 0`, no completed
or unchanged writes, and boundary 2 relaxes to "survivors cover the validation
rejections".

**Post-write failures are not lost writes.** A festival-link failure happens after
the row is committed, so it is counted on `postWriteFailures`, never in
`write.failed`. It is carried through `VenueResult.screeningsPostWriteFailures`,
`scraper_runs.metadata.postWriteFailures`, `scripts/lcut-gapfill.ts` and the runner
summaries, and it still refuses the superseded-candidate report via
`shouldRunSupersededCleanup`.

The Eventive ingest (`festivals/eventive-scraper.ts`) was the producer this
counter was built for. Its persisting path, `scrapeActiveEventiveFestivals`, was
deleted on 2026-10-04 after losing its scheduler in #472, so Eventive rows now
only reach the admin dry-run route and are never saved. The counter is threaded
through every registry venue scrape and the L-CUT gap-fill because the contract
covers the whole post-write stage.

It reaches the **per-venue** layer only. `RunnerResult` has no run-level total, the
`runner_completed` log omits it, and `VenueResult.success` stays `true`, so
`tmp/scrape-run-summary.json` still shows a clean run. Read it from
`scraper_runs.metadata.postWriteFailures`, the `venue_completed` log, or the
per-venue `partial` status until a run-level rollup exists.

Known race: `withDbTimeout` is a `Promise.race` and does not cancel, so an abandoned
`insertScreening` keeps running and can report a post-write failure after the
pipeline has projected its counters (reported as zero) or just before the deferred
retry re-runs the write (which returns `unchanged`, excluded from `completedWrites`,
so the `postWriteFailures > completedWrites` check fires with no underlying error).
Closing either needs real cancellation.

**Deliberate behaviour change.** A festival-link failure used to propagate out of
`insertScreening` into the film-level catch, which counted that film's entire
remaining screening list as `failed` and abandoned it. `linkFestivalBestEffort` now
swallows and reports it, so the film's remaining screenings are written and counted.
For a venue with a failing festival link, `added` runs higher and `failed` lower than
before this change. The old numbers described writes that had in fact landed.

---

## 2026-09-10 sequel-safe film identity: trailing-number discrimination

Trigram similarity and TMDB's title scoring both read a film and its sequel as
near-identical. In the 2026-09-09 full run `"Practical Magic 2"` was accepted as
`"Practical Magic"` at 89% in **36** logged matches, and
`"Mockingjay - Part 2"` as `"Mockingjay - Part 1"` at 80%. Two guards now sit on
the two matching paths, both comparing the number a title carries rather than
raising any threshold.

**The helper** lives in `src/lib/title-patterns.ts` (DB-free, so both matchers
can share it without pulling Drizzle into `src/lib/tmdb/match.ts`):

| Function | Answers |
|---|---|
| `sequelMarkerOf(title)` | which instalment this is, or null |
| `trailingNumberOf(title)` | the number that identifies the title, instalment or not |
| `disagreesOnTrailingNumber(a, b)` | whether two titles disagree about it |

The two readings are deliberately separate. `Blade Runner 2049` has **no
instalment marker** — nothing should ever call it the 2049th Blade Runner — but
2049 still identifies it, so `trailingNumberOf` reports it and identity
comparison uses that. Comparison is on **values**, so `Halloween II` and
`Halloween 2` agree, as do `Blade Runner 2049` and
`BLADE RUNNER 2049 (4K Restoration)`.

**Supported forms.** Arabic numerals; Roman numerals I-XXX (canonical
round-trip only, so `MIX` and `LIV` are not numbers); instalment words
`part`, `pt`, `vol`, `volume`, `chapter`, `episode`, `ep`, `book`, `series`,
`season`, `day`, each optionally followed by a spelled-out `one`-`twenty`
(`Dune: Part Two`); four-digit years as identity numbers but never as
instalments. Trailing bracketed decoration is peeled first, so
`Toy Story 5 (BIA)` and `Sing 2 (Sing-Along)` still read 5 and 2. So is a
trailing upper-case festival tag after a dash (`Shorts Block 3 - LIFF` reads 3),
unless the tag is itself a Roman instalment (`Rocky - IV` reads 4); added
2026-10-04 after Genesis's LIFF Shorts Blocks 2-12 merged into one film. Of the
32 film titles ending in ` - TAG` on that date, only `Shorts Block 11 - LIFF`
gained a number.

**Intentionally unsupported, and why.** A number needs a base title in front of
it, so `X` (2022), `M` (1931), `1917` and a bare `II` carry none — they are
titles, not numbered things. A trailing explicit date carries none either, which
leaves the run's `Baby Comptines 07/10/2026` family (9 distinct wrong merges,
differing only by date) to whatever guard handles dated instances; those are
real merges but they are not sequels. Word numerals without an instalment word
are not read, so a bare `Two` is invisible. Month-differing titles
(`… Quarterly Meeting September 2026` vs `… June 2026`) both read 2026 and agree,
so the guard is silent there.

**Known imprecision.** A title whose last token is a single Roman letter reads
as a number, so `Malcolm X` reports 10 and `Who Am I` reports 1. The outcome
stays conservative — such a title only ever fails to match a candidate whose
number differs, and a true variant keeps the same trailing letter — but the
number itself is meaningless.

**Where the guards sit.**

1. `findMatchingFilm` (`src/lib/film-similarity.ts`) rejects a disagreeing
   candidate **before** the year window, because the year window needs a year on
   both sides and could not see this at all: 27 of the 36 acceptances logged no
   year rejection, and the other 9 came on the line immediately after the 1998
   row was rejected on year. The films table holds a second row of the same
   title with a NULL year, which the window cannot judge, and that is a
   plausible explanation for those 9 — the log does not name the row it
   accepted, so which row each took is not established. Rejection `continue`s,
   so a correct later candidate is still reached.
2. `findBestMatch` (`src/lib/tmdb/match.ts`) filters candidate **fields** before
   scoring. Guarding only the DB path would have moved the wrong match here
   rather than removed it, since `getOrCreateFilm` hands TMDB the very title the
   DB guard just refused, and `calculateSimilarity` awards a containment bonus
   (`0.8 + shorter/longer * 0.2`) that scores a base title ~0.976 against its
   own sequel.

**Field eligibility in the TMDB path** — a candidate offers `title` and
`original_title`, and each is admitted or refused **whole**:

- empty, or empty once normalized, is not evidence. `calculateSimilarity` treats
  an empty normalized string as contained in everything and returns its 0.8
  floor, so a non-Latin original like `魔法` (non-empty raw, empty normalized)
  would otherwise clear `minTitleSimilarity` and supply a spurious
  agreement;
- a field whose number disagrees with the search title is refused, and its
  similarity is not used in any path. Judging identity on one field and
  similarity on the other accepted candidates that were wrong on every field
  individually — an unrelated `title` lending "carries no number, nothing
  conflicts" while a conflicting `original_title` lent all the similarity.

The similarity score is then the max over eligible fields only. A candidate with
no eligible field is skipped.

**Not addressed here.** The films table holds duplicate rows that this guard
does not clean up: two `Practical Magic` (1998 and year-NULL), two
`Selected 16`, two `Toy Story 5`. Existing rows already pointed at a wrong film
stay wrong — repair belongs to the rematch sweep
(`scripts/rematch-unmatched-films.ts`), not to the matcher.

---

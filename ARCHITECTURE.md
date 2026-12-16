# Pictures architecture

The public site and API deploy separately. A Node process collects listings outside the page request path. PostgreSQL holds the shared programme.

```mermaid
flowchart LR
    V[Cinema sites and feeds] --> S[Venue adapters]
    S --> P[Validate and match]
    T[TMDB] --> P
    P --> D[(PostgreSQL)]
    D --> A[Next.js API]
    A --> W[SvelteKit site]
    A --> M[Admin]
    W --> B[Venue booking]
```

## Collect

[Cinema configuration](src/config/cinema-registry.ts) describes venues. The [scraper registry](src/scrapers/registry.ts) maps tasks to factories for single venues, multi-venue operators and chains. The [runner](src/scrapers/runner-factory.ts) handles health checks, retries, accounting and persistence.

- Prefer structured data where a venue publishes it. [Savoy](src/scrapers/platforms/savoy.ts) reads embedded JSON and lets each cinema supply its own booking URL and identity rules.
- [Prince Charles Cinema](src/scrapers/cinemas/prince-charles.ts) parses HTML. A sold-out performance can still exist when its ticket link disappears.
- [BFI](src/scrapers/cinemas/bfi.ts) has browser and programme fallbacks. See the [playbook](src/scrapers/SCRAPING_PLAYBOOK.md) for fetch budgets and venue-specific caveats.

The [unified command](src/scripts/run-scrape-and-enrich.ts) invokes [scrape-all](src/lib/jobs/scrape-all.ts), compares listings with L-CUT, applies reviewed decisions, runs enrichment and reports gaps. It writes checkpoints and reports under the local `tmp/` directory. The command also runs write-enabled subprocesses. There is no repository cron schedule.

## Resolve and store

1. Preserve the venue's performance identity where available. Parse the venue's local clock with [London date helpers](src/scrapers/utils/date-parser.ts) and store UTC instants.
2. Separate programme labels from the [film title](src/scrapers/utils/film-title-cleaner.ts). Look up [known films](src/scrapers/utils/film-matching.ts) and check candidates against available hints. A film can exist without a TMDB ID.
3. Persist a [screening](src/db/schema/screenings.ts) against a [film](src/db/schema/films.ts) and [cinema](src/db/schema/cinemas.ts). The database enforces uniqueness on venue and non-null source ID, plus film, venue and start time. Some fallback keys contain the time, so a reschedule can still need reconciliation.
4. Report anomalous counts and missing listings. A partial scrape alone cannot establish a cancellation. [Reconciliation](src/scripts/reconcile-phantom-screenings.ts) has a separate preview and explicit write path.

## Serve and render

The root Next.js app exposes [API routes](src/app/api) backed by [Drizzle repositories](src/db/repositories) on PostgreSQL. Clerk protects admin workflows. The SvelteKit public site has no sign-in. Saves and preferences live in the browser.

The [home loader](frontend/src/routes/+page.server.ts) requests a rolling 14-day window and daily picks. The [root layout](frontend/src/routes/+layout.server.ts) provides venue summaries. Server loads use the [API helper](frontend/src/lib/server/api.ts). Browser requests to `/api` use [Vite's local proxy](frontend/vite.config.ts) or [Vercel rewrites](frontend/vercel.json).

A cached page can contain a showing that has just started. The [hydration clock](frontend/src/lib/hydration-clock.svelte.ts) uses the server timestamp for the initial render and switches to the browser clock after mount. This keeps titles and posters aligned as expired screenings drop out.

## Local development

- **UI only** — follow the [frontend guide](frontend/README.md). No private configuration is required.
- **Backend** — run `npm ci` in the root. Copy [.env.local.example](.env.local.example) to `.env.local` if you need database or provider access. Use a dedicated development database. Run `npm run dev` for the API and admin on port 3000.
- **Schema** — use an isolated database with the current schema. Review [migrations](src/db/migrations) alongside the [Drizzle schema](src/db/schema). Some indexes, generated search columns and SQL changes are outside the Drizzle journal. A schema push alone does not reproduce all database features.
- **Tests** — the root suite uses Vitest. The frontend has its own type check, Vitest suite and Playwright projects. [CI](.github/workflows/test.yml) checks the UI types with both packages installed and runs the browser suite independently.

| Command at the root | Effect |
| --- | --- |
| `npm run scrape -- --list` | List registered adapters |
| `npm run scrape -- rio` | Fetch one venue and persist results |
| `npm run scrape:unified` | Collect, enrich and update the configured database |
| `npm run reconcile:plan -- rio-dalston` | Preview candidate removals after a successful scrape |

Check your target database before running any write command. Optional fetch services can incur charges. Keep local credentials and generated reports out of Git.

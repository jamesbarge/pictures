/**
 * The scheduled writer only collects listings. Keep the default invocation
 * read-only so the watchdog can run independently of any scraping process.
 */
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { getActiveCinemaIds } from "@/config/cinema-registry";
import { db, isDatabaseAvailable, withDbTimeout } from "@/db";
import { runScrapeAll } from "@/lib/jobs/scrape-all";
import { getScrapedCinemaIds } from "@/scrapers/registry";
import { classifyLcutTargets, runLcutGapfill } from "../../scripts/lcut-gapfill";

type Observation = {
  id: string;
  status: string | null;
  found: number | null;
  upcoming: boolean;
  refreshed: boolean;
};

export function assessCoverage(expected: string[], observations: Observation[]) {
  const byId = new Map(observations.map(row => [row.id, row]));
  const quiet: string[] = [];
  const unhealthy: string[] = [];
  for (const id of expected) {
    const row = byId.get(id);
    if (!row || row.status !== "success" || row.found == null) {
      unhealthy.push(id);
    } else if (row.found === 0 && !row.upcoming) {
      quiet.push(id);
    } else if (row.found === 0 || !row.refreshed) {
      unhealthy.push(id);
    }
  }
  const refreshed = expected.length - unhealthy.length - quiet.length;
  return { quiet, unhealthy, refreshed, ok: refreshed > 0 && unhealthy.length === 0 };
}

async function readObservations(since: Date) {
  // Keep a later recovery after a failed attempt. Count actual upcoming writes
  // separately from raw yields, including after a partial chain scrape.
  // Listings may have started between publication and the watchdog.
  const rows = await withDbTimeout(db.execute<Observation>(sql`
    select c.id, r.status, r.screening_count as found,
      exists(select 1 from screenings s where s.cinema_id=c.id and s.datetime >= r.started_at) as upcoming,
      exists(select 1 from screenings s where s.cinema_id=c.id and s.datetime >= r.started_at
             and s.scraped_at >= r.started_at) as refreshed
    from cinemas c
    left join lateral (
      select status, screening_count, started_at from scraper_runs
      where cinema_id = c.id and started_at >= ${since.toISOString()}::timestamptz
        and completed_at is not null
      order by started_at desc, completed_at desc limit 1
    ) r on true
    where c.is_active
  `), 15_000, "programme publication check");
  return [...rows];
}

function report(line: string) {
  // Only counts and IDs from the static registry may reach the public summary.
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + "\n\n");
  }
}

// Keep these UTC slots in sync with the writer cron in programme.yml.
export function latestSlot(now: Date) {
  const slot = new Date(now);
  slot.setUTCHours(17, 27, 0, 0);
  while (slot > now) slot.setUTCHours(slot.getUTCHours() - 12);
  return slot;
}

function checkTarget() {
  const url = new URL(process.env.DATABASE_URL!);
  const ref = url.hostname.endsWith(".pooler.supabase.com")
    ? decodeURIComponent(url.username).split(".").at(-1)
    : /^db\.([a-z0-9]+)\.supabase\.co$/.exec(url.hostname)?.[1];
  if (!ref || createHash("sha256").update(ref).digest("hex") !== process.env.EXPECTED_PROJECT_SHA256) {
    throw new Error("Unexpected Supabase project");
  }
}

export async function refreshProgramme(write = false): Promise<boolean> {
  if (!isDatabaseAvailable) throw new Error("Missing database configuration");
  const active = getActiveCinemaIds();
  const registered = getScrapedCinemaIds();
  const direct = active.filter(id => registered.has(id));
  const { sourceOnly } = classifyLcutTargets(registered);
  const feed = new Set(active.filter(id => sourceOnly.has(id)));
  if (direct.length === 0 || direct.length + feed.size !== active.length) {
    throw new Error("Unmapped active cinema");
  }
  if (write || process.env.EXPECTED_PROJECT_SHA256) checkTarget();
  const since = latestSlot(new Date());
  let observations = await readObservations(since);
  let successful = true;
  if (write) {
    // The legacy Actions secret may point at an old installation. Fail closed
    // before the first write unless the current Supabase roster is present.
    const present = new Set(observations.map(row => row.id));
    if (!process.env.TMDB_API_KEY ||
        !active.every(id => present.has(id))) {
      throw new Error("Check Supabase, active venues and TMDB configuration");
    }
    const endpoint = new URL("https://api.themoviedb.org/3/configuration");
    endpoint.searchParams.set("api_key", process.env.TMDB_API_KEY);
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok || !(await response.json()).images) throw new Error("TMDB preflight failed");
    const started = new Date();
    const result = await runScrapeAll({ skipEnrichment: true });
    successful = result.totalFailed === 0 && result.totalSucceeded > 0;
    observations = await readObservations(started);
  }
  const coverage = assessCoverage(direct, observations);
  report(`Direct sources refreshed: ${coverage.refreshed}/${direct.length}. Quiet: ${coverage.quiet.join(", ") || "none"}.`);
  if (coverage.unhealthy.length) report(`Check venues: ${coverage.unhealthy.join(", ")}.`);

  if (write && coverage.refreshed > 0 && feed.size > 0) {
    const result = await runLcutGapfill({ execute: true, executeTargets: feed });
    const missing = [...feed].filter(id => !result.venues.some(v => v.venue === id && v.total > 0));
    const ok = missing.length < feed.size && !result.totalFailed && !result.totalPostWriteFailures;
    report(`Feed-only venues listed: ${feed.size - missing.length}/${feed.size}. Unmapped names: ${result.unmapped.length}.`);
    if (missing.length) report(`No feed listings: ${missing.join(", ")}.`);
    successful = successful && ok;
  }
  return successful && coverage.ok;
}

if (process.argv[1]?.endsWith("/refresh-programme.ts")) {
  const mode = process.argv[2] ?? "--check";
  if (process.argv.length > 3 || !["--check", "--refresh"].includes(mode)) {
    throw new Error("Expected --check or --refresh");
  }
  refreshProgramme(mode === "--refresh").then(ok => {
    process.exit(ok ? 0 : 1);
  }).catch(() => {
    report("Programme job failed. Check the database target, venue roster, API credentials and source health privately.");
    process.exit(1);
  });
}

/**
 * Scrape-All Orchestrator — pure-Node job module.
 *
 * Extracted out of src/trigger/scrape-all.ts so the same logic runs locally
 * (Bree scheduler, CLI, admin API) without any the cloud orchestrator dependency. The
 * trigger wrapper is now a thin shim that calls runScrapeAll().
 *
 * Fans out scrapers in 4 waves using the in-process registry:
 *   1. Chains  (3 scrapers, parallel)
 *   2. Playwright independents (7 scrapers, parallel cap 4)
 *   3. Cheerio / API independents (20 scrapers, parallel cap 4)
 *   4. Enrichment — Letterboxd ratings + post-scrape enrichment hooks
 *
 * Replaces the cloud orchestrator's `batch.triggerAndWait` with a local Promise.all-based
 * fan-out, capped at concurrency=4 per wave to avoid overwhelming the host.
 * Logs anomaly/failure/zero-count signals via summariseRunsSince and
 * dispatches a Telegram digest at the end (same shape as before).
 */

import { gte, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { scraperRuns } from "@/db/schema/admin";
import { cinemas } from "@/db/schema/cinemas";
import { screenings } from "@/db/schema/screenings";
import { sendTelegramAlert } from "@/lib/telegram";
import { stampProgress } from "@/lib/scrape-progress";
import { runScraper, isConnectionError, isChallengeError } from "@/scrapers/runner-factory";
import { getCinemaById } from "@/config/cinema-registry";
import {
  SCRAPER_REGISTRY,
  type ScraperRegistryEntry,
  type ScraperWave,
} from "@/scrapers/registry";

interface AnomalySummary {
  anomalies: { name: string; type: string; count: number; baseline: number | null }[];
  failures: { name: string; reason: string }[];
  zeroCounts: { name: string }[];
}

/**
 * Inspect runs from this orchestration window for anomalies, failures, and
 * zero-count returns. Zero-count without a baseline still warrants attention —
 * 66/67 cinemas had no baseline as of the 2026-04-26 audit, so anomaly
 * detection silently passed every run unless we add this fallback.
 */
async function summariseRunsSince(since: Date): Promise<AnomalySummary> {
  const runs = await db
    .select({
      cinemaName: cinemas.name,
      status: scraperRuns.status,
      anomalyType: scraperRuns.anomalyType,
      screeningCount: scraperRuns.screeningCount,
      baselineCount: scraperRuns.baselineCount,
      anomalyDetails: scraperRuns.anomalyDetails,
    })
    .from(scraperRuns)
    .innerJoin(cinemas, eq(scraperRuns.cinemaId, cinemas.id))
    .where(gte(scraperRuns.startedAt, since));

  const anomalies: AnomalySummary["anomalies"] = [];
  const failures: AnomalySummary["failures"] = [];
  const zeroCounts: AnomalySummary["zeroCounts"] = [];

  for (const r of runs) {
    if (r.status === "anomaly") {
      anomalies.push({
        name: r.cinemaName,
        type: r.anomalyType ?? "unknown",
        count: r.screeningCount ?? 0,
        baseline: r.baselineCount,
      });
    } else if (r.status === "failed" || r.status === "partial") {
      // `partial` (lost writes) reports here rather than nowhere. recordScraperRun
      // downgrades success/anomaly -> partial when failedWrites > 0 and sets
      // anomalyDetails.errorMessage to "N screening write(s) failed …", so the
      // reason below is already populated. Without this branch a venue that lost
      // 31 writes matches none of the three cases and the digest calls the run
      // clean — which is exactly the blind spot the partial status was added to
      // remove.
      failures.push({
        name: r.cinemaName,
        reason:
          (r.anomalyDetails as { errorMessage?: string } | null)?.errorMessage ?? "unknown",
      });
    } else if (r.status === "success" && (r.screeningCount ?? 0) === 0) {
      zeroCounts.push({ name: r.cinemaName });
    }
  }

  return { anomalies, failures, zeroCounts };
}

interface WaveSummary {
  label: string;
  succeeded: number;
  failed: number;
  total: number;
  /**
   * Free text for rows that are a correction rather than a wave. The challenge
   * retry reports through this with zero counts, so it cannot inflate the
   * venue arithmetic while still appearing in the digest.
   */
  note?: string;
}

/**
 * Concurrency ceiling shared by every scrape wave.
 *
 * `DB_POOL_MAX` must be sized ABOVE this (see src/db/index.ts): postgres-js
 * allocates exactly `max` Connection objects up front and a wedged conn holds
 * its slot for minutes, so a pool merely equal to this leaves no headroom.
 * Kept as one constant because the two call sites previously repeated `4` as a
 * literal with nothing tying it to the pool size.
 */
export interface ScrapeConcurrencyPlan {
  /** Independents pool (Playwright + Cheerio waves, and the challenge retry). */
  independents: number;
  /** Chains pool. */
  chains: number;
  /** Run the two pools at the same time (false: independents, then chains). */
  parallel: boolean;
}

const MAX_INDEPENDENTS = 8;
const MAX_CHAINS = 3;

/**
 * Size the scrape pools from the DB pool, keeping one connection spare.
 *
 * Scrape v2 runs the independents (up to 8) and chains (up to 3) pools at the
 * same time. That needs DB_POOL_MAX >= 12. The admin route on Vercel runs with
 * the serverless default of 1, where 11 venues would queue on one connection,
 * blow their wall-clock caps and trip the run breaker (2026-09-20: 25 of 31
 * venues lost). So the pools shrink to fit `poolMax - 1` slots, and with only
 * one slot to spare they run one after the other. SCRAPE_CONCURRENCY sets the
 * independents pool for experiments, clamped so the total still fits.
 */
export function planScrapeConcurrency(
  poolMax: number,
  override?: number,
): ScrapeConcurrencyPlan {
  // A malformed DB_POOL_MAX ("twelve") must not become NaN workers: that
  // starts zero workers and marks every venue as skipped.
  const pool = Number.isFinite(poolMax) ? Math.floor(poolMax) : 1;
  const budget = Math.max(1, pool - 1);
  if (budget === 1) return { independents: 1, chains: 1, parallel: false };
  // SCRAPE_CONCURRENCY sets the independents pool, clamped to the budget; the
  // chains pool and parallelism still have to fit what is left.
  const forced =
    override !== undefined && Number.isFinite(override) && override >= 1
      ? Math.min(Math.floor(override), budget)
      : undefined;
  if (forced !== undefined) {
    const left = budget - forced;
    return left >= 1
      ? { independents: forced, chains: Math.min(MAX_CHAINS, left), parallel: true }
      : { independents: forced, chains: Math.min(MAX_CHAINS, budget), parallel: false };
  }
  const chains = Math.min(MAX_CHAINS, Math.max(1, budget - MAX_INDEPENDENTS));
  const independents = Math.min(MAX_INDEPENDENTS, Math.max(1, budget - chains));
  return { independents, chains, parallel: true };
}

const CONCURRENCY = planScrapeConcurrency(
  process.env.DB_POOL_MAX ? Number(process.env.DB_POOL_MAX) : 1,
  process.env.SCRAPE_CONCURRENCY ? Number(process.env.SCRAPE_CONCURRENCY) : undefined,
);
const WAVE_CONCURRENCY = CONCURRENCY.independents;
const CHAIN_CONCURRENCY = CONCURRENCY.chains;

/**
 * Open every pool slot with a trivial query before wave 1 starts.
 *
 * Measured 2026-08-09 (108 samples): a session's FIRST `initFilmCache` wave ran
 * 9,870-12,368ms per slot and one wave expired its 15s withDbTimeout on all four
 * slots simultaneously, while every wave after the pooler had warmed ran
 * 349-3,791ms. Host load did not explain it — sub-1s waves occurred at 1-min load
 * 6.6 and the 15s wave at 6.99 — so it is pooler-side connection setup.
 *
 * That stall lands exactly on wave 1, where four venue pipelines each build the
 * film cache for the first time, and each expiry costs 4 retry attempts that
 * re-scrape the venue's site. Four concurrent `select 1` handshakes were measured
 * at ~0.7s total, so this is a very cheap premium against losing a whole wave.
 *
 * Advisory: a failure here means a slow first wave, not a reason to abort a run.
 */
async function warmConnectionPool(): Promise<void> {
  const parsedSlots = Number(process.env.DB_POOL_MAX ?? 1);
  const slots = Number.isFinite(parsedSlots) ? Math.max(1, Math.floor(parsedSlots)) : 1;
  const concurrent = CONCURRENCY.parallel
    ? WAVE_CONCURRENCY + CHAIN_CONCURRENCY
    : Math.max(WAVE_CONCURRENCY, CHAIN_CONCURRENCY);
  console.log(
    `[scrape-all] concurrency: ${WAVE_CONCURRENCY} independents + ${CHAIN_CONCURRENCY} chains, ` +
      `${CONCURRENCY.parallel ? "in parallel" : "one pool after the other"} (DB_POOL_MAX=${slots})`,
  );
  // The plan already fits `poolMax - 1`; warn only if the pool is too small
  // for even one venue plus a spare slot.
  if (concurrent > Math.max(1, slots - 1)) {
    console.warn(
      `[scrape-all] DB_POOL_MAX=${slots} leaves no headroom above wave concurrency ` +
        `${concurrent} (independents + chains). Venues then queue on connection acquisition and can blow ` +
        `their wall-clock cap; isConnectionError counts a cap expiry as a connection ` +
        `failure, so three of them trip the run breaker and every remaining scraper is ` +
        `skipped without being attempted. Measured 2026-09-20: 25 of 31 venues lost, ` +
        `electric 852s -> 6.4s once the pool was raised. Set DB_POOL_MAX=${concurrent + 1} or more in .env.local.`,
    );
  }
  const startedAt = Date.now();
  try {
    await Promise.all(Array.from({ length: slots }, () => db.execute(sql`select 1`)));
    console.log(
      `[scrape-all] warmed ${slots} pool slot(s) in ${Date.now() - startedAt}ms`,
    );
  } catch (error) {
    console.warn(
      `[scrape-all] pool warm-up failed after ${Date.now() - startedAt}ms ` +
        `(continuing — first wave may be slow): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// ============================================================================
// Run-level circuit breaker (plan 001)
// ============================================================================

/**
 * Breaker threshold K: abort the run after K consecutive connection-level
 * scraper failures. Default 3; override via SCRAPE_BREAKER_THRESHOLD.
 */
const BREAKER_THRESHOLD = (() => {
  const parsed = Number(process.env.SCRAPE_BREAKER_THRESHOLD);
  // A malformed value must fall back to the default, never NaN — a NaN
  // threshold makes `consecutive >= NaN` always false, silently disabling
  // the breaker.
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 3;
})();

/**
 * Warn threshold for consecutive failures of ANY type (not just connection).
 * Deliberately does NOT abort: the fewest-screenings-first ordering
 * front-loads broken cinemas, so a burst of ordinary failures at run start
 * is expected — but a long streak (e.g. Cloudflare blocking the host IP)
 * deserves a mid-run Telegram warn instead of silence until the digest.
 * Default 6; override via SCRAPE_BREAKER_ANY_THRESHOLD.
 */
const BREAKER_ANY_WARN_THRESHOLD = (() => {
  const parsed = Number(process.env.SCRAPE_BREAKER_ANY_THRESHOLD);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 6;
})();

/** Run-scoped circuit breaker shared across all scrape waves. */
export interface RunBreaker {
  /** True once the breaker has tripped — workers stop pulling new tasks. */
  isTripped: () => boolean;
  /**
   * Record one scraper-entry outcome. Connection-level failures (see
   * isConnectionError) increment the consecutive-failure counter; any
   * success or ordinary site failure resets it to 0.
   */
  record: (source: string, outcome: { succeeded: boolean; errors?: string[] }) => void;
}

/**
 * Create a run-level circuit breaker. After 2026-06-09's 13.7h stall (a
 * wedged Supabase pooler turned four venue scrapes into futile 13.4h retry
 * loops and took the whole DB offline), K consecutive connection failures
 * trip the breaker and the remaining scrapers + enrichment are skipped.
 * Worst-case time-to-trip is bounded by the venue wall-clock caps of the
 * entries in flight (a chain-heavy first wave can take a couple of hours,
 * since each entry only records its outcome on completion) — a huge
 * improvement on 13.7h, but not literally "minutes" in every shape of run.
 *
 * NOTE: the counter is mutated cooperatively by the wave worker pool
 * (concurrency cap 4) — fine single-threaded; revisit if scraping ever
 * moves to true parallelism.
 */
export function createRunBreaker(
  threshold: number = BREAKER_THRESHOLD,
  onTrip?: (source: string, count: number, lastError: string) => void,
  anyFailureWarnThreshold: number = BREAKER_ANY_WARN_THRESHOLD,
  onAnyFailureStreak?: (source: string, count: number, lastError: string) => void,
): RunBreaker {
  let consecutive = 0;
  let tripped = false;
  // Second, softer counter: consecutive failures of ANY type. Fires the
  // one-shot warn callback and keeps going — never aborts (see
  // BREAKER_ANY_WARN_THRESHOLD for why aborting here would be wrong).
  let anyConsecutive = 0;
  let anyWarned = false;
  return {
    isTripped: () => tripped,
    record(source, outcome) {
      if (outcome.succeeded) {
        consecutive = 0;
        anyConsecutive = 0;
        return;
      }
      anyConsecutive++;
      if (!anyWarned && anyConsecutive >= anyFailureWarnThreshold) {
        anyWarned = true;
        onAnyFailureStreak?.(
          source,
          anyConsecutive,
          outcome.errors?.[0] ?? "scraper returned success=false",
        );
      }
      const connError = (outcome.errors ?? []).find((e) => isConnectionError(e));
      if (connError === undefined) {
        consecutive = 0;
        return;
      }
      consecutive++;
      if (!tripped && consecutive >= threshold) {
        tripped = true;
        onTrip?.(source, consecutive, connError);
      }
    },
  };
}

/**
 * Run an array of async tasks with a concurrency cap. Resolves once all
 * tasks settle — never rejects (errors are surfaced via task return values).
 *
 * If `shouldStop` returns true, workers stop pulling new tasks; entries that
 * never started are recorded as rejected with "circuit breaker tripped".
 */
export async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  limit: number,
  shouldStop?: () => boolean,
): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      if (shouldStop?.()) return;
      const idx = cursor++;
      if (idx >= tasks.length) return;
      try {
        const value = await tasks[idx]();
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => worker());
  await Promise.all(workers);

  // Mark tasks the breaker prevented from starting.
  for (let i = 0; i < tasks.length; i++) {
    if (results[i] === undefined) {
      results[i] = { status: "rejected", reason: new Error("circuit breaker tripped") };
    }
  }
  return results;
}

/** Run a single scraper-registry entry and return wave-summary contribution. */
/**
 * Compute the breaker outcome for a completed scraper entry.
 *
 * Any write proves the DB is alive — a wedged pooler can't write — so a
 * 12-venue chain with 11 successes and one site timeout counts as
 * breaker-success, not as a consecutive connection failure. Only entries
 * that failed AND wrote nothing feed their per-venue error messages to the
 * breaker (where isConnectionError decides if they count).
 *
 * ONE EXCEPTION, and it is the reason `succeeded` is not simply
 * `result.success`: a venue whose observability diff failed open. The pipeline
 * deliberately keeps such a venue successful — its scraped rows are written and
 * it must not be retried (see the diff call site in src/scrapers/pipeline.ts) —
 * but the diff's two lookups are this run's pool-starvation canary. They
 * measure 0.6-1.1s against a 15s withDbTimeout ceiling, 13-100x headroom, so
 * their expiry never means "the diff was slow", only "the pool is starved".
 * Before the diff failed open, that expiry produced a failed venue whose error
 * contained withDbTimeout's "(client-side)" marker and three in a row aborted
 * the run; failing open silently removed the only automatic abort for a starved
 * run, which is the shape of the 11-hour zombie the breaker exists to prevent.
 * So an infrastructure-flavoured diff failure withdraws the DB-is-alive claim
 * and contributes its reason to `errors` — the venue keeps its data and its
 * success, the run keeps its canary.
 *
 * A diff failure that is NOT infrastructure (a genuine bug in
 * generateScrapeDiff) is ignored here: it carries no signal about the pool, and
 * aborting 71 venues over a diff bug would be its own outage. isConnectionError
 * — the breaker's own predicate — draws that line, so there is no second,
 * drifting copy of the classification.
 *
 * Exported for tests: this is the seam between runScraper's results and the
 * run-level circuit breaker.
 */
export function breakerOutcomeFor(result: {
  success: boolean;
  totalScreeningsAdded: number;
  totalScreeningsUpdated: number;
  venueResults: Array<{ success: boolean; error?: string; diffFailed?: string }>;
}): { succeeded: boolean; errors: string[] } {
  const infraDiffFailures = result.venueResults
    .map((v) => v.diffFailed)
    .filter((reason): reason is string => !!reason && isConnectionError(reason));

  // The diff is not the only withDbTimeout on the venue path: initFilmCache
  // (pipeline.ts) sits OUTSIDE the diff's fail-open catch, so its expiry throws
  // out of processScreenings and 4a's per-venue catch marks just that venue
  // failed. In a chain the 10 healthy siblings still wrote, so
  // totalScreeningsAdded > 0 and record() would reset the counter — losing the
  // starvation signal in precisely the shape that produced the 2026-08-05
  // cascade. These errors are already in `errors` below; the bug was only that
  // `succeeded` stayed true and short-circuited the classification.
  //
  // Matched on "(client-side)" alone, NOT the whole isConnectionError set: that
  // predicate also matches "(venue wall-clock cap)", and one slow venue in an
  // otherwise healthy chain is not evidence the pool is starved.
  //
  // The literal is inlined rather than imported from @/db (which exports it as
  // DB_TIMEOUT_MARKER, the sole producer) because breakerOutcomeFor is a pure
  // function exported for tests, and the suites that exercise it mock @/db —
  // importing a constant through that mock resolves to undefined at runtime.
  const infraVenueFailures = result.venueResults
    .filter((v) => !v.success && v.error?.includes("(client-side)"))
    .map((v) => v.error as string);

  return {
    // record() short-circuits on `succeeded` and resets the counter, so a
    // starved-but-successful venue has to stop claiming success for its
    // "(client-side)" reason in `errors` to ever be classified.
    succeeded:
      (result.success ||
        result.totalScreeningsAdded + result.totalScreeningsUpdated > 0) &&
      infraDiffFailures.length === 0 &&
      infraVenueFailures.length === 0,
    errors: [
      ...result.venueResults
        .filter((v) => !v.success && v.error)
        .map((v) => v.error as string),
      ...infraDiffFailures,
    ],
  };
}

async function runScraperEntry(
  entry: ScraperRegistryEntry,
  waveLabel: string,
  breaker?: RunBreaker,
  onEntryComplete?: (taskId: string) => void | Promise<void>,
): Promise<{ succeeded: boolean; error?: string }> {
  const taskId = entry.taskId.replace(/^scraper-/, "");
  const startedAt = new Date();
  const startedAtIso = startedAt.toISOString();
  console.log(`[scrape-all] ${waveLabel}: ${taskId} started`);
  await stampProgress({
    wave: waveLabel,
    cinemaId: taskId,
    phase: "scraper-entry-start",
    startedAt: startedAtIso,
  });
  try {
    const config = entry.buildConfig();
    const result = await runScraper(config, { useValidation: true });
    const ms = Date.now() - startedAt.getTime();
    console.log(
      `[scrape-all] ${waveLabel}: ${taskId} done ${ms}ms ${
        result.success ? "ok" : "fail"
      } (added ${result.totalScreeningsAdded}, updated ${result.totalScreeningsUpdated})`,
    );
    await stampProgress({
      wave: waveLabel,
      cinemaId: taskId,
      phase: "scraper-entry-done",
      startedAt: startedAtIso,
      durationMs: ms,
      meta: {
        ok: result.success,
        added: result.totalScreeningsAdded,
        updated: result.totalScreeningsUpdated,
      },
    });
    // Feed the circuit breaker: runScraper rarely throws (venue failures —
    // including wall-clock-cap timeouts — are folded into venueResults), so
    // connection errors must be detected from the per-venue error messages.
    breaker?.record(taskId, breakerOutcomeFor(result));
    if (result.success) {
      // Checkpoint hook for --resume; a failed hook must not fail the entry.
      try {
        await onEntryComplete?.(taskId);
      } catch (err) {
        console.warn(`[scrape-all] onEntryComplete(${taskId}) failed:`, err);
      }
    }
    // Surface the per-venue error text. `runScraper` never throws for a scrape
    // failure — every error, including wall-clock-cap timeouts, is folded into
    // venueResults — so without this the caller only ever sees the generic
    // "scraper returned success=false" and cannot tell an anti-bot challenge
    // from a parser fault. Joined rather than first-only so a chain with one
    // blocked venue among healthy siblings still reports the block.
    const venueErrors = result.venueResults
      .filter((v) => !v.success && v.error)
      .map((v) => v.error)
      .join("; ");
    return { succeeded: result.success, error: venueErrors || undefined };
  } catch (err) {
    const ms = Date.now() - startedAt.getTime();
    const message = err instanceof Error ? err.message : String(err);
    console.log(`[scrape-all] ${waveLabel}: ${taskId} threw after ${ms}ms: ${message}`);
    await stampProgress({
      wave: waveLabel,
      cinemaId: taskId,
      phase: "scraper-entry-error",
      startedAt: startedAtIso,
      durationMs: ms,
      error: message,
    });
    breaker?.record(taskId, { succeeded: false, errors: [message] });
    return { succeeded: false, error: message };
  }
}

/**
 * Map of cinema_id → last successful scrape timestamp. Cinemas that have never
 * been scraped successfully are absent from the map.
 */
type FreshnessMap = Map<string, Date>;

/** Load each cinema's most recent successful scrape timestamp from scraper_runs. */
async function loadFreshnessMap(): Promise<FreshnessMap> {
  const rows = await db
    .select({
      cinemaId: scraperRuns.cinemaId,
      lastScrape: sql<Date>`MAX(${scraperRuns.completedAt})`.as("lastScrape"),
    })
    .from(scraperRuns)
    .where(eq(scraperRuns.status, "success"))
    .groupBy(scraperRuns.cinemaId);

  const map: FreshnessMap = new Map();
  for (const r of rows) {
    if (r.lastScrape) map.set(r.cinemaId, new Date(r.lastScrape));
  }
  return map;
}

/**
 * Map of cinema_id → count of upcoming screenings. Used as the PRIMARY sort
 * key within a wave so cinemas with low coverage (likely scraper failures)
 * are scraped first. Cinemas absent from the map have 0 screenings.
 */
type ScreeningCountMap = Map<string, number>;

/** Load each cinema's count of upcoming (future) screenings. */
async function loadScreeningCountMap(): Promise<ScreeningCountMap> {
  const rows = await db
    .select({
      cinemaId: screenings.cinemaId,
      count: sql<number>`COUNT(*)::int`.as("count"),
    })
    .from(screenings)
    .where(gte(screenings.datetime, new Date()))
    .groupBy(screenings.cinemaId);

  const map: ScreeningCountMap = new Map();
  for (const r of rows) {
    map.set(r.cinemaId, r.count);
  }
  return map;
}

/** Extract every cinema_id a registry entry will scrape. */
function getEntryCinemaIds(entry: ScraperRegistryEntry): string[] {
  const config = entry.buildConfig();
  if (config.type === "single") return [config.venue.id];
  return config.venues.map((v) => v.id);
}

/**
 * Staleness key for sorting: the OLDEST last-scrape across the entry's venues.
 * Returns 0 (epoch) for entries with any never-scraped venue, so they sort first.
 */
function entryStaleness(entry: ScraperRegistryEntry, freshness: FreshnessMap): number {
  const ids = getEntryCinemaIds(entry);
  let oldest = Number.POSITIVE_INFINITY;
  for (const id of ids) {
    const last = freshness.get(id);
    if (!last) return 0; // never-scraped venue → top priority
    if (last.getTime() < oldest) oldest = last.getTime();
  }
  return oldest === Number.POSITIVE_INFINITY ? 0 : oldest;
}

/**
 * Screening-count key for sorting: the LOWEST upcoming-screening count across
 * the entry's venues. A multi-venue chain with one starved venue sorts first
 * — that venue is most likely broken. Missing venues are treated as 0.
 */
function entryScreeningCount(
  entry: ScraperRegistryEntry,
  countMap: ScreeningCountMap,
): number {
  const ids = getEntryCinemaIds(entry);
  let lowest = Number.POSITIVE_INFINITY;
  for (const id of ids) {
    const n = countMap.get(id) ?? 0;
    if (n < lowest) lowest = n;
  }
  return lowest === Number.POSITIVE_INFINITY ? 0 : lowest;
}

/**
 * True when every venue a registry entry would scrape is deactivated in the
 * cinema registry.
 *
 * Chains already honour the flag — `buildChainConfig` resolves venues through
 * `getActiveCinemasByChain` (src/scrapers/utils/venue-from-registry.ts), which
 * is why an inactive Everyman venue drops out without disabling the chain. The
 * single- and multi-venue paths call `getVenueFromRegistry`, which does not
 * filter, so `active: false` on one of those venues previously stopped only the
 * health check while the nightly scrape kept running and kept writing
 * `scraper_runs` rows that surface as zero-count anomalies.
 *
 * Chain entries are never skipped here: they self-filter per venue, and one
 * deactivated venue must not silence its healthy siblings.
 */
function entryIsFullyDeactivated(entry: ScraperRegistryEntry): boolean {
  if (entry.type === "chain") return false;
  try {
    const config = entry.buildConfig();
    const venues =
      config.type === "single"
        ? [config.venue]
        : config.type === "multi"
          ? config.venues
          : [];
    if (venues.length === 0) return false;
    return venues.every((v) => getCinemaById(v.id)?.active === false);
  } catch {
    // A config that cannot be built is a separate failure worth surfacing in
    // the run itself; never let it silently drop a venue from the roster.
    return false;
  }
}

/** Human-readable digest labels per registry wave. */
const WAVE_LABELS: Record<ScraperWave, string> = {
  chain: "Chains",
  playwright: "Playwright",
  cheerio: "Cheerio",
  enrichment: "Enrichment",
};

/**
 * Fan-out scrapers from one or more waves through a SINGLE shared concurrency
 * pool. Passing multiple waves removes the barrier between them: with
 * separate waves, one slow Playwright straggler held all 20 Cheerio scrapers
 * hostage; a shared pool keeps the total concurrency cap identical while
 * letting fast entries flow. Returns one WaveSummary per input wave so the
 * Telegram digest shape is unchanged.
 */
async function runWaves(
  waves: ScraperWave[],
  poolLabel: string,
  concurrency: number,
  freshness: FreshnessMap,
  countMap: ScreeningCountMap,
  breaker: RunBreaker,
  options: ScrapeAllOptions = {},
  challengeQueue?: ChallengedEntry[],
): Promise<WaveSummary[]> {
  const byWave = (w: ScraperWave) => SCRAPER_REGISTRY.filter((e) => e.wave === w);
  if (breaker.isTripped()) {
    return waves.map((w) => {
      const count = byWave(w).length;
      console.log(
        `[scrape-all] ${WAVE_LABELS[w]}: skipped (circuit breaker tripped) — ${count} scrapers`,
      );
      return { label: WAVE_LABELS[w], succeeded: 0, failed: count, total: count };
    });
  }
  // Resume support: entries that already succeeded in the checkpointed run
  // are counted as pre-succeeded (so digest math stays honest) and not re-run.
  const skipSet = new Set(options.skipTaskIds ?? []);
  const allEntriesIncludingInactive = waves.flatMap(byWave);
  const deactivated = allEntriesIncludingInactive.filter(entryIsFullyDeactivated);
  if (deactivated.length > 0) {
    console.log(
      `[scrape-all] ${poolLabel}: skipped (deactivated in cinema registry) — ` +
        deactivated.map((e) => e.taskId.replace(/^scraper-/, "")).join(", "),
    );
  }
  const deactivatedIds = new Set(deactivated.map((e) => e.taskId));
  const allEntries = allEntriesIncludingInactive.filter((e) => !deactivatedIds.has(e.taskId));
  const resumeSkipped = allEntries.filter((e) => skipSet.has(e.taskId.replace(/^scraper-/, "")));
  if (resumeSkipped.length > 0) {
    console.log(
      `[scrape-all] ${poolLabel}: skipped (resume) — ` +
        resumeSkipped.map((e) => e.taskId.replace(/^scraper-/, "")).join(", "),
    );
  }
  // Sort by screening count ASC (fewest first — broken scrapers surface fast),
  // staleness ASC as tiebreaker (preserve rotation when counts are equal).
  // Compute both keys once per entry; sort + log share the results. The sort
  // spans ALL waves in the pool, so a starved Cheerio venue outranks a
  // healthy Playwright one.
  const ranked = allEntries
    .filter((e) => !skipSet.has(e.taskId.replace(/^scraper-/, "")))
    .map((entry) => ({
      entry,
      count: entryScreeningCount(entry, countMap),
      ms: entryStaleness(entry, freshness),
    }))
    .sort((a, b) => a.count - b.count || a.ms - b.ms);
  if (ranked.length > 0) {
    const orderStr = ranked
      .map(({ entry, count, ms }) => {
        const age = ms === 0 ? "never" : `${Math.floor((Date.now() - ms) / 86_400_000)}d`;
        return `${entry.taskId.replace(/^scraper-/, "")}(${count}scr, ${age})`;
      })
      .join(", ");
    console.log(`[scrape-all] ${poolLabel} order (fewest screenings, then stalest): ${orderStr}`);
  }
  const entries = ranked.map((r) => r.entry);
  const tasks = entries.map(
    (entry) => () =>
      runScraperEntry(entry, WAVE_LABELS[entry.wave], breaker, options.onEntryComplete),
  );
  const settled = await runWithConcurrency(tasks, concurrency, breaker.isTripped);

  // Tally per wave so the digest keeps one row per wave.
  const tally = new Map<ScraperWave, { succeeded: number; failed: number }>(
    waves.map((w) => [w, { succeeded: 0, failed: 0 }]),
  );
  for (const e of resumeSkipped) {
    tally.get(e.wave)!.succeeded++;
  }
  for (let i = 0; i < settled.length; i++) {
    const result = settled[i];
    const { taskId, wave } = entries[i];
    if (result.status === "fulfilled" && result.value.succeeded) {
      tally.get(wave)!.succeeded++;
    } else {
      tally.get(wave)!.failed++;
      const reason =
        result.status === "rejected"
          ? result.reason instanceof Error
            ? result.reason.message
            : String(result.reason)
          : (result.value.error ?? "scraper returned success=false");
      console.log(`[scrape-all] ${WAVE_LABELS[wave]} FAILED: ${taskId} — ${reason}`);
      // An anti-bot block clears on the venue's schedule, so this one failure
      // class is worth re-attempting later in the same run.
      if (challengeQueue && isChallengeError(reason)) {
        challengeQueue.push({ entry: entries[i], failedAt: Date.now() });
      }
    }
  }

  return waves.map((w) => {
    const { succeeded, failed } = tally.get(w)!;
    console.log(`[scrape-all] ${WAVE_LABELS[w]}: ${succeeded} succeeded, ${failed} failed`);
    return {
      label: WAVE_LABELS[w],
      succeeded,
      failed,
      total: byWave(w).filter((e) => !deactivatedIds.has(e.taskId)).length,
    };
  });
}

/**
 * A venue that failed because its anti-bot protection was in an active block.
 * `failedAt` is when the failure landed, so the deferred retry can measure the
 * wait from the block itself rather than from the end of the run.
 */
interface ChallengedEntry {
  entry: ScraperRegistryEntry;
  failedAt: number;
}

/**
 * How long a venue's anti-bot block must have been given to clear before we
 * re-attempt it. Measured on Close-Up 2026-09-20/21: blocks ran ~19 minutes
 * (16:41-16:59 UTC, 57 consecutive 403s) and ~27 minutes (09:33-09:59, 53
 * consecutive 403s), each clearing on its own without any change to our
 * request. 20 minutes is past the shorter block and most of the longer one.
 */
const CHALLENGE_RETRY_DELAY_MS = 20 * 60_000;

/**
 * Ceiling on how long the retry phase will sit waiting for that delay to
 * elapse. The scrape waves normally take ~20 minutes, so a venue blocked early
 * has usually already served its wait by the time the waves finish and this
 * sleeps for nothing. The cap stops a fast run (resume, or `--only`) from
 * stalling on a single venue.
 */
const CHALLENGE_RETRY_MAX_WAIT_MS = 8 * 60_000;

/**
 * Re-attempt venues whose scrape failed on an anti-bot challenge, once, after
 * the block has had time to clear.
 *
 * Why this exists: a challenge is the one failure class where the identical
 * request succeeds later untouched. Close-Up failed on all three recorded
 * nights (2026-09-08, 09-09, 09-20) purely because the nightly run landed
 * inside a block; a retry 20-30 minutes later would have collected it every
 * time. Retrying *harder* is useless and counterproductive — the pre-fix
 * scraper fired 13 requests over 79s into a live mitigation and none could
 * have succeeded.
 *
 * Deliberately one attempt: if the block outlasts a 20-minute wait, a second
 * wait costs the run more than the venue is worth, and the next scheduled run
 * will pick it up.
 */
async function retryChallengedVenues(
  queue: ChallengedEntry[],
  waveSummaries: WaveSummary[],
  breaker: RunBreaker,
  options: ScrapeAllOptions = {},
): Promise<WaveSummary | null> {
  if (queue.length === 0) return null;

  const names = queue.map((q) => q.entry.taskId.replace(/^scraper-/, "")).join(", ");
  if (breaker.isTripped()) {
    console.log(`[scrape-all] Challenge retry: skipped (circuit breaker tripped) — ${names}`);
    return { label: "Challenge retry", succeeded: 0, failed: 0, total: 0, note: `skipped, ${queue.length} left blocked` };
  }

  // Wait only for the venue that was blocked most recently; everything queued
  // earlier has already served a longer wait.
  const newestFailure = Math.max(...queue.map((q) => q.failedAt));
  const elapsed = Date.now() - newestFailure;
  const remaining = Math.min(CHALLENGE_RETRY_DELAY_MS - elapsed, CHALLENGE_RETRY_MAX_WAIT_MS);
  if (remaining > 0) {
    console.log(
      `[scrape-all] Challenge retry: waiting ${Math.round(remaining / 60_000)}min for ` +
        `anti-bot block(s) to clear — ${names}`,
    );
    await new Promise((resolve) => setTimeout(resolve, remaining));
  } else {
    console.log(
      `[scrape-all] Challenge retry: ${Math.round(elapsed / 60_000)}min already elapsed since ` +
        `the block — retrying now: ${names}`,
    );
  }

  let succeeded = 0;
  let failed = 0;
  const tasks = queue.map(
    ({ entry }) =>
      () =>
        runScraperEntry(entry, "Challenge retry", breaker, options.onEntryComplete),
  );
  const settled = await runWithConcurrency(tasks, WAVE_CONCURRENCY, breaker.isTripped);
  for (let i = 0; i < settled.length; i++) {
    const result = settled[i];
    const { entry } = queue[i];
    const name = entry.taskId.replace(/^scraper-/, "");
    if (result.status === "fulfilled" && result.value.succeeded) {
      succeeded++;
      // Correct the wave that already counted this venue as failed, rather
      // than reporting a recovery as an extra success. Counting it in both
      // places would make a 31-venue run read "30 succeeded, 2 failed" across
      // 32 slots.
      const original = waveSummaries.find((w) => w.label === WAVE_LABELS[entry.wave]);
      if (original && original.failed > 0) {
        original.failed--;
        original.succeeded++;
      }
      console.log(`[scrape-all] Challenge retry: ${name} RECOVERED`);
    } else {
      failed++;
      console.log(`[scrape-all] Challenge retry: ${name} still blocked`);
    }
  }
  console.log(`[scrape-all] Challenge retry: ${succeeded} recovered, ${failed} still blocked`);
  // total: 0 keeps this row out of the venue-count arithmetic — it is a
  // correction to the waves above, not a wave of its own.
  return { label: "Challenge retry", succeeded: 0, failed: 0, total: 0, note: `${succeeded} recovered, ${failed} still blocked` };
}

/** Run the enrichment wave: Letterboxd ratings + (best-effort) other tasks. */
async function runEnrichmentWave(): Promise<WaveSummary> {
  let succeeded = 0;
  let failed = 0;
  const total = 1; // enrichment-letterboxd

  try {
    const { enrichLetterboxdRatings } = await import("@/db/enrich-letterboxd");
    await enrichLetterboxdRatings(100, true);
    succeeded++;
  } catch (err) {
    failed++;
    console.log(
      `[scrape-all] Enrichment FAILED: enrichment-letterboxd — ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  console.log(`[scrape-all] Enrichment: ${succeeded} succeeded, ${failed} failed`);
  return { label: "Enrichment", succeeded, failed, total };
}

export interface ScrapeAllResult {
  durationMin: number;
  totalSucceeded: number;
  totalFailed: number;
  waves: WaveSummary[];
  anomalies: number;
  failures: number;
  zeroCounts: number;
}

export interface ScrapeAllOptions {
  /** Normalized taskIds (no `scraper-` prefix) to skip — used by --resume to
   * avoid re-running scrapers that already succeeded in a crashed run. */
  skipTaskIds?: string[];
  /** Invoked after each scraper entry succeeds (normalized taskId) — used by
   * the checkpoint writer. Errors are caught and logged, never propagated. */
  onEntryComplete?: (taskId: string) => void | Promise<void>;
}

/**
 * Pure-Node entry point for the daily scrape orchestrator.
 *
 * Runs the four waves sequentially (each wave parallelises internally up to
 * the concurrency cap), then records a Telegram digest covering anomalies,
 * failures, and zero-count baselines for the run window.
 */
export async function runScrapeAll(options: ScrapeAllOptions = {}): Promise<ScrapeAllResult> {
  const startTime = Date.now();
  const startedAt = new Date(startTime);
  const waveSummaries: WaveSummary[] = [];

  // Run-level circuit breaker: K consecutive connection failures abort the
  // run in minutes instead of cascading into a multi-hour DB outage.
  const breaker = createRunBreaker(
    BREAKER_THRESHOLD,
    (source, count, lastError) => {
      console.error(
        `[scrape-all] CIRCUIT BREAKER TRIPPED after ${count} consecutive connection failures ` +
          `(last failing cinema: ${source} — ${lastError}). Skipping remaining scrapers.`,
      );
      void sendTelegramAlert({
        title: "Scrape circuit breaker tripped",
        message:
          `${count} consecutive connection-level failures — aborting the run.\n` +
          `Last failing cinema: ${source}\n${lastError}`,
        level: "error",
      }).catch(() => {});
    },
    BREAKER_ANY_WARN_THRESHOLD,
    (source, count, lastError) => {
      // One-shot mid-run heads-up; the run continues (see threshold docs).
      console.warn(
        `[scrape-all] ${count} consecutive scraper failures of any type ` +
          `(latest: ${source} — ${lastError}). Possible systemic issue; run continues.`,
      );
      void sendTelegramAlert({
        title: "Scrape failure streak",
        message:
          `${count} consecutive scraper failures (any type) — possible systemic issue ` +
          `(WAF/IP block, site-wide outage). Run continues.\n` +
          `Latest failing cinema: ${source}\n${lastError}`,
        level: "warn",
      }).catch(() => {});
    },
  );

  await warmConnectionPool();

  // Load sort signals once, up front. Within each wave, entries are sorted
  // fewest-screenings first (broken scrapers surface fast) with staleness as
  // a tiebreaker (preserves the rotation behaviour from commit 712ee16).
  const [freshness, countMap] = await Promise.all([
    loadFreshnessMap(),
    loadScreeningCountMap(),
  ]);

  // Venues knocked out by an anti-bot block, re-attempted once after the waves.
  const challengeQueue: ChallengedEntry[] = [];

  // Scrape v2: independents first. The independents pool (Playwright +
  // Cheerio, incl. BFI) and the chains pool start together — independents are
  // queued first and never wait on a chain — so wall-clock is the slower of
  // the two pools instead of their sum. Chains keep their own small pool:
  // they are multi-venue giants with scaled wall-clock caps.
  const runIndependents = () =>
    runWaves(
      ["playwright", "cheerio"],
      "Independents (Playwright + Cheerio)",
      WAVE_CONCURRENCY,
      freshness,
      countMap,
      breaker,
      options,
      challengeQueue,
    );
  const runChains = () =>
    runWaves(
      ["chain"],
      "Chains",
      CHAIN_CONCURRENCY,
      freshness,
      countMap,
      breaker,
      options,
      challengeQueue,
    );
  const [independentSummaries, chainSummaries] = CONCURRENCY.parallel
    ? await Promise.all([runIndependents(), runChains()])
    : [await runIndependents(), await runChains()];
  waveSummaries.push(...independentSummaries, ...chainSummaries);

  // Deferred retry BEFORE enrichment, so anything recovered here still gets
  // its Letterboxd pass in this run rather than waiting a week.
  const challengeSummary = await retryChallengedVenues(challengeQueue, waveSummaries, breaker, options);
  if (challengeSummary) waveSummaries.push(challengeSummary);

  // Wave 4: Post-scrape enrichment (Letterboxd ratings). Skipped when the
  // breaker tripped — enrichment would only hammer the same wedged DB.
  if (breaker.isTripped()) {
    console.log("[scrape-all] Enrichment: skipped (circuit breaker tripped)");
    waveSummaries.push({ label: "Enrichment", succeeded: 0, failed: 1, total: 1 });
  } else {
    waveSummaries.push(await runEnrichmentWave());
  }

  const totalSucceeded = waveSummaries.reduce((s, w) => s + w.succeeded, 0);
  const totalFailed = waveSummaries.reduce((s, w) => s + w.failed, 0);
  const durationMin = Math.round((Date.now() - startTime) / 60_000);

  const summaryLines = waveSummaries.map((w) =>
    w.note !== undefined
      ? `${w.label}: ${w.note}`
      : `${w.label}: ${w.succeeded}/${w.total} OK${w.failed > 0 ? ` (${w.failed} failed)` : ""}`,
  );

  // Pull anomaly/failure/zero-count signal from this run window
  const anomalyReport = await summariseRunsSince(startedAt).catch((err) => {
    console.warn("[scrape-all] summariseRunsSince failed:", err);
    return { anomalies: [], failures: [], zeroCounts: [] } as AnomalySummary;
  });

  const totalSignals =
    anomalyReport.anomalies.length +
    anomalyReport.failures.length +
    anomalyReport.zeroCounts.length;

  const messageParts = [
    `Duration: ${durationMin}min`,
    summaryLines.join("\n"),
    `Total: ${totalSucceeded} succeeded, ${totalFailed} failed`,
  ];

  if (anomalyReport.anomalies.length > 0) {
    messageParts.push(
      `\nAnomalies (${anomalyReport.anomalies.length}):\n` +
        anomalyReport.anomalies
          .map((a) => `• ${a.name}: ${a.type} (${a.count} vs baseline ${a.baseline ?? "?"})`)
          .join("\n"),
    );
  }
  if (anomalyReport.failures.length > 0) {
    messageParts.push(
      `\nFailures (${anomalyReport.failures.length}):\n` +
        anomalyReport.failures.map((f) => `• ${f.name}: ${f.reason}`).join("\n"),
    );
  }
  if (anomalyReport.zeroCounts.length > 0) {
    messageParts.push(
      `\nZero-count (no baseline) (${anomalyReport.zeroCounts.length}):\n` +
        anomalyReport.zeroCounts.map((z) => `• ${z.name}`).join("\n"),
    );
  }

  const level: "info" | "warn" | "error" =
    totalFailed > 0 || anomalyReport.failures.length > 0
      ? "error"
      : totalSignals > 0
        ? "warn"
        : "info";

  await sendTelegramAlert({
    title: "Daily Scrape Complete",
    message: messageParts.join("\n"),
    level,
  });

  return {
    durationMin,
    totalSucceeded,
    totalFailed,
    waves: waveSummaries,
    anomalies: anomalyReport.anomalies.length,
    failures: anomalyReport.failures.length,
    zeroCounts: anomalyReport.zeroCounts.length,
  };
}

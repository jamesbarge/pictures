/**
 * Unified scrape + enrichment orchestrator — single entry point for the
 * `/scrape` slash command.
 *
 * Replaces the 4-script manual sequence (`scrape:all` → `cleanup:upcoming`
 * → `audit:films` → `agents:fallback-enrich`) with one ordered run:
 *   1. runScrapeAll()         — fans out 26 scrapers in 4 waves (existing)
 *   1b. runLcutGapfill()      — weekly L-CUT gap-fill (source-only venues) +
 *                               scraper-regression parity monitor. Runs AFTER
 *                               the scrape so parity reflects fresh data, and
 *                               BEFORE cleanup so inserted rows get enriched.
 *   2. cleanup:upcoming       — title cleanup → TMDB → metadata → Letterboxd
 *   3. audit:films            — validation pass over the cleaned data
 *   4. detectSilentBreakers() — surface cinemas in success+0 state
 *
 * Scrape v2 (2026-11) adds: re-apply approved enrichment decisions before
 * cleanup, rematch sweep default-on, poster audit, horizon check (>=30 days)
 * and an enrichment-gaps dump that the /scrape command hands to Claude Code.
 *
 * Designed to be invoked from the `/scrape` slash command in the foreground
 * so the user sees live output. Each enrichment pass is a child process so
 * a crash in one phase doesn't take down the others.
 *
 * Usage:
 *   npm run scrape:unified                # full run
 *   npm run scrape:unified -- --skip-scrape   # enrichment only (re-run after a manual scrape)
 *   npm run scrape:unified -- --skip-enrich   # scraping only
 *   npm run scrape:unified -- --resume        # skip work completed by a crashed/failed run
 *                                             # (same args, <24h old; per-scraper inside Phase 1)
 */

import { spawn } from "node:child_process";
import { sql } from "drizzle-orm";
import { db, withDbTimeout } from "@/db";
import { screenings } from "@/db/schema";
import { runScrapeAll } from "@/lib/jobs/scrape-all";
import { refreshSleeperPicks } from "@/db/repositories";
import { sendTelegramAlert } from "@/lib/telegram";
import {
  initCheckpoint,
  markPhaseComplete,
  markScrapeEntryComplete,
  readCheckpoint,
  clearCheckpoint,
  honoredPhasePrefix,
} from "@/lib/scrape-checkpoint";
import {
  writeRunSummary,
  computeRunStatus,
  toPersistedStale,
  type PhaseId,
  type RunHealth,
  type SummaryPhase,
} from "@/lib/scrape-run-summary";
import { getScrapedCinemaIds } from "@/scrapers/registry";
import {
  runLcutGapfill,
  classifyLcutTargets,
  detectLcutRegressions,
  formatParityTable,
  summarizeLcutPhase,
} from "../../scripts/lcut-gapfill";
import {
  detectSilentBreakers,
  formatQuarantineReport,
  detectFlakyCinemas,
  formatFlakyReport,
  detectYieldDrop,
  formatYieldDropReport,
  detectYieldDeltaSinceBaseline,
  formatYieldDeltaReport,
  detectStaleCinemas,
  formatStaleCinemaReport,
  readRecentDqs,
  formatDqsSnapshot,
} from "@/lib/scrape-quarantine";
import { measureHorizons, shortHorizons, formatHorizonReport } from "@/lib/scrape-horizon";
import { getPaidUsage } from "@/scrapers/fetch/tiered-fetch";
import { getBrowserbaseSessionsUsed } from "@/scrapers/utils/browser";
import { computeCoverage, formatCoverage, writeEnrichmentGaps, type Coverage } from "../../scripts/enrichment-gaps";
import { readFileSync } from "node:fs";

const SKIP_SCRAPE = process.argv.includes("--skip-scrape");
const SKIP_ENRICH = process.argv.includes("--skip-enrich");
const SKIP_LCUT = process.argv.includes("--skip-lcut");
const RESUME = process.argv.includes("--resume");

/**
 * Phases eligible for checkpoint/resume — the expensive and/or DB-writing
 * ones. The read-only detector phases (preflight/health/yield-delta) cost
 * seconds and feed the run summary's health section, so they always re-run:
 * skipping them on resume would persist a summary with empty health data.
 */
const CHECKPOINTABLE = new Set<PhaseId>(["scrape", "lcut", "decisions", "cleanup", "audit", "rematch", "posters"]);

/** Approved Claude Code enrichment decisions, re-applied every run. */
const DECISIONS_FILE = "data/enrichment/manual-decisions.json";

/** Rematch sweep: default ON since scrape v2; SCRAPE_REMATCH_SWEEP=0 disables. */
const REMATCH_ON = process.env.SCRAPE_REMATCH_SWEEP !== "0";

function decisionsCount(): number {
  try {
    const d = JSON.parse(readFileSync(DECISIONS_FILE, "utf8")) as { match?: object; reclassify?: object };
    return Object.keys(d.match ?? {}).length + Object.keys(d.reclassify ?? {}).length;
  } catch {
    return 0;
  }
}

async function safeCoverage(): Promise<Coverage | null> {
  try {
    return await withDbTimeout(computeCoverage(), 30_000, "coverage");
  } catch (err) {
    console.warn("[scrape-and-enrich] coverage query failed:", err);
    return null;
  }
}

/** A scraped venue behind L-CUT by more than this many screenings is flagged
 * as a possible scraper regression (matches Phase 1 of the coverage plan). */
const LCUT_REGRESSION_THRESHOLD = 5;

/** Set once main() has initialized run state, so the fatal handler can still
 * persist a `status: "crashed"` summary with whatever phases completed. */
let persistCrashSummary: (() => Promise<void>) | null = null;

function fmtSeconds(ms: number): string {
  return `${Math.round(ms / 1000)}s`;
}

/** Total screenings count for the before/after delta in the run summary.
 * Client-side timeout matters here: this also runs on the CRASH path, where a
 * dropped pooler connection would otherwise hang the query promise forever
 * and wedge the process instead of exiting (see the 2026-05-07 incident notes
 * in src/db/index.ts). */
async function countScreenings(): Promise<number | null> {
  try {
    const rows = await withDbTimeout(
      db.select({ n: sql<number>`count(*)::int` }).from(screenings),
      10_000,
      "screenings count",
    );
    return rows[0]?.n ?? null;
  } catch (err) {
    console.warn("[scrape-and-enrich] screenings count failed:", err);
    return null;
  }
}

/**
 * Run an npm script as a child process, streaming stdout/stderr to the
 * parent. Resolves to true if the script exited with code 0.
 */
function runNpmScript(scriptName: string, extraArgs: string[] = []): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("npm", ["run", scriptName, "--", ...extraArgs], {
      stdio: "inherit",
      env: process.env,
    });
    child.on("close", (code) => {
      resolve(code === 0);
    });
    child.on("error", (err) => {
      console.error(`[scrape-and-enrich] failed to spawn ${scriptName}:`, err);
      resolve(false);
    });
  });
}

async function runPhase(
  id: PhaseId,
  label: string,
  fn: () => Promise<{ ok: boolean; warn?: boolean; detail?: string }>,
): Promise<SummaryPhase> {
  const start = Date.now();
  console.log(`\n━━━ ${label} ━━━`);
  try {
    const { ok, warn, detail } = await fn();
    const durationMin = (Date.now() - start) / 60_000;
    const outcome = ok ? (warn ? "OK (warnings)" : "OK") : "FAILED";
    console.log(`[${label}] ${outcome} — ${fmtSeconds(Date.now() - start)}`);
    return { id, label, ok, warn, durationMin, detail };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[${label}] threw: ${message}`);
    return {
      id,
      label,
      ok: false,
      durationMin: (Date.now() - start) / 60_000,
      detail: message,
    };
  }
}

async function main(): Promise<void> {
  const startedAt = new Date();
  const runId = `${startedAt.toISOString()}-${process.pid}`;
  const phases: SummaryPhase[] = [];
  const health: RunHealth = {
    silentBreakers: [],
    flaky: [],
    yieldDrops: [],
    yieldDeltas: [],
    stale: [],
    dqs: null,
  };
  const summaryArgs = { skipScrape: SKIP_SCRAPE, skipEnrich: SKIP_ENRICH, skipLcut: SKIP_LCUT };
  const screeningsBefore = await countScreenings();
  const coverageBefore = await safeCoverage();
  let coverageAfter: Coverage | null = null;
  let short: ReturnType<typeof shortHorizons> = [];
  if (coverageBefore) console.log(`[scrape-and-enrich] before: ${formatCoverage(coverageBefore)}`);

  // Persist the run summary on EVERY exit path (ok / failed / crashed) so
  // the /scrape skill can report without re-querying the DB. Never throws.
  const persistSummary = async (status?: "crashed"): Promise<void> => {
    await writeRunSummary({
      runId,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMin: (Date.now() - startedAt.getTime()) / 60_000,
      args: summaryArgs,
      status: status ?? computeRunStatus(phases),
      phases,
      screeningsBefore,
      screeningsAfter: await countScreenings(),
      health,
      shortHorizons: short.map(({ cinemaId, chain, daysAhead, furthest, next30 }) => ({
        cinemaId,
        chain,
        daysAhead,
        furthest,
        next30,
      })),
      coverage: { before: coverageBefore, after: coverageAfter },
      paidUsage: {
        firecrawlPages: getPaidUsage().firecrawlPages,
        browserbaseSessions: getBrowserbaseSessionsUsed(),
      },
    });
  };
  persistCrashSummary = () => persistSummary("crashed");

  // Resume: only honored behind the explicit --resume flag. readCheckpoint
  // validates age (<24h) and arg-match; anything invalid falls back to a
  // full run with a warning.
  const resumeFrom = RESUME ? await readCheckpoint(summaryArgs) : null;
  if (RESUME && !resumeFrom) {
    console.warn(
      "[scrape-and-enrich] --resume: no valid checkpoint (absent, >24h old, or different args) — running fully.",
    );
  } else if (resumeFrom) {
    console.log(
      `[scrape-and-enrich] --resume: checkpoint from ${resumeFrom.startedAt} — ` +
        `${resumeFrom.completedPhases.length} phase(s), ` +
        `${resumeFrom.completedScrapeEntries.length} scraper(s) already complete.`,
    );
  }
  // Checkpointed phases are only honored as a PREFIX of this run's phase
  // sequence: the phases form a dependency chain, so a phase "completed" in a
  // prior run whose upstream phase did NOT complete (e.g. cleanup done but
  // scrape failed) ran against stale data and must re-run after the upstream
  // work is redone. The carried-over checkpoint is truncated the same way so
  // stale completions can't survive into later resumes either.
  const phaseSequence: PhaseId[] = [];
  if (!SKIP_SCRAPE) phaseSequence.push("scrape");
  if (!SKIP_SCRAPE && !SKIP_LCUT) phaseSequence.push("lcut");
  if (!SKIP_ENRICH) phaseSequence.push("decisions", "cleanup", "audit");
  if (!SKIP_ENRICH && REMATCH_ON) phaseSequence.push("rematch");
  if (!SKIP_ENRICH) phaseSequence.push("posters");
  const honored = honoredPhasePrefix(phaseSequence, resumeFrom?.completedPhases ?? []);
  if (resumeFrom && honored.length < resumeFrom.completedPhases.length) {
    console.log(
      `[scrape-and-enrich] --resume: honoring only [${honored.join(", ") || "none"}] from the ` +
        "checkpoint — later completions depend on unfinished earlier phases and will re-run.",
    );
  }
  await initCheckpoint(
    runId,
    summaryArgs,
    resumeFrom ? { ...resumeFrom, completedPhases: honored } : null,
  );
  const donePhases = new Set(honored);

  /** runPhase, minus phases already completed in the checkpointed run. */
  const runOrSkipPhase = async (
    id: PhaseId,
    label: string,
    fn: () => Promise<{ ok: boolean; warn?: boolean; detail?: string }>,
  ): Promise<SummaryPhase> => {
    if (donePhases.has(id)) {
      console.log(`\n━━━ ${label} ━━━`);
      console.log(`[${label}] skipped (resume — completed in prior run)`);
      return { id, label, ok: true, durationMin: 0, detail: "skipped (resume)" };
    }
    const result = await runPhase(id, label, fn);
    if (result.ok && CHECKPOINTABLE.has(id)) await markPhaseComplete(id);
    return result;
  };

  // Phase 0: Pre-flight quarantine — read-only, ~1s. Tells the user which
  // cinemas have been silently broken BEFORE they sit through a 30-60 min
  // /scrape that just re-runs them. Three signals, fully orthogonal:
  //   1. Silent breakers — N consecutive `success+0` runs (Prowlarr pattern)
  //   2. Flaky cinemas   — high empty-success or failed ratio over wider window
  //   3. Yield drops     — recent avg yield << baseline avg (silent partial regressions)
  // All always run. Flaky catches alternating empty/non-empty patterns that
  // evade the consecutive-zero detector. Yield-drop catches "success+low" cases
  // (e.g. PDF parser regression that returns 20 instead of 200 screenings)
  // that look healthy to the other two detectors.
  phases.push(
    await runPhase("preflight", "Pre-flight (silent-breaker + flaky + yield-drop check)", async () => {
      // Three orthogonal detectors run in parallel.
      const [breakers, flaky, yieldDrops] = await Promise.all([
        detectSilentBreakers(),
        detectFlakyCinemas(),
        detectYieldDrop(),
      ]);
      const criticalFlaky = flaky.filter((f) => f.severity === "critical");
      if (breakers.length === 0 && criticalFlaky.length === 0 && yieldDrops.length === 0) {
        console.log("[pre-flight] No silently-broken, critical-flaky, or yield-dropping cinemas — proceeding.");
        if (flaky.length > 0) {
          // Warn-level flakies still get surfaced so the user can preemptively
          // investigate before they escalate.
          console.log(formatFlakyReport(flaky));
        }
      } else {
        if (breakers.length > 0) console.log(formatQuarantineReport(breakers));
        if (flaky.length > 0) console.log(formatFlakyReport(flaky));
        if (yieldDrops.length > 0) console.log(formatYieldDropReport(yieldDrops));
        console.log(
          `[pre-flight] ${breakers.length} silent, ${criticalFlaky.length} critical-flaky, ` +
            `${flaky.length - criticalFlaky.length} warn-flaky, ${yieldDrops.length} yield-drop. ` +
            "Consider `/scrape-one <slug>` to investigate before starting a full run.",
        );
      }
      return {
        ok: true,
        warn: breakers.length > 0 || criticalFlaky.length > 0 || yieldDrops.length > 0,
        detail: `${breakers.length} silent / ${criticalFlaky.length} critical / ${flaky.length - criticalFlaky.length} warn / ${yieldDrops.length} yield-drop`,
      };
    }),
  );

  // Phase 1: Scrape (unless skipped)
  if (!SKIP_SCRAPE) {
    phases.push(
      await runOrSkipPhase("scrape", "Scrape (all cinemas, 4 waves)", async () => {
        const result = await runScrapeAll({
          skipTaskIds: resumeFrom?.completedScrapeEntries,
          onEntryComplete: markScrapeEntryComplete,
        });
        const detail =
          `${result.totalSucceeded} ok / ${result.totalFailed} failed across ${result.waves.length} waves` +
          ` (${result.anomalies} anomalies, ${result.zeroCounts} zero-count)`;
        // Zero-count "successes" and anomalies are the silent-breaker surface —
        // don't fail the phase (exit-code contract unchanged) but flag it.
        return {
          ok: result.totalFailed === 0,
          warn: result.zeroCounts > 0 || result.anomalies > 0,
          detail,
        };
      }),
    );
  } else {
    console.log("[scrape-and-enrich] --skip-scrape: skipping Phase 1");
  }

  // Phase 1b: L-CUT gap-fill (source-only insert) + parity regression monitor.
  // Runs AFTER the scrape (so "missing vs L-CUT" reflects tonight's fresh data,
  // not a stale DB) and BEFORE cleanup (so inserted rows flow through TMDB /
  // enrichment like any scraped screening). Skipped when the scrape was skipped
  // — parity is only meaningful measured against a fresh scrape.
  if (!SKIP_SCRAPE && !SKIP_LCUT) {
    phases.push(
      await runOrSkipPhase("lcut", "L-CUT gap-fill (source-only) + parity monitor", async () => {
        const scrapedIds = getScrapedCinemaIds();
        const { sourceOnly } = classifyLcutTargets(scrapedIds);
        // Insert ONLY for venues we don't scrape ourselves; scraped venues stay
        // report-only so their missing-count remains an honest regression signal.
        const report = await runLcutGapfill({ execute: true, executeTargets: sourceOnly });
        console.log("\n" + formatParityTable(report));
        if (report.unmapped.length > 0) {
          console.warn("⚠️  UNMAPPED L-CUT venues (add to VENUE_MAP):");
          for (const u of report.unmapped) console.warn(`   ${u.count} listing(s) at ${u.name}`);
        }

        const regressions = detectLcutRegressions(report, scrapedIds, LCUT_REGRESSION_THRESHOLD);

        // Surface via the same Telegram path scrape-all uses. Alert whenever
        // there's something actionable: source-only inserts (usually non-zero,
        // so this pings most weeks at info level) or a scraped venue behind
        // L-CUT beyond the threshold (warn level — the regression signal).
        // totalFailed is in the gate so a run whose ONLY outcome was failed
        // writes still alerts. Without it, 0 inserted + 0 regressions is silent.
        if (regressions.length > 0 || report.totalInserted > 0 || report.totalFailed > 0) {
          const parts: string[] = [
            `Source-only added/updated: ${report.totalInserted}` +
              (report.totalFailed > 0 ? ` (${report.totalFailed} failed/rejected)` : ""),
          ];
          if (regressions.length > 0) {
            parts.push(
              `\nPossible scraper regressions (>${LCUT_REGRESSION_THRESHOLD} missing vs L-CUT):\n` +
                regressions
                  .map((r) => `• ${r.venue}: ${r.missing} missing / ${r.total} listed`)
                  .join("\n"),
            );
          }
          await sendTelegramAlert({
            title: "L-CUT gap-fill + parity",
            message: parts.join("\n"),
            level: report.totalFailed > 0 || regressions.length > 0 ? "warn" : "info",
          }).catch((err) => console.warn("[lcut] telegram alert failed:", err));
        }

        // Regressions and unmapped venues are warnings, because the gap-fill
        // itself succeeded. Writes that did not land are failures: see
        // summarizeLcutPhase for the ok/warn split and the failed/rejected
        // counter caveat. A thrown fetch/DB error is caught by runPhase → ok:false.
        return summarizeLcutPhase(report, regressions, LCUT_REGRESSION_THRESHOLD);
      }),
    );
  } else if (SKIP_LCUT) {
    console.log("[scrape-and-enrich] --skip-lcut: skipping L-CUT gap-fill phase");
  }

  // Phase 2-3: Enrichment (unless skipped)
  if (!SKIP_ENRICH) {
    // Re-apply approved Claude Code decisions first: a re-scrape re-creates
    // unmatched rows for venue titles a previous merge removed, and this puts
    // them back before cleanup spends TMDB calls on them.
    phases.push(
      await runOrSkipPhase("decisions", "Re-apply approved enrichment decisions", async () => {
        const n = decisionsCount();
        if (n === 0) return { ok: true, detail: "none recorded yet" };
        const ok = await runNpmScript("enrich:apply", [`--file=${DECISIONS_FILE}`, "--execute"]);
        return { ok, detail: `${n} decision(s)` };
      }),
    );
    phases.push(
      await runOrSkipPhase("cleanup", "Cleanup upcoming films (4 sub-phases)", async () => {
        // The unified scrape command is already a live operational workflow.
        const ok = await runNpmScript("cleanup:upcoming", ["--execute"]);
        return { ok };
      }),
    );
    // Second pass: cleanup's title pass rewrites some titles after the scrape
    // (e.g. "Encore 2026-27: Manon" -> "2026-27: Manon"), so rows only reach
    // their approved title after the first pass ran. Idempotent and ~10s, so
    // it is neither checkpointed nor skipped on --resume (like the sleeper).
    phases.push(
      await runPhase("decisions-post", "Re-apply approved decisions (post-cleanup titles)", async () => {
        const n = decisionsCount();
        if (n === 0) return { ok: true, detail: "none recorded yet" };
        const ok = await runNpmScript("enrich:apply", [`--file=${DECISIONS_FILE}`, "--execute"]);
        return { ok, detail: `${n} decision(s)` };
      }),
    );
    phases.push(
      await runOrSkipPhase("audit", "Audit films (validation pass)", async () => {
        // Opt-in gate (mirrors the SCRAPE_REMATCH_SWEEP pattern): with
        // SCRAPE_AUDIT_FAIL_THRESHOLD set, the audit exits 1 — failing this
        // phase — when upcoming-film metadata issues exceed the threshold.
        // Unset (default) keeps the audit informational.
        const gate = process.env.SCRAPE_AUDIT_FAIL_THRESHOLD;
        const ok = await runNpmScript("audit:films", gate ? ["--fail-threshold", gate] : []);
        return { ok };
      }),
    );

    // Re-match sweep for unmatched films (plan 008). Default ON since scrape
    // v2 (SCRAPE_REMATCH_SWEEP=0 disables). Capped at 100 films per run to
    // bound TMDB usage and blast radius.
    if (REMATCH_ON) {
      phases.push(
        await runOrSkipPhase("rematch", "Rematch sweep (unmatched films, capped)", async () => {
          const ok = await runNpmScript("rematch:unmatched", ["--execute", "--limit", "100"]);
          return { ok };
        }),
      );
    } else {
      console.log("[scrape-and-enrich] rematch sweep disabled (SCRAPE_REMATCH_SWEEP=0)");
    }

    // Posters for upcoming films that still lack one (TMDB → OMDB/Fanart →
    // booking page), so cards don't render text-only.
    phases.push(
      await runOrSkipPhase("posters", "Poster audit + fix (upcoming only)", async () => {
        const ok = await runNpmScript("poster:audit", ["--upcoming-only", "--execute"]);
        return { ok };
      }),
    );
  } else {
    console.log("[scrape-and-enrich] --skip-enrich: skipping enrichment phases");
  }

  // Phase 3c: THE SLEEPER — recompute the daily picks for today..+21.
  //
  // Always runs, and deliberately registered in NEITHER `CHECKPOINTABLE` nor
  // `phaseSequence`. Those exist for expensive work you don't want to redo on
  // --resume; this costs ~2s and is idempotent. More importantly the picks are
  // a function of BOTH films (changed by cleanup) and screenings (changed by
  // scrape), so there is no flag combination under which they don't need
  // refreshing — making it skippable would let a --resume leave picks stale
  // relative to the very data the resumed run just fixed.
  //
  // Placed after the rematch sweep so newly-matched films are eligible
  // immediately, and before the read-only reporting phases.
  phases.push(
    await runPhase("sleeper", "THE SLEEPER (recompute daily picks, 22d horizon)", async () => {
      const result = await refreshSleeperPicks();

      if (result.declined) {
        // Writing nothing at all is strictly more severe than a single missing
        // day, so it alerts too — otherwise the feature could silently go dark
        // for a whole week while the run still reported green.
        await sendTelegramAlert({
          title: "THE SLEEPER: refresh declined, no picks written",
          message: result.declined,
          level: "warn",
        }).catch((err) => console.warn("[sleeper] telegram alert failed:", err));
        return { ok: true, warn: true, detail: result.declined };
      }

      if (result.thinDays.length > 0) {
        console.warn(
          `[sleeper] ${result.thinDays.length} day(s) with <3 candidates: ` +
            result.thinDays.map((d) => `${d.date}(${d.candidateCount})`).join(", "),
        );
      }
      if (result.cooldownDegradedDays.length > 0) {
        console.warn(
          `[sleeper] cooldown relaxed or waived on: ${result.cooldownDegradedDays.join(", ")}`,
        );
      }

      // Only alert for days a user can actually reach. A gap 3 weeks out will
      // very likely fill in before anyone sees it.
      if (result.emptyDaysWithin7.length > 0) {
        await sendTelegramAlert({
          title: "THE SLEEPER: no pick available",
          message: `No qualifying repertory film for: ${result.emptyDaysWithin7.join(", ")}`,
          level: "warn",
        }).catch((err) => console.warn("[sleeper] telegram alert failed:", err));
      }

      console.log(
        `[sleeper] ${result.written} written, ${result.skippedImmutable} frozen (<=7d), ` +
          `${result.emptyDays.length} empty`,
      );

      return {
        ok: true,
        warn: result.emptyDays.length > 0 || result.cooldownDegradedDays.length > 0,
        detail:
          `${result.written} written, ${result.emptyDays.length} empty, ` +
          `${result.cooldownDegradedDays.length} cooldown-degraded, ` +
          `${result.skippedImmutable} frozen`,
      };
    }),
  );

  // Phase 4: Quarantine detection (always runs — read-only). Reports all
  // three detectors so post-run state is fully visible.
  phases.push(
    await runPhase("health", "Health check (silent-breaker + flaky + yield-drop)", async () => {
      const [breakers, flaky, yieldDrops] = await Promise.all([
        detectSilentBreakers(),
        detectFlakyCinemas(),
        detectYieldDrop(),
      ]);
      health.silentBreakers = breakers;
      health.flaky = flaky;
      health.yieldDrops = yieldDrops;
      console.log(formatQuarantineReport(breakers));
      console.log(formatFlakyReport(flaky));
      console.log(formatYieldDropReport(yieldDrops));
      return {
        ok: true,
        warn: breakers.length > 0 || flaky.length > 0 || yieldDrops.length > 0,
        detail: `${breakers.length} broken, ${flaky.length} flaky, ${yieldDrops.length} yield-drop`,
      };
    }),
  );

  // Phase 5: Per-run delta-vs-baseline report. Quick-win UX surfacer for
  // "this run vs the 7-day mean" — fires after a single below-baseline run,
  // unlike yield-drop which needs a 25-run window. Read-only.
  phases.push(
    await runPhase("yield-delta", "Per-run delta vs 7-day baseline", async () => {
      const deltas = await detectYieldDeltaSinceBaseline();
      health.yieldDeltas = deltas;
      console.log(formatYieldDeltaReport(deltas));
      return { ok: true, warn: deltas.length > 0, detail: `${deltas.length} below baseline` };
    }),
  );

  // Phase 6: Horizon — every active cinema should list >=30 days ahead.
  // Read-only; short venues are spot-checked by Claude Code in /scrape to
  // separate "venue publishes short" from "scraper stops early".
  phases.push(
    await runPhase("horizon", "Horizon check (>=30 days ahead)", async () => {
      const horizons = await measureHorizons();
      short = shortHorizons(horizons);
      console.log(formatHorizonReport(horizons));
      const shortIndies = short.filter((h) => h.chain === null).length;
      return { ok: true, warn: short.length > 0, detail: `${short.length} short (${shortIndies} independent)` };
    }),
  );

  // Phase 7: Enrichment gaps for the Claude Code review step of /scrape.
  // Read-only (plus TMDB search); writes tmp/enrichment-gaps.json.
  if (!SKIP_ENRICH) {
    phases.push(
      await runPhase("gaps", "Enrichment gaps dump (for Claude Code review)", async () => {
        const { coverage, problems } = await writeEnrichmentGaps({ tmdb: true, limit: 150 });
        coverageAfter = coverage;
        console.log(formatCoverage(coverage));
        return {
          ok: true,
          warn: coverage.pct.tmdb < 95 || coverage.pct.poster < 95,
          detail: `${problems} problem film(s); TMDB ${coverage.pct.tmdb}%, poster ${coverage.pct.poster}%`,
        };
      }),
    );
  } else {
    coverageAfter = await safeCoverage();
  }

  // Final summary
  const totalMin = (Date.now() - startedAt.getTime()) / 60_000;
  const failedPhases = phases.filter((p) => !p.ok);

  console.log("\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log(`/scrape unified run — finished in ${totalMin.toFixed(1)} min`);
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  for (const phase of phases) {
    const flag = phase.ok ? (phase.warn ? "⚠" : "✓") : "✗";
    const detail = phase.detail ? ` — ${phase.detail}` : "";
    console.log(`  ${flag} ${phase.label} (${phase.durationMin.toFixed(1)}min)${detail}`);
  }

  // Post-run observability: stale cinemas + recent patrol DQS. Both are
  // read-only and cheap — surface them in the summary so the next /data-check
  // doesn't have to be the first time the user notices a stalled cinema.
  try {
    const [stale, dqs] = await Promise.all([
      detectStaleCinemas(),
      Promise.resolve(readRecentDqs()),
    ]);
    health.stale = toPersistedStale(stale);
    health.dqs = dqs;
    console.log(`\n${formatStaleCinemaReport(stale)}`);
    console.log(formatDqsSnapshot(dqs));
  } catch (err) {
    // Never let observability break the pipeline exit code.
    console.warn("[scrape-and-enrich] post-run report skipped:", err);
  }

  await persistSummary();

  if (failedPhases.length > 0) {
    // Keep the checkpoint: `npm run scrape:unified -- --resume` (same args,
    // within 24h) retries the failed phase(s) without redoing completed work.
    console.log(`\nACTION REQUIRED: ${failedPhases.length} phase(s) failed.`);
    console.log("Retry without redoing completed work: npm run scrape:unified -- --resume");
    process.exit(1);
  } else {
    await clearCheckpoint();
    console.log("\nAll phases OK.");
    process.exit(0);
  }
}

main().catch(async (err) => {
  console.error("[scrape-and-enrich] fatal:", err);
  await persistCrashSummary?.().catch(() => {});
  process.exit(1);
});

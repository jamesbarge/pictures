/**
 * BFI Southbank & BFI IMAX Scraper
 *
 * Strategy (2026-05-30 rewrite — single-wide-search stealth method):
 * `whatson.bfi.org.uk` is an AudienceView "Online" (Vista Classic) `.asp`
 * deployment. There is NO JSON/XHR API — instead every listing page embeds
 * the full result set inline as two JS globals:
 *   - `searchNames`   — array of ~97 column NAMES
 *   - `searchResults` — array of rows, each row an array indexed by searchNames
 *
 * We fire exactly ONE wide date-range search per venue (today → ~end of July),
 * which returns the entire window in a single response. Minimising navigations
 * is the whole game: Cloudflare's managed challenge degrades the
 * fingerprint/IP reputation after the first 1-2 navigations in a session, so
 * the previous weekly-chunked approach (6+ searches per venue) got 403'd after
 * the first hit. One cold navigation per venue, via a FRESH persistent context,
 * is what passes.
 *
 * Authoritative column indices (from `searchNames`):
 *   [2]  type        — venue ("BFI Southbank" / "IMAX")  ← filter on this
 *   [5]/[6] title    — film title
 *   [7]  start_date  — "Saturday 30 May 2026 14:50" (UK local)
 *   [8]  start_time  — "14:50"
 *   [9]  day
 *   [10] month       — 0-INDEXED (Jan=0)
 *   [11] year
 *   [15] availability
 *   [18] additional_info — booking / article URL
 *   [63] venue_name  — "Southbank - NFT3" (screen)
 *   [64] venue_desc  — "Screen NFT3"
 * Feed [11]/[10]/[9]/[8] straight into ukLocalToUTC — clean 24h times, no
 * AM/PM ambiguity, structured date parts.
 *
 * PDF importer is kept as a fallback: if all Playwright attempts fail (e.g. the
 * machine's IP is transiently Cloudflare-flagged), we route through
 * `getOrLoadBFIScreenings()` so the run still yields data rather than throwing.
 */

import type { RawScreening, ScraperConfig } from "../types";
import { createPersistentPage, createRemoteBrowserPage, waitForCloudflare } from "../utils/browser";
import type { BrowserContext, Page } from "rebrowser-playwright";
import { parseFilmMetadata } from "../utils/metadata-parser";
import { FestivalDetector } from "../festivals/festival-detector";
import { loadBFIScreenings, getBFIVenueKey } from "../bfi-pdf";
import { buildBfiSourceId } from "../bfi-pdf/bfi-source-id";
import { type SearchRow, parseSearchResultsArray } from "./bfi-parse";
import { ukLocalToUTC } from "../utils/date-parser";
import { VENUE_TIMEOUT_MS } from "../constants";
import * as os from "os";
import * as path from "path";
import * as fs from "fs/promises";

interface BFIVenueConfig {
  id: "bfi-southbank" | "bfi-imax";
  name: string;
  /** Column [2] value used to filter searchResults rows for this venue. */
  searchVenueName: string;
  baseUrl: string;
  /** article_search_id GUID for the date-range search. */
  searchId: string;
  /**
   * Has this venue's clock column [8] been VERIFIED as an unambiguous 24-hour
   * wall clock by captured evidence? Only then may a row earn
   * `timeSource: "local-24h"` and keep a sub-10:00 time.
   *
   * `mapRows` is shared by both venues, so this must be per-venue: evidence
   * from one venue's feed is not evidence about the other's, even on the same
   * platform. Default (absent) = unverified = full text strictness.
   */
  clockFormatVerified?: true;
}

const VENUES: Record<string, BFIVenueConfig> = {
  "bfi-southbank": {
    id: "bfi-southbank",
    name: "BFI Southbank",
    searchVenueName: "BFI Southbank",
    baseUrl: "https://whatson.bfi.org.uk/Online",
    searchId: "25E7EA2E-291F-44F9-8EBC-E560154FDAEB",
    // clockFormatVerified deliberately UNSET. Two bounded capture attempts on
    // 2026-09-10 were served Cloudflare's "Just a moment..." interstitial
    // (HTTP 403, no searchResults array), so Southbank's clock format is NOT
    // established. It very likely matches IMAX — same AudienceView platform —
    // but "likely" is not evidence, and awarding provenance on a guess would
    // trust an unverified clock. Southbank keeps its existing strict
    // behaviour until a capture succeeds.
  },
  "bfi-imax": {
    id: "bfi-imax",
    name: "BFI IMAX",
    // Column [2] for IMAX rows is the bare string "IMAX" (NOT "BFI IMAX").
    // Verified against live searchResults 2026-05-30.
    searchVenueName: "IMAX",
    baseUrl: "https://whatson.bfi.org.uk/imax/Online",
    searchId: "49C49C83-6BA0-420C-A784-9B485E36E2E0",
    // Verified 2026-09-10 by bounded read-only capture of all 91 rows — see
    // isUnambiguous24hClock and __fixtures__/bfi/PROVENANCE.json.
    clockFormatVerified: true,
  },
};

/** How far ahead the single wide date-range search reaches (days). */
const SEARCH_WINDOW_DAYS = 70; // ~10 weeks → comfortably past end of July

/**
 * Page size for the single search request. AudienceView defaults to 50/page
 * (12 pages for the wide window). Paginating = 12 navigations = guaranteed
 * Cloudflare fingerprint degradation after nav 1-2. Setting a large page_size
 * returns the WHOLE window in page 1 (totalPages=1), so we navigate ONCE.
 * Verified 2026-05-30: page_size=2000 → Southbank 556 rows / IMAX 95 rows,
 * totalPages=1, both passing cold on the first navigation.
 */
const PAGE_SIZE = 2000;

/** Cloudflare-pass budget for the single navigation (seconds). */
const CLOUDFLARE_WAIT_SECONDS = 60;

/** Total search attempts (1 initial + 2 retries). */
const MAX_SEARCH_ATTEMPTS = 3;
/** Backoff (ms) before each RETRY (attempt 2 uses [0], attempt 3 uses [1]).
 *  Length is the retry count, not the attempt count — keep it = MAX-1. */
const RETRY_BACKOFF_MS = [10_000, 30_000];

/**
 * Time budget for the browser path, inside the per-venue wall-clock cap.
 *
 * The cap covers scrape + pipeline, and the PDF fallback runs after the browser
 * path, so the browser path must stop early enough to leave room for both.
 * A clean Southbank run took 222s end to end on 2026-11-29 (~150s of it in the
 * pipeline). Worst case per step: 90s goto + 60s Cloudflare wait + extraction;
 * Browserbase adds up to 30s to create the session.
 */
const PDF_AND_PIPELINE_RESERVE_MS = 180_000;
/** BFI's health check (context launch + 30s goto + 15s Cloudflare wait) runs inside the same cap. */
const HEALTHCHECK_MARGIN_MS = 60_000;
const LOCAL_ATTEMPT_WORST_MS = 90_000 + CLOUDFLARE_WAIT_SECONDS * 1000 + 5_000;
const REMOTE_ATTEMPT_WORST_MS = 30_000 + LOCAL_ATTEMPT_WORST_MS;

export function bfiBrowserBudgetMs(venueTimeoutMs: number = VENUE_TIMEOUT_MS): number {
  return Math.max(0, venueTimeoutMs - PDF_AND_PIPELINE_RESERVE_MS - HEALTHCHECK_MARGIN_MS);
}

/** True when a step whose worst case is `stepWorstMs` can finish inside the budget. */
export function bfiStepFits(elapsedMs: number, stepWorstMs: number, budgetMs: number): boolean {
  return elapsedMs + stepWorstMs <= budgetMs;
}

/**
 * Order of browser-path steps: one local try, then Browserbase (a fresh GB
 * residential IP is likelier to clear than another try from the blocked IP),
 * then the remaining local tries.
 */
export const BFI_STEP_ORDER = ["local", "remote", "local", "local"] as const;

// `SearchRow` + `parseSearchResultsArray` now live in ./bfi-parse (imported above).
/**
 * Is this field a complete, in-range 24-hour wall clock?
 *
 * AudienceView column [8] is a zero-padded 24-hour local clock. Verified by
 * bounded read-only capture 2026-09-10 across all 91 BFI IMAX rows: the hour
 * histogram was {9:12,10:6,11:3,13:13,14:8,15:1,17:17,18:5,19:2,20:19,21:2,
 * 22:1,23:2}, so hours reach 23 and a 12-hour reading is excluded; sub-ten
 * values are written "09:00" and never "9:00"; no am/pm text appears. Evidence
 * and the full-page sha256 are in __fixtures__/bfi/PROVENANCE.json.
 *
 * The check is deliberately stricter than the parse. It is ANCHORED at both
 * ends and range-checked, so a meridiem suffix ("09:00 PM" — really 21:00) or
 * an impossible clock ("29:99") earns no provenance and keeps full text
 * strictness. Awarding "local-24h" on a loose prefix match would trust exactly
 * the AM/PM error the early-time guard exists to catch.
 *
 * Scope: the evidence above is BFI IMAX only. Southbank is gated separately by
 * BFIVenueConfig.clockFormatVerified and does not currently earn provenance.
 */
export function isUnambiguous24hClock(value: string): boolean {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return m !== null;
}

/**
 * Drop a BFI credit that is the listing line copied into directors.
 *
 * "Be My Baby + intro by programmer Anton Bitel" has no comma, so
 * parseFilmMetadata returns the whole line. A real name from a stats line
 * ("Greta Gerwig, USA, 2019, 135m.") has neither a colon nor a plus.
 */
export function bfiDirectorCredit(
  director: string | undefined,
  rawTitle: string,
): string | undefined {
  if (!director) return undefined;
  const credit = director.trim();
  if (!credit || credit === rawTitle.trim()) return undefined;
  if (/[:+]/.test(credit)) return undefined;
  return credit;
}


export class BFIScraper {
  /** Start of this venue run's browser-path time budget, shared by runner retries. */
  private browserBudgetStartedAt?: number;
  private venue: BFIVenueConfig;

  config: ScraperConfig;

  constructor(venueId: "bfi-southbank" | "bfi-imax" = "bfi-southbank") {
    this.venue = VENUES[venueId];
    this.config = {
      cinemaId: venueId,
      baseUrl: this.venue.baseUrl,
      requestsPerMinute: 10,
      delayBetweenRequests: 3000,
    };
  }

  async scrape(): Promise<RawScreening[]> {
    console.log(`[${this.config.cinemaId}] Starting Playwright stealth scrape (single wide date-range search)...`);
    await FestivalDetector.preload();

    // ── Primary path: single-wide-search via fresh persistent context ──
    try {
      const screenings = await this.scrapeViaPlaywright();
      const validated = this.validate(screenings);
      if (validated.length > 0) {
        console.log(`[${this.config.cinemaId}] Playwright path yielded ${validated.length} valid screenings`);
        return validated;
      }
      console.warn(`[${this.config.cinemaId}] Playwright path returned 0 valid screenings — falling back to PDF importer`);
    } catch (err) {
      console.error(`[${this.config.cinemaId}] Playwright path failed:`, err instanceof Error ? err.message : err);
      console.warn(`[${this.config.cinemaId}] Falling back to PDF importer`);
    }

    // ── Fallback path: PDF importer (still throws loudly if BOTH PDF sources fail) ──
    const allScreenings = await getOrLoadBFIScreenings();
    const venueScreenings = allScreenings.filter((s) => getBFIVenueKey(s) === this.config.cinemaId);
    console.log(`[${this.config.cinemaId}] PDF fallback returned ${venueScreenings.length} screenings (${allScreenings.length} total across both BFI venues)`);
    return venueScreenings;
  }

  /**
   * Run the single wide date-range search: one local try, then Browserbase if
   * Cloudflare blocked it, then up to two more local tries with backoff. Every
   * step is skipped when its worst case would not finish inside the venue's
   * time budget, so the PDF fallback and the pipeline still fit in the
   * wall-clock cap (code review 2026-11-29).
   */
  private async scrapeViaPlaywright(): Promise<RawScreening[]> {
    const url = this.buildWideSearchUrl();
    console.log(`[${this.config.cinemaId}] Wide search URL: ${url}`);

    // The runner retries scrape() inside the same venue cap, so retries share
    // one budget. A later run (e.g. the deferred challenge retry) starts afresh
    // once a whole cap has passed.
    const now = Date.now();
    if (this.browserBudgetStartedAt === undefined || now - this.browserBudgetStartedAt > VENUE_TIMEOUT_MS) {
      this.browserBudgetStartedAt = now;
    }
    const startedAt = this.browserBudgetStartedAt;
    const budgetMs = bfiBrowserBudgetMs();
    if (budgetMs < LOCAL_ATTEMPT_WORST_MS) {
      console.warn(
        `[${this.config.cinemaId}] Venue cap ${VENUE_TIMEOUT_MS / 1000}s leaves ${budgetMs / 1000}s for the browser, ` +
          `less than one attempt (${LOCAL_ATTEMPT_WORST_MS / 1000}s); using the PDF fallback only`,
      );
    }
    let lastError: Error | null = null;
    let localAttempt = 0;

    for (const step of BFI_STEP_ORDER) {
      if (step === "remote") {
        // Browserbase only helps against Cloudflare; skip it for other errors.
        if (!(lastError instanceof BlockedByCloudflareError)) continue;
        if (!bfiStepFits(Date.now() - startedAt, REMOTE_ATTEMPT_WORST_MS, budgetMs)) {
          console.warn(`[${this.config.cinemaId}] Skipping Browserbase: not enough of the venue time budget left`);
          continue;
        }
        const result = await this.tryBrowserbase(url);
        if (result.screenings) return result.screenings;
        if (result.error) lastError = result.error;
        continue;
      }

      if (localAttempt >= MAX_SEARCH_ATTEMPTS) continue;
      const backoff = localAttempt > 0 ? RETRY_BACKOFF_MS[localAttempt - 1] ?? 0 : 0;
      if (!bfiStepFits(Date.now() - startedAt + backoff, LOCAL_ATTEMPT_WORST_MS, budgetMs)) {
        console.warn(
          `[${this.config.cinemaId}] Skipping local attempt ${localAttempt + 1}: not enough of the venue time budget left`,
        );
        break;
      }
      if (backoff > 0) {
        console.log(`[${this.config.cinemaId}] Retry ${localAttempt} after ${backoff / 1000}s backoff...`);
        await new Promise((r) => setTimeout(r, backoff));
      }
      const result = await this.tryLocalAttempt(url, localAttempt);
      localAttempt++;
      if (result.screenings) return result.screenings;
      lastError = result.error;
    }

    throw lastError ?? new Error("All Playwright attempts failed");
  }

  /**
   * One local search through a fresh persistent context. Each attempt uses a
   * brand new (cold) userDataDir so it doesn't inherit a degraded fingerprint.
   */
  private async tryLocalAttempt(
    url: string,
    attempt: number,
  ): Promise<{ screenings: RawScreening[]; error?: undefined } | { screenings?: undefined; error: Error }> {
    // Fresh, unique profile per attempt so each starts COLD. Timestamp +
    // attempt index guarantees no overlap with the prior attempt's flagged
    // fingerprint or with the other venue running in the same wave.
    const profileKey = `bfi-search-${this.config.cinemaId}-${Date.now()}-${attempt}`;
    const userDataDir = path.join(os.tmpdir(), `pictures-scraper-${profileKey}`);
    let context: BrowserContext | null = null;

    try {
      const persistent = await createPersistentPage(profileKey);
      context = persistent.context;
      const page = persistent.page;

      console.log(`[${this.config.cinemaId}] Attempt ${attempt + 1}: navigating (cold profile ${profileKey})...`);
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });

      const passed = await waitForCloudflare(page, CLOUDFLARE_WAIT_SECONDS);
      if (!passed) {
        // Title still shows a challenge — this attempt is blocked.
        const title = await page.title().catch(() => "");
        throw new BlockedByCloudflareError(`Cloudflare challenge not cleared (title="${title}")`);
      }

      // Give the .asp page a beat to finish writing the inline globals.
      await page.waitForTimeout(1500);

      const rows = await this.extractSearchResults(page);
      if (rows === null) {
        throw new BlockedByCloudflareError("searchResults global/regex not found in page (likely challenge or empty body)");
      }

      console.log(`[${this.config.cinemaId}] Attempt ${attempt + 1}: extracted ${rows.length} raw rows`);
      const screenings = this.mapRows(rows);
      console.log(`[${this.config.cinemaId}] Mapped ${screenings.length} ${this.venue.searchVenueName} screenings from ${rows.length} rows`);
      return { screenings };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const transient = err instanceof BlockedByCloudflareError;
      console.warn(
        `[${this.config.cinemaId}] Attempt ${attempt + 1} ${transient ? "BLOCKED (transient)" : "errored"}: ${error.message}`,
      );
      return { error };
    } finally {
      if (context) await context.close().catch(() => { /* may be closed */ });
      // Clean the cold profile dir so /tmp doesn't accumulate per-run dirs.
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => { /* best effort */ });
    }
  }

  /**
   * One search from a Browserbase session (GB residential IP). Returns no
   * error when Browserbase is unconfigured or out of sessions, so the caller
   * keeps the local Cloudflare error.
   */
  private async tryBrowserbase(url: string): Promise<{ screenings?: RawScreening[]; error?: Error }> {
    const remote = await createRemoteBrowserPage(this.config.cinemaId);
    if (!remote) return {};
    try {
      console.log(`[${this.config.cinemaId}] Local attempt blocked — trying via Browserbase...`);
      await remote.page.goto(url, { waitUntil: "domcontentloaded", timeout: 90_000 });
      if (!(await waitForCloudflare(remote.page, CLOUDFLARE_WAIT_SECONDS))) {
        throw new BlockedByCloudflareError("Cloudflare challenge not cleared on Browserbase");
      }
      await remote.page.waitForTimeout(1500);
      const rows = await this.extractSearchResults(remote.page);
      if (rows === null) {
        throw new BlockedByCloudflareError("searchResults not found on Browserbase page");
      }
      const screenings = this.mapRows(rows);
      console.log(`[${this.config.cinemaId}] Browserbase: mapped ${screenings.length} screenings from ${rows.length} rows`);
      return { screenings };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.warn(`[${this.config.cinemaId}] Browserbase attempt failed: ${error.message}`);
      return { error };
    } finally {
      await remote.close();
    }
  }

  /**
   * Build the single wide date-range search URL.
   * search_from = today, search_to = today + SEARCH_WINDOW_DAYS, both DD/MM/YYYY.
   */
  private buildWideSearchUrl(): string {
    const from = new Date();
    const to = new Date();
    to.setDate(to.getDate() + SEARCH_WINDOW_DAYS);

    const fmt = (d: Date) => {
      const dd = String(d.getDate()).padStart(2, "0");
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const yyyy = d.getFullYear();
      return `${dd}/${mm}/${yyyy}`;
    };

    return (
      `${this.venue.baseUrl}/default.asp?doWork::WScontent::search=1` +
      `&BOparam::WScontent::search::article_search_id=${this.venue.searchId}` +
      `&BOset::WScontent::SearchCriteria::search_from=${fmt(from)}` +
      `&BOset::WScontent::SearchCriteria::search_to=${fmt(to)}` +
      `&BOset::WScontent::SearchResultsInfo::page_size=${PAGE_SIZE}`
    );
  }

  /**
   * Pull the embedded `searchResults` array out of the loaded page.
   *
   * NOTE: `searchResults`/`searchNames` are NOT window globals — they are
   * properties of an object literal passed to AudienceView's results widget,
   * written into an inline <script> as `searchResults : [ [..], [..] ]`
   * (whitespace + COLON, no `=`, no terminating `;`). So we read the raw HTML
   * and bracket-match the array. (A `page.evaluate(() => window.searchResults)`
   * primary path was tried and confirmed `undefined` on 2026-05-30.)
   *
   * Returns null when no array is found (challenge interstitial / empty body).
   */
  private async extractSearchResults(page: Page): Promise<SearchRow[] | null> {
    let html = "";
    try {
      html = await page.content();
    } catch {
      return null;
    }

    // Active challenge interstitial — distinct from the benign "challenge-platform"
    // string Cloudflare leaves in embedded scripts on fully-loaded pages.
    if (html.includes("cf_chl") || /just a moment/i.test(html.slice(0, 2000))) {
      return null;
    }

    return parseSearchResultsArray(html);
  }

  /** Map raw searchResults rows for THIS venue into RawScreening[]. */
  private mapRows(rows: SearchRow[]): RawScreening[] {
    const screenings: RawScreening[] = [];
    const now = new Date();

    for (const row of rows) {
      if (!Array.isArray(row)) continue;

      const venueName = str(row[2]);
      // Filter to this venue. The search GUID is venue-scoped, but a search can
      // surface both venues' rows; column [2] is authoritative.
      if (venueName && this.venue.searchVenueName.toLowerCase() !== venueName.toLowerCase()) {
        continue;
      }

      const rawTitle = str(row[6]) || str(row[5]);
      if (!rawTitle || rawTitle.length < 3) continue;
      if (this.isNonFilmEvent(rawTitle)) continue;

      // Structured date parts → ukLocalToUTC. month is 0-indexed already.
      const day = num(row[9]);
      const month = num(row[10]);
      const year = num(row[11]);
      const timeStr = str(row[8]); // "14:50"

      let datetime: Date | null = null;
      // Provenance: only the STRUCTURED clock column earns "local-24h". The
      // display-text fallback below is text parsing and keeps full strictness.
      let timeSource: RawScreening["timeSource"];
      const tm = timeStr.match(/^(\d{1,2}):(\d{2})/);
      if (year && tm && Number.isFinite(day) && Number.isFinite(month)) {
        datetime = ukLocalToUTC(year, month, day, parseInt(tm[1], 10), parseInt(tm[2], 10));
        // Provenance is awarded ONLY on a strictly validated clock, never on
        // the prefix match above. `/^(\d{1,2}):(\d{2})/` is unanchored and
        // range-free, so it also matches "09:00 PM" (which is 21:00, not 09:00)
        // and "29:99". Either would be silently trusted as an unambiguous
        // morning time. `isUnambiguous24hClock` demands the WHOLE field be
        // HH:MM with hour 0-23 and minute 0-59; anything else falls back to
        // text strictness. The parse above is deliberately left unchanged, so
        // mapRows still emits the same rows with the same datetimes — its
        // cardinality does not move. What DOES change is downstream: a row
        // carrying this provenance is no longer rejected by the validator's
        // early-time guard. That acceptance change is the point of the fix,
        // not a side effect.
        // Both gates must hold: this venue's format is verified by capture,
        // AND this particular field is a complete in-range 24-hour clock.
        if (this.venue.clockFormatVerified && isUnambiguous24hClock(timeStr)) {
          timeSource = "local-24h";
        }
      } else {
        // Fallback: parse the full start_date string [7] "Saturday 30 May 2026 14:50"
        datetime = this.parseBFIDateTime(str(row[7]));
      }

      if (!datetime || isNaN(datetime.getTime()) || datetime < now) continue;

      const screen = str(row[64]) || str(row[63]) || undefined;

      // Booking / article URL from [18].
      const rawUrl = str(row[18]);
      const bookingUrl = rawUrl
        ? rawUrl.startsWith("http")
          ? rawUrl
          : `${this.venue.baseUrl}/${rawUrl.replace(/^\//, "")}`
        : this.venue.baseUrl;

      const availabilityStatus = this.mapAvailability(str(row[15]));

      // Event type from title.
      let eventType: string | undefined;
      if (/\+\s*Q\s*&?\s*A/i.test(rawTitle)) eventType = "q_and_a";
      else if (/\+\s*intro/i.test(rawTitle)) eventType = "intro";
      else if (/\+\s*discussion/i.test(rawTitle)) eventType = "discussion";
      else if (/preview/i.test(rawTitle)) eventType = "preview";
      else if (/premiere/i.test(rawTitle)) eventType = "premiere";

      const cleanTitle = this.cleanTitle(rawTitle);
      const metadata = parseFilmMetadata(rawTitle);
      // A listing line is not a person. "Be My Baby + intro by programmer
      // Anton Bitel" was stored as the film's only director, because the
      // metadata parser treats a comma-less string as a credit. A stats line
      // ("Greta Gerwig, USA, 2019, 135m.") still yields the name before the comma.
      const director = bfiDirectorCredit(metadata.director, rawTitle);

      // Canonical, path-agnostic sourceId (see buildBfiSourceId): identical
      // shape across Playwright/PDF/changes so a path flip cannot duplicate,
      // with the screen segment disambiguating simultaneous NFT1/NFT2 shows.
      const sourceId = buildBfiSourceId(this.config.cinemaId, cleanTitle, screen, datetime);

      screenings.push({
        filmTitle: cleanTitle,
        datetime,
        timeSource,
        screen,
        bookingUrl,
        eventType,
        availabilityStatus,
        sourceId,
        year: metadata.year,
        director,
        ...FestivalDetector.detect(this.config.cinemaId, cleanTitle, datetime, bookingUrl),
      });
    }

    return screenings;
  }

  private mapAvailability(raw: string): RawScreening["availabilityStatus"] {
    const v = raw.toLowerCase();
    if (!v) return undefined;
    if (/sold\s*out|unavailable|no\s*tickets/.test(v)) return "sold_out";
    if (/low|limited|few/.test(v)) return "low";
    if (/return/.test(v)) return "returns";
    if (/available|on\s*sale|book/.test(v)) return "available";
    return "unknown";
  }

  private isNonFilmEvent(title: string): boolean {
    const skipPatterns = [
      /^library/i,
      /auction/i,
      /members?\s+(only|event|screening)/i,
      /research\s+session/i,
      /workshop/i,
      /^talk\s*$/i,
      /lecture/i,
      /gift\s*(card|voucher)/i,
      /membership/i,
      // Building/venue tours are listed in the same feed (e.g. "BFI Southbank
      // and BFI IMAX Tour" @ 09:45) — not film screenings.
      /\btour\b/i,
    ];
    return skipPatterns.some((p) => p.test(title));
  }

  /** Parse "Friday 19 December 2025 14:30" (UK local) → UTC Date. */
  private parseBFIDateTime(text: string): Date | null {
    const match = text.match(/(\d{1,2})\s+(\w+)\s+(\d{4})\s+(\d{1,2}):(\d{2})/);
    if (!match) return null;
    const [, day, monthName, year, hours, minutes] = match;
    const months: Record<string, number> = {
      January: 0, February: 1, March: 2, April: 3,
      May: 4, June: 5, July: 6, August: 7,
      September: 8, October: 9, November: 10, December: 11,
    };
    const month = months[monthName];
    if (month === undefined) return null;
    return ukLocalToUTC(parseInt(year), month, parseInt(day), parseInt(hours), parseInt(minutes));
  }

  private cleanTitle(title: string): string {
    return title
      .replace(/\s*\+\s*(Q\s*&?\s*A|intro|discussion|panel).*$/i, "")
      .replace(/^(Preview|UK Premiere|Premiere):\s*/i, "")
      .trim();
  }

  private validate(screenings: RawScreening[]): RawScreening[] {
    const now = new Date();
    const seen = new Set<string>();

    return screenings.filter((s) => {
      if (!s.filmTitle || s.filmTitle.trim() === "") return false;
      if (!s.datetime || isNaN(s.datetime.getTime())) return false;
      if (s.datetime < now) return false;
      if (!s.bookingUrl || s.bookingUrl.trim() === "") return false;
      if (this.isSuspiciousTitle(s.filmTitle)) {
        console.warn(`[${this.config.cinemaId}] Rejecting suspicious title: "${s.filmTitle}"`);
        return false;
      }
      if (s.sourceId && seen.has(s.sourceId)) return false;
      if (s.sourceId) seen.add(s.sourceId);
      return true;
    });
  }

  private isSuspiciousTitle(title: string): boolean {
    if (/^[a-z]/.test(title) && !title.startsWith("de ") && !title.startsWith("la ") && !title.startsWith("el ")) {
      return true;
    }
    if (title.length < 3) return true;
    return false;
  }

  /**
   * Health check. Lenient by design: a UA-only fetch or a single navigation
   * gets WAF-403'd while the real (cold-profile, retrying) scrape passes. We
   * must NOT block the scrape on a false-negative precheck, so this only
   * fails on a hard error and otherwise returns true.
   */
  async healthCheck(): Promise<boolean> {
    let context: BrowserContext | null = null;
    const profileKey = `bfi-healthcheck-${this.config.cinemaId}-${Date.now()}`;
    const userDataDir = path.join(os.tmpdir(), `pictures-scraper-${profileKey}`);
    try {
      const persistent = await createPersistentPage(profileKey);
      context = persistent.context;
      const page = persistent.page;
      await page.goto(this.venue.baseUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await waitForCloudflare(page, 15);
      const title = await page.title().catch(() => "");
      // If the title clearly shows the BFI site, great. If it's a challenge or
      // empty, do NOT fail — the real scrape retries cold and the PDF fallback
      // covers a hard block. Returning true here lets scrape() decide.
      if (title.toLowerCase().includes("bfi")) return true;
      console.warn(`[${this.config.cinemaId}] Health check inconclusive (title="${title}") — proceeding to scrape anyway`);
      return true;
    } catch (error) {
      console.error(`[${this.config.cinemaId}] Health check hard error:`, error);
      // Even on a hard error, allow the scrape to attempt + fall back to PDF.
      return true;
    } finally {
      if (context) await context.close().catch(() => { /* may be closed */ });
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => { /* best effort */ });
    }
  }
}

/** Marker error: a Cloudflare-managed-challenge block (transient, retryable). */
class BlockedByCloudflareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedByCloudflareError";
  }
}

/** Coerce a searchResults cell to a trimmed string. */
function str(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

/** Coerce a searchResults cell to a number (NaN if not parseable). */
function num(v: string | number | null | undefined): number {
  if (typeof v === "number") return v;
  if (v === null || v === undefined) return NaN;
  return parseInt(String(v), 10);
}

/** Creates a scraper for a BFI venue (Southbank or IMAX). */
export function createBFIScraper(venueId: "bfi-southbank" | "bfi-imax"): BFIScraper {
  return new BFIScraper(venueId);
}

// ────────────────────────────────────────────────────────────────────────────
// PDF importer fallback (unchanged — kept for resilience until Playwright path
// is verified to reliably cover both venues from the production IP).
// ────────────────────────────────────────────────────────────────────────────

let bfiLoadPromise: Promise<RawScreening[]> | null = null;

/** Test-only: clear the in-process cache so a fresh test starts from a clean slate. */
export function _resetBFIScreeningsCacheForTests(): void {
  bfiLoadPromise = null;
}

export async function getOrLoadBFIScreenings(): Promise<RawScreening[]> {
  if (!bfiLoadPromise) {
    bfiLoadPromise = (async () => {
      const { screenings, sourceStatus } = await loadBFIScreenings();

      const bothFailed =
        sourceStatus.pdf !== "success" && sourceStatus.programmeChanges !== "success";
      if (bothFailed) {
        throw new Error(
          `BFI upstream load failed — pdf=${sourceStatus.pdf}, programmeChanges=${sourceStatus.programmeChanges}. ` +
            `No screenings recovered; failing loudly rather than recording success+0.`,
        );
      }

      return screenings;
    })().catch((err) => {
      bfiLoadPromise = null;
      throw err;
    });
  }
  return bfiLoadPromise;
}

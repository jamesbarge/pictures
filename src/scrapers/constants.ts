/**
 * Shared constants for scrapers
 */

/** Chrome-like User-Agent for fetch requests (short form) */
export const CHROME_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";

/** Full Chrome User-Agent for sites that validate the complete UA string */
export const CHROME_USER_AGENT_FULL =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Bot-identified User-Agent for polite scraping */
export const BOT_USER_AGENT = "Mozilla/5.0 (compatible; PicturesBot/1.0)";

/**
 * Generic calendar-client User-Agent for fetching public iCal feeds.
 *
 * Used by the Cinema Museum scraper. Its SiteGround WAF (verified live
 * 2026-06-12) returns 403 to BOTH browser-fingerprint UAs (anything containing
 * "Chrome" / a full desktop UA string) AND the old self-identifying
 * "pictures-cinema-museum-scraper/1.0" UA, but returns 200 to plain
 * non-browser calendar-client UAs like this one (the same class of UA that
 * Google/Apple Calendar subscribers send). Do NOT swap this for a Chrome UA —
 * that is now blocked.
 */
export const CALENDAR_CLIENT_USER_AGENT = "Google-Calendar-Importer";

/**
 * Hard wall-clock cap for a single venue's scrape + pipeline + retries.
 * Default 10 minutes; override via SCRAPE_VENUE_TIMEOUT_MS (floored at 60s).
 * On 2026-06-09 four venues each ran ~13.4h against a wedged Supabase pooler;
 * on 2026-06-11 two runs hung 50/25 min on awaits not covered by the
 * per-query withDbTimeout. This cap bounds the whole venue unit instead.
 */
export const VENUE_TIMEOUT_MS = (() => {
  const parsed = Number(process.env.SCRAPE_VENUE_TIMEOUT_MS);
  // A malformed value must fall back to the default, never NaN — setTimeout
  // coerces NaN to 0, which would cap every venue instantly.
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(60_000, parsed) : 10 * 60_000;
})();

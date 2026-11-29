/**
 * The Arzner Scraper
 *
 * Cinema: The Arzner (Bermondsey Square)
 * Address: 10 Bermondsey Square, London SE1 3UN
 * Website: https://thearzner.com
 *
 * The Arzner is on the Savoy Systems MODERN JSON template: the root redirects
 * to /TheArzner.dll/Home, which embeds `var Events = {"Events":[...]}` with
 * every bookable event and all of its performances. Parsing is shared with
 * Rio and Phoenix via ../platforms/savoy.ts.
 *
 * Until 2026-11-29 the venue was L-CUT-sourced only. A spot check that day
 * found L-CUT missing 2 of 5 shows on 10 Dec, both bookable on the venue's
 * own site.
 *
 * `TypeDescription` here is a programme strand ("Best of 2026", "Super-Homo",
 * "Merry Queermas"), not a film/non-film flag, so every event is kept and the
 * pipeline classifies non-films, as for Phoenix.
 */

import { BaseScraper } from "../base";
import type { RawScreening, ScraperConfig } from "../types";
import { parseSavoyEvents, type SavoyVenue } from "../platforms/savoy";
import { decodeHtmlEntities } from "@/lib/title-patterns";

const PROGRAMME_URL = "https://thearzner.com/TheArzner.dll/Home";
/** Relative performance URLs ("Booking?Booking=...") resolve against the .dll directory. */
const DLL_BASE = "https://thearzner.com/TheArzner.dll/";

function arznerTitle(raw: string): string {
  return decodeHtmlEntities(raw).trim();
}

export const ARZNER_VENUE: SavoyVenue = {
  cinemaId: "the-arzner",
  baseUrl: "https://thearzner.com",
  // Savoy performance ids identify one showing; the event id keeps the Lexi
  // `{event.ID}-{perf.ID}` shape (platforms/savoy.ts).
  buildSourceId: (event, perf, datetime) =>
    perf.ID ? `the-arzner-${event.ID}-${perf.ID}` : `the-arzner-${event.ID}-${datetime.toISOString()}`,
  buildBookingUrl: (event, perf, baseUrl) => {
    const fallback = event.URL || `${baseUrl}/TheArzner.dll/Home`;
    if (!perf.URL) return fallback;
    try {
      return new URL(perf.URL, DLL_BASE).href;
    } catch {
      console.warn(`[the-arzner] Unparseable booking URL for "${event.Title}": ${perf.URL}`);
      return fallback;
    }
  },
};

export class ArznerScraper extends BaseScraper {
  config: ScraperConfig = {
    cinemaId: ARZNER_VENUE.cinemaId,
    baseUrl: ARZNER_VENUE.baseUrl,
    requestsPerMinute: 10,
    delayBetweenRequests: 1000,
  };

  protected async fetchPages(): Promise<string[]> {
    console.log(`[${this.config.cinemaId}] Fetching programme: ${PROGRAMME_URL}`);
    return [await this.fetchUrl(PROGRAMME_URL)];
  }

  protected async parsePages(htmlPages: string[]): Promise<RawScreening[]> {
    const screenings = (await parseSavoyEvents(htmlPages[0], ARZNER_VENUE)).map((s) => ({
      ...s,
      filmTitle: arznerTitle(s.filmTitle),
      director: s.director?.trim() || undefined,
      // StartTime is a zero-padded 24h UK-local HHMM clock: no AM/PM ambiguity.
      timeSource: "local-24h" as const,
    }));
    console.log(`[${this.config.cinemaId}] Found ${screenings.length} future screenings`);
    return screenings;
  }
}

/** Create and return a new The Arzner scraper instance. */
export function createArznerScraper(): ArznerScraper {
  return new ArznerScraper();
}

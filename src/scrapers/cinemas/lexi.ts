/**
 * Lexi Cinema Scraper (Kensal Rise)
 *
 * Social enterprise cinema - profits go to charity
 * Website: https://thelexicinema.co.uk
 *
 * Uses Savoy Systems platform which embeds a complete JSON data structure
 * in the homepage: var Events = {"Events": [...]}
 *
 * This JSON contains all films and all their performances, so we can
 * extract everything from a single page fetch - no Playwright needed!
 */

import type { RawScreening, ScraperConfig, CinemaScraper } from "../types";
import { savoyAvailability } from "../platforms/savoy";
import { CHROME_USER_AGENT } from "../constants";
import { checkHealth } from "../utils/health-check";
import { ukLocalToUTC } from "../utils/date-parser";

export const LEXI_CONFIG: ScraperConfig = {
  cinemaId: "lexi",
  baseUrl: "https://thelexicinema.co.uk",
  requestsPerMinute: 10,
  delayBetweenRequests: 500,
};

// Types for the embedded JSON structure
interface LexiPerformance {
  ID: number;
  StartDate: string;        // "2025-12-30"
  StartTime: string;        // "1415" (4-digit HHMM)
  StartTimeAndNotes: string; // "14:15" with optional notes
  ReadableDate: string;     // "Tue 30 Dec"
  URL: string;              // Booking URL
  IsSoldOut: string;        // "Y" or "N"
  IsOpenForSale: boolean;
  AuditoriumName: string;   // "Screen 1", "Screen 2"
  Notes: string;            // "HOH Subtitled", etc.
}

interface LexiEvent {
  ID: number;
  Title: string;
  URL: string;
  Type: number;
  TypeDescription: string;  // "Film", etc.
  RunningTime: number;
  Performances: LexiPerformance[];
}

interface LexiEventsData {
  Events: LexiEvent[];
}

export class LexiScraper implements CinemaScraper {
  config = LEXI_CONFIG;

  async scrape(): Promise<RawScreening[]> {
    console.log("[lexi] Starting scrape...");

    try {
      const html = await this.fetchHomepage();
      const eventsData = this.extractEventsJson(html);

      if (!eventsData) {
        throw new Error("Could not find Events JSON in page");
      }

      console.log("[lexi] Found " + eventsData.Events.length + " events in JSON");

      // Filter for films only (TypeDescription === "Film")
      const films = eventsData.Events.filter(e => e.TypeDescription === "Film");
      console.log("[lexi] Found " + films.length + " films");

      const screenings = this.extractScreenings(films);
      const validated = this.validate(screenings);

      console.log("[lexi] Found " + validated.length + " valid screenings total");
      return validated;
    } catch (error) {
      console.error("[lexi] Scrape failed:", error);
      throw error;
    }
  }

  private async fetchHomepage(): Promise<string> {
    const url = this.config.baseUrl + "/TheLexiCinema.dll/Home";
    console.log("[lexi] Fetching homepage: " + url);

    const response = await fetch(url, {
      headers: {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "User-Agent": CHROME_USER_AGENT,
        "Accept-Language": "en-GB,en;q=0.9",
      },
    });

    if (!response.ok) {
      throw new Error("HTTP " + response.status + ": " + response.statusText);
    }

    return response.text();
  }

  /**
   * Extract the Events JSON from the page HTML
   * Pattern: var Events = {"Events":[...]}
   *
   * Uses bracket matching instead of regex to handle nested structures correctly.
   */
  private extractEventsJson(html: string): LexiEventsData | null {
    // Find the start of var Events =
    const startMatch = html.match(/var Events\s*=\s*/);
    if (!startMatch || startMatch.index === undefined) {
      console.error("[lexi] Could not find 'var Events' in page");
      return null;
    }

    const startIndex = startMatch.index + startMatch[0].length;

    // Verify we're starting at a brace
    if (html[startIndex] !== "{") {
      console.error("[lexi] Expected '{' after 'var Events =', got:", html[startIndex]);
      return null;
    }

    // Use bracket matching to find the complete JSON object
    let depth = 0;
    let inString = false;
    let escape = false;
    let endIndex = startIndex;

    for (let i = startIndex; i < html.length; i++) {
      const char = html[i];

      if (escape) {
        escape = false;
        continue;
      }

      if (char === "\\") {
        escape = true;
        continue;
      }

      if (char === '"' && !escape) {
        inString = !inString;
        continue;
      }

      if (!inString) {
        if (char === "{") depth++;
        if (char === "}") {
          depth--;
          if (depth === 0) {
            endIndex = i + 1;
            break;
          }
        }
      }
    }

    if (depth !== 0) {
      console.error("[lexi] Could not find matching closing brace for Events JSON");
      return null;
    }

    const jsonStr = html.substring(startIndex, endIndex);

    try {
      const data = JSON.parse(jsonStr) as LexiEventsData;
      return data;
    } catch (error) {
      console.error("[lexi] Failed to parse Events JSON:", error);
      return null;
    }
  }

  private bookingLink(performanceLink?: string, filmLink?: string): string {
    const base = this.config.baseUrl + "/TheLexiCinema.dll/";
    for (const raw of [performanceLink, filmLink]) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      try {
        const url = new URL(raw, base);
        if (url.protocol === "https:" || url.protocol === "http:") return url.href;
      } catch {
        // One malformed link should not discard the rest of the programme.
      }
    }
    return base + "Home";
  }

  private extractScreenings(films: LexiEvent[]): RawScreening[] {
    const screenings: RawScreening[] = [];
    const now = new Date();

    for (const film of films) {
      if (!film.Performances || film.Performances.length === 0) continue;

      const cleanedTitle = this.cleanTitle(film.Title);

      for (const perf of film.Performances) {
        const availabilityStatus = savoyAvailability(perf);
        // A published sell-out is still a showing. Keep the existing exclusion
        // of other closed performances, which may be private or cancelled.
        if (!perf.IsOpenForSale && availabilityStatus !== "sold_out") continue;

        // Parse datetime from StartDate + StartTime
        const datetime = this.parseDateTime(perf.StartDate, perf.StartTime);
        if (!datetime) continue;

        // Skip past screenings
        if (datetime < now) continue;

        const bookingUrl = this.bookingLink(perf.URL, film.URL);

        screenings.push({
          filmTitle: cleanedTitle,
          datetime,
          bookingUrl,
          availabilityStatus,
          sourceId: "lexi-" + film.ID + "-" + perf.ID,
        });
      }
    }

    return screenings;
  }

  /**
   * Parse datetime from StartDate "2025-12-30" and StartTime "1415"
   */
  private parseDateTime(dateStr: string, timeStr: string): Date | null {
    if (!dateStr || !timeStr) return null;

    // Parse date: "2025-12-30"
    const dateParts = dateStr.split("-");
    if (dateParts.length !== 3) return null;

    const year = parseInt(dateParts[0], 10);
    const month = parseInt(dateParts[1], 10) - 1; // JS months are 0-indexed
    const day = parseInt(dateParts[2], 10);

    // Parse time: "1415" -> 14:15
    let hours: number;
    let minutes: number;

    if (timeStr.length === 4) {
      hours = parseInt(timeStr.substring(0, 2), 10);
      minutes = parseInt(timeStr.substring(2, 4), 10);
    } else if (timeStr.length === 3) {
      // Handle times like "930" -> 9:30
      hours = parseInt(timeStr.substring(0, 1), 10);
      minutes = parseInt(timeStr.substring(1, 3), 10);
    } else {
      return null;
    }

    if (isNaN(year) || isNaN(month) || isNaN(day) || isNaN(hours) || isNaN(minutes)) {
      return null;
    }

    // Build UTC explicitly with BST offset — never rely on the runtime TZ.
    return ukLocalToUTC(year, month, day, hours, minutes);
  }

  private cleanTitle(title: string): string {
    return title
      .replace(/\s*\(\d{4}\)\s*$/, "")  // Remove year like (2024)
      .replace(/\s*\((?:U|PG|12A?|15|18|TBC)\)\s*/gi, "")  // Remove ratings
      .replace(/\s*\+\s*(Q\s*&?\s*A|intro|discussion).*$/i, "")
      .trim();
  }

  private validate(screenings: RawScreening[]): RawScreening[] {
    const now = new Date();
    const seen = new Set<string>();

    return screenings.filter((s) => {
      if (!s.filmTitle || s.filmTitle.trim() === "") return false;
      if (!s.datetime || isNaN(s.datetime.getTime())) return false;
      if (s.datetime < now) return false;

      // Deduplicate by sourceId
      if (s.sourceId && seen.has(s.sourceId)) return false;
      if (s.sourceId) seen.add(s.sourceId);

      return true;
    });
  }

  async healthCheck(): Promise<boolean> {
    return checkHealth(this.config.baseUrl);
  }
}

/** Create and return a new Lexi Cinema scraper instance. */
export function createLexiScraper(): LexiScraper {
  return new LexiScraper();
}

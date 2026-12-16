/**
 * Prince Charles Cinema Scraper
 * Scrapes film listings from princecharlescinema.com
 */

import { BaseScraper } from "../base";
import type { RawScreening, ScraperConfig } from "../types";
import { parseScreeningDate, parseScreeningTime, combineDateAndTime } from "../utils/date-parser";
import { parseFilmMetadata, sanitizeRuntime, type FilmMetadata } from "../utils/metadata-parser";
import { slugify } from "../utils/url";
import type { CheerioAPI, CheerioSelection } from "../utils/cheerio-types";
import { FestivalDetector } from "../festivals/festival-detector";

export class PrinceCharlesScraper extends BaseScraper {
  config: ScraperConfig = {
    cinemaId: "prince-charles",
    baseUrl: "https://princecharlescinema.com",
    requestsPerMinute: 10,
    delayBetweenRequests: 2000,
  };

  protected async fetchPages(): Promise<string[]> {
    const url = `${this.config.baseUrl}/whats-on/`;
    console.log(`[${this.config.cinemaId}] Fetching: ${url}`);

    const html = await this.fetchUrl(url);
    console.log(`[${this.config.cinemaId}] Got ${html.length} bytes`);
    return [html];
  }

  protected async parsePages(htmlPages: string[]): Promise<RawScreening[]> {
    await FestivalDetector.preload();
    const screenings: RawScreening[] = [];

    for (const html of htmlPages) {
      const $ = this.parseHtml(html);

      // Each film is in a .jacro-event.movie-tabs container
      $(".jacro-event.movie-tabs").each((_, filmEl) => {
        try {
          const $film = $(filmEl);
          const filmScreenings = this.parseFilmBlock($, $film);
          screenings.push(...filmScreenings);
        } catch (error) {
          console.error(`[${this.config.cinemaId}] Error parsing film:`, error);
        }
      });

      console.log(`[${this.config.cinemaId}] Found ${screenings.length} screenings`);
    }

    return screenings;
  }

  private parseFilmBlock($: CheerioAPI, $film: CheerioSelection): RawScreening[] {
    const screenings: RawScreening[] = [];

    // Get film title
    const $titleLink = $film.find(".liveeventtitle").first();
    const title = $titleLink.text().trim();
    if (!title) return screenings;
    // Sold-out showtimes carry no booking href, so they link to the film page.
    const filmUrl = $titleLink.attr("href");

    // Jacro separates credits from .running-time. Read individual spans so a
    // title, synopsis year or the date of a Q&A never overrides release data.
    const credits = $(".film-info span", $film).toArray().map(el => $(el).text().trim());
    const fields = $(".running-time span", $film).toArray().map(el => $(el).text().trim());
    const year = fields.find(value => /^(19|20)\d{2}$/.test(value));
    const runtime = fields.find(value => /^\d{1,3}\s*min(?:s|utes)?\.?$/i.test(value));
    const info = $film.find(".film-info").first().text().trim();
    const director = credits.find(value => /^directed by\s/i.test(value))
      ?? (/^directed by\s/i.test(info) ? info : "");
    const metadata: FilmMetadata = director ? { director: parseFilmMetadata(director).director } : {};
    if (year) metadata.year = Number(year);
    if (runtime) metadata.runtime = sanitizeRuntime(runtime);

    // Detect format from film classes
    const filmClasses = $film.attr("class") || "";
    let defaultFormat: string | undefined;
    if (filmClasses.includes("35mm")) defaultFormat = "35mm";
    else if (filmClasses.includes("70mm")) defaultFormat = "70mm";

    // Parse showtimes from performance-list-items
    // Structure: <ul><div class="heading">Date</div><li>showtime</li><li>showtime</li><div class="heading">Date</div>...</ul>
    let currentDate: Date | null = null;

    $film.find(".performance-list-items").children().each((_: number, el: CheerioSelection) => {
      const $el = $(el);
      const tagName = (el as { tagName: string }).tagName.toLowerCase();

      if (tagName === "div" && $el.hasClass("heading")) {
        // Date header like "Friday 19th December"
        const dateText = $el.text().trim();
        currentDate = parseScreeningDate(dateText);
      } else if (tagName === "li" && currentDate) {
        // Showtime entry
        const screening = this.parseShowtimeLi($el, title, currentDate, defaultFormat, metadata, filmUrl);
        if (screening) {
          screenings.push(screening);
        }
      }
    });

    return screenings;
  }

  private parseShowtimeLi(
    $li: CheerioSelection,
    filmTitle: string,
    date: Date,
    defaultFormat?: string,
    metadata?: FilmMetadata,
    filmUrl?: string
  ): RawScreening | null {
    // Get the booking link (could be film_book_button or soldfilm_book_button)
    const $bookLink = $li.find("a.film_book_button, a.soldfilm_book_button").first();

    // Check if sold out (has class soldfilm_book_button)
    const isSoldOut = $bookLink.hasClass("soldfilm_book_button");

    // Sold-out anchors have no href (seen 2026-11-29); keep the screening and
    // link to the film page. Anything else without a booking URL is skipped.
    let bookingUrl = $bookLink.attr("href") || (isSoldOut ? filmUrl : undefined);
    if (!bookingUrl) {
      return null;
    }

    // Ensure booking URL is absolute
    if (!bookingUrl.startsWith("http")) {
      bookingUrl = `${this.config.baseUrl}${bookingUrl.startsWith("/") ? "" : "/"}${bookingUrl}`;
    }

    // Get time from span.time inside the link
    const timeText = $bookLink.find("span.time").text().trim();
    const time = parseScreeningTime(timeText);

    if (!time) {
      return null;
    }

    const datetime = combineDateAndTime(date, time);

    // Check li classes for format
    const liClasses = $li.attr("class") || "";
    let format = defaultFormat;
    if (liClasses.includes("35mm")) format = "35mm";
    else if (liClasses.includes("70mm")) format = "70mm";

    // Check for event type
    let eventType: string | undefined;
    if (liClasses.includes("sing-along")) eventType = "singalong";
    else if (liClasses.includes("q-and-a")) eventType = "q_and_a";

    return {
      filmTitle,
      datetime,
      bookingUrl,
      format,
      eventType,
      // Jacro performance ID from the booking URL — stable across re-scrapes.
      // Kept un-prefixed to match the scheme of every existing PCC row (a
      // prefix change would strand them all as phantoms). Falls back to a
      // deterministic composite so sourceId is never undefined (plan 009).
      sourceId:
        bookingUrl.match(/booknow\/(\d+)/)?.[1] ??
        `prince-charles-${slugify(filmTitle)}-${datetime.toISOString()}`,
      // Pass extracted metadata for better TMDB matching
      year: metadata?.year,
      director: metadata?.director,
      runtime: metadata?.runtime,
      // Availability status from CSS class
      availabilityStatus: isSoldOut ? "sold_out" : "available",
      ...FestivalDetector.detect("prince-charles", filmTitle, datetime, bookingUrl),
    };
  }
}

/** Create and return a new Prince Charles Cinema scraper instance. */
export function createPrinceCharlesScraper(): PrinceCharlesScraper {
  return new PrinceCharlesScraper();
}

/**
 * PCC sold-out showtimes (markup seen live on 2026-11-29): the anchor carries
 * class `soldfilm_book_button` and NO href. Those screenings used to be
 * dropped; they must be kept, marked sold out, and linked to the film page.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {}, withDbTimeout: async (p: unknown) => p }));
vi.mock("@/scrapers/festivals/festival-detector", () => ({
  FestivalDetector: { preload: async () => {}, detect: () => ({}) },
}));

import { createPrinceCharlesScraper } from "./prince-charles";

const FILM_URL = "https://princecharlescinema.com/film/2690/singalonga-rocky-horror-picture-show";
const HTML = `<html><body>
<div class="jacro-event movie-tabs">
  <div class="jacrofilm-list-content">
    <a class="liveeventtitle" href="${FILM_URL}" target="">Sing-A-Long-A Rocky Horror Picture Show</a>
  </div>
  <ul class="performance-list-items">
    <div class="heading">Thursday 3rd December</div>
    <li class="sing-along">
      <a class="soldfilm_book_button">
        <span class="hover">Sold Out</span>
        <span class="time">8:30 pm</span>
      </a>
    </li>
    <li class="sing-along">
      <a class="film_book_button" href="https://princecharlescinema.com/booknow/123456">
        <span class="time">11:45 pm</span>
      </a>
    </li>
    <li><a class="film_book_button"><span class="time">6:00 pm</span></a></li>
  </ul>
</div>
</body></html>`;

const originalFetch = globalThis.fetch;

describe("PCC sold-out showtimes without a booking href", () => {
  let screenings: Awaited<ReturnType<ReturnType<typeof createPrinceCharlesScraper>["scrape"]>>;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-29T12:00:00Z"));
    globalThis.fetch = vi.fn(async () =>
      new Response(HTML, { status: 200, headers: { "content-type": "text/html" } }),
    ) as unknown as typeof fetch;
    screenings = await createPrinceCharlesScraper().scrape();
  }, 30_000);

  afterAll(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  it("keeps the sold-out screening, marked sold out and linked to the film page", () => {
    const soldOut = screenings.find((s) => s.datetime.toISOString() === "2026-12-03T20:30:00.000Z");
    expect(soldOut).toBeDefined();
    expect(soldOut!.availabilityStatus).toBe("sold_out");
    expect(soldOut!.bookingUrl).toBe(FILM_URL);
    expect(soldOut!.sourceId).toMatch(/^prince-charles-/);
  });

  it("still uses the Jacro booking id for bookable screenings", () => {
    const bookable = screenings.find((s) => s.datetime.toISOString() === "2026-12-03T23:45:00.000Z");
    expect(bookable?.sourceId).toBe("123456");
    expect(bookable?.availabilityStatus).toBe("available");
  });

  it("still skips a non-sold-out anchor with no href", () => {
    expect(screenings.some((s) => s.datetime.toISOString() === "2026-12-03T18:00:00.000Z")).toBe(false);
  });
});

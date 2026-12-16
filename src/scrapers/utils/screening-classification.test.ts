import { describe, expect, it, vi } from "vitest";

import { checkForDuplicate, classifyScreening } from "./screening-classification";

describe("classifyScreening: scraper-supplied event type", () => {
  it("marks a scraper's relaxed event type as a relaxed screening", async () => {
    // A scraper that names the event type skips title classification, which
    // is the only other place isRelaxedScreening is set (David Lean moves
    // "(Relaxed Screening)" out of the title into eventType).
    const metadata = await classifyScreening({
      filmTitle: "SCHOOL OF ROCK",
      datetime: new Date("2026-10-24T10:00:00Z"),
      bookingUrl: "https://example.com/book",
      eventType: "relaxed",
      eventDescription: "Relaxed Screening",
    });

    expect(metadata.eventType).toBe("relaxed");
    expect(metadata.isRelaxedScreening).toBe(true);
  });

  it("leaves other scraper-supplied event types unflagged", async () => {
    const metadata = await classifyScreening({
      filmTitle: "SCHOOL OF ROCK",
      datetime: new Date("2026-10-24T10:00:00Z"),
      bookingUrl: "https://example.com/book",
      eventType: "q_and_a",
    });

    expect(metadata.isRelaxedScreening).toBe(false);
  });
});

describe("classifyScreening: preview and festival labels from 24 Oct 2026", () => {
  it("keeps a BFI preview label when the scraper already set the event type", async () => {
    const metadata = await classifyScreening({
      filmTitle: "BFI IMAX exclusive preview: Godzilla Minus Zero",
      datetime: new Date("2026-11-02T20:30:00Z"),
      bookingUrl: "https://whatson.bfi.org.uk/imax/Online/example",
      eventType: "preview",
    });

    expect(metadata.eventType).toBe("preview");
    expect(metadata.eventDescription).toBe("BFI IMAX exclusive preview");
  });

  it("keeps Special preview as the note and does not invent a director", async () => {
    const metadata = await classifyScreening({
      filmTitle: "Special preview: La Bola Negra",
      datetime: new Date("2026-11-04T20:30:00Z"),
      bookingUrl: "https://whatson.bfi.org.uk/imax/Online/example",
      eventType: "preview",
    });

    expect(metadata.eventDescription).toBe("Special preview");
  });

  it("keeps the festival name as the note on Traces", async () => {
    const metadata = await classifyScreening({
      filmTitle: "Women and the World Festival: Traces",
      datetime: new Date("2026-11-07T18:00:00Z"),
      bookingUrl: "https://dochouse.org/event/women-and-the-world-festival-traces/",
    });

    expect(metadata.eventDescription).toBe("Women and the World Festival");
  });

  it("does not replace a note the scraper already supplied", async () => {
    const metadata = await classifyScreening({
      filmTitle: "Special preview: La Bola Negra",
      datetime: new Date("2026-11-04T20:30:00Z"),
      bookingUrl: "https://whatson.bfi.org.uk/imax/Online/example",
      eventType: "preview",
      eventDescription: "Sold out preview",
    });

    expect(metadata.eventDescription).toBe("Sold out preview");
  });
});

describe("classifyScreening: Trans Awareness programme strand", () => {
  it("keeps Castle's strand as the note and leaves the film title to the cleaner", async () => {
    const metadata = await classifyScreening({
      filmTitle: "Ponyboi - Trans Awareness programme 2026",
      datetime: new Date("2026-11-08T11:00:00Z"),
      bookingUrl: "https://thecastlecinema.com/bookings/17938/",
    });

    expect(metadata.eventDescription).toBe("Trans Awareness programme 2026");
  });

  it("does not replace a note the scraper already supplied", async () => {
    const metadata = await classifyScreening({
      filmTitle: "Ponyboi - Trans Awareness programme 2026",
      datetime: new Date("2026-11-08T11:00:00Z"),
      bookingUrl: "https://thecastlecinema.com/bookings/17938/",
      eventDescription: "Sold out",
    });

    expect(metadata.eventDescription).toBe("Sold out");
  });
});

describe("classifyScreening: accessibility in the title", () => {
  const disclosure =
    "Disclosure Day (with subtitles for the D/deaf and those experiencing hearing loss)";

  it("flags subtitles when the title is the only signal", async () => {
    const metadata = await classifyScreening({
      filmTitle: disclosure,
      datetime: new Date("2026-10-26T16:15:00Z"),
      bookingUrl: "https://whatson.bfi.org.uk/imax/example",
    });

    expect(metadata.hasSubtitles).toBe(true);
  });

  it("keeps a scraper-supplied format and still flags subtitles", async () => {
    const metadata = await classifyScreening({
      filmTitle: disclosure,
      datetime: new Date("2026-10-26T16:15:00Z"),
      bookingUrl: "https://whatson.bfi.org.uk/imax/example",
      format: "imax",
    });

    expect(metadata.format).toBe("imax");
    expect(metadata.hasSubtitles).toBe(true);
  });
});

const query = vi.hoisted(() => vi.fn());
vi.mock("@/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => {
    const rows = query();
    return Object.assign(rows, { limit: () => rows });
  } }) }) },
}));

describe("Close-Up calendar to ticket handoff", () => {
  const search = { id: "calendar", filmId: "old-film", sourceId: "close-up-search-day-title" };
  const ticket = { id: "ticket", filmId: "film", sourceId: "close-up-60244-2026-12-19T16:00:00.000Z" };
  const match = (rows: unknown[], page?: string) => {
    query.mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
    return checkForDuplicate("film", "close-up-cinema", new Date("2026-12-19T16:30Z"),
      s => s, "close-up-60244-2026-12-19T16:30:00.000Z", search.sourceId, page);
  };

  it("promotes a calendar row when a ticket ID and corrected film arrive together", async () => {
    expect(await match([search])).toMatchObject({ duplicate: search, promoteSourceId: true });
  });

  it("compares the programme page despite a changed time, trailing slash and query string", async () => {
    const old = { ...search, sourceId: "close-up-search-earlier", bookingUrl: "https://www.closeupfilmcentre.com/film_programmes/show/?x=1" };
    expect((await match([old], "/film_programmes/show")).duplicate).toEqual(old);
  });

  it("prefers an exact calendar key over another screening on that programme page", async () => {
    const bookingUrl = "https://www.closeupfilmcentre.com/film_programmes/show";
    const sibling = { ...search, id: "other", sourceId: "close-up-search-other", bookingUrl };
    const exact = { ...search, bookingUrl };
    expect(await match([sibling, exact], bookingUrl)).toMatchObject({ duplicate: exact, promoteSourceId: true });
  });

  it("recognises a retimed ticket while ignoring unrelated rows", async () => {
    const other = { ...ticket, sourceId: "close-up-602441-2026-12-19T16:00:00.000Z" };
    expect(await match([ticket, other])).toMatchObject({ duplicate: ticket, promoteSourceId: true });
  });

  it("flags a retimed ticket when the calendar title also changed", async () => {
    const bookingUrl = "https://www.closeupfilmcentre.com/film_programmes/show";
    const retitled = { ...search, sourceId: "close-up-search-day-new-title", bookingUrl };
    await expect(match([ticket, retitled], bookingUrl)).rejects.toThrow("Conflicting Close-Up");
  });

  it("ignores a different calendar row when the incoming page is shared", async () => {
    const sibling = { ...search, sourceId: "close-up-search-day-other", bookingUrl: "/film_programmes/show" };
    // The scraper omits calendarUrl for a programme with multiple incoming shows.
    expect(await match([ticket, sibling])).toMatchObject({ duplicate: ticket, promoteSourceId: true });
  });

  it("surfaces a collision between an old ticket and a new calendar row for review", async () => {
    await expect(match([search, ticket])).rejects.toThrow("Conflicting Close-Up");
  });
});

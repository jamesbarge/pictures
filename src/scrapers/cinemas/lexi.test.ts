import { afterEach, expect, it, vi } from "vitest";
import { createLexiScraper } from "./lexi";

afterEach(() => vi.unstubAllGlobals());

it("keeps sold-out Lexi performances with the film link but excludes other closed sales", async () => {
  const performance = { StartDate: "2099-04-04", StartTime: "1900", IsOpenForSale: false };
  const event = { ID: 10, Title: "Tenet", TypeDescription: "Film", URL: "WhatsOn?f=10", Performances: [
    { ...performance, ID: 12, IsSoldOut: "Y" },
    { ...performance, ID: 15, IsSoldOut: "Y", URL: "https:// host" },
    { ...performance, ID: 13, IsSoldOut: "N" },
    { ...performance, ID: 14, IsOpenForSale: true, IsSoldOut: "N", URL: "Book?14" },
  ] };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(`var Events = ${JSON.stringify({ Events: [event] })};`)));
  const rows = await createLexiScraper().scrape();
  expect(rows).toMatchObject([
    { sourceId: "lexi-10-12", availabilityStatus: "sold_out", bookingUrl: "https://thelexicinema.co.uk/TheLexiCinema.dll/WhatsOn?f=10" },
    { sourceId: "lexi-10-15", availabilityStatus: "sold_out", bookingUrl: "https://thelexicinema.co.uk/TheLexiCinema.dll/WhatsOn?f=10" },
    { sourceId: "lexi-10-14", availabilityStatus: "available", bookingUrl: "https://thelexicinema.co.uk/TheLexiCinema.dll/Book?14" },
  ]);
});

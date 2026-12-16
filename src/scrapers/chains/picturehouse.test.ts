import { expect, it } from "vitest";
import { createPicturehouseScraper, PICTUREHOUSE_VENUES } from "./picturehouse";

it("requires an explicit numeric Picturehouse sales flag", () => {
  const scraper = createPicturehouseScraper();
  const show_times = [1, 0, null, undefined, 2, "0"].map((SoldoutStatus, i) => ({
    Showtime: `2030-06-20T1${i}:30:00`, SessionId: String(i), SoldoutStatus,
  }));
  const data = { response: "success", movies: [{ Title: "Tenet", ScheduledFilmId: "one", show_times }] };
  const rows = scraper["parseShowtimes"](data as never, PICTUREHOUSE_VENUES[0]);
  expect(rows.map(r => r.availabilityStatus)).toEqual([
    "sold_out", "available", undefined, undefined, undefined, undefined,
  ]);
});

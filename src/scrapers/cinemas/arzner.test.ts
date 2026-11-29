import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// parseSavoyEvents preloads the festival cache (DB hit); stub it so these
// tests need no database.
vi.mock("../festivals/festival-detector", () => ({
  FestivalDetector: {
    preload: vi.fn(async () => {}),
    detect: () => ({}),
  },
}));

import { ArznerScraper } from "./arzner";
import type { RawScreening } from "../types";

/**
 * The Arzner reads the Savoy `var Events` blob on /TheArzner.dll/Home.
 * Shapes mirror the live page captured 2026-11-29 (strand TypeDescriptions,
 * relative booking URLs, one film with two showings on one day).
 */

// 2026-11-29 12:00 GMT.
const NOW = new Date("2026-11-29T12:00:00.000Z");

function page(events: object[]): string {
  return `<html><head><script>var Events = ${JSON.stringify({ Events: events })};</script></head><body></body></html>`;
}

function event(id: number, title: string, typeDescription: string, performances: object[]) {
  return {
    ID: id,
    Title: title,
    Year: "",
    Director: "",
    RunningTime: 100,
    TypeDescription: typeDescription,
    URL: `https://thearzner.com/TheArzner.dll/WhatsOn?f=${id}`,
    Performances: performances,
  };
}

function perf(id: number, startDate: string, startTime: string) {
  return {
    ID: id,
    StartDate: startDate,
    StartTime: startTime,
    AuditoriumName: "Screening Room",
    URL: `Booking?Booking=TSelectItems.waSelectItemsPrompt.TcsWebMenuItem_0.TcsWebTab_0.TcsPerformance_${id}.TcsSection_963`,
  };
}

async function parse(events: object[]): Promise<RawScreening[]> {
  const scraper = new ArznerScraper() as unknown as {
    parsePages: (pages: string[]) => Promise<RawScreening[]>;
  };
  return scraper.parsePages([page(events)]);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ArznerScraper: 10 Dec 2026 as listed on thearzner.com", () => {
  it("emits all five showings, including the two L-CUT missed", async () => {
    const screenings = await parse([
      event(400001, "La Bola Negra", "New Release", [perf(416787, "2026-12-10", "1230"), perf(445483, "2026-12-10", "2115")]),
      event(400002, "Gondola", "New Release", [perf(412510, "2026-12-10", "1730")]),
      event(369498, "Lights, Camera, Coffee: Big Girls Don&#39;t Cry", "New Release", [perf(416786, "2026-12-10", "1530")]),
      event(400003, "Super-Homo: Catwoman + Intro from Paris Baby", "Super-Homo", [perf(412269, "2026-12-10", "1915")]),
    ]);

    expect(screenings.map((s) => [s.datetime.toISOString(), s.filmTitle])).toEqual([
      ["2026-12-10T12:30:00.000Z", "La Bola Negra"],
      ["2026-12-10T21:15:00.000Z", "La Bola Negra"],
      ["2026-12-10T17:30:00.000Z", "Gondola"],
      ["2026-12-10T15:30:00.000Z", "Lights, Camera, Coffee: Big Girls Don't Cry"],
      ["2026-12-10T19:15:00.000Z", "Super-Homo: Catwoman + Intro from Paris Baby"],
    ]);
    expect(screenings.every((s) => s.timeSource === "local-24h")).toBe(true);
  });

  it("uses event + performance ids as the sourceId and resolves relative booking links", async () => {
    const [s] = await parse([event(400002, "Gondola", "New Release", [perf(412510, "2026-12-10", "1730")])]);

    expect(s.sourceId).toBe("the-arzner-400002-412510");
    expect(s.bookingUrl).toBe(
      "https://thearzner.com/TheArzner.dll/Booking?Booking=TSelectItems.waSelectItemsPrompt.TcsWebMenuItem_0.TcsWebTab_0.TcsPerformance_412510.TcsSection_963",
    );
    expect(s.screen).toBe("Screening Room");
  });

  it("skips performances that have already started", async () => {
    const screenings = await parse([
      event(369498, "Big Girls Don't Cry", "New Release", [perf(401227, "2026-11-29", "1115"), perf(401228, "2026-11-29", "1800")]),
    ]);

    expect(screenings.map((s) => s.datetime.toISOString())).toEqual(["2026-11-29T18:00:00.000Z"]);
  });

  it("throws when the Events blob is missing instead of reporting an empty programme", async () => {
    const scraper = new ArznerScraper() as unknown as { parsePages: (pages: string[]) => Promise<RawScreening[]> };
    await expect(scraper.parsePages(["<html><body>maintenance</body></html>"])).rejects.toThrow();
  });
});

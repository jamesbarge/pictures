/** Release-year plumbing between processScreenings and the film cache; DB and TMDB mocked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  inserted: vi.fn(),
  updated: vi.fn(),
  duplicate: vi.fn(),
  cache: vi.fn(),
  lookup: vi.fn(),
  tmdb: vi.fn(),
  poster: vi.fn(),
  fuzzy: vi.fn(),
  unmatched: vi.fn(async () => "unmatched"),
}));

vi.mock("@/db", () => ({
  db: {
    execute: async () => [{ count: 0 }],
    insert: () => ({ values: (values: unknown) => ({
      onConflictDoUpdate: async () => { mocks.inserted(values); },
    }) }),
    update: () => ({ set: (value: unknown) => ({ where: async () => { mocks.updated(value); } }) }),
  },
  // A real ceiling, so the year-conflict path's own 8s timeout can fire.
  withDbTimeout: <T,>(p: Promise<T>, ms: number) =>
    Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]),
}));
vi.mock("./runner-factory", () => ({ isConnectionError: () => false }));
vi.mock("@/lib/scrape-progress", () => ({
  stampProgress: async () => {},
  runPhase: async (_id: string, _phase: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("./utils/scrape-diff", () => ({
  generateScrapeDiff: async () => undefined,
  printDiffReport: vi.fn(),
  shouldBlockScrape: () => false,
}));
vi.mock("@/lib/title-extraction", () => ({
  batchExtractTitles: async () => new Map(),
  extractFilmTitleCached: async (title: string) => ({ filmTitle: title, confidence: "high" }),
}));
vi.mock("./utils/screening-classification", () => ({
  classifyScreening: async () => ({}),
  checkForDuplicate: mocks.duplicate,
}));
vi.mock("./seasons/season-linker", () => ({ linkFilmToMatchingSeasons: async () => 0 }));
vi.mock("./utils/film-matching", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./utils/film-matching")>()),
  initFilmCache: mocks.cache,
  lookupFilmInCache: mocks.lookup,
  logCacheStats: () => {},
  matchAndCreateFromTMDB: mocks.tmdb,
  createFilmWithoutTMDB: mocks.unmatched,
  tryUpdatePoster: mocks.poster,
  findFilmBySimilarity: mocks.fuzzy,
}));

import { processScreenings } from "./pipeline";
import { ScreeningIdentityConflict } from "./types";

const at = (iso: string, sourceId: string, filmTitle: string, year?: number) => ({
  filmTitle,
  datetime: new Date(iso),
  bookingUrl: `https://example.com/${sourceId}`,
  sourceId,
  year,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-16T12:00:00Z"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.updated.mockClear();
  mocks.cache.mockReset().mockResolvedValue({ byTitle: new Map(), namesakes: new Map() });
  mocks.duplicate.mockReset().mockResolvedValue({ duplicate: null, shouldSkip: false });
  mocks.inserted.mockClear();
  mocks.unmatched.mockClear();
  mocks.fuzzy.mockClear();
  mocks.poster.mockClear();
  mocks.lookup.mockReset().mockReturnValue({ id: "cached", year: 2025, posterUrl: "p.jpg" });
  mocks.tmdb.mockReset().mockResolvedValue(null);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("release years reach the film cache", () => {
  it("looks up two same-title films at one venue under their own years", async () => {
    await processScreenings("riverside-studios", [
      at("2026-10-30T20:30:00Z", "hammer", "Dracula", 1958),
      at("2026-10-31T18:00:00Z", "jude", "Dracula", 2025),
    ]);

    expect(mocks.lookup.mock.calls.map((call) => call[2]).sort()).toEqual([1958, 2025]);
  });

  it("keeps a re-release year out of the cache lookup", async () => {
    await processScreenings("prince-charles", [at("2026-10-30T20:30:00Z", "akira", "Akira (2025 Re-release)")]);

    expect(mocks.lookup.mock.calls[0][2]).toBeUndefined();
    expect(mocks.tmdb).not.toHaveBeenCalled();
  });

  it("keeps a dated listing without borrowing the conflicting film or its artwork", async () => {
    await processScreenings("riverside-studios", [at("2026-10-30T20:30:00Z", "hammer", "Dracula", 1958)]);

    expect(mocks.tmdb).toHaveBeenCalledTimes(1);
    expect(mocks.tmdb.mock.calls[0][2]).toBe(1958);
    expect(mocks.tmdb.mock.calls[0][8]).toBe(true);
    expect(mocks.unmatched).toHaveBeenCalledWith(expect.anything(), "Dracula", 1958, undefined, undefined, true);
    expect(mocks.inserted).toHaveBeenCalledWith(expect.objectContaining({ filmId: "unmatched" }));
  });

  it("checks the release year on a cold cache without accepting a fuzzy namesake", async () => {
    mocks.lookup.mockReturnValue(null);
    await processScreenings("prince-charles", [at("2026-10-30T20:30:00Z", "tenet", "Tenet", 2020)]);
    expect(mocks.fuzzy).not.toHaveBeenCalled();
    expect(mocks.tmdb.mock.calls[0][8]).toBe(true);
    expect(mocks.unmatched).toHaveBeenCalledWith(expect.anything(), "Tenet", 2020, undefined, undefined, true);
  });

  it("does not fill an unresolved namesake with an inferred poster on replay", async () => {
    mocks.lookup.mockReturnValue({ id: "hammer", year: 1958, tmdbId: null });
    await processScreenings("riverside-studios", [at("2026-10-30T20:30:00Z", "hammer", "Dracula", 1958)]);
    expect(mocks.poster).not.toHaveBeenCalled();
  });

  it("retains the artwork guard when the release credit disappears", async () => {
    mocks.lookup.mockReturnValue({ id: "hammer", year: 1958, tmdbId: null });
    await processScreenings("riverside-studios", [at("2026-10-30T20:30:00Z", "hammer", "Dracula")]);
    expect(mocks.poster).not.toHaveBeenCalled();
  });

  it("accepts only the venue poster for a dated, unresolved film", async () => {
    mocks.lookup.mockReturnValue({ id: "hammer", year: 1958, tmdbId: null });
    await processScreenings("riverside-studios", [{
      ...at("2026-10-30T20:30:00Z", "hammer", "Dracula", 1958),
      posterUrl: "https://example.com/hammer.jpg",
    }]);
    expect(mocks.poster.mock.calls[0].slice(5)).toEqual(["https://example.com/hammer.jpg", true]);
  });

  it.each([
    [undefined, "hammer", "Dracula", "same"],
    [undefined, "hammer", "Original Title", "same"],
    [undefined, "hammer", "Dracula (2026 Re-release)", "same"],
    [undefined, "hammer", "Dracula", "close-up-search-day-title"],
    [2025, "jude", "Dracula", "same"],
  ] as const)(
    "keeps a dated namesake on the same source unless a new release year is supplied (%s)",
    async (year, expected, title, prior) => {
      const jude = { id: "jude", title: "Dracula", year: 2025, posterUrl: "p.jpg" };
      const hammer = { id: "hammer", year: 1958 };
      mocks.cache.mockResolvedValue({
        byTitle: new Map([["dracula", jude], ["original title", jude]]), namesakes: new Map([["dracula", [hammer, jude]]]),
      });
      mocks.lookup.mockReturnValue(jude);
      mocks.duplicate.mockResolvedValue({
        duplicate: { id: "show", sourceId: prior, filmId: "hammer" }, shouldSkip: false,
      });
      const transition = prior.startsWith("close-up-");
      await processScreenings(transition ? "close-up-cinema" : "riverside-studios", [{
        ...at("2026-10-30T20:30:00Z", "same", title, year), previousSourceId: transition ? prior : undefined,
      }]);
      expect(mocks.updated).toHaveBeenCalledWith(expect.objectContaining({ filmId: expected }));
    }
  );

  it("counts a handoff conflict once and still writes the next date for that film", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.duplicate.mockRejectedValueOnce(new ScreeningIdentityConflict("two possible rows"));
    const result = await processScreenings("close-up-cinema", [
      at("2026-10-30T16:30:00Z", "conflict", "Dracula"),
      at("2026-10-31T19:00:00Z", "later", "Dracula"),
    ]);
    expect(result).toMatchObject({ failed: 1, added: 1 });
    expect(mocks.duplicate).toHaveBeenCalledTimes(2);
    expect(mocks.inserted).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "later" }));
  });

  it("rechecks an undated link against the venue credits", async () => {
    mocks.lookup.mockReturnValue({ id: "wrong", year: null, tmdbId: 951045 });
    mocks.tmdb.mockResolvedValue("pasolini");
    await processScreenings("close-up-cinema", [{
      ...at("2026-10-30T20:30:00Z", "p", "The Gospel According to Matthew", 1964),
      director: "Pier Paolo Pasolini", runtime: 138,
    }]);
    expect(mocks.tmdb.mock.calls[0].slice(2, 6)).toEqual([1964, "Pier Paolo Pasolini", undefined, 138]);
    expect(mocks.inserted).toHaveBeenCalledWith(expect.objectContaining({ filmId: "pasolini" }));
  });

  it("uses TMDB's film when it agrees with the year", async () => {
    mocks.tmdb.mockResolvedValue("hammer-1958");
    await processScreenings("riverside-studios", [at("2026-10-30T20:30:00Z", "hammer", "Dracula", 1958)]);

    expect(mocks.inserted).toHaveBeenCalledWith(expect.objectContaining({ filmId: "hammer-1958" }));
  });

  it("reports a lost write rather than attaching a namesake on timeout", async () => {
    mocks.tmdb.mockReturnValue(new Promise(() => {}));
    const run = processScreenings("riverside-studios", [at("2026-10-30T20:30:00Z", "hammer", "Dracula", 1958)]);
    await vi.advanceTimersByTimeAsync(8_001);
    expect((await run).failed).toBe(1);
    expect(mocks.inserted).not.toHaveBeenCalled();
    expect(mocks.unmatched).not.toHaveBeenCalled();
  });
});

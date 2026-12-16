import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db, withDbTimeout } from "@/db";
import { runScrapeAll } from "@/lib/jobs/scrape-all";
import { runLcutGapfill } from "../../scripts/lcut-gapfill";
import { assessCoverage, latestSlot, refreshProgramme } from "./refresh-programme";

vi.mock("@/db", () => ({ db: { execute: vi.fn() }, isDatabaseAvailable: true, withDbTimeout: vi.fn((p) => p) }));
vi.mock("@/lib/jobs/scrape-all", () => ({ runScrapeAll: vi.fn() }));
vi.mock("@/config/cinema-registry", () => ({ getActiveCinemaIds: () => ["rio", "deptford"] }));
vi.mock("@/scrapers/registry", () => ({ getScrapedCinemaIds: () => new Set(["rio"]) }));
vi.mock("../../scripts/lcut-gapfill", () => ({
  classifyLcutTargets: () => ({ sourceOnly: new Set(["deptford", "inactive"]) }),
  runLcutGapfill: vi.fn(),
}));

const row = { id: "rio", status: "success", found: 40, upcoming: true, refreshed: true };
const rows = [row, { ...row, id: "deptford" }];
const feedReport = {
  days: 35, listingCount: 1, executed: true, unmapped: [], totalMissing: 0,
  totalInserted: 0, totalFailed: 0, totalPostWriteFailures: 0,
  venues: [{ venue: "deptford", total: 1, covered: 1, missing: 0, missingRows: [],
    inserted: 0, failed: 0, postWriteFailures: 0, blocked: false }],
};
describe("programme publication", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("DATABASE_URL", "postgres://postgres.example@uk.pooler.supabase.com/test");
    vi.stubEnv("EXPECTED_PROJECT_SHA256", createHash("sha256").update("example").digest("hex"));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ images: {} })));
    vi.stubEnv("TMDB_API_KEY", "test");
    vi.mocked(db.execute).mockResolvedValue(rows as never);
    vi.mocked(runScrapeAll).mockResolvedValue({ totalFailed: 0, totalSucceeded: 1 } as Awaited<ReturnType<typeof runScrapeAll>>);
    vi.mocked(runLcutGapfill).mockResolvedValue(feedReport);
    return () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); };
  });

  it("cannot count a previous cycle when the evening or morning job never starts", () => {
    for (const [check, start] of [["20:43", "17:27"], ["08:43", "05:27"]]) {
      expect(latestSlot(new Date(`2026-12-16T${check}:00Z`))).toEqual(new Date(`2026-12-16T${start}:00Z`));
    }
    expect(latestSlot(new Date("2026-12-17T01:00:00Z"))).toEqual(new Date("2026-12-16T17:27:00Z"));
  });

  it("fails closed when TMDB rejects the credentials", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
    await expect(refreshProgramme(true)).rejects.toThrow(/TMDB/);
    expect(runScrapeAll).not.toHaveBeenCalled();
  });

  it("never counts unrelated feed listings as coverage", async () => {
    vi.mocked(runLcutGapfill).mockResolvedValue({ ...feedReport, venues: [] });
    expect(await refreshProgramme(true)).toBe(false);
  });

  it("checks actual publication by default without starting any writer", async () => {
    expect(await refreshProgramme()).toBe(true);
    expect(runScrapeAll).not.toHaveBeenCalled();
    expect(runLcutGapfill).not.toHaveBeenCalled();
  });

  it("bounds the preflight query and stops before collection when it times out", async () => {
    vi.mocked(withDbTimeout).mockRejectedValueOnce(new Error("timeout"));
    await expect(refreshProgramme(true)).rejects.toThrow("timeout");
    expect(withDbTimeout).toHaveBeenCalledWith(expect.anything(), 15_000, "programme publication check");
    expect(runScrapeAll).not.toHaveBeenCalled();
  });

  it("limits writes to collection and active feed-only venues", async () => {
    expect(await refreshProgramme(true)).toBe(true);
    expect(runScrapeAll).toHaveBeenCalledWith({ skipEnrichment: true });
    expect(runLcutGapfill).toHaveBeenCalledWith({ execute: true, executeTargets: new Set(["deptford"]) });
    expect(db.execute).toHaveBeenCalledTimes(2);
  });

  it("refuses a legacy target before any write", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://db.other.supabase.co/test");
    await expect(refreshProgramme(true)).rejects.toThrow(/Supabase/);
    expect(runScrapeAll).not.toHaveBeenCalled();
  });

  it("does not reuse the previous collection as evidence for the new one", async () => {
    vi.mocked(db.execute).mockResolvedValueOnce(rows as never).mockResolvedValueOnce([] as never);
    expect(await refreshProgramme(true)).toBe(false);
    expect(runLcutGapfill).not.toHaveBeenCalled();
  });

  it("fails on a missing branch, lost writes, partial or unexpected zero", () => {
    for (const bad of [{ status: "partial" }, { status: "failed" }, { status: "anomaly" },
      { found: 0 }, { refreshed: false }, { status: null }]) {
      expect(assessCoverage(["rio"], [{ ...row, ...bad }]).ok).toBe(false);
    }
    expect(assessCoverage(["rio", "bfi"], [row]).unhealthy).toEqual(["bfi"]);
  });

  it("distinguishes a quiet programme from an entirely empty collection", () => {
    const quiet = { ...row, id: "arts", found: 0, refreshed: false, upcoming: false };
    expect(assessCoverage(["rio", "arts"], [row, quiet]).ok).toBe(true);
    expect(assessCoverage(["arts"], [quiet]).ok).toBe(false);
  });
});

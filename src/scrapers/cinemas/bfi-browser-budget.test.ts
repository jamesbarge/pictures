/**
 * BFI browser path: step order and time budget (code review 2026-11-29).
 *
 * Browserbase used to run only after all three local attempts, by which point
 * the worst case (~490s) had used most of the 10-minute venue cap, so the PDF
 * fallback could not finish. Now: one local try, then Browserbase, then the
 * rest, and every step is skipped when it cannot finish inside the budget.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const events: string[] = [];
let clock = 0;
let msPerLocalAttempt = 0;

vi.mock("../utils/browser", () => ({
  createPersistentPage: vi.fn(async () => {
    events.push("local");
    clock += msPerLocalAttempt;
    return {
      context: { close: vi.fn(async () => {}) },
      page: { goto: vi.fn(async () => {}), title: vi.fn(async () => "Just a moment..."), waitForTimeout: vi.fn() },
    };
  }),
  createRemoteBrowserPage: vi.fn(async () => {
    events.push("remote");
    return {
      page: { goto: vi.fn(async () => {}), waitForTimeout: vi.fn() },
      close: vi.fn(async () => {}),
    };
  }),
  // Every page stays on the Cloudflare interstitial.
  waitForCloudflare: vi.fn(async () => false),
}));

import { BFI_STEP_ORDER, bfiBrowserBudgetMs, bfiStepFits, createBFIScraper } from "./bfi";

type Internal = { scrapeViaPlaywright: () => Promise<unknown> };

beforeEach(() => {
  events.length = 0;
  clock = 1_000_000;
  msPerLocalAttempt = 0;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  // Backoff sleeps resolve immediately.
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => {
    fn();
    return 0;
  }) as unknown as typeof setTimeout);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("BFI browser budget helpers", () => {
  it("leaves room for the PDF fallback and pipeline inside the 10-minute cap", () => {
    expect(bfiBrowserBudgetMs(600_000)).toBe(360_000);
    expect(bfiBrowserBudgetMs(60_000)).toBe(0);
  });

  it("checks a step's worst case against what is left", () => {
    expect(bfiStepFits(170_000, 185_000, 360_000)).toBe(true);
    expect(bfiStepFits(200_000, 185_000, 360_000)).toBe(false);
  });

  it("tries Browserbase right after the first local attempt", () => {
    expect(BFI_STEP_ORDER).toEqual(["local", "remote", "local", "local"]);
  });
});

describe("BFI scrapeViaPlaywright", () => {
  it("runs local, then Browserbase, then the remaining local attempts when all are blocked", async () => {
    const scraper = createBFIScraper("bfi-southbank") as unknown as Internal;
    await expect(scraper.scrapeViaPlaywright()).rejects.toThrow(/Cloudflare challenge not cleared \(title=/);
    expect(events).toEqual(["local", "remote", "local", "local"]);
  });

  it("skips every step that cannot finish inside the budget, leaving time for the PDF fallback", async () => {
    // A slow first attempt (250s) leaves 110s of the 360s budget: too little
    // for Browserbase (185s worst case) or another local try (155s + backoff).
    msPerLocalAttempt = 250_000;
    const scraper = createBFIScraper("bfi-southbank") as unknown as Internal;
    await expect(scraper.scrapeViaPlaywright()).rejects.toThrow(/Cloudflare challenge not cleared/);
    expect(events).toEqual(["local"]);
  });

  it("shares one budget across runner retries of the same venue run", async () => {
    msPerLocalAttempt = 120_000;
    const scraper = createBFIScraper("bfi-southbank") as unknown as Internal;
    await expect(scraper.scrapeViaPlaywright()).rejects.toThrow(/Cloudflare/);
    const firstRun = events.length;
    // The runner retries straight away: 240s+ of the budget is already spent,
    // so the retry may not start another 155s local attempt.
    await expect(scraper.scrapeViaPlaywright()).rejects.toThrow();
    expect(events.length).toBe(firstRun);
  });
});

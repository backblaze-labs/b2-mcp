import { join } from "path";
import { pathToFileURL } from "url";

const root = join(__dirname, "../..");

type Tier = { tier: string; rule?: string; reading: number; mean: number; sigma: number };

async function load() {
  const detect = (await import(pathToFileURL(join(root, "ops/control-bands/detect.mjs")).href)) as {
    tier: (readings: number[]) => Tier;
    MIN_BASELINE: number;
  };
  const readings = (await import(
    pathToFileURL(join(root, "ops/control-bands/readings.mjs")).href
  )) as {
    dailyFailureRates: (
      runs: Array<{ created_at: string; conclusion: string | null }>,
      now?: Date,
    ) => number[];
  };
  return { ...detect, ...readings };
}

// A noisy but stable baseline: mean 0.1, sample stdev well above MIN_SIGMA.
const baseline = [0, 0.2, 0, 0.2, 0, 0.2, 0, 0.2, 0, 0.2, 0, 0.2, 0, 0.2, 0, 0.2];

describe("control-band detector", () => {
  it("reports no breach for a reading at the mean", async () => {
    const { tier } = await load();
    expect(tier([...baseline, 0.1]).tier).toBe("none");
  });

  it.each([
    [0.25, "1sigma", "reading above 1 sigma"],
    [0.35, "2sigma", "reading above 2 sigma"],
    [0.5, "3sigma", "reading above 3 sigma"],
  ])("classifies %s as %s", async (reading, expected, rule) => {
    const { tier } = await load();
    expect(tier([...baseline, reading])).toMatchObject({ tier: expected, rule });
  });

  it("flags slow drift that never crosses 2 sigma", async () => {
    const { tier } = await load();
    const drift = [...baseline, 0.26, 0.27, 0.26, 0.05, 0.27];
    expect(tier(drift)).toMatchObject({
      tier: "2sigma",
      rule: "drift: 4 of 5 readings above 1 sigma",
    });
  });

  it.each([
    [3, [0.26, 0.27, 0.05, 0.26, 0.05], "none"],
    [4, [0.26, 0.27, 0.26, 0.05, 0.27], "2sigma"],
    [5, [0.26, 0.27, 0.26, 0.27, 0.26], "2sigma"],
  ])("pins the 4-of-5 drift boundary: %i of 5 above 1 sigma", async (_n, tail, expected) => {
    const { tier } = await load();
    expect(tier([...baseline, ...tail]).tier).toBe(expected);
  });

  describe("drift: 8 readings in a row above the mean", () => {
    // Baseline of 3 x 0.4, 6 x 0 and 7 x 0.15 (any order): mean 2.25 / 16 = 0.140625,
    // sample stdev ~0.146, so 1 sigma sits near 0.287. A 0.15 reading is above the mean
    // but inside 1 sigma, so no other rule can fire on it.
    const rise = [0.4, 0.4, 0.4, 0, 0, 0, 0, 0, 0, 0.15, 0.15, 0.15, 0.15, 0.15, 0.15, 0.15];
    // Same multiset with one 0 moved into the tail, so mean and sigma are unchanged.
    const dip = [0.4, 0.4, 0.4, 0, 0, 0, 0, 0, 0.15, 0.15, 0.15, 0, 0.15, 0.15, 0.15, 0.15];
    const edge = [0.4, 0.4, 0.4, 0, 0, 0, 0, 0, 0.15, 0, 0.15, 0.15, 0.15, 0.15, 0.15, 0.15];

    it("flags eight consecutive readings above the mean that stay within 1 sigma", async () => {
      const { tier } = await load();
      // The last 8 readings (7 from the baseline plus the newest) are all 0.15 > 0.1406.
      expect(tier([...rise, 0.15])).toMatchObject({
        tier: "2sigma",
        rule: "drift: 8 readings in a row above the mean",
        mean: 0.1406,
      });
    });

    it("does not flag seven in a row when the eighth-from-last is below the mean", async () => {
      const { tier } = await load();
      // Last 8 are [0, 0.15 x 7]: only seven are above the mean.
      expect(tier([...edge, 0.15]).tier).toBe("none");
    });

    it("does not flag eight above the mean when one reading in between is below it", async () => {
      const { tier } = await load();
      // Last 8 are [0.15, 0.15, 0, 0.15 x 4, 0.15]: the 0 breaks the run.
      expect(tier([...dip, 0.15]).tier).toBe("none");
    });
  });

  it("uses MIN_SIGMA so a flat baseline does not turn a blip into a breach", async () => {
    const { tier, MIN_BASELINE } = await load();
    const flat = Array(MIN_BASELINE).fill(0);
    expect(tier([...flat, 0.04]).tier).toBe("none");
    expect(tier([...flat, 0.2]).tier).toBe("3sigma");
  });

  it("rejects too short a baseline and non-numeric readings", async () => {
    const { tier, MIN_BASELINE } = await load();
    expect(() => tier(Array(MIN_BASELINE).fill(0))).toThrow(/need at least/);
    expect(() => tier([...baseline, Number.NaN])).toThrow(/finite numbers/);
  });
});

describe("daily CI failure rates", () => {
  it("groups by UTC day, oldest first, ignoring cancelled, skipped and running runs", async () => {
    const { dailyFailureRates } = await load();
    const rates = dailyFailureRates(
      [
        { created_at: "2026-10-02T10:00:00Z", conclusion: "failure" },
        { created_at: "2026-10-01T23:59:00Z", conclusion: "success" },
        { created_at: "2026-10-02T11:00:00Z", conclusion: "success" },
        { created_at: "2026-10-02T12:00:00Z", conclusion: "cancelled" },
        { created_at: "2026-10-02T13:00:00Z", conclusion: "skipped" },
        { created_at: "2026-10-02T14:00:00Z", conclusion: null },
        { created_at: "2026-10-03T09:00:00Z", conclusion: "timed_out" },
      ],
      new Date("2026-10-04T06:41:00Z"),
    );
    expect(rates).toEqual([0, 0.5, 1]);
  });

  it("drops the unfinished current UTC day", async () => {
    const { dailyFailureRates } = await load();
    const runs = [
      { created_at: "2026-10-03T12:00:00Z", conclusion: "success" },
      { created_at: "2026-10-04T00:30:00Z", conclusion: "failure" },
    ];
    expect(dailyFailureRates(runs, new Date("2026-10-04T06:41:00Z"))).toEqual([0]);
    expect(dailyFailureRates(runs, new Date("2026-10-05T00:00:00Z"))).toEqual([0, 1]);
  });
});

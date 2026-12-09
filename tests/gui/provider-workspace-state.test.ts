import { describe, expect, test } from "bun:test";
import {
  accountQuotaFromReport,
  formatQuotaSourceLabel,
} from "../../gui/src/provider-workspace/report";

describe("workspace detail derived states (WP090)", () => {
  describe("accountQuotaFromReport (quota-unavailable paths)", () => {
    test("missing, malformed, and signal-free reports are null", () => {
      expect(accountQuotaFromReport(undefined)).toBeNull();
      expect(accountQuotaFromReport({})).toBeNull();
      expect(accountQuotaFromReport({ quota: null })).toBeNull();
      expect(accountQuotaFromReport({ quota: "junk" })).toBeNull();
      expect(accountQuotaFromReport({ quota: [] })).toBeNull();
      // An object with no numeric window at all carries no signal.
      expect(accountQuotaFromReport({ quota: { updatedAt: 5 } })).toBeNull();
      expect(accountQuotaFromReport({ quota: { weeklyPercent: "40" } })).toBeNull();
    });

    test("valid windows survive with numbers narrowed and junk custom rows dropped", () => {
      const quota = accountQuotaFromReport({
        updatedAt: 111,
        quota: {
          weeklyPercent: 40,
          weeklyResetAt: 999,
          monthlyPercent: "not-a-number",
          customWindows: [
            { label: "5h", percent: 10 },
            { label: 42, percent: 10 },
            { label: "broken", percent: "x" },
            "junk",
          ],
        },
      });
      expect(quota).toEqual({
        weeklyPercent: 40,
        weeklyResetAt: 999,
        customWindows: [{ label: "5h", percent: 10 }],
        updatedAt: 111,
      });
    });

    test("quota updatedAt wins over the report timestamp; report fills the gap", () => {
      expect(accountQuotaFromReport({ updatedAt: 1, quota: { monthlyPercent: 5, updatedAt: 2 } })?.updatedAt).toBe(2);
      expect(accountQuotaFromReport({ updatedAt: 1, quota: { monthlyPercent: 5 } })?.updatedAt).toBe(1);
    });
  });

  describe("formatQuotaSourceLabel (missing-usage metadata)", () => {
    test("empty and plain sources pass through; provider:path prettifies", () => {
      expect(formatQuotaSourceLabel(undefined)).toBe("");
      expect(formatQuotaSourceLabel("   ")).toBe("");
      expect(formatQuotaSourceLabel("anthropic")).toBe("anthropic");
      expect(formatQuotaSourceLabel("cursor:period-usage")).toBe("cursor · period usage");
      expect(formatQuotaSourceLabel("anthropic:oauth-usage")).toBe("anthropic · oauth usage");
    });
  });
});

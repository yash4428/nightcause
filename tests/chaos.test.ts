import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkAgainstFlagd,
  dueSwitches,
  durationMs,
  loadSchedule,
  setVariant,
  switches,
} from "../chaos/runner.js";

const flagd = {
  flags: {
    paymentFailure: { defaultVariant: "off", variants: { off: 0, "100%": 1 } },
    imageSlowLoad: { defaultVariant: "off", variants: { off: 0, "5sec": 5000 } },
  },
};

describe("chaos schedule", () => {
  it("the committed schedule parses and has 7 faults with distinct flags", () => {
    const faults = loadSchedule(join(import.meta.dirname, "..", "chaos", "schedule.yaml"));
    expect(faults).toHaveLength(7);
    expect(new Set(faults.map((f) => f.flag)).size).toBe(7);
  });

  it("parses durations", () => {
    expect(durationMs("90s")).toBe(90_000);
    expect(durationMs("25m")).toBe(1_500_000);
    expect(durationMs("2h")).toBe(7_200_000);
    expect(() => durationMs("soon")).toThrow("bad duration");
  });

  it("checks flags and variants against the demo's file", () => {
    expect(
      checkAgainstFlagd(
        [
          { at: "1m", flag: "paymentFailure", variant: "100%", for: "1m" },
          { at: "1m", flag: "nope", variant: "on", for: "1m" },
          { at: "1m", flag: "imageSlowLoad", variant: "9sec", for: "1m" },
        ],
        flagd,
      ),
    ).toEqual([
      "flag nope is not in demo.flagd.json",
      'imageSlowLoad has no variant "9sec" (has: off, 5sec)',
    ]);
  });

  it("orders on/off switches and only returns undone due ones", () => {
    const all = switches(
      [
        { at: "10m", flag: "paymentFailure", variant: "100%", for: "5m" },
        { at: "1m", flag: "imageSlowLoad", variant: "5sec", for: "20m" },
      ],
      0,
    );
    expect(all.map((s) => `${s.flag}:${s.kind}@${s.dueAt / 60_000}`)).toEqual([
      "imageSlowLoad:on@1",
      "paymentFailure:on@10",
      "paymentFailure:off@15",
      "imageSlowLoad:off@21",
    ]);
    expect(dueSwitches(all, { startedAt: 0, done: ["1:on"] }, 16 * 60_000).map((s) => s.key)).toEqual([
      "0:on",
      "0:off",
    ]);
  });

  it("sets a variant atomically and keeps the file valid JSON", () => {
    const file = join(mkdtempSync(join(tmpdir(), "flagd-")), "demo.flagd.json");
    writeFileSync(file, JSON.stringify(flagd));
    expect(setVariant(file, "paymentFailure", "100%")).toBe("off");
    expect(JSON.parse(readFileSync(file, "utf8")).flags.paymentFailure.defaultVariant).toBe("100%");
    expect(() => setVariant(file, "paymentFailure", "50%")).toThrow("no variant");
  });
});

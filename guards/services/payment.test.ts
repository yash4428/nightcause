import { describe, expect, it } from "vitest";
import { alertFires, validateGuard } from "../policy.js";
import { guard } from "./payment.js";

describe("payment guard (inc-102)", () => {
  it("is valid", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("pages on the error rate observed during inc-102", () => {
    const rule = guard.alerts.find((a) => a.name === "payment-errors");
    expect(rule).toBeDefined();
    // Payment's observed incident error rate.
    expect(alertFires(rule!, 0.75)).toBe(true);
    // The propagated checkout rate also clears the same threshold.
    expect(alertFires(rule!, 0.4)).toBe(true);
    // A healthy rate stays quiet.
    expect(alertFires(rule!, 0.05)).toBe(false);
  });
});

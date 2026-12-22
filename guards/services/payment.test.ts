import { describe, expect, it } from "vitest";
import { alertFires, breakerOpen, validateGuard } from "../policy.js";
import { guard } from "./payment.js";

describe("payment guard (inc-101)", () => {
  it("is valid", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("pages on the observed error rate", () => {
    const page = guard.alerts.find((a) => a.name === "payment-charge-errors");
    expect(page).toBeDefined();
    // inc-101: payment error_rate was pinned at 1.0, far above the 0.05 threshold.
    expect(alertFires(page!, 1.0)).toBe(true);
    expect(alertFires(page!, 0.05)).toBe(false);
  });

  it("opens the circuit breaker at the observed failure rate", () => {
    const policy = guard.calls.find((c) => c.target === "payment-gateway");
    expect(policy?.circuitBreaker).toBeDefined();
    expect(breakerOpen(policy!.circuitBreaker!, 1.0)).toBe(true);
    expect(breakerOpen(policy!.circuitBreaker!, 0.4)).toBe(false);
  });
});

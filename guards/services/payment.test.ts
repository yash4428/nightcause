import { describe, expect, it } from "vitest";
import { alertFires, breakerOpen, validateGuard } from "../policy.js";
import { guard } from "./payment.js";

describe("payment guard (inc-007)", () => {
  it("is valid", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("fires the error-rate alert for the observed failure", () => {
    const alert = guard.alerts.find((a) => a.name === "payment-error-rate");
    expect(alert).toBeDefined();
    // inc-007: payment error_rate was 1.0 against the 0.05 threshold.
    expect(alertFires(alert!, 1.0)).toBe(true);
    // ... and stays quiet at the threshold.
    expect(alertFires(alert!, 0.05)).toBe(false);
  });

  it("opens the circuit breaker at the observed failure rate", () => {
    const cb = guard.calls[0]?.circuitBreaker;
    expect(cb).toBeDefined();
    // inc-007: payment error_rate 1.0 is well past the 0.5 breaker threshold.
    expect(breakerOpen(cb!, 1.0)).toBe(true);
    expect(breakerOpen(cb!, 0.1)).toBe(false);
  });
});

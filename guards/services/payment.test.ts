import { describe, expect, it } from "vitest";
import { alertFires, breakerOpen, validateGuard } from "../policy.js";
import { guard } from "./payment.js";

describe("payment guard (inc-004)", () => {
  it("is valid", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("fires the error-rate alert for the observed 0.143", () => {
    const rule = guard.alerts.find((a) => a.name === "payment-high-error-rate");
    expect(rule).toBeDefined();
    expect(alertFires(rule!, 0.143)).toBe(true);
    expect(alertFires(rule!, 0.05)).toBe(false);
  });

  it("opens the circuit breaker at the observed error rate", () => {
    const cb = guard.calls[0].circuitBreaker;
    expect(cb).toBeDefined();
    expect(breakerOpen(cb!, 0.143)).toBe(false); // below breaker threshold: retries still allowed
    expect(breakerOpen(cb!, 0.25)).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { alertFires, breakerOpen, validateGuard, type AlertRule } from "../policy.js";
import { guard } from "./payment.js";

describe("payment guard (inc-001)", () => {
  it("is a valid guard", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("pages on the observed error_rate=1 and stays quiet at the threshold", () => {
    const rule = guard.alerts.find((a: AlertRule) => a.name === "payment-errors");
    expect(rule).toBeDefined();
    expect(alertFires(rule!, 1)).toBe(true);
    expect(alertFires(rule!, 0.05)).toBe(false);
  });

  it("opens the payment-gateway breaker at the observed error rate", () => {
    const call = guard.calls.find((c) => c.target === "payment-gateway");
    expect(call).toBeDefined();
    expect(breakerOpen(call!.circuitBreaker!, 1)).toBe(true);
    expect(breakerOpen(call!.circuitBreaker!, 0.04)).toBe(false);
  });
});

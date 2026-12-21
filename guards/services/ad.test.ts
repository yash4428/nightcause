import { describe, expect, it } from "vitest";
import { alertFires, breakerOpen, validateGuard } from "../policy.js";
import { guard } from "./ad.js";

describe("ad guard (inc-004)", () => {
  it("is valid", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("fires the error-rate alert at the incident's observed 0.122", () => {
    const rule = guard.alerts.find((a) => a.name === "ad-error-rate");
    expect(rule).toBeDefined();
    // Incident values: error_rate 0.122 observed, alert threshold 0.05.
    expect(alertFires(rule!, 0.122)).toBe(true);
    expect(alertFires(rule!, 0.05)).toBe(false);
  });

  it("opens the circuit breaker at the incident's observed error rate", () => {
    const cb = guard.calls[0]?.circuitBreaker;
    expect(cb).toBeDefined();
    expect(breakerOpen(cb!, 0.122)).toBe(true);
  });
});

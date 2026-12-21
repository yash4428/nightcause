import { describe, expect, it } from "vitest";
import { alertFires, breakerOpen, validateGuard, worstCaseMs } from "../policy.js";
import { guard } from "./checkout.js";

const alertByName = (name: string) => {
  const rule = guard.alerts.find((a) => a.name === name);
  if (!rule) throw new Error(`missing alert ${name}`);
  return rule;
};

describe("checkout guard (inc-002)", () => {
  it("is valid", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("fires the error alert on the observed cart-storage failure", () => {
    const rule = alertByName("checkout-cart-storage-errors");
    // The incident: an errored EmptyCart call among a handful of requests.
    expect(alertFires(rule, 1 / 3)).toBe(true);
    expect(alertFires(rule, 0)).toBe(false);
  });

  it("fires the silence alert when checkout stops reporting (silent=3 window)", () => {
    const rule = alertByName("checkout-silent");
    expect(alertFires(rule, 0)).toBe(true);
    expect(alertFires(rule, 1)).toBe(false);
  });

  it("bounds and breaks calls to the failing valkey cart store", () => {
    const call = guard.calls.find((c) => c.target === "valkey");
    if (!call?.circuitBreaker) throw new Error("missing valkey call policy");
    // Every observed call failing, as in inc-002, opens the breaker.
    expect(breakerOpen(call.circuitBreaker, 1)).toBe(true);
    expect(worstCaseMs(call)).toBeLessThanOrEqual(60_000);
  });
});

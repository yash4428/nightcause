import { describe, expect, it } from "vitest";
import { alertFires, breakerOpen, validateGuard, type AlertRule, type CallPolicy } from "../policy.js";
import { guard } from "./checkout.js";

const findAlert = (name: string): AlertRule => {
  const rule = guard.alerts.find((a) => a.name === name);
  if (!rule) throw new Error(`alert ${name} missing`);
  return rule;
};

const findCall = (target: string): CallPolicy => {
  const call = guard.calls.find((c) => c.target === target);
  if (!call) throw new Error(`call policy for ${target} missing`);
  return call;
};

describe("checkout guard (inc-005)", () => {
  it("is valid", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("pages on the observed total failure (error_rate 1 > 0.05)", () => {
    const rule = findAlert("checkout-high-error-rate");
    expect(rule.severity).toBe("page");
    expect(alertFires(rule, 1)).toBe(true);
    expect(alertFires(rule, 0.05)).toBe(false);
  });

  it("opens the payment circuit breaker at the observed error rate", () => {
    const payment = findCall("payment");
    expect(payment.circuitBreaker).toBeDefined();
    expect(breakerOpen(payment.circuitBreaker!, 1)).toBe(true);
    expect(breakerOpen(payment.circuitBreaker!, 0.05)).toBe(false);
  });

  it("bounds calls to payment so an unresolvable dependency fails fast", () => {
    const payment = findCall("payment");
    expect(payment.timeoutMs).toBeLessThanOrEqual(2000);
    expect(payment.retry?.maxAttempts ?? 1).toBeLessThanOrEqual(3);
  });
});

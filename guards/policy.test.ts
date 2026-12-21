import { describe, expect, it } from "vitest";
import { alertFires, breakerOpen, validateGuard, worstCaseMs, type ServiceGuard } from "./policy.js";

const good: ServiceGuard = {
  service: "checkout",
  healthCheck: { path: "/api/checkout", intervalSec: 30, timeoutMs: 2000, failureThreshold: 3 },
  alerts: [
    { name: "checkout-errors", metric: "error_rate", threshold: 0.05, forMinutes: 2, severity: "page" },
  ],
  calls: [
    {
      target: "payment",
      timeoutMs: 1500,
      retry: { maxAttempts: 2, backoffMs: 200, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

describe("validateGuard", () => {
  it("accepts a sensible guard", () => {
    expect(validateGuard(good)).toEqual([]);
  });

  it("names every problem in a bad guard", () => {
    const bad: ServiceGuard = {
      service: "Checkout!",
      healthCheck: { path: "api", intervalSec: 1, timeoutMs: 5000, failureThreshold: 0 },
      alerts: [
        { name: "a", metric: "error_rate", threshold: 2, forMinutes: 0, severity: "page" },
        { name: "a", metric: "p95_ms", threshold: -1, forMinutes: 5, severity: "ticket" },
      ],
      calls: [
        { target: "Checkout!", timeoutMs: 5, retry: { maxAttempts: 9, backoffMs: 1, backoffFactor: 9 } },
        {
          target: "cart",
          timeoutMs: 100,
          circuitBreaker: { failureRateThreshold: 0, windowSec: 0, openForSec: 1 },
        },
      ],
    };
    const errors = validateGuard(bad);
    for (const fragment of [
      "not a demo service id",
      "path must start with /",
      "intervalSec",
      "failureThreshold",
      "duplicate alert name a",
      "error_rate is 0–1",
      "threshold must be positive",
      "forMinutes",
      "cannot guard calls to itself",
      "timeoutMs must be 10–60000",
      "maxAttempts",
      "backoffFactor",
      "failureRateThreshold",
      "circuit breaker times",
    ]) {
      expect(errors.join("\n")).toContain(fragment);
    }
  });

  it("rejects retry policies whose worst case exceeds 60 s", () => {
    const slow: ServiceGuard = {
      ...good,
      calls: [
        {
          target: "payment",
          timeoutMs: 30_000,
          retry: { maxAttempts: 3, backoffMs: 1000, backoffFactor: 1 },
        },
      ],
    };
    expect(validateGuard(slow)).toEqual(["payment: retries can take over 60 s in the worst case"]);
  });
});

describe("helpers", () => {
  it("worst case adds every timeout and growing backoff", () => {
    expect(worstCaseMs(good.calls[0]!)).toBe(1500 + 200 + 1500);
    expect(worstCaseMs({ target: "x", timeoutMs: 100 })).toBe(100);
  });
  it("alerts fire above thresholds, and below for request rate", () => {
    expect(alertFires(good.alerts[0]!, 0.06)).toBe(true);
    expect(alertFires(good.alerts[0]!, 0.05)).toBe(false);
    expect(alertFires({ ...good.alerts[0]!, metric: "request_rate", threshold: 1 }, 0.5)).toBe(true);
  });
  it("breaker opens at its threshold", () => {
    expect(breakerOpen(good.calls[0]!.circuitBreaker!, 0.5)).toBe(true);
    expect(breakerOpen(good.calls[0]!.circuitBreaker!, 0.49)).toBe(false);
  });
});

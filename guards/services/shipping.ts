import type { ServiceGuard } from "../policy.js";

export const guard: ServiceGuard = {
  service: "shipping",
  incidentId: "inc-001",
  healthCheck: { path: "/api/shipping", intervalSec: 30, timeoutMs: 2000, failureThreshold: 3 },
  alerts: [
    // Observed: p95 of 255 ms against a 13 ms threshold. Page well before that.
    { name: "shipping-high-latency", metric: "p95_ms", threshold: 100, forMinutes: 3, severity: "page" },
    { name: "shipping-errors", metric: "error_rate", threshold: 0.05, forMinutes: 2, severity: "ticket" },
  ],
  calls: [
    {
      target: "quoteservice",
      timeoutMs: 2000,
      retry: { maxAttempts: 2, backoffMs: 100, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

import type { ServiceGuard } from "../policy.js";

/**
 * Guard for the shipping service, written for incident inc-003: shipping p95 latency hit 280 ms against a
 * 15 ms threshold, an ~18x breach with no downstream anomalies. The p95 alert below would have paged on the
 * observed value; the health check and call policy bound a repeat.
 */
export const guard: ServiceGuard = {
  service: "shipping",
  incidentId: "inc-003",
  healthCheck: { path: "/api/shipping", intervalSec: 15, timeoutMs: 1000, failureThreshold: 3 },
  alerts: [
    { name: "shipping-high-latency", metric: "p95_ms", threshold: 15, forMinutes: 3, severity: "page" },
    { name: "shipping-errors", metric: "error_rate", threshold: 0.05, forMinutes: 5, severity: "ticket" },
  ],
  calls: [
    {
      target: "quote",
      timeoutMs: 2000,
      retry: { maxAttempts: 2, backoffMs: 200, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

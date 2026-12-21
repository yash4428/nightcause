import type { ServiceGuard } from "../policy.js";

/**
 * Guard for the shipping service, written for incident inc-002: shipping latency hit
 * 307 ms against a 17 ms threshold (~18x), with no downstream errors implicating another
 * service. Shipping calls the quote service; the call policy below contains a slow or
 * failing quote dependency without retry storms.
 */
export const guard: ServiceGuard = {
  service: "shipping",
  incidentId: "inc-002",
  healthCheck: {
    path: "/api/shipping",
    intervalSec: 15,
    timeoutMs: 3000,
    failureThreshold: 3,
  },
  alerts: [
    {
      name: "shipping-latency",
      metric: "p95_ms",
      threshold: 17,
      forMinutes: 5,
      severity: "page",
    },
    {
      name: "shipping-errors",
      metric: "error_rate",
      threshold: 0.05,
      forMinutes: 2,
      severity: "ticket",
    },
  ],
  calls: [
    {
      target: "quote",
      timeoutMs: 2000,
      retry: { maxAttempts: 3, backoffMs: 200, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

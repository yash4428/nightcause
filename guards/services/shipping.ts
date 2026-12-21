import type { ServiceGuard } from "../policy.js";

/**
 * Guard for the shipping service, produced by incident inc-005: shipping's observed latency of 360 ms was over
 * 21x its 17 ms threshold. The latency alert fires well below the observed value, and the call policy bounds how
 * long a caller can wait on shipping's dependency (quote) before timing out and tripping the circuit breaker.
 */
export const guard: ServiceGuard = {
  service: "shipping",
  incidentId: "inc-005",
  healthCheck: { path: "/api/shipping", intervalSec: 30, timeoutMs: 2000, failureThreshold: 3 },
  alerts: [
    { name: "shipping-latency", metric: "p95_ms", threshold: 17, forMinutes: 5, severity: "page" },
  ],
  calls: [
    {
      target: "quote",
      timeoutMs: 5000,
      retry: { maxAttempts: 2, backoffMs: 100, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

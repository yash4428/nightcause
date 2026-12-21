import type { ServiceGuard } from "../policy.js";

/**
 * inc-003: frontend-proxy saturated at 7020 ms p95, ~2.6x its 2703 ms threshold. The
 * alert below fires at the observed threshold breach; the call policy bounds how long
 * the proxy may wait on the frontend and stops retries from amplifying an overload.
 */
export const guard: ServiceGuard = {
  service: "frontend-proxy",
  incidentId: "inc-003",
  healthCheck: { path: "/", intervalSec: 15, timeoutMs: 3000, failureThreshold: 3 },
  alerts: [
    { name: "frontend-proxy-high-p95-latency", metric: "p95_ms", threshold: 2703, forMinutes: 5, severity: "page" },
    { name: "frontend-proxy-error-rate", metric: "error_rate", threshold: 0.05, forMinutes: 5, severity: "ticket" },
  ],
  calls: [
    {
      target: "frontend",
      timeoutMs: 5000,
      retry: { maxAttempts: 2, backoffMs: 250, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

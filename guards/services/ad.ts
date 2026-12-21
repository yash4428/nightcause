import type { ServiceGuard } from "../policy.js";

/**
 * Guard for the ad service, written for incident inc-004: error spans on
 * oteldemo.AdService/GetAds pushed the error rate to 0.122, ~2.4x the 0.05
 * alert threshold. The alert below fires at the incident threshold; the health
 * check and call policies contain a repeat by failing fast and cutting off a
 * dependency that starts erroring.
 */
export const guard: ServiceGuard = {
  service: "ad",
  incidentId: "inc-004",
  healthCheck: {
    path: "/api/ad",
    intervalSec: 15,
    timeoutMs: 1500,
    failureThreshold: 3,
  },
  alerts: [
    {
      name: "ad-error-rate",
      metric: "error_rate",
      threshold: 0.05,
      forMinutes: 5,
      severity: "page",
    },
    {
      name: "ad-latency",
      metric: "p95_ms",
      threshold: 500,
      forMinutes: 10,
      severity: "ticket",
    },
  ],
  calls: [
    {
      target: "cache",
      timeoutMs: 500,
      retry: { maxAttempts: 2, backoffMs: 100, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.05, windowSec: 60, openForSec: 30 },
    },
  ],
};

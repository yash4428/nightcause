import type { ServiceGuard } from "../policy.js";

/**
 * inc-001: payment rejected every charge with "Payment request failed. Invalid token"
 * (error_rate 1 on its own Charge spans, 51 errors), and checkout inherited the failure.
 * These guards page on payment error rate quickly and make checkout fail fast instead of
 * amplifying the outage.
 */
export const guard: ServiceGuard = {
  service: "payment",
  incidentId: "inc-001",
  healthCheck: { path: "/api/payment", intervalSec: 15, timeoutMs: 1500, failureThreshold: 2 },
  alerts: [
    { name: "payment-errors", metric: "error_rate", threshold: 0.05, forMinutes: 2, severity: "page" },
    { name: "payment-latency", metric: "p95_ms", threshold: 800, forMinutes: 5, severity: "ticket" },
  ],
  calls: [
    {
      target: "payment-gateway",
      timeoutMs: 2000,
      retry: { maxAttempts: 2, backoffMs: 250, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

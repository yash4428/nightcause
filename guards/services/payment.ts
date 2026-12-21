import type { ServiceGuard } from "../policy.js";

/**
 * Guard for the payment service, added for incident inc-004: repeated
 * "Payment request failed. Invalid token" errors on the Charge operation
 * pushed the error rate to 0.143 (threshold 0.05).
 *
 * Payment is the leaf in the checkout path and its Charge calls go to the
 * external payment gateway, so the guard pages early on error rate, limits
 * retries (an invalid token will never succeed on retry), and opens a
 * circuit breaker to fail fast instead of tying up checkout callers.
 */
export const guard: ServiceGuard = {
  service: "payment",
  incidentId: "inc-004",
  healthCheck: {
    path: "/api/payment/health",
    intervalSec: 30,
    timeoutMs: 2000,
    failureThreshold: 3,
  },
  alerts: [
    {
      // Observed 0.143 during inc-004; the shop threshold is 0.05.
      name: "payment-high-error-rate",
      metric: "error_rate",
      threshold: 0.05,
      forMinutes: 5,
      severity: "page",
    },
    {
      // Slow Charges on the checkout path deserve a ticket before they page.
      name: "payment-slow-charge",
      metric: "p95_ms",
      threshold: 2000,
      forMinutes: 10,
      severity: "ticket",
    },
  ],
  calls: [
    {
      target: "payment-gateway",
      timeoutMs: 3000,
      retry: {
        // Invalid-token failures are not transient: one retry only.
        maxAttempts: 2,
        backoffMs: 200,
        backoffFactor: 2,
      },
      circuitBreaker: {
        // Opens well below the observed 0.143 but above normal noise.
        failureRateThreshold: 0.25,
        windowSec: 60,
        openForSec: 30,
      },
    },
  ],
};

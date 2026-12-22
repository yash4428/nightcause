import type { ServiceGuard } from "../policy.js";

/**
 * inc-007: payment returned `Payment request failed. Invalid token` on every Charge (error_rate 1.0)
 * and the failure cascaded to checkout. Page on the payment error rate, and guard payment's own calls
 * so a retry storm and an open circuit contain failures instead of amplifying them.
 */
export const guard: ServiceGuard = {
  service: "payment",
  incidentId: "inc-007",
  healthCheck: { path: "/api/payment", intervalSec: 30, timeoutMs: 2000, failureThreshold: 3 },
  alerts: [
    // inc-007 signature: payment error_rate 1.0 against the 0.05 threshold. Page fast; total outage.
    { name: "payment-error-rate", metric: "error_rate", threshold: 0.05, forMinutes: 2, severity: "page" },
    // Companion signal for the inc-007 span errors: charge latency creeping up before it fails outright.
    { name: "payment-charge-latency", metric: "p95_ms", threshold: 1500, forMinutes: 5, severity: "ticket" },
  ],
  calls: [
    {
      // Payment's charge calls go to its payment processor: keep the timeout tight, retry once with
      // backoff, and open the circuit at a 50% failure rate over 60 s so a failing processor does not
      // tie up payment workers and flood checkout with slow errors.
      target: "payment-processor",
      timeoutMs: 1500,
      retry: { maxAttempts: 2, backoffMs: 200, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

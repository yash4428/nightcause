import type { ServiceGuard } from "../policy.js";

/**
 * Guard for the payment service, added for incident inc-102: charge requests
 * failed with "Payment request failed. Invalid token", driving payment's error
 * rate to 0.75 and propagating to checkout (0.4).
 */
export const guard: ServiceGuard = {
  service: "payment",
  incidentId: "inc-102",
  healthCheck: { path: "/api/payment", intervalSec: 30, timeoutMs: 2000, failureThreshold: 3 },
  alerts: [
    {
      name: "payment-errors",
      metric: "error_rate",
      threshold: 0.05,
      forMinutes: 2,
      severity: "page",
    },
  ],
  calls: [
    {
      target: "currency",
      timeoutMs: 1500,
      retry: { maxAttempts: 2, backoffMs: 200, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

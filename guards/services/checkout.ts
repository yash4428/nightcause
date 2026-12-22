import type { ServiceGuard } from "../policy.js";

/**
 * Guard for checkout after inc-005: every PlaceOrder failed because checkout could not
 * resolve payment ("name resolver error: produced zero addresses") and Charge returned
 * Unavailable. These rules page on a high checkout error rate and contain calls to
 * payment with a bounded timeout, limited retries, and a circuit breaker so an
 * unresolvable or down payment fails fast instead of hanging every order.
 */
export const guard: ServiceGuard = {
  service: "checkout",
  incidentId: "inc-005",
  healthCheck: { path: "/api/checkout", intervalSec: 30, timeoutMs: 2000, failureThreshold: 3 },
  alerts: [
    { name: "checkout-high-error-rate", metric: "error_rate", threshold: 0.05, forMinutes: 2, severity: "page" },
    { name: "checkout-placeorder-latency", metric: "p95_ms", threshold: 3000, forMinutes: 5, severity: "ticket" },
  ],
  calls: [
    {
      target: "payment",
      timeoutMs: 1500,
      retry: { maxAttempts: 2, backoffMs: 200, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
    {
      target: "cart",
      timeoutMs: 1000,
      retry: { maxAttempts: 2, backoffMs: 100, backoffFactor: 2 },
    },
    {
      target: "currency",
      timeoutMs: 1000,
      retry: { maxAttempts: 2, backoffMs: 100, backoffFactor: 2 },
    },
  ],
};

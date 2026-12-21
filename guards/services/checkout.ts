import type { ServiceGuard } from "../policy.js";

/**
 * Guard for checkout, from inc-002: checkout lost connectivity to its
 * Redis/Valkey cart storage (span error on oteldemo.CartService/EmptyCart,
 * "Wasn't able to connect to redis", raised in ValkeyCartStore.EnsureRedisConnected)
 * and then went silent (silent=3, threshold 3).
 *
 * The alerts fire on the error spike and on the telemetry silence; the call
 * policy on the cart store bounds, retries, and breaks calls to the failing
 * dependency so a wedged Valkey does not wedge checkout.
 */
export const guard: ServiceGuard = {
  service: "checkout",
  incidentId: "inc-002",
  healthCheck: {
    path: "/api/checkout",
    intervalSec: 15,
    timeoutMs: 2000,
    failureThreshold: 3,
  },
  alerts: [
    {
      name: "checkout-cart-storage-errors",
      metric: "error_rate",
      threshold: 0.05,
      forMinutes: 2,
      severity: "page",
    },
    {
      name: "checkout-silent",
      metric: "request_rate",
      threshold: 1,
      forMinutes: 3,
      severity: "page",
    },
  ],
  calls: [
    {
      target: "valkey",
      timeoutMs: 500,
      retry: { maxAttempts: 3, backoffMs: 100, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 30, openForSec: 15 },
    },
  ],
};

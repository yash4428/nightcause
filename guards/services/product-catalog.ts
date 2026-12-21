import type { ServiceGuard } from "../policy.js";

/**
 * Guard for product-catalog after inc-006: the service saturated and answered its
 * product RPCs in ~15 s against a 1 881 ms threshold, dragging frontend,
 * frontend-proxy, and recommendation to the same latency. These rules page on
 * product-catalog latency and error rate and contain its own outbound calls with
 * bounded timeouts, limited retries, and a circuit breaker so a slow or failing
 * dependency cannot again queue up the whole catalog behind it.
 */
export const guard: ServiceGuard = {
  service: "product-catalog",
  incidentId: "inc-006",
  healthCheck: { path: "/api/products", intervalSec: 15, timeoutMs: 2000, failureThreshold: 2 },
  alerts: [
    { name: "product-catalog-high-latency", metric: "p95_ms", threshold: 1881, forMinutes: 2, severity: "page" },
    { name: "product-catalog-high-error-rate", metric: "error_rate", threshold: 0.05, forMinutes: 2, severity: "page" },
  ],
  calls: [
    {
      target: "recommendation",
      timeoutMs: 1500,
      retry: { maxAttempts: 2, backoffMs: 200, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

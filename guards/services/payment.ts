import type { ServiceGuard } from "../policy.js";

/**
 * Guard for the payment service, written for incident inc-101: every Charge call failed with
 * "Payment request failed. Invalid token." (error_rate 1.0). Payment is a leaf service called by
 * checkout, so the guard watches its own error rate and hardens the caller's side of the call.
 */
export const guard: ServiceGuard = {
  service: "payment",
  incidentId: "inc-101",
  healthCheck: { path: "/api/payment", intervalSec: 30, timeoutMs: 2000, failureThreshold: 3 },
  alerts: [
    // Observed during inc-101: error_rate pinned at 1.0; anything above 5% for 2 minutes is worth a page.
    { name: "payment-charge-errors", metric: "error_rate", threshold: 0.05, forMinutes: 2, severity: "page" },
    // A quieter early-warning: elevated but not total failure, filed as a ticket.
    { name: "payment-charge-errors-elevated", metric: "error_rate", threshold: 0.01, forMinutes: 10, severity: "ticket" },
  ],
  calls: [
    // Payment calls no other demo service; its only real dependency is the external payment gateway
    // that validates tokens and charges cards. A breaker here fails fast when the gateway starts
    // rejecting everything, instead of letting each Charge churn through a full retry budget.
    {
      target: "payment-gateway",
      timeoutMs: 1500,
      retry: { maxAttempts: 2, backoffMs: 200, backoffFactor: 2 },
      circuitBreaker: { failureRateThreshold: 0.5, windowSec: 60, openForSec: 30 },
    },
  ],
};

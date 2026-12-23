/**
 * Guard for the currency service (OpenTelemetry Demo), added after inc-008: the service went silent
 * (no inbound request traffic for 3 consecutive checks, meeting its alert threshold of 3) with no
 * downstream impact recorded. Currency is a leaf service with no outbound calls, so containment is
 * detection: a direct health check plus a request-rate alert that pages when the service goes quiet.
 */
import type { ServiceGuard } from "../policy.js";

export const guard: ServiceGuard = {
  service: "currency",
  incidentId: "inc-008",
  healthCheck: { path: "/api/currency/health", intervalSec: 30, timeoutMs: 2000, failureThreshold: 3 },
  alerts: [
    { name: "currency-silent", metric: "request_rate", threshold: 1, forMinutes: 3, severity: "page" },
    { name: "currency-errors", metric: "error_rate", threshold: 0.05, forMinutes: 5, severity: "ticket" },
  ],
  calls: [],
};

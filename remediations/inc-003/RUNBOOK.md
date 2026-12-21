# inc-003 — shipping latency breach

## What happened

The shipping service's latency reached 280 ms against a threshold of 15 ms — an ~18x breach. Telemetry showed
no competing signals from other services or shipping's dependents, so shipping is the root-cause service
(medium confidence) and there is no blast radius beyond it.

## How to confirm it

- Check shipping's latency dashboard / traces: p95 at or above 280 ms with the p95 threshold at 15 ms.
- Verify shipping's dependencies (quote service) show normal latency, confirming the slowdown is inside
  shipping itself.
- Review shipping logs for slow operations (e.g. carrier rate lookups, blocking I/O) during the window.
- The new guard (`guards/services/shipping.ts`) fires `shipping-high-latency` when p95 exceeds 15 ms for
  3 minutes, and the `/api/shipping` health check reports down after 3 consecutive 1 s timeouts.

## Short-term mitigation

- Restart / redeploy the shipping service to clear any wedged state or leaked resources.
- Apply the guard's call policy on the quote dependency: 2 s timeout, max 2 attempts with 200 ms backoff
  (x2), and a circuit breaker that opens at a 50% failure rate over 60 s for 30 s, so a slow dependency
  cannot pile up inside shipping.
- If latency persists after restart, scale shipping replicas horizontally while the slow code path is
  investigated.

## Rollback

- Revert the shipping restart/redeploy to the prior release if the mitigation made things worse.
- Remove `guards/services/shipping.ts` and `guards/services/shipping.test.ts` (and this runbook) by reverting
  the remediation commit; the guard layer is advisory configuration, so removal has no runtime side effects.

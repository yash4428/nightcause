# inc-005: shipping latency violation

## What happened

The shipping service's observed latency was 360 ms, over 21 times its 17 ms threshold. Graph analysis identified
shipping as the sole degraded service in the shop (top score 1, no blast radius), so the slowdown is contained to
shipping's own path (checkout -> shipping -> quote) rather than a fan-out failure.

## How to confirm it

- Query shipping's p95 latency in telemetry: it should read near 360 ms, well above the 17 ms threshold.
- Check the new `shipping-latency` guard alert (`guards/services/shipping.ts`): it fires on p95 above 17 ms
  sustained for 5 minutes, so it should be in a firing state.
- Probe the health check path `/api/shipping` through the shop proxy and time the response; slow responses
  (approaching the 2 s health check timeout) confirm the service itself, not the network, is slow.
- Inspect shipping's calls to its `quote` dependency for retries or timeouts lining up with the latency window.

## Short-term mitigation

- Guard alerts page oncall as soon as p95 exceeds 17 ms for 5 minutes, catching recurrence early.
- The `quote` call policy bounds caller impact: 5 s timeout, at most 2 attempts with 100 ms backoff (worst case
  ~10.2 s), and a circuit breaker that opens at a 50% failure rate over a 60 s window for 30 s.
- If latency persists, scale shipping replicas or restart the shipping deployment to clear resource exhaustion;
  the health check's 3-failure threshold will report it down if the service stops responding entirely.

## Rollback

- Revert the deployment/config change that introduced the latency regression, if one is identified, then confirm
  p95 returns under 17 ms and the `shipping-latency` alert resolves.
- Remove this remediation by deleting `guards/services/shipping.ts` and `guards/services/shipping.test.ts` if the
  guard itself is found to be wrong; `validateGuard` keeps a bad guard from reaching production review.

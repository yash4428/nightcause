# inc-001: shipping latency 20x above threshold

## What happened

Shipping's p95 latency measured 255 ms against a threshold of 13 ms, roughly 20x its normal
bound. Graph analysis ranked shipping as the only candidate service: top score, and no dependent
services attributing the fault elsewhere. Confidence is medium; no other service appears in the
evidence, so nothing contradicts shipping as the source.

## How to confirm it

1. Check shipping's p95 latency metric in the telemetry dashboard: sustained values above the
   13 ms threshold confirm the regression is still live.
2. Run the synthetic health check against shipping through the shop proxy (`/api/shipping`) and
   compare its response time with the 13 ms baseline.
3. Inspect shipping's outbound calls to the quote service (its only dependency) for slow responses
   or retries piling up.
4. Check the shipping pods' CPU/memory and recent deploys for a code or configuration change.

## Short-term mitigation

1. Roll back shipping to the last known-good image if a deploy correlates with the latency jump.
2. Restart shipping pods to clear any stuck connections or resource leak.
3. Apply the guard in `guards/services/shipping.ts`:
   - alert on p95 > 100 ms for 3 minutes (page) so a 20x regression is caught in minutes,
   - time out quote-service calls at 2 s with bounded retries (2 attempts, 100 ms backoff),
   - open the circuit breaker when the quote-service error rate reaches 50% over a 60 s window
     to stop a slow dependency from cascading into callers.
4. If latency remains high, scale shipping replicas horizontally while the root cause is fixed.

## Rollback

1. Revert the shipping deployment to its previous image and configuration.
2. Remove any temporary scaling or traffic changes made during mitigation.
3. Keep the guard: its alerts and circuit breaker are passive unless the failure recurs.
4. Verify p95 latency returns below the 13 ms threshold and stays there for at least 15 minutes
   before closing the incident.

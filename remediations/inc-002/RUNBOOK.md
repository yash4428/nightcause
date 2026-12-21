# inc-002: shipping latency degradation

## What happened

Shipping's observed latency is 307 ms, roughly 18x its 17 ms threshold, indicating the
service is severely degraded. Shipping is the only service in the anomaly ranking with a
score of 1, and no other service shows anomalous evidence. Shipping has no listed
dependents, and no downstream errors suggest the fault originates elsewhere, so the
degradation is treated as originating in shipping itself (or its direct dependency, quote).

## How to confirm it

1. Check the shipping p95 latency panel: it should show ~307 ms against the 17 ms threshold.
2. Query the metrics backend for `p95_ms{service="shipping"}` over the last 15 minutes and
   confirm it exceeds the alert threshold configured in `guards/services/shipping.ts`.
3. Inspect shipping traces in Jaeger: look for long spans inside shipping and in its
   downstream call to the quote service to separate internal slowness from dependency slowness.
4. Probe the synthetic health check `/api/shipping` through the shop proxy; repeated slow or
   failed responses confirm the service itself is degraded.

## Short-term mitigation

1. Restart the shipping deployment to clear stuck connections, exhausted pools, or leaked
   goroutines/threads, then watch p95 latency for 10 minutes.
2. If latency recovers but degrades again, scale shipping horizontally (add replicas) to
   absorb load while the root cause is investigated.
3. If traces show the downstream quote call dominating the latency, the call policy in
   `guards/services/shipping.ts` (timeout, bounded retries, circuit breaker) contains the
   failure: the breaker opens at a 50% error rate over a 60 s window and sheds load for 30 s,
   preventing retry storms from amplifying the degradation.
4. If no mitigation restores latency, page the shipping service owner; the guard's
   `shipping-latency` alert pages at p95 > 17 ms sustained for 5 minutes.

## Rollback

1. If a recent deploy to shipping (or quote) correlates with the latency onset, roll that
   deployment back to the previous image/tag.
2. To revert the guard itself, revert the commit adding `guards/services/shipping.ts`,
   `guards/services/shipping.test.ts`, and this runbook. The guard layer is pure
   configuration validated by unit tests; reverting it has no effect on running production
   traffic beyond removing the new health check, alert, and call policies.
3. After rollback, re-check `p95_ms{service="shipping"}` to confirm latency returns below
   the 17 ms threshold before closing the incident.

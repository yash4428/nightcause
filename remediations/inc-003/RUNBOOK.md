# inc-003 — frontend-proxy saturation

## What happened

frontend-proxy (the Envoy edge proxy in front of the shop frontend) saturated: observed
latency reached 7020 ms, about 2.6x its threshold of 2703 ms. It was the only service
flagged in the graph ranking (top score 0.519); no other service breached its threshold,
so the proxy itself — not an upstream dependency — is the root-cause candidate. Typical
causes at this layer: connection-pool exhaustion, CPU throttling of the proxy container,
or retry amplification from clients.

## How to confirm it

1. Check the proxy's own metrics: p95 latency on frontend-proxy above 2703 ms while
   upstream (frontend and backend services) p95 stays normal confirms proxy-local
   saturation.
2. Inspect Envoy stats for the frontend-proxy container: `upstream_cx_active`,
   `upstream_rq_pending_overflow`, `downstream_cx_active` near configured limits, and
   CPU usage of the container at its limit.
3. Run the synthetic probe from `guards/services/frontend-proxy.ts` (GET `/` through the
   proxy) from outside the mesh; a slow response there with fast in-mesh responses
   confirms the edge is the bottleneck.

## Short-term mitigation

1. Scale the frontend-proxy deployment horizontally (add replicas) to drain the
   connection backlog.
2. If CPU-throttled, raise the container's CPU limit; if pool-limited, raise Envoy's
   `max_connections` / circuit-breaker limits for the frontend cluster.
3. Apply the call policies in `guards/services/frontend-proxy.ts` (timeout, bounded
   retry, circuit breaker on calls to frontend) so client retries cannot amplify the
   overload while capacity is added.
4. Verify recovery: proxy p95 back under 2703 ms for at least 10 minutes.

## Rollback

1. Revert the scaling / resource-limit change to the previous replica count and limits.
2. Remove the inc-003 guard configuration by reverting the commit that added
   `guards/services/frontend-proxy.ts`.
3. Confirm the `frontend-proxy-high-p95-latency` alert stops firing and proxy latency
   returns to its pre-change baseline before closing the incident.

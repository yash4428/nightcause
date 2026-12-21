# inc-006: product-catalog saturated — 15 s latency fans out to frontend, frontend-proxy, recommendation

## What happened

Product-catalog p95 latency is 15 000 ms against a threshold of 1 881 ms — a ~8x breach,
indicating severe saturation of the service. Its three dependents all show matching extreme
latency because every request that touches a product waits on product-catalog:

```
product-catalog latency=15000 (threshold 1881)
frontend        latency=15000 (threshold 1569)
frontend-proxy  latency=9643  (threshold 1368)
recommendation  latency=15000 (threshold 950)
```

Frontend, frontend-proxy, and recommendation all call product-catalog for product data, and
no other service in the evidence is a shared upstream dependency of the impacted services.
The failure therefore originates in product-catalog (slow queries, resource exhaustion, or a
blocking dependency) and propagates upstream to the storefront.

## How to confirm it

1. Query traces for product-catalog: confirm p95 ≈ 15 000 ms on
   `oteldemo.ProductCatalogService/*` RPCs (GetProduct, ListProducts, SearchProducts) and
   that frontend/frontend-proxy/recommendation spans are dominated by waiting on those calls.
2. Check product-catalog pod health and resources:
   - Kubernetes: `kubectl get pods -l app=product-catalog` and
     `kubectl top pods -l app=product-catalog` (CPU/memory at limit, restarts, or few ready
     replicas) — plus `kubectl logs deploy/product-catalog` for slow-query or error bursts.
   - Docker Compose: `docker compose ps product-catalog` and `docker compose stats`.
3. Confirm it is the bottleneck, not a victim: downstream services' spans show their own work
   is fast and their latency is entirely the product-catalog call.
4. Replay a single `ListProducts`/`GetProduct` request; it takes seconds, matching the
   observed p95.

## Short-term mitigation

1. Relieve the saturation: scale product-catalog out
   (`kubectl scale deployment product-catalog --replicas=<n>`, or `docker compose up -d
   --scale product-catalog=<n>`) and/or restart it to clear stuck connections or a
   resource-exhausted state.
2. If the slowness comes from an overloaded downstream call (e.g. recommendation), keep the
   guard's bounded timeout, retry, and circuit breaker on that path so product-catalog fails
   fast instead of queueing every request.
3. Re-check product-catalog p95 and confirm frontend/frontend-proxy/recommendation latency
   drops back under their thresholds.

## Rollback

1. Revert the scaling/restart: return product-catalog to its previous replica count and image
   (`kubectl rollout undo deployment product-catalog`, or `docker compose up -d
   --scale product-catalog=<previous>`).
2. If the latency was caused by a recent product-catalog deploy, roll back to the previous
   known-good image instead of scaling.
3. Confirm product-catalog p95 returns to ≈15 s (the failure state) is not reintroduced, or
   that the original thresholds hold once the cause is properly fixed.

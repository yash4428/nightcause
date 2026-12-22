# inc-005: checkout fails every PlaceOrder — payment name resolution broken

## What happened

Checkout's error rate is 1 (every observed request failed), far above the 0.05 alert
threshold. All 13 recorded span errors are on `oteldemo.CheckoutService/PlaceOrder`, failing
at the card-charging step:

```
oteldemo.PaymentService/Charge: name resolver error: produced zero addresses
oteldemo.CheckoutService/PlaceOrder: failed to charge card: could not charge the card:
  rpc error: code = Unavailable desc = name resolver error: produced zero addresses
```

Checkout cannot resolve the payment service's address (`produced zero addresses`), so every
`Charge` RPC fails as `Unavailable` and every order placed through checkout fails. The
failure originates from checkout's dependency on payment, not from order data or card
validation.

## How to confirm it

1. Query spans for checkout: errors are 100% `PaymentService/Charge` name resolver errors,
   none from other operations or dependencies.
2. Check payment service registration/endpoints:
   - Kubernetes: `kubectl get endpoints payment` (empty endpoints = no ready pods) and
     `kubectl get pods -l app=payment` (crashing or zero replicas).
   - Docker Compose: `docker compose ps payment` — container down or restarting.
3. Resolve the payment DNS name from a checkout pod/container:
   `nslookup payment` (or the configured payment host). No addresses confirms the resolver error.
4. Replay a PlaceOrder request; it fails at the charge step with the same `Unavailable` error.

## Short-term mitigation

1. Restore payment availability: restart/redeploy the payment service and wait for its
   endpoints to repopulate (`kubectl rollout restart deployment payment`, or
   `docker compose up -d payment`). Retry PlaceOrder to confirm.
2. While payment is down, keep checkout's circuit breaker open toward payment (see
   `guards/services/checkout.ts`) so PlaceOrder fails fast instead of waiting on resolution
   timeouts, and so a flapping payment does not amplify load through retries.
3. If payment cannot be restored quickly, disable order placement at the frontend/feature
   flag to surface a clear "checkout unavailable" message instead of order failures.

## Rollback

- The guard in `guards/services/checkout.ts` is configuration only; reverting the guard file
  (or lowering its circuit-breaker sensitivity after payment is healthy) is the full rollback.
- If the mitigation included a frontend feature flag disabling checkout, re-enable it once
  payment endpoints are stable and checkout's error rate returns below 0.05 for the alert
  window.
- No data migration or schema change is involved; failed orders were not charged.

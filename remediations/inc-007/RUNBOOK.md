# inc-007 — payment invalid token

## What happened

The `payment` service is rejecting every `Charge` request with `Payment request failed. Invalid token`.
Its error rate is 1.0 (threshold 0.05) with 57 span errors on `oteldemo.PaymentService/Charge`, all carrying
`demo.user_context.loyalty_level=gold`. Because `checkout` calls `payment` during order placement, the failure
cascades: `checkout` error rate is also 1.0, so customers cannot complete purchases.

This is an internal payment processing fault, not a downstream outage — `payment` is reachable and answering,
but it rejects the payment token it is given.

## How to confirm it

1. Telemetry: filter spans for `payment`, span name `oteldemo.PaymentService/Charge`. Confirm
   `error=true` with message `Payment request failed. Invalid token` on ~all requests.
2. Synthetic check: run the `payment` health check (`/api/payment` through the shop proxy, see
   `guards/services/payment.ts`). Confirm it is failing.
3. Verify the caller: filter spans for `checkout`; confirm its `PlaceOrder`/charge calls fail with the same
   `Invalid token` error propagated from `payment` — i.e. `checkout` is a victim, not the cause.
4. Verify blast radius: confirm no other service besides `checkout` (and `frontend` as its caller) shows
   elevated errors.

## Short-term mitigation

1. If the failure tracks a recent change to `payment` or its configuration (token validation keys/secrets,
   an upstream token issuer change), roll that change back first — see Rollback.
2. If the failure is caused by a fault flag (this demo's `paymentFailure` flagd flag), clear the flag
   (`flagd` → `paymentFailure` off) and confirm the error rate recovers.
3. While `payment` is down, stop bleeding at the caller: apply the circuit breaker in
   `guards/services/payment.ts` (checkout → payment opens at a 50% failure rate over 60 s), so `checkout`
   fails fast with a clear error instead of tying up workers on doomed charge calls.
4. Communicate: mark checkout as degraded; orders placed while the flag is on cannot be charged.

## Rollback

1. Roll back the most recent `payment` deployment or configuration change (container image tag, token
   validation config, or secret rotation).
2. Confirm recovery: `payment` error rate back under 0.05 for 5 minutes and `checkout` error rate recovered.
3. Re-open the checkout → payment circuit breaker and remove any temporary rate limits.
4. Keep the alert rules and circuit breaker in `guards/services/payment.ts` permanently — they are what
   detected and contained this incident.

# inc-102: Payment failures — "Payment request failed. Invalid token"

## What happened

The payment service began failing charge requests with the error
`Payment request failed. Invalid token`, emitted 13 times across the
`charge` and `oteldemo.PaymentService/Charge` spans, each tagged
`demo.user_context.loyalty_level=gold`. Payment's error rate reached
0.75 (threshold 0.05), far above normal. Checkout, which calls payment
to complete orders, showed a propagated error rate of 0.4. The fault is
internal to payment's token validation, not an external dependency:
requests carry tokens that payment's own validation rejects, so every
affected charge fails and the checkout path inherits the failure.

## How to confirm it

- Check the payment error rate metric: values above 0.05 for several
  minutes confirm the fault (observed 0.75).
- Search payment span errors for `Payment request failed. Invalid token`;
  13 repeated occurrences were observed during the incident.
- Note whether failures correlate with the
  `demo.user_context.loyalty_level=gold` attribute — the observed errors
  all carried it.
- Check checkout's error rate: elevation (observed 0.4) alongside
  payment failures confirms upstream propagation, not a checkout bug.
- Probe payment's health check `/api/payment`; consecutive failures
  matching the guard threshold corroborate a live fault.

## Short-term mitigation

- Page on the payment error-rate alert (threshold 0.05) and investigate
  payment's token-validation path: verify the token source/signing key
  it validates against is the one currently issued to clients, and look
  for a recent payment deploy or config change that altered validation.
- Let the circuit breaker on calls into payment's dependencies (and, at
  the caller side, checkout's breaker toward payment) shed load instead
  of retrying doomed charges; keep retry attempts low because token
  rejections are deterministic, not transient.
- If a recent payment deployment or config change introduced the
  validation regression, roll it back (see Rollback).
- If the token-issuing side rotated keys without payment picking them
  up, restart/refresh payment so it reloads the validation material.

## Rollback

- Roll back the payment service to the last known-good deployment and
  configuration preceding the incident window.
- After rollback, confirm the payment error rate falls below 0.05 and
  the `Invalid token` span errors stop; then confirm checkout's error
  rate recovers as propagation clears.
- The guard added in `guards/services/payment.ts` is configuration
  only; removing it reverts alerting/policy changes, but it is safe to
  keep — it only fires on thresholds this incident exceeded.

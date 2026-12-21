# inc-004 — payment: "Invalid token" Charge failures

## What happened

The payment service's error rate rose to 0.143, nearly 3x the 0.05 threshold. Spans show 10
repeated failures on the `Charge` operation (`oteldemo.PaymentService/Charge`) with the message
`Payment request failed. Invalid token`, all carrying `demo.user_context.loyalty_level=gold`.
No other services appear in the error ranking and payment has no dependents in the blast radius,
so the failures originate inside payment itself — most likely a token validation/rejection problem
(e.g. an expired, rotated, or misconfigured payment-gateway token, or a validation rule rejecting
gold-tier requests), not an error propagated from a downstream service.

## How to confirm it

1. Check the payment error rate in the telemetry dashboard: it is above 0.05 (observed 0.143).
2. Inspect payment spans/traces for `charge` and `oteldemo.PaymentService/Charge` operations and
   confirm the error message `Payment request failed. Invalid token`.
3. Filter by `demo.user_context.loyalty_level=gold` to see whether the failures cluster on that
   cohort; if they do, check any tier-specific token or validation configuration.
4. Review payment service logs around the first failure for token-related messages, and check
   recent config/secret changes (env vars, token values) deployed to payment.
5. Verify the new guard fires: the `payment-high-error-rate` alert (threshold 0.05) should be
   firing for the observed 0.143 error rate.

## Short-term mitigation

1. If a payment-gateway API token was recently rotated or expired, restore a valid token in the
   payment service configuration and restart the service.
2. If failures are confined to the gold loyalty tier, disable or fix the tier-specific validation
   path so gold requests use the same token flow as other tiers.
3. Apply the circuit breaker in `guards/services/payment.ts` (opens at 25% error rate over a
   60 s window) so repeated invalid-token failures fail fast instead of tying up checkout callers
   with slow retries.
4. Watch the `payment-high-error-rate` alert; it should clear once the token issue is resolved.

## Rollback

1. Revert the token/configuration change introduced as the mitigation (restore the previous
   value), restart payment, and confirm the error rate drops below 0.05.
2. To roll back the guard itself, revert the commit adding `guards/services/payment.ts` and its
   test; the guard is reviewable configuration only and removing it restores prior behavior.
3. Confirm no `payment-high-error-rate` alert fires for 15 minutes after rollback before closing
   the incident.

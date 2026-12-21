# inc-001 — Payment rejects all charges: "Invalid token"

## What happened

Payment's `error_rate` is 1 (threshold 0.05), with 51 errors on its own
`oteldemo.PaymentService/Charge` span. Every charge fails inside payment with:

    Payment request failed. Invalid token. demo.user_context.loyalty_level=gold

Because the error is emitted by payment's own spans, the failure originates in
payment — it is not propagated from an upstream dependency. checkout's
`error_rate` is also 1, consistent with payment's failures propagating to its
only listed dependent (checkout), so customer checkouts are failing.

## How to confirm it

1. Query payment spans: filter `service.name=payment`,
   `span.name=oteldemo.PaymentService/Charge`, status=error. Expect the
   message `Payment request failed. Invalid token`.
2. Check the payment logs for the same "Invalid token" message and confirm it
   is raised before any upstream call, i.e. token validation of the charge
   request is rejecting what checkout sends.
3. Verify the scope: 51/51 charge spans failed, all with
   `demo.user_context.loyalty_level=gold`. If only gold-tier tokens fail, the
   token-issuance or validation path for that tier (e.g. a rotated or
   expired signing key) is the suspect.
4. Confirm blast radius: checkout spans on `oteldemo.CheckoutService/PlaceOrder`
   show errors whose downstream span is the failing payment charge.

## Short-term mitigation

1. Roll back or rotate back the token-signing/validation configuration payment
   uses for gold-tier users (recent key/cert/token-format change is the prime
   suspect). If a canary of payment holds the old config, pin traffic to it.
2. Enable the circuit breaker in `guards/services/payment.ts` on
   checkout→payment calls (failureRateThreshold 0.5, opens for 30 s) so
   checkout fails fast with a clear "payment unavailable" instead of hanging on
   every order.
3. If no config change is found, redeploy payment from the last known-good
   image; watch `error_rate` on the charge span — it should drop below 0.05
   within one alert window (2 minutes).

## Rollback

1. Revert the mitigation: restore the previous payment image/config and remove
   the temporary checkout→payment circuit breaker if it was applied manually.
2. Confirm rollback success: payment `error_rate` < 0.05 for 5 minutes, a
   synthetic gold-tier checkout completes end to end, and the `payment-errors`
   alert in `guards/services/payment.ts` no longer fires.
3. Keep `guards/services/payment.ts` and this runbook committed; they are the
   standing guard against recurrence.

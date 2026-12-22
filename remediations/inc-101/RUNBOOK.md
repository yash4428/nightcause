# inc-101: payment Charge rejects all requests ("Invalid token")

## What happened

The payment service returned an error for every observed `Charge` call (error_rate = 1, threshold 0.05).
All 9 sampled spans failed in `oteldemo.PaymentService/Charge` with the same message:

    Payment request failed. Invalid token. demo.user_context.loyalty_level=gold

Every failing span carries `loyalty_level=gold`, but the error is a token rejection, not a
loyalty-specific rule: the request never reached a card charge. The graph ranking implicates only
payment — no dependent service is a candidate — so callers (checkout, frontend) are victims, not causes.

This matches the demo's `paymentFailure` chaos flag at variant `100%` (see `chaos/schedule.yaml`),
which makes payment reject every charge as if the payment token were invalid.

## How to confirm it

1. Query traces for failed payment spans:
   `service.name="payment" AND name="oteldemo.PaymentService/Charge" AND status.code=ERROR` and check
   that the exception message is `Payment request failed. Invalid token.`
2. Check the payment error rate: `error_rate{service="payment"} > 0.05` (observed: 1.0).
3. Check whether the fault was injected on purpose: compare `runs/<date>/chaos.log` for a
   `paymentFailure` flip overlapping the incident window, or inspect flagd directly:
   `flagd` flag `paymentFailure` set to variant `"100%"`.
4. Rule out a real token problem: if no chaos flag is set, verify the payment gateway credentials
   mounted into the payment container have not expired or been rotated.

## Short-term mitigation

- If the chaos flag is live, revert it: `npx tsx chaos/flip.ts paymentFailure off`.
- If this is a real token failure, restore valid payment gateway credentials/token signing material
  in the payment service's environment and restart it.
- Containment is already configured in `guards/services/payment.ts`: the checkout → payment call
  policy (1.5 s timeout, single retry, circuit breaker at 50% failure rate over 60 s) keeps checkout
  from queueing doomed charges while payment is down.

## Rollback

- No application code changed in this remediation; rollback means undoing the mitigation above:
  - Re-enable the chaos flag only if the exercise is still running (otherwise leave it off).
  - If credentials were rotated as the mitigation, keep the new ones — rollback to the old
    credentials only if they are known-good and the new ones caused a regression.
- To retract this remediation itself, revert the commit adding `remediations/inc-101/` and the
  `guards/services/payment.*` files on branch `rootcause/inc-101`; the guard is declarative
  configuration and is not deployed by merging.

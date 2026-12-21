# inc-002 — checkout cannot reach Redis/Valkey cart storage

## What happened

During the incident window the checkout service stopped producing its expected
telemetry (silent=3, threshold 3) and emitted a span error on
`oteldemo.CartService/EmptyCart`:

> Can't access cart storage. System.ApplicationException: Wasn't able to connect to redis
> at cart.cartstore.ValkeyCartStore.EnsureRedisConnected()

Checkout's `ValkeyCartStore.EnsureRedisConnected` raised the failure in
checkout's own code, so the immediate cause is that checkout lost connectivity
to its Redis/Valkey cart storage (connection refused, DNS failure, or the
Valkey container being down/unreachable). Checkout has no dependents in the
ranked services, so the blast radius is limited to checkout itself — no
downstream service accounts for the failure.

## How to confirm it

1. Check the Valkey/Redis container is running and healthy:
   `docker compose ps valkey` (or `redis`) and `docker compose logs --tail=50 valkey`.
2. From the checkout container, probe the cart store:
   `docker compose exec checkout sh -c 'nc -zv valkey 6379'` (or `redis-cli -h valkey ping` → expect `PONG`).
3. Reproduce the failing path: add an item to a cart and empty it, or call
   `oteldemo.CartService/EmptyCart` via the frontend/proxy and watch for the
   `Wasn't able to connect to redis` span error in Jaeger (service `checkout`).
4. Check Jaeger for checkout spans: if checkout is still silent (no spans in
   the last few minutes), the service is wedged, not just erroring.

## Short-term mitigation

1. Restart the Valkey/Redis container if it is down or unresponsive:
   `docker compose restart valkey`.
2. If Valkey is healthy but checkout still cannot connect, restart checkout to
   force a fresh connection: `docker compose restart checkout`.
3. Re-run step 3 of *How to confirm it*: the `EmptyCart` call should succeed
   and the redis connection error should disappear from checkout spans.
4. Confirm checkout telemetry resumes (spans flow again in Jaeger) before
   closing the incident.

## Rollback

The guards added in `guards/services/checkout.ts` are advisory configuration
(alerts, call policies); they are not wired into the runtime in this change and
require no rollback of traffic or config. To roll back this remediation itself,
revert the commit(s) adding `remediations/inc-002/RUNBOOK.md`,
`guards/services/checkout.ts`, and `guards/services/checkout.test.ts`. If a
manual container restart from the mitigation step needs undoing, no action is
required — restarts are stateless and idempotent.

# inc-008: currency service silent

## What happened

The night watcher flagged the **currency** service as silent: zero inbound request traffic for
**3 consecutive checks**, meeting its alert threshold of 3. No other service showed symptoms and no
dependent services are recorded for currency, so there was no corroborating downstream impact — the
evidence is the service's own silence signal alone (root-cause confidence: medium). In the
OpenTelemetry Demo, currency serves conversion requests from checkout and frontend; a silent
currency either means it is down (and callers are failing or retrying) or traffic stopped reaching
it.

## How to confirm it

1. Check the service is alive: `kubectl get pods -l app=currency` (or `docker compose ps currency`)
   — look for crashes, restarts, or an unready state.
2. Query Prometheus span metrics directly:
   `sum by (service_name) (rate(traces_span_metrics_calls_total{service_name="currency",span_kind="SPAN_KIND_SERVER"}[5m]))`
   — a value of 0 (or missing series) confirms the silence; a healthy value means the watcher
   saw a telemetry gap instead.
3. Probe the service's health endpoint through the shop proxy: `GET /api/currency/health`.
   Three consecutive failures match the guard's `failureThreshold: 3`.
4. Rule out a monitoring gap (as happened on 2026-12-21 when the host slept): verify other
   services kept reporting traffic over the same window. If only currency's series stopped,
   the problem is the service, not the collector.

## Short-term mitigation

1. Restart the currency service: `kubectl rollout restart deploy/currency` (or
   `docker compose restart currency`).
2. Confirm recovery: request rate for `service_name="currency"` returns to a normal level and
   the `/api/currency/health` probe succeeds.
3. Deploy the guard in `guards/services/currency.ts`: a 30 s health check with
   `failureThreshold: 3` and a `currency-silent` page alert (`request_rate < 1 req/s for 3
   minutes`) so the next silence pages within minutes instead of waiting for three watcher
   ticks; a `currency-errors` ticket alert catches elevated error rates before full silence.
4. If conversions are failing at checkout while currency is down, the caller-side timeout and
   retry policy keeps checkout responsive; no further containment is needed — currency is a leaf
   service with no outbound dependencies, and no dependent services were recorded.

## Rollback

- The guard files are inert review configuration until merged; to back out, delete
  `guards/services/currency.ts` and `guards/services/currency.test.ts` from the draft PR and
  revert the restart (`kubectl rollout undo deploy/currency` if the restart itself caused harm).
- If the alert proves too sensitive in production (e.g. paging during quiet demo hours), raise
  `currency-silent`'s `forMinutes` toward 5–10 rather than removing it.

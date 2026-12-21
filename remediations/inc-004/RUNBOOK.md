# inc-004: Ad service elevated error rate

## What happened

The ad service (`oteldemo.AdService/GetAds`) showed an error rate of 0.122, roughly
2.4x the alert threshold of 0.05. Four error spans were recorded directly on the
`oteldemo.AdService/GetAds` endpoint with "error status, no message", localizing the
failures to the ad service itself. No dependents were implicated, so there is no
evidence the errors originated upstream or propagated from another service. Blast
radius: none.

## How to confirm it

- Query traces for `oteldemo.AdService/GetAds` spans with error status over the last
  30 minutes; expect ~4+ error spans and an error rate above 0.05.
- Check ad service logs for exceptions or failed ad lookups around the error span
  timestamps.
- Hit the ad endpoint directly (e.g. via the frontend or `grpcurl` against
  `AdService/GetAds`) and confirm responses are 5xx / error status rather than valid
  ad payloads.

## Short-term mitigation

- Restart the ad service pod to clear any stuck state (context flags, cached ad
  data, or resource exhaustion): `kubectl rollout restart deployment/ad`.
- If restarts do not help, scale the ad service to 0 replicas to stop it from
  serving errors; the frontend degrades gracefully and renders pages without ads.
- Apply the guard in `guards/services/ad.ts`: it adds a synthetic health check, an
  error-rate alert at the observed threshold, and timeout/retry/circuit-breaker
  policies on the ad service's dependencies so a repeat failure is caught and
  contained.

## Rollback

- `kubectl rollout undo deployment/ad` to return to the previous replica set if the
  restart made things worse.
- Re-enable the original replica count if the service was scaled to 0:
  `kubectl scale deployment/ad --replicas=1`.
- Revert the guard PR (the `guards/services/ad.ts` and `guards/services/ad.test.ts`
  files) if the new alert or call policies cause false pages; the guard layer is
  configuration-only, so reverting it restores prior alerting behavior with no code
  deploy.

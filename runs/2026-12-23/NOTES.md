# Notes on the 23 Dec rerun (written by the team after the run; the logs in this folder are unedited)

A compressed rerun after the 21 Dec fixes: 2.4 h shift (14:00–16:24 IST), 7 faults of 10 min each on
`chaos/schedule-compressed.yaml` (same faults and variants as `chaos/schedule.yaml`, closer together).
Started with `night-shift.ts --hours 2.4` and `chaos/runner.ts --reset --schedule chaos/schedule-compressed.yaml`.

## Result: worse than 21 Dec, because of a Watcher grouping bug

- 14:04, before any fault: `currency` stopped reporting a request rate to Prometheus (the container stayed up
  and healthy). After 3 silent checks the Watcher opened **inc-008** on `currency`. This is a false alarm.
- The full pipeline ran on inc-008: the Investigator picked `currency`, Tirion wrote a guard, and PR #15
  passed the SonarQube gate first try. The pipeline works, but it worked on the wrong thing.
- `currency` stayed silent for the whole shift, so inc-008 never closed. Each check grouped *all* symptoms of
  that check together, and because `currency` was among them, every new symptom was merged into inc-008
  instead of opening a new incident.
- So no fault got its own incident, investigation or PR. The morning report says "the Watcher did not see
  it" for all 7. That is too harsh: the symptoms were seen, but they were folded into inc-008.

| Fault (injected) | Symptom first seen in the merge log | Own incident? |
| --- | --- | --- |
| paymentFailure 14:10 | 14:14 checkout, payment | no (merged into inc-008) |
| cartFailure 14:28 | 14:32 cart | no |
| imageSlowLoad 14:46 | 14:50 frontend-proxy | no |
| adFailure 15:04 | 15:10 ad | no |
| recommendationCacheFailure 15:22 | not clearly separable (recommendation appears later) | no |
| paymentUnreachable 15:40 | 15:44 frontend | no |
| productCatalogLockContention 15:58 | product-catalog appears by 16:14 | no |

Score for this run: **0 of 7 faults got an incident of their own; 1 false alarm.** The 21 Dec night
(5 of 7 caught, 3 exact) remains our best real result, and it is the one the video uses.

## The bug and the fix

`tick()` in `src/agents/watcher-rules.ts` merges a whole check's symptoms into one open incident if *any*
symptom's service overlaps it. A service that stays silent forever therefore keeps one incident open and
absorbs every later fault. The fix: split each check's symptoms. Services already in an open incident merge
into it; the rest open a new incident. A long-silent service should also stop pinning the incident open.

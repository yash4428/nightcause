# Notes on the 2026-12-21 night shift (written by the team, not by the agents)

The three log files in this folder are exactly what the agents and the chaos runner wrote. Nothing in them was edited.

- `night-shift.log`, `events.jsonl`: the shift, 18:34 to 01:04 IST (6.5 h), started with `npx tsx src/workflow/night-shift.ts --hours 6.5`
- `chaos.log` (and the `chaos` lines in `events.jsonl`): the chaos runner, which followed the public `chaos/schedule.yaml`
- `../../reports/2026-12-21.md`: the morning report the Reporter wrote at 01:04, unchanged
- `../../reports/2026-12-21.regenerated.md`: the report the *improved* Reporter writes from the same logs (see below)

## What happened to the laptop

- **20:05 to 20:12:** the battery ran down to 1% and macOS forced a low-power sleep. `caffeinate` cannot stop that. The processes were frozen, not killed, and carried on when the charger went in. The log shows this as a gap in the Watcher's 2-minute checks (20:04 to 20:13).
- **About 21:17:** the lid was closed by mistake for a few minutes. The Mac was on mains power and stayed awake, so no checks were missed.

## How the night went, compared with the schedule

We checked this by hand after the shift. The agents never read the schedule.

| # | Fault | Window (IST) | Incident | Root cause found | Verdict |
| --- | --- | --- | --- | --- | --- |
| 1 | paymentFailure | 18:54–19:19 | inc-001 | `payment` (high) | right |
| 2 | cartFailure | 19:49–20:14 | none | – | missed |
| – | (laptop asleep) | 20:05–20:12 | inc-002 | `checkout` "silent" | false alarm, caused by the sleep |
| 3 | imageSlowLoad | 20:44–21:09 | inc-003 | `frontend-proxy` | detected, wrong service (image-provider sits behind the proxy) |
| 4 | adFailure | 21:39–22:04 | inc-004 | `ad` | right |
| 5 | recommendationCacheFailure | 22:34–22:59 | none | – | missed |
| 6 | paymentUnreachable | 23:29–23:54 | inc-005 | `checkout` | detected, blamed the caller instead of the checkout→payment connection |
| 7 | productCatalogLockContention | 00:24–00:49 | inc-006 | `product-catalog` (high) | right |

The score was 3 of 7 right. 2 faults were detected with the wrong root cause, 2 were missed, and there was 1 false alarm. All 6 PRs passed the SonarQube gate on the first try, and none were merged. There were 6 model calls and no crashes.

## What we learned

- **cartFailure** only fails `EmptyCart`, about 0.12 of cart's roughly 9 requests per second, so about 1.3%. That is under the Watcher's 5% per-service threshold. Checking error rates per endpoint would catch it.
- **The morning report said "Nothing I noticed".** It could not see the sleep gap, and it did not line up faults with incidents. Both are fixed now (`src/agents/reporter.ts`): it reports gaps in the checks, warns about incidents that open right after a gap, and lists injected faults that got no incident. Tirion wrote the change (session `sess_56076974a7954ac4`), and we reviewed it and fixed one timing bug. We left the original report as written and saved the new output as `2026-12-21.regenerated.md`.
- **PR #7** (the false alarm) was closed without merging.

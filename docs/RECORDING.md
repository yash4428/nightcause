# Recording the demo (3 minutes or less)

Everything on screen is real: the OpenTelemetry Demo, Prometheus, FalkorDB, Tirion on Bedrock, GitHub and SonarQube
Cloud. The live part runs `scripts/demo-shift.sh`, which differs from the night run in only two ways: it uses its
own folders (`state-demo/`, `runs-demo/`, `reports-demo/`), and the Watcher checks every 30 s instead of every
120 s. Say so in the video, and label any part you speed up ("2x").

A dry run on 22 Dec took **4 min 15 s** from the fault to a gate-passed PR, including a `kill -9` and a restart.
Record the live part in real time and speed up the waits when editing.

## Before you record

- Mac plugged in, Do Not Disturb on, the terminal font made bigger (⌘+ two or three times).
- The demo shop is running: `docker ps` shows `frontend`, `payment`, `night-shift-falkordb`.
- Every flag is off: `npx tsx chaos/runner.ts --reset` resets them, then press Ctrl-C.
- Pick a new take number each time (101 was the dry run, so start at **102**).
- Open these tabs in the browser:
  1. https://github.com/yash4428/nightcause/pulls
  2. http://localhost:3001 (FalkorDB Browser; press **Log in** with the defaults, then choose the `night_shift` graph)
  3. https://sonarcloud.io/project/overview?id=yash4428_nightcause
  4. `reports/2026-12-21.md` and `runs/2026-12-21/NOTES.md` on GitHub

## Terminal layout

Use three terminal tabs or panes, all in the repo folder (`cd ~/Desktop/projects/rootcause-night-shift`).

- **A, the shift:** you start and kill it here.
- **B, the log:** `tail -f runs-demo/$(date +%F)/night-shift.log` (start it after A has started).
- **C, the commands:** chaos and kill.

## Shots

| Time      | Show                                                  | Do                                                                                                                                                                                                                            | Say                                                                                                                                         |
| --------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 0:00–0:15 | `reports/2026-12-21.md` on GitHub                     | scroll the incidents table                                                                                                                                                                                                    | "On-call at 3 AM is miserable. NightCause takes the night shift: five agents on Omega watched this shop for 6.5 hours last night."          |
| 0:15–0:45 | Tirion in the terminal                                | `tirion` in the repo; ask it for a small real change (idea: "add a per-endpoint error-rate check to the Watcher, so a fault that fails one endpoint, like cartFailure at about 1% of cart's traffic, is caught"); speed it up | "We built it with Tirion, Sonar's coding agent. Last night we missed cartFailure, so here Tirion is closing that gap."                      |
| 0:45–1:00 | Pane A + B                                            | A: `bash scripts/demo-shift.sh 102`; C: `RUNS_DIR=runs-demo npx tsx chaos/flip.ts paymentFailure 100%`                                                                                                                        | "I break payments on purpose."                                                                                                              |
| 1:00–1:20 | B, then FalkorDB tab                                  | wait for `opened inc-102`; in FalkorDB run the query below                                                                                                                                                                    | "The Watcher sees it, and the Investigator walks the call graph in FalkorDB to the service that is failing itself: payment."                |
| 1:20–1:45 | B shows `asking Tirion`, then C                       | C: `pkill -9 -f night-shift.ts; pkill -9 -f rootcause-inc-102`                                                                                                                                                                | "Now I pull the plug while Tirion is writing the fix."                                                                                      |
| 1:45–2:10 | A, then B                                             | A: `bash scripts/demo-shift.sh` (no number); point at `RESUME inc-102 at step 3 of 12`                                                                                                                                        | "Omega saved every step. It carries on from the fix and does not start over."                                                               |
| 2:10–2:30 | GitHub PRs tab                                        | refresh: one PR for inc-102, draft → `rootcause:gate-passed`, SonarCloud check green                                                                                                                                          | "One PR, not two. Nothing it writes is marked ready without passing SonarQube, and nothing is ever merged automatically."                   |
| 2:30–2:50 | `runs/2026-12-21/NOTES.md` and the regenerated report | scroll "What went wrong"                                                                                                                                                                                                      | "And it is honest: last night it got 3 of 7 faults right, missed two, and raised one false alarm when my battery died. The report says so." |
| 2:50–3:00 | Terminal C, then SonarCloud tab                       | `npm run -s log:summary 2026-12-21`                                                                                                                                                                                           | "Six and a half hours, unattended, and the quality gate on main is green."                                                                  |

After the take: `RUNS_DIR=runs-demo npx tsx chaos/flip.ts paymentFailure off`, stop pane A with Ctrl-C, and close the
take's PR on GitHub (it is a demo, not a real incident).

### FalkorDB query for the graph shot

```cypher
MATCH p = (u:Service)-[:CALLS*1..4]->(s:Service {name: 'payment'}) RETURN p
```

This is the same kind of variable-length walk the Investigator runs (`src/graph/falkor-store.ts`). It shows everyone
who depends on `payment`, which is why payment's failure explains the errors upstream.

## Don't

- Don't edit any file under `runs/` or `reports/`, and don't record over the night's logs; the demo takes go to
  `runs-demo/`, which is gitignored.
- Don't show the `.env` file, `~/.aws`, or `gh auth token` on screen.
- Don't claim the gate ever failed and was retried: it has not happened in a real run yet.

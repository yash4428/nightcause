# NightCause

Your on-call engineer sleeps. NightCause takes the night shift, and nothing it writes merges without passing SonarQube.

A crew of five [Omega](https://github.com/future-agi/omega) agents watches the
[OpenTelemetry Demo](https://github.com/open-telemetry/opentelemetry-demo) shop overnight. When something breaks, it
detects the incident from telemetry, finds the root cause by walking a service dependency graph in FalkorDB, hands the
diagnosis to [Tirion](https://github.com/tirioncode/tirion) (Sonar's coding agent) to draft a remediation pull request,
holds that PR until the SonarQube quality gate passes (sending Sonar's issues back to Tirion when it fails), and leaves
an honest morning report.

> **Incidents are injected on purpose, on a public schedule** ([`chaos/schedule.yaml`](chaos/schedule.yaml)), using the
> demo's own flagd fault flags. The agents never read that schedule; they only see telemetry. Compare
> `runs/<day>/chaos.log` (what was injected) with `runs/<day>/night-shift.log` (what the agents found).

Built for **WeMakeDevs Night Shift** (Sonar × Future AGI), 17–23 December 2026.

## The crew

| Agent            | Job                                                                                                                                                                                                                                            | Hands to     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| **Watcher**      | Reads span metrics from Prometheus every 2 minutes. Errors > 5 %, p95 > 3× its 30-minute baseline, or a service gone silent becomes an `Incident`; overlapping ones are merged, quiet ones closed.                                             | Investigator |
| **Investigator** | Builds `(:Service)-[:CALLS]->` edges in FalkorDB from Jaeger traces and walks them in Cypher: the root is the unhealthy service whose own dependencies are healthy. A model explains it; it cannot change the root.                            | Fixer        |
| **Fixer**        | Runs `tirion --prompt` as an Omega supervised worker in a git worktree. Tirion writes a runbook and a tested guard (health check, alert rules, timeout/retry/circuit breaker) under `remediations/` and `guards/` only, then a draft PR opens. | Gatekeeper   |
| **Gatekeeper**   | Waits for SonarQube Cloud's quality gate on that exact commit. Pass: ready for review + `rootcause:gate-passed`. Fail: Sonar's issues go back to Tirion (up to 2 retries), then `rootcause:needs-human`. Never merges.                         | Reporter     |
| **Reporter**     | At the end of the shift writes `reports/<day>.md` from the night's logs and posts a short version to Discord or Slack. It leads with what went wrong.                                                                                          | you          |

Architecture, the Mermaid diagram and how each part works: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Decisions
made along the way: [docs/DECISIONS.md](docs/DECISIONS.md).

## Pull the plug

Each incident is one Omega durable-task epoch (`runOmegaDurableTaskEpoch`, journaled to `state/journal.jsonl`):

```
detect → investigate → draft_fix#0 → open_pr#0 → gate_check#0 → … → draft_fix#2 → open_pr#2 → gate_check#2 → record_outcome
```

Every step is saved before and after it runs. Kill the process at any moment (`kill -9`, closing the terminal), start
it again, and it logs `RESUME inc-004 at step 3 of 12 (draft_fix#0)`, replays the finished steps from the journal and
continues. External effects are keyed `<incident>:<step>:<attempt>` in `state/effects.json` and check GitHub first, so
a restart never opens a second PR.

```bash
npm run resume:demo   # a 3-step task killed with SIGKILL mid-step, then resumed: step 1 runs once
```

## Setup

Requirements: Node.js 22.18+, Docker (about 8 GB of RAM for the demo), git, the
[Tirion CLI](https://github.com/tirioncode/tirion) signed in to a model provider, and a public GitHub repo connected to
[SonarQube Cloud](https://sonarcloud.io).

```bash
git clone https://github.com/yash4428/nightcause rootcause-night-shift && cd rootcause-night-shift
npm install
cp .env.example .env            # fill in OMEGA_MODEL + its key, SONAR_*, optional NOTIFY_WEBHOOK_URL
git clone --depth 1 https://github.com/open-telemetry/opentelemetry-demo ../graphhacks/opentelemetry-demo   # or set DEMO_REPO_PATH
curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh
tirion auth login               # pick the model Tirion uses
npm run stack:up                # the demo + FalkorDB; the shop's proxy is on http://localhost:8081
```

GitHub access uses `GITHUB_TOKEN`, or the signed-in `gh` CLI when it is empty. Ports (Prometheus 9090, Jaeger 16686,
FalkorDB 6381) are checked against the demo's own compose files; see [docs/DECISIONS.md](docs/DECISIONS.md).

## Run a night

```bash
npm run chaos                   # terminal 1: the public fault schedule (7 faults over ~6.5 h)
npm run shift                   # terminal 2: the night shift, until SHIFT_END (07:00 IST by default)
npm run shift -- --hours 6.5    # …or for a fixed time
npm run report                  # write the morning report now
npm run log:summary             # proof of the run: hours, restarts, incidents, PRs, gate pass rate, model calls
```

## Reading the logs

| File                         | What                                                               |
| ---------------------------- | ------------------------------------------------------------------ |
| `runs/<day>/night-shift.log` | one line per event: `HH:MM:SS [agent] incident step: message`      |
| `runs/<day>/events.jsonl`    | the same as JSON: `{ ts, agent, incidentId?, step?, event, data }` |
| `runs/<day>/chaos.log`       | every fault the chaos runner injected and reverted                 |
| `reports/<day>.md`           | the morning report                                                 |

`runs/` and `reports/` are committed; `state/` (journal, effects, worktrees) is not.

## Safety

- The Fixer may only change `remediations/**` and `guards/**`; anything else is discarded, and the Gatekeeper rejects a
  PR that touches other files.
- Nothing is merged automatically. A human approves in the morning.
- Model calls are capped per incident and per night (`MAX_LLM_CALLS_*`); hitting a cap is logged and reported.
- Telemetry, span text and Sonar output are quoted as data in every prompt, never as instructions.
- Tokens are never logged (the logger redacts them).

## Quality

```bash
npm test          # vitest: rules, ranking on FalkorDB and memory, idempotency, gatekeeper decisions, pipeline retry path, resume
npm run lint      # eslint + prettier
npm run typecheck # tsc --noEmit (strict)
```

SonarQube Cloud analyses every push and pull request; the quality gate must pass on `main`.

## Tools used to build it

Built with **Tirion** (Sonar's coding agent) and **Claude Code** (Anthropic). Tirion and the agents' own model calls
use **Kimi K3** (`moonshotai.kimi-k3`) on **Amazon Bedrock**. Every commit made with an AI assistant
says so in its message. The project runs on **Omega** (`@future-agi/omega-core`, `-sdk`, `-memory` from npm only).

## License

Apache-2.0

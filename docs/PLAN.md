# Plan

RootCause Night Shift: five Omega agents watch the OpenTelemetry Demo overnight, find the root cause of each incident
through a FalkorDB dependency graph, ask Tirion for a remediation PR, hold the PR behind the SonarQube quality gate,
and write an honest morning report. Spec: the PRD (kept outside the repo). Decisions: [DECISIONS.md](DECISIONS.md).

## What the Omega packages give us (read from `@future-agi/omega-core` 1.8.0 and the omega repo, 20 Dec 2026)

| Need                                                                                                           | Omega piece                                                                                                                                                 | Where it is documented                                                    |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Per-incident pipeline that checkpoints every step and resumes after `kill -9` without repeating finished steps | `runOmegaDurableTaskEpoch` + `FileOmegaDurableTaskJournalStore` (`state/journal.jsonl`), recovery with `planOmegaDurableTaskRecovery` and `takeOverStepIds` | `docs/public-docs/orchestration/durable-runs.md` ("Journaled epochs")     |
| Agent runs that outlive the process (queued, claimed, stale recovery)                                          | `DurableRunController` + `DurableRunWorker` + `FileDurableRunStore` (`state/runs/`)                                                                         | same page; cookbook 39 shows the checkpoint-and-resume idea for workflows |
| Nightly schedule (Watcher tick, Reporter at shift end)                                                         | `DurableRunDueTaskScheduler` in-process (cookbook 41 drives the same scheduler through the `omega` CLI, which is not one of our allowed packages)           | `docs/public-docs/orchestration/scheduling-and-queues.md`, cookbook 41    |
| Running a coding-agent CLI (Tirion) as a supervised worker                                                     | `CommandSubagentRunner` / `SubagentSupervisor` with `createShellSubagentProfile` and a `LocalSandbox` that does not inherit the parent environment          | cookbook 52                                                               |
| LLM calls (Investigator explanation, Reporter narrative)                                                       | `runAgent` / `OmegaRuntime` with a `vendor:model` string from `OMEGA_MODEL`; `liveOrScripted` from `@future-agi/omega-core/testing` for keyless tests       | quickstart                                                                |

## Pipeline per incident (one durable epoch, `taskId = incident id`)

```
detect → investigate → draft_fix#0 → open_pr#0 → gate_check#0
                     → draft_fix#1 → open_pr#1 → gate_check#1     (only if gate #0 failed)
                     → draft_fix#2 → open_pr#2 → gate_check#2     (only if gate #1 failed)
                     → record_outcome
```

The retry loop is unrolled into fixed step ids (`MAX_FIX_RETRIES` + 1 rounds) so the epoch's step list is static and
every round is journaled on its own. A round whose previous gate passed records `skipped` and does nothing.

Side effects (branch, commit, push, PR, label, webhook) also carry the key `<incidentId>:<step>:<attempt>` in
`state/effects.json`, and every one checks GitHub first (does the branch / PR already exist?), so a re-driven step
never opens a second PR.

## Build order (from the PRD)

| Phase | Target       | Scope                                                                                                                         | Done when                                                                                                       |
| ----- | ------------ | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| P0    | 20 Dec night | Scaffold, Sonar connected, demo stack running, config + logger, Watcher, durable store, resume proven with a dummy 3-step run | `npm test` green; `npm run resume:demo` shows a `kill -9` mid-step 2 and a `RESUME` that does not repeat step 1 |
| P1    | 21 Dec       | Investigator + FalkorDB graph (memory fallback), Fixer through Tirion, PR creation, Gatekeeper loop, chaos runner             | one injected fault goes end to end to a draft PR with a gate result                                             |
| P2    | 21 Dec night | First full 6-hour run                                                                                                         | `npm run log:summary` shows ≥ 6 h; bug list written                                                             |
| P3    | 22 Dec       | Reporter + webhook, fixes, tests, README, ARCHITECTURE; second clean 6-hour run                                               | acceptance criteria 1–7                                                                                         |
| P4    | 23 Dec       | Commit final logs and report, demo video, submit                                                                              | submitted before 23 Dec 11:59 PM IST                                                                            |

## Open items that need a human

- Tirion: how to install it and authenticate (`tirion --help` must be read before the Fixer is written).
- SonarQube Cloud: organisation, project key and a token in `.env`; bind the GitHub repo.
- `OMEGA_MODEL` and its API key.
- `GITHUB_TOKEN` with `repo` scope for `yash4428/nightcause`.

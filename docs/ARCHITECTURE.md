# Architecture

```mermaid
flowchart LR
  subgraph demo["OpenTelemetry Demo (Docker Compose)"]
    shop["Astronomy Shop<br/>~20 services"] --> otel[OTel Collector]
    otel --> prom[(Prometheus<br/>span metrics)]
    otel --> jaeger[(Jaeger v2<br/>traces)]
    flagd[flagd]
  end
  chaos["chaos/runner.ts<br/>(separate process,<br/>public schedule)"] -- edits demo.flagd.json --> flagd

  subgraph shift["npm run shift (Omega)"]
    W[Watcher] -- Incident --> P{{"durable pipeline<br/>Omega journaled epoch<br/>state/journal.jsonl"}}
    P --> I[Investigator]
    I -- Diagnosis --> F[Fixer]
    F -- draft PR --> G[Gatekeeper]
    G -- "Sonar issues (gate failed)" --> F
    G -- outcome --> R[Reporter]
  end

  prom --> W
  jaeger --> I
  I <--> falkor[(FalkorDB<br/>service graph)]
  I -. model call .-> llm["OMEGA_MODEL<br/>(runAgent)"]
  F -- "tirion --prompt (Omega CommandSubagentRunner)" --> tirion[Tirion]
  F --> gh[GitHub draft PR]
  G <--> sonar[SonarQube Cloud]
  G --> gh
  R --> report["reports/&lt;day&gt;.md<br/>+ webhook"]
```

## How it works

1. **Watcher** (`src/agents/watcher*.ts`) reads per-service request rate, error rate and p95 from the collector's span
   metrics every `WATCH_INTERVAL_SEC`. Three explainable rules (errors > 5 %, p95 > 3× its 30-minute baseline, silent
   for 3 intervals) produce symptoms; one tick's symptoms become one `Incident`, merged into an open one on
   overlapping services within 15 minutes, closed after 3 healthy intervals. State: `state/watcher.json`.
2. **Durable pipeline** (`src/workflow/incident-pipeline.ts`, `durable.ts`): one Omega durable-task epoch per incident,
   journaled to `state/journal.jsonl`. Every step is saved before and after it runs; after a crash, finished steps
   replay from the journal, the interrupted one runs again, and a `RESUME` line says where it picked up.
3. **Investigator** (`src/agents/investigator.ts`, `src/graph/`) pairs Jaeger spans into `(:Service)-[:CALLS]->` edges in
   FalkorDB (in-memory fallback, logged) and picks the root with deterministic Cypher walks: the unhealthy service none
   of whose dependencies is unhealthy, ranked by badness × affected dependents. The model only explains it and may
   lower confidence.
4. **Fixer** (`src/agents/fixer.ts`) runs Tirion headless as an Omega supervised worker (cookbook 52) in a git worktree
   on `rootcause/<incident>`, keeps only changes under `remediations/` and `guards/`, runs the guard tests, commits,
   pushes and opens a draft PR. **Gatekeeper** (`src/agents/gatekeeper.ts`) waits for SonarQube Cloud's gate on that
   exact commit: pass → ready for review + `rootcause:gate-passed`; fail → Sonar's issues back to Tirion (max 2 retries);
   then `rootcause:needs-human`. Nothing is ever merged.
5. **Reporter** (`src/agents/reporter.ts`) builds the morning report only from the night's logs, chaos log and Sonar's
   view of main, leading with what went wrong. `npm run log:summary` prints the proof of the unattended run.

## Idempotency

Every external effect (push, PR, label, comment) has the key `<incidentId>:<step>:<attempt>` in `state/effects.json`
and checks GitHub first (an open PR for the branch already exists?), so a step re-driven after `kill -9` never opens
a second PR. Tirion runs under a named session (`rootcause-<incident>-a<attempt>`) and resumes it with
`--resume-existing` when the same step runs again.

## Omega pieces used

| Omega                                                                                          | Where                                    |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `runOmegaDurableTaskEpoch`, `FileOmegaDurableTaskJournalStore`, `planOmegaDurableTaskRecovery` | `src/workflow/durable.ts`                |
| `runAgent`, `createProviderFromModel`                                                          | `src/integrations/llm.ts` (Investigator) |
| `CommandSubagentRunner`, `createShellSubagentProfile`, `LocalSandbox`                          | `src/integrations/tirion.ts` (Fixer)     |
| `scriptedModel` (`@future-agi/omega-core/testing`)                                             | keyless tests                            |

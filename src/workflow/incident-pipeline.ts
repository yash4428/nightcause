/**
 * One durable run per incident (an Omega journaled epoch, see durable.ts):
 *
 *   detect → investigate → draft_fix#0 → open_pr#0 → gate_check#0
 *                        → draft_fix#1 → open_pr#1 → gate_check#1   (only if gate #0 failed)
 *                        → …up to MAX_FIX_RETRIES…
 *                        → record_outcome
 *
 * The fix/gate loop is unrolled so every attempt is its own journaled step; a round that is not needed records
 * `{ skipped: true }` and does nothing. After a crash, finished steps replay from the journal and the interrupted
 * one runs again (its side effects are guarded by the effects ledger), and the runner logs a RESUME line.
 */
import type { JsonValue } from "@future-agi/omega-core";
import { investigate, type InvestigatorDeps } from "../agents/investigator.js";
import { draftFix, openPr, type FixerDeps } from "../agents/fixer.js";
import { checkGate, type GatekeeperDeps } from "../agents/gatekeeper.js";
import type { PullRequestRef } from "../integrations/github.js";
import type { AgentName, Logger } from "../log/logger.js";
import type { Diagnosis, GateResult, Incident, Remediation } from "../types.js";
import { runPipeline, type PipelineResult, type PipelineStep } from "./durable.js";
import type { OmegaDurableTaskJournalStore } from "@future-agi/omega-core";

export type Outcome =
  "passed-first-try" | "passed-after-retry" | "needs-human" | "rejected" | "no-remediation" | "failed";

export interface IncidentOutcome {
  incidentId: string;
  outcome: Outcome;
  rootService?: string;
  confidence?: string;
  prNumber?: number;
  prUrl?: string;
  attempts: number;
  reason?: string;
}

export interface PipelineDeps {
  journal: OmegaDurableTaskJournalStore;
  logger: Logger;
  maxRetries: number;
  investigator: Omit<InvestigatorDeps, "onNote">;
  fixer: Omit<FixerDeps, "onNote">;
  gatekeeper: Omit<GatekeeperDeps, "onNote">;
}

const json = (v: unknown): JsonValue => JSON.parse(JSON.stringify(v)) as JsonValue;
const SKIP = { skipped: true } as const;
const isSkip = (v: unknown) =>
  typeof v === "object" && v !== null && (v as { skipped?: boolean }).skipped === true;

export function stepIds(maxRetries: number): string[] {
  const ids = ["detect", "investigate"];
  for (let k = 0; k <= maxRetries; k++) ids.push(`draft_fix#${k}`, `open_pr#${k}`, `gate_check#${k}`);
  ids.push("record_outcome");
  return ids;
}

export function outcomeOf(
  incidentId: string,
  prior: Readonly<Record<string, JsonValue>>,
  maxRetries: number,
): IncidentOutcome {
  const d = prior.investigate as unknown as Diagnosis | undefined;
  const base = { incidentId, rootService: d?.rootService, confidence: d?.confidence };
  let lastPr: PullRequestRef | undefined;
  for (let k = 0; k <= maxRetries; k++) {
    const draft = prior[`draft_fix#${k}`];
    if (isSkip(draft)) break;
    const rem = draft as unknown as Remediation | undefined;
    if (!rem || rem.files.length === 0) {
      return {
        ...base,
        outcome: "no-remediation",
        attempts: k + 1,
        reason: rem?.summary ?? "no files written",
      };
    }
    lastPr = (prior[`open_pr#${k}`] as unknown as PullRequestRef | undefined) ?? lastPr;
    const gate = prior[`gate_check#${k}`] as unknown as GateResult | undefined;
    const pr = lastPr ? { prNumber: lastPr.number, prUrl: lastPr.url } : {};
    if (gate?.status === "passed") {
      return {
        ...base,
        ...pr,
        outcome: k === 0 ? "passed-first-try" : "passed-after-retry",
        attempts: k + 1,
      };
    }
    if (gate?.status === "rejected")
      return { ...base, ...pr, outcome: "rejected", attempts: k + 1, reason: gate.reason };
    if (gate?.reason) return { ...base, ...pr, outcome: "needs-human", attempts: k + 1, reason: gate.reason };
  }
  return { ...base, outcome: "needs-human", attempts: maxRetries + 1, reason: "gate never passed" };
}

export function buildSteps(incident: Incident, deps: PipelineDeps): PipelineStep[] {
  const note = (agent: AgentName, step: string) => (message: string) =>
    deps.logger.log({ agent, event: "note", message, incidentId: incident.id, step });
  const steps: PipelineStep[] = [
    { id: "detect", run: () => json(incident) },
    {
      id: "investigate",
      run: async () =>
        json(
          await investigate(incident, { ...deps.investigator, onNote: note("investigator", "investigate") }),
        ),
    },
  ];
  for (let k = 0; k <= deps.maxRetries; k++) {
    steps.push(
      {
        id: `draft_fix#${k}`,
        run: async ({ prior }) => {
          const prevGate =
            k > 0 ? (prior[`gate_check#${k - 1}`] as unknown as GateResult | undefined) : undefined;
          if (k > 0 && (isSkip(prevGate) || prevGate?.status !== "failed" || prevGate.reason)) return SKIP;
          const d = prior.investigate as unknown as Diagnosis;
          const r = await draftFix(d, k, prevGate?.issues ?? [], {
            ...deps.fixer,
            onNote: note("fixer", `draft_fix#${k}`),
          });
          return json(r);
        },
      },
      {
        id: `open_pr#${k}`,
        run: async ({ prior }) => {
          const r = prior[`draft_fix#${k}`] as unknown as Remediation;
          if (isSkip(r) || r.files.length === 0) return SKIP;
          const d = prior.investigate as unknown as Diagnosis;
          return json(await openPr(d, r, { ...deps.fixer, onNote: note("fixer", `open_pr#${k}`) }));
        },
      },
      {
        id: `gate_check#${k}`,
        run: async ({ prior }) => {
          const pr = prior[`open_pr#${k}`] as unknown as PullRequestRef;
          if (isSkip(pr)) return SKIP;
          const g = await checkGate(pr, k, incident.id, {
            ...deps.gatekeeper,
            onNote: note("gatekeeper", `gate_check#${k}`),
          });
          return json(g);
        },
      },
    );
  }
  steps.push({
    id: "record_outcome",
    run: ({ prior }) => json(outcomeOf(incident.id, prior, deps.maxRetries)),
  });
  return steps;
}

export async function runIncident(
  incident: Incident,
  deps: PipelineDeps,
): Promise<{ run: PipelineResult; outcome?: IncidentOutcome }> {
  const log = deps.logger.for("shift");
  const steps = buildSteps(incident, deps);
  const total = steps.length;
  const run = await runPipeline(deps.journal, incident.id, steps, {
    onResume: (r) =>
      log(
        "RESUME",
        `RESUME ${incident.id} at step ${r.index} of ${r.total} (${r.stepId}); already done: ${r.completed.join(", ") || "none"}`,
        {
          incidentId: incident.id,
          step: r.stepId,
          data: { index: r.index, total: r.total, completed: r.completed },
        },
      ),
    onStepStart: (id, i) =>
      log("step.start", `step ${i}/${total} ${id} started`, { incidentId: incident.id, step: id }),
    onStepEnd: (id, i, replayed) =>
      log("step.end", `step ${i}/${total} ${id} ${replayed ? "replayed from the journal" : "done"}`, {
        incidentId: incident.id,
        step: id,
      }),
  });
  const outcome = run.results.record_outcome as unknown as IncidentOutcome | undefined;
  if (run.status === "failed") {
    log("pipeline.failed", `pipeline stopped at ${run.failedStep}: ${run.error}`, {
      incidentId: incident.id,
      step: run.failedStep,
    });
  } else if (outcome) {
    log(
      "outcome",
      `${incident.id}: ${outcome.outcome}${outcome.prUrl ? ` (${outcome.prUrl})` : ""}${outcome.reason ? `: ${outcome.reason}` : ""}`,
      {
        incidentId: incident.id,
        data: { ...outcome },
      },
    );
  }
  return { run, outcome };
}

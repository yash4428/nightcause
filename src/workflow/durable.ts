/**
 * Durable pipeline runner on Omega's journaled durable-task epochs (`runOmegaDurableTaskEpoch`).
 *
 * Each step is journaled as `started` before it runs and `succeeded` after, in a JSONL journal under state/.
 * Run the same task again after a crash and finished steps replay from the journal (their handler is not called);
 * the step that was in flight runs again with the same idempotency key. Before re-driving, the runner asks
 * `planOmegaDurableTaskRecovery` where the task stopped and logs a RESUME line.
 */
import {
  FileOmegaDurableTaskJournalStore,
  planOmegaDurableTaskRecovery,
  runOmegaDurableTaskEpoch,
  type JsonValue,
  type OmegaDurableTaskJournalStore,
} from "@future-agi/omega-core";

export interface PipelineStepContext {
  taskId: string;
  stepId: string;
  /** 1-based position in the pipeline. */
  index: number;
  /** Omega's journal key for this step; pass it to external systems that accept one. */
  idempotencyKey: string;
  /** Results of earlier steps (run now or replayed), by step id. */
  prior: Readonly<Record<string, JsonValue>>;
}

export interface PipelineStep {
  id: string;
  run: (ctx: PipelineStepContext) => Promise<JsonValue> | JsonValue;
}

export interface ResumeInfo {
  /** Step that will run next (the one interrupted, or the first not yet journaled). */
  stepId: string;
  index: number;
  total: number;
  completed: string[];
}

export interface PipelineHooks {
  onResume?: (info: ResumeInfo) => void;
  onStepStart?: (stepId: string, index: number) => void;
  onStepEnd?: (stepId: string, index: number, replayed: boolean) => void;
}

export interface PipelineResult {
  status: "succeeded" | "failed";
  results: Record<string, JsonValue>;
  replayed: string[];
  ran: string[];
  failedStep?: string;
  error?: string;
  resumed?: ResumeInfo;
}

/** One epoch per task: the task id names the incident, and re-runs of it continue the same epoch. */
const EPOCH = "main";

export function openJournal(file: string): OmegaDurableTaskJournalStore {
  return new FileOmegaDurableTaskJournalStore(file);
}

/** Where a task stopped, or undefined if it has not started or already finished. */
export async function findResumePoint(
  journal: OmegaDurableTaskJournalStore,
  taskId: string,
  stepIds: string[],
): Promise<{ info?: ResumeInfo; takeOver: string[]; failedStep?: string }> {
  const plan = await planOmegaDurableTaskRecovery({
    taskId,
    epochId: EPOCH,
    journal,
    expectedStepIds: stepIds,
    // The caller has just started this process, so any step left "started" belongs to a dead process.
    staleAfterMs: 0,
  });
  // A failed step is final in its epoch (Omega refuses to restart it). Steps retry transient errors themselves.
  if (plan.failedStepIds.length > 0) return { takeOver: [], failedStep: plan.failedStepIds[0] };
  if (plan.decision === "start" || plan.decision === "terminal" || !plan.nextStepId) {
    return { takeOver: [] };
  }
  const index = stepIds.indexOf(plan.nextStepId) + 1;
  return {
    info: { stepId: plan.nextStepId, index, total: stepIds.length, completed: [...plan.completedStepIds] },
    takeOver: [...plan.unsafeStartedStepIds, ...plan.staleStartedStepIds],
  };
}

export async function runPipeline(
  journal: OmegaDurableTaskJournalStore,
  taskId: string,
  steps: PipelineStep[],
  hooks: PipelineHooks = {},
): Promise<PipelineResult> {
  const stepIds = steps.map((s) => s.id);
  const { info, takeOver, failedStep } = await findResumePoint(journal, taskId, stepIds);
  if (failedStep) {
    return {
      status: "failed",
      results: {},
      replayed: [],
      ran: [],
      failedStep,
      error: "failed in an earlier run",
    };
  }
  if (info) {
    hooks.onResume?.(info);
    // Steps finished before the crash replay from the journal; report them in order, before anything runs.
    for (const id of info.completed) hooks.onStepEnd?.(id, stepIds.indexOf(id) + 1, true);
  }

  const ran: string[] = [];
  const receipt = await runOmegaDurableTaskEpoch({
    taskId,
    epochId: EPOCH,
    journal,
    takeOverStepIds: [...new Set(takeOver)],
    steps: steps.map((step, i) => ({
      stepId: step.id,
      stepKind: "activity" as const,
      handler: async (ctx) => {
        hooks.onStepStart?.(step.id, i + 1);
        ran.push(step.id);
        const result = await step.run({
          taskId,
          stepId: step.id,
          index: i + 1,
          idempotencyKey: ctx.idempotencyKey,
          prior: ctx.priorResults,
        });
        hooks.onStepEnd?.(step.id, i + 1, false);
        return { result };
      },
    })),
  });

  const results: Record<string, JsonValue> = {};
  const replayed: string[] = [];
  for (const s of receipt.steps) {
    if (s.result !== undefined) results[s.stepId] = s.result;
    if (s.replayed) replayed.push(s.stepId);
  }
  const failed = receipt.steps.find((s) => s.status === "failed");
  return {
    status: receipt.status,
    results,
    replayed,
    ran,
    ...(failed ? { failedStep: failed.stepId, error: failed.error ?? "step failed" } : {}),
    ...(info ? { resumed: info } : {}),
  };
}

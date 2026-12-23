/**
 * Gatekeeper agent: holds each remediation PR until SonarQube Cloud's quality gate passes on its latest commit.
 *
 *   files outside remediations/ or guards/  → reject (label needs-human; the Fixer's allowlist was bypassed)
 *   gate OK                                  → mark ready for review + label rootcause:gate-passed
 *   gate ERROR, retries left                 → hand Sonar's issues back to the Fixer (another Tirion attempt)
 *   gate ERROR, retries used up              → label rootcause:needs-human with the reason
 *   no analysis of the latest commit in time → needs-human ("gate result never arrived")
 * Never merges. The decision is a pure function (`decide`) so every branch is unit-tested.
 */
import { isAllowed } from "./fixer.js";
import type { GitHubApi, PullRequestRef } from "../integrations/github.js";
import type { SonarApi, SonarGate } from "../integrations/sonar.js";
import { effectKey, type EffectsStore } from "../state/effects.js";
import type { GateResult, GateStatus, SonarIssue } from "../types.js";

export const LABEL_PASSED = "rootcause:gate-passed";
export const LABEL_HUMAN = "rootcause:needs-human";

export type GateDecision =
  | { action: "ready" }
  | { action: "retry"; issues: SonarIssue[] }
  | { action: "needs-human"; reason: string }
  | { action: "reject"; reason: string };

export interface DecideInput {
  files: string[];
  gate: SonarGate | "TIMEOUT";
  issues: SonarIssue[];
  attempt: number;
  maxRetries: number;
}

export function decide(i: DecideInput): GateDecision {
  const outside = i.files.filter((f) => !isAllowed(f));
  if (outside.length > 0)
    return { action: "reject", reason: `touches files outside the allowlist: ${outside.join(", ")}` };
  if (i.gate === "OK") return { action: "ready" };
  if (i.gate === "TIMEOUT" || i.gate === "NONE") {
    return {
      action: "needs-human",
      reason: "SonarQube Cloud never reported a gate result for the latest commit",
    };
  }
  // WARN is treated as a failure: the event's gate must pass, not merely warn.
  if (i.attempt < i.maxRetries) return { action: "retry", issues: i.issues };
  return {
    action: "needs-human",
    reason: `quality gate still ${i.gate} after ${i.attempt + 1} attempt(s); ${i.issues.length} open issue(s)`,
  };
}

export interface GatekeeperDeps {
  sonar: SonarApi;
  github: GitHubApi;
  effects: EffectsStore;
  maxRetries: number;
  /** How long to wait for SonarQube Cloud to analyse the PR's latest commit. */
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onNote?: (message: string) => void;
}

const statusOf = (d: GateDecision): GateStatus =>
  d.action === "ready" ? "passed" : d.action === "reject" ? "rejected" : "failed";

/** Wait until SonarQube Cloud has analysed `sha` for this PR, then read its gate. */
export async function awaitGate(pr: PullRequestRef, deps: GatekeeperDeps): Promise<SonarGate | "TIMEOUT"> {
  if (deps.sonar.configured === false) return "NONE";
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (deps.waitMs ?? 20 * 60_000);
  for (;;) {
    try {
      const analysed = await deps.sonar.analysedCommit(pr.number);
      if (analysed === pr.headSha) {
        const gate = await deps.sonar.gate({ pullRequest: pr.number });
        if (gate && gate !== "NONE") return gate;
      }
    } catch (err) {
      deps.onNote?.(`SonarQube Cloud read failed, will retry: ${(err as Error).message}`);
    }
    if (Date.now() >= deadline) return "TIMEOUT";
    await sleep(deps.pollMs ?? 30_000);
  }
}

export async function checkGate(
  pr: PullRequestRef,
  attempt: number,
  incidentId: string,
  deps: GatekeeperDeps,
): Promise<GateResult> {
  const note = deps.onNote ?? (() => undefined);
  const files = await deps.github.prFiles(pr.number);
  const gate = await awaitGate(pr, deps);
  const issues =
    gate === "OK" || gate === "TIMEOUT" ? [] : await deps.sonar.issues({ pullRequest: pr.number });
  const decision = decide({ files, gate, issues, attempt, maxRetries: deps.maxRetries });
  note(
    `PR #${pr.number} attempt ${attempt + 1}: gate ${gate}, ${issues.length} issue(s) → ${decision.action}`,
  );

  if (decision.action === "ready") {
    await deps.effects.once(effectKey(incidentId, "mark_ready", attempt), async () => {
      await deps.github.markReady(pr);
      await deps.github.addLabel(pr.number, LABEL_PASSED);
      return true;
    });
  } else if (decision.action === "needs-human" || decision.action === "reject") {
    await deps.effects.once(effectKey(incidentId, "needs_human", attempt), async () => {
      await deps.github.addLabel(pr.number, LABEL_HUMAN);
      await deps.github.comment(pr.number, `NightCause Gatekeeper: this needs a human. ${decision.reason}`);
      return true;
    });
  }
  return {
    incidentId,
    prNumber: pr.number,
    attempt,
    status: statusOf(decision),
    issues,
    ...(decision.action === "needs-human" || decision.action === "reject" ? { reason: decision.reason } : {}),
  };
}

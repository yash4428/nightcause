/**
 * Fixer agent: Diagnosis (+ Sonar issues on a retry) → a remediation on branch `rootcause/<incident>` → a draft PR.
 *
 * draftFix: worktree → Tirion writes `remediations/<id>/RUNBOOK.md` and a guard in `guards/services/` with tests →
 *           anything outside the allowlist is discarded → the guard tests run → local commit.
 * openPr:   push → find the branch's open PR or open a draft one (body: diagnosis, evidence, blast radius).
 * Never merges. Every external effect is keyed `<incident>:<step>:<attempt>` in the effects ledger and checks GitHub
 * first, so a re-driven step after a crash cannot open a second PR.
 */
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GitHubApi, PullRequestRef } from "../integrations/github.js";
import { branchFor, changedFiles, discard, ensureWorktree, git, pushBranch } from "../integrations/git.js";
import { quoted } from "../integrations/llm.js";
import type { TirionRunner } from "../integrations/tirion.js";
import { effectKey, type EffectsStore } from "../state/effects.js";
import type { Diagnosis, Remediation, SonarIssue } from "../types.js";

const exec = promisify(execFile);

export const ALLOWED_PREFIXES = ["remediations/", "guards/"] as const;
export const isAllowed = (path: string) => ALLOWED_PREFIXES.some((p) => path.startsWith(p));
export const outsideAllowlist = (paths: string[]) => paths.filter((p) => !isAllowed(p));

export interface FixerDeps {
  repoRoot: string;
  worktreesDir: string;
  tirionBin: string;
  runTirion: TirionRunner;
  github: GitHubApi;
  effects: EffectsStore;
  onNote?: (message: string) => void;
  /** Runs the worktree's guard and remediation tests; injectable for unit tests. */
  runTests?: (dir: string, incidentId: string) => Promise<{ passed: boolean; summary: string }>;
}

export function fixPrompt(d: Diagnosis, attempt: number, issues: SonarIssue[] = []): string {
  const parts = [
    `You are the Fixer on an overnight incident crew for the OpenTelemetry Demo shop. Incident ${d.incidentId}.`,
    `Root-cause service: ${d.rootService} (confidence ${d.confidence}). Blast radius: ${d.blastRadius.join(", ") || "none"}.`,
    quoted("Diagnosis reasoning", d.reasoning.join("\n")),
    quoted("Evidence from telemetry", d.evidence.join("\n")),
    `Write a remediation, changing ONLY files under remediations/ and guards/:`,
    `1. remediations/${d.incidentId}/RUNBOOK.md with sections: What happened, How to confirm it, Short-term mitigation, Rollback.`,
    `2. guards/services/${d.rootService}.ts exporting \`export const guard: ServiceGuard\` (import type { ServiceGuard } from "../policy.js")`,
    `   with a health check, alert rules and call policies (timeout, retry, circuit breaker) that would catch or contain this failure.`,
    `   If the file already exists, tighten it instead of replacing unrelated rules.`,
    `3. guards/services/${d.rootService}.test.ts (vitest) asserting validateGuard(guard) is empty and that the new alert fires for the observed values.`,
    `Run \`npx vitest run guards\` and make it pass. Keep the code simple, typed (no any), with no duplicated blocks and no secrets.`,
    `Do not touch src/, tests/, package.json, CI, or any other path. Do not merge or push.`,
  ];
  if (attempt > 0) {
    parts.push(
      `This is attempt ${attempt + 1}. The SonarQube quality gate FAILED on the previous attempt. Fix these issues:`,
      quoted(
        "SonarQube issues",
        issues
          .map((i) => `${i.severity} ${i.rule} ${i.component}:${i.line ?? "-"} ${i.message}`)
          .join("\n") || "(none listed)",
      ),
    );
  }
  return parts.join("\n");
}

async function defaultRunTests(dir: string): Promise<{ passed: boolean; summary: string }> {
  try {
    const { stdout } = await exec("npx", ["vitest", "run", "guards", "remediations", "--reporter=dot"], {
      cwd: dir,
      timeout: 5 * 60_000,
    });
    return { passed: true, summary: stdout.trim().split("\n").slice(-3).join(" ") };
  } catch (err) {
    const out = String((err as { stdout?: string }).stdout ?? (err as Error).message);
    return { passed: false, summary: out.trim().split("\n").slice(-5).join(" ").slice(0, 400) };
  }
}

export async function draftFix(
  d: Diagnosis,
  attempt: number,
  issues: SonarIssue[],
  deps: FixerDeps,
): Promise<
  Remediation & { testsPassed: boolean; tirion: { ok: boolean; sessionId: string; exitCode: number } }
> {
  const note = deps.onNote ?? (() => undefined);
  const dir = await ensureWorktree(deps.repoRoot, deps.worktreesDir, d.incidentId);
  const sessionId = `rootcause-${d.incidentId}-a${attempt}`;
  note(`asking Tirion (session ${sessionId}) for a remediation in ${dir}`);
  const run = await deps.runTirion(fixPrompt(d, attempt, issues), {
    bin: deps.tirionBin,
    cwd: dir,
    sessionId,
  });
  note(
    `Tirion ${run.ok ? "finished" : `stopped (${run.status}, exit ${run.exitCode})`} after ${Math.round(run.durationMs / 1000)} s`,
  );

  const changed = await changedFiles(dir);
  const blocked = outsideAllowlist(changed);
  if (blocked.length > 0) {
    // Committed changes outside the allowlist would survive `discard`; reset them to origin/main.
    for (const f of blocked) await git(dir, ["checkout", "origin/main", "--", f]).catch(() => undefined);
    await discard(dir, blocked);
    note(`discarded ${blocked.length} change(s) outside remediations/ and guards/: ${blocked.join(", ")}`);
  }
  const files = (await changedFiles(dir)).filter(isAllowed);
  const runbook = existsSync(join(dir, "remediations", d.incidentId, "RUNBOOK.md"));
  const tests = await (deps.runTests ?? defaultRunTests)(dir, d.incidentId);
  note(`guard tests ${tests.passed ? "pass" : "FAIL"}: ${tests.summary}`);

  const summary = [
    run.ok ? "Tirion wrote the remediation" : `Tirion did not finish (${run.status})`,
    runbook ? "runbook present" : "RUNBOOK.md missing",
    `${files.length} file(s)`,
    tests.passed ? "tests pass" : "tests fail",
  ].join("; ");
  if (files.length > 0) {
    await git(dir, ["add", "-A", "--", "remediations", "guards"]);
    const staged = await git(dir, ["diff", "--cached", "--name-only"]);
    if (staged)
      await git(dir, [
        "commit",
        "-q",
        "-m",
        `fix(${d.rootService}): remediation for ${d.incidentId} (attempt ${attempt + 1})\n\n${summary}`,
      ]);
  }
  return {
    incidentId: d.incidentId,
    attempt,
    branch: branchFor(d.incidentId),
    files,
    summary,
    testsPassed: tests.passed,
    tirion: { ok: run.ok, sessionId, exitCode: run.exitCode },
  };
}

export function prBody(d: Diagnosis, r: Remediation): string {
  return [
    `## RootCause Night Shift: ${d.incidentId}`,
    ``,
    `**Root cause:** \`${d.rootService}\` (confidence: ${d.confidence})`,
    `**Blast radius:** ${d.blastRadius.map((s) => `\`${s}\``).join(", ") || "none"}`,
    ``,
    `### Why`,
    ...d.reasoning.map((l) => `- ${l}`),
    ``,
    `### Evidence`,
    ...d.evidence.map((l) => `- ${l.replaceAll("`", "'")}`),
    ``,
    `### This change (attempt ${r.attempt + 1})`,
    r.summary,
    ...r.files.map((f) => `- \`${f}\``),
    ``,
    `Written by Tirion for the Fixer agent. Held as a draft until the SonarQube quality gate passes; never merged`,
    `automatically. Incidents on this demo shop are injected on a public schedule (chaos/schedule.yaml).`,
  ].join("\n");
}

export async function openPr(d: Diagnosis, r: Remediation, deps: FixerDeps): Promise<PullRequestRef> {
  const dir = await ensureWorktree(deps.repoRoot, deps.worktreesDir, d.incidentId);
  const branch = branchFor(d.incidentId);
  // Pushing the same commits twice is harmless, so a push is not skipped on replay: the ledger only records it.
  const sha = await pushBranch(dir, branch);
  deps.effects.record(effectKey(d.incidentId, "push", r.attempt), sha, "ran");
  const { result, via } = await deps.effects.once(
    effectKey(d.incidentId, "open_pr", r.attempt),
    async () => {
      const existing = await deps.github.findOpenPr(branch);
      if (existing) {
        await deps.github.updateBody(existing.number, prBody(d, r));
        return existing;
      }
      return deps.github.openDraftPr(
        branch,
        `RootCause: ${d.rootService} remediation for ${d.incidentId}`,
        prBody(d, r),
      );
    },
    // The ledger may have missed a PR opened just before a crash: GitHub is the source of truth.
    r.attempt === 0 ? () => deps.github.findOpenPr(branch) : undefined,
  );
  deps.onNote?.(
    `PR #${result.number} ${via === "ran" ? "opened/updated" : `already there (${via})`}: ${result.url}`,
  );
  // The gate must be read for exactly the commit we pushed (GitHub's view of the head can lag behind a push).
  return { ...result, headSha: sha };
}

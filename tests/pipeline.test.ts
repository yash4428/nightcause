import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { describe, expect, it } from "vitest";
import { MemoryGraphStore } from "../src/graph/memory-store.js";
import type { GitHubApi, PullRequestRef } from "../src/integrations/github.js";
import { Budget, OmegaLlm } from "../src/integrations/llm.js";
import type { SonarApi } from "../src/integrations/sonar.js";
import type { Fetch } from "../src/integrations/telemetry.js";
import type { TirionRunner } from "../src/integrations/tirion.js";
import { Logger } from "../src/log/logger.js";
import { EffectsStore } from "../src/state/effects.js";
import type { Incident } from "../src/types.js";
import { openJournal } from "../src/workflow/durable.js";
import { outcomeOf, runIncident, stepIds } from "../src/workflow/incident-pipeline.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

function repo() {
  const root = mkdtempSync(join(tmpdir(), "pipe-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  sh(root, "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "clone", "-q", origin, work);
  sh(work, "config", "user.email", "t@example.com");
  sh(work, "config", "user.name", "test");
  writeFileSync(join(work, "README.md"), "x\n");
  mkdirSync(join(work, "node_modules"));
  writeFileSync(join(work, ".gitignore"), "node_modules\n");
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", "init");
  sh(work, "push", "-q", "origin", "main");
  return { root, work };
}

const span = (svc: string, id: string, parent: string, kind: number, err = false) => ({
  resource: { attributes: [{ key: "service.name", value: { stringValue: svc } }] },
  scopeSpans: [
    {
      spans: [
        {
          traceId: "t",
          spanId: id,
          parentSpanId: parent,
          name: "op",
          kind,
          startTimeUnixNano: "0",
          endTimeUnixNano: "1000000",
          status: err ? { code: 2, message: "boom" } : {},
        },
      ],
    },
  ],
});
const jaeger = (async () =>
  new Response(
    JSON.stringify({
      result: {
        resourceSpans: [
          span("checkout", "a", "", 2, true),
          span("checkout", "b", "a", 3),
          span("payment", "c", "b", 2, true),
        ],
      },
    }),
  )) as unknown as Fetch;

const incident: Incident = {
  id: "inc-001",
  startedAt: "2026-12-21T20:00:00Z",
  affectedServices: ["checkout", "payment"],
  symptoms: ["checkout", "payment"].map((service) => ({
    service,
    kind: "error_rate" as const,
    value: 0.6,
    threshold: 0.05,
    observedAt: "2026-12-21T20:00:00Z",
  })),
  evidence: ["payment error_rate=0.6 (threshold 0.05)"],
  status: "open",
  healthyIntervals: 0,
};

describe("incident pipeline (integration, real git, scripted Tirion/GitHub/Sonar)", () => {
  it("fails the gate first, retries with Sonar's issues, then passes; one PR, never merged", async () => {
    const { root, work } = repo();
    const prompts: string[] = [];
    const tirion: TirionRunner = async (task, o) => {
      prompts.push(task);
      const attempt = prompts.length;
      mkdirSync(join(o.cwd, "remediations", "inc-001"), { recursive: true });
      mkdirSync(join(o.cwd, "guards", "services"), { recursive: true });
      writeFileSync(join(o.cwd, "remediations", "inc-001", "RUNBOOK.md"), `# inc-001\nattempt ${attempt}\n`);
      writeFileSync(join(o.cwd, "guards", "services", "payment.ts"), `export const v = ${attempt};\n`);
      writeFileSync(join(o.cwd, "README.md"), "Tirion strayed outside the allowlist\n");
      return {
        ok: true,
        exitCode: 0,
        status: "succeeded",
        durationMs: 5,
        sessionId: o.sessionId,
        answer: "done",
        stderrTail: "",
      };
    };

    const opened: PullRequestRef[] = [];
    const events: string[] = [];
    let head = "";
    const github: GitHubApi = {
      findOpenPr: async () => opened[0] && { ...opened[0], headSha: head },
      openDraftPr: async () => {
        const pr = {
          number: 1,
          url: "https://github.com/o/r/pull/1",
          draft: true,
          nodeId: "N1",
          headSha: head,
        };
        opened.push(pr);
        return pr;
      },
      updateBody: async () => void events.push("body-updated"),
      prFiles: async () =>
        sh(join(root, "worktrees", "inc-001"), "diff", "--name-only", "origin/main...HEAD")
          .trim()
          .split("\n"),
      addLabel: async (_n, l) => void events.push(`label ${l}`),
      markReady: async () => void events.push("ready"),
      comment: async () => void events.push("comment"),
    };
    let gateCalls = 0;
    const sonar: SonarApi = {
      analysedCommit: async () => (head = sh(join(root, "worktrees", "inc-001"), "rev-parse", "HEAD").trim()),
      gate: async () => (++gateCalls === 1 ? "ERROR" : "OK"),
      issues: async () => [
        {
          key: "k1",
          rule: "typescript:S1481",
          severity: "MINOR",
          message: "Remove unused v",
          component: "guards/services/payment.ts",
          line: 1,
        },
      ],
    };

    const logger = new Logger({ runsDir: join(root, "runs"), timeZone: "Asia/Kolkata" });
    const effects = new EffectsStore(join(root, "state", "effects.json"));
    const model = scriptedModel({
      id: "scripted-inv",
      turns: ['{"reasoning":["payment fails"],"confidence":"high"}'],
    });
    const { run, outcome } = await runIncident(incident, {
      journal: openJournal(join(root, "state", "journal.jsonl")),
      logger,
      maxRetries: 2,
      investigator: {
        graph: new MemoryGraphStore(),
        jaegerUrl: "http://j",
        llm: new OmegaLlm(
          "",
          new Budget(join(root, "state", "budget.json"), { perIncident: 20, perNight: 300 }, "n"),
          model,
        ),
        fetch: jaeger,
      },
      fixer: {
        repoRoot: work,
        worktreesDir: join(root, "worktrees"),
        tirionBin: "tirion",
        runTirion: tirion,
        github,
        effects,
        runTests: async () => ({ passed: true, summary: "1 passed" }),
      },
      gatekeeper: { sonar, github, effects, maxRetries: 2, sleep: async () => undefined },
    });

    expect({ status: run.status, step: run.failedStep, error: run.error }).toMatchObject({
      status: "succeeded",
    });
    expect(outcome).toMatchObject({
      outcome: "passed-after-retry",
      rootService: "payment",
      attempts: 2,
      prNumber: 1,
    });
    expect(opened).toHaveLength(1); // the retry updated the same PR
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("MINOR typescript:S1481 guards/services/payment.ts:1 Remove unused v");
    expect(events).toEqual(["body-updated", "ready", "label rootcause:gate-passed"]);
    // The stray README edit never reached the branch
    const files = sh(join(root, "worktrees", "inc-001"), "diff", "--name-only", "origin/main...HEAD")
      .trim()
      .split("\n");
    expect(files.sort()).toEqual(["guards/services/payment.ts", "remediations/inc-001/RUNBOOK.md"]);
    // The third round was not needed
    expect(run.results["draft_fix#2"]).toEqual({ skipped: true });

    // Running the same incident again replays everything from the journal and touches nothing.
    const again = await runIncident(incident, {
      journal: openJournal(join(root, "state", "journal.jsonl")),
      logger,
      maxRetries: 2,
      investigator: {
        graph: new MemoryGraphStore(),
        jaegerUrl: "http://j",
        llm: { ask: async () => ({ ok: false, reason: "x" }) },
        fetch: jaeger,
      },
      fixer: {
        repoRoot: work,
        worktreesDir: join(root, "worktrees"),
        tirionBin: "t",
        runTirion: tirion,
        github,
        effects,
      },
      gatekeeper: { sonar, github, effects, maxRetries: 2 },
    });
    expect(again.run.ran).toEqual([]);
    expect(prompts).toHaveLength(2);
    expect(opened).toHaveLength(1);
  }, 60_000);
});

describe("pipeline helpers", () => {
  it("unrolls the fix/gate loop into fixed step ids", () => {
    expect(stepIds(1)).toEqual([
      "detect",
      "investigate",
      "draft_fix#0",
      "open_pr#0",
      "gate_check#0",
      "draft_fix#1",
      "open_pr#1",
      "gate_check#1",
      "record_outcome",
    ]);
  });

  it("reports no-remediation when Tirion wrote nothing", () => {
    const o = outcomeOf(
      "i",
      {
        investigate: { rootService: "cart" },
        "draft_fix#0": { files: [], summary: "Tirion did not finish (timed_out)" },
      },
      2,
    );
    expect(o).toMatchObject({ outcome: "no-remediation", reason: "Tirion did not finish (timed_out)" });
  });

  it("reports needs-human with the gatekeeper's reason", () => {
    const o = outcomeOf(
      "i",
      {
        investigate: { rootService: "cart" },
        "draft_fix#0": { files: ["guards/a.ts"] },
        "open_pr#0": { number: 3, url: "u" },
        "gate_check#0": { status: "failed", reason: "SonarQube Cloud never reported a gate result" },
      },
      2,
    );
    expect(o).toMatchObject({
      outcome: "needs-human",
      prNumber: 3,
      reason: expect.stringContaining("never reported"),
    });
  });
});

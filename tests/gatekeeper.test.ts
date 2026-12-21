import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LABEL_HUMAN, LABEL_PASSED, awaitGate, checkGate, decide } from "../src/agents/gatekeeper.js";
import type { GitHubApi, PullRequestRef } from "../src/integrations/github.js";
import { SonarCloud, type SonarApi, type SonarGate } from "../src/integrations/sonar.js";
import type { Fetch } from "../src/integrations/telemetry.js";
import { EffectsStore } from "../src/state/effects.js";
import type { SonarIssue } from "../src/types.js";

const issue: SonarIssue = {
  key: "AX1",
  rule: "typescript:S1854",
  severity: "MAJOR",
  message: "Remove this useless assignment",
  component: "guards/services/payment.ts",
  line: 12,
};
const ok = ["remediations/inc-1/RUNBOOK.md", "guards/services/payment.ts"];

describe("decide", () => {
  it("passes a clean gate", () => {
    expect(decide({ files: ok, gate: "OK", issues: [], attempt: 0, maxRetries: 2 })).toEqual({
      action: "ready",
    });
  });
  it("sends issues back to the Fixer while retries remain", () => {
    expect(decide({ files: ok, gate: "ERROR", issues: [issue], attempt: 1, maxRetries: 2 })).toEqual({
      action: "retry",
      issues: [issue],
    });
  });
  it("needs a human when retries are used up, and treats WARN as a failure", () => {
    expect(decide({ files: ok, gate: "WARN", issues: [issue], attempt: 2, maxRetries: 2 })).toEqual({
      action: "needs-human",
      reason: "quality gate still WARN after 3 attempt(s); 1 open issue(s)",
    });
  });
  it("rejects a PR touching files outside the allowlist, even with a green gate", () => {
    const d = decide({
      files: [...ok, "src/agents/fixer.ts"],
      gate: "OK",
      issues: [],
      attempt: 0,
      maxRetries: 2,
    });
    expect(d).toEqual({
      action: "reject",
      reason: "touches files outside the allowlist: src/agents/fixer.ts",
    });
  });
  it("needs a human when no gate result arrives", () => {
    expect(decide({ files: ok, gate: "TIMEOUT", issues: [], attempt: 0, maxRetries: 2 }).action).toBe(
      "needs-human",
    );
  });
});

const pr: PullRequestRef = {
  number: 7,
  url: "https://github.com/o/r/pull/7",
  draft: true,
  nodeId: "N7",
  headSha: "abc",
};

function fakeGitHub(files = ok) {
  const calls: string[] = [];
  const gh: GitHubApi = {
    findOpenPr: async () => pr,
    openDraftPr: async () => pr,
    updateBody: async () => undefined,
    prFiles: async () => files,
    addLabel: async (_n, l) => void calls.push(`label ${l}`),
    markReady: async () => void calls.push("ready"),
    comment: async (_n, b) => void calls.push(`comment ${b}`),
  };
  return { gh, calls };
}

function fakeSonar(gates: (SonarGate | undefined)[], sha = "abc", issues: SonarIssue[] = [issue]): SonarApi {
  let i = 0;
  return {
    analysedCommit: async () => sha,
    gate: async () => gates[Math.min(i++, gates.length - 1)],
    issues: async () => issues,
  };
}

const effects = () => new EffectsStore(join(mkdtempSync(join(tmpdir(), "gk-")), "effects.json"));
const noSleep = async () => undefined;

describe("checkGate", () => {
  it("marks the PR ready and labels it once, even when checked twice", async () => {
    const { gh, calls } = fakeGitHub();
    const deps = { sonar: fakeSonar(["OK"]), github: gh, effects: effects(), maxRetries: 2, sleep: noSleep };
    const r = await checkGate(pr, 0, "inc-1", deps);
    await checkGate(pr, 0, "inc-1", deps);
    expect(r).toMatchObject({ status: "passed", prNumber: 7, issues: [] });
    expect(calls).toEqual(["ready", `label ${LABEL_PASSED}`]);
  });

  it("returns Sonar's issues for a retry without labelling", async () => {
    const { gh, calls } = fakeGitHub();
    const r = await checkGate(pr, 0, "inc-1", {
      sonar: fakeSonar(["ERROR"]),
      github: gh,
      effects: effects(),
      maxRetries: 2,
      sleep: noSleep,
    });
    expect(r).toMatchObject({ status: "failed", issues: [issue] });
    expect(calls).toEqual([]);
  });

  it("labels needs-human and explains why when retries are used up", async () => {
    const { gh, calls } = fakeGitHub();
    const r = await checkGate(pr, 2, "inc-1", {
      sonar: fakeSonar(["ERROR"]),
      github: gh,
      effects: effects(),
      maxRetries: 2,
      sleep: noSleep,
    });
    expect(r.reason).toContain("after 3 attempt(s)");
    expect(calls[0]).toBe(`label ${LABEL_HUMAN}`);
  });
});

describe("awaitGate", () => {
  it("waits until the latest commit is analysed", async () => {
    let n = 0;
    const sonar: SonarApi = {
      analysedCommit: async () => (++n < 3 ? "old" : "abc"),
      gate: async () => "OK",
      issues: async () => [],
    };
    const { gh } = fakeGitHub();
    const gate = await awaitGate(pr, {
      sonar,
      github: gh,
      effects: effects(),
      maxRetries: 2,
      sleep: noSleep,
    });
    expect(gate).toBe("OK");
    expect(n).toBe(3);
  });

  it("gives up with TIMEOUT", async () => {
    const { gh } = fakeGitHub();
    const gate = await awaitGate(pr, {
      sonar: fakeSonar([undefined], "old"),
      github: gh,
      effects: effects(),
      maxRetries: 2,
      waitMs: 0,
      sleep: noSleep,
    });
    expect(gate).toBe("TIMEOUT");
  });
});

describe("SonarCloud client", () => {
  const fake = (routes: Record<string, unknown>, seen: string[] = []): Fetch =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      seen.push(
        `${u.pathname}?${u.searchParams} auth=${new Headers(init?.headers).get("authorization") ?? "-"}`,
      );
      const body = routes[u.pathname];
      return body === undefined ? new Response("", { status: 404 }) : new Response(JSON.stringify(body));
    }) as Fetch;

  it("reads gate, issues and the analysed commit for a PR", async () => {
    const seen: string[] = [];
    const s = new SonarCloud({
      host: "https://sonarcloud.io",
      projectKey: "o_r",
      token: "t0k",
      fetch: fake(
        {
          "/api/qualitygates/project_status": { projectStatus: { status: "ERROR" } },
          "/api/issues/search": {
            issues: [
              {
                key: "k",
                rule: "r",
                impacts: [{ severity: "HIGH" }],
                message: "m",
                component: "o_r:guards/x.ts",
              },
            ],
          },
          "/api/project_pull_requests/list": { pullRequests: [{ key: "7", commit: { sha: "abc" } }] },
        },
        seen,
      ),
    });
    expect(await s.gate({ pullRequest: 7 })).toBe("ERROR");
    expect(await s.issues({ pullRequest: 7 })).toEqual([
      { key: "k", rule: "r", severity: "HIGH", message: "m", component: "guards/x.ts" },
    ]);
    expect(await s.analysedCommit(7)).toBe("abc");
    expect(seen[0]).toBe("/api/qualitygates/project_status?projectKey=o_r&pullRequest=7 auth=Bearer t0k");
    expect(seen[1]).toContain("resolved=false");
  });

  it("treats 404 as not analysed yet and refuses a missing project key", async () => {
    const s = new SonarCloud({ host: "https://s", projectKey: "p", fetch: fake({}) });
    expect(await s.gate({ branch: "main" })).toBeUndefined();
    expect(await s.issues({ branch: "main" })).toEqual([]);
    expect(() => new SonarCloud({ host: "https://s", projectKey: "" })).toThrow("SONAR_PROJECT_KEY");
  });
});

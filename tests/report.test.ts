import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildReport, mainBranchStatus, postWebhook } from "../src/agents/reporter.js";
import type { ShiftEvent } from "../src/log/events.js";
import { formatSummary, summarize } from "../src/log/summary.js";
import { currentShift, nextLocalTime, uncleanStop } from "../src/workflow/night-shift.js";

const ev = (
  ts: string,
  event: string,
  extra: Partial<ShiftEvent> = {},
  data: Record<string, unknown> = {},
): ShiftEvent => ({
  ts,
  agent: "shift",
  event,
  ...extra,
  data: { message: event, ...data },
});

// A night: start 22:30 IST, one cascading incident that passed after a retry, a crash at 03:12, resume at 03:13,
// a latency incident that needed a human, shift end 05:00 IST.
const NIGHT: ShiftEvent[] = [
  ev("2026-12-21T17:00:00Z", "shift.start"),
  ev("2026-12-21T17:20:00Z", "fault.on", { agent: "chaos" }, { flag: "paymentFailure" }),
  ev("2026-12-21T17:24:00Z", "incident.opened", { agent: "watcher", incidentId: "inc-001" }),
  ev(
    "2026-12-21T17:40:00Z",
    "outcome",
    { incidentId: "inc-001" },
    {
      incidentId: "inc-001",
      outcome: "passed-after-retry",
      rootService: "payment",
      confidence: "high",
      prNumber: 3,
      prUrl: "https://github.com/o/r/pull/3",
      attempts: 2,
    },
  ),
  ev("2026-12-21T17:41:00Z", "llm.call", { agent: "investigator" }),
  ev("2026-12-21T21:40:00Z", "incident.opened", { agent: "watcher", incidentId: "inc-002" }),
  ev("2026-12-21T21:42:00Z", "step.start", { incidentId: "inc-002", step: "draft_fix#0" }),
  ev("2026-12-21T21:43:00Z", "shift.start"),
  ev("2026-12-21T21:43:00Z", "process.died", {}, { at: "2026-12-21T21:42:30Z" }),
  ev(
    "2026-12-21T21:43:01Z",
    "RESUME",
    { incidentId: "inc-002", step: "draft_fix#0" },
    { index: 3, total: 12 },
  ),
  ev(
    "2026-12-21T22:00:00Z",
    "outcome",
    { incidentId: "inc-002" },
    {
      incidentId: "inc-002",
      outcome: "needs-human",
      rootService: "shipping",
      confidence: "low",
      prNumber: 4,
      prUrl: "https://github.com/o/r/pull/4",
      attempts: 3,
      reason: "quality gate still ERROR after 3 attempt(s)",
    },
  ),
  ev(
    "2026-12-21T22:01:00Z",
    "fallback",
    { agent: "investigator" },
    { message: "FalkorDB unreachable; using the in-memory graph" },
  ),
  ev("2026-12-21T23:30:00Z", "shift.end"),
];

describe("buildReport", () => {
  const { markdown, short } = buildReport({
    day: "2026-12-21",
    timeZone: "Asia/Kolkata",
    events: NIGHT,
    chaos: NIGHT.filter((e) => e.agent === "chaos"),
    main: { gate: "OK", openIssues: 2 },
    llmCap: 300,
  });

  it("summarises the night with real numbers", () => {
    expect(markdown).toContain("from 22:30 to 05:00 (6.5 h)");
    expect(markdown).toContain("2 incident(s) detected, 2 pull request(s) opened");
    expect(markdown).toContain("0 passed first try, 1 passed after a retry, 1 need you");
    expect(markdown).toContain("1 restart(s), 1 model call(s) (cap 300)");
    expect(markdown).toContain(
      "| inc-001 | 22:54 | `payment` | high | [#3](https://github.com/o/r/pull/3) | passed-after-retry |",
    );
  });

  it("admits what went wrong, including the crash and where it resumed", () => {
    expect(markdown).toContain(
      "03:12 the process stopped → 03:13 it started again and resumed inc-002 at step 3 of 12 (draft_fix#0).",
    );
    expect(markdown).toContain("inc-002: I was not sure about the root cause (`shipping`, low confidence).");
    expect(markdown).toContain("inc-001: the first fix failed the SonarQube gate");
    expect(markdown).toContain("fallback: FalkorDB unreachable");
  });

  it("lists what needs a human and discloses the chaos schedule", () => {
    expect(markdown).toContain("Approve PR #3 for inc-001");
    expect(markdown).toContain("PR #4 for inc-002 needs a human: quality gate still ERROR");
    expect(markdown).toContain("Quality gate: OK; open issues: 2");
    expect(markdown).toContain("injected on purpose, on the public schedule");
    expect(markdown).toContain("1 injection(s): 22:50 paymentFailure");
    expect(short).toContain("1 passed the SonarQube gate, 1 need you");
  });

  it("says a quiet night honestly", () => {
    const q = buildReport({
      day: "d",
      timeZone: "UTC",
      events: [ev("2026-12-21T00:00:00Z", "shift.start")],
      chaos: [],
      main: { error: "no token" },
      llmCap: 1,
    });
    expect(q.markdown).toContain("That is either a good night or a blind spot.");
    expect(q.markdown).toContain("No chaos log was found");
    expect(q.markdown).toContain("Could not read it: no token");
  });
});

describe("summary", () => {
  it("computes the proof-of-run numbers", () => {
    const s = summarize("2026-12-21", NIGHT);
    expect(s).toMatchObject({
      restarts: 1,
      resumes: 1,
      incidents: 2,
      prs: 2,
      gatePassed: 1,
      llmCalls: 1,
      injected: 1,
    });
    expect(s.hours).toBeCloseTo(6.5);
    expect(s.longestUnattendedHours).toBeCloseTo(4.7167, 3);
    expect(formatSummary(s)).toContain("gate pass rate   50% (1/2)");
  });
});

describe("night shift helpers", () => {
  it("finds the next 07:00 in IST", () => {
    const from = Date.parse("2026-12-21T17:00:00Z"); // 22:30 IST
    expect(new Date(nextLocalTime(from, "07:00", "Asia/Kolkata")).toISOString()).toBe(
      "2026-12-22T01:30:00.000Z",
    );
  });

  it("a restart joins the running shift; a new one starts after it ends", () => {
    const file = join(mkdtempSync(join(tmpdir(), "shift-")), "shift.json");
    const cfg = { SHIFT_END: "07:00", TZ: "Asia/Kolkata" };
    const a = currentShift(file, 1_000_000, ["x", "--hours", "6"], cfg);
    const b = currentShift(file, 2_000_000, ["x", "--hours", "1"], cfg);
    expect(b).toEqual(a);
    const c = currentShift(file, a.endsAt + 1, ["x", "--hours", "1"], cfg);
    expect(c.startedAt).toBe(a.endsAt + 1);
  });

  it("notices a previous process that died without a goodbye", () => {
    const runs = mkdtempSync(join(tmpdir(), "runs-"));
    mkdirSync(join(runs, "2026-12-21"));
    const write = (lines: ShiftEvent[]) =>
      writeFileSync(join(runs, "2026-12-21", "events.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
    write([
      ev("2026-12-21T21:00:00Z", "step.start"),
      ev("2026-12-21T21:01:00Z", "fault.on", { agent: "chaos" }),
    ]);
    expect(uncleanStop(runs)).toEqual({ at: "2026-12-21T21:00:00Z", last: "step.start" });
    write([ev("2026-12-21T21:00:00Z", "shift.end")]);
    expect(uncleanStop(runs)).toBeUndefined();
  });
});

describe("integrations used by the report", () => {
  it("reads main's gate and issues, or explains why not", async () => {
    expect(await mainBranchStatus(undefined)).toEqual({ error: "SonarQube Cloud is not configured" });
    const sonar = {
      analysedCommit: async () => "x",
      gate: async () => "OK" as const,
      issues: async () => [],
    };
    expect(await mainBranchStatus(sonar)).toEqual({ gate: "OK", openIssues: 0 });
  });
  it("posts to Discord and Slack shapes, and skips without a URL", async () => {
    let body = "";
    const f = (async (_u: string | URL | Request, init?: RequestInit) => {
      body = String(init?.body);
      return new Response("");
    }) as typeof fetch;
    expect(await postWebhook("", "hi", f)).toBe(false);
    expect(await postWebhook("https://hook", "hi", f)).toBe(true);
    expect(JSON.parse(body)).toEqual({ content: "hi", text: "hi" });
  });
});

describe("noisy rule warning", () => {
  it("flags a service blamed for 3+ incidents in one night", () => {
    const outcome = (id: string, root: string): ShiftEvent =>
      ev(
        "2026-12-21T17:30:00Z",
        "outcome",
        { incidentId: id },
        {
          incidentId: id,
          outcome: "passed-first-try",
          rootService: root,
          confidence: "medium",
          prNumber: 1,
          attempts: 1,
        },
      );
    const { markdown } = buildReport({
      day: "d",
      timeZone: "UTC",
      events: [
        ev("2026-12-21T17:00:00Z", "shift.start"),
        outcome("inc-001", "shipping"),
        outcome("inc-002", "shipping"),
        outcome("inc-003", "shipping"),
        outcome("inc-004", "payment"),
      ],
      chaos: [],
      main: { gate: "OK", openIssues: 0 },
      llmCap: 10,
    });
    expect(markdown).toContain("`shipping` was blamed for 3 incidents (inc-001, inc-002, inc-003)");
    expect(markdown).not.toContain("`payment` was blamed");
  });
});

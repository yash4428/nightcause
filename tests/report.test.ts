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

const tick = (isoMin: string) => ev(`2026-12-21T${isoMin}:00Z`, "tick", { agent: "watcher" });

// A night: start 22:30 IST, watcher ticks every 2 min with one 8-minute gap at 18:00-18:08 UTC, a latency
// incident opened on the first check after that gap, a cascading incident that passed after a retry, a crash
// at 03:12, resume at 03:13, a latency incident that needed a human, shift end 05:00 IST.
const NIGHT: ShiftEvent[] = [
  ev("2026-12-21T17:00:00Z", "shift.start"),
  ev("2026-12-21T17:00:00Z", "fault.on", { agent: "chaos" }, { index: 0, flag: "silentDegradation" }),
  ev("2026-12-21T17:02:00Z", "fault.off", { agent: "chaos" }, { index: 0 }),
  ev("2026-12-21T17:20:00Z", "fault.on", { agent: "chaos" }, { index: 1, flag: "paymentFailure" }),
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
  ev("2026-12-21T17:45:00Z", "fault.off", { agent: "chaos" }, { index: 1 }),
  ...[
    "17:01",
    "17:03",
    "17:05",
    "17:07",
    "17:09",
    "17:11",
    "17:13",
    "17:15",
    "17:17",
    "17:19",
    "17:21",
    "17:23",
    "17:25",
    "17:27",
    "17:29",
    "17:31",
    "17:33",
    "17:35",
    "17:37",
    "17:39",
    "17:41",
    "17:43",
    "17:45",
    "17:47",
    "17:49",
    "17:51",
    "17:53",
    "17:55",
    "17:57",
    "18:00",
    "18:08",
    "18:10",
  ].map(tick),
  ev("2026-12-21T18:09:30Z", "incident.opened", { agent: "watcher", incidentId: "inc-003" }),
  ev(
    "2026-12-21T18:20:00Z",
    "outcome",
    { incidentId: "inc-003" },
    {
      incidentId: "inc-003",
      outcome: "passed-first-try",
      rootService: "catalog",
      confidence: "medium",
      prNumber: 5,
      prUrl: "https://github.com/o/r/pull/5",
      attempts: 1,
    },
  ),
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
    expect(markdown).toContain("3 incident(s) detected, 3 pull request(s) opened");
    expect(markdown).toContain("1 passed first try, 1 passed after a retry, 1 need you");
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

  it("reports the gap in the Watcher's checks and the incident right after it", () => {
    expect(markdown).toContain(
      "23:30–23:38 the Watcher made no checks for 8 min (the machine slept or the process was paused); faults in that window could be missed.",
    );
    expect(markdown).toContain(
      "inc-003 opened on the first check after that gap; it may be caused by the gap itself (for example a service looking silent). Check it before approving its PR.",
    );
    expect(markdown).toContain(
      "Approve PR #5 for inc-003 (`catalog`): gate passed. https://github.com/o/r/pull/5 (opened right after a gap in the checks; possibly a false alarm)",
    );
  });

  it("does not count an incident opened right after a gap as seeing the fault", () => {
    const at = (m: string) => `2026-12-21T00:${m}:00Z`;
    const q = buildReport({
      day: "d",
      timeZone: "UTC",
      events: [
        ev(at("00"), "shift.start"),
        ...["00", "02", "04", "06", "08", "10", "20", "22", "24"].map((m) =>
          ev(at(m), "tick", { agent: "watcher" }),
        ),
        // Logged a moment before the tick of the same check, as the Watcher does.
        ev("2026-12-21T00:19:59Z", "incident.opened", { agent: "watcher", incidentId: "inc-1" }),
      ],
      chaos: [
        ev(at("05"), "fault.on", { agent: "chaos" }, { index: 0, flag: "cartFailure" }),
        ev(at("18"), "fault.off", { agent: "chaos" }, { index: 0 }),
      ],
      main: { gate: "OK", openIssues: 0 },
      llmCap: 1,
    });
    expect(q.markdown).toContain("inc-1 opened on the first check after that gap");
    expect(q.markdown).toContain("| cartFailure | 00:05–00:18 | inc-1 (after a gap) |");
    expect(q.markdown).toContain("cartFailure was injected at 00:05 and no incident opened");
  });

  it("lines up injected faults with the incidents they produced", () => {
    expect(markdown).toContain(
      "| Fault | Window | Incidents opened in the window (or within 10 min after) |",
    );
    expect(markdown).toContain("| silentDegradation | 22:30–22:32 | none |");
    expect(markdown).toContain("| paymentFailure | 22:50–23:15 | inc-001 |");
    expect(markdown).toContain(
      "silentDegradation was injected at 22:30 and no incident opened; the Watcher did not see it.",
    );
    expect(markdown).not.toContain("paymentFailure was injected at 22:50 and no incident opened");
  });

  it("runs a fault without fault.off to the end of the night", () => {
    const q = buildReport({
      day: "d",
      timeZone: "UTC",
      events: [
        ev("2026-12-21T00:00:00Z", "shift.start"),
        ev("2026-12-21T00:10:00Z", "incident.opened", { agent: "watcher", incidentId: "inc-9" }),
        ev("2026-12-21T01:00:00Z", "shift.end"),
      ],
      chaos: [ev("2026-12-21T00:05:00Z", "fault.on", { agent: "chaos" }, { index: 0, flag: "latency" })],
      main: { gate: "OK", openIssues: 0 },
      llmCap: 1,
    });
    expect(q.markdown).toContain("| latency | 00:05–01:00 | inc-9 |");
  });

  it("lists what needs a human and discloses the chaos schedule", () => {
    expect(markdown).toContain("Approve PR #3 for inc-001");
    expect(markdown).toContain("PR #4 for inc-002 needs a human: quality gate still ERROR");
    expect(markdown).toContain("Quality gate: OK; open issues: 2");
    expect(markdown).toContain("injected on purpose, on the public schedule");
    expect(markdown).toContain("2 injection(s): 22:30 silentDegradation, 22:50 paymentFailure");
    expect(short).toContain("2 passed the SonarQube gate, 1 need you");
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
      incidents: 3,
      prs: 3,
      gatePassed: 2,
      llmCalls: 1,
      injected: 2,
    });
    expect(s.hours).toBeCloseTo(6.5);
    expect(s.longestUnattendedHours).toBeCloseTo(4.7167, 3);
    expect(formatSummary(s)).toContain("gate pass rate   67% (2/3)");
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

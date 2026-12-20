import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { crashAndResume } from "../scripts/resume-demo.js";
import { openJournal, runPipeline, type PipelineStep } from "../src/workflow/durable.js";

const temp = () => mkdtempSync(join(tmpdir(), "nightshift-test-"));

describe("runPipeline", () => {
  it("runs steps in order and passes prior results", async () => {
    const seen: string[] = [];
    const steps: PipelineStep[] = [
      { id: "a", run: () => (seen.push("a"), 1) },
      { id: "b", run: ({ prior }) => (seen.push("b"), (prior.a as number) + 1) },
    ];
    const r = await runPipeline(openJournal(join(temp(), "j.jsonl")), "t1", steps);
    expect(r.status).toBe("succeeded");
    expect(r.results).toEqual({ a: 1, b: 2 });
    expect(seen).toEqual(["a", "b"]);
    expect(r.resumed).toBeUndefined();
  });

  it("does not run finished steps again when the task is re-run", async () => {
    const file = join(temp(), "j.jsonl");
    let calls = 0;
    const steps: PipelineStep[] = [{ id: "a", run: () => ++calls }];
    await runPipeline(openJournal(file), "t2", steps);
    const again = await runPipeline(openJournal(file), "t2", steps);
    expect(calls).toBe(1);
    expect(again.replayed).toEqual(["a"]);
  });

  it("stops at a failing step and reports it on the next run", async () => {
    const file = join(temp(), "j.jsonl");
    let fail = true;
    let firstCalls = 0;
    const steps: PipelineStep[] = [
      { id: "first", run: () => ++firstCalls },
      {
        id: "flaky",
        run: () => {
          if (fail) throw new Error("boom");
          return "ok";
        },
      },
    ];
    const r1 = await runPipeline(openJournal(file), "t3", steps);
    expect(r1.status).toBe("failed");
    expect(r1.failedStep).toBe("flaky");
    expect(r1.error).toContain("boom");
    fail = false;
    // A failed step is final in its epoch; the next run reports where it stopped instead of redoing it.
    const r2 = await runPipeline(openJournal(file), "t3", steps);
    expect(firstCalls).toBe(1);
    expect(r2).toMatchObject({ status: "failed", failedStep: "flaky", error: "failed in an earlier run" });
  });
});

describe("pull the plug (kill -9 mid-step)", () => {
  it("resumes the interrupted step and never repeats a finished one", async () => {
    const { signal, result, effects } = await crashAndResume(temp());
    expect(signal).toBe("SIGKILL");
    expect(result.status).toBe("succeeded");
    expect(result.resumed?.stepId).toBe("two");
    expect(result.resumed?.index).toBe(2);
    expect(result.replayed).toEqual(["one"]);
    expect(effects).toEqual({ one: 1, two: 2, three: 1 });
  }, 60_000);
});

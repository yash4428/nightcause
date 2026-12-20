/**
 * Pull-the-plug proof on a dummy 3-step pipeline (PRD phase P0).
 *
 * A child process runs steps one → two → three; step two never returns. When the child has started step two, this
 * process kills it with SIGKILL (no shutdown handler runs), then runs the same task again. Step one is replayed
 * from the journal, step two runs again, step three runs once. Every side effect is counted in effects.jsonl.
 *
 *     npm run resume:demo
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Logger } from "../src/log/logger.js";
import { openJournal, runPipeline, type PipelineStep } from "../src/workflow/durable.js";

const TASK = "demo-001";

function steps(dir: string, hangInTwo: boolean): PipelineStep[] {
  const effect = (step: string) =>
    appendFileSync(join(dir, "effects.jsonl"), `${JSON.stringify({ step })}\n`);
  return [
    { id: "one", run: () => (effect("one"), { done: "one" }) },
    {
      id: "two",
      run: async () => {
        effect("two");
        if (hangInTwo) await new Promise(() => setInterval(() => {}, 1000));
        return { done: "two" };
      },
    },
    { id: "three", run: () => (effect("three"), { done: "three" }) },
  ];
}

export const countEffects = (dir: string): Record<string, number> => {
  const file = join(dir, "effects.jsonl");
  if (!existsSync(file)) return {};
  const counts: Record<string, number> = {};
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const { step } = JSON.parse(line) as { step: string };
    counts[step] = (counts[step] ?? 0) + 1;
  }
  return counts;
};

function logger(dir: string): Logger {
  return new Logger({ runsDir: join(dir, "runs"), timeZone: process.env.TZ ?? "Asia/Kolkata" });
}

async function runChild(dir: string): Promise<void> {
  const log = logger(dir).for("shift");
  await runPipeline(openJournal(join(dir, "journal.jsonl")), TASK, steps(dir, true), {
    onStepStart: (id, i) => log("step.start", `step ${i}/3 ${id} started`, { incidentId: TASK, step: id }),
  });
}

export async function crashAndResume(dir = mkdtempSync(join(tmpdir(), "nightshift-resume-"))) {
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), "--child", dir], {
    stdio: "inherit",
  });
  const exited = new Promise<NodeJS.Signals | null>((resolve) =>
    child.once("exit", (_c, sig) => resolve(sig)),
  );
  const started = Date.now();
  while (!countEffects(dir).two) {
    if (child.exitCode !== null || Date.now() - started > 30_000)
      throw new Error("child never reached step two");
    await new Promise((r) => setTimeout(r, 25));
  }
  child.kill("SIGKILL");
  const signal = await exited;

  const log = logger(dir).for("shift");
  log("process.killed", `worker killed by ${signal} during step two`);
  const result = await runPipeline(openJournal(join(dir, "journal.jsonl")), TASK, steps(dir, false), {
    onResume: (r) =>
      log(
        "RESUME",
        `RESUME ${TASK} at step ${r.index} of ${r.total} (${r.stepId}); done: ${r.completed.join(", ")}`,
        {
          incidentId: TASK,
          step: r.stepId,
        },
      ),
    onStepStart: (id, i) => log("step.start", `step ${i}/3 ${id} started`, { incidentId: TASK, step: id }),
    onStepEnd: (id, i, replayed) =>
      log("step.end", `step ${i}/3 ${id} ${replayed ? "replayed from journal" : "finished"}`, {
        incidentId: TASK,
        step: id,
      }),
  });
  return { dir, signal, result, effects: countEffects(dir) };
}

if (process.argv[2] === "--child") {
  await runChild(process.argv[3] ?? ".");
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { dir, signal, result, effects } = await crashAndResume();
  console.log(readFileSync(join(dir, "runs", logger(dir).day, "night-shift.log"), "utf8"));
  console.log(`killed by ${signal}; resumed status ${result.status}`);
  console.log(`replayed: ${result.replayed.join(", ")}; ran after resume: ${result.ran.join(", ")}`);
  console.log(`side effects: one=${effects.one ?? 0} two=${effects.two ?? 0} three=${effects.three ?? 0}`);
}

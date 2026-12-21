/**
 * Tirion as a supervised command-line worker (Omega cookbook 52: CommandSubagentRunner + a LocalSandbox that does not
 * pass the parent's environment through). The task goes to Tirion on stdin (`--prompt -`); flags were read from
 * `tirion --help` (v0.5.0): headless result JSON, workspace-level access, no network consent, a wall-clock timeout,
 * no subagents, and a named session per incident attempt so each run can be inspected with `tirion sessions show`.
 */
import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from "@future-agi/omega-core";

export interface TirionRun {
  ok: boolean;
  exitCode: number;
  status: string;
  durationMs: number;
  sessionId: string;
  /** Tirion's final answer (from result-json when it parses), trimmed. */
  answer: string;
  stderrTail: string;
}

export interface TirionOptions {
  bin: string;
  cwd: string;
  sessionId: string;
  timeoutSec?: number;
  maxModelRequests?: number;
}

export function tirionArgs(o: TirionOptions): string[] {
  return [
    "--prompt",
    "-",
    "--format",
    "result-json",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "allow-and-record",
    "--no-subagents",
    "--timeout",
    String(o.timeoutSec ?? 900),
    "--max-model-requests",
    String(o.maxModelRequests ?? 60),
    "--session-id",
    o.sessionId,
    // After a crash mid-run, the re-driven step reopens the same Tirion session instead of starting over.
    "--resume-existing",
    "-C",
    o.cwd,
  ];
}

/** Find the final answer in Tirion's result-json output (falls back to the raw text). */
export function answerFrom(stdout: string): string {
  try {
    const r = JSON.parse(stdout) as Record<string, unknown>;
    for (const k of [
      "final_message",
      "finalMessage",
      "answer",
      "output",
      "last_message",
      "message",
      "text",
    ]) {
      const v = r[k];
      if (typeof v === "string" && v.trim()) return v.trim().slice(0, 4000);
    }
  } catch {
    // not JSON: use the text as is
  }
  return stdout.trim().slice(-4000);
}

export type TirionRunner = (task: string, o: TirionOptions) => Promise<TirionRun>;

export const runTirion: TirionRunner = async (task, o) => {
  const profile = createShellSubagentProfile({
    id: "tirion",
    name: "Tirion (Sonar coding agent)",
    command: o.bin,
    args: tirionArgs(o),
    timeoutMs: ((o.timeoutSec ?? 900) + 60) * 1000,
  });
  const sandbox = new LocalSandbox({ mode: "local", root: o.cwd, inheritEnv: false });
  const r = await new CommandSubagentRunner().run({ task, profile, sandbox, parent: { agentId: "fixer" } });
  return {
    ok: r.status === "succeeded" && r.exitCode === 0,
    exitCode: r.exitCode,
    status: r.status,
    durationMs: r.durationMs,
    sessionId: o.sessionId,
    answer: answerFrom(r.stdout),
    stderrTail: r.stderr.trim().slice(-600),
  };
};

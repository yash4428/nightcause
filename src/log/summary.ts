/**
 * `npm run log:summary [day]`: the proof of the unattended run, computed from runs/<day>/events.jsonl.
 * Prints shift start and end, total hours, the longest stretch without a restart, incidents, PRs, gate pass rate,
 * resumes and model calls.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { latestDay, readEvents, type ShiftEvent } from "./events.js";

export interface Summary {
  day: string;
  start?: string;
  end?: string;
  hours: number;
  longestUnattendedHours: number;
  restarts: number;
  resumes: number;
  incidents: number;
  prs: number;
  gatePassed: number;
  gateDecided: number;
  llmCalls: number;
  injected: number;
}

export function summarize(day: string, events: ShiftEvent[]): Summary {
  const shift = events.filter((e) => e.agent !== "chaos");
  const starts = shift.filter((e) => e.event === "shift.start").map((e) => Date.parse(e.ts));
  const first = shift[0];
  const last = shift.at(-1);
  const bounds = [...starts, last ? Date.parse(last.ts) : 0];
  let longest = 0;
  for (let i = 0; i < bounds.length - 1; i++) longest = Math.max(longest, bounds[i + 1]! - bounds[i]!);
  const outcomes = shift.filter((e) => e.event === "outcome").map((e) => e.data as Record<string, unknown>);
  const decided = outcomes.filter((o) => o.prNumber);
  return {
    day,
    start: first?.ts,
    end: last?.ts,
    hours: first && last ? (Date.parse(last.ts) - Date.parse(first.ts)) / 3_600_000 : 0,
    longestUnattendedHours: longest / 3_600_000,
    restarts: Math.max(0, starts.length - 1),
    resumes: shift.filter((e) => e.event === "RESUME").length,
    incidents: shift.filter((e) => e.event === "incident.opened").length,
    prs: decided.length,
    gatePassed: decided.filter((o) => String(o.outcome).startsWith("passed")).length,
    gateDecided: decided.length,
    llmCalls: shift.filter((e) => e.event === "llm.call").length,
    injected: events.filter((e) => e.event === "fault.on").length,
  };
}

export function formatSummary(s: Summary): string {
  const rate = s.gateDecided
    ? `${Math.round((100 * s.gatePassed) / s.gateDecided)}% (${s.gatePassed}/${s.gateDecided})`
    : "n/a";
  return [
    `night            ${s.day}`,
    `shift start      ${s.start ?? "-"}`,
    `shift end        ${s.end ?? "-"}`,
    `total hours      ${s.hours.toFixed(2)}`,
    `longest stretch  ${s.longestUnattendedHours.toFixed(2)} h without a restart`,
    `restarts         ${s.restarts} (resumed pipelines: ${s.resumes})`,
    `incidents        ${s.incidents} detected (${s.injected} injected by the chaos schedule)`,
    `pull requests    ${s.prs}`,
    `gate pass rate   ${rate}`,
    `model calls      ${s.llmCalls}`,
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const runsDir = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    process.env.RUNS_DIR ?? "runs",
  );
  const day = process.argv[2] ?? latestDay(runsDir);
  if (!day) throw new Error("no runs yet");
  console.log(formatSummary(summarize(day, readEvents(runsDir, day))));
}

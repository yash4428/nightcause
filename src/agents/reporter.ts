/**
 * Reporter agent: the morning handover. Builds reports/<day>.md from the night's own logs (events.jsonl and
 * chaos.log in runs/<day>/) plus SonarQube Cloud's view of main, and posts a short version to NOTIFY_WEBHOOK_URL
 * when one is set. It leads with what went wrong: crashes and resumes, low confidence, retries, fallbacks, caps.
 *
 *     npm run report               write the report for the latest night now
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type Config } from "../config.js";
import { SonarCloud, type SonarApi } from "../integrations/sonar.js";
import { latestDay, readEvents, type ShiftEvent } from "../log/events.js";
import { zonedParts } from "../log/logger.js";
import type { IncidentOutcome } from "../workflow/incident-pipeline.js";

export interface MainBranchStatus {
  gate?: string;
  openIssues?: number;
  error?: string;
}

export interface ReportInput {
  day: string;
  timeZone: string;
  events: ShiftEvent[];
  chaos: ShiftEvent[];
  main: MainBranchStatus;
  llmCap: number;
}

const hhmm = (ts: string, tz: string) => zonedParts(new Date(ts), tz).time.slice(0, 5);
const msg = (e: ShiftEvent) => e.data.message;

/** Median of the healthy intervals, so a few long outages do not poison the baseline. */
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s[Math.floor((s.length - 1) / 2)]!;
  const trimmed = s.filter((x) => x <= 2 * m);
  return trimmed[Math.floor((trimmed.length - 1) / 2)]!;
};

interface TickGap {
  from: ShiftEvent;
  to: ShiftEvent;
  minutes: number;
  medianMs: number;
}

/** Watcher ticks come every WATCH interval; a hole far longer than that means the checks stopped for a while. */
function watcherGaps(events: ShiftEvent[]): TickGap[] {
  const ticks = events.filter((e) => e.agent === "watcher" && e.event === "tick");
  const deltas = ticks.slice(1).map((e, i) => Date.parse(e.ts) - Date.parse(ticks[i]!.ts));
  if (deltas.length === 0) return [];
  const med = median(deltas);
  const limit = Math.max(2.5 * med, 5 * 60_000);
  return deltas.flatMap((d, i) =>
    d > limit ? [{ from: ticks[i]!, to: ticks[i + 1]!, minutes: Math.round(d / 60_000), medianMs: med }] : [],
  );
}

interface FaultWindow {
  flag: string;
  on: ShiftEvent;
  end: string;
}

/** A fault's window runs from its fault.on to the fault.off with the same data.index, or to the night's end. */
function faultWindows(chaos: ShiftEvent[], nightEnd?: string): FaultWindow[] {
  const offs = chaos.filter((e) => e.event === "fault.off");
  return chaos
    .filter((e) => e.event === "fault.on")
    .map((on) => ({
      flag: String(on.data.flag),
      on,
      end: offs.find((e) => e.data.index === on.data.index && e.ts >= on.ts)?.ts ?? nightEnd ?? on.ts,
    }));
}

export function buildReport(r: ReportInput): { markdown: string; short: string } {
  const t = (e: ShiftEvent) => hhmm(e.ts, r.timeZone);
  const starts = r.events.filter((e) => e.event === "shift.start");
  const first = starts[0] ?? r.events[0];
  const last = r.events.at(-1);
  const hours = first && last ? (Date.parse(last.ts) - Date.parse(first.ts)) / 3_600_000 : 0;
  const opened = r.events.filter((e) => e.event === "incident.opened");
  const outcomes = new Map<string, IncidentOutcome>();
  for (const e of r.events.filter((x) => x.event === "outcome"))
    outcomes.set(e.incidentId!, e.data as unknown as IncidentOutcome);
  const llmCalls = r.events.filter((e) => e.event === "llm.call").length;
  const injected = r.chaos.filter((e) => e.event === "fault.on");

  const count = (o: string) => [...outcomes.values()].filter((x) => x.outcome === o).length;
  const prs = [...outcomes.values()].filter((o) => o.prNumber);

  // What went wrong, in time order.
  const wrong: string[] = [];
  for (const [i, s] of starts.entries()) {
    if (i === 0) continue;
    const died = r.events
      .filter((e) => (e.event === "process.died" || e.event === "process.stopped") && e.ts <= s.ts)
      .at(-1);
    const resumes = r.events.filter(
      (e) => e.event === "RESUME" && e.ts >= s.ts && (!starts[i + 1] || e.ts < starts[i + 1]!.ts),
    );
    const stoppedAt = died?.event === "process.died" ? String(died.data.at ?? died.ts) : (died?.ts ?? s.ts);
    const what = resumes
      .map((x) => `resumed ${x.incidentId} at step ${x.data.index} of ${x.data.total} (${x.step})`)
      .join("; ");
    wrong.push(
      `${hhmm(stoppedAt, r.timeZone)} the process stopped → ${t(s)} it started again${what ? ` and ${what}` : ", nothing was mid-flight"}.`,
    );
  }
  // Gaps in the Watcher's checks: the machine slept or the process was paused, and faults inside went unseen.
  const gapIncidents = new Set<string>();
  for (const g of watcherGaps(r.events)) {
    wrong.push(
      `${t(g.from)}–${t(g.to)} the Watcher made no checks for ${g.minutes} min (the machine slept or the process was paused); faults in that window could be missed.`,
    );
    // The check after the gap logs its incident just before its own tick line, so count from the gap's start.
    const inc = opened.find((e) => {
      const ts = Date.parse(e.ts);
      return ts > Date.parse(g.from.ts) && ts <= Date.parse(g.to.ts) + g.medianMs;
    });
    if (inc?.incidentId) {
      gapIncidents.add(inc.incidentId);
      wrong.push(
        `${inc.incidentId} opened on the first check after that gap; it may be caused by the gap itself (for example a service looking silent). Check it before approving its PR.`,
      );
    }
  }
  for (const o of outcomes.values()) {
    if (o.confidence === "low")
      wrong.push(
        `${o.incidentId}: I was not sure about the root cause (\`${o.rootService}\`, low confidence).`,
      );
    if (o.outcome === "passed-after-retry")
      wrong.push(
        `${o.incidentId}: the first fix failed the SonarQube gate; Tirion fixed Sonar's issues and it passed on attempt ${o.attempts}.`,
      );
    if (o.outcome === "no-remediation")
      wrong.push(`${o.incidentId}: no remediation was written (${o.reason}).`);
  }
  for (const e of r.events.filter((x) => x.event === "fallback")) wrong.push(`${t(e)} fallback: ${msg(e)}.`);
  for (const e of r.events.filter((x) => x.event === "llm.skipped" && /cap/.test(msg(x))))
    wrong.push(`${t(e)} ${msg(e)}.`);
  for (const e of r.events.filter((x) => x.event === "pipeline.failed" || x.event === "pipeline.error"))
    wrong.push(`${t(e)} ${e.incidentId}: ${msg(e)}.`);
  const outages = r.events.filter((e) => e.event === "telemetry.down");
  if (outages.length > 0)
    wrong.push(`Prometheus could not be read ${outages.length} time(s); those watch ticks were skipped.`);
  // Injected faults nobody opened an incident for: the Watcher was watching and still did not see them.
  const windows = faultWindows(r.chaos, last?.ts);
  const inWindow = (w: FaultWindow) =>
    opened.filter((e) => {
      const ts = Date.parse(e.ts);
      return ts >= Date.parse(w.on.ts) && ts <= Date.parse(w.end) + 10 * 60_000;
    });
  // An incident opened right after a gap in the checks is suspect, so it does not count as seeing the fault.
  for (const w of windows) {
    const seen = inWindow(w).filter((e) => !gapIncidents.has(e.incidentId!));
    if (seen.length === 0)
      wrong.push(`${w.flag} was injected at ${t(w.on)} and no incident opened; the Watcher did not see it.`);
  }
  // Many incidents on one service in a night usually means a noisy rule, not that many outages.
  const byRoot = new Map<string, string[]>();
  for (const o of outcomes.values()) {
    if (o.rootService) byRoot.set(o.rootService, [...(byRoot.get(o.rootService) ?? []), o.incidentId]);
  }
  for (const [svc, ids] of byRoot) {
    if (ids.length >= 3) {
      wrong.push(
        `\`${svc}\` was blamed for ${ids.length} incidents (${ids.join(", ")}). That smells like a noisy alert rule rather than ${ids.length} separate outages; please check them before approving all ${ids.length} PRs.`,
      );
    }
  }

  const gapNote = (id: string) =>
    gapIncidents.has(id) ? " (opened right after a gap in the checks; possibly a false alarm)" : "";
  const needs: string[] = [];
  for (const o of outcomes.values()) {
    if (o.outcome.startsWith("passed"))
      needs.push(
        `Approve PR #${o.prNumber} for ${o.incidentId} (\`${o.rootService}\`): gate passed. ${o.prUrl ?? ""}${gapNote(o.incidentId)}`,
      );
    else if (o.prNumber)
      needs.push(
        `PR #${o.prNumber} for ${o.incidentId} needs a human: ${o.reason ?? o.outcome}. ${o.prUrl ?? ""}${gapNote(o.incidentId)}`,
      );
    else
      needs.push(
        `${o.incidentId} (\`${o.rootService}\`) has no PR: ${o.reason ?? o.outcome}.${gapNote(o.incidentId)}`,
      );
  }
  for (const e of opened)
    if (!outcomes.has(e.incidentId!))
      needs.push(`${e.incidentId} was still being worked on when the shift ended.${gapNote(e.incidentId!)}`);

  const rows = opened.map((e) => {
    const o = outcomes.get(e.incidentId!);
    const pr = o?.prNumber ? `[#${o.prNumber}](${o.prUrl})` : "-";
    return `| ${e.incidentId} | ${t(e)} | ${o?.rootService ? `\`${o.rootService}\`` : "-"} | ${o?.confidence ?? "-"} | ${pr} | ${o?.outcome ?? "in progress"} |`;
  });

  const markdown = [
    `# Morning report: ${r.day}`,
    ``,
    `Good morning. Here is what happened while you were asleep${first && last ? `, from ${t(first)} to ${t(last)} (${hours.toFixed(1)} h)` : ""}.`,
    ``,
    `- ${opened.length} incident(s) detected, ${prs.length} pull request(s) opened`,
    `- SonarQube gate: ${count("passed-first-try")} passed first try, ${count("passed-after-retry")} passed after a retry, ${count("needs-human") + count("rejected")} need you`,
    `- ${starts.length - 1} restart(s), ${llmCalls} model call(s) (cap ${r.llmCap})`,
    ``,
    `## Incidents`,
    ``,
    `| Incident | Detected | Root cause | Confidence | PR | Gate |`,
    `| --- | --- | --- | --- | --- | --- |`,
    ...(rows.length ? rows : ["| - | - | - | - | - | quiet night |"]),
    ``,
    `## What went wrong`,
    ``,
    ...(wrong.length
      ? wrong.map((w) => `- ${w}`)
      : ["- Nothing I noticed. That is either a good night or a blind spot."]),
    ``,
    `## Needs you`,
    ``,
    ...(needs.length ? needs.map((n) => `- ${n}`) : ["- Nothing. Go get coffee."]),
    ``,
    `## main on SonarQube Cloud`,
    ``,
    r.main.error
      ? `- Could not read it: ${r.main.error}`
      : `- Quality gate: ${r.main.gate ?? "unknown"}; open issues: ${r.main.openIssues ?? "unknown"}`,
    ``,
    `## About these incidents`,
    ``,
    `They were injected on purpose, on the public schedule in \`chaos/schedule.yaml\`. The agents never read it.`,
    injected.length
      ? `Tonight's chaos log lists ${injected.length} injection(s): ${injected.map((e) => `${t(e)} ${String(e.data.flag)}`).join(", ")}.`
      : `No chaos log was found for this night.`,
    ...(windows.length
      ? [
          ``,
          `| Fault | Window | Incidents opened in the window (or within 10 min after) |`,
          `| --- | --- | --- |`,
          ...windows.map(
            (w) =>
              `| ${w.flag} | ${t(w.on)}–${hhmm(w.end, r.timeZone)} | ${
                inWindow(w)
                  .map((e) => `${e.incidentId}${gapIncidents.has(e.incidentId!) ? " (after a gap)" : ""}`)
                  .join(", ") || "none"
              } |`,
          ),
        ]
      : []),
  ].join("\n");

  const short = [
    `Good morning. ${opened.length} incident(s), ${prs.length} PR(s): ${count("passed-first-try") + count("passed-after-retry")} passed the SonarQube gate, ${count("needs-human") + count("rejected")} need you.`,
    starts.length > 1 ? `${starts.length - 1} restart(s), all resumed from the journal.` : "",
    needs[0] ? `First thing: ${needs[0]}` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return { markdown, short };
}

export async function mainBranchStatus(sonar: SonarApi | undefined): Promise<MainBranchStatus> {
  if (!sonar) return { error: "SonarQube Cloud is not configured" };
  try {
    const [gate, issues] = await Promise.all([
      sonar.gate({ branch: "main" }),
      sonar.issues({ branch: "main" }),
    ]);
    return { gate: gate ?? "not analysed", openIssues: issues.length };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export async function postWebhook(
  url: string,
  text: string,
  doFetch: typeof fetch = fetch,
): Promise<boolean> {
  if (!url) return false;
  // Discord reads `content`, Slack reads `text`.
  const res = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: text.slice(0, 1900), text }),
    signal: AbortSignal.timeout(10_000),
  });
  return res.ok;
}

export async function writeMorningReport(o: {
  day: string;
  root: string;
  config: Config;
  sonar?: SonarApi;
}): Promise<{ path: string; short: string }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.day) || Number.isNaN(Date.parse(`${o.day}T00:00:00Z`))) {
    throw new Error(`invalid report day (expected YYYY-MM-DD): ${o.day}`);
  }
  const runsDir = resolve(o.root, o.config.RUNS_DIR);
  const { markdown, short } = buildReport({
    day: o.day,
    timeZone: o.config.TZ,
    events: readEvents(runsDir, o.day),
    chaos: readEvents(runsDir, o.day, "events.jsonl").filter((e) => e.agent === "chaos"),
    main: await mainBranchStatus(o.sonar),
    llmCap: o.config.MAX_LLM_CALLS_PER_NIGHT,
  });
  const path = join(resolve(o.root, o.config.REPORTS_DIR), `${o.day}.md`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${markdown}\n`);
  await postWebhook(o.config.NOTIFY_WEBHOOK_URL, short).catch(() => false);
  return { path, short };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const day = process.argv[2] ?? latestDay(resolve(root, config.RUNS_DIR));
  if (!day) throw new Error("no night to report on yet (runs/ is empty)");
  const sonar = config.SONAR_PROJECT_KEY
    ? new SonarCloud({
        host: config.SONAR_HOST,
        projectKey: config.SONAR_PROJECT_KEY,
        token: config.SONAR_TOKEN,
      })
    : undefined;
  const r = await writeMorningReport({ day, root, config, sonar });
  console.log(`${r.path}\n\n${r.short}`);
}

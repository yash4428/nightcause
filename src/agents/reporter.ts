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

  const needs: string[] = [];
  for (const o of outcomes.values()) {
    if (o.outcome.startsWith("passed"))
      needs.push(
        `Approve PR #${o.prNumber} for ${o.incidentId} (\`${o.rootService}\`): gate passed. ${o.prUrl ?? ""}`,
      );
    else if (o.prNumber)
      needs.push(
        `PR #${o.prNumber} for ${o.incidentId} needs a human: ${o.reason ?? o.outcome}. ${o.prUrl ?? ""}`,
      );
    else needs.push(`${o.incidentId} (\`${o.rootService}\`) has no PR: ${o.reason ?? o.outcome}.`);
  }
  for (const e of opened)
    if (!outcomes.has(e.incidentId!))
      needs.push(`${e.incidentId} was still being worked on when the shift ended.`);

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

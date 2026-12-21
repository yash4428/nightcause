/**
 * The night shift: the long-running process (`npm run shift`). Safe to kill at any moment, including `kill -9`.
 *
 * On start it logs the shift, notices if the previous process died without a goodbye, and RESUMEs every incident whose
 * durable pipeline had not finished. Then, every WATCH_INTERVAL_SEC, the Watcher reads telemetry; each new incident is
 * queued (state/incidents.json) and handed to its durable pipeline, one incident at a time, while watching continues.
 * At SHIFT_END the Reporter writes the morning report and the process exits. SIGINT/SIGTERM write a final log line, but
 * nothing depends on it: every step is already checkpointed in the Omega journal.
 *
 *     npm run shift                  run until SHIFT_END (local time in TZ)
 *     npm run shift -- --hours 6.5   run for a fixed time instead
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, secretValues, type Config } from "../config.js";
import { watchOnce } from "../agents/watcher.js";
import { writeMorningReport } from "../agents/reporter.js";
import type { GraphStore } from "../graph/graph-store.js";
import { FalkorGraphStore } from "../graph/falkor-store.js";
import { MemoryGraphStore } from "../graph/memory-store.js";
import { OctokitGitHub, githubToken, type GitHubApi } from "../integrations/github.js";
import { Budget, OmegaLlm, type Llm } from "../integrations/llm.js";
import { SonarCloud, UNCONFIGURED_SONAR, type SonarApi } from "../integrations/sonar.js";
import { runTirion } from "../integrations/tirion.js";
import { Logger, zonedParts } from "../log/logger.js";
import { EffectsStore } from "../state/effects.js";
import type { Incident } from "../types.js";
import { openJournal } from "./durable.js";
import { runIncident, type PipelineDeps } from "./incident-pipeline.js";

type QueueEntry = { incident: Incident; status: "queued" | "running" | "done"; queuedAt: string };
type Queue = Record<string, QueueEntry>;

export function readQueue(file: string): Queue {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Queue) : {};
}

export function writeQueue(file: string, q: Queue): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(q, null, 2));
  renameSync(`${file}.tmp`, file);
}

/** Next wall-clock time HH:MM in `timeZone` strictly after `from` (minute resolution). */
export function nextLocalTime(from: number, hhmm: string, timeZone: string): number {
  const target = hhmm;
  let t = Math.ceil(from / 60_000) * 60_000;
  for (let i = 0; i < 48 * 60; i++, t += 60_000) {
    if (t > from && zonedParts(new Date(t), timeZone).time.slice(0, 5) === target) return t;
  }
  throw new Error(`could not find ${hhmm} in ${timeZone}`);
}

/** The last event of the previous shift log, if it ended without a clean goodbye. */
export function uncleanStop(runsDir: string): { at: string; last: string } | undefined {
  if (!existsSync(runsDir)) return undefined;
  const days = readdirSync(runsDir)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  for (const day of days.reverse()) {
    const file = join(runsDir, day, "events.jsonl");
    if (!existsSync(file)) continue;
    const lines = readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
    const shiftLines = lines
      .map((l) => JSON.parse(l) as { ts: string; agent: string; event: string })
      .filter((e) => e.agent !== "chaos");
    const last = shiftLines.at(-1);
    if (!last) continue;
    if (last.event === "shift.end" || last.event === "process.stopped") return undefined;
    return { at: last.ts, last: last.event };
  }
  return undefined;
}

export interface ShiftInfo {
  day: string;
  startedAt: number;
  endsAt: number;
}

/**
 * The shift this process belongs to. A restart before the shift's end joins it (same log folder, same end time);
 * otherwise a new shift starts, ending at SHIFT_END or after `--hours`.
 */
export function currentShift(
  file: string,
  now: number,
  argv: string[],
  config: Pick<Config, "SHIFT_END" | "TZ">,
): ShiftInfo {
  if (existsSync(file)) {
    const s = JSON.parse(readFileSync(file, "utf8")) as ShiftInfo;
    if (s.endsAt > now) return s;
  }
  const hoursAt = argv.indexOf("--hours");
  const endsAt =
    hoursAt > -1
      ? now + Number(argv[hoursAt + 1]) * 3_600_000
      : nextLocalTime(now, config.SHIFT_END, config.TZ);
  const s = { day: zonedParts(new Date(now), config.TZ).day, startedAt: now, endsAt };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(s));
  return s;
}

async function openGraph(config: Config, logger: Logger): Promise<GraphStore> {
  try {
    return await FalkorGraphStore.connect(config.FALKORDB_URL);
  } catch (err) {
    logger.log({
      agent: "investigator",
      event: "fallback",
      message: `FalkorDB unreachable (${(err as Error).message}); using the in-memory graph for this shift`,
    });
    return new MemoryGraphStore();
  }
}

/** An Llm that logs every call (the morning report and log summary count them). */
function loggedLlm(inner: Llm, logger: Logger): Llm {
  return {
    async ask(incidentId, agentName, instructions, input) {
      const r = await inner.ask(incidentId, agentName, instructions, input);
      logger.log({
        agent: agentName.toLowerCase() === "investigator" ? "investigator" : "reporter",
        event: r.ok ? "llm.call" : "llm.skipped",
        message: r.ok ? `${agentName} model call` : `${agentName} model call skipped: ${r.reason}`,
        incidentId,
      });
      return r;
    },
  };
}

export async function main(argv = process.argv): Promise<void> {
  const config = loadConfig();
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const stateDir = resolve(root, config.STATE_DIR);
  const runsDir = resolve(root, config.RUNS_DIR);
  const startedAt = Date.now();
  const shift = currentShift(join(stateDir, "shift.json"), startedAt, argv, config);
  const logger = new Logger({ runsDir, timeZone: config.TZ, secrets: secretValues(config), day: shift.day });
  const log = logger.for("shift");
  const endsAt = shift.endsAt;

  const unclean = uncleanStop(runsDir);
  if (unclean) {
    log(
      "process.died",
      `the previous process stopped without a goodbye (last event "${unclean.last}" at ${unclean.at})`,
      {
        data: { ...unclean },
      },
    );
  }
  log(
    "shift.start",
    `night shift started; ends ${new Date(endsAt).toISOString()}; watching every ${config.WATCH_INTERVAL_SEC} s`,
    {
      data: { endsAt, pid: process.pid },
    },
  );

  const effects = new EffectsStore(join(stateDir, "effects.json"));
  const budget = new Budget(
    join(stateDir, "budget.json"),
    { perIncident: config.MAX_LLM_CALLS_PER_INCIDENT, perNight: config.MAX_LLM_CALLS_PER_NIGHT },
    logger.day,
  );
  const omega = new OmegaLlm(config.OMEGA_MODEL, budget);
  if (!omega.configured) log("fallback", "no OMEGA_MODEL configured: diagnoses use template explanations");
  const llm = loggedLlm(omega, logger);
  const graph = await openGraph(config, logger);
  let github: GitHubApi;
  try {
    github = new OctokitGitHub(githubToken(config.GITHUB_TOKEN), config.GITHUB_REPO);
  } catch (err) {
    log("config.missing", `GitHub unavailable: ${(err as Error).message}`);
    throw err;
  }
  let sonar: SonarApi = UNCONFIGURED_SONAR;
  if (config.SONAR_PROJECT_KEY) {
    sonar = new SonarCloud({
      host: config.SONAR_HOST,
      projectKey: config.SONAR_PROJECT_KEY,
      token: config.SONAR_TOKEN,
    });
  } else {
    log(
      "fallback",
      "SONAR_PROJECT_KEY is not set: every PR will wait for a human instead of the quality gate",
    );
  }

  const deps: PipelineDeps = {
    journal: openJournal(join(stateDir, "journal.jsonl")),
    logger,
    maxRetries: config.MAX_FIX_RETRIES,
    investigator: { graph, jaegerUrl: config.JAEGER_URL, llm },
    fixer: {
      repoRoot: root,
      worktreesDir: join(stateDir, "worktrees"),
      tirionBin: config.TIRION_BIN,
      runTirion,
      github,
      effects,
    },
    gatekeeper: { sonar, github, effects, maxRetries: config.MAX_FIX_RETRIES },
  };

  const queueFile = join(stateDir, "incidents.json");
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      log("process.stopped", `stopped by ${signal}; every finished step is saved, a restart resumes`);
      process.exit(130);
    });
  }

  // Unfinished pipelines from a previous process go first; runIncident logs where each one resumes.
  let working = Promise.resolve();
  const drain = () => {
    working = working.then(async () => {
      for (;;) {
        const q = readQueue(queueFile);
        const next = Object.values(q)
          .filter((e) => e.status !== "done")
          .sort(
            (a, b) =>
              (a.status === "running" ? -1 : 0) - (b.status === "running" ? -1 : 0) ||
              a.queuedAt.localeCompare(b.queuedAt),
          )[0];
        if (!next || stopping) return;
        q[next.incident.id] = { ...next, status: "running" };
        writeQueue(queueFile, q);
        try {
          await runIncident(next.incident, deps);
        } catch (err) {
          log("pipeline.error", `${next.incident.id}: ${(err as Error).message}`, {
            incidentId: next.incident.id,
          });
        }
        const after = readQueue(queueFile);
        after[next.incident.id] = { ...after[next.incident.id]!, status: "done" };
        writeQueue(queueFile, after);
      }
    });
  };
  const pending = Object.values(readQueue(queueFile)).filter((e) => e.status !== "done");
  if (pending.length > 0)
    log(
      "resume.queue",
      `${pending.length} unfinished incident(s) from before: ${pending.map((e) => e.incident.id).join(", ")}`,
    );
  drain();

  while (Date.now() < endsAt) {
    const r = await watchOnce({ stateDir, prometheusUrl: config.PROMETHEUS_URL, logger });
    if (r.opened.length > 0) {
      const q = readQueue(queueFile);
      for (const i of r.opened)
        q[i.id] = { incident: i, status: "queued", queuedAt: new Date().toISOString() };
      writeQueue(queueFile, q);
      drain();
    }
    await new Promise((res) =>
      setTimeout(res, Math.min(config.WATCH_INTERVAL_SEC * 1000, Math.max(0, endsAt - Date.now()))),
    );
  }

  stopping = true;
  log(
    "shift.wrapping-up",
    "shift time is over; finishing the incident in progress, then writing the morning report",
  );
  await working;
  const report = await writeMorningReport({
    day: logger.day,
    root,
    config,
    sonar: sonar.configured === false ? undefined : sonar,
  });
  log("report.written", `morning report written: ${report.path}`);
  await graph.close();
  log("shift.end", `night shift ended after ${((Date.now() - startedAt) / 3_600_000).toFixed(2)} h`);
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

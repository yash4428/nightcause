/**
 * Chaos runner: a separate process, not an agent. It plays chaos/schedule.yaml against the OpenTelemetry Demo by
 * editing the demo's flagd config (src/flagd/demo.flagd.json, hot-reloaded by flagd), and logs every switch to
 * runs/<date>/chaos.log. Progress lives in state/chaos.json, so a restarted runner continues the same schedule.
 * The agents never read the schedule or this state.
 *
 *     npm run chaos                 start the schedule now (or continue a started one)
 *     npm run chaos -- --reset      start over (turns every scheduled flag off first)
 *     npm run chaos -- --reset --schedule chaos/schedule-compressed.yaml   play another public schedule
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/log/logger.js";

export interface Fault {
  at: string;
  flag: string;
  variant: string;
  for: string;
  expect?: string;
}

export interface ChaosState {
  startedAt: number;
  /** Keys `<index>:on` / `<index>:off` of switches already made. */
  done: string[];
}

export function durationMs(text: string): number {
  const m = /^(\d+)\s*(s|m|h)$/.exec(text.trim());
  if (!m) throw new Error(`bad duration "${text}" (use 90s, 25m or 2h)`);
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as "s" | "m" | "h"];
}

export function loadSchedule(file: string): Fault[] {
  const doc = parse(readFileSync(file, "utf8")) as { faults?: Fault[] };
  const faults = doc.faults ?? [];
  for (const f of faults) {
    durationMs(f.at);
    durationMs(f.for);
    if (!f.flag || !f.variant) throw new Error(`fault at ${f.at} needs a flag and a variant`);
  }
  return faults;
}

interface FlagdFile {
  flags: Record<string, { defaultVariant: string; variants: Record<string, unknown> }>;
}

/** Check every scheduled flag and variant exists in the demo's flagd file. */
export function checkAgainstFlagd(faults: Fault[], flagd: FlagdFile): string[] {
  const problems: string[] = [];
  for (const f of faults) {
    const flag = flagd.flags[f.flag];
    if (!flag) problems.push(`flag ${f.flag} is not in demo.flagd.json`);
    else if (!(f.variant in flag.variants)) {
      problems.push(
        `${f.flag} has no variant "${f.variant}" (has: ${Object.keys(flag.variants).join(", ")})`,
      );
    }
  }
  return problems;
}

/** Set a flag's default variant, writing valid JSON atomically (temp file + rename). Returns the previous variant. */
export function setVariant(flagdPath: string, flag: string, variant: string): string {
  const doc = JSON.parse(readFileSync(flagdPath, "utf8")) as FlagdFile;
  const entry = doc.flags[flag];
  if (!entry) throw new Error(`no flag ${flag}`);
  if (!(variant in entry.variants)) throw new Error(`${flag} has no variant ${variant}`);
  const before = entry.defaultVariant;
  entry.defaultVariant = variant;
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  JSON.parse(text);
  writeFileSync(`${flagdPath}.tmp`, text);
  renameSync(`${flagdPath}.tmp`, flagdPath);
  return before;
}

export interface Switch {
  key: string;
  index: number;
  flag: string;
  variant: string;
  dueAt: number;
  kind: "on" | "off";
}

/** Every switch of the schedule with its due time. */
export function switches(faults: Fault[], startedAt: number): Switch[] {
  return faults
    .flatMap((f, index) => {
      const on = startedAt + durationMs(f.at);
      return [
        { key: `${index}:on`, index, flag: f.flag, variant: f.variant, dueAt: on, kind: "on" as const },
        {
          key: `${index}:off`,
          index,
          flag: f.flag,
          variant: "off",
          dueAt: on + durationMs(f.for),
          kind: "off" as const,
        },
      ];
    })
    .sort((a, b) => a.dueAt - b.dueAt);
}

/** Switches due at `now` that have not been made yet. */
export const dueSwitches = (all: Switch[], state: ChaosState, now: number) =>
  all.filter((s) => s.dueAt <= now && !state.done.includes(s.key));

function saveState(file: string, s: ChaosState): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(s));
  renameSync(`${file}.tmp`, file);
}

async function main(): Promise<void> {
  const config = loadConfig();
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  // --schedule <file> plays another public schedule (e.g. chaos/schedule-compressed.yaml); default chaos/schedule.yaml
  const custom = process.argv[process.argv.indexOf("--schedule") + 1];
  const scheduleFile =
    process.argv.includes("--schedule") && custom ? resolve(custom) : join(root, "chaos", "schedule.yaml");
  const faults = loadSchedule(scheduleFile);
  const flagdPath = resolve(root, config.DEMO_REPO_PATH, "src", "flagd", "demo.flagd.json");
  const stateFile = resolve(root, config.STATE_DIR, "chaos.json");
  const logger = new Logger({
    runsDir: resolve(root, config.RUNS_DIR),
    timeZone: config.TZ,
    textFile: "chaos.log",
  });
  const log = logger.for("chaos");

  const problems = checkAgainstFlagd(faults, JSON.parse(readFileSync(flagdPath, "utf8")) as FlagdFile);
  if (problems.length > 0)
    throw new Error(`schedule does not match the demo's flags: ${problems.join("; ")}`);

  let state: ChaosState | undefined = existsSync(stateFile)
    ? (JSON.parse(readFileSync(stateFile, "utf8")) as ChaosState)
    : undefined;
  if (process.argv.includes("--reset") || !state) {
    for (const f of faults) setVariant(flagdPath, f.flag, "off");
    state = { startedAt: Date.now(), done: [] };
    saveState(stateFile, state);
    log("chaos.start", `schedule started: ${faults.length} faults, all flags reset to off`, {
      data: { faults: faults.map((f) => ({ ...f })) },
    });
  } else {
    log("chaos.continue", `continuing the schedule started at ${new Date(state.startedAt).toISOString()}`);
  }

  const all = switches(faults, state.startedAt);
  const stop = (signal: string) => {
    log("chaos.stopped", `runner stopped by ${signal}; flags are left as they are, a restart continues`);
    process.exit(130);
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  while (state.done.length < all.length) {
    for (const s of dueSwitches(all, state, Date.now())) {
      const before = setVariant(flagdPath, s.flag, s.variant);
      state.done.push(s.key);
      saveState(stateFile, state);
      const f = faults[s.index]!;
      log(
        s.kind === "on" ? "fault.on" : "fault.off",
        s.kind === "on"
          ? `INJECTED #${s.index + 1} ${s.flag}=${s.variant} (was ${before}) for ${f.for}; expect: ${f.expect ?? "-"}`
          : `REVERTED #${s.index + 1} ${s.flag}=off`,
        { data: { index: s.index, flag: s.flag, variant: s.variant, before } },
      );
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
  log("chaos.done", "schedule finished; every flag is off");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

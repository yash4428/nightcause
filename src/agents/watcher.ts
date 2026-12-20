/**
 * Watcher agent: one tick reads telemetry, applies the rules in watcher-rules.ts, persists its state and logs what
 * changed. State lives in state/watcher.json (atomic write), so a restart keeps baselines and open incidents.
 * The night loop calls `watchOnce` every WATCH_INTERVAL_SEC and starts a pipeline for each opened incident.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readSamples, type Fetch } from "../integrations/telemetry.js";
import type { Logger } from "../log/logger.js";
import type { Incident } from "../types.js";
import { DEFAULT_RULES, emptyState, tick, type WatcherRules, type WatcherState } from "./watcher-rules.js";

export interface WatcherDeps {
  stateDir: string;
  prometheusUrl: string;
  logger: Logger;
  rules?: WatcherRules;
  fetch?: Fetch;
  now?: () => number;
}

const stateFile = (dir: string) => join(dir, "watcher.json");

export function loadWatcherState(dir: string): WatcherState {
  const file = stateFile(dir);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as WatcherState) : emptyState();
}

export function saveWatcherState(dir: string, state: WatcherState): void {
  const file = stateFile(dir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(state));
  renameSync(`${file}.tmp`, file);
}

export interface WatchResult {
  opened: Incident[];
  merged: Incident[];
  closed: Incident[];
  open: Incident[];
  /** True when telemetry could not be read this tick (logged; state left unchanged). */
  telemetryDown: boolean;
}

export async function watchOnce(deps: WatcherDeps): Promise<WatchResult> {
  const log = deps.logger.for("watcher");
  const now = (deps.now ?? Date.now)();
  const prev = loadWatcherState(deps.stateDir);
  let samples;
  try {
    samples = await readSamples(deps.prometheusUrl, prev.seen, deps.fetch);
  } catch (err) {
    // A telemetry outage must not look like every service going silent, so the tick is skipped entirely.
    log("telemetry.down", `could not read Prometheus: ${(err as Error).message}; tick skipped`);
    const open = prev.incidents.filter((i) => i.status === "open");
    return { opened: [], merged: [], closed: [], open, telemetryDown: true };
  }

  const r = tick(samples, prev, now, deps.rules ?? DEFAULT_RULES);
  saveWatcherState(deps.stateDir, r.state);

  for (const i of r.opened) {
    log("incident.opened", `opened ${i.id} on ${i.affectedServices.join(", ")}: ${i.evidence.join("; ")}`, {
      incidentId: i.id,
      data: { services: i.affectedServices, symptoms: i.symptoms },
    });
  }
  for (const i of r.merged) {
    log(
      "incident.merged",
      `new symptoms merged into ${i.id}; services now ${i.affectedServices.join(", ")}`,
      {
        incidentId: i.id,
      },
    );
  }
  for (const i of r.closed) {
    log("incident.closed", `closed ${i.id}: signals normal for ${i.healthyIntervals} intervals`, {
      incidentId: i.id,
    });
  }
  const open = r.state.incidents.filter((i) => i.status === "open");
  log("tick", `${samples.length} services, ${r.symptoms.length} symptoms, ${open.length} open incidents`, {
    data: { services: samples.length, symptoms: r.symptoms.length, open: open.map((i) => i.id) },
  });
  return { opened: r.opened, merged: r.merged, closed: r.closed, open, telemetryDown: false };
}

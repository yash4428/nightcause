/** Reading a night's logs back: the events every report and summary is built from (never typed by hand). */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface ShiftEvent {
  ts: string;
  agent: string;
  incidentId?: string;
  step?: string;
  event: string;
  data: { message: string } & Record<string, unknown>;
}

export function readEvents(runsDir: string, day: string, file = "events.jsonl"): ShiftEvent[] {
  const path = join(runsDir, day, file);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as ShiftEvent];
      } catch {
        return []; // a line torn by a hard kill
      }
    });
}

export function latestDay(runsDir: string): string | undefined {
  if (!existsSync(runsDir)) return undefined;
  return readdirSync(runsDir)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && existsSync(join(runsDir, d, "events.jsonl")))
    .sort()
    .at(-1);
}

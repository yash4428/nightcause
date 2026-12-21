/**
 * Shift logger. Two files per night under runs/<YYYY-MM-DD>/:
 *   night-shift.log  `HH:MM:SS [agent] message`
 *   events.jsonl     `{ ts, agent, incidentId?, step?, event, data }`
 * Writes are synchronous appends, so a hard kill loses at most the line being written.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type AgentName = "watcher" | "investigator" | "fixer" | "gatekeeper" | "reporter" | "shift" | "chaos";

export interface LogEvent {
  agent: AgentName;
  event: string;
  message: string;
  incidentId?: string;
  step?: string;
  data?: Record<string, unknown>;
}

export interface LoggerOptions {
  runsDir: string;
  timeZone: string;
  secrets?: string[];
  now?: () => Date;
  /** File name for the human-readable log (the chaos runner uses chaos.log). */
  textFile?: string;
  /** The shift's folder name; a restarted process passes the day its shift started, so one night stays in one folder. */
  day?: string;
}

/** Date and time parts in the shift's time zone. */
export function zonedParts(date: Date, timeZone: string): { day: string; time: string } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:${p.second}` };
}

export function redact(text: string, secrets: string[]): string {
  return secrets.reduce((out, s) => out.split(s).join("[redacted]"), text);
}

export class Logger {
  private readonly now: () => Date;
  private readonly secrets: string[];
  private readonly textFile: string;
  /** The shift's date is fixed when the logger is created, so a night that crosses midnight stays in one folder. */
  readonly day: string;
  readonly dir: string;

  constructor(private readonly opts: LoggerOptions) {
    this.now = opts.now ?? (() => new Date());
    this.secrets = opts.secrets ?? [];
    this.textFile = opts.textFile ?? "night-shift.log";
    this.day = opts.day ?? zonedParts(this.now(), opts.timeZone).day;
    this.dir = join(opts.runsDir, this.day);
    mkdirSync(this.dir, { recursive: true });
  }

  log(e: LogEvent): void {
    const at = this.now();
    const { time } = zonedParts(at, this.opts.timeZone);
    const scope = [e.incidentId, e.step].filter(Boolean).join(" ");
    const line = `${time} [${e.agent}] ${scope ? `${scope}: ` : ""}${e.message}`;
    appendFileSync(join(this.dir, this.textFile), `${redact(line, this.secrets)}\n`);
    const record = {
      ts: at.toISOString(),
      agent: e.agent,
      ...(e.incidentId ? { incidentId: e.incidentId } : {}),
      ...(e.step ? { step: e.step } : {}),
      event: e.event,
      data: { message: e.message, ...e.data },
    };
    appendFileSync(join(this.dir, "events.jsonl"), `${redact(JSON.stringify(record), this.secrets)}\n`);
  }

  /** A logger bound to one agent, for brevity at call sites. */
  for(agent: AgentName) {
    return (event: string, message: string, extra: Omit<LogEvent, "agent" | "event" | "message"> = {}) =>
      this.log({ agent, event, message, ...extra });
  }
}

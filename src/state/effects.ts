/**
 * Idempotency ledger for external side effects (branch, commit, PR, label, webhook post).
 *
 * Every effect has the key `<incidentId>:<step>:<attempt>` and is recorded in state/effects.json once it is done.
 * Before acting, `once()` checks the ledger and then asks the caller's `alreadyDone()` probe (for example: does the
 * branch or PR already exist on GitHub?). Either answer short-circuits the action, so a restart after a crash between
 * "PR opened" and "ledger written" still never opens a second PR.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface EffectRecord {
  key: string;
  doneAt: string;
  result: unknown;
  /** How the effect was found done: by running it now, from the ledger, or by the remote probe. */
  source: "ran" | "remote";
}

export function effectKey(incidentId: string, step: string, attempt: number): string {
  if (!incidentId || !step || !Number.isInteger(attempt) || attempt < 0) {
    throw new Error(`Bad effect key parts: ${incidentId}/${step}/${attempt}`);
  }
  return `${incidentId}:${step}:${attempt}`;
}

export class EffectsStore {
  constructor(private readonly file: string) {}

  private read(): Record<string, EffectRecord> {
    if (!existsSync(this.file)) return {};
    return JSON.parse(readFileSync(this.file, "utf8")) as Record<string, EffectRecord>;
  }

  private write(all: Record<string, EffectRecord>): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
    renameSync(tmp, this.file);
  }

  get(key: string): EffectRecord | undefined {
    return this.read()[key];
  }

  record(key: string, result: unknown, source: EffectRecord["source"]): EffectRecord {
    const all = this.read();
    const rec: EffectRecord = { key, doneAt: new Date().toISOString(), result, source };
    all[key] = rec;
    this.write(all);
    return rec;
  }

  /**
   * Run `action` at most once for `key`. Returns the stored or fresh result and whether it was skipped.
   * `alreadyDone` may return the remote result (truthy) when the effect exists outside the ledger.
   */
  async once<T>(
    key: string,
    action: () => Promise<T>,
    alreadyDone?: () => Promise<T | undefined>,
  ): Promise<{ result: T; skipped: boolean; via: "ledger" | "remote" | "ran" }> {
    const known = this.get(key);
    if (known) return { result: known.result as T, skipped: true, via: "ledger" };
    const remote = alreadyDone ? await alreadyDone() : undefined;
    if (remote !== undefined) {
      this.record(key, remote, "remote");
      return { result: remote, skipped: true, via: "remote" };
    }
    const result = await action();
    this.record(key, result, "ran");
    return { result, skipped: false, via: "ran" };
  }
}

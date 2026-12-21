import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadWatcherState, watchOnce } from "../src/agents/watcher.js";
import type { Fetch } from "../src/integrations/telemetry.js";
import { Logger } from "../src/log/logger.js";

const vector = (rows: Record<string, number>) =>
  JSON.stringify({
    status: "success",
    data: {
      resultType: "vector",
      result: Object.entries(rows).map(([service_name, v]) => ({
        metric: { service_name },
        value: [0, String(v)],
      })),
    },
  });

/** Prometheus stand-in: payment's error rate is whatever `errors` holds when queried. */
function prom(errors: { payment: number }): Fetch {
  return (async (url: string | URL | Request) => {
    const q = new URL(String(url)).searchParams.get("query") ?? "";
    if (q.includes("histogram_quantile")) return new Response(vector({ payment: 50, checkout: 80 }));
    if (q.includes("STATUS_CODE_ERROR")) return new Response(vector({ payment: errors.payment }));
    return new Response(vector({ payment: 1, checkout: 1 }));
  }) as Fetch;
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "watcher-"));
  const logger = new Logger({ runsDir: join(dir, "runs"), timeZone: "Asia/Kolkata" });
  return { dir, logger, stateDir: join(dir, "state") };
}

describe("watchOnce", () => {
  it("opens an incident, persists state across calls and logs it", async () => {
    const { logger, stateDir } = setup();
    const errors = { payment: 0 };
    let t = Date.parse("2026-12-21T00:00:00Z");
    const deps = { stateDir, prometheusUrl: "http://prom", logger, fetch: prom(errors), now: () => t };
    await watchOnce(deps);
    errors.payment = 0.5;
    t += 120_000;
    expect((await watchOnce(deps)).opened).toEqual([]); // one bad tick is not yet an incident
    t += 120_000;
    const r = await watchOnce(deps);
    expect(r.opened.map((i) => i.id)).toEqual(["inc-001"]);
    expect(loadWatcherState(stateDir).incidents[0]?.affectedServices).toEqual(["payment"]);
    const text = readFileSync(join(logger.dir, "night-shift.log"), "utf8");
    expect(text).toMatch(/\[watcher\] inc-001: opened inc-001 on payment: payment error_rate=0.5/);
  });

  it("skips the tick when Prometheus is down, without marking services silent", async () => {
    const { logger, stateDir } = setup();
    const ok = prom({ payment: 0 });
    let t = Date.parse("2026-12-21T00:00:00Z");
    await watchOnce({ stateDir, prometheusUrl: "http://prom", logger, fetch: ok, now: () => t });
    const down = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as Fetch;
    for (let i = 0; i < 4; i++) {
      t += 120_000;
      const r = await watchOnce({
        stateDir,
        prometheusUrl: "http://prom",
        logger,
        fetch: down,
        now: () => t,
      });
      expect(r.telemetryDown).toBe(true);
    }
    expect(loadWatcherState(stateDir).silentTicks.payment).toBe(0);
    expect(readFileSync(join(logger.dir, "night-shift.log"), "utf8")).toContain("tick skipped");
  });
});

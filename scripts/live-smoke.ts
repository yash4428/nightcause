/**
 * Live smoke test against the running demo stack (no GitHub, Tirion or Sonar): watch real telemetry, inject one fault
 * by flag, wait for the Watcher to open an incident, run the Investigator on real Jaeger traces and FalkorDB, revert.
 * Writes to a throwaway state folder and logs to runs-smoke/ (not committed).
 *
 *     npx tsx scripts/live-smoke.ts paymentFailure 100%
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setVariant } from "../chaos/runner.js";
import { investigate } from "../src/agents/investigator.js";
import { watchOnce } from "../src/agents/watcher.js";
import { loadConfig } from "../src/config.js";
import { FalkorGraphStore } from "../src/graph/falkor-store.js";
import { Budget, OmegaLlm } from "../src/integrations/llm.js";
import { Logger } from "../src/log/logger.js";

const [flag = "paymentFailure", variant = "100%"] = process.argv.slice(2);
const config = loadConfig();
const flagd = resolve(config.DEMO_REPO_PATH, "src", "flagd", "demo.flagd.json");
const stateDir = mkdtempSync(join(tmpdir(), "smoke-"));
const logger = new Logger({ runsDir: "runs-smoke", timeZone: config.TZ });
const log = logger.for("shift");
const tick = () => watchOnce({ stateDir, prometheusUrl: config.PROMETHEUS_URL, logger });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

setVariant(flagd, flag, "off");
// Inject only into a healthy shop: three quiet ticks in a row, every service reporting, no incident open.
let quiet = 0;
for (let i = 0; quiet < 3; i++) {
  if (i > 40) throw new Error("the shop never became healthy; not injecting");
  const r = await tick();
  const services = JSON.parse(JSON.stringify(r)) as { open: unknown[] };
  quiet = services.open.length === 0 && r.opened.length === 0 ? quiet + 1 : 0;
  await wait(30_000);
}
log("smoke.inject", `${flag}=${variant}`);
setVariant(flagd, flag, variant);
const injectedAt = Date.now();
try {
  for (let i = 0; i < 12; i++) {
    await wait(30_000);
    const r = await tick();
    const inc = r.opened[0] ?? r.open[0];
    if (!inc) continue;
    console.log(
      `incident ${inc.id} after ${Math.round((Date.now() - injectedAt) / 1000)} s on ${inc.affectedServices.join(", ")}`,
    );
    const graph = await FalkorGraphStore.connect(config.FALKORDB_URL);
    const llm = new OmegaLlm(
      config.OMEGA_MODEL,
      new Budget(join(stateDir, "b.json"), { perIncident: 5, perNight: 5 }, "smoke"),
    );
    const d = await investigate(inc, {
      graph,
      jaegerUrl: config.JAEGER_URL,
      llm,
      onNote: (m) => log("note", m),
    });
    console.log(JSON.stringify(d, null, 2));
    console.log(`graph edges in FalkorDB: ${(await graph.edges()).length}`);
    await graph.close();
    break;
  }
} finally {
  setVariant(flagd, flag, "off");
  log("smoke.revert", `${flag}=off`);
}

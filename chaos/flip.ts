/**
 * Flip one flag by hand, for the pull-the-plug test and the demo, and log it like a scheduled fault so the morning
 * report can line it up with incidents. The agents never read this log line; it only goes to chaos.log.
 *
 *     npx tsx chaos/flip.ts paymentFailure 100%     inject
 *     npx tsx chaos/flip.ts paymentFailure off      revert
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { Logger } from "../src/log/logger.js";
import { setVariant } from "./runner.js";

const [flag, variant] = process.argv.slice(2);
if (!flag || !variant) throw new Error("usage: tsx chaos/flip.ts <flag> <variant|off>");

const config = loadConfig();
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const flagdPath = resolve(root, config.DEMO_REPO_PATH, "src", "flagd", "demo.flagd.json");
const log = new Logger({
  runsDir: resolve(root, config.RUNS_DIR),
  timeZone: config.TZ,
  textFile: "chaos.log",
}).for("chaos");

const before = setVariant(flagdPath, flag, variant);
const on = variant !== "off";
log(
  on ? "fault.on" : "fault.off",
  on ? `INJECTED by hand ${flag}=${variant} (was ${before})` : `REVERTED by hand ${flag}=off (was ${before})`,
  { data: { index: `manual:${flag}`, flag, variant, before } },
);
console.log(`${flag}: ${before} → ${variant}`);

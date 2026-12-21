/** Loads `.env` (if present) and validates the environment with zod. Secrets are never logged. */
import { existsSync } from "node:fs";
import { z } from "zod";

const num = (fallback: number) => z.coerce.number().int().positive().default(fallback);

export const ConfigSchema = z.object({
  OMEGA_MODEL: z.string().default(""),
  GITHUB_TOKEN: z.string().default(""),
  GITHUB_REPO: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "GITHUB_REPO must be owner/name"),
  SONAR_TOKEN: z.string().default(""),
  SONAR_ORG: z.string().default(""),
  SONAR_PROJECT_KEY: z.string().default(""),
  SONAR_HOST: z.string().url().default("https://sonarcloud.io"),
  PROMETHEUS_URL: z.string().url().default("http://localhost:9090"),
  JAEGER_URL: z.string().url().default("http://localhost:16686/jaeger/ui"),
  FALKORDB_URL: z.string().default("redis://localhost:6381"),
  DEMO_REPO_PATH: z.string().default("../graphhacks/opentelemetry-demo"),
  NOTIFY_WEBHOOK_URL: z.string().default(""),
  TIRION_BIN: z.string().default("tirion"),
  SHIFT_END: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .default("07:00"),
  TZ: z.string().default("Asia/Kolkata"),
  WATCH_INTERVAL_SEC: num(120),
  MAX_FIX_RETRIES: z.coerce.number().int().min(0).default(2),
  MAX_LLM_CALLS_PER_INCIDENT: num(20),
  MAX_LLM_CALLS_PER_NIGHT: num(300),
  STATE_DIR: z.string().default("state"),
  RUNS_DIR: z.string().default("runs"),
  REPORTS_DIR: z.string().default("reports"),
});

export type Config = z.infer<typeof ConfigSchema>;

/** Names whose values must never appear in logs. */
export const SECRET_KEYS = ["GITHUB_TOKEN", "SONAR_TOKEN", "NOTIFY_WEBHOOK_URL"] as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env, envFile = ".env"): Config {
  if (env === process.env && existsSync(envFile)) process.loadEnvFile(envFile);
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid configuration: ${problems}`);
  }
  return parsed.data;
}

/** Values to scrub from any text before it is written to a log. */
export function secretValues(config: Config): string[] {
  return SECRET_KEYS.map((k) => config[k]).filter((v) => v.length >= 6);
}

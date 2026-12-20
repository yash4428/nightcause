import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, secretValues } from "../src/config.js";
import { Logger, redact, zonedParts } from "../src/log/logger.js";

describe("loadConfig", () => {
  it("applies defaults and coerces numbers", () => {
    const c = loadConfig({ GITHUB_REPO: "me/repo", WATCH_INTERVAL_SEC: "60" });
    expect(c.WATCH_INTERVAL_SEC).toBe(60);
    expect(c.MAX_FIX_RETRIES).toBe(2);
    expect(c.SHIFT_END).toBe("07:00");
  });
  it("rejects a malformed repo and says which field", () => {
    expect(() => loadConfig({ GITHUB_REPO: "not-a-repo" })).toThrow(/GITHUB_REPO/);
  });
  it("lists only real secret values for redaction", () => {
    const c = loadConfig({ GITHUB_REPO: "me/repo", GITHUB_TOKEN: "ghp_secretvalue", SONAR_TOKEN: "" });
    expect(secretValues(c)).toEqual(["ghp_secretvalue"]);
  });
});

describe("Logger", () => {
  const fixed = new Date("2026-12-20T21:42:05Z"); // 03:12:05 IST on 21 Dec

  it("formats time in the shift time zone", () => {
    expect(zonedParts(fixed, "Asia/Kolkata")).toEqual({ day: "2026-12-21", time: "03:12:05" });
  });

  it("writes a text line and a JSON event, and redacts secrets in both", () => {
    const dir = mkdtempSync(join(tmpdir(), "logger-"));
    const log = new Logger({
      runsDir: dir,
      timeZone: "Asia/Kolkata",
      secrets: ["tok_123456"],
      now: () => fixed,
    });
    log.log({
      agent: "fixer",
      event: "pr.opened",
      message: "opened PR with tok_123456",
      incidentId: "inc-004",
      step: "open_pr#0",
    });
    const text = readFileSync(join(dir, "2026-12-21", "night-shift.log"), "utf8");
    expect(text).toBe("03:12:05 [fixer] inc-004 open_pr#0: opened PR with [redacted]\n");
    const event = JSON.parse(readFileSync(join(dir, "2026-12-21", "events.jsonl"), "utf8"));
    expect(event).toMatchObject({
      agent: "fixer",
      incidentId: "inc-004",
      step: "open_pr#0",
      event: "pr.opened",
    });
    expect(JSON.stringify(event)).not.toContain("tok_123456");
  });

  it("redact replaces every occurrence", () => {
    expect(redact("a-s3cret-b-s3cret", ["s3cret"])).toBe("a-[redacted]-b-[redacted]");
  });
});

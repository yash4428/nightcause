import { describe, expect, it } from "vitest";
import { alertFires, validateGuard } from "../policy.js";
import { guard } from "./shipping.js";

describe("shipping guard (inc-001)", () => {
  it("is valid", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("fires the latency alert at the observed 255 ms, but not at the 13 ms threshold", () => {
    const latencyAlert = guard.alerts.find((a) => a.metric === "p95_ms");
    expect(latencyAlert).toBeDefined();
    expect(alertFires(latencyAlert!, 255)).toBe(true);
    expect(alertFires(latencyAlert!, 13)).toBe(false);
  });
});

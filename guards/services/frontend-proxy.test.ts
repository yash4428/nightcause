import { describe, expect, it } from "vitest";
import { alertFires, breakerOpen, validateGuard } from "../policy.js";
import { guard } from "./frontend-proxy.js";

describe("frontend-proxy guard (inc-003)", () => {
  it("is valid", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("fires the latency alert at the observed 7020 ms, not at the 2703 ms threshold", () => {
    const latencyAlert = guard.alerts.find((a) => a.name === "frontend-proxy-high-p95-latency");
    expect(latencyAlert).toBeDefined();
    expect(alertFires(latencyAlert!, 7020)).toBe(true);
    expect(alertFires(latencyAlert!, 2703)).toBe(false);
  });

  it("contains the failure: frontend timeout bounds the wait and the breaker opens on errors", () => {
    const frontendCall = guard.calls.find((c) => c.target === "frontend");
    expect(frontendCall).toBeDefined();
    expect(frontendCall!.timeoutMs).toBeLessThan(7020);
    expect(breakerOpen(frontendCall!.circuitBreaker!, 0.5)).toBe(true);
    expect(breakerOpen(frontendCall!.circuitBreaker!, 0.49)).toBe(false);
  });
});

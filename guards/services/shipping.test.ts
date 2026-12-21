import { describe, expect, it } from "vitest";
import { alertFires, validateGuard } from "../policy.js";
import { guard } from "./shipping.js";

const latencyAlert = guard.alerts.find((a) => a.name === "shipping-high-latency");

describe("shipping guard (inc-003)", () => {
  it("passes validation", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("pages on the observed 280 ms latency and stays quiet at the threshold", () => {
    expect(latencyAlert).toBeDefined();
    expect(alertFires(latencyAlert!, 280)).toBe(true);
    expect(alertFires(latencyAlert!, 15)).toBe(false);
  });
});

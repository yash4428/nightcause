import { describe, expect, it } from "vitest";
import { alertFires, validateGuard } from "../policy.js";
import { guard } from "./shipping.js";

const latencyAlert = guard.alerts.find((a) => a.name === "shipping-latency")!;

describe("shipping guard (inc-002)", () => {
  it("is a valid guard", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("pages on the observed 307 ms latency against the 17 ms threshold", () => {
    expect(alertFires(latencyAlert, 307)).toBe(true);
  });

  it("stays quiet at and below the latency threshold", () => {
    expect(alertFires(latencyAlert, 17)).toBe(false);
    expect(alertFires(latencyAlert, 16)).toBe(false);
  });
});

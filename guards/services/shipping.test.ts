import { describe, expect, it } from "vitest";
import { alertFires, validateGuard } from "../policy.js";
import { guard } from "./shipping.js";

describe("shipping guard (inc-005)", () => {
  it("is valid", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("fires the latency alert for the observed 360 ms and not for the threshold", () => {
    const latency = guard.alerts.find((a) => a.name === "shipping-latency");
    expect(latency).toBeDefined();
    expect(alertFires(latency!, 360)).toBe(true);
    expect(alertFires(latency!, 17)).toBe(false);
  });
});

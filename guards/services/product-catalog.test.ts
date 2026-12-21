import { describe, expect, it } from "vitest";
import { alertFires, validateGuard } from "../policy.js";
import { guard } from "./product-catalog.js";

describe("product-catalog guard (inc-006)", () => {
  it("is a valid guard", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("fires the latency alert at the observed 15 s p95", () => {
    const latency = guard.alerts.find((a) => a.name === "product-catalog-high-latency");
    expect(latency).toBeDefined();
    expect(alertFires(latency!, 15_000)).toBe(true);
    expect(alertFires(latency!, 1881)).toBe(false);
  });

  it("fires the error-rate alert above 5%", () => {
    const errors = guard.alerts.find((a) => a.name === "product-catalog-high-error-rate");
    expect(errors).toBeDefined();
    expect(alertFires(errors!, 0.06)).toBe(true);
    expect(alertFires(errors!, 0.05)).toBe(false);
  });

  it("bounds the worst-case call time to recommendation under 60 s", () => {
    expect(validateGuard(guard)).toEqual([]);
  });
});

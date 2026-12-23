import { describe, expect, it } from "vitest";
import { alertFires, validateGuard } from "../policy.js";
import { guard } from "./currency.js";

describe("currency guard (inc-008)", () => {
  it("is a valid guard", () => {
    expect(validateGuard(guard)).toEqual([]);
  });

  it("fires the silence alert on the observed values: 0 requests for 3 checks", () => {
    const silent = guard.alerts.find((a) => a.name === "currency-silent");
    expect(silent).toBeDefined();
    expect(silent?.metric).toBe("request_rate");
    // A silent service reports ~0 requests/s, well under the threshold of 1.
    expect(alertFires(silent!, 0)).toBe(true);
  });

  it("does not fire the silence alert while traffic flows", () => {
    const silent = guard.alerts.find((a) => a.name === "currency-silent");
    expect(alertFires(silent!, 5)).toBe(false);
  });

  it("health check trips after the observed 3 consecutive failures", () => {
    expect(guard.healthCheck?.failureThreshold).toBe(3);
  });
});

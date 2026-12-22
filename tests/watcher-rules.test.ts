import { describe, expect, it } from "vitest";
import {
  DEFAULT_RULES,
  baselineP95,
  detect,
  emptyState,
  median,
  tick,
  type ServiceSample,
  type WatcherState,
} from "../src/agents/watcher-rules.js";

const MIN = 60_000;
/** The original single-tick rules; the hold-for-two-ticks behaviour has its own tests below. */
const R = { ...DEFAULT_RULES, holdTicks: 1, minBaselineSamples: 5 };
const T0 = Date.parse("2026-12-21T00:00:00Z");
const healthy = (service: string, p95Ms = 100): ServiceSample => ({
  service,
  requestRate: 2,
  errorRate: 0,
  p95Ms,
});

/** Run healthy ticks every 2 minutes so baselines exist and services are known. */
function warmUp(services: string[], ticks = 6): { state: WatcherState; now: number } {
  let state = emptyState();
  let now = T0;
  for (let i = 0; i < ticks; i++) {
    state = tick(
      services.map((s) => healthy(s)),
      state,
      now,
      R,
    ).state;
    now += 2 * MIN;
  }
  return { state, now };
}

describe("median and baseline", () => {
  it("median of odd and even lists", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
  it("needs enough healthy samples before a baseline exists", () => {
    const { state, now } = warmUp(["cart"], 4);
    expect(baselineP95(state, "cart", now, R)).toBeNull();
    const more = warmUp(["cart"], 6);
    expect(baselineP95(more.state, "cart", more.now, R)).toBe(100);
  });
  it("forgets samples older than the 30-minute window", () => {
    const { state, now } = warmUp(["cart"], 6);
    expect(baselineP95(state, "cart", now + 40 * MIN, R)).toBeNull();
  });
});

describe("detect", () => {
  it("flags an error rate above 5%, but not on negligible traffic", () => {
    const { state, now } = warmUp(["payment"]);
    const busy = detect([{ service: "payment", requestRate: 1, errorRate: 0.2, p95Ms: 100 }], state, now, R);
    expect(busy).toEqual([expect.objectContaining({ service: "payment", kind: "error_rate", value: 0.2 })]);
    const quiet = detect(
      [{ service: "payment", requestRate: 0.01, errorRate: 1, p95Ms: 100 }],
      state,
      now,
      R,
    );
    expect(quiet).toEqual([]);
  });

  it("flags p95 above 3x baseline and above the floor", () => {
    const { state, now } = warmUp(["shipping"]);
    const slow = detect([healthy("shipping", 5000)], state, now, R);
    expect(slow).toEqual([expect.objectContaining({ kind: "latency", value: 5000, threshold: 300 })]);
    expect(detect([healthy("shipping", 290)], state, now, R)).toEqual([]);
  });

  it("does not flag latency for a fast service that wobbles under the floor", () => {
    let state = emptyState();
    let now = T0;
    for (let i = 0; i < 6; i++) {
      state = tick([healthy("currency", 2)], state, now, R).state;
      now += 2 * MIN;
    }
    expect(detect([healthy("currency", 9)], state, now, R)).toEqual([]);
  });

  it("flags a known service that stops reporting for 3 intervals", () => {
    let { state, now } = warmUp(["cart", "email"]);
    const silentEmail = [healthy("cart"), { service: "email", requestRate: 0, errorRate: 0, p95Ms: null }];
    const r1 = tick(silentEmail, state, now, R);
    const r2 = tick(silentEmail, r1.state, now + 2 * MIN, R);
    expect(r1.symptoms).toEqual([]);
    expect(r2.symptoms).toEqual([]);
    state = r2.state;
    now += 4 * MIN;
    expect(detect(silentEmail, state, now, R)).toEqual([
      expect.objectContaining({ service: "email", kind: "silent", value: 3 }),
    ]);
  });
});

describe("tick: grouping, dedup, closing", () => {
  const broken = (svc: string[]): ServiceSample[] =>
    ["cart", "checkout", "payment", "frontend"].map((s) =>
      svc.includes(s) ? { service: s, requestRate: 1, errorRate: 0.5, p95Ms: 100 } : healthy(s),
    );

  it("groups one tick's symptoms into one incident with readable evidence", () => {
    const { state, now } = warmUp(["cart", "checkout", "payment", "frontend"]);
    const r = tick(broken(["payment", "checkout", "frontend"]), state, now, R);
    expect(r.opened).toHaveLength(1);
    expect(r.opened[0]).toMatchObject({
      id: "inc-001",
      affectedServices: ["checkout", "frontend", "payment"],
      status: "open",
    });
    expect(r.opened[0]!.evidence).toContain("payment error_rate=0.5 (threshold 0.05)");
  });

  it("merges overlapping symptoms within 15 minutes instead of opening a new incident", () => {
    const { state, now } = warmUp(["cart", "checkout", "payment", "frontend"]);
    const r1 = tick(broken(["payment"]), state, now, R);
    const r2 = tick(broken(["payment", "checkout"]), r1.state, now + 2 * MIN, R);
    expect(r2.opened).toEqual([]);
    expect(r2.merged.map((i) => i.id)).toEqual(["inc-001"]);
    expect(r2.state.incidents[0]!.affectedServices).toEqual(["checkout", "payment"]);
  });

  it("opens a new incident for unrelated services", () => {
    const { state, now } = warmUp(["cart", "checkout", "payment", "frontend"]);
    const r1 = tick(broken(["payment"]), state, now, R);
    const r2 = tick(broken(["cart"]), r1.state, now + 2 * MIN, R);
    expect(r2.opened.map((i) => i.id)).toEqual(["inc-002"]);
  });

  it("opens a new incident on the same service after the 15-minute merge window", () => {
    const { state, now } = warmUp(["cart", "checkout", "payment", "frontend"]);
    const r1 = tick(broken(["payment"]), state, now, R);
    const r2 = tick(broken(["payment"]), r1.state, now + 20 * MIN, R);
    expect(r2.opened.map((i) => i.id)).toEqual(["inc-002"]);
  });

  it("closes an incident after 3 healthy intervals in a row, and a relapse resets the count", () => {
    const { state, now } = warmUp(["cart", "checkout", "payment", "frontend"]);
    let s = tick(broken(["payment"]), state, now, R).state;
    const ok = broken([]);
    s = tick(ok, s, now + 2 * MIN, R).state;
    s = tick(ok, s, now + 4 * MIN, R).state;
    s = tick(broken(["payment"]), s, now + 6 * MIN, R).state; // relapse
    expect(s.incidents[0]!.healthyIntervals).toBe(0);
    let r = tick(ok, s, now + 8 * MIN, R);
    r = tick(ok, r.state, now + 10 * MIN, R);
    expect(r.closed).toEqual([]);
    r = tick(ok, r.state, now + 12 * MIN, R);
    expect(r.closed.map((i) => i.id)).toEqual(["inc-001"]);
    expect(r.state.incidents[0]!.status).toBe("closed");
  });

  it("does not let an incident raise its own latency baseline", () => {
    const { state, now } = warmUp(["shipping"]);
    let s = state;
    for (let i = 0; i < 10; i++) s = tick([healthy("shipping", 5000)], s, now + i * 2 * MIN, R).state;
    expect(baselineP95(s, "shipping", now + 18 * MIN, R)).toBe(100);
  });
});

describe("hold for two ticks (default rules)", () => {
  const svc = ["cart", "payment"];
  const warm = () => {
    let state = emptyState();
    let now = T0;
    for (let i = 0; i < 12; i++) {
      state = tick(
        svc.map((s) => healthy(s)),
        state,
        now,
      ).state;
      now += MIN;
    }
    return { state, now };
  };

  it("ignores a one-tick latency blip (the 255 ms shipping spike seen in rehearsal)", () => {
    const { state, now } = warm();
    const spike = tick([healthy("cart"), healthy("payment", 400)], state, now);
    expect(spike.opened).toEqual([]);
    const after = tick(
      svc.map((s) => healthy(s)),
      spike.state,
      now + MIN,
    );
    expect(after.opened).toEqual([]);
  });

  it("opens the incident when the symptom holds for a second tick", () => {
    const { state, now } = warm();
    const broken = [healthy("cart"), { service: "payment", requestRate: 1, errorRate: 0.9, p95Ms: 100 }];
    const first = tick(broken, state, now);
    expect(first.opened).toEqual([]);
    const second = tick(broken, first.state, now + MIN);
    expect(second.opened.map((i) => i.affectedServices)).toEqual([["payment"]]);
  });

  it("needs 10 baseline samples before the latency rule can fire", () => {
    let state = emptyState();
    let now = T0;
    for (let i = 0; i < 9; i++) {
      state = tick([healthy("cart")], state, now).state;
      now += MIN;
    }
    expect(detect([healthy("cart", 5000)], state, now)).toEqual([]);
  });

  it("reads state files written before streaks existed", () => {
    const { state, now } = warm();
    const old = { ...state } as Partial<typeof state>;
    delete old.streaks;
    expect(() => tick([healthy("cart")], old as typeof state, now)).not.toThrow();
  });
});

describe("per-endpoint error rate (cartFailure case)", () => {
  // cartFailure fails only cart's EmptyCart endpoint: ~0.12 of ~9 rps, a 1.3% service error rate.
  const cart = {
    service: "cart",
    requestRate: 9,
    errorRate: 0.013,
    p95Ms: 100,
    endpoints: [
      { name: "ListCart", requestRate: 8.88, errorRate: 0 },
      { name: "EmptyCart", requestRate: 0.12, errorRate: 1 },
    ],
  };

  it("opens an incident after 2 ticks and the evidence names the endpoint", () => {
    let state = emptyState();
    let now = T0;
    for (let i = 0; i < 12; i++) {
      state = tick([healthy("cart")], state, now).state;
      now += MIN;
    }
    const first = tick([cart], state, now);
    expect(first.symptoms).toEqual([]);
    expect(first.opened).toEqual([]);
    const second = tick([cart], first.state, now + MIN);
    expect(second.symptoms).toEqual([
      expect.objectContaining({
        service: "cart",
        kind: "error_rate",
        value: 1,
        threshold: DEFAULT_RULES.endpointErrorRateThreshold,
        endpoint: "EmptyCart",
      }),
    ]);
    expect(second.opened.map((i) => i.affectedServices)).toEqual([["cart"]]);
    expect(second.opened[0]!.evidence).toEqual(["cart error_rate=1 (threshold 0.5) on EmptyCart"]);
  });

  it("ignores an endpoint below the minimum request rate", () => {
    const { state, now } = warmUp(["cart"]);
    const quiet = {
      ...cart,
      endpoints: [{ name: "EmptyCart", requestRate: 0.01, errorRate: 1 }],
    };
    expect(detect([quiet], state, now, R)).toEqual([]);
  });

  it("reports one symptom when service-level and endpoint rules both fire", () => {
    const { state, now } = warmUp(["cart"]);
    const broken = {
      ...cart,
      requestRate: 9,
      errorRate: 0.5,
      endpoints: [{ name: "EmptyCart", requestRate: 0.12, errorRate: 1 }],
    };
    expect(detect([broken], state, now, R)).toEqual([
      expect.objectContaining({ service: "cart", kind: "error_rate", value: 0.5 }),
    ]);
  });
});

describe("latency floor and merge target", () => {
  it("does not open an incident for a sub-second p95 jump, even far above baseline", () => {
    let state = emptyState();
    let now = T0;
    for (let i = 0; i < 12; i++) {
      state = tick([healthy("shipping", 5)], state, now).state;
      now += MIN;
    }
    let r = tick([healthy("shipping", 360)], state, now);
    r = tick([healthy("shipping", 360)], r.state, now + MIN);
    expect(r.opened).toEqual([]);
  });

  it("merges new symptoms into the open incident sharing the most services", () => {
    const sick = (s: string) => ({ service: s, requestRate: 1, errorRate: 0.9, p95Ms: 100 });
    let state = emptyState();
    let now = T0;
    for (let i = 0; i < 12; i++) {
      state = tick(
        ["shipping", "payment", "checkout"].map((s) => healthy(s)),
        state,
        now,
      ).state;
      now += MIN;
    }
    const r1 = tick([sick("shipping"), healthy("payment"), healthy("checkout")], state, now, R); // inc-001 shipping
    const r2 = tick([healthy("shipping"), sick("payment"), sick("checkout")], r1.state, now + MIN, R); // inc-002 payment+checkout
    const r3 = tick([sick("shipping"), sick("payment"), sick("checkout")], r2.state, now + 2 * MIN, R);
    expect(r2.opened.map((i) => i.id)).toEqual(["inc-002"]);
    expect(r3.merged.map((i) => i.id)).toEqual(["inc-002"]);
  });
});

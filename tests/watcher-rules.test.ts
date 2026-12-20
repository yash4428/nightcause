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
    expect(baselineP95(state, "cart", now, DEFAULT_RULES)).toBeNull();
    const more = warmUp(["cart"], 6);
    expect(baselineP95(more.state, "cart", more.now, DEFAULT_RULES)).toBe(100);
  });
  it("forgets samples older than the 30-minute window", () => {
    const { state, now } = warmUp(["cart"], 6);
    expect(baselineP95(state, "cart", now + 40 * MIN, DEFAULT_RULES)).toBeNull();
  });
});

describe("detect", () => {
  it("flags an error rate above 5%, but not on negligible traffic", () => {
    const { state, now } = warmUp(["payment"]);
    const busy = detect([{ service: "payment", requestRate: 1, errorRate: 0.2, p95Ms: 100 }], state, now);
    expect(busy).toEqual([expect.objectContaining({ service: "payment", kind: "error_rate", value: 0.2 })]);
    const quiet = detect([{ service: "payment", requestRate: 0.01, errorRate: 1, p95Ms: 100 }], state, now);
    expect(quiet).toEqual([]);
  });

  it("flags p95 above 3x baseline and above the floor", () => {
    const { state, now } = warmUp(["shipping"]);
    const slow = detect([healthy("shipping", 5000)], state, now);
    expect(slow).toEqual([expect.objectContaining({ kind: "latency", value: 5000, threshold: 300 })]);
    expect(detect([healthy("shipping", 290)], state, now)).toEqual([]);
  });

  it("does not flag latency for a fast service that wobbles under the floor", () => {
    let state = emptyState();
    let now = T0;
    for (let i = 0; i < 6; i++) {
      state = tick([healthy("currency", 2)], state, now).state;
      now += 2 * MIN;
    }
    expect(detect([healthy("currency", 9)], state, now)).toEqual([]);
  });

  it("flags a known service that stops reporting for 3 intervals", () => {
    let { state, now } = warmUp(["cart", "email"]);
    const silentEmail = [healthy("cart"), { service: "email", requestRate: 0, errorRate: 0, p95Ms: null }];
    const r1 = tick(silentEmail, state, now);
    const r2 = tick(silentEmail, r1.state, now + 2 * MIN);
    expect(r1.symptoms).toEqual([]);
    expect(r2.symptoms).toEqual([]);
    state = r2.state;
    now += 4 * MIN;
    expect(detect(silentEmail, state, now)).toEqual([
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
    const r = tick(broken(["payment", "checkout", "frontend"]), state, now);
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
    const r1 = tick(broken(["payment"]), state, now);
    const r2 = tick(broken(["payment", "checkout"]), r1.state, now + 2 * MIN);
    expect(r2.opened).toEqual([]);
    expect(r2.merged.map((i) => i.id)).toEqual(["inc-001"]);
    expect(r2.state.incidents[0]!.affectedServices).toEqual(["checkout", "payment"]);
  });

  it("opens a new incident for unrelated services", () => {
    const { state, now } = warmUp(["cart", "checkout", "payment", "frontend"]);
    const r1 = tick(broken(["payment"]), state, now);
    const r2 = tick(broken(["cart"]), r1.state, now + 2 * MIN);
    expect(r2.opened.map((i) => i.id)).toEqual(["inc-002"]);
  });

  it("opens a new incident on the same service after the 15-minute merge window", () => {
    const { state, now } = warmUp(["cart", "checkout", "payment", "frontend"]);
    const r1 = tick(broken(["payment"]), state, now);
    const r2 = tick(broken(["payment"]), r1.state, now + 20 * MIN);
    expect(r2.opened.map((i) => i.id)).toEqual(["inc-002"]);
  });

  it("closes an incident after 3 healthy intervals in a row, and a relapse resets the count", () => {
    const { state, now } = warmUp(["cart", "checkout", "payment", "frontend"]);
    let s = tick(broken(["payment"]), state, now).state;
    const ok = broken([]);
    s = tick(ok, s, now + 2 * MIN).state;
    s = tick(ok, s, now + 4 * MIN).state;
    s = tick(broken(["payment"]), s, now + 6 * MIN).state; // relapse
    expect(s.incidents[0]!.healthyIntervals).toBe(0);
    let r = tick(ok, s, now + 8 * MIN);
    r = tick(ok, r.state, now + 10 * MIN);
    expect(r.closed).toEqual([]);
    r = tick(ok, r.state, now + 12 * MIN);
    expect(r.closed.map((i) => i.id)).toEqual(["inc-001"]);
    expect(r.state.incidents[0]!.status).toBe("closed");
  });

  it("does not let an incident raise its own latency baseline", () => {
    const { state, now } = warmUp(["shipping"]);
    let s = state;
    for (let i = 0; i < 10; i++) s = tick([healthy("shipping", 5000)], s, now + i * 2 * MIN).state;
    expect(baselineP95(s, "shipping", now + 18 * MIN, DEFAULT_RULES)).toBe(100);
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallEdge, GraphStore } from "../src/graph/graph-store.js";
import { p95 } from "../src/graph/graph-store.js";
import { FalkorGraphStore, parseRedisUrl } from "../src/graph/falkor-store.js";
import { MemoryGraphStore, walk } from "../src/graph/memory-store.js";
import { badnessOf, rankRootCauses, structuralConfidence } from "../src/graph/root-cause.js";
import type { Symptom } from "../src/types.js";

// The shop's checkout path: proxy -> frontend -> checkout -> payment / cart / shipping -> quote
const SHOP: CallEdge[] = [
  ["frontend-proxy", "frontend"],
  ["frontend", "checkout"],
  ["frontend", "cart"],
  ["checkout", "payment"],
  ["checkout", "cart"],
  ["checkout", "shipping"],
  ["shipping", "quote"],
].map(([caller, callee]) => ({ caller: caller!, callee: callee!, count: 10, errorRate: 0, p95: 5 }));

const sym = (service: string, kind: Symptom["kind"], value: number, threshold = 0.05): Symptom => ({
  service,
  kind,
  value,
  threshold,
  observedAt: "2026-12-21T00:00:00Z",
});

function suite(name: string, make: () => Promise<GraphStore | undefined>) {
  describe(`rankRootCauses on ${name}`, () => {
    let g: GraphStore | undefined;
    beforeAll(async () => {
      g = await make();
      await g?.replaceEdges(SHOP);
    });
    afterAll(async () => g?.close());

    it("walks dependencies transitively, both ways", async (ctx) => {
      if (!g) return ctx.skip();
      expect(await g.dependenciesOf("checkout")).toEqual(["cart", "payment", "quote", "shipping"]);
      expect(await g.dependentsOf("quote")).toEqual(["checkout", "frontend", "frontend-proxy", "shipping"]);
      expect(await g.dependenciesOf("checkout", 1)).toEqual(["cart", "payment", "shipping"]);
    });

    it("blames the deepest unhealthy service, not the loudest caller (cascading failure)", async (ctx) => {
      if (!g) return ctx.skip();
      const r = await rankRootCauses(g, [
        sym("frontend-proxy", "error_rate", 0.4),
        sym("frontend", "error_rate", 0.4),
        sym("checkout", "error_rate", 0.6),
        sym("payment", "error_rate", 0.3),
      ]);
      expect(r.ranked.map((c) => c.service)).toEqual(["payment"]);
      expect(r.blastRadius).toEqual(["checkout", "frontend", "frontend-proxy"]);
      expect(structuralConfidence(r)).toBe("high");
    });

    it("ranks two independent failures by badness x affected dependents", async (ctx) => {
      if (!g) return ctx.skip();
      const r = await rankRootCauses(g, [
        sym("checkout", "error_rate", 0.2),
        sym("payment", "error_rate", 0.2),
        sym("frontend", "error_rate", 0.2),
        sym("cart", "error_rate", 0.9),
      ]);
      // cart: 0.9 x (1 + 2 dependents: frontend, checkout) = 2.7; payment: 0.2 x (1 + 2) = 0.6
      expect(r.ranked.map((c) => c.service)).toEqual(["cart", "payment"]);
    });

    it("handles a latency-only incident", async (ctx) => {
      if (!g) return ctx.skip();
      const r = await rankRootCauses(g, [
        sym("shipping", "latency", 5000, 300),
        sym("quote", "latency", 4000, 30),
        sym("checkout", "latency", 6000, 900),
      ]);
      expect(r.ranked[0]?.service).toBe("quote");
      expect(r.blastRadius).toEqual(["checkout", "shipping"]);
    });

    it("reports services the graph has never seen", async (ctx) => {
      if (!g) return ctx.skip();
      const r = await rankRootCauses(g, [sym("email", "silent", 3, 3)]);
      expect(r.ranked[0]?.service).toBe("email");
      expect(r.unknown).toEqual(["email"]);
      expect(structuralConfidence(r)).toBe("medium");
    });

    it("returns the edges it stored", async (ctx) => {
      if (!g) return ctx.skip();
      expect((await g.edges()).length).toBe(SHOP.length);
    });
  });
}

suite("memory", async () => new MemoryGraphStore());
suite("FalkorDB", async () => {
  try {
    return await FalkorGraphStore.connect(
      process.env.FALKORDB_URL ?? "redis://localhost:6381",
      `ns_test_${Date.now()}`,
      1000,
    );
  } catch {
    return undefined; // FalkorDB not running: the suite is skipped, not failed
  }
});

describe("helpers", () => {
  it("walk stops at the depth limit", () => {
    const next = (n: string) => ({ a: ["b"], b: ["c"], c: ["d"] })[n] ?? [];
    expect(walk("a", next, 2)).toEqual(["b", "c"]);
  });
  it("p95 uses nearest rank", () => {
    expect(p95([])).toBe(0);
    expect(p95([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 100])).toBe(19);
  });
  it("badness per symptom kind", () => {
    expect(badnessOf([sym("a", "error_rate", 0.3)], "a")).toBe(0.3);
    expect(badnessOf([sym("a", "silent", 3, 3)], "a")).toBe(1);
    expect(badnessOf([sym("a", "latency", 900, 300)], "a")).toBeCloseTo(0.6);
    expect(badnessOf([], "a")).toBe(0);
  });
  it("parses redis urls", () => {
    expect(parseRedisUrl("redis://localhost:6381")).toEqual({ host: "localhost", port: 6381 });
  });
});

import { describe, expect, it } from "vitest";
import { edgesFrom, errorEvidence, fetchSpans, flatten } from "../src/integrations/jaeger.js";
import type { Fetch } from "../src/integrations/telemetry.js";

const span = (svc: string, id: string, parent: string, kind: number, ms: number, err = false, msg = "") => ({
  svc,
  s: {
    traceId: "t1",
    spanId: id,
    parentSpanId: parent,
    name: `${svc}-op`,
    kind,
    startTimeUnixNano: "1000000000",
    endTimeUnixNano: String(1_000_000_000 + ms * 1_000_000),
    status: err ? { code: 2, message: msg } : {},
  },
});

function body(items: ReturnType<typeof span>[]) {
  return {
    result: {
      resourceSpans: items.map(({ svc, s }) => ({
        resource: { attributes: [{ key: "service.name", value: { stringValue: svc } }] },
        scopeSpans: [{ spans: [s] }],
      })),
    },
  };
}

const TRACE = body([
  span("frontend", "a", "", 2, 50),
  span("frontend", "b", "a", 3, 40),
  span("checkout", "c", "b", 2, 35, true, "payment failed"),
  span("checkout", "d", "c", 3, 20),
  span("payment", "e", "d", 2, 18, true, "Invalid token. app.loyalty.level=gold"),
  span("load-generator", "x", "", 3, 5),
  span("frontend", "y", "x", 2, 4),
]);

describe("jaeger", () => {
  it("flattens OTLP JSON and computes durations", () => {
    const f = flatten(TRACE);
    expect(f).toHaveLength(7);
    expect(f[2]).toMatchObject({ service: "checkout", kind: "server", error: true, durationMs: 35 });
  });

  it("pairs client spans with their server child into edges, ignoring harness services", () => {
    expect(edgesFrom(flatten(TRACE), new Set(["load-generator"]))).toEqual([
      { caller: "checkout", callee: "payment", count: 1, errorRate: 1, p95: 18 },
      { caller: "frontend", callee: "checkout", count: 1, errorRate: 1, p95: 35 },
    ]);
  });

  it("collects a service's own error messages as quoted evidence", () => {
    expect(errorEvidence(flatten(TRACE), "payment")).toEqual([
      'payment span error ×1: "payment-op: Invalid token. app.loyalty.level=gold"',
    ]);
  });

  it("fetchSpans calls the v3 API and treats 404 as no traces", async () => {
    let called = "";
    const ok = (async (url: string | URL | Request) => {
      called = String(url);
      return new Response(JSON.stringify(TRACE));
    }) as Fetch;
    expect(await fetchSpans("http://j/jaeger/ui", "checkout", 0, 1000, 5, ok)).toHaveLength(7);
    expect(called).toContain("/jaeger/ui/api/v3/traces?query.service_name=checkout");
    const none = (async () => new Response("", { status: 404 })) as unknown as Fetch;
    expect(await fetchSpans("http://j", "x", 0, 1, 5, none)).toEqual([]);
    const bad = (async () => new Response("", { status: 500 })) as unknown as Fetch;
    await expect(fetchSpans("http://j", "x", 0, 1, 5, bad)).rejects.toThrow("500");
  });
});

import { describe, expect, it } from "vitest";
import {
  KEY_SEP,
  promQueries,
  promQuery,
  readSamples,
  toSamples,
  type Fetch,
} from "../src/integrations/telemetry.js";

const vector = (rows: Record<string, number>) => ({
  status: "success",
  data: {
    resultType: "vector",
    result: Object.entries(rows).map(([service_name, v]) => ({
      metric: { service_name },
      value: [0, String(v)],
    })),
  },
});

/** A vector keyed by service_name plus span_name. */
const spanVector = (rows: Record<string, Record<string, number>>) => ({
  status: "success",
  data: {
    resultType: "vector",
    result: Object.entries(rows).flatMap(([service_name, spans]) =>
      Object.entries(spans).map(([span_name, v]) => ({
        metric: { service_name, span_name },
        value: [0, String(v)],
      })),
    ),
  },
});

function fakeFetch(byQuery: (q: string) => unknown, status = 200): Fetch {
  return (async (url: string | URL | Request) => {
    const q = new URL(String(url)).searchParams.get("query") ?? "";
    return new Response(JSON.stringify(byQuery(q)), { status });
  }) as Fetch;
}

describe("promQueries", () => {
  it("counts only inbound spans and uses the verified metric names", () => {
    const q = promQueries();
    expect(q.rate).toContain("traces_span_metrics_calls_total");
    expect(q.errors).toContain('status_code="STATUS_CODE_ERROR"');
    expect(q.p95).toContain("traces_span_metrics_duration_milliseconds_bucket");
    for (const query of Object.values(q)) expect(query).toContain("SPAN_KIND_SERVER|SPAN_KIND_CONSUMER");
  });

  it("groups the per-endpoint queries by service_name and span_name", () => {
    const q = promQueries();
    expect(q.endpointRate).toContain("sum by (service_name, span_name)");
    expect(q.endpointErrors).toContain("sum by (service_name, span_name)");
    expect(q.endpointErrors).toContain('status_code="STATUS_CODE_ERROR"');
  });
});

describe("toSamples", () => {
  it("computes error rate, drops harness services and zero-fills known silent services", () => {
    const s = toSamples(
      new Map([
        ["payment", 2],
        ["load-generator", 10],
      ]),
      new Map([["payment", 0.5]]),
      new Map([["payment", 120]]),
      ["email"],
    );
    expect(s).toEqual([
      { service: "email", requestRate: 0, errorRate: 0, p95Ms: null },
      { service: "payment", requestRate: 2, errorRate: 0.25, p95Ms: 120 },
    ]);
  });
});

describe("per-endpoint vectors", () => {
  it("parses multi-label vectors keyed by service and span", async () => {
    const f = fakeFetch(() => spanVector({ cart: { ListCart: 8.88, EmptyCart: 0.12 } }));
    expect(await promQuery("http://prom", "any", f, ["service_name", "span_name"])).toEqual(
      new Map([
        [`cart${KEY_SEP}EmptyCart`, 0.12],
        [`cart${KEY_SEP}ListCart`, 8.88],
      ]),
    );
  });

  it("attaches per-endpoint rates to the service sample", () => {
    const s = toSamples(
      new Map([["cart", 9]]),
      new Map([["cart", 0.117]]),
      new Map([["cart", 30]]),
      [],
      new Map([
        [`cart${KEY_SEP}ListCart`, 8.88],
        [`cart${KEY_SEP}EmptyCart`, 0.12],
      ]),
      new Map([[`cart${KEY_SEP}EmptyCart`, 0.12]]),
    );
    expect(s).toEqual([
      {
        service: "cart",
        requestRate: 9,
        errorRate: 0.013000000000000001,
        p95Ms: 30,
        endpoints: [
          { name: "EmptyCart", requestRate: 0.12, errorRate: 1 },
          { name: "ListCart", requestRate: 8.88, errorRate: 0 },
        ],
      },
    ]);
  });

  it("reads the five queries into samples with endpoints", async () => {
    const f = fakeFetch((q) => {
      if (q.includes("histogram_quantile")) return vector({ cart: 30 });
      if (q.includes("span_name"))
        return q.includes("STATUS_CODE_ERROR")
          ? spanVector({ cart: { EmptyCart: 0.12 } })
          : spanVector({ cart: { ListCart: 8.88, EmptyCart: 0.12 } });
      return q.includes("STATUS_CODE_ERROR") ? vector({ cart: 0.117 }) : vector({ cart: 9 });
    });
    expect(await readSamples("http://prom", [], f)).toEqual([
      {
        service: "cart",
        requestRate: 9,
        errorRate: 0.013000000000000001,
        p95Ms: 30,
        endpoints: [
          { name: "EmptyCart", requestRate: 0.12, errorRate: 1 },
          { name: "ListCart", requestRate: 8.88, errorRate: 0 },
        ],
      },
    ]);
  });
});

describe("promQuery / readSamples", () => {
  it("reads the three queries into samples", async () => {
    const f = fakeFetch((q) =>
      q.includes("histogram_quantile")
        ? vector({ cart: 30 })
        : q.includes("STATUS_CODE_ERROR")
          ? vector({ cart: 0.1 })
          : vector({ cart: 1 }),
    );
    expect(await readSamples("http://prom", [], f)).toEqual([
      { service: "cart", requestRate: 1, errorRate: 0.1, p95Ms: 30 },
    ]);
  });

  it("throws on an HTTP error and on a Prometheus error body", async () => {
    await expect(
      promQuery(
        "http://prom",
        "up",
        fakeFetch(() => ({}), 503),
      ),
    ).rejects.toThrow("503");
    await expect(
      promQuery(
        "http://prom",
        "up",
        fakeFetch(() => ({ status: "error", error: "bad query" })),
      ),
    ).rejects.toThrow("bad query");
  });

  it("ignores NaN values from histogram_quantile on empty buckets", async () => {
    const m = await promQuery(
      "http://prom",
      "x",
      fakeFetch(() => ({
        status: "success",
        data: { resultType: "vector", result: [{ metric: { service_name: "ad" }, value: [0, "NaN"] }] },
      })),
    );
    expect(m.size).toBe(0);
  });
});

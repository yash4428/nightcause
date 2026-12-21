/**
 * Telemetry reads for the Watcher: per-service request rate, error rate and p95 from Prometheus span metrics.
 * Metric and label names were checked on the running demo (docs/DECISIONS.md #7). Only inbound work counts
 * (SERVER and CONSUMER spans), so a service is judged by the requests it handles, not the calls it makes.
 */
import type { ServiceSample } from "../agents/watcher-rules.js";

/** Services that are part of the test harness, not the shop: never watched, never a root cause. */
export const NON_CANDIDATES = new Set(["load-generator", "flagd", "telemetry-docs", "frontend-web"]);

const INBOUND = 'span_kind=~"SPAN_KIND_SERVER|SPAN_KIND_CONSUMER"';

export function promQueries(window = "2m") {
  return {
    rate: `sum by (service_name) (rate(traces_span_metrics_calls_total{${INBOUND}}[${window}]))`,
    errors: `sum by (service_name) (rate(traces_span_metrics_calls_total{${INBOUND},status_code="STATUS_CODE_ERROR"}[${window}]))`,
    p95: `histogram_quantile(0.95, sum by (service_name, le) (rate(traces_span_metrics_duration_milliseconds_bucket{${INBOUND}}[${window}])))`,
  };
}

interface PromVector {
  status: string;
  data?: { resultType: string; result: { metric: Record<string, string>; value: [number, string] }[] };
  error?: string;
}

export type Fetch = typeof fetch;

export async function promQuery(
  baseUrl: string,
  query: string,
  doFetch: Fetch = fetch,
): Promise<Map<string, number>> {
  const url = `${baseUrl.replace(/\/$/, "")}/api/v1/query?query=${encodeURIComponent(query)}`;
  const res = await doFetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Prometheus ${res.status} for query`);
  const body = (await res.json()) as PromVector;
  if (body.status !== "success" || !body.data)
    throw new Error(`Prometheus error: ${body.error ?? "unknown"}`);
  const out = new Map<string, number>();
  for (const r of body.data.result) {
    const service = r.metric.service_name;
    const value = Number(r.value[1]);
    if (service && Number.isFinite(value)) out.set(service, value);
  }
  return out;
}

/** Combine the three queries into one sample per service. Services in `known` with no traffic get a zero sample. */
export function toSamples(
  rate: Map<string, number>,
  errors: Map<string, number>,
  p95: Map<string, number>,
  known: Iterable<string> = [],
): ServiceSample[] {
  const names = new Set([...rate.keys(), ...known]);
  const out: ServiceSample[] = [];
  for (const service of [...names].sort((a, b) => a.localeCompare(b))) {
    if (NON_CANDIDATES.has(service)) continue;
    const r = rate.get(service) ?? 0;
    const e = errors.get(service) ?? 0;
    const p = p95.get(service);
    out.push({
      service,
      requestRate: r,
      errorRate: r > 0 ? Math.min(1, e / r) : 0,
      p95Ms: r > 0 && p !== undefined ? p : null,
    });
  }
  return out;
}

export async function readSamples(
  prometheusUrl: string,
  known: Iterable<string> = [],
  doFetch: Fetch = fetch,
): Promise<ServiceSample[]> {
  const q = promQueries();
  const [rate, errors, p95] = await Promise.all([
    promQuery(prometheusUrl, q.rate, doFetch),
    promQuery(prometheusUrl, q.errors, doFetch),
    promQuery(prometheusUrl, q.p95, doFetch),
  ]);
  return toSamples(rate, errors, p95, known);
}

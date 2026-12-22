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
    endpointRate: `sum by (service_name, span_name) (rate(traces_span_metrics_calls_total{${INBOUND}}[${window}]))`,
    endpointErrors: `sum by (service_name, span_name) (rate(traces_span_metrics_calls_total{${INBOUND},status_code="STATUS_CODE_ERROR"}[${window}]))`,
  };
}

/** Separator joining the label values that key a multi-label query result (`service_name`<SEP>`span_name`). */
export const KEY_SEP = "\u0001";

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
  keyLabels: string[] = ["service_name"],
): Promise<Map<string, number>> {
  const url = `${baseUrl.replace(/\/$/, "")}/api/v1/query?query=${encodeURIComponent(query)}`;
  const res = await doFetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Prometheus ${res.status} for query`);
  const body = (await res.json()) as PromVector;
  if (body.status !== "success" || !body.data)
    throw new Error(`Prometheus error: ${body.error ?? "unknown"}`);
  const out = new Map<string, number>();
  for (const r of body.data.result) {
    const parts = keyLabels.map((l) => r.metric[l]);
    const value = Number(r.value[1]);
    if (parts.every((p) => p !== undefined) && Number.isFinite(value)) out.set(parts.join(KEY_SEP), value);
  }
  return out;
}

/** Per-endpoint rates for one service from `service<SEP>span` keyed maps, sorted by span name. */
function endpointsFor(
  service: string,
  endpointRate: Map<string, number>,
  endpointErrors: Map<string, number>,
): { name: string; requestRate: number; errorRate: number }[] {
  const prefix = `${service}${KEY_SEP}`;
  const out: { name: string; requestRate: number; errorRate: number }[] = [];
  for (const [key, r] of endpointRate) {
    if (!key.startsWith(prefix)) continue;
    const e = endpointErrors.get(key) ?? 0;
    out.push({ name: key.slice(prefix.length), requestRate: r, errorRate: r > 0 ? Math.min(1, e / r) : 0 });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Combine the queries into one sample per service. Services in `known` with no traffic get a zero sample. */
export function toSamples(
  rate: Map<string, number>,
  errors: Map<string, number>,
  p95: Map<string, number>,
  known: Iterable<string> = [],
  endpointRate: Map<string, number> = new Map(),
  endpointErrors: Map<string, number> = new Map(),
): ServiceSample[] {
  const names = new Set([...rate.keys(), ...known]);
  const out: ServiceSample[] = [];
  for (const service of [...names].sort((a, b) => a.localeCompare(b))) {
    if (NON_CANDIDATES.has(service)) continue;
    const r = rate.get(service) ?? 0;
    const e = errors.get(service) ?? 0;
    const p = p95.get(service);
    const endpoints = endpointsFor(service, endpointRate, endpointErrors);
    out.push({
      service,
      requestRate: r,
      errorRate: r > 0 ? Math.min(1, e / r) : 0,
      p95Ms: r > 0 && p !== undefined ? p : null,
      ...(endpoints.length > 0 ? { endpoints } : {}),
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
  const [rate, errors, p95, endpointRate, endpointErrors] = await Promise.all([
    promQuery(prometheusUrl, q.rate, doFetch),
    promQuery(prometheusUrl, q.errors, doFetch),
    promQuery(prometheusUrl, q.p95, doFetch),
    promQuery(prometheusUrl, q.endpointRate, doFetch, ["service_name", "span_name"]),
    promQuery(prometheusUrl, q.endpointErrors, doFetch, ["service_name", "span_name"]),
  ]);
  return toSamples(rate, errors, p95, known, endpointRate, endpointErrors);
}

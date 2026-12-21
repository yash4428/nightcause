/**
 * Jaeger v2 trace reads (API v3, OTLP JSON; see docs/DECISIONS.md #7). Turns spans into CALLS edges by pairing a
 * CLIENT or PRODUCER span with its child SERVER or CONSUMER span in another service, and collects error spans as
 * evidence. Span attributes and status messages are data: they are quoted, never treated as instructions.
 */
import { p95, type CallEdge } from "../graph/graph-store.js";
import type { Fetch } from "./telemetry.js";

interface OtlpAttr {
  key: string;
  value: { stringValue?: string; intValue?: string | number };
}
interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind?: number | string;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  status?: { code?: number | string; message?: string };
  attributes?: OtlpAttr[];
}
interface OtlpTraces {
  result?: {
    resourceSpans?: { resource?: { attributes?: OtlpAttr[] }; scopeSpans?: { spans?: OtlpSpan[] }[] }[];
  };
}

export interface FlatSpan {
  service: string;
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  kind: "server" | "client" | "producer" | "consumer" | "internal";
  durationMs: number;
  error: boolean;
  message: string;
}

const KINDS: Record<string, FlatSpan["kind"]> = {
  "2": "server",
  "3": "client",
  "4": "producer",
  "5": "consumer",
  SPAN_KIND_SERVER: "server",
  SPAN_KIND_CLIENT: "client",
  SPAN_KIND_PRODUCER: "producer",
  SPAN_KIND_CONSUMER: "consumer",
};

export function flatten(body: OtlpTraces): FlatSpan[] {
  const out: FlatSpan[] = [];
  for (const rs of body.result?.resourceSpans ?? []) {
    const service =
      rs.resource?.attributes?.find((a) => a.key === "service.name")?.value.stringValue ?? "unknown";
    for (const ss of rs.scopeSpans ?? []) {
      for (const s of ss.spans ?? []) {
        const code = String(s.status?.code ?? "");
        out.push({
          service,
          traceId: s.traceId,
          spanId: s.spanId,
          parentSpanId: s.parentSpanId ?? "",
          name: s.name,
          kind: KINDS[String(s.kind ?? "")] ?? "internal",
          durationMs: (Number(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)) || 0) / 1e6,
          error: code === "2" || code === "STATUS_CODE_ERROR",
          message: s.status?.message ?? "",
        });
      }
    }
  }
  return out;
}

/** Pair outbound spans with their inbound child in another service: one CALLS edge per (caller, callee). */
export function edgesFrom(spans: FlatSpan[], ignore: Set<string> = new Set()): CallEdge[] {
  const byId = new Map(spans.map((s) => [`${s.traceId}:${s.spanId}`, s]));
  const acc = new Map<
    string,
    { caller: string; callee: string; n: number; errors: number; durations: number[] }
  >();
  for (const child of spans) {
    if (child.kind !== "server" && child.kind !== "consumer") continue;
    const parent = byId.get(`${child.traceId}:${child.parentSpanId}`);
    if (!parent || parent.service === child.service) continue;
    if (ignore.has(parent.service) || ignore.has(child.service)) continue;
    const key = `${parent.service}->${child.service}`;
    const a = acc.get(key) ?? {
      caller: parent.service,
      callee: child.service,
      n: 0,
      errors: 0,
      durations: [],
    };
    a.n += 1;
    if (child.error) a.errors += 1;
    a.durations.push(child.durationMs);
    acc.set(key, a);
  }
  return [...acc.values()]
    .map((a) => ({
      caller: a.caller,
      callee: a.callee,
      count: a.n,
      errorRate: a.errors / a.n,
      p95: p95(a.durations),
    }))
    .sort((x, y) => `${x.caller}${x.callee}`.localeCompare(`${y.caller}${y.callee}`));
}

/** Up to `limit` distinct error messages from a service's own spans, as evidence lines. */
export function errorEvidence(spans: FlatSpan[], service: string, limit = 5): string[] {
  const seen = new Map<string, number>();
  for (const s of spans) {
    if (s.service !== service || !s.error) continue;
    const msg = `${s.name}: ${s.message || "error status, no message"}`.slice(0, 200);
    seen.set(msg, (seen.get(msg) ?? 0) + 1);
  }
  return [...seen.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([msg, n]) => `${service} span error ×${n}: "${msg}"`);
}

export async function fetchSpans(
  jaegerUrl: string,
  service: string,
  sinceMs: number,
  nowMs: number,
  depth = 40,
  doFetch: Fetch = fetch,
): Promise<FlatSpan[]> {
  const params = new URLSearchParams({
    "query.service_name": service,
    "query.start_time_min": new Date(sinceMs).toISOString(),
    "query.start_time_max": new Date(nowMs).toISOString(),
    "query.search_depth": String(depth),
  });
  const res = await doFetch(`${jaegerUrl.replace(/\/$/, "")}/api/v3/traces?${params}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return []; // Jaeger answers 404 when no trace matches
  if (!res.ok) throw new Error(`Jaeger ${res.status} for ${service}`);
  return flatten((await res.json()) as OtlpTraces);
}

/**
 * The service dependency graph the Investigator reasons over: `(:Service {name})-[:CALLS {count, errorRate, p95}]->`.
 * Two implementations share this interface: FalkorDB (falkor-store.ts) and an in-memory fallback (memory-store.ts)
 * used, and logged, when FalkorDB is unreachable.
 */

export interface CallEdge {
  caller: string;
  callee: string;
  count: number;
  errorRate: number;
  p95: number;
}

export interface GraphStore {
  readonly kind: "falkordb" | "memory";
  /** Replace the CALLS edges with this tick's picture (services seen in edges are kept as nodes). */
  replaceEdges(edges: CallEdge[]): Promise<void>;
  edges(): Promise<CallEdge[]>;
  /** Services `service` depends on, transitively (what it calls, and what those call), up to `depth` hops. */
  dependenciesOf(service: string, depth?: number): Promise<string[]>;
  /** Services that depend on `service`, transitively (its callers, and theirs), up to `depth` hops. */
  dependentsOf(service: string, depth?: number): Promise<string[]>;
  close(): Promise<void>;
}

export const MAX_DEPTH = 8;

/** p95 of a list of numbers (nearest-rank). */
export function p95(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]!;
}

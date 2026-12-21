/**
 * Deterministic root-cause ranking (no LLM). From the incident's affected services, walk down their dependencies
 * (what they call, transitively). A candidate is an unhealthy service none of whose own dependencies is unhealthy:
 * the deepest point of the failure. Candidates are ranked by
 *     own badness × (1 + number of affected services that depend on it)
 * where badness is the error rate for error incidents, or the latency ratio (p95 / threshold, capped at 5) / 5 for
 * latency-only ones, and 1 for a service that went silent. Its unhealthy dependents are the blast radius.
 */
import type { Symptom } from "../types.js";
import type { GraphStore } from "./graph-store.js";

export interface Candidate {
  service: string;
  score: number;
  badness: number;
  dependentsAffected: string[];
}

export interface RootCauseResult {
  ranked: Candidate[];
  /** Unhealthy services downstream of the top candidate (its dependents), excluding it. */
  blastRadius: string[];
  /** Affected services the graph knows nothing about (no edges seen), which lowers confidence. */
  unknown: string[];
}

export function badnessOf(symptoms: Symptom[], service: string): number {
  const mine = symptoms.filter((s) => s.service === service);
  if (mine.length === 0) return 0;
  return Math.max(
    ...mine.map((s) => {
      if (s.kind === "error_rate") return Math.min(1, s.value);
      if (s.kind === "silent") return 1;
      return Math.min(5, s.value / Math.max(1, s.threshold)) / 5;
    }),
  );
}

export async function rankRootCauses(graph: GraphStore, symptoms: Symptom[]): Promise<RootCauseResult> {
  const unhealthy = [...new Set(symptoms.map((s) => s.service))].sort((a, b) => a.localeCompare(b));
  const known = new Set((await graph.edges()).flatMap((e) => [e.caller, e.callee]));
  const deps = new Map<string, string[]>();
  for (const s of unhealthy) deps.set(s, await graph.dependenciesOf(s));

  const candidates: Candidate[] = [];
  for (const s of unhealthy) {
    const unhealthyBelow = (deps.get(s) ?? []).filter((d) => unhealthy.includes(d));
    if (unhealthyBelow.length > 0) continue; // something it depends on is broken too: a symptom, not the cause
    const dependentsAffected = unhealthy.filter((u) => u !== s && (deps.get(u) ?? []).includes(s));
    const badness = badnessOf(symptoms, s);
    candidates.push({
      service: s,
      badness,
      dependentsAffected,
      score: badness * (1 + dependentsAffected.length),
    });
  }
  candidates.sort((a, b) => b.score - a.score || a.service.localeCompare(b.service));
  return {
    ranked: candidates,
    blastRadius: candidates[0]?.dependentsAffected ?? [],
    unknown: unhealthy.filter((s) => !known.has(s)),
  };
}

/** Confidence from the ranking alone: a clear winner with dependents is high; a lone or tied guess is lower. */
export function structuralConfidence(r: RootCauseResult): "high" | "medium" | "low" {
  const [top, second] = r.ranked;
  if (!top) return "low";
  const clear = !second || top.score >= 1.5 * second.score;
  if (clear && top.dependentsAffected.length > 0 && r.unknown.length === 0) return "high";
  if (clear) return "medium";
  return "low";
}

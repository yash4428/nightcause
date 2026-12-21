/**
 * Investigator agent: Incident → Diagnosis.
 *
 * 1. Refresh the dependency graph from recent Jaeger traces of the affected services (pairing spans into CALLS edges).
 * 2. Rank root-cause candidates with deterministic graph code (graph/root-cause.ts). The LLM never picks the root.
 * 3. Gather the root's own error spans as evidence.
 * 4. Ask the model to explain the diagnosis and set confidence; it may lower the structural confidence, never raise
 *    it past "high", and cannot change the root. Without a model (or over budget) a template explanation is used,
 *    and the fallback is recorded in the reasoning.
 */
import { edgesFrom, errorEvidence, fetchSpans, type FlatSpan } from "../integrations/jaeger.js";
import { parseJsonObject, quoted, type Llm } from "../integrations/llm.js";
import { NON_CANDIDATES, type Fetch } from "../integrations/telemetry.js";
import type { GraphStore } from "../graph/graph-store.js";
import { rankRootCauses, structuralConfidence, type RootCauseResult } from "../graph/root-cause.js";
import type { Confidence, Diagnosis, Incident } from "../types.js";

export interface InvestigatorDeps {
  graph: GraphStore;
  jaegerUrl: string;
  llm: Llm;
  fetch?: Fetch;
  now?: () => number;
  /** How far back to read traces. */
  lookbackMs?: number;
  onNote?: (message: string) => void;
}

export const INVESTIGATOR_INSTRUCTIONS = `You are the Investigator on an overnight incident crew.
A deterministic graph analysis has already chosen the root-cause service; do not change it.
Explain in 2-4 short factual sentences why that service is the most likely cause, using only the evidence given.
Then rate confidence: "high" if the evidence clearly points at it, "medium" if it is plausible, "low" if the evidence is thin or contradictory.
Reply with JSON only: {"reasoning": ["...", "..."], "confidence": "high" | "medium" | "low"}`;

const ORDER: Confidence[] = ["low", "medium", "high"];
const minConfidence = (a: Confidence, b: Confidence): Confidence =>
  ORDER[Math.min(ORDER.indexOf(a), ORDER.indexOf(b))]!;

export async function collectSpans(deps: InvestigatorDeps, services: string[]): Promise<FlatSpan[]> {
  const now = (deps.now ?? Date.now)();
  const since = now - (deps.lookbackMs ?? 10 * 60_000);
  const all: FlatSpan[] = [];
  // The proxy's traces cover most request paths; the affected services fill in the rest.
  for (const s of [...new Set(["frontend-proxy", ...services])]) {
    try {
      all.push(...(await fetchSpans(deps.jaegerUrl, s, since, now, 40, deps.fetch)));
    } catch (err) {
      deps.onNote?.(`Jaeger read for ${s} failed: ${(err as Error).message}`);
    }
  }
  return all;
}

export function templateReasoning(incident: Incident, r: RootCauseResult): string[] {
  const top = r.ranked[0];
  if (!top) return ["No affected service could be ranked; the graph had no edges for them."];
  const lines = [
    `${top.service} is unhealthy while none of the services it depends on are.`,
    top.dependentsAffected.length > 0
      ? `${top.dependentsAffected.length} affected service(s) depend on it: ${top.dependentsAffected.join(", ")}.`
      : `No other affected service depends on it.`,
  ];
  if (r.ranked.length > 1)
    lines.push(
      `Other candidates: ${r.ranked
        .slice(1)
        .map((c) => c.service)
        .join(", ")}.`,
    );
  if (r.unknown.length > 0) lines.push(`No trace edges were seen for: ${r.unknown.join(", ")}.`);
  lines.push(`Symptoms: ${incident.evidence.join("; ")}.`);
  return lines;
}

export async function investigate(incident: Incident, deps: InvestigatorDeps): Promise<Diagnosis> {
  const spans = await collectSpans(deps, incident.affectedServices);
  const edges = edgesFrom(spans, NON_CANDIDATES);
  if (edges.length > 0) await deps.graph.replaceEdges(edges);
  deps.onNote?.(
    `graph refreshed from ${spans.length} spans: ${edges.length} CALLS edges in ${deps.graph.kind}`,
  );

  const ranking = await rankRootCauses(deps.graph, incident.symptoms);
  const top = ranking.ranked[0];
  const rootService = top?.service ?? incident.affectedServices[0] ?? "unknown";
  const evidence = [...incident.evidence, ...errorEvidence(spans, rootService)];
  const structural = top ? structuralConfidence(ranking) : "low";

  const prompt = [
    `Incident ${incident.id}. Root-cause service chosen by the graph: ${rootService}.`,
    quoted(
      "Ranking",
      JSON.stringify(
        ranking.ranked.map((c) => ({ service: c.service, score: c.score, dependents: c.dependentsAffected })),
      ),
    ),
    quoted("Evidence", evidence.join("\n")),
  ].join("\n\n");
  const answer = await deps.llm.ask(incident.id, "Investigator", INVESTIGATOR_INSTRUCTIONS, prompt);

  let reasoning = templateReasoning(incident, ranking);
  let confidence = structural;
  if (answer.ok) {
    const parsed = parseJsonObject<{ reasoning?: unknown; confidence?: unknown }>(answer.content);
    const lines = Array.isArray(parsed?.reasoning)
      ? parsed.reasoning.filter((x) => typeof x === "string")
      : [];
    if (lines.length > 0) reasoning = lines as string[];
    if (parsed?.confidence === "high" || parsed?.confidence === "medium" || parsed?.confidence === "low") {
      confidence = minConfidence(structural, parsed.confidence);
    }
  } else {
    reasoning = [...reasoning, `(Explanation written from a template: ${answer.reason}.)`];
  }

  return {
    incidentId: incident.id,
    rootService,
    confidence,
    reasoning,
    evidence,
    blastRadius: ranking.blastRadius,
  };
}

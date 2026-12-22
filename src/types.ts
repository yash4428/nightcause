/** Typed objects the agents hand to each other. Everything here is JSON-serialisable (it is journaled). */

export type SymptomKind = "error_rate" | "latency" | "silent";

export interface Symptom {
  service: string;
  kind: SymptomKind;
  /** Observed value: error rate 0–1, p95 in ms, or missed intervals for `silent`. */
  value: number;
  /** The threshold or baseline it was compared with. */
  threshold: number;
  /** Span name when an error_rate symptom comes from the per-endpoint rule rather than the service level. */
  endpoint?: string;
  observedAt: string;
}

export interface Incident {
  id: string;
  startedAt: string;
  affectedServices: string[];
  symptoms: Symptom[];
  evidence: string[];
  status: "open" | "closed";
  closedAt?: string;
  /** Consecutive healthy watch intervals; the Watcher closes the incident at 3. */
  healthyIntervals: number;
}

export type Confidence = "high" | "medium" | "low";

export interface Diagnosis {
  incidentId: string;
  rootService: string;
  confidence: Confidence;
  reasoning: string[];
  evidence: string[];
  blastRadius: string[];
}

export interface Remediation {
  incidentId: string;
  attempt: number;
  branch: string;
  files: string[];
  summary: string;
}

export type GateStatus = "passed" | "failed" | "pending" | "rejected";

export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  message: string;
  component: string;
  line?: number;
}

export interface GateResult {
  incidentId: string;
  prNumber: number;
  attempt: number;
  status: GateStatus;
  issues: SonarIssue[];
  reason?: string;
}

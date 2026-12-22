/**
 * The Watcher's detection rules, as pure functions over per-service telemetry samples.
 *
 * Rules (explainable, no ML):
 *   error_rate  error rate over the window above ERROR_RATE_THRESHOLD (with a minimum request rate), or one
 *               endpoint above ENDPOINT_ERROR_RATE_THRESHOLD when the service-level rate stays below it
 *   latency     p95 above LATENCY_FACTOR × the service's rolling 30-minute p95 baseline
 *   silent      a service that reported before sends nothing for SILENT_INTERVALS intervals in a row
 * Symptoms from one tick form one group; a group merges into an open incident on overlapping services seen within
 * MERGE_WINDOW_MS, otherwise it opens a new incident. Error and latency symptoms must hold for 2 ticks first. An incident closes after CLOSE_AFTER_HEALTHY healthy ticks.
 */
import type { Incident, Symptom } from "../types.js";

export interface ServiceSample {
  service: string;
  /** Requests per second over the window; 0 when the service sent nothing. */
  requestRate: number;
  /** Fraction of requests that failed over the window, 0–1. */
  errorRate: number;
  /** p95 latency in ms over the window; null when there were no requests. */
  p95Ms: number | null;
  /** Per-endpoint rates (span names), when telemetry reported them. */
  endpoints?: { name: string; requestRate: number; errorRate: number }[];
}

export interface WatcherRules {
  errorRateThreshold: number;
  /** One endpoint above this fraction fails its service even when the service-level rate looks fine. */
  endpointErrorRateThreshold: number;
  minRequestRate: number;
  latencyFactor: number;
  /** p95 must also exceed this, so a 2 ms → 7 ms wobble is not an incident. */
  minLatencyMs: number;
  baselineWindowMs: number;
  /** Baseline samples needed before the latency rule may fire. */
  minBaselineSamples: number;
  silentIntervals: number;
  /** Ticks in a row an error or latency symptom must hold before it counts. */
  holdTicks: number;
  mergeWindowMs: number;
  closeAfterHealthy: number;
}

export const DEFAULT_RULES: WatcherRules = {
  errorRateThreshold: 0.05,
  endpointErrorRateThreshold: 0.5,
  minRequestRate: 0.05,
  latencyFactor: 3,
  minLatencyMs: 1000,
  baselineWindowMs: 30 * 60_000,
  minBaselineSamples: 10,
  silentIntervals: 3,
  holdTicks: 2,
  mergeWindowMs: 15 * 60_000,
  closeAfterHealthy: 3,
};

export interface WatcherState {
  nextIncidentNumber: number;
  /** Healthy p95 samples per service, for the rolling baseline. */
  baselines: Record<string, { at: number; p95Ms: number }[]>;
  /** Consecutive ticks each known service has been silent. */
  silentTicks: Record<string, number>;
  /** Services that have reported at least once (only these can go silent). */
  seen: string[];
  incidents: Incident[];
  /** Last time each open incident had a symptom, for the merge window. */
  lastSymptomAt: Record<string, number>;
  /** Consecutive ticks each `<service>:<kind>` symptom has held (missing in state files from older versions). */
  streaks?: Record<string, number>;
}

export const emptyState = (): WatcherState => ({
  nextIncidentNumber: 1,
  baselines: {},
  silentTicks: {},
  seen: [],
  incidents: [],
  lastSymptomAt: {},
});

export interface TickResult {
  state: WatcherState;
  symptoms: Symptom[];
  opened: Incident[];
  merged: Incident[];
  closed: Incident[];
}

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Rolling baseline p95 for a service (median of healthy samples in the window), or null if too few samples. */
export function baselineP95(
  state: WatcherState,
  service: string,
  now: number,
  rules: WatcherRules,
): number | null {
  const recent = (state.baselines[service] ?? []).filter((b) => now - b.at <= rules.baselineWindowMs);
  return recent.length >= rules.minBaselineSamples ? median(recent.map((b) => b.p95Ms)) : null;
}

/** Symptoms for one tick. Does not mutate state. */
export function detect(
  samples: ServiceSample[],
  state: WatcherState,
  now: number,
  rules: WatcherRules = DEFAULT_RULES,
): Symptom[] {
  const at = new Date(now).toISOString();
  const out: Symptom[] = [];
  const reporting = new Set(samples.filter((s) => s.requestRate > 0).map((s) => s.service));

  for (const s of samples) {
    const serviceError = s.requestRate >= rules.minRequestRate && s.errorRate > rules.errorRateThreshold;
    if (serviceError) {
      out.push({
        service: s.service,
        kind: "error_rate",
        value: s.errorRate,
        threshold: rules.errorRateThreshold,
        observedAt: at,
      });
    } else {
      // One broken endpoint can hide under a healthy service-level rate (cartFailure: ~1.3% overall).
      const worst = (s.endpoints ?? [])
        .filter(
          (e) => e.requestRate >= rules.minRequestRate && e.errorRate > rules.endpointErrorRateThreshold,
        )
        .sort((a, b) => b.errorRate - a.errorRate)[0];
      if (worst)
        out.push({
          service: s.service,
          kind: "error_rate",
          value: worst.errorRate,
          threshold: rules.endpointErrorRateThreshold,
          endpoint: worst.name,
          observedAt: at,
        });
    }
    const base = baselineP95(state, s.service, now, rules);
    if (
      s.p95Ms !== null &&
      base !== null &&
      s.p95Ms > rules.latencyFactor * base &&
      s.p95Ms > rules.minLatencyMs
    ) {
      out.push({
        service: s.service,
        kind: "latency",
        value: s.p95Ms,
        threshold: rules.latencyFactor * base,
        observedAt: at,
      });
    }
  }
  for (const service of state.seen) {
    if (reporting.has(service)) continue;
    const silentFor = (state.silentTicks[service] ?? 0) + 1;
    if (silentFor >= rules.silentIntervals) {
      out.push({
        service,
        kind: "silent",
        value: silentFor,
        threshold: rules.silentIntervals,
        observedAt: at,
      });
    }
  }
  return out;
}

const overlaps = (a: string[], b: string[]) => a.some((x) => b.includes(x));
const uniq = (xs: string[]) => [...new Set(xs)].sort((a, b) => a.localeCompare(b));

/** Apply one tick: detect, update baselines and silence counters, group, merge, open and close incidents. */
export function tick(
  samples: ServiceSample[],
  prev: WatcherState,
  now: number,
  rules: WatcherRules = DEFAULT_RULES,
): TickResult {
  const raw = detect(samples, prev, now, rules);
  const symptomatic = new Set(raw.map((s) => s.service));
  const state: WatcherState = structuredClone(prev);
  // A symptom counts only after holding for `holdTicks` ticks in a row, so a one-tick blip is not an incident.
  // A silent service has already been quiet for `silentIntervals` ticks, so it needs no extra hold.
  const streaks: Record<string, number> = {};
  for (const s of raw)
    streaks[`${s.service}:${s.kind}`] = (prev.streaks?.[`${s.service}:${s.kind}`] ?? 0) + 1;
  state.streaks = streaks;
  const symptoms = raw.filter(
    (s) => s.kind === "silent" || streaks[`${s.service}:${s.kind}`]! >= rules.holdTicks,
  );

  // Baselines learn only from healthy samples, so an incident does not raise its own threshold.
  for (const s of samples) {
    if (s.p95Ms === null || symptomatic.has(s.service)) continue;
    const kept = (state.baselines[s.service] ?? []).filter((b) => now - b.at <= rules.baselineWindowMs);
    state.baselines[s.service] = [...kept, { at: now, p95Ms: s.p95Ms }];
  }
  const reporting = new Set(samples.filter((s) => s.requestRate > 0).map((s) => s.service));
  state.seen = uniq([...state.seen, ...reporting]);
  for (const service of state.seen) {
    state.silentTicks[service] = reporting.has(service) ? 0 : (state.silentTicks[service] ?? 0) + 1;
  }

  const opened: Incident[] = [];
  const merged: Incident[] = [];
  if (symptoms.length > 0) {
    const services = uniq(symptoms.map((s) => s.service));
    // Of the open incidents that overlap, merge into the one sharing the most services (newest on a tie).
    const shared = (i: Incident) => i.affectedServices.filter((s) => services.includes(s)).length;
    const target = state.incidents
      .filter(
        (i) =>
          i.status === "open" &&
          overlaps(i.affectedServices, services) &&
          now - (state.lastSymptomAt[i.id] ?? 0) <= rules.mergeWindowMs,
      )
      .sort((a, b) => shared(b) - shared(a) || b.startedAt.localeCompare(a.startedAt))[0];
    if (target) {
      target.affectedServices = uniq([...target.affectedServices, ...services]);
      target.symptoms.push(...symptoms);
      target.healthyIntervals = 0;
      state.lastSymptomAt[target.id] = now;
      merged.push(target);
    } else {
      const incident: Incident = {
        id: `inc-${String(state.nextIncidentNumber).padStart(3, "0")}`,
        startedAt: new Date(now).toISOString(),
        affectedServices: services,
        symptoms,
        evidence: symptoms.map(
          (s) =>
            `${s.service} ${s.kind}=${round(s.value)} (threshold ${round(s.threshold)})` +
            (s.endpoint ? ` on ${s.endpoint}` : ""),
        ),
        status: "open",
        healthyIntervals: 0,
      };
      state.nextIncidentNumber += 1;
      state.incidents.push(incident);
      state.lastSymptomAt[incident.id] = now;
      opened.push(incident);
    }
  }

  const closed: Incident[] = [];
  for (const i of state.incidents) {
    if (i.status !== "open" || merged.includes(i) || opened.includes(i)) continue;
    const stillSick = i.affectedServices.some((s) => symptomatic.has(s));
    i.healthyIntervals = stillSick ? 0 : i.healthyIntervals + 1;
    if (i.healthyIntervals >= rules.closeAfterHealthy) {
      i.status = "closed";
      i.closedAt = new Date(now).toISOString();
      closed.push(i);
    }
  }
  return { state, symptoms, opened, merged, closed };
}

const round = (v: number) => (v < 1 ? Math.round(v * 1000) / 1000 : Math.round(v));

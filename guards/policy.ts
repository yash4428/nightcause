/**
 * The guard layer remediations change. A guard is reviewable configuration for one shop service: a synthetic health
 * check, alert rules, and call policies (timeout, retry, circuit breaker) for its dependencies. The Fixer (through
 * Tirion) adds or tightens guards in `guards/services/<service>.ts`, with tests; humans review them in a draft PR.
 * Everything here is pure and validated, so a bad guard fails its unit test, not production.
 */

export interface HealthCheck {
  /** Path probed through the shop's proxy, e.g. "/api/products". */
  path: string;
  intervalSec: number;
  timeoutMs: number;
  /** Consecutive failures before the check reports down. */
  failureThreshold: number;
}

export interface AlertRule {
  name: string;
  metric: "error_rate" | "p95_ms" | "request_rate";
  /** Fire when the metric is above (or, for request_rate, below) this value. */
  threshold: number;
  forMinutes: number;
  severity: "page" | "ticket";
}

export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
  /** Multiplier applied to backoff after each attempt. */
  backoffFactor: number;
}

export interface CircuitBreaker {
  /** Error rate (0–1) over the window that opens the breaker. */
  failureRateThreshold: number;
  windowSec: number;
  openForSec: number;
}

export interface CallPolicy {
  /** The dependency being called. */
  target: string;
  timeoutMs: number;
  retry?: RetryPolicy;
  circuitBreaker?: CircuitBreaker;
}

export interface ServiceGuard {
  service: string;
  /** Incident that produced this guard, for traceability. */
  incidentId?: string;
  healthCheck?: HealthCheck;
  alerts: AlertRule[];
  calls: CallPolicy[];
}

const between = (v: number, lo: number, hi: number) => Number.isFinite(v) && v >= lo && v <= hi;

/** Every problem with a guard, as human-readable strings; an empty list means it is valid. */
export function validateGuard(g: ServiceGuard): string[] {
  const errors: string[] = [];
  if (!/^[a-z][a-z0-9-]*$/.test(g.service))
    errors.push(`service name "${g.service}" is not a demo service id`);
  const hc = g.healthCheck;
  if (hc) {
    if (!hc.path.startsWith("/")) errors.push("healthCheck.path must start with /");
    if (!between(hc.intervalSec, 5, 3600)) errors.push("healthCheck.intervalSec must be 5–3600");
    if (!between(hc.timeoutMs, 50, 30_000)) errors.push("healthCheck.timeoutMs must be 50–30000");
    if (hc.timeoutMs >= hc.intervalSec * 1000)
      errors.push("healthCheck.timeoutMs must be shorter than the interval");
    if (!Number.isInteger(hc.failureThreshold) || !between(hc.failureThreshold, 1, 10)) {
      errors.push("healthCheck.failureThreshold must be an integer 1–10");
    }
  }
  const names = new Set<string>();
  for (const a of g.alerts) {
    if (names.has(a.name)) errors.push(`duplicate alert name ${a.name}`);
    names.add(a.name);
    if (a.metric === "error_rate" && !between(a.threshold, 0, 1)) errors.push(`${a.name}: error_rate is 0–1`);
    if (a.metric !== "error_rate" && !(a.threshold > 0)) errors.push(`${a.name}: threshold must be positive`);
    if (!between(a.forMinutes, 1, 60)) errors.push(`${a.name}: forMinutes must be 1–60`);
  }
  for (const c of g.calls) {
    if (c.target === g.service) errors.push(`${c.target}: a service cannot guard calls to itself`);
    if (!between(c.timeoutMs, 10, 60_000)) errors.push(`${c.target}: timeoutMs must be 10–60000`);
    if (c.retry) {
      if (!Number.isInteger(c.retry.maxAttempts) || !between(c.retry.maxAttempts, 1, 5)) {
        errors.push(`${c.target}: retry.maxAttempts must be an integer 1–5`);
      }
      if (!between(c.retry.backoffFactor, 1, 4)) errors.push(`${c.target}: retry.backoffFactor must be 1–4`);
      if (worstCaseMs(c) > 60_000) errors.push(`${c.target}: retries can take over 60 s in the worst case`);
    }
    const cb = c.circuitBreaker;
    if (cb && !between(cb.failureRateThreshold, 0.01, 1)) {
      errors.push(`${c.target}: circuitBreaker.failureRateThreshold must be 0.01–1`);
    }
    if (cb && !(cb.openForSec > 0 && cb.windowSec > 0))
      errors.push(`${c.target}: circuit breaker times must be positive`);
  }
  return errors;
}

/** Longest a caller can wait on one call, counting every retry and its backoff. */
export function worstCaseMs(c: CallPolicy): number {
  const attempts = c.retry?.maxAttempts ?? 1;
  let total = 0;
  let backoff = c.retry?.backoffMs ?? 0;
  for (let i = 0; i < attempts; i++) {
    total += c.timeoutMs;
    if (i < attempts - 1) {
      total += backoff;
      backoff *= c.retry?.backoffFactor ?? 1;
    }
  }
  return total;
}

/** Whether an alert fires for an observed value. */
export function alertFires(rule: AlertRule, value: number): boolean {
  return rule.metric === "request_rate" ? value < rule.threshold : value > rule.threshold;
}

/** Whether a circuit breaker would be open at an observed error rate. */
export function breakerOpen(cb: CircuitBreaker, errorRate: number): boolean {
  return errorRate >= cb.failureRateThreshold;
}

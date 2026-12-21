/**
 * SonarQube Cloud Web API reads: quality gate status and open issues for a pull request or a branch, and the PR's
 * analysed commit (so a gate result from an older commit is never mistaken for the current one). Public projects can be
 * read without a token; a token, when set, is sent as a bearer header and never logged.
 */
import type { SonarIssue } from "../types.js";
import type { Fetch } from "./telemetry.js";

export type SonarGate = "OK" | "ERROR" | "WARN" | "NONE";

export interface SonarTarget {
  pullRequest?: number;
  branch?: string;
}

export interface SonarApi {
  /** Commit sha SonarQube Cloud last analysed for this PR, or undefined if not analysed yet. */
  analysedCommit(prNumber: number): Promise<string | undefined>;
  gate(target: SonarTarget): Promise<SonarGate | undefined>;
  issues(target: SonarTarget): Promise<SonarIssue[]>;
  /** False when no SonarQube Cloud project is configured: the Gatekeeper then asks a human instead of waiting. */
  readonly configured?: boolean;
}

/** Stand-in when SONAR_PROJECT_KEY is empty, so the shift keeps running and every PR is marked needs-human. */
export const UNCONFIGURED_SONAR: SonarApi = {
  configured: false,
  analysedCommit: async () => undefined,
  gate: async () => undefined,
  issues: async () => [],
};

export interface SonarConfig {
  host: string;
  projectKey: string;
  token?: string;
  fetch?: Fetch;
}

export class SonarCloud implements SonarApi {
  constructor(private readonly c: SonarConfig) {
    if (!c.projectKey) throw new Error("SONAR_PROJECT_KEY is not set");
  }

  private async get<T>(path: string, params: Record<string, string>): Promise<T | undefined> {
    const url = `${this.c.host.replace(/\/$/, "")}${path}?${new URLSearchParams(params)}`;
    const res = await (this.c.fetch ?? fetch)(url, {
      headers: this.c.token ? { Authorization: `Bearer ${this.c.token}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`SonarQube Cloud ${res.status} on ${path}`);
    return (await res.json()) as T;
  }

  private scope(t: SonarTarget): Record<string, string> {
    if (t.pullRequest !== undefined) return { pullRequest: String(t.pullRequest) };
    return t.branch ? { branch: t.branch } : {};
  }

  async analysedCommit(prNumber: number): Promise<string | undefined> {
    const r = await this.get<{ pullRequests?: { key: string; commit?: { sha?: string } }[] }>(
      "/api/project_pull_requests/list",
      { project: this.c.projectKey },
    );
    return r?.pullRequests?.find((p) => p.key === String(prNumber))?.commit?.sha;
  }

  async gate(t: SonarTarget): Promise<SonarGate | undefined> {
    const r = await this.get<{ projectStatus?: { status?: SonarGate } }>("/api/qualitygates/project_status", {
      projectKey: this.c.projectKey,
      ...this.scope(t),
    });
    return r?.projectStatus?.status;
  }

  async issues(t: SonarTarget): Promise<SonarIssue[]> {
    const r = await this.get<{
      issues?: {
        key: string;
        rule: string;
        severity?: string;
        impacts?: { severity?: string }[];
        message: string;
        component: string;
        line?: number;
      }[];
    }>("/api/issues/search", {
      componentKeys: this.c.projectKey,
      resolved: "false",
      ps: "100",
      ...this.scope(t),
    });
    return (r?.issues ?? []).map((i) => ({
      key: i.key,
      rule: i.rule,
      severity: i.severity ?? i.impacts?.[0]?.severity ?? "UNKNOWN",
      message: i.message,
      component: i.component.replace(`${this.c.projectKey}:`, ""),
      ...(i.line === undefined ? {} : { line: i.line }),
    }));
  }
}

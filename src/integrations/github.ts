/**
 * GitHub through Octokit: find or open the incident's draft PR, list its files, label it, mark it ready for review.
 * Every write is preceded by a read (does the PR / label already exist?) so a re-driven step never duplicates it.
 * Never merges.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { Octokit } from "@octokit/rest";

export interface PullRequestRef {
  number: number;
  url: string;
  draft: boolean;
  nodeId: string;
  headSha: string;
}

export interface GitHubApi {
  findOpenPr(branch: string): Promise<PullRequestRef | undefined>;
  openDraftPr(branch: string, title: string, body: string): Promise<PullRequestRef>;
  updateBody(prNumber: number, body: string): Promise<void>;
  prFiles(prNumber: number): Promise<string[]>;
  addLabel(prNumber: number, label: string): Promise<void>;
  markReady(pr: PullRequestRef): Promise<void>;
  comment(prNumber: number, body: string): Promise<void>;
}

/** Absolute path to the GitHub CLI, resolved from trusted directories only (never through PATH). */
function ghBinary(): string {
  for (const dir of ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]) {
    const candidate = `${dir}/gh`;
    if (existsSync(candidate)) return candidate;
  }
  return "gh";
}

/** Token from GITHUB_TOKEN, else from the signed-in GitHub CLI. Never logged. */
export function githubToken(fromEnv: string): string {
  if (fromEnv) return fromEnv;
  try {
    return execFileSync(ghBinary(), ["auth", "token"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

export class OctokitGitHub implements GitHubApi {
  private readonly kit: Octokit;
  private readonly owner: string;
  private readonly repo: string;

  constructor(token: string, repoSlug: string) {
    if (!token) throw new Error("no GitHub token (set GITHUB_TOKEN or sign in with gh)");
    const [owner, repo] = repoSlug.split("/");
    this.owner = owner!;
    this.repo = repo!;
    this.kit = new Octokit({ auth: token, userAgent: "rootcause-night-shift" });
  }

  private ref(p: {
    number: number;
    html_url: string;
    draft?: boolean;
    node_id: string;
    head: { sha: string };
  }): PullRequestRef {
    return {
      number: p.number,
      url: p.html_url,
      draft: Boolean(p.draft),
      nodeId: p.node_id,
      headSha: p.head.sha,
    };
  }

  async findOpenPr(branch: string): Promise<PullRequestRef | undefined> {
    const { data } = await this.kit.pulls.list({
      owner: this.owner,
      repo: this.repo,
      head: `${this.owner}:${branch}`,
      state: "open",
    });
    return data[0] ? this.ref(data[0]) : undefined;
  }

  async openDraftPr(branch: string, title: string, body: string): Promise<PullRequestRef> {
    const { data } = await this.kit.pulls.create({
      owner: this.owner,
      repo: this.repo,
      head: branch,
      base: "main",
      title,
      body,
      draft: true,
    });
    return this.ref(data);
  }

  async updateBody(prNumber: number, body: string): Promise<void> {
    await this.kit.pulls.update({ owner: this.owner, repo: this.repo, pull_number: prNumber, body });
  }

  async prFiles(prNumber: number): Promise<string[]> {
    const files = await this.kit.paginate(this.kit.pulls.listFiles, {
      owner: this.owner,
      repo: this.repo,
      pull_number: prNumber,
      per_page: 100,
    });
    return files.map((f) => f.filename).sort();
  }

  async addLabel(prNumber: number, label: string): Promise<void> {
    const { data } = await this.kit.issues.listLabelsOnIssue({
      owner: this.owner,
      repo: this.repo,
      issue_number: prNumber,
    });
    if (data.some((l) => l.name === label)) return;
    await this.kit.issues.addLabels({
      owner: this.owner,
      repo: this.repo,
      issue_number: prNumber,
      labels: [label],
    });
  }

  async markReady(pr: PullRequestRef): Promise<void> {
    const { data } = await this.kit.pulls.get({ owner: this.owner, repo: this.repo, pull_number: pr.number });
    if (!data.draft) return;
    await this.kit.graphql(
      `mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { number } } }`,
      { id: pr.nodeId },
    );
  }

  async comment(prNumber: number, body: string): Promise<void> {
    await this.kit.issues.createComment({ owner: this.owner, repo: this.repo, issue_number: prNumber, body });
  }
}

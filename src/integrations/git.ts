/**
 * Local git operations for the Fixer: a worktree per incident on branch `rootcause/<incident>`, the changed-file list
 * for the path allowlist, commit and push. Runs git with argument arrays (no shell), so no value is ever interpolated
 * into a command line.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, { cwd, maxBuffer: 20 * 1024 * 1024 });
  return stdout.trim();
}

export const branchFor = (incidentId: string) => `rootcause/${incidentId}`;

/** Create (or reuse, after a restart) the incident's worktree on its branch, starting from origin/main. */
export async function ensureWorktree(
  repoRoot: string,
  worktreesDir: string,
  incidentId: string,
): Promise<string> {
  const dir = resolve(worktreesDir, incidentId);
  const branch = branchFor(incidentId);
  if (existsSync(join(dir, ".git"))) return dir;
  mkdirSync(resolve(worktreesDir), { recursive: true });
  await git(repoRoot, ["fetch", "--quiet", "origin", "main"]);
  const local = await git(repoRoot, ["branch", "--list", branch]);
  if (local) {
    await git(repoRoot, ["worktree", "add", dir, branch]);
  } else {
    const remote = await git(repoRoot, ["ls-remote", "--heads", "origin", branch]);
    if (remote) {
      await git(repoRoot, ["fetch", "--quiet", "origin", `${branch}:${branch}`]);
      await git(repoRoot, ["worktree", "add", dir, branch]);
    } else {
      await git(repoRoot, ["worktree", "add", "-b", branch, dir, "origin/main"]);
    }
  }
  // Share the installed packages so the worktree's tests can run.
  const nm = join(dir, "node_modules");
  if (!existsSync(nm)) symlinkSync(resolve(repoRoot, "node_modules"), nm, "dir");
  return dir;
}

/** Files changed in the worktree compared with origin/main (committed or not), and untracked files. */
export async function changedFiles(dir: string): Promise<string[]> {
  const committed = await git(dir, ["diff", "--name-only", "origin/main...HEAD"]);
  // Not trimmed: each porcelain line starts with a two-character status that may begin with a space.
  const { stdout: pending } = await exec("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: dir,
  });
  const fromStatus = pending
    .split("\n")
    .filter((l) => l.length > 3)
    .map((l) => l.slice(3).replace(/^.* -> /, ""));
  return [...new Set([...committed.split("\n").filter(Boolean), ...fromStatus])]
    .filter((f) => f !== "node_modules")
    .sort((a, b) => a.localeCompare(b));
}

/** Undo uncommitted changes to the given paths (tracked files restored, new files removed). */
export async function discard(dir: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  await git(dir, ["checkout", "--", ...paths]).catch(() => undefined);
  await git(dir, ["clean", "-fd", "--", ...paths]).catch(() => undefined);
}

/** Push the branch (the Fixer commits only allowlisted paths beforehand). Returns the pushed HEAD sha. */
export async function pushBranch(dir: string, branch: string): Promise<string> {
  await git(dir, ["push", "-q", "-u", "origin", branch]);
  return git(dir, ["rev-parse", "HEAD"]);
}

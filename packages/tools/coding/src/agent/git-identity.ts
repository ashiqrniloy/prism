import { homedir } from "node:os";
import { type BoundGitRunner, createBoundGitRunner, type GitRunner, gitText } from "./git-exec.js";

/** A commit author: the name and email `git_commit` and the workspace service commit under. */
export interface CommitIdentity {
  readonly name: string;
  readonly email: string;
}

export interface ResolveCommitIdentityOptions {
  /** The repository (or any directory inside it) whose identity is read. */
  readonly cwd: string;
  /** `git.commitIdentity` from config: wins over every lookup. */
  readonly configured?: CommitIdentity;
  readonly gitPath?: string;
  /** Test seam: a custom git runner. */
  readonly runner?: GitRunner;
}

/**
 * The one commit identity for the package (plan 242 Task 4), never invented: the configured one;
 * else the repository's `user.name`/`user.email` (no global config: the safe git env carries no
 * `HOME`); else the user's global identity, read with `HOME` (and `XDG_CONFIG_HOME` when set) added
 * to those two `git config --global --get` calls only. `undefined` when none is complete.
 */
export async function resolveCommitIdentity(options: ResolveCommitIdentityOptions): Promise<CommitIdentity | undefined> {
  if (options.configured !== undefined) return options.configured;
  let runner: BoundGitRunner;
  try {
    runner = await createBoundGitRunner({ gitPath: options.gitPath, runner: options.runner });
  } catch {
    return undefined;
  }
  const read = async (args: readonly string[], env?: Readonly<Record<string, string>>): Promise<string | undefined> => {
    try {
      const result = await runner.exec({ args: ["config", ...args], cwd: options.cwd, maxOutputBytes: 64 * 1024, ...(env ? { env } : {}) });
      if (result.exitCode !== 0) return undefined;
      const value = gitText(result).trim();
      return value.length > 0 && !value.includes("\n") && !value.includes("\0") ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const pair = async (scope: readonly string[], env?: Readonly<Record<string, string>>): Promise<CommitIdentity | undefined> => {
    const name = await read([...scope, "--get", "user.name"], env);
    if (name === undefined) return undefined;
    const email = await read([...scope, "--get", "user.email"], env);
    return email !== undefined ? { name, email } : undefined;
  };
  const repo = await pair([]);
  if (repo !== undefined) return repo;
  // `HOME` as the process sees it now (Node's `homedir()` reads it too; Bun's caches the start value).
  const home = process.env.HOME !== undefined && process.env.HOME.length > 0 ? process.env.HOME : homedir();
  const xdg = process.env.XDG_CONFIG_HOME;
  return await pair(["--global"], { HOME: home, ...(xdg !== undefined && xdg.length > 0 ? { XDG_CONFIG_HOME: xdg } : {}) });
}

/** Read-only git operations: `status`, `diff`, `untrackedFiles`, `fingerprint`. */
import { sha256Hex } from "../artifacts.js";
import type { ArtifactReference, GitFingerprint, GitOperations } from "../git.js";
import { gitRequireOk, gitText } from "../git-exec.js";
import { type GitStatusResult, parsePorcelainV2 } from "../git-status.js";
import { type GitContext, truncateLines, validateCommitish, validatePaths } from "./context.js";

export async function gitStatus(ctx: GitContext, request?: { includeIgnored?: boolean; signal?: AbortSignal }): Promise<GitStatusResult> {
  const { runner, cwd, limits } = ctx;
  const args = ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignore-submodules=all"];
  if (request?.includeIgnored) args.push("--ignored=traditional");
  const result = await gitRequireOk(
    runner,
    {
      args,
      cwd,
      signal: request?.signal,
      maxOutputBytes: limits.maxOutputBytes,
    },
    "git status",
  );
  return parsePorcelainV2(result.stdout, { maxEntries: limits.maxChangedFiles });
}

async function diff(
  ctx: GitContext,
  request?: { staged?: boolean; base?: string; paths?: readonly string[]; signal?: AbortSignal },
): Promise<{ text: string; truncated: boolean; lineCount: number; artifact?: ArtifactReference }> {
  const { runner, cwd, limits, artifacts } = ctx;
  const built = ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-color"];
  if (request?.staged) built.push("--cached");
  if (request?.base !== undefined) {
    built.push(validateCommitish(request.base, limits));
  }
  built.push("--");
  if (request?.paths) {
    built.push(...validatePaths(request.paths, limits));
  }
  const result = await gitRequireOk(
    runner,
    { args: built, cwd, signal: request?.signal, maxOutputBytes: limits.maxOutputBytes },
    "git diff",
  );
  const raw = gitText(result);
  const trimmed = truncateLines(raw, limits.maxDiffLines);
  let artifact: ArtifactReference | undefined;
  if (trimmed.truncated && artifacts) {
    artifact = await artifacts({
      kind: "diff",
      filename: "diff.patch",
      bytes: Buffer.from(raw, "utf8"),
    });
  }
  return { ...trimmed, artifact };
}

async function untrackedFiles(ctx: GitContext, options?: { signal?: AbortSignal }): Promise<readonly string[]> {
  const { runner, cwd, limits } = ctx;
  const result = await gitRequireOk(
    runner,
    {
      args: ["ls-files", "--others", "--exclude-standard", "-z"],
      cwd,
      signal: options?.signal,
      maxOutputBytes: limits.maxOutputBytes,
    },
    "git ls-files --others",
  );
  const paths = gitText(result).split("\0").filter(Boolean);
  return paths.length > limits.maxChangedFiles ? paths.slice(0, limits.maxChangedFiles) : paths;
}

async function fingerprint(ctx: GitContext, options?: { signal?: AbortSignal }): Promise<GitFingerprint> {
  const { runner, cwd } = ctx;
  const optional = async (args: readonly string[]): Promise<string | undefined> => {
    const result = await runner.exec({ args, cwd, signal: options?.signal, maxOutputBytes: 64 * 1024 });
    if (result.exitCode !== 0) return undefined;
    const text = gitText(result).trim();
    return text.length > 0 ? text : undefined;
  };
  const remoteUrl = await optional(["config", "--get", "remote.origin.url"]);
  const originHead = await optional(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"]);
  const initDefault = await optional(["config", "--get", "init.defaultBranch"]);
  const defaultBranch = originHead ? originHead.replace(/^origin\//, "") : initDefault;
  const redacted = redactRemoteUrl(remoteUrl ?? "");
  const fingerprintSource = Buffer.from(`${redacted}\0${defaultBranch ?? ""}`, "utf8");
  return { remoteFingerprint: sha256Hex(fingerprintSource), defaultBranch };
}

/** Strip credentials from a remote URL, keeping scheme and host/path (plan 026 Task 3). */
export function redactRemoteUrl(url: string): string {
  if (typeof url !== "string" || url.length === 0) return "";
  let rest = url;
  let scheme = "";
  const schemeMatch = /^([a-z][a-z0-9+.-]*:\/\/)/i.exec(url);
  if (schemeMatch) {
    scheme = schemeMatch[1];
    rest = url.slice(scheme.length);
  }
  const at = rest.lastIndexOf("@");
  const slash = rest.indexOf("/");
  if (at >= 0 && (slash < 0 || at < slash)) rest = rest.slice(at + 1);
  return scheme + rest;
}

export function readOps(ctx: GitContext): Pick<GitOperations, "status" | "diff" | "untrackedFiles" | "fingerprint"> {
  return {
    status: (request) => gitStatus(ctx, request),
    diff: (request) => diff(ctx, request),
    untrackedFiles: (options) => untrackedFiles(ctx, options),
    fingerprint: (options) => fingerprint(ctx, options),
  };
}

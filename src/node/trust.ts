import { isAbsolute, relative, resolve } from "node:path";
import type { TrustPolicy } from "../security.js";
import { resolveContainedPath } from "./contained-path.js";

export interface PathTrustPolicyOptions {
  readonly trustedRoots: readonly string[];
}

/** Pure, lexical check: no filesystem access. Use `resolveContainedPath` when the path is opened. */
export function isPathInside(root: string, target: string): boolean {
  const from = resolve(root);
  const to = resolve(target);
  const rel = relative(from, to);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Trusts a target whose realpath (or, for a missing target, its nearest existing ancestor's realpath
 * plus the missing tail) lies inside a realpath-resolved trusted root. A relative target resolves
 * against the process cwd. Unresolvable roots, dangling links and filesystem errors are untrusted.
 */
export function createPathTrustPolicy(options: PathTrustPolicyOptions): TrustPolicy {
  return {
    async check(request) {
      const contained = await resolveContainedPath(request.target, { roots: options.trustedRoots, base: process.cwd() });
      if (contained.ok) return { trusted: true };
      return { trusted: false, reason: `Path is outside trusted roots: ${request.target}` };
    },
  };
}

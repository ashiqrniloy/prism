/**
 * Realpath-contained upload path approval for browser file inputs.
 */
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { sniffMime } from "./downloads.js";
import { BrowserError } from "./errors.js";
import type { ResolvedBrowserLimits } from "./limits.js";

export interface BrowserUploadOptions {
  /** Absolute workspace roots that may contribute upload files. */
  readonly roots: readonly string[];
  /** Per-file byte cap override (still clamped by resolved limits). */
  readonly maxBytes?: number;
}

export interface ApprovedUploadFile {
  readonly path: string;
  readonly name: string;
  /** Sniffed from the first bytes, else `application/octet-stream`. */
  readonly mimeType: string;
  /** The bytes read from the validated descriptor: exactly what was hashed, and what is uploaded. */
  readonly buffer: Buffer;
  readonly bytes: number;
  readonly sha256: string;
}

export interface UploadBudget {
  count: number;
  aggregateBytes: number;
}

export function createUploadBudget(): UploadBudget {
  return { count: 0, aggregateBytes: 0 };
}

function isPathInside(root: string, target: string): boolean {
  const from = resolve(root);
  const to = resolve(target);
  const rel = relative(from, to);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function assertInsideRoots(roots: readonly string[], target: string): Promise<string> {
  if (!isAbsolute(target)) {
    throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "upload path must be absolute");
  }
  let targetReal: string;
  try {
    targetReal = await realpath(target);
  } catch {
    throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "upload path does not exist");
  }
  for (const root of roots) {
    if (!isAbsolute(root)) {
      throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "upload root must be absolute");
    }
    let rootReal: string;
    try {
      rootReal = await realpath(root);
    } catch {
      continue;
    }
    if (isPathInside(rootReal, targetReal)) return targetReal;
  }
  throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "upload path escapes approved roots");
}

export async function approveUploadPaths(
  paths: readonly string[],
  options: BrowserUploadOptions,
  limits: ResolvedBrowserLimits,
  budget: UploadBudget,
): Promise<readonly ApprovedUploadFile[]> {
  if (!options.roots.length) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "uploads.roots is required before upload");
  }
  if (paths.length === 0) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "upload requires at least one path");
  }
  if (budget.count + paths.length > limits.maxUploads) {
    throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `maxUploads ${limits.maxUploads} exceeded`);
  }

  const perFileCap = Math.min(options.maxBytes ?? limits.maxUploadBytes, limits.maxUploadBytes);
  const approved: ApprovedUploadFile[] = [];

  for (const raw of paths) {
    if (typeof raw !== "string" || !raw) {
      throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "upload path must be a non-empty string");
    }
    const abs = isAbsolute(raw) ? raw : resolve(raw);
    // lstat the leaf; the realpath containment check below decides where a symlink may point.
    let leafStat: Stats;
    try {
      leafStat = await lstat(abs);
    } catch {
      throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", `upload path not found: ${basename(abs)}`);
    }
    if (!leafStat.isFile() && !leafStat.isSymbolicLink()) {
      throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "upload path must be a regular file");
    }

    const real = await assertInsideRoots(options.roots, abs);
    // Open first, then decide from descriptor (CodeQL js/file-system-race: open→fstat before use).
    const handle = await open(real, "r");
    let st: Awaited<ReturnType<typeof handle.stat>>;
    try {
      st = await handle.stat();
      // Verify we opened a regular file of the approved inode (detects TOCTOU/symlink swap).
      if (!st.isFile()) {
        throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "upload path must resolve to a regular file");
      }
      try {
        const curStat = await lstat(real);
        if (curStat.isSymbolicLink() || curStat.ino !== st.ino || curStat.dev !== st.dev) {
          throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "upload path was replaced between check and open");
        }
      } catch (e) {
        if (e instanceof BrowserError) throw e;
        throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "upload path was replaced between check and open");
      }
      if (st.size > perFileCap) {
        throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `upload exceeds maxUploadBytes ${perFileCap}`);
      }
      if (budget.aggregateBytes + st.size > limits.maxUploadAggregateBytes) {
        throw new BrowserError("ERR_PRISM_BROWSER_LIMIT", `upload exceeds maxUploadAggregateBytes ${limits.maxUploadAggregateBytes}`);
      }
    } catch (e) {
      await handle.close();
      throw e;
    }

    // One read from the validated descriptor: these bytes are hashed, approved and uploaded,
    // so a path swapped after approval cannot change what the browser sends.
    // The per-file and aggregate caps above bound the buffer.
    const buffer = Buffer.alloc(st.size);
    let filled = 0;
    try {
      while (filled < buffer.length) {
        const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, null);
        if (bytesRead <= 0) break;
        filled += bytesRead;
      }
    } finally {
      await handle.close();
    }
    const payload = filled === buffer.length ? buffer : buffer.subarray(0, filled);

    approved.push({
      path: real,
      name: basename(real),
      mimeType: sniffMime(payload) ?? "application/octet-stream",
      buffer: payload,
      bytes: payload.length,
      sha256: createHash("sha256").update(payload).digest("hex"),
    });
    budget.count += 1;
    budget.aggregateBytes += payload.length;
  }

  return approved;
}

/** Join a relative upload path under the first root (host convenience). */
export function resolveUploadCandidate(root: string, relativePath: string): string {
  if (!isAbsolute(root)) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "upload root must be absolute");
  }
  if (isAbsolute(relativePath) || relativePath.includes("\0") || /(^|[\\/])\.\.([\\/]|$)/.test(relativePath)) {
    throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "upload relative path is invalid");
  }
  return join(root, relativePath);
}

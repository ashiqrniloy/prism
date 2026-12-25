import { randomBytes } from "node:crypto";
import { clipUtf8 } from "@arnilo/prism/util";
import { BrowserError, foreignErrorText } from "./errors.js";
import type { ResolvedBrowserLimits } from "./limits.js";
import { parseSnapshotRefs } from "./targets.js";
import type { BrowserSnapshotResult, PlaywrightPage, SnapshotRefInfo } from "./types.js";

export interface LiveSnapshot {
  readonly snapshotId: string;
  readonly pageId: string;
  readonly url: string;
  readonly title: string;
  readonly ariaSnapshot: string;
  readonly refs: ReadonlyMap<string, SnapshotRefInfo>;
  readonly truncated: boolean;
  readonly truncatedBy?: "bytes" | "refs";
  readonly createdAt: number;
}

export function createSnapshotId(): string {
  return `snap_${randomBytes(8).toString("hex")}`;
}

/** `scrub` runs over the whole text, before it is cut to `maxSnapshotBytes`. */
export async function captureAriaSnapshot(
  page: PlaywrightPage,
  pageId: string,
  limits: ResolvedBrowserLimits,
  scrub: (text: string) => string = (text) => text,
): Promise<LiveSnapshot> {
  let yaml: string;
  try {
    yaml = await page.ariaSnapshot({
      mode: "ai",
      depth: limits.maxSnapshotDepth,
      timeout: limits.actionTimeoutMs,
    });
  } catch (error) {
    throw new BrowserError("ERR_PRISM_BROWSER", "ariaSnapshot failed", foreignErrorText(error));
  }
  if (typeof yaml !== "string") {
    throw new BrowserError("ERR_PRISM_BROWSER", "ariaSnapshot returned a non-string value");
  }

  yaml = scrub(yaml);
  let truncated = false;
  let truncatedBy: LiveSnapshot["truncatedBy"];
  const bytes = Buffer.byteLength(yaml, "utf8");
  if (bytes > limits.maxSnapshotBytes) {
    yaml = clipUtf8(yaml, limits.maxSnapshotBytes);
    // Avoid cutting mid-line for readability.
    const lastNl = yaml.lastIndexOf("\n");
    if (lastNl > 0) yaml = yaml.slice(0, lastNl);
    truncated = true;
    truncatedBy = "bytes";
  }

  const parsed = parseSnapshotRefs(yaml, limits.maxSnapshotRefs);
  if (parsed.truncatedByRefs) {
    truncated = true;
    truncatedBy = truncatedBy ?? "refs";
  }

  let url = "";
  let title = "";
  try {
    url = page.url();
  } catch {
    url = "";
  }
  try {
    title = await page.title();
  } catch {
    title = "";
  }

  return {
    snapshotId: createSnapshotId(),
    pageId,
    url: clipUtf8(scrub(url), 2_048),
    title: clipUtf8(scrub(title), 1_024),
    ariaSnapshot: yaml,
    refs: parsed.refs,
    truncated,
    truncatedBy,
    createdAt: Date.now(),
  };
}

export function toSnapshotResult(snapshot: LiveSnapshot): BrowserSnapshotResult {
  return {
    snapshotId: snapshot.snapshotId,
    pageId: snapshot.pageId,
    url: snapshot.url,
    title: snapshot.title,
    ariaSnapshot: snapshot.ariaSnapshot,
    refCount: snapshot.refs.size,
    truncated: snapshot.truncated,
    ...(snapshot.truncatedBy ? { truncatedBy: snapshot.truncatedBy } : {}),
  };
}

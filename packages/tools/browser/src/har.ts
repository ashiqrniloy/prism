/** Where one browser context's HAR file goes. */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { ToolsBrowserHarConfig } from "./config.js";
import { BrowserError } from "./errors.js";

let harSeq = 0;

/** A wrong `audit.har`, found before the browser starts. */
export function assertHarConfig(har: ToolsBrowserHarConfig): void {
  if (!isAbsolute(har.dir)) throw new Error("prism-tools-browser: audit.har.dir must be an absolute path");
}

/**
 * Creates the directory and an empty file only this user can read; Playwright fills it and keeps its mode. The name
 * has a hash of the session id, because an id is any string and could hold a path.
 */
export async function createHarFile(har: ToolsBrowserHarConfig, sessionId: string) {
  harSeq += 1;
  const session = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  const path = join(har.dir, `${session}-${Date.now()}-${harSeq}.har`);
  try {
    await mkdir(har.dir, { recursive: true, mode: 0o700 });
    await writeFile(path, "", { mode: 0o600, flag: "wx" });
  } catch {
    // The host asked for a record of every session, so one without it does not open. The path stays out of the message.
    throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "the audit.har file could not be created; no browser context was opened");
  }
  return { path, content: har.content ?? "omit" };
}

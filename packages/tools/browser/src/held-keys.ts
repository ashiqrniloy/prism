/**
 * Keeps a modifier of a chord from staying down after the chord was cut short. Playwright's keyboard remembers which
 * modifiers are down and adds them to every later key and click: after a `Control+Enter` that timed out, the key `v`
 * would paste, and typed letters would do nothing.
 */
import { ignore } from "@arnilo/prism/util";
import type { ManagedPage } from "./actions/types.js";
import { withDeadline } from "./deadline.js";
import { BrowserError } from "./errors.js";
import { chordModifiers } from "./press-keys.js";

/** Runs `send`, which presses `key`. When it fails, the modifiers of the chord are released. */
export async function sendKey(managed: ManagedPage, key: string, send: () => Promise<void>): Promise<void> {
  const modifiers = chordModifiers(key);
  if (modifiers.length === 0) return send();
  const { keyboard } = managed.page;
  const up = keyboard?.up?.bind(keyboard);
  if (!up) throw new BrowserError("ERR_PRISM_BROWSER", "Keyboard.up is unavailable, so a chord cannot be released");
  const sending = send();
  // Playwright forgets the modifier before it sends the key-up, so a key-up that fails has still released it.
  const release = () => Promise.all(modifiers.map((modifier) => up(modifier)));
  managed.heldKeys = sending.catch(release).then(() => undefined, ignore("the page went away, and its keyboard with it"));
  await sending;
}

/**
 * Waits until the last chord of the page is over. A call that timed out or was aborted leaves its chord running, and
 * input sent in between would be combined with it.
 */
export async function keysReleased(managed: ManagedPage, timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (managed.heldKeys === undefined) return;
  await withDeadline(managed.heldKeys, timeoutMs, signal, (reason) =>
    reason === "abort"
      ? new BrowserError("ERR_PRISM_BROWSER", "Operation aborted")
      : new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `the page did not finish an earlier key press within ${timeoutMs} ms`),
  );
}

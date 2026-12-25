/**
 * Named secrets the host lets `browser_act fill` type into pages. The model gives a name; the value is resolved here,
 * for one element, and only when the frame that owns the element has the origin the host bound the name to.
 */
import { isLoopbackHostname } from "@arnilo/prism/net";
import { ignore } from "@arnilo/prism/util";
import type { BrowserOwner } from "./actions/types.js";
import type { BrowserContextCall } from "./context-options.js";
import { type DeadlineReason, withDeadline } from "./deadline.js";
import { isDocumentOf } from "./document-origin.js";
import { BrowserError } from "./errors.js";
import type { FilledSecrets } from "./filled-secrets.js";
import type { PlaywrightBrowserContext, PlaywrightLocator } from "./types.js";

/** A secret the model may name, and the only origin it is filled on. */
export interface BrowserVaultEntry {
  readonly name: string;
  /** `https://host[:port]`; `http:` for a loopback host only. No path and no wildcard. */
  readonly origin: string;
}

/** One question to the host: the value of a secret, for a fill whose origin has been checked. */
export interface BrowserVaultRequest extends BrowserContextCall {
  readonly name: string;
  readonly origin: string;
  readonly owner: BrowserOwner;
}

export interface BrowserVaultOptions {
  readonly entries: readonly BrowserVaultEntry[];
  /** Undefined or empty when there is no value: the fill then fails, and says only the name. */
  resolve(request: BrowserVaultRequest): string | undefined | Promise<string | undefined>;
}

/** Checked entries by name, and the host's resolver. */
export interface BrowserVault {
  /** The names the model may use. */
  readonly names: readonly string[];
  /** The entry called `name`; fails naming only the name. */
  entry(name: string): BrowserVaultEntry;
  readonly resolve: BrowserVaultOptions["resolve"];
}

const NAME = /^[\w.-]+$/u;

/** Checks the entries once. A wrong one fails naming its position and field. */
export function compileVault(options: BrowserVaultOptions): BrowserVault {
  const entries = new Map<string, BrowserVaultEntry>();
  for (const [index, { name, origin }] of options.entries.entries()) {
    if (typeof name !== "string" || !NAME.test(name)) {
      throw invalid(`vault[${index}].name must be letters, digits, dots, dashes and underscores`);
    }
    if (entries.has(name)) throw invalid(`vault[${index}].name repeats ${name}`);
    entries.set(name, { name, origin: secretOrigin(origin, index) });
  }
  return {
    names: [...entries.keys()],
    entry(name) {
      const entry = entries.get(name);
      if (entry === undefined) throw invalid(`no secret is called ${JSON.stringify(name)}`);
      return entry;
    },
    resolve: (request) => options.resolve(request),
  };
}

function secretOrigin(value: string, index: number): string {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined;
  // `*` is legal in a host name for the URL parser, and would never match a page.
  if (url === undefined || url.href !== `${url.origin}/` || url.host.includes("*") || !isSecureOrigin(url)) {
    throw invalid(`vault[${index}].origin must be an https origin such as https://host (http only for a loopback host)`);
  }
  return url.origin;
}

function isSecureOrigin(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname));
}

function invalid(message: string): BrowserError {
  return new BrowserError("ERR_PRISM_BROWSER_INPUT", message);
}

export interface VaultFill {
  readonly vault: BrowserVault;
  readonly context: PlaywrightBrowserContext;
  readonly entry: BrowserVaultEntry;
  readonly owner: BrowserOwner;
  readonly call: BrowserContextCall;
  /** Learns the value before the page does. */
  readonly secrets: FilledSecrets;
  readonly timeoutMs: number;
  /** Throws when the value must not be used any more: the session closed, the call was aborted or a script ran meanwhile. */
  readonly assertLive: () => void;
}

/**
 * Fills one element with the entry's value. The origin is that of the element's own document: a page of the right
 * origin can hold a frame of another one, and a target can reach into it. It is checked where the page cannot answer
 * for itself. The value is then written by a function that runs in that document. Playwright's own `fill` is not used: it
 * types into whatever has the focus, and a frame of another site can take the focus at any time.
 */
export async function fillFromVault(locator: PlaywrightLocator, fill: VaultFill): Promise<void> {
  const { entry, call } = fill;
  const endsAt = Date.now() + fill.timeoutMs;
  const left = () => Math.max(1, endsAt - Date.now());
  const expired = (what: string) => (reason: DeadlineReason) =>
    reason === "abort"
      ? new BrowserError("ERR_PRISM_BROWSER", "Operation aborted")
      : new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `secret ${entry.name} ${what} in time`);
  const handle = await locator.elementHandle?.({ timeout: left() });
  if (!handle) throw new BrowserError("ERR_PRISM_BROWSER", "a secret fill needs a browser with element handles");
  try {
    const checking = isDocumentOf(fill.context, handle, entry.origin).catch((error: unknown) => {
      if (error instanceof BrowserError) throw error;
      throw notFilled(entry, "the origin of its page could not be read");
    });
    if (!(await withDeadline(checking, left(), call.signal, expired("did not get the origin of its page")))) throw wrongOrigin(entry);
    await handle.waitForElementState("visible", { timeout: left() });
    await handle.waitForElementState("editable", { timeout: left() });
    const value = await withDeadline(resolveValue(fill), left(), call.signal, expired("did not resolve"));
    fill.assertLive();
    fill.secrets.add(value);
    const writing = handle.evaluate(writeField, { origin: entry.origin, value }).catch(() => "gone" as const);
    const outcome = await withDeadline(writing, left(), call.signal, expired("was not filled"));
    if (outcome === "origin") throw wrongOrigin(entry);
    // Never the browser's own text: it can quote the value, cut or coloured so that no scrubber recognises it.
    if (outcome !== "filled") throw notFilled(entry, REASONS[outcome]);
  } finally {
    await handle.dispose?.().catch(ignore("the handle dies with its page anyway"));
  }
}

function wrongOrigin(entry: BrowserVaultEntry): BrowserError {
  return new BrowserError("ERR_PRISM_BROWSER_POLICY", `secret ${entry.name} is not for this origin`);
}

function notFilled(entry: BrowserVaultEntry, reason: string): BrowserError {
  return new BrowserError("ERR_PRISM_BROWSER_TARGET", `secret ${entry.name} was not filled: ${reason}`);
}

type WriteOutcome = "filled" | "origin" | "gone" | "field" | "locked" | "value";

const REASONS: Readonly<Record<Exclude<WriteOutcome, "filled" | "origin">, string>> = {
  gone: "the element or its page went away",
  field: "the element is not a text field",
  locked: "the field is disabled or read-only",
  value: "the field does not accept the value",
};

/**
 * Runs in the document that owns the element, as source text: it can use nothing from this module. No page code runs
 * between the checks and the write.
 */
function writeField(node: Element, { origin, value }: { readonly origin: string; readonly value: string }): WriteOutcome {
  const field = node as HTMLInputElement | HTMLTextAreaElement;
  const isTextArea = field.localName === "textarea";
  const notText = ["button", "checkbox", "file", "hidden", "image", "radio", "reset", "submit"];
  if (!isTextArea && (field.localName !== "input" || notText.includes(field.type))) return "field";
  // The page's focus handlers run here, so every check comes after it.
  field.focus();
  if (location.origin !== origin) return "origin";
  if (!field.isConnected || field.ownerDocument !== document) return "gone";
  if (field.readOnly || field.matches(":disabled")) return "locked";
  // The prototype's setter, because frameworks shadow `value` on the element to notice writes by scripts.
  const { prototype } = isTextArea ? HTMLTextAreaElement : HTMLInputElement;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value);
  if (field.value === "") return "value";
  field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
  return "filled";
}

/** The host's answer. Its own error could quote the ref or the value, so the model gets one fixed line. */
async function resolveValue({ vault, entry, owner, call }: VaultFill): Promise<string> {
  let value: string | undefined;
  try {
    value = await vault.resolve({ ...call, name: entry.name, origin: entry.origin, owner });
  } catch {
    value = undefined;
  }
  if (typeof value !== "string" || value === "") {
    throw new BrowserError("ERR_PRISM_BROWSER_STATE", `secret ${entry.name} did not resolve`);
  }
  return value;
}

// Plan 270 Task 5: the text of an approval card. A card shows every pending call of the round in full or offers no
// Allow control, so nobody approves a cut-down view. Pure text: who may decide is `runtime-approvals.ts`.
import type { JsonObject, PendingDecision, SecretRedactor, SuspendedRunEntryData } from "@arnilo/prism";
import { heldByLabel } from "@arnilo/prism-hosts/kit";
import { MAX_ERROR_BYTES } from "./runtime-types.js";

/** The card limit of a runtime whose host passes no `capabilities`: the smallest of the built-in platforms. */
export const DEFAULT_CARD_CODE_UNITS = 2_000;
const MAX_NAME_CHARS = 128;
const MAX_URL_CHARS = 1_000;
/** Tool names a card without arguments lists before it counts the rest. */
const MAX_LISTED_CALLS = 5;
const FENCE = "```";

export const UNDECIDABLE_NOTICE = "This request requires an authenticated host decision.";

/** One pending decision; `args` is absent when its arguments cannot be shown in full. */
export interface CardCall {
  readonly tool: string | undefined;
  readonly reason: string;
  /** Who holds the call. An allow then only checks again. */
  readonly heldBy?: string;
  readonly args?: string;
  readonly unshown?: "too_long" | "unreadable";
}

/** One line of text that can neither open nor close a code block, nor hide or reorder what is around it. */
function plain(text: string, maxChars: number): string {
  const line = text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
    .replaceAll("`", "'")
    .trim();
  const points = Array.from(line);
  return points.length <= maxChars ? line : `${points.slice(0, maxChars).join("")}…`;
}

function sorted(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sorted);
  // `fromEntries` defines every key as its own property, so a `__proto__` argument is shown too.
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
  );
}

function nodes(value: unknown): number {
  if (value === null || typeof value !== "object") return 1;
  return Object.keys(value).reduce((sum, key) => sum + nodes((value as Record<string, unknown>)[key]), 1);
}

function escapeUnit(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) out += `\\u${text.charCodeAt(index).toString(16).padStart(4, "0")}`;
  return out;
}

/**
 * The redacted arguments as sorted, indented JSON. Invisible and direction-changing characters, and backticks that
 * would close the code block, are shown as JSON escapes. `undefined` when the redactor dropped a field: the reader
 * would not know that it is there.
 */
export function cardArguments(args: JsonObject, redactor: SecretRedactor | undefined): string | undefined {
  const shown = redactor?.redact(args) ?? args;
  if (nodes(shown) !== nodes(args)) return undefined;
  return JSON.stringify(sorted(shown), null, 2)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (point) => (point === "\n" ? point : escapeUnit(point)))
    .replace(/`{3,}/g, escapeUnit);
}

/** Pairs each pending decision with its call from the stored suspension. */
export function cardCalls(
  suspension: SuspendedRunEntryData,
  redactor: SecretRedactor | undefined,
  maxArgumentChars: number,
): readonly CardCall[] {
  return (suspension.interruption.pendingDecisions ?? []).map((pending: PendingDecision): CardCall => {
    const redactedReason = redactor?.redact(pending.reason) ?? pending.reason;
    const heldBy = heldByLabel(pending);
    const about = {
      tool: pending.scope?.toolName,
      reason: plain(redactedReason, MAX_ERROR_BYTES),
      ...(heldBy === undefined ? {} : { heldBy: plain(heldBy, MAX_NAME_CHARS) }),
    };
    // A delegated agent's call is stored with its own run, and an elicitation wants a value, not a yes.
    const call = suspension.state.pendingCalls?.find((entry) => entry.approvalId === pending.approvalId)?.call;
    if (pending.kind !== "tool_approval" || pending.attribution !== undefined || call === undefined)
      return { ...about, unshown: "unreadable" };
    const args = cardArguments(call.arguments, redactor);
    if (args === undefined) return { ...about, tool: call.name, unshown: "unreadable" };
    return args.length > maxArgumentChars ? { ...about, tool: call.name, unshown: "too_long" } : { ...about, tool: call.name, args };
  });
}

function named(call: CardCall): string {
  return call.tool === undefined ? "a tool action" : `tool ${plain(call.tool, MAX_NAME_CHARS)}`;
}

/** Whether a decision on this card can only check again or deny. */
export function allHeld(calls: readonly CardCall[]): boolean {
  return calls.length > 0 && calls.every((call) => call.heldBy !== undefined);
}

function heading(calls: readonly CardCall[]): string {
  const [first] = calls;
  if (allHeld(calls) && first !== undefined) {
    const what = calls.length === 1 ? `${named(first)} is held by ${first.heldBy}` : `${calls.length} actions are held`;
    const why = calls.length === 1 && first.reason.length > 0 ? ` ${first.reason}` : "";
    return `Waiting: ${what}. No answer here releases ${calls.length === 1 ? "it" : "them"}.${why}`;
  }
  if (calls.length !== 1 || first === undefined) return `Approval required for ${calls.length} actions. One decision covers all of them.`;
  return first.reason.length === 0 ? `Approval required for ${named(first)}.` : `Approval required for ${named(first)}: ${first.reason}`;
}

/** The card with every argument, or `undefined` when one of them cannot be shown. */
export function fullCard(calls: readonly CardCall[], prefix: string): string | undefined {
  if (calls.length === 0 || calls.some((call) => call.args === undefined)) return undefined;
  const block = (call: CardCall): string => `${FENCE}\n${call.args}\n${FENCE}`;
  const body =
    calls.length === 1
      ? calls.map(block)
      : calls.map(
          (call, index) =>
            `${index + 1}. ${named(call)}${call.heldBy === undefined ? "" : ` (held by ${call.heldBy}; an allow only checks again)`}${call.reason.length === 0 ? "" : `: ${call.reason}`}\n${block(call)}`,
        );
  return `${prefix}${[heading(calls), ...body].join("\n")}`;
}

/** Cards without arguments, the more detailed first; the last one fits everywhere. They get no Allow control. */
export function withheldCards(calls: readonly CardCall[], prefix: string, url: string | undefined): readonly string[] {
  const why = calls.some((call) => call.unshown === "unreadable")
    ? "The details cannot be shown here"
    : "The arguments are too long to show here";
  const names = calls.slice(0, MAX_LISTED_CALLS).map(named).join(", ");
  const listed =
    calls.length === 1 ? "" : `\n${names}${calls.length > MAX_LISTED_CALLS ? ` and ${calls.length - MAX_LISTED_CALLS} more` : ""}`;
  const where = `${why}, so this chat can only deny it. Decide it on the host's other surface`;
  const link = url === undefined || url.length === 0 || url.length > MAX_URL_CHARS ? undefined : plain(url, MAX_URL_CHARS);
  const short = `Approval required. ${where}`;
  return [
    ...(link === undefined ? [] : [`${prefix}${heading(calls)}${listed}\n\n${where}: ${link}`, `${short}: ${link}`]),
    `${prefix}${heading(calls)}${listed}\n\n${where}.`,
    `${short}.`,
  ];
}

/** A card's text as alternating plain and code parts: every odd part is the inside of a code block. */
export function cardParts(text: string): readonly string[] {
  const parts: string[] = [];
  let cursor = 0;
  for (;;) {
    const start = text.indexOf("```\n", cursor);
    if (start < 0) {
      parts.push(text.slice(cursor));
      return parts;
    }
    const end = text.indexOf("\n```", start + 4);
    if (end < 0) {
      parts.push(text.slice(cursor));
      return parts;
    }
    parts.push(text.slice(cursor, start), text.slice(start + 4, end));
    cursor = end + 4;
  }
}

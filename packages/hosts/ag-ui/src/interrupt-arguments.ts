import {
  type Agent,
  type JsonObject,
  type PendingDecision,
  pendingSuspensionOf,
  resolveCeilings,
  runStateBounds,
  type SecretRedactor,
  type Session,
} from "@arnilo/prism";
import { utf8Bytes } from "./json-bounds.js";

/**
 * What an interrupt's `metadata` says about the arguments of its call. `arguments` is the complete, redacted JSON text;
 * a cut-down view is never sent. `argumentsOmitted` says why there is none.
 */
export type InterruptArguments = { readonly arguments: string } | { readonly argumentsOmitted: "too_long" | "unreadable" | "withheld" };

export interface InterruptArgumentsInput {
  readonly agent: Agent;
  readonly session: Session;
  readonly runId: string;
  readonly decisions: readonly PendingDecision[];
  readonly redactor: SecretRedactor | undefined;
  readonly withheld: boolean;
  /** Bytes all argument texts may take together, as JSON strings. */
  readonly maxBytes: number;
}

/** One entry per decision, read from the session's stored suspension: the event itself carries no arguments. */
export async function interruptArguments(input: InterruptArgumentsInput): Promise<readonly InterruptArguments[]> {
  const { agent, session, decisions } = input;
  if (input.withheld) return decisions.map(() => ({ argumentsOmitted: "withheld" }));
  const shown = new Map<string, InterruptArguments>();
  const ceilings = resolveCeilings(agent.config?.ceilings);
  try {
    const suspension = pendingSuspensionOf(await session.entries(), runStateBounds(ceilings));
    if (suspension?.runId === input.runId) {
      const redactor = input.redactor ?? agent.config?.redactor;
      let left = input.maxBytes;
      for (const pending of suspension.interruption.pendingDecisions ?? []) {
        // A delegated agent's call is stored with its own run, and an elicitation wants a value, not a yes.
        const own = pending.kind === "tool_approval" && pending.attribution === undefined;
        const call = own ? suspension.state.pendingCalls?.find((entry) => entry.approvalId === pending.approvalId)?.call : undefined;
        const text = call === undefined ? undefined : argumentText(call.arguments, redactor);
        if (text === undefined) continue;
        const bytes = utf8Bytes(JSON.stringify(text));
        if (text.length > ceilings.askPreviewChars || bytes > left) shown.set(pending.approvalId, { argumentsOmitted: "too_long" });
        else {
          shown.set(pending.approvalId, { arguments: text });
          left -= bytes;
        }
      }
    }
  } catch {
    // The run is already suspended: without its stored calls the interrupt goes out with no arguments.
    shown.clear();
  }
  return decisions.map((decision) => shown.get(decision.approvalId) ?? { argumentsOmitted: "unreadable" });
}

/**
 * Redacted arguments as sorted, indented JSON. Invisible and direction-changing characters are written as escapes.
 * `undefined` when the redactor dropped a field: the reader would not know that it is there.
 */
export function argumentText(args: JsonObject, redactor: SecretRedactor | undefined): string | undefined {
  const shown = redactor?.redact(args) ?? args;
  if (nodes(shown) !== nodes(args)) return undefined;
  return JSON.stringify(sorted(shown), null, 2).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (point) =>
    point === "\n" ? point : escapeUnits(point),
  );
}

function nodes(value: unknown): number {
  if (value === null || typeof value !== "object") return 1;
  return Object.values(value).reduce<number>((sum, item) => sum + nodes(item), 1);
}

function sorted(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sorted);
  // `fromEntries` defines every key as its own property, so a `__proto__` argument is shown too.
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => [key, sorted(item)]),
  );
}

function escapeUnits(text: string): string {
  return Array.from({ length: text.length }, (_, index) => `\\u${text.charCodeAt(index).toString(16).padStart(4, "0")}`).join("");
}

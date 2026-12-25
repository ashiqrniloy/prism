import type { PolicyEvaluateRequest } from "./types.js";

/**
 * The call facts an external or embedded policy engine may be given on top of the redacted actor refs.
 * Each is off unless the host turns it on (plan 271 Task 3). Shared by the evaluators in this folder so
 * one option means the same thing in each.
 */
export interface PolicyInputOptions {
  /** Add the tool call's declared effects (`request.context.effects`). */
  readonly effects?: boolean;
  /**
   * JSON Pointers (RFC 6901) into the tool call's arguments (`request.context.args`). Only the listed
   * values are read, keyed by the pointer as written; one that does not resolve is left out.
   */
  readonly arguments?: readonly string[];
  /** Add the verified identity's groups (`request.identity.groups`), `[]` when it has none. */
  readonly groups?: boolean;
}

/** What `createPolicyInputReader` reads from one request. A key is absent when it is off or does not apply. */
export interface PolicyInputFacts {
  readonly effects?: readonly string[];
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly groups?: readonly string[];
}

/** Why `pointer` cannot name an argument, or `undefined` when it can. The empty pointer (all arguments) is refused. */
export function pointerProblem(pointer: string): string | undefined {
  if (!pointer.startsWith("/")) return 'must be a JSON Pointer that starts with "/"';
  if (/~(?![01])/.test(pointer)) return 'must escape "~" as "~0" and "/" as "~1"';
  return undefined;
}

/** The unescaped tokens of a valid pointer (`pointerProblem` returned `undefined`). */
export function parsePointer(pointer: string): readonly string[] {
  return pointer
    .slice(1)
    .split("/")
    .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

const ARRAY_INDEX = /^(0|[1-9][0-9]*)$/;

/** The value at `tokens` in JSON `root`, or `undefined` when it does not resolve. Own properties and array items only. */
export function readPointer(root: unknown, tokens: readonly string[]): unknown {
  let value = root;
  for (const token of tokens) {
    if (typeof value !== "object" || value === null) return undefined;
    // `length` is an own property of an array, but not a JSON member of it.
    if (Array.isArray(value) && !ARRAY_INDEX.test(token)) return undefined;
    if (!Object.hasOwn(value, token)) return undefined;
    value = (value as Record<string, unknown>)[token];
  }
  return value;
}

/** Compiles `options` once; the returned reader costs one pointer read per listed argument. */
export function createPolicyInputReader(options: PolicyInputOptions): (request: PolicyEvaluateRequest) => PolicyInputFacts {
  const pointers = options.arguments?.map((pointer) => ({ pointer, tokens: parsePointer(pointer) }));
  return (request) => {
    const { effects, args } = (request.context ?? {}) as { readonly effects?: unknown; readonly args?: unknown };
    return {
      ...(options.effects && Array.isArray(effects) ? { effects: [...effects] as string[] } : {}),
      // A run or model request has no arguments, so it gets no `arguments` key.
      ...(pointers && typeof args === "object" && args !== null
        ? {
            arguments: Object.fromEntries(
              pointers
                .map(({ pointer, tokens }) => [pointer, readPointer(args, tokens)] as const)
                .filter(([, value]) => value !== undefined),
            ),
          }
        : {}),
      ...(options.groups ? { groups: [...(request.identity.groups ?? [])] } : {}),
    };
  };
}

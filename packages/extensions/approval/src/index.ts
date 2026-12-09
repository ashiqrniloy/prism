/**
 * `@arnilo/prism-extensions/approval` — `deny` | `ask` | `edits` | `auto` over tool effects and roots.
 *
 * One `tool.call` handler, id `@arnilo/prism-extensions/approval:tool.call`. Hard denies from a tool
 * package win in every mode, because any deny wins. A missing `coding.targets` service, or
 * a call it does not report, counts as outside roots.
 *
 * ```ts
 * import approval from "@arnilo/prism-extensions/approval";
 * import toolsCoding from "@arnilo/prism-tools/coding";
 *
 * packages: [toolsCoding({ root }), approval({ mode: "edits" })];
 * ```
 */

import { isAbsolute, relative, resolve } from "node:path";
import {
  definePackage,
  type HookContext,
  type HostUi,
  type JsonValue,
  type PackageAPI,
  type PackageInstance,
  type ToolCallDecision,
  type ToolCallHookPayload,
} from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };

import { type ApprovalConfig, type ApprovalMode, type ApprovalRule, approvalConfigSchema } from "./config.js";
import { commandCovers, decideApproval, grantKey, hasShellOperator } from "./decide.js";

export type { ApprovalConfig, ApprovalMode, ApprovalRule } from "./config.js";
export { approvalConfigSchema } from "./config.js";
export { commandPrefix, decideApproval, grantKey } from "./decide.js";

const PACKAGE = "@arnilo/prism-extensions/approval";

type CodingTargetsService = (
  name: string,
  args: { readonly [key: string]: unknown },
  context?: { readonly sessionId?: string },
) => { readonly paths: readonly string[]; readonly roots: readonly string[] } | undefined;

export interface ApprovalControls {
  getMode(): ApprovalMode;
  setMode(mode: ApprovalMode): void;
  listRules(): readonly ApprovalRule[];
  addRule(rule: ApprovalRule): void;
  removeRule(index: number): ApprovalRule | undefined;
}

interface LiveGate {
  mode: ApprovalMode;
  rules: ApprovalRule[];
  /** Session id → grant keys. The lookup. The store is written only when an always grant is stored. */
  grants: Map<string, Set<string>>;
}

const gates = new WeakMap<PackageInstance, LiveGate>();

function liveFrom(config: ApprovalConfig | undefined): LiveGate {
  const rules = [...(config?.rules ?? [])];
  return { mode: config?.mode ?? "ask", rules, grants: new Map() };
}

function controlsFor(gate: LiveGate): ApprovalControls {
  return {
    getMode: () => gate.mode,
    setMode: (mode) => {
      gate.mode = mode;
    },
    listRules: () => gate.rules,
    addRule: (rule) => {
      gate.rules.push(rule);
    },
    removeRule: (index) => {
      const removed = gate.rules[index];
      if (!removed) return undefined;
      gate.rules.splice(index, 1);
      return removed;
    },
  };
}

function pathInside(path: string, roots: readonly string[]): boolean {
  const target = resolve(path);
  return roots.some((root) => {
    const rel = relative(resolve(root), target);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

function commandOf(payload: Pick<ToolCallHookPayload, "args">): string | undefined {
  return typeof payload.args.command === "string" ? payload.args.command : undefined;
}

/**
 * A tool-level rule or grant covers every call of the tool. A command rule or grant covers a call
 * only through `commandCovers`: token-wise prefix, and never a command with a shell operator.
 */
function matched(gate: LiveGate, sessionId: string | undefined, payload: ToolCallHookPayload): boolean {
  const command = commandOf(payload);
  const covers = (prefix: string) => command !== undefined && commandCovers(prefix, command);
  for (const rule of gate.rules) {
    if (rule.tool !== payload.name) continue;
    if (!rule.commandPrefix || covers(rule.commandPrefix)) return true;
  }
  const grants = sessionId ? gate.grants.get(sessionId) : undefined;
  if (!grants) return false;
  if (grants.has(payload.name)) return true;
  const toolPrefix = `${payload.name}\u0000`;
  for (const key of grants) {
    if (key.startsWith(toolPrefix) && covers(key.slice(toolPrefix.length))) return true;
  }
  return false;
}

/** Default `promptMaxChars`: the longest detail a confirm prompt shows. */
const DEFAULT_PROMPT_MAX_CHARS = 32_768;

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = sortedKeys((value as Record<string, unknown>)[key]);
  }
  return out;
}

/**
 * The whole call as the user reviews it: a string `command` verbatim first, then every other
 * argument as indented JSON with sorted keys. Never cut: past `max` characters it reports the length
 * instead (`tooLong`), so nothing is approved from a partial view.
 */
function renderApprovalDetail(
  payload: Pick<ToolCallHookPayload, "name" | "args">,
  max: number,
): { readonly detail: string; readonly chars: number } | { readonly tooLong: true; readonly chars: number } {
  const { command, ...rest } = payload.args;
  const others = typeof command === "string" ? rest : payload.args;
  const parts = [payload.name];
  if (typeof command === "string") parts.push(command);
  if (Object.keys(others).length > 0) {
    // Throws on arguments it cannot render; the caller denies (fail closed).
    parts.push(JSON.stringify(sortedKeys(others), null, 2));
  }
  const detail = parts.join("\n\n");
  return detail.length > max ? { tooLong: true, chars: detail.length } : { detail, chars: detail.length };
}

function askReason(payload: ToolCallHookPayload, chars: number): string {
  return `${payload.name} needs approval (arguments ${chars} characters)`;
}

function withTimeout<T>(request: Promise<T>, timeoutMs: number | undefined): Promise<T | { status: "dismissed" }> {
  if (!timeoutMs) return request;
  return new Promise((resolvePromise) => {
    const timer = setTimeout(() => resolvePromise({ status: "dismissed" }), timeoutMs);
    request.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      () => {
        clearTimeout(timer);
        resolvePromise({ status: "dismissed" });
      },
    );
  });
}

async function prompt(
  ui: HostUi,
  payload: ToolCallHookPayload,
  detail: string,
  timeoutMs: number | undefined,
): Promise<"once" | "always" | ToolCallDecision> {
  const confirm = await withTimeout(ui.request({ kind: "confirm", title: `Approve ${payload.name}?`, detail }), timeoutMs);
  if (confirm.status === "unavailable") return { ask: askReason(payload, detail.length) };
  if (confirm.status !== "answered" || confirm.value !== true) {
    return { deny: `${payload.name} denied: approval dismissed` };
  }
  // A grant never covers a chained command, so "always" is not offered for one: allow once.
  const command = commandOf(payload);
  if (command !== undefined && hasShellOperator(command)) return "once";
  const selected = await withTimeout(
    ui.request({
      kind: "select",
      title: `Remember approval for ${payload.name}?`,
      options: [
        { value: "once", label: "Once" },
        { value: "always", label: "Always for this session" },
      ],
    }),
    timeoutMs,
  );
  if (selected.status === "unavailable") return { ask: askReason(payload, detail.length) };
  if (selected.status !== "answered") return { deny: `${payload.name} denied: approval dismissed` };
  if (selected.value === "always") return "always";
  if (selected.value === "once") return "once";
  return { deny: `${payload.name} denied: approval dismissed` };
}

function install(prism: PackageAPI<ApprovalConfig>, gate: LiveGate): void {
  const grants = prism.state.session<JsonValue>("grants", []);
  const extraRoots = prism.config.roots ?? [];
  const timeoutMs = prism.config.timeoutMs;
  const promptMaxChars = prism.config.promptMaxChars ?? DEFAULT_PROMPT_MAX_CHARS;
  prism.hooks.on("tool.call", async (payload, context: HookContext) => {
    const service = prism.services.consume<CodingTargetsService>("coding.targets");
    // A session bound to a worktree reports it as its root, so "inside roots" follows the session.
    const reported = service?.(payload.name, payload.args, { sessionId: payload.sessionId });
    const roots = [...(reported?.roots ?? []), ...extraRoots];
    const inside = reported !== undefined && (reported.paths.length === 0 || reported.paths.every((path) => pathInside(path, roots)));
    const sessionId = context.session?.id;
    const cell = decideApproval({
      mode: gate.mode,
      effects: payload.effects,
      inside,
      granted: matched(gate, sessionId, payload),
    });
    if (cell === "allow") return "allow";
    if (cell === "deny") return { deny: `${payload.name} denied: approval mode is deny` };
    let outcome: "once" | "always" | ToolCallDecision;
    try {
      const rendered = renderApprovalDetail(payload, promptMaxChars);
      const ui = prism.host.ui;
      // No UI: the kernel's suspension carries the full call for the host to review.
      if (!ui) return { ask: askReason(payload, rendered.chars) };
      if ("tooLong" in rendered) {
        return {
          deny: `${payload.name} denied: arguments too long to review in a prompt (${rendered.chars} characters; promptMaxChars ${promptMaxChars})`,
        };
      }
      outcome = await prompt(ui, payload, rendered.detail, timeoutMs);
    } catch {
      return { deny: `${payload.name} denied: approval prompt failed` };
    }
    if (outcome === "once") return "allow";
    if (outcome !== "always") return outcome;
    if (sessionId) {
      const key = grantKey(payload.name, commandOf(payload));
      const set = gate.grants.get(sessionId) ?? new Set<string>();
      set.add(key);
      gate.grants.set(sessionId, set);
    }
    if (context.session && sessionId) {
      await grants.set(context.session, [...(gate.grants.get(sessionId) ?? [])]).catch(() => undefined);
    }
    return "allow";
  });
}

/**
 * Provide the `tool-policy` marker, so a tool package's unsandboxed default gate (for example the
 * coding package's `shell` ask) leaves the decision to this package. `governance` provides the same
 * marker; when both are loaded the first one set up holds it and the other skips, instead of a
 * `service_conflict`.
 */
function provideToolPolicy(prism: PackageAPI<ApprovalConfig>): void {
  if (prism.services.consume("tool-policy") === undefined) prism.services.provide("tool-policy", Object.freeze({ package: PACKAGE }));
}

function createDefinition(gate: LiveGate) {
  return definePackage<ApprovalConfig>({
    name: PACKAGE,
    version: manifest.version,
    description: "Approval modes over tool effects and roots.",
    requires: { api: 2 },
    capabilities: ["host-ui", "session-state"],
    config: approvalConfigSchema,
    setup(prism) {
      if (prism.config.mode) gate.mode = prism.config.mode;
      if (prism.config.rules && gate.rules.length === 0) gate.rules.push(...prism.config.rules);
      install(prism, gate);
      provideToolPolicy(prism);
    },
  });
}

const defaultGate = liveFrom(undefined);
const definition = createDefinition(defaultGate);

/** Bare definition: schema defaults, one shared gate. `approval({ mode })` is an instance of it. */
export default definition;

/**
 * An instance whose gate the caller can change after load (`approvalControls`).
 * A fresh definition so two agents do not share a mode.
 */
export function approvalPackage(config?: ApprovalConfig): PackageInstance {
  const gate = liveFrom(config);
  const instance = createDefinition(gate)(config);
  gates.set(instance, gate);
  return instance;
}

export function approvalControls(instance: PackageInstance): ApprovalControls | undefined {
  const gate = gates.get(instance);
  return gate ? controlsFor(gate) : undefined;
}

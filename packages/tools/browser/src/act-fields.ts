/**
 * `browser_act` argument fields: one table says which fields each action takes. It drives the
 * flat wire schema, the per-action lines of the tool description, and `validateActRequest`,
 * which runs before a request is queued.
 *
 * The wire schema stays one flat object with an `action` enum: OpenAI Structured Outputs and
 * strict function parameters refuse a root `anyOf`/`oneOf` ("Root objects must not be `anyOf`
 * and must be an object", developers.openai.com/api/docs/guides/structured-outputs), and the
 * shipped `openai-codex` provider sends tools to that API.
 */
import type { JsonObject } from "@arnilo/prism";
import { BrowserError } from "./errors.js";
import type { BrowserActionName, BrowserActRequest } from "./types.js";

type FieldName = Exclude<keyof BrowserActRequest, "action">;

type FieldKind =
  | { readonly kind: "string" }
  | { readonly kind: "number" }
  | { readonly kind: "boolean" }
  | { readonly kind: "strings" }
  | { readonly kind: "enum"; readonly values: readonly string[] }
  | { readonly kind: "target" }
  | { readonly kind: "clip" };

interface FieldSpec {
  readonly type: FieldKind;
  readonly description?: string;
}

const STRING = { kind: "string" } as const;
const NUMBER = { kind: "number" } as const;
const BOOLEAN = { kind: "boolean" } as const;
const STRINGS = { kind: "strings" } as const;

/** Every `browser_act` field and its type. */
const FIELDS: Readonly<Record<FieldName, FieldSpec>> = {
  target: { type: { kind: "target" }, description: "ref | role(+name) | label | testId | text | css | xpath target" },
  snapshotId: { type: STRING, description: "Required for a { ref } target: the id of the latest browser_snapshot" },
  pageId: { type: STRING },
  url: { type: STRING },
  text: { type: STRING },
  values: { type: STRINGS },
  paths: { type: STRINGS, description: "Absolute upload paths under approved roots" },
  downloadId: { type: STRING },
  fullPage: { type: BOOLEAN },
  clip: { type: { kind: "clip" } },
  direction: { type: { kind: "enum", values: ["up", "down"] } },
  amount: { type: NUMBER },
  timeoutMs: { type: NUMBER },
  dialogResponse: { type: { kind: "enum", values: ["accept", "dismiss"] } },
  promptText: { type: STRING },
  patterns: { type: STRINGS, description: "URL patterns to block (block_urls)" },
  offline: { type: BOOLEAN, description: "throttle: go offline" },
  latencyMs: { type: NUMBER, description: "throttle: latency in ms (0..120000)" },
  downloadKbps: { type: NUMBER, description: "throttle: download throughput kbps (0..1000000)" },
  uploadKbps: { type: NUMBER, description: "throttle: upload throughput kbps (0..1000000)" },
  reset: { type: BOOLEAN, description: "throttle/emulate: reset to defaults" },
  width: { type: NUMBER, description: "emulate: viewport width px" },
  height: { type: NUMBER, description: "emulate: viewport height px" },
  mobile: { type: BOOLEAN, description: "emulate: mobile viewport" },
  deviceScaleFactor: { type: NUMBER, description: "emulate: device scale factor (0.01..10)" },
  userAgent: { type: STRING, description: "emulate: user-agent override (only when explicitly supplied)" },
};

interface ActionFields {
  readonly required: readonly FieldName[];
  readonly optional: readonly FieldName[];
}

const LOCATOR: ActionFields = { required: ["target"], optional: ["snapshotId", "pageId"] };
const LOCATOR_TEXT: ActionFields = { required: ["target", "text"], optional: ["snapshotId", "pageId"] };

/** Per action: the fields it requires and the fields it may take. Any other field is refused. */
export const ACTION_FIELDS: Readonly<Record<BrowserActionName, ActionFields>> = {
  navigate: { required: ["url"], optional: ["pageId"] },
  click: LOCATOR,
  type: LOCATOR_TEXT,
  fill: LOCATOR_TEXT,
  select: { required: ["target", "values"], optional: ["snapshotId", "pageId"] },
  check: LOCATOR,
  uncheck: LOCATOR,
  scroll: { required: [], optional: ["target", "snapshotId", "pageId", "direction", "amount"] },
  wait: { required: [], optional: ["url", "text", "timeoutMs", "pageId"] },
  dialog: { required: [], optional: ["dialogResponse", "promptText", "pageId"] },
  select_page: { required: ["pageId"], optional: [] },
  upload: { required: ["target", "paths"], optional: ["snapshotId", "pageId"] },
  screenshot: { required: [], optional: ["fullPage", "clip", "pageId"] },
  download_release: { required: [], optional: ["downloadId", "pageId"] },
  block_urls: { required: ["patterns"], optional: ["pageId"] },
  unblock_urls: { required: [], optional: ["pageId"] },
  throttle: { required: [], optional: ["offline", "latencyMs", "downloadKbps", "uploadKbps", "reset", "pageId"] },
  emulate: { required: [], optional: ["width", "height", "mobile", "deviceScaleFactor", "userAgent", "reset", "pageId"] },
};

export const ACTION_NAMES = Object.keys(ACTION_FIELDS) as BrowserActionName[];

const CDP_ACTIONS: ReadonlySet<BrowserActionName> = new Set(["block_urls", "unblock_urls", "throttle", "emulate"]);

function fieldSchema(spec: FieldSpec): JsonObject {
  const described: JsonObject = spec.description !== undefined ? { description: spec.description } : {};
  const t = spec.type;
  switch (t.kind) {
    case "string":
    case "number":
    case "boolean":
      return { type: t.kind, ...described };
    case "strings":
      return { type: "array", items: { type: "string" }, ...described };
    case "enum":
      return { type: "string", enum: [...t.values], ...described };
    case "target":
      return { type: "object", additionalProperties: true, ...described };
    case "clip":
      return {
        type: "object",
        properties: { x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" } },
        required: ["x", "y", "width", "height"],
        additionalProperties: false,
        ...described,
      };
  }
}

/** The flat wire schema: `action` plus every field the table names. */
export function actParametersSchema(): JsonObject {
  const properties: Record<string, JsonObject> = { action: { type: "string", enum: [...ACTION_NAMES] } };
  for (const [name, spec] of Object.entries(FIELDS)) properties[name] = fieldSchema(spec);
  return { type: "object", properties, required: ["action"], additionalProperties: false };
}

/** One description line per action: `navigate: url; optional pageId`. CDP actions are marked. */
export function actionFieldLines(): string[] {
  return ACTION_NAMES.map((name) => {
    const { required, optional } = ACTION_FIELDS[name];
    const parts: string[] = [];
    if (required.length > 0) parts.push(required.join(", "));
    if (optional.length > 0) parts.push(`optional ${optional.join(", ")}`);
    return `- ${name}${CDP_ACTIONS.has(name) ? " (CDP, Chromium)" : ""}: ${parts.length > 0 ? parts.join("; ") : "no fields"}`;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matches(type: FieldKind, value: unknown): boolean {
  switch (type.kind) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "strings":
      return Array.isArray(value) && value.every((item) => typeof item === "string");
    case "enum":
      return typeof value === "string" && type.values.includes(value);
    case "target":
      return isRecord(value);
    case "clip":
      return (
        isRecord(value) &&
        Object.keys(value).every((key) => key === "x" || key === "y" || key === "width" || key === "height") &&
        ["x", "y", "width", "height"].every((key) => typeof value[key] === "number" && Number.isFinite(value[key]))
      );
  }
}

function inputError(message: string): BrowserError {
  return new BrowserError("ERR_PRISM_BROWSER_INPUT", `browser_act ${message}`);
}

/**
 * Checks raw `browser_act` arguments against the action's row of `ACTION_FIELDS` and returns the
 * request. A missing required field, a field the action does not take, or a wrongly typed field
 * is refused with an error naming the action and the field.
 */
export function validateActRequest(args: JsonObject): BrowserActRequest {
  const action = args.action;
  if (typeof action !== "string" || !Object.hasOwn(ACTION_FIELDS, action)) {
    throw inputError("requires a supported action");
  }
  const name = action as BrowserActionName;
  const { required, optional } = ACTION_FIELDS[name];
  const request: Record<string, unknown> = { action: name };
  for (const [key, value] of Object.entries(args)) {
    if (key === "action" || value === undefined) continue;
    const field = key as FieldName;
    if (!required.includes(field) && !optional.includes(field)) {
      throw inputError(`${name} does not take field ${JSON.stringify(key)}`);
    }
    if (!matches(FIELDS[field].type, value)) {
      throw inputError(`${name} field ${key} has the wrong type`);
    }
    request[field] = value;
  }
  for (const field of required) {
    if (request[field] === undefined) throw inputError(`${name} requires field ${field}`);
  }
  return request as unknown as BrowserActRequest;
}

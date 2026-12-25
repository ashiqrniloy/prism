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
import { isRecord } from "@arnilo/prism/util";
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
  secret: { type: STRING },
  values: { type: STRINGS },
  paths: { type: STRINGS, description: "Absolute upload paths under approved roots" },
  downloadId: { type: STRING },
  key: {
    type: STRING,
    description:
      "press: one key by its Playwright name (Enter, Tab, Escape, ArrowDown, a) or a chord (Shift+Tab, Control+A); without a target it goes to the focused element. Enter in a field submits a form that has no button. No copy, cut or paste",
  },
  fullPage: { type: BOOLEAN },
  clip: { type: { kind: "clip" } },
  format: { type: { kind: "enum", values: ["png", "jpeg"] }, description: "screenshot: image format; jpeg is smaller" },
  quality: { type: NUMBER, description: "screenshot: JPEG quality (1..100)" },
  maxWidth: { type: NUMBER, description: "screenshot: the most pixels the image is wide" },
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
  /** Exactly one of these is required. */
  readonly oneOf?: readonly FieldName[];
}

const LOCATOR: ActionFields = { required: ["target"], optional: ["snapshotId", "pageId"] };
const LOCATOR_TEXT: ActionFields = { required: ["target", "text"], optional: ["snapshotId", "pageId"] };
/** `fill` once the host has a vault. Without one the model is not told that secrets exist. */
const FILL_WITH_SECRET: ActionFields = { ...LOCATOR, oneOf: ["text", "secret"] };

/** Per action: the fields it requires and the fields it may take. Any other field is refused. */
export const ACTION_FIELDS: Readonly<Record<BrowserActionName, ActionFields>> = {
  navigate: { required: ["url"], optional: ["pageId"] },
  back: { required: [], optional: ["pageId"] },
  forward: { required: [], optional: ["pageId"] },
  click: LOCATOR,
  type: LOCATOR_TEXT,
  fill: LOCATOR_TEXT,
  select: { required: ["target", "values"], optional: ["snapshotId", "pageId"] },
  check: LOCATOR,
  uncheck: LOCATOR,
  press: { required: ["key"], optional: ["target", "snapshotId", "pageId"] },
  hover: LOCATOR,
  scroll: { required: [], optional: ["target", "snapshotId", "pageId", "direction", "amount"] },
  wait: { required: [], optional: ["url", "text", "timeoutMs", "pageId"] },
  dialog: { required: [], optional: ["dialogResponse", "promptText", "pageId"] },
  select_page: { required: ["pageId"], optional: [] },
  close_page: { required: [], optional: ["pageId"] },
  upload: { required: ["target", "paths"], optional: ["snapshotId", "pageId"] },
  screenshot: { required: [], optional: ["fullPage", "clip", "format", "quality", "maxWidth", "pageId"] },
  download_release: { required: [], optional: ["downloadId", "pageId"] },
  block_urls: { required: ["patterns"], optional: ["pageId"] },
  unblock_urls: { required: [], optional: ["pageId"] },
  throttle: { required: [], optional: ["offline", "latencyMs", "downloadKbps", "uploadKbps", "reset", "pageId"] },
  emulate: { required: [], optional: ["width", "height", "mobile", "deviceScaleFactor", "userAgent", "reset", "pageId"] },
};

function fieldsOf(action: BrowserActionName, secretNames: readonly string[]): ActionFields {
  return action === "fill" && secretNames.length > 0 ? FILL_WITH_SECRET : ACTION_FIELDS[action];
}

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

/** The flat wire schema: `action` plus every field the table names. `secret` is in it only when there are names to give. */
export function actParametersSchema(secretNames: readonly string[] = []): JsonObject {
  const properties: Record<string, JsonObject> = { action: { type: "string", enum: [...ACTION_NAMES] } };
  for (const [name, spec] of Object.entries(FIELDS)) if (name !== "secret") properties[name] = fieldSchema(spec);
  if (secretNames.length > 0) {
    properties.secret = {
      type: "string",
      enum: [...secretNames],
      description: "fill: a host secret by name instead of text; it works only on the site it belongs to, and its value is never shown",
    };
  }
  return { type: "object", properties, required: ["action"], additionalProperties: false };
}

/** One description line per action: `navigate: url; optional pageId`. CDP actions are marked. */
export function actionFieldLines(secretNames: readonly string[] = []): string[] {
  return ACTION_NAMES.map((name) => {
    const { required, optional, oneOf } = fieldsOf(name, secretNames);
    const parts: string[] = [];
    const needed = oneOf === undefined ? required : [...required, oneOf.join(" or ")];
    if (needed.length > 0) parts.push(needed.join(", "));
    if (optional.length > 0) parts.push(`optional ${optional.join(", ")}`);
    return `- ${name}${CDP_ACTIONS.has(name) ? " (CDP, Chromium)" : ""}: ${parts.length > 0 ? parts.join("; ") : "no fields"}`;
  });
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
export function validateActRequest(args: JsonObject, secretNames: readonly string[] = []): BrowserActRequest {
  const action = args.action;
  if (typeof action !== "string" || !Object.hasOwn(ACTION_FIELDS, action)) {
    throw inputError("requires a supported action");
  }
  const name = action as BrowserActionName;
  const { required, optional, oneOf = [] } = fieldsOf(name, secretNames);
  const request: Record<string, unknown> = { action: name };
  for (const [key, value] of Object.entries(args)) {
    if (key === "action" || value === undefined) continue;
    const field = key as FieldName;
    if (![...required, ...optional, ...oneOf].includes(field)) {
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
  if (oneOf.length > 0 && oneOf.filter((field) => request[field] !== undefined).length !== 1) {
    throw inputError(`${name} requires exactly one of the fields ${oneOf.join(" and ")}`);
  }
  return request as unknown as BrowserActRequest;
}

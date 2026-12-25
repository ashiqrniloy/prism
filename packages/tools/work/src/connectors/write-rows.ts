import type { JsonObject, JsonValue } from "@arnilo/prism";
import { MAX_ATTENDEES } from "./addresses.js";
import { optString, reqString } from "./args.js";
import { WorkToolError } from "./errors.js";
import { assertDraftOwner, fileDraftPayload, readField, sourceCount } from "./tool-helpers.js";
import { splitTarget } from "./write-target.js";
import { type WriteToolBuildInput, type WriteToolSpec } from "./write-tool.js";

// Row parts shared by the Microsoft 365 and Google Workspace write tools.

/** An ask target: the first of `fields` the payload has, else `fallback`. */
export function targetField(fields: readonly string[], fallback?: string): (payload: JsonObject) => string | undefined {
  return (payload) => {
    for (const field of fields) {
      const value = optString(payload, field);
      if (value !== undefined) return value;
    }
    return fallback;
  };
}

/** An upload payload: one contained source, read and hashed, with `required` present; or a draft's own source. */
export function uploadPayload(required: string): WriteToolSpec["build"] {
  return ({ args, options, adapter, context, persist }) => {
    if (sourceCount(args) === 0) {
      if (typeof args.draftId !== "string") throw new WorkToolError("ERR_PRISM_WORK_INPUT", "file upload requires a source");
      return args;
    }
    reqString(args, required);
    return fileDraftPayload(options, adapter.provider, args, context, persist);
  };
}

/** The `attendees` argument of the event tools. */
export const ATTENDEES: JsonObject = {
  type: "array",
  maxItems: MAX_ATTENDEES,
  items: {
    type: "object",
    properties: { email: { type: "string" }, optional: { type: "boolean" } },
    required: ["email"],
    additionalProperties: false,
  },
};

interface TargetPayloadSpec {
  readonly op: string;
  /** The argument that names the message or event. */
  readonly id: string;
  /** The other arguments that locate it. */
  readonly locate?: readonly string[];
  /** The arguments that are content; any other argument is dropped. */
  readonly fields: readonly string[];
  readonly required?: readonly string[];
}

/**
 * The payload of a write on a message or event the provider holds. A new draft reads it once and stores
 * what it needs (the reply's recipients, the event's guests); the model cannot set those. A resumed draft
 * keeps what it stored and may change only its content.
 */
export function targetPayload(spec: TargetPayloadSpec): WriteToolSpec["build"] {
  const { op, id, locate = [], fields, required = [] } = spec;
  return async ({ args, adapter, context }) => {
    const content = readFields(args, fields);
    if (optString(args, "draftId")) return resumedPayload(args, adapter, [id, ...locate], content);
    for (const field of required) reqString(args, field);
    const where = { [id]: reqString(args, id), ...readFields(args, locate) };
    if (!adapter.readTarget) throw new WorkToolError("ERR_PRISM_WORK_CAPABILITY", `The adapter cannot read what ${op} acts on`);
    const target = await adapter.readTarget(op as never, where, context.signal, context);
    return { ...content, ...where, ...splitTarget(target).stored };
  };
}

/** The payload of an event change: at least one field, and a guest list only when it names someone. */
export function eventUpdatePayload(spec: TargetPayloadSpec): WriteToolSpec["build"] {
  const build = targetPayload(spec);
  return (input) => {
    if (Array.isArray(input.args.attendees) && input.args.attendees.length === 0) {
      throw new WorkToolError("ERR_PRISM_WORK_INPUT", "attendees must name at least one guest; leave it out to keep the guest list");
    }
    if (!optString(input.args, "draftId") && Object.keys(readFields(input.args, spec.fields)).length === 0) {
      throw new WorkToolError("ERR_PRISM_WORK_INPUT", `change at least one of ${spec.fields.join(", ")}`);
    }
    return build(input);
  };
}

async function resumedPayload(
  args: JsonObject,
  adapter: WriteToolBuildInput["adapter"],
  fixed: readonly string[],
  content: JsonObject,
): Promise<JsonObject> {
  const draftId = reqString(args, "draftId");
  const draft = await adapter.getDraft(draftId);
  if (draft) {
    assertDraftOwner(adapter, draft);
    for (const field of fixed) {
      const value = optString(args, field);
      if (value !== undefined && value !== draft.payload[field]) {
        throw new WorkToolError("ERR_PRISM_WORK_INPUT", `${field} cannot change on a draft; start again without draftId`);
      }
    }
  }
  return { ...content, draftId, ...(typeof args.revision === "number" ? { revision: args.revision } : {}) };
}

function readFields(args: JsonObject, fields: readonly string[]): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const field of fields) {
    const value = readField(args, field);
    if (value !== undefined) out[field] = value;
  }
  return out;
}

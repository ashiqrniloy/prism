import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { JsonObject } from "@arnilo/prism";
import { type ApprovalRequirement, normalizeRequirements } from "./approvals.js";
import { PolicyError } from "./errors.js";
import { createPolicyEvaluator } from "./evaluator.js";
import { createPolicyInputReader, type PolicyInputOptions, pointerProblem } from "./input.js";
import type { PolicyEvaluateRequest, PolicyEvaluateResult, PolicyEvaluator } from "./types.js";

/**
 * Cedar policies evaluated in process (plan 271 Task 4), beside the OPA adapter.
 *
 * Fails closed in both phases. Anything wrong with the policies, schema, or entities rejects
 * `createCedarPolicyEvaluator` with `ERR_PRISM_CEDAR_POLICY`. A request Cedar cannot evaluate, or one
 * for which ANY policy errored, is a deny with `ERR_PRISM_CEDAR_EVALUATION`: Cedar itself skips an
 * errored policy, so an errored `forbid` beside a satisfied `permit` would otherwise allow.
 *
 * `@cedar-policy/cedar-wasm` is an optional peer, imported only when an evaluator is created. Its types
 * stay out of the exported signatures, because this package ships TypeScript source.
 */

type CedarModule = typeof import("@cedar-policy/cedar-wasm/nodejs");
type AuthorizationCall = Parameters<CedarModule["statefulIsAuthorized"]>[0];
type CedarSchema = Parameters<CedarModule["checkParseSchema"]>[0];
type CedarEntities = Parameters<CedarModule["checkParseEntities"]>[0]["entities"];
type CedarValue = AuthorizationCall["context"][string];

/** Longest policy, schema, or entity text, read from a file or given inline. */
const MAX_CEDAR_TEXT_BYTES = 1024 * 1024;
/** Deepest argument value handed to Cedar, whose parser throws on deep nesting. */
const MAX_CEDAR_ARGUMENT_DEPTH = 32;
/** Policy ids named in one reason and its evidence refs, so both stay inside the ledger's bounds. */
const MAX_CEDAR_NAMED_POLICIES = 6;

const POLICY_ID = /^[A-Za-z0-9_.:/-]{1,128}$/;
const CEDAR_TYPE = /^[A-Z][A-Za-z0-9_]*$/;
const PRINCIPAL_TYPE = "Prism::Principal";
const PRINCIPAL_ATTRIBUTES: ReadonlySet<string> = new Set(["tenantId", "scopes", "groups"]);
/** Object keys Cedar reads as an entity, an extension value, or an expression instead of data. */
const CEDAR_ESCAPES: ReadonlySet<string> = new Set(["__entity", "__extn", "__expr"]);

export interface CedarPolicyEvaluatorOptions {
  /** Cedar policy text. Exactly one of `policies` and `policiesPath` is required. */
  readonly policies?: string;
  /** Absolute path of a Cedar policy file, read once. */
  readonly policiesPath?: string;
  /** A Cedar schema: Cedar schema text, or a JSON schema as an object or as text. Policies are validated against it. */
  readonly schema?: string | JsonObject;
  /** Static entities in Cedar's JSON format. A `Prism::Principal` entity is refused: each request supplies its own. */
  readonly entities?: readonly JsonObject[];
  /** Default `"governance.cedar"`. */
  readonly policyId?: string;
  /** Default `"1"`. */
  readonly policyVersion?: string;
  /**
   * The tool-call arguments policies may read, as JSON Pointers. A policy that reads any other argument
   * fails the setup. Effects and groups are always supplied: nothing leaves the process.
   */
  readonly input?: Pick<PolicyInputOptions, "arguments">;
}

function invalid(message: string): PolicyError {
  return new PolicyError(`ERR_PRISM_CEDAR_POLICY: ${message}`, "ERR_PRISM_CEDAR_POLICY");
}

async function loadCedar(): Promise<CedarModule> {
  try {
    // The root entry does not start under Bun; `/nodejs` does.
    return await import("@cedar-policy/cedar-wasm/nodejs");
  } catch (cause) {
    const error = new PolicyError("cedar requires @cedar-policy/cedar-wasm; install it", "ERR_PRISM_POLICY_VALIDATION");
    error.cause = cause;
    throw error;
  }
}

/**
 * The UTF-8 text of a policy, schema, or entity file, at most 1 MiB. The path must be absolute: a
 * relative one would be read from the project the agent runs in, whose files are not host policy.
 */
export async function readCedarFile(label: string, path: string): Promise<string> {
  if (!isAbsolute(path)) throw invalid(`${label} must be an absolute path`);
  let bytes: Uint8Array;
  try {
    const handle = await open(path, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw invalid(`${label} is not a file`);
      if (info.size > MAX_CEDAR_TEXT_BYTES) throw invalid(`${label} exceeds ${MAX_CEDAR_TEXT_BYTES} bytes`);
      bytes = await handle.readFile();
      if (bytes.byteLength > MAX_CEDAR_TEXT_BYTES) throw invalid(`${label} exceeds ${MAX_CEDAR_TEXT_BYTES} bytes`);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof PolicyError) throw error;
    throw invalid(`${label} could not be read (${(error as { readonly code?: string }).code ?? "unknown error"})`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid(`${label} is not UTF-8 text`);
  }
}

/** Parses a JSON file's text, or throws a setup error that names `label`. */
export function parseCedarJson(label: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw invalid(`${label} is not valid JSON`);
  }
}

/** Runs a Cedar setup call. Cedar throws, rather than answering `failure`, when its input has the wrong shape. */
function cedarCall<T extends { readonly type: string }>(label: string, run: () => T): Exclude<T, { readonly type: "failure" }> {
  let answer: T | undefined;
  let problem: string | undefined;
  try {
    answer = run();
    if (answer.type === "failure") problem = (answer as unknown as { errors: { message: string }[] }).errors[0]?.message ?? "refused";
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  if (problem !== undefined) throw invalid(`${label}: ${problem}`);
  return answer as Exclude<T, { readonly type: "failure" }>;
}

/** Syntax check of the whole text, so an error names the line of the file and the policy it is in. */
function assertPolicySyntax(cedar: CedarModule, text: string): void {
  const answer = cedar.checkParsePolicySet({ staticPolicies: text });
  if (answer.type === "success") return;
  const error = answer.errors[0];
  const start = error?.sourceLocations?.[0]?.start;
  const message = error?.message ?? "refused";
  if (start === undefined) throw invalid(`policies: ${message}`);
  // Cedar reports UTF-8 byte offsets.
  const before = Buffer.from(text).subarray(0, start).toString();
  const statement = before.slice(before.lastIndexOf(";") + 1);
  const id = [...statement.matchAll(/@id\(\s*"([^"]*)"\s*\)/g)].at(-1)?.[1];
  throw invalid(`policies line ${before.split("\n").length}${id !== undefined ? ` (policy "${id}")` : ""}: ${message}`);
}

/** The attribute path of an expression that starts at `context`, or `undefined` when it does not. */
function contextPath(node: unknown): readonly string[] | undefined {
  const expression = node as { readonly Var?: string; readonly "."?: { readonly left: unknown; readonly attr: string } } | null;
  if (expression?.Var === "context") return [];
  const access = expression?.["."];
  const left = access ? contextPath(access.left) : undefined;
  return access && left ? [...left, access.attr] : undefined;
}

/** What a request can carry, for the check of what policies read. */
interface SuppliedFacts {
  readonly arguments: ReadonlySet<string>;
  /** Static entities may describe resources; without any, a resource has no attributes or tags. */
  readonly resourceFacts: boolean;
}

/** Why an attribute or tag read directly on `principal` or `resource` is never there, or `undefined`. */
function unsuppliedEntityRead(
  operator: string,
  operand: { readonly left: unknown; readonly attr?: string | readonly string[] },
  supplied: SuppliedFacts,
) {
  const variable = (operand.left as { readonly Var?: string } | null)?.Var;
  if (variable !== "principal" && (variable !== "resource" || supplied.resourceFacts)) return undefined;
  if (operator === "hasTag" || operator === "getTag") return `reads a tag of ${variable}, which is never supplied`;
  // `principal has a.b` carries its path as an array.
  const [attribute] = [operand.attr].flat() as string[];
  if (variable === "principal" && attribute !== undefined && PRINCIPAL_ATTRIBUTES.has(attribute)) return undefined;
  return `reads ${variable}.${attribute}, which is never supplied`;
}

/**
 * Why a policy condition reads something Prism would never supply, or `undefined`. Such a read is not an
 * error in Cedar: `context.arguments has "/command"` is just false, which would switch a `forbid` off.
 * So `context` may only be used through literal keys, an argument key must be a listed pointer, and
 * `principal` and `resource` may only be read for what they have.
 */
function unsuppliedRead(node: unknown, supplied: SuppliedFacts): string | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  for (const [operator, operand] of Object.entries(node)) {
    if (operator === "Value") continue;
    if (operator === "Var") {
      if (operand === "context") return "uses context other than through a literal key";
      continue;
    }
    if (operator === "." || operator === "has" || operator === "hasTag" || operator === "getTag") {
      const problem = unsuppliedEntityRead(operator, operand, supplied);
      if (problem) return problem;
    }
    if (operator === "." || operator === "has") {
      const left = contextPath(operand.left);
      if (left) {
        // `context has a.b` carries its path as an array.
        const [key, argument] = [...left, ...[operand.attr].flat()] as string[];
        if (key !== "effects" && key !== "arguments") return `reads context.${key}, which is never supplied`;
        if (key === "arguments" && argument === undefined && operator === ".") {
          return "uses context.arguments other than through a literal key";
        }
        if (argument !== undefined && key === "arguments" && !supplied.arguments.has(argument)) {
          return `reads the argument "${argument}", which input.arguments does not list`;
        }
        continue;
      }
    }
    for (const child of Object.values(operand as object)) {
      const problem = unsuppliedRead(child, supplied);
      if (problem) return problem;
    }
  }
  return undefined;
}

interface CompiledPolicies {
  /** Policy text by id: `@id` when set, else Cedar's own `policy<n>`. */
  readonly byId: Readonly<Record<string, string>>;
  /** The permits annotated `@outcome("approval")`, by id, with their `@requirements` (empty when there are none). */
  readonly approval: ReadonlyMap<string, readonly ApprovalRequirement[]>;
}

/** `lead:2, security:1`. The last colon separates the quorum, so a role may hold one. */
function parseRequirements(id: string, annotation: string | null | undefined): readonly ApprovalRequirement[] {
  try {
    return normalizeRequirements(
      (annotation ?? "").split(",").map((part) => {
        const separator = part.lastIndexOf(":");
        const quorum = part.slice(separator + 1).trim();
        return { role: part.slice(0, Math.max(separator, 0)).trim(), quorum: /^\d+$/.test(quorum) ? Number(quorum) : Number.NaN };
      }),
    );
  } catch (error) {
    throw invalid(`policy "${id}": @requirements must be like "lead:2, security:1" (${(error as Error).message})`);
  }
}

/** Every requirement of several approval policies at once: the highest quorum per role. */
function mergeRequirements(all: readonly (readonly ApprovalRequirement[])[]): readonly ApprovalRequirement[] {
  const quorums = new Map<string, number>();
  for (const { role, quorum } of all.flat()) quorums.set(role, Math.max(quorum, quorums.get(role) ?? 0));
  return [...quorums].map(([role, quorum]) => ({ role, quorum }));
}

function compilePolicies(cedar: CedarModule, text: string, supplied: SuppliedFacts): CompiledPolicies {
  assertPolicySyntax(cedar, text);
  const { policies } = cedarCall("policies", () => cedar.policySetTextToParts(text));
  if (policies.length === 0) throw invalid("policies: the policy set is empty");
  // Cedar returns the parts sorted by generated id as text: policy0, policy1, policy10, policy2, …
  const generated = policies.map((_, index) => `policy${index}`).sort();
  const byId: Record<string, string> = Object.create(null);
  const approval = new Map<string, readonly ApprovalRequirement[]>();
  for (const [index, policy] of policies.entries()) {
    const fallback = generated[index] as string;
    const { json } = cedarCall(`policy "${fallback}"`, () => cedar.policyToJson(policy));
    // A bare annotation (`@outcome`) reads as null, whatever the declared type says.
    const annotations = (json.annotations ?? {}) as Readonly<Record<string, string | null>>;
    const id = Object.hasOwn(annotations, "id") ? annotations.id : fallback;
    if (typeof id !== "string" || !POLICY_ID.test(id)) {
      throw invalid(`policy "${fallback}": @id must be 1 to 128 letters, digits, or "_.:/-"`);
    }
    if (Object.hasOwn(byId, id)) throw invalid(`policy "${id}": the id is used twice`);
    const requirements = Object.hasOwn(annotations, "requirements") ? parseRequirements(id, annotations.requirements) : [];
    if (Object.hasOwn(annotations, "outcome")) {
      if (annotations.outcome !== "approval" || json.effect !== "permit") {
        throw invalid(`policy "${id}": @outcome must be "approval" and on a permit`);
      }
      approval.set(id, requirements);
    } else if (requirements.length > 0) {
      throw invalid(`policy "${id}": @requirements needs @outcome("approval")`);
    }
    const problem = json.conditions.map((clause) => unsuppliedRead(clause.body, supplied)).find((found) => found !== undefined);
    if (problem) throw invalid(`policy "${id}" ${problem}`);
    byId[id] = policy;
  }
  return { byId, approval };
}

/** Checks the schema, validates the policies against it, and returns its preparsed name. */
function compileSchema(cedar: CedarModule, input: string | JsonObject, policies: CompiledPolicies): { schema: CedarSchema; name: string } {
  const text = typeof input === "string" ? input : JSON.stringify(input);
  assertTextSize("schema", text);
  // Cedar takes a JSON schema as an object only; a string is always Cedar schema text.
  const schema = (text.trimStart().startsWith("{") ? parseCedarJson("schema", text) : text) as CedarSchema;
  cedarCall("schema", () => cedar.checkParseSchema(schema));
  const checked = cedarCall("schema", () => cedar.validate({ schema, policies: { staticPolicies: { ...policies.byId } } }));
  const [finding] = checked.validationErrors;
  if (finding) throw invalid(`policy "${finding.policyId}": ${finding.error.message}`);
  const name = preparsedName(text);
  cedarCall("schema", () => cedar.preparseSchema(name, schema));
  return { schema, name };
}

function assertStaticEntities(cedar: CedarModule, entities: readonly JsonObject[], schema: CedarSchema | undefined): void {
  if (!Array.isArray(entities)) throw invalid("entities must be a JSON array");
  assertTextSize("entities", JSON.stringify(entities));
  cedarCall("entities", () => cedar.checkParseEntities({ entities: entities as unknown as CedarEntities, ...(schema ? { schema } : {}) }));
  for (const { uid } of entities as readonly {
    readonly uid?: { readonly type?: string; readonly __entity?: { readonly type?: string } };
  }[]) {
    // A second, different entity for the same principal would make every one of its calls fail.
    if ((uid?.__entity?.type ?? uid?.type) === PRINCIPAL_TYPE) throw invalid(`entities may not contain a ${PRINCIPAL_TYPE}`);
  }
}

function assertTextSize(label: string, text: string): void {
  if (Buffer.byteLength(text, "utf8") > MAX_CEDAR_TEXT_BYTES) throw invalid(`${label} exceeds ${MAX_CEDAR_TEXT_BYTES} bytes`);
}

/** Cedar never frees a preparsed set, so it is named by content: the same policies reuse one slot. */
function preparsedName(text: string): string {
  return `prism:${createHash("sha256").update(text).digest("hex")}`;
}

/** A value Cedar has no form for. The message is safe to record: it holds the configured pointer, never the value. */
class UnrepresentableError extends Error {}

/**
 * One listed argument as a Cedar value. A value Cedar cannot hold (`null`, a fraction, an unsafe integer)
 * throws instead of being left out, because a policy would read a left-out argument as absent.
 */
function cedarValue(pointer: string, value: unknown, depth = 0): CedarValue {
  if (depth <= MAX_CEDAR_ARGUMENT_DEPTH) {
    if (typeof value === "boolean" || typeof value === "string") return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return value;
    if (Array.isArray(value)) return Array.from(value, (item) => cedarValue(pointer, item, depth + 1));
    if (typeof value === "object" && value !== null) {
      const out: Record<string, CedarValue> = Object.create(null);
      for (const [key, item] of Object.entries(value)) {
        // A model must not be able to pass an entity reference as an argument.
        if (CEDAR_ESCAPES.has(key)) throw new UnrepresentableError(pointer);
        out[key] = cedarValue(pointer, item, depth + 1);
      }
      return out;
    }
  }
  throw new UnrepresentableError(pointer);
}

function denied(detail: string): PolicyEvaluateResult {
  return { outcome: "deny", reason: `ERR_PRISM_CEDAR_EVALUATION: ${detail}` };
}

function namedPolicies(ids: readonly string[]): { readonly text: string; readonly evidenceRefs: readonly string[] } {
  const named = [...ids].sort().slice(0, MAX_CEDAR_NAMED_POLICIES);
  const more = ids.length - named.length;
  return {
    text: `Cedar policy ${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`,
    evidenceRefs: named.map((id) => `cedar_policy:${id}`),
  };
}

/** `tool` → `Prism::Tool`. A kind that is not a Cedar type name throws, which denies. */
function resourceType(kind: string): string {
  const name = kind.charAt(0).toUpperCase() + kind.slice(1);
  if (!CEDAR_TYPE.test(name)) throw new Error("resource kind is not a Cedar type name");
  return `Prism::${name}`;
}

/**
 * An evaluator over Cedar policies, evaluated in process with no request. Rejects when the policies,
 * schema, or entities are not usable, or `@cedar-policy/cedar-wasm` is not installed.
 *
 * A request maps to principal `Prism::Principal::"<kind>:<id>"` with the attributes `tenantId`, `scopes`,
 * and `groups`; action `Prism::Action::"tool:<name>"` for a tool call, else `Prism::Action::"<action>"`;
 * resource `Prism::<Kind>::"<id>"`; and context `{ effects, arguments }`. The scopes are
 * `request.context.scopes` when the caller sets it, else the identity's.
 *
 * A permit with `@outcome("approval")` answers `approval`. Its `@requirements("lead:2")` arrive as the
 * result's `approval.requirements`, the highest quorum per role when several such permits match; the
 * caller must enforce them.
 *
 * Each JavaScript worker parses its own copy of the policies.
 */
export async function createCedarPolicyEvaluator(options: CedarPolicyEvaluatorOptions): Promise<PolicyEvaluator> {
  return (await loadCedarPolicies(options)).evaluator;
}

/** `createCedarPolicyEvaluator`, with whether any policy has `@requirements`, so a host can refuse at load what it cannot enforce. */
export async function loadCedarPolicies(
  options: CedarPolicyEvaluatorOptions,
): Promise<{ readonly evaluator: PolicyEvaluator; readonly hasRequirements: boolean }> {
  if ((options.policies === undefined) === (options.policiesPath === undefined)) {
    throw invalid("exactly one of policies and policiesPath is required");
  }
  const pointers = options.input?.arguments ?? [];
  for (const pointer of pointers) {
    const problem = pointerProblem(pointer);
    if (problem) throw new PolicyError(`input.arguments entry ${problem}`, "ERR_PRISM_POLICY_VALIDATION");
  }
  const cedar = await loadCedar();
  const text = options.policies ?? (await readCedarFile("policiesPath", options.policiesPath as string));
  assertTextSize("policies", text);
  const entities = options.entities ?? [];
  const policies = compilePolicies(cedar, text, { arguments: new Set(pointers), resourceFacts: entities.length > 0 });
  const schema = options.schema !== undefined ? compileSchema(cedar, options.schema, policies) : undefined;
  assertStaticEntities(cedar, entities, schema?.schema);
  const preparsedPolicySetId = preparsedName(text);
  cedarCall("policies", () => cedar.preparsePolicySet(preparsedPolicySetId, { staticPolicies: { ...policies.byId } }));

  const read = createPolicyInputReader({ effects: true, arguments: pointers });

  const authorizationCall = (request: PolicyEvaluateRequest): AuthorizationCall => {
    const { identity, resource } = request;
    const facts = read(request);
    const scopes = (request.context?.scopes as readonly string[] | undefined) ?? identity.scopes;
    const args: Record<string, CedarValue> = Object.create(null);
    for (const [pointer, value] of Object.entries(facts.arguments ?? {})) args[pointer] = cedarValue(pointer, value);
    const principal = { type: PRINCIPAL_TYPE, id: `${identity.principal.kind}:${identity.principal.id}` };
    const attrs = { tenantId: identity.tenantId, scopes: [...scopes], groups: [...(identity.groups ?? [])] };
    return {
      principal,
      action: { type: "Prism::Action", id: resource.kind === "tool" ? `tool:${request.action}` : request.action },
      resource: { type: resourceType(resource.kind), id: resource.id },
      // Always present, so a policy that reads them on a run or model request sees empty values, not an error.
      context: { effects: [...(facts.effects ?? [])], arguments: args },
      entities: [{ uid: principal, attrs, parents: [] }, ...(entities as unknown as CedarEntities)],
      preparsedPolicySetId,
      ...(schema ? { preparsedSchemaName: schema.name, validateRequest: true } : {}),
    };
  };

  const evaluator = createPolicyEvaluator({
    policyId: options.policyId ?? "governance.cedar",
    policyVersion: options.policyVersion ?? "1",
    evaluate(request) {
      let answer: ReturnType<CedarModule["statefulIsAuthorized"]>;
      try {
        answer = cedar.statefulIsAuthorized(authorizationCall(request));
      } catch (error) {
        // Cedar's own messages quote argument values, so none is passed on.
        return denied(
          error instanceof UnrepresentableError
            ? `argument ${error.message} has no Cedar representation`
            : "the request could not be evaluated",
        );
      }
      if (answer.type !== "success") return denied("the request could not be evaluated");
      const { decision, diagnostics } = answer.response;
      // Before the decision: Cedar skips an errored policy, even when it is a `forbid`.
      if (diagnostics.errors.length > 0) {
        const errored = namedPolicies(diagnostics.errors.map(({ policyId }) => policyId));
        return { ...denied(`${errored.text} failed`), evidenceRefs: errored.evidenceRefs };
      }
      const approvals = diagnostics.reason.filter((id) => policies.approval.has(id));
      const requirements = mergeRequirements(approvals.map((id) => policies.approval.get(id) ?? []));
      const named = namedPolicies(approvals.length > 0 ? approvals : diagnostics.reason);
      if (decision === "allow") {
        return approvals.length > 0
          ? {
              outcome: "approval",
              reason: `approval required by ${named.text}`,
              evidenceRefs: named.evidenceRefs,
              ...(requirements.length > 0 ? { approval: { requirements } } : {}),
            }
          : { outcome: "allow", reason: `allowed by ${named.text}`, evidenceRefs: named.evidenceRefs };
      }
      if (decision !== "deny") return denied("the answer has no decision");
      return diagnostics.reason.length > 0
        ? { outcome: "deny", reason: `denied by ${named.text}`, evidenceRefs: named.evidenceRefs }
        : { outcome: "deny", reason: "no Cedar policy permits this request" };
    },
  });
  return { evaluator, hasRequirements: [...policies.approval.values()].some((requirements) => requirements.length > 0) };
}

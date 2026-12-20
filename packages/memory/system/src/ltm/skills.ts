/**
 * Skill graduation (plan 220 Task 3, design §5.6.2): a mature procedure is proposed as a skill for a person to confirm.
 *
 * Eligible: a verified, unflagged procedure with at least `skills.minSuccesses` (5) successes, used in at least
 * `skills.minSessions` (3) sessions, a failure share of at most {@link SKILL_MAX_FAILURE_SHARE}, and not yet graduated.
 * The draft is a template over the procedure (no model call) in the Agent Skills format: `name`, `description`,
 * `metadata.prism-source: memory`, the when-clause, the preconditions, the steps and the evidence ids.
 *
 * The package never writes a skill. It asks the person through `host.ui` `confirm` with the draft; on accept it hands
 * the draft to the host's accept handler, the {@link MEMORY_SKILL_ACCEPT_SERVICE} service a host package provides, and
 * the host writes the file. Only a handler that answers `written` graduates the procedure (`procedure.skill.state:
 * "graduated"`), which takes it out of cue delivery. Anything else (no UI, a denial, a dismissal, a throw, no handler,
 * a refused write, a taken name) leaves the procedure as it is and records `proposed` with the reason.
 */
import type { HostPort, HostUi, JsonObject, JsonSchema, PackageCommand, Skill } from "@arnilo/prism";
import { resolveRedactor } from "@arnilo/prism";
import {
  type Memory,
  MemoryValidationError,
  type MemoryVectorMetadataPage,
  redactJson,
  scanScopedMemoryContent,
  type VectorScanMetadataQuery,
} from "@arnilo/prism-memory-system/core";
import type { FabricLifecycle } from "./lifecycle/index.js";
import { isActiveNote, normalizeNoteStatus } from "./lifecycle/index.js";
import type { MemoryProcedure } from "./procedures.js";
import { isMemoryNoteValidAt, type MemoryNoteMetadata, parseMemoryNoteMetadata } from "./types.js";

/**
 * The service a host (or a host package) provides to write an accepted skill: a {@link MemorySkillAcceptHandler}.
 * Resolved at call time, so a package listed after the memory system is visible.
 */
export const MEMORY_SKILL_ACCEPT_SERVICE = "memory.system.onSkillAccepted";
/** The most failures per use an eligible procedure may have. */
export const SKILL_MAX_FAILURE_SHARE = 0.2;
/** The `metadata.prism-source` value every draft carries. */
export const SKILL_SOURCE = "memory";
const SKILL_NAME_CHARS = 64;
const DESCRIPTION_CHARS = 200;
const SCAN_PAGE = 500;
const SCAN_MAX_PAGES = 8;

export interface MemoryFabricSkillsConfig {
  /** Successes a procedure needs before it is proposed. Default 5. */
  readonly minSuccesses?: number;
  /** Distinct sessions a procedure must have been used in. Default 3. */
  readonly minSessions?: number;
}

export interface ResolvedFabricSkillsOptions {
  readonly minSuccesses: number;
  readonly minSessions: number;
}

export const DEFAULT_SKILLS_OPTIONS: ResolvedFabricSkillsOptions = Object.freeze({ minSuccesses: 5, minSessions: 3 });

export function resolveFabricSkillsOptions(input: MemoryFabricSkillsConfig | undefined): ResolvedFabricSkillsOptions {
  const minSuccesses = input?.minSuccesses ?? DEFAULT_SKILLS_OPTIONS.minSuccesses;
  if (!Number.isSafeInteger(minSuccesses) || minSuccesses < 1)
    throw new MemoryValidationError("skills.minSuccesses must be a positive integer");
  const minSessions = input?.minSessions ?? DEFAULT_SKILLS_OPTIONS.minSessions;
  if (!Number.isSafeInteger(minSessions) || minSessions < 1)
    throw new MemoryValidationError("skills.minSessions must be a positive integer");
  return { minSuccesses, minSessions };
}

/** A `SKILL.md` draft the host writes to `<skills dir>/<name>/SKILL.md` after a person accepted it. */
export interface MemorySkillDraft {
  /** The sanitised skill name: `[a-z0-9-]`, 1–64 characters, the directory name too. */
  readonly name: string;
  readonly description: string;
  /** The whole `SKILL.md` text: frontmatter and body. */
  readonly content: string;
  /** The procedure note the draft came from. */
  readonly procedureId: string;
  /** The procedure's evidence note ids. */
  readonly evidence: readonly string[];
}

/** What the host's handler did with an accepted draft. Only `written: true` graduates the procedure. */
export type MemorySkillAcceptResult =
  | { readonly written: true; readonly path?: string }
  | { readonly written: false; readonly reason: string };

/** The host's accept handler, provided as the {@link MEMORY_SKILL_ACCEPT_SERVICE} service. */
export type MemorySkillAcceptHandler = (draft: MemorySkillDraft) => MemorySkillAcceptResult | Promise<MemorySkillAcceptResult>;

/** What one proposal came to. */
export interface MemorySkillProposal {
  readonly id: string;
  readonly name: string;
  readonly outcome: "graduated" | "proposed";
  /** Why a proposal did not graduate: `unavailable`, `denied`, `dismissed`, `no_handler`, `skill_conflict`, … */
  readonly reason?: string;
  readonly path?: string;
}

/** Why a procedure is not eligible, or `undefined` when it is. */
export function skillIneligibility(
  metadata: Pick<MemoryNoteMetadata, "kind" | "flags" | "useSessions" | "procedure">,
  status: string | undefined,
  options: ResolvedFabricSkillsOptions,
): string | undefined {
  if (metadata.kind !== "procedure") return "not_a_procedure";
  if (status !== "verified") return "not_verified";
  if ((metadata.flags?.length ?? 0) > 0) return "flagged";
  const procedure = metadata.procedure;
  if (procedure?.skill?.state === "graduated") return "graduated";
  const successes = procedure?.successes ?? 0;
  const failures = procedure?.failures ?? 0;
  if (successes < options.minSuccesses) return "too_few_successes";
  if ((metadata.useSessions ?? 0) < options.minSessions) return "too_few_sessions";
  if (failures / (successes + failures) > SKILL_MAX_FAILURE_SHARE) return "too_many_failures";
  return undefined;
}

/** A skill name from the note's key or first line: lowercase `[a-z0-9-]`, at most 64 characters, never empty. */
export function sanitizeSkillName(source: string | undefined, id: string): string {
  const slug = (source ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SKILL_NAME_CHARS)
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : `procedure-${id}`;
}

/** The writer's summary line of a procedure body: the first line, unless it is a precondition or a numbered step. */
function summaryLine(text: string): string | undefined {
  const first = text.split("\n")[0]?.trim() ?? "";
  return first.length === 0 || first.startsWith("Before:") || /^\d+\.\s/.test(first) ? undefined : first;
}

const quote = (value: string): string => JSON.stringify(value);
const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();
const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/**
 * The `SKILL.md` draft of one procedure. Every frontmatter value is a double-quoted scalar, so no note text can
 * open a key of its own; the body is the note's own text, redacted.
 */
export function renderSkillDraft(input: {
  readonly id: string;
  readonly text: string;
  readonly key?: string;
  readonly procedure: MemoryProcedure | undefined;
  readonly evidence: readonly string[];
  readonly useSessions?: number;
  readonly redact?: (text: string) => string;
}): MemorySkillDraft {
  const redact = input.redact ?? ((text: string) => text);
  const text = redact(input.text);
  const summary = summaryLine(text);
  const procedure = input.procedure;
  const name = sanitizeSkillName(input.key ?? summary, input.id);
  const description = clip(
    oneLine(summary ?? (procedure?.when?.task === undefined ? `Procedure ${input.id} from memory` : redact(procedure.when.task))),
    DESCRIPTION_CHARS,
  );
  const front = [
    "---",
    `name: ${quote(name)}`,
    `description: ${quote(description)}`,
    "metadata:",
    `  prism-source: ${quote(SKILL_SOURCE)}`,
    `  prism-procedure: ${quote(input.id)}`,
    ...(input.evidence.length === 0 ? [] : [`  prism-evidence: ${quote(input.evidence.join(" "))}`]),
    "---",
  ];
  const body: string[] = [`# ${summary ?? name}`, ""];
  const when = procedure?.when;
  if (when !== undefined) {
    body.push("## When to use", "");
    if (when.task !== undefined) body.push(`- The task mentions: ${redact(when.task)}`);
    if (when.paths !== undefined) body.push(`- Files touched match: ${when.paths.map((glob) => `\`${glob}\``).join(", ")}`);
    if (when.tool !== undefined) body.push(`- The \`${when.tool}\` tool is used`);
    if (when.scope !== undefined) body.push(`- The work's scope mentions: ${redact(when.scope)}`);
    body.push("");
  }
  if (procedure?.preconditions !== undefined) {
    body.push("## Before you start", "", ...procedure.preconditions.map((line) => `- ${redact(line)}`), "");
  }
  if (procedure?.steps !== undefined) {
    body.push("## Steps", "", ...procedure.steps.map((step, index) => `${index + 1}. ${redact(step)}`), "");
  } else {
    // A text-form procedure: its body is the instructions.
    body.push("## Steps", "", text, "");
  }
  const successes = procedure?.successes ?? 0;
  const failures = procedure?.failures ?? 0;
  body.push(
    "## Evidence",
    "",
    `Graduated from memory procedure ${input.id}: ${successes} passed and ${failures} failed outcome(s) across ${input.useSessions ?? 0} session(s).`,
    ...(input.evidence.length === 0 ? [] : [`Evidence notes: ${input.evidence.join(", ")}.`]),
    "",
  );
  return {
    name,
    description,
    content: `${front.join("\n")}\n${body.join("\n")}`,
    procedureId: input.id,
    evidence: [...input.evidence],
  };
}

/** One scope's procedures and the lifecycle that writes their proposal state. */
export interface SkillGraduationScope {
  readonly memory: Memory;
  readonly lifecycle: Pick<FabricLifecycle, "recordSkillProposal">;
}

export interface CreateSkillGraduationOptions {
  readonly scopes: readonly SkillGraduationScope[];
  readonly options: ResolvedFabricSkillsOptions;
  readonly scanMetadata?: (query: VectorScanMetadataQuery) => Promise<MemoryVectorMetadataPage>;
  /** The host port; `ui` absent answers `unavailable`. */
  readonly host: () => HostPort["ui"] | undefined;
  /** The host's accept handler, looked up at call time. */
  readonly handler: () => MemorySkillAcceptHandler | undefined;
  /** The agent's effective skill, or `undefined`; a taken name is refused before anyone is asked. */
  readonly skill: (name: string) => Skill | undefined;
  /** Told after a procedure graduated, so cue delivery drops it. */
  readonly onGraduated?: (id: string) => void;
  /** Serialises the proposal writes with the other lifecycle writes. */
  readonly writes?: <T>(task: () => Promise<T>) => Promise<T>;
  readonly now?: () => number;
}

export interface EligibleProcedure {
  readonly id: string;
  readonly scope: SkillGraduationScope;
  readonly metadata: MemoryNoteMetadata;
}

export interface SkillGraduation {
  /** Every eligible procedure, strongest evidence first. */
  eligible(signal?: AbortSignal): Promise<readonly EligibleProcedure[]>;
  /**
   * Propose every eligible procedure (or only `id`): one confirm each, through `ui` when given (plan 221's Sleep passes
   * the run's), else the host's.
   */
  propose(options?: { readonly id?: string; readonly ui?: HostUi; readonly signal?: AbortSignal }): Promise<readonly MemorySkillProposal[]>;
}

export function createSkillGraduation(input: CreateSkillGraduationOptions): SkillGraduation {
  const redactor = resolveRedactor(undefined, undefined);
  const redact = (text: string): string => redactJson(text, redactor);
  const writes = input.writes ?? (<T>(task: () => Promise<T>) => task());

  async function eligible(signal?: AbortSignal): Promise<readonly EligibleProcedure[]> {
    const scan = input.scanMetadata;
    if (scan === undefined) return [];
    const found: EligibleProcedure[] = [];
    const now = Date.now();
    for (const scope of input.scopes) {
      let cursor: string | undefined;
      for (let pages = 0; pages < SCAN_MAX_PAGES; pages += 1) {
        const page = await scan({
          scope: { tenantId: scope.memory.scope.tenantId, resourceId: scope.memory.scope.resourceId },
          limit: SCAN_PAGE,
          ...(cursor === undefined ? {} : { cursor }),
          ...(signal === undefined ? {} : { signal }),
        });
        for (const row of page.rows) {
          const metadata = parseMemoryNoteMetadata(row.metadata);
          if (metadata === undefined || metadata.kind !== "procedure") continue;
          const status = normalizeNoteStatus(row.metadata?.status as string | undefined, "verified");
          if (!isMemoryNoteValidAt(metadata, now) || !isActiveNote(metadata)) continue;
          if (skillIneligibility(metadata, status, input.options) !== undefined) continue;
          found.push({ id: row.id, scope, metadata });
        }
        cursor = page.nextCursor;
        if (cursor === undefined) break;
      }
    }
    const successes = (item: EligibleProcedure) => item.metadata.procedure?.successes ?? 0;
    return found.sort((left, right) => successes(right) - successes(left) || (left.id < right.id ? -1 : 1));
  }

  async function confirm(draft: MemorySkillDraft, asked?: HostUi): Promise<"approved" | "denied" | "dismissed" | "unavailable"> {
    const ui = asked ?? input.host();
    if (ui === undefined) return "unavailable";
    try {
      const answer = await ui.request({
        kind: "confirm",
        title: `Save memory procedure [${draft.procedureId}] as skill "${draft.name}"?`,
        detail: `The host writes this SKILL.md into its skills directory; it joins the skill list after the next reload.\n\n${draft.content}`,
      });
      if (answer.status === "answered") return answer.value === true ? "approved" : "denied";
      return answer.status === "dismissed" ? "dismissed" : "unavailable";
    } catch {
      // A throwing UI fails closed: nothing is written.
      return "unavailable";
    }
  }

  async function record(item: EligibleProcedure, name: string, state: "proposed" | "graduated", reason?: string): Promise<void> {
    await writes(() =>
      item.scope.lifecycle.recordSkillProposal(item.id, {
        state,
        name,
        ...(reason === undefined ? {} : { reason }),
        ...(input.now === undefined ? {} : { now: input.now() }),
      }),
    );
  }

  async function proposeOne(item: EligibleProcedure, signal?: AbortSignal, ui?: HostUi): Promise<MemorySkillProposal> {
    const [row] = await item.scope.memory.get([item.id], signal === undefined ? {} : { signal });
    const name = sanitizeSkillName(item.metadata.key ?? summaryLine(row?.text ?? ""), item.id);
    const refuse = async (reason: string): Promise<MemorySkillProposal> => {
      await record(item, name, "proposed", reason);
      return { id: item.id, name, outcome: "proposed", reason };
    };
    if (row === undefined) return { id: item.id, name, outcome: "proposed", reason: "unreadable" };
    const evidence = (item.metadata.links ?? []).filter((link) => link.relation === "evidence").map((link) => link.id);
    const draft = renderSkillDraft({
      id: item.id,
      text: row.text,
      ...(item.metadata.key === undefined ? {} : { key: item.metadata.key }),
      procedure: item.metadata.procedure,
      evidence,
      ...(item.metadata.useSessions === undefined ? {} : { useSessions: item.metadata.useSessions }),
      redact,
    });
    if (!scanScopedMemoryContent(draft.content).ok) return refuse("trust_scan");
    // A taken name would fail the next assembly closed (`skill_conflict`): refuse before anyone is asked.
    if (input.skill(draft.name) !== undefined) return refuse("skill_conflict");
    const answer = await confirm(draft, ui);
    if (answer !== "approved") return refuse(answer);
    const handler = input.handler();
    if (handler === undefined) return refuse("no_handler");
    let result: MemorySkillAcceptResult;
    try {
      result = await handler(draft);
    } catch {
      return refuse("handler_failed");
    }
    if (result.written !== true)
      return refuse(typeof result.reason === "string" && result.reason.length > 0 ? result.reason : "not_written");
    await record(item, draft.name, "graduated");
    input.onGraduated?.(item.id);
    return { id: item.id, name: draft.name, outcome: "graduated", ...(result.path === undefined ? {} : { path: result.path }) };
  }

  return {
    eligible,
    async propose(options = {}) {
      const items = (await eligible(options.signal)).filter((item) => options.id === undefined || item.id === options.id);
      const proposals: MemorySkillProposal[] = [];
      for (const item of items) proposals.push(await proposeOne(item, options.signal, options.ui));
      return proposals;
    },
  };
}

/** `memory:skills:propose`: list the eligible procedures and propose each as a skill (one confirm each). */
export function createMemorySkillsProposeCommand(graduation: SkillGraduation): PackageCommand {
  const args: JsonSchema = {
    type: "object",
    additionalProperties: false,
    properties: {
      id: { type: "string", pattern: "^[0-9a-f]{12}$" },
      list: { type: "boolean" },
    },
  };
  return {
    name: "memory:skills:propose",
    description:
      "Propose mature procedures as skills: each eligible procedure's SKILL.md draft is shown for approval, and the host writes an accepted one. list: true only lists them.",
    args,
    async run(raw: JsonObject): Promise<JsonObject> {
      const id = typeof raw.id === "string" ? raw.id : undefined;
      if (raw.list === true) {
        const items = (await graduation.eligible()).filter((item) => id === undefined || item.id === id);
        return {
          ok: true,
          eligible: items.map((item) => item.id),
          text:
            items.length === 0
              ? "No procedure is eligible for a skill."
              : `Eligible procedures: ${items.map((item) => item.id).join(", ")}.`,
        };
      }
      const proposals = await graduation.propose(id === undefined ? {} : { id });
      const lines = proposals.map((proposal) =>
        proposal.outcome === "graduated"
          ? `[${proposal.id}] graduated as skill "${proposal.name}"${proposal.path === undefined ? "" : ` at ${proposal.path}`}`
          : `[${proposal.id}] proposed as "${proposal.name}", not written (${proposal.reason})`,
      );
      return {
        ok: true,
        proposals: proposals.map((proposal) => ({ ...proposal })),
        text: proposals.length === 0 ? "No procedure is eligible for a skill." : lines.join("\n"),
      };
    },
  };
}

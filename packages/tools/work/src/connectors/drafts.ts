import { createHash, randomUUID } from "node:crypto";
import { type JsonObject, type OwnershipScope, type SecretRedactor } from "@arnilo/prism";
import { type ArtifactBodyRef, type ArtifactBodyStore } from "@arnilo/prism/artifacts";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import {
  approveDraftValue,
  beginDraftCall,
  createDraftValue,
  markDraftValue,
  readDraftValue,
  updateDraftValue,
} from "./draft-transitions.js";
import { WorkToolError } from "./errors.js";
import type { AgentIdentity } from "./identity.js";
import { resolveWorkLimits } from "./limits.js";
import type { SyncWorkDraftStore, WorkDraft, WorkDraftStore, WorkLimits, WorkProvider } from "./types.js";

// The `./work/connectors/drafts` subpath publishes the digest and approval helpers with the stores.
export { canonicalJson, computePayloadDigest, extractDraftRecipients, validateApproval } from "./draft-transitions.js";
export const WORK_DRAFT_CHECKPOINT_NAMESPACE = "prism.work.draft";

/**
 * `checkpoints` service contract conflict code (plan 168 Task 4). The code is the cross-package
 * contract — the store's error class differs per implementation, so match structurally.
 */
const CHECKPOINT_CONFLICT_CODE = "ERR_PRISM_CHECKPOINT_CONFLICT";

function isCheckpointConflict(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === CHECKPOINT_CONFLICT_CODE;
}

export function draftCheckpointKey(provider: WorkProvider, draftId: string): string {
  return `${provider}:${draftId}`;
}

function extractOwnership(identity: AgentIdentity): OwnershipScope {
  return {
    tenantId: identity.tenantId,
    ...(identity.accountId !== undefined ? { accountId: identity.accountId } : {}),
    ...(identity.userId !== undefined ? { userId: identity.userId } : {}),
  };
}

export interface MemoryWorkDraftStoreOptions {
  readonly ephemeral?: boolean;
}

/** An in-process draft store. It holds drafts in a map; every check is a transition in `draft-transitions.ts`. */
export function createMemoryWorkDraftStore(options: MemoryWorkDraftStoreOptions = {}): SyncWorkDraftStore {
  const mode = (options.ephemeral ?? true) ? "ephemeral" : ("durable" as const);
  const drafts = new Map<string, WorkDraft>();

  /** Update, approve and mark look a draft up by id under any provider. */
  function find(draftId: string): WorkDraft | undefined {
    for (const draft of drafts.values()) {
      if (draft.draftId === draftId) return draft;
    }
    return undefined;
  }

  function save(draft: WorkDraft): WorkDraft {
    drafts.set(draftCheckpointKey(draft.provider, draft.draftId), draft);
    return draft;
  }

  return {
    mode,
    createDraft(input) {
      beginDraftCall(input);
      const draftId = input.draftId ?? randomUUID();
      const current = drafts.get(draftCheckpointKey(input.provider, draftId));
      return save(createDraftValue(current, { ...input, draftId }, mode));
    },
    getDraft(input) {
      beginDraftCall(input);
      const current = input.provider ? drafts.get(draftCheckpointKey(input.provider, input.draftId)) : find(input.draftId);
      return readDraftValue(current, input.identity);
    },
    updateDraft(input) {
      beginDraftCall(input);
      return save(updateDraftValue(find(input.draftId), input));
    },
    approveDraft(input) {
      beginDraftCall(input);
      const current = find(input.draftId);
      const next = approveDraftValue(current, input);
      return next === current ? next : save(next);
    },
    markDraft(input) {
      beginDraftCall(input);
      return save(markDraftValue(find(input.draftId), input));
    },
  };
}

export interface CheckpointWorkDraftStoreOptions {
  readonly checkpoints: CheckpointStore;
  readonly bodies?: ArtifactBodyStore;
  readonly limits?: WorkLimits;
  readonly redactor?: SecretRedactor;
}

type DraftCheckpoint = NonNullable<Awaited<ReturnType<CheckpointStore["loadCheckpoint"]>>>;

/**
 * A durable draft store on the `checkpoints` service. It owns load, compare-and-set save and body
 * storage; every check is a transition in `draft-transitions.ts`.
 */
export function createCheckpointWorkDraftStore(options: CheckpointWorkDraftStoreOptions): WorkDraftStore {
  const checkpoints = options.checkpoints;
  const limits = resolveWorkLimits(options.limits);
  const mode = "durable" as const;

  async function load(
    identity: AgentIdentity,
    provider: WorkProvider | undefined,
    draftId: string,
    signal?: AbortSignal,
  ): Promise<{ checkpointKey: string; checkpoint: DraftCheckpoint } | undefined> {
    const ownership = extractOwnership(identity);
    for (const p of provider ? [provider] : (["microsoft365", "google-workspace"] as const)) {
      const key = draftCheckpointKey(p, draftId);
      const cp = await checkpoints.loadCheckpoint({ namespace: WORK_DRAFT_CHECKPOINT_NAMESPACE, key, ...ownership, signal });
      if (cp) return { checkpointKey: key, checkpoint: cp };
    }
    return undefined;
  }

  /** Compare-and-set save: `expectedVersion` 0 creates; a conflict becomes `ERR_PRISM_WORK_DRAFT_CONFLICT`. */
  async function save(
    identity: AgentIdentity,
    key: string,
    expectedVersion: number,
    draft: WorkDraft,
    conflictMessage: string,
    signal?: AbortSignal,
  ): Promise<WorkDraft> {
    try {
      await checkpoints.saveCheckpoint({
        namespace: WORK_DRAFT_CHECKPOINT_NAMESPACE,
        key,
        ...extractOwnership(identity),
        version: expectedVersion + 1,
        expectedVersion,
        value: draft,
        category: "work_draft",
        signal,
      });
    } catch (error) {
      if (isCheckpointConflict(error)) {
        throw new WorkToolError("ERR_PRISM_WORK_DRAFT_CONFLICT", conflictMessage);
      }
      throw error;
    }
    return draft;
  }

  function assertPayloadSize(payload: JsonObject): void {
    if (Buffer.byteLength(JSON.stringify(payload)) > limits.maxRequestBytes) {
      throw new WorkToolError("ERR_PRISM_WORK_LIMIT", "Draft payload exceeds byte limit");
    }
  }

  /** Stores the draft's mail or calendar body when a body store is configured; returns its ref. */
  async function putBody(identity: AgentIdentity, draft: WorkDraft): Promise<ArtifactBodyRef | undefined> {
    if (!options.bodies) return undefined;
    const bodyContent =
      typeof draft.payload.bodyContents === "string"
        ? draft.payload.bodyContents
        : typeof draft.payload.body === "string"
          ? draft.payload.body
          : undefined;
    if (!bodyContent) return undefined;
    const bodyBytes = Buffer.from(bodyContent, "utf8");
    const bodyRef: ArtifactBodyRef = {
      ...extractOwnership(identity),
      threadId: `work-draft:${draft.provider}`,
      artifactId: draft.draftId,
      version: draft.revision,
      hash: createHash("sha256").update(bodyBytes).digest("hex"),
      mime: "text/plain",
      size: bodyBytes.byteLength,
    };
    await options.bodies.put(bodyRef, bodyBytes);
    return bodyRef;
  }

  return {
    mode,
    async createDraft(input) {
      beginDraftCall(input);
      const draftId = input.draftId ?? randomUUID();
      // Existence is checked by the compare-and-set save, not by a load.
      const draft = createDraftValue(undefined, { ...input, draftId }, mode);
      assertPayloadSize(input.payload);
      const bodyRef = await putBody(input.identity, draft);
      const next = bodyRef ? { ...draft, bodyRef } : draft;
      const key = draftCheckpointKey(input.provider, draftId);
      return save(input.identity, key, 0, next, `Draft ${draftId} already exists`, input.signal);
    },

    async getDraft(input) {
      beginDraftCall(input);
      const entry = await load(input.identity, input.provider, input.draftId, input.signal);
      return readDraftValue(entry?.checkpoint.value as WorkDraft | undefined, input.identity);
    },

    async updateDraft(input) {
      beginDraftCall(input);
      const entry = await load(input.identity, undefined, input.draftId, input.signal);
      const draft = updateDraftValue(entry?.checkpoint.value as WorkDraft | undefined, input);
      assertPayloadSize(input.payload);
      const next = { ...draft, bodyRef: await putBody(input.identity, draft) };
      const { checkpointKey, checkpoint } = entry!;
      return save(input.identity, checkpointKey, checkpoint.version, next, "Concurrent draft modification", input.signal);
    },

    async approveDraft(input) {
      beginDraftCall(input);
      const entry = await load(input.identity, undefined, input.draftId, input.signal);
      const current = entry?.checkpoint.value as WorkDraft | undefined;
      const next = approveDraftValue(current, input);
      if (next === current) return next;
      const { checkpointKey, checkpoint } = entry!;
      return save(input.identity, checkpointKey, checkpoint.version, next, "Concurrent draft modification", input.signal);
    },

    async markDraft(input) {
      beginDraftCall(input);
      const entry = await load(input.identity, undefined, input.draftId, input.signal);
      const next = markDraftValue(entry?.checkpoint.value as WorkDraft | undefined, input);
      const { checkpointKey, checkpoint } = entry!;
      return save(input.identity, checkpointKey, checkpoint.version, next, "Concurrent draft modification", input.signal);
    },
  };
}

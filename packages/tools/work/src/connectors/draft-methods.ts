import type { JsonObject } from "@arnilo/prism";
import type { ArtifactBodyStore } from "@arnilo/prism/artifacts";
import type { CheckpointStore } from "@arnilo/prism-extensions/workflows";
import { type CheckpointWorkDraftStoreOptions, createCheckpointWorkDraftStore, createMemoryWorkDraftStore } from "./drafts.js";
import type { AgentIdentity } from "./identity.js";
import type { WorkDraft, WorkDraftApproval, WorkDraftStore, WorkProvider } from "./types.js";

// Adapter-side draft wiring (plan 265 Task 1). Internal: kept out of the published
// `./work/connectors/drafts` subpath.

/** The draft store an adapter uses: the host's, else a checkpoint store, else an in-memory one. */
export function selectDraftStore(options: {
  readonly draftStore?: WorkDraftStore;
  readonly checkpoints?: CheckpointStore;
  readonly bodies?: ArtifactBodyStore;
  readonly limits?: CheckpointWorkDraftStoreOptions["limits"];
  readonly ephemeralDrafts?: boolean;
}): WorkDraftStore {
  if (options.draftStore) return options.draftStore;
  if (options.checkpoints) {
    return createCheckpointWorkDraftStore({ checkpoints: options.checkpoints, bodies: options.bodies, limits: options.limits });
  }
  return createMemoryWorkDraftStore({ ephemeral: options.ephemeralDrafts ?? true });
}

/** The five adapter draft methods, delegating to `store` for one identity and provider. */
export function draftMethods<Op extends string>(
  store: WorkDraftStore,
  identity: AgentIdentity,
  provider: WorkProvider,
  assertAllowed: (op: Op) => void,
) {
  return {
    createDraft(op: Op, payload: JsonObject, draftOpts?: { draftId?: string; policyRevision?: string }) {
      assertAllowed(op);
      return store.createDraft({ draftId: draftOpts?.draftId, provider, op, identity, payload, policyRevision: draftOpts?.policyRevision });
    },
    getDraft(draftId: string) {
      return store.getDraft({ draftId, identity, provider });
    },
    updateDraft(draftId: string, payload: JsonObject, draftOpts?: { expectedRevision?: number; concurrencyToken?: string }) {
      return store.updateDraft({
        draftId,
        identity,
        payload,
        expectedRevision: draftOpts?.expectedRevision,
        expectedConcurrencyToken: draftOpts?.concurrencyToken,
      });
    },
    approveDraft(approval: WorkDraftApproval) {
      return store.approveDraft({ draftId: approval.draftId, identity, approval });
    },
    markDraft(draftId: string, status: WorkDraft["status"], concurrencyToken?: string, expectedConcurrencyToken?: string) {
      return store.markDraft({ draftId, identity, status, concurrencyToken, expectedConcurrencyToken });
    },
  };
}

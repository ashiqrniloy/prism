// Plan 270 Task 4: one audit record per `admit` and `notify` outcome. Records carry no message text, and platform
// ids only as keyed hashes unless the host asks for them raw.
import { createHmac } from "node:crypto";
import type { Principal } from "@arnilo/prism";
import { MAX_ERROR_BYTES, MAX_ID_BYTES } from "./runtime-types.js";
import { ChannelAuditKeyRequiredError, type ChannelSecretSource } from "./secret-ref.js";
import type { ChannelAction, ChannelAdmission, ChannelAdmissionStatus, ChannelInboundEvent } from "./types.js";

/**
 * One admission or notice outcome. The `*Hash` fields are the hex HMAC-SHA256 of the platform id under `auditKey`;
 * the raw ids are there only with `auditRawIds: true`.
 */
export interface ChannelAdmissionRecord {
  /** ISO time of the outcome. */
  readonly at: string;
  readonly connectionId: string;
  /** Absent when the event was refused or ignored before it was authorized (stopped, malformed, oversized). */
  readonly action?: ChannelAction;
  /** `duplicate`: the event or notice was admitted before, and nothing ran. */
  readonly status: ChannelAdmissionStatus | "duplicate";
  readonly reason?: ChannelAdmission["reason"];
  /** Who the host said the sender is (for `notify`, the caller's identity); absent when nobody was identified. */
  readonly principal?: Pick<Principal, "kind" | "id">;
  /** The journal's operation id, when the admission has one. */
  readonly operationId?: string;
  readonly eventHash?: string;
  readonly conversationHash?: string;
  readonly threadHash?: string;
  /** The sender; absent for `notify`. */
  readonly actorHash?: string;
  readonly eventId?: string;
  readonly externalConversationId?: string;
  readonly threadId?: string;
  readonly externalActorId?: string;
}

/** What one record is about. The fields may be anything: a malformed event is recorded too. */
export type AuditSubject = Partial<
  Pick<ChannelInboundEvent, "connectionId" | "externalConversationId" | "externalActorId" | "threadId" | "eventId">
>;

export interface AdmissionAuditOptions {
  readonly onAdmission?: (record: ChannelAdmissionRecord) => void | Promise<void>;
  readonly auditKey?: ChannelSecretSource;
  readonly auditRawIds?: boolean;
}

export type AdmissionAudit = NonNullable<ReturnType<typeof createAdmissionAudit>>;

export function createAdmissionAudit(options: AdmissionAuditOptions, onFailure: (connectionId: string, message: string) => void) {
  const { onAdmission, auditKey } = options;
  if (onAdmission === undefined) return undefined;
  if (typeof onAdmission !== "function") throw new TypeError("Channel onAdmission must be a function");
  const raw = options.auditRawIds === true;
  if (auditKey === undefined && !raw) throw new ChannelAuditKeyRequiredError();

  // What the authorization step learned about an event, until its outcome is recorded.
  const seen = new WeakMap<object, { readonly action: ChannelAction; readonly principal?: Principal }>();
  let key: Promise<string> | undefined;

  async function resolveKey(source: ChannelSecretSource): Promise<string> {
    key ??= source();
    try {
      const value = await key;
      if (typeof value !== "string" || value.length === 0) throw new Error("The channel audit key is empty");
      return value;
    } catch (error) {
      key = undefined; // the next record asks again
      throw error;
    }
  }

  const clip = (value: unknown): string | undefined => (typeof value === "string" ? value.slice(0, MAX_ID_BYTES) : undefined);

  return {
    /** Called by the authorization step: first with the action, then with the principal the host answered. */
    note(event: object, action: ChannelAction, principal?: Principal): void {
      seen.set(event, { action, ...(principal === undefined ? {} : { principal }) });
    },
    noted: (event: object) => seen.get(event),

    /** Hands one record to the host. Never rejects: a failed key, hash or callback is logged and changes nothing. */
    async record(
      subject: AuditSubject,
      about: { readonly action?: ChannelAction; readonly principal?: Principal } | undefined,
      admission: ChannelAdmission,
    ): Promise<void> {
      const at = new Date().toISOString();
      const connectionId = clip(subject.connectionId) ?? "";
      try {
        const secret = auditKey === undefined ? undefined : await resolveKey(auditKey);
        const hash = (value: unknown): string | undefined =>
          secret === undefined || typeof value !== "string" ? undefined : createHmac("sha256", secret).update(value).digest("hex");
        const fields: ChannelAdmissionRecord = {
          at,
          connectionId,
          action: about?.action,
          status: admission.duplicate === true ? "duplicate" : admission.status,
          reason: admission.reason,
          principal: about?.principal === undefined ? undefined : { kind: about.principal.kind, id: about.principal.id },
          operationId: admission.operationId,
          eventHash: hash(subject.eventId),
          conversationHash: hash(subject.externalConversationId),
          threadHash: hash(subject.threadId),
          actorHash: hash(subject.externalActorId),
          ...(raw
            ? {
                eventId: clip(subject.eventId),
                externalConversationId: clip(subject.externalConversationId),
                threadId: clip(subject.threadId),
                externalActorId: clip(subject.externalActorId),
              }
            : {}),
        };
        await onAdmission(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as typeof fields);
      } catch (error) {
        onFailure(connectionId, (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_BYTES));
      }
    },
  };
}

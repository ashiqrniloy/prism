import type { RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { ApprovalOutcome, Decision, PendingDecision } from "@arnilo/prism";

/** optionId is the SDK kind, so the response maps without a side table. */
export const PERMISSION_OPTIONS = [
  { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
  { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
  { optionId: "reject_always", name: "Reject always", kind: "reject_always" },
] as const;

type PermissionOption = { readonly optionId: string; readonly name: string; readonly kind: (typeof PERMISSION_OPTIONS)[number]["kind"] };

/** The options for one pending decision. No answer releases a held call, so its allow reads "Check again" and has no "always". */
export function permissionOptions(pending: PendingDecision): readonly PermissionOption[] {
  if (pending.heldBy === undefined) return PERMISSION_OPTIONS;
  return PERMISSION_OPTIONS.filter((option) => option.kind !== "allow_always").map((option) =>
    option.kind === "allow_once" ? { ...option, name: "Check again" } : option,
  );
}

const OUTCOMES: Readonly<Record<string, ApprovalOutcome>> = {
  allow_once: "allow_once",
  allow_always: "allow_for_run",
  reject_once: "reject_once",
  reject_always: "reject_for_run",
};

/** Cancelled, an optionId that was not offered, or a client error is `reject_once`. Never an allow. */
export function decisionForPermission(pending: PendingDecision, response: RequestPermissionResponse | undefined): Decision {
  const selected = response?.outcome.outcome === "selected" ? response.outcome.optionId : undefined;
  const offered = permissionOptions(pending).some((option) => option.optionId === selected);
  return { approvalId: pending.approvalId, outcome: (offered && selected && OUTCOMES[selected]) || "reject_once" };
}

import type { AgentEvent, Decision, HostUiRequest, HostUiResponse, PendingDecision, Session } from "@arnilo/prism";
import { decisionForAnswer, pendingFromSuspension, requestForPending } from "@arnilo/prism-hosts/kit";
import type { ResumeAuthority } from "./authority.js";
import { HeadlessError } from "./errors.js";

export type ResumeWhenAnsweredResult =
  | { readonly status: "resumed"; readonly events: AsyncIterable<AgentEvent> }
  | { readonly status: "aborted" | "already_resolved" | "unavailable" };

export interface ResumeWhenAnsweredOptions {
  readonly signal?: AbortSignal;
}

export async function resumeWhenAnswered(
  authority: ResumeAuthority,
  supplied: Pick<Session, "id">,
  pending: readonly PendingDecision[] | undefined,
  options: ResumeWhenAnsweredOptions,
  offer: (
    request: HostUiRequest,
    approvalId: string,
    signal?: AbortSignal,
    accept?: (answer: HostUiResponse, route: string) => boolean,
  ) => Promise<{ answer: HostUiResponse; route: string } | undefined>,
): Promise<ResumeWhenAnsweredResult> {
  const signal = options.signal;
  if (signal?.aborted) return { status: "aborted" };
  const session = await authority.session(supplied.id);
  // The reader handle only collects the answers and closes before the resume, which runs on the authority's own handle.
  try {
    const current = pendingFromSuspension(await session.entries(), authority.runStateBounds)?.pending ?? [];
    if (!current.length) return { status: "already_resolved" };
    // Caller-provided descriptors never supply prompts or schemas; they must match this suspension.
    if (pending && (pending.length !== current.length || pending.some((item, i) => item.approvalId !== current[i]?.approvalId)))
      throw new HeadlessError("stale_decisions");
    const decisions: Decision[] = [];
    for (const item of current) {
      const { request, property } = requestForPending(session.id, item, { selectEnum: true });
      const decide = (answer: HostUiResponse, route: string) =>
        decisionForAnswer(item, answer, {
          onDismiss: "reject",
          dismissReason: `dismissed via ${route}`,
          ...(property ? { property } : {}),
        });
      const response = await offer(request, item.approvalId, signal, (answer, route) => decide(answer, route) !== undefined);
      if (signal?.aborted) return { status: "aborted" };
      if (!response) return { status: "unavailable" };
      const decision = decide(response.answer, response.route);
      if (!decision) return { status: "unavailable" };
      decisions.push(decision);
    }
    if (signal?.aborted) return { status: "aborted" };
    return { status: "resumed", events: authority.resume(session.id, decisions, { signal }) };
  } finally {
    await session.close();
  }
}

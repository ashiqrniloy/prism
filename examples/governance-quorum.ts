/**
 * Quorum approval, network-free: a mock provider, an in-memory approval store, and two scripted approvers.
 *
 * `deploy` needs two leads. The requester's own yes only checks again. One lead is not enough. After the
 * second lead approves, the resumed call runs once, and the audit ledger names both leads and the digest of
 * the arguments they approved.
 *
 * Run: bun examples/governance-quorum.ts
 */
import {
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type PendingDecision,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type Session,
  toolCallContent,
} from "@arnilo/prism";
import governance, {
  type AgentIdentity,
  type ApprovalAuthority,
  type GovernanceApprovalsService,
  type IdentityVerifier,
  type PolicyDecisionStore,
} from "@arnilo/prism-extensions/governance";

const TENANT = "acme";
const person = (id: string): AgentIdentity => ({
  tenantId: TENANT,
  userId: id,
  principal: { kind: "user", id },
  scopes: ["chat"],
  issuedAt: new Date().toISOString(),
  verified: true,
});

/** Stands in for an OIDC verifier: a session's principal is set by the host, an approver must bring a token. */
const APPROVER_TOKENS = new Map([
  ["demo-token-ann", "ann"],
  ["demo-token-bob", "bob"],
]);
const verifier: IdentityVerifier = {
  verify(input) {
    const { principal, metadata } = input as { principal?: { id: string }; metadata?: { bearer?: string } };
    const id = metadata?.bearer ? APPROVER_TOKENS.get(metadata.bearer) : principal?.id;
    if (!id) throw new Error("unknown token");
    return person(id);
  },
};
/** Who holds which approver role. */
const authority: ApprovalAuthority = {
  policyRevision: "2026-12",
  resolveRoles: (identity) => (["ann", "bob"].includes(identity.principal.id) ? [{ role: "lead" }] : []),
};

/** Answer everything that is pending with a yes, as the requester's UI would. Returns what is pending next. */
async function sayYes(session: Session, pending: readonly PendingDecision[]): Promise<readonly PendingDecision[]> {
  let next: readonly PendingDecision[] = [];
  const events: AsyncIterable<AgentEvent> = session.resume(
    pending.map(({ approvalId }) => ({ approvalId, outcome: "allow_once" as const })),
  );
  for await (const event of events) if (event.type === "run.suspended") next = event.interruption.pendingDecisions ?? [];
  return next;
}

export async function demo(): Promise<Record<string, unknown>> {
  const executed: JsonObject[] = [];
  const settled: unknown[] = [];
  let approvals: GovernanceApprovalsService | undefined;
  let audit: { store: PolicyDecisionStore } | undefined;
  let turn = 0;

  const agent = await createAgent({
    id: "governance-quorum",
    model: { provider: "mock", model: "governance-quorum-demo" },
    principal: { kind: "user", id: "alice" },
    slots: { store: createMemorySessionStore() },
    packages: [
      definePackage({
        name: "@prism-example/governance-quorum-host",
        version: "0.0.0",
        requires: { api: 2 },
        setup(prism) {
          prism.providers.register({
            id: "mock",
            async *generate() {
              turn += 1;
              yield turn === 1 ? providerToolCall(toolCallContent("d1", "deploy", { env: "prod" })) : providerTextDelta("done");
              yield providerDone();
            },
          });
          prism.services.provide("identity.verifier", verifier);
          prism.services.provide("governance.approval-authority", authority);
        },
      }),
      governance({
        default: "deny",
        identity: { verifier: "service" },
        audit: { store: "memory" },
        rules: [{ tools: ["deploy"], outcome: "approval", approval: { requirements: [{ role: "lead", quorum: 2 }] } }],
      }),
      definePackage({
        name: "@prism-example/governance-quorum-approvals",
        version: "0.0.0",
        requires: { api: 2 },
        setup(prism) {
          approvals = prism.services.require<GovernanceApprovalsService>("governance.approvals");
          audit = prism.services.consume<{ store: PolicyDecisionStore }>("governance.audit");
          prism.hooks.on("package.event", (event) => {
            if (event.name === "governance.approval.settled") settled.push((event.data as JsonObject).status);
          });
        },
      }),
    ],
    tools: {
      add: [
        {
          name: "deploy",
          effects: ["external"],
          parameters: { type: "object" },
          execute: (args, context) => {
            executed.push(args);
            return { toolCallId: context.toolCallId, name: "deploy", value: "deployed" };
          },
        },
      ],
    },
  });

  try {
    const session = await agent.session({ id: "governance-quorum", create: true });
    let pending = (await session.run("deploy to prod")).pending ?? [];
    const heldReason = pending[0]?.reason;
    const heldBy = pending[0]?.heldBy;

    pending = await sayYes(session, pending);
    const runsAfterRequesterYes = executed.length;

    const [request] = (await approvals?.pending({ tenantId: TENANT, sessionId: session.id })) ?? [];
    if (!approvals || !request) throw new Error("the deploy call has no approval request");
    const sameArguments = request.action.digest === pending[0]?.scope.argumentsHash;
    const votes: string[] = [];
    for (const bearer of APPROVER_TOKENS.keys()) {
      const record = await approvals.decide({
        tenantId: TENANT,
        requestId: request.id,
        role: "lead",
        decision: "approve",
        approver: { metadata: { bearer } },
      });
      votes.push(record.status);
    }

    const stillPending = await sayYes(session, pending);
    const records = await audit?.store.query({ tenantId: TENANT, scope: "tenant" });
    const close = records?.items.find((record) => record.target.kind === "tool_approval");
    return {
      heldBy,
      heldReason,
      runsAfterRequesterYes,
      sameArguments,
      votes,
      settled,
      stillPending: stillPending.length,
      executed,
      closedAs: close?.outcome,
      approvers: close?.evidenceRefs.filter((ref) => ref.startsWith("approver:")),
      digestRecorded: close?.evidenceRefs.includes(`args_sha256:${request.action.digest}`),
    };
  } finally {
    await agent.dispose();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(JSON.stringify(await demo()));
}

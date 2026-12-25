/** Plan 271 Task 7: a quorum rule holds the call until enough verified people approve exactly its arguments. */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type AgentEvent,
  createAgent,
  createMemorySessionStore,
  type Decision,
  definePackage,
  type ExternalToolDecision,
  type HostUi,
  type JsonObject,
  type LoopStrategy,
  loadSuspendedRunEntry,
  type PackageAPI,
  type PendingDecision,
  type Principal,
  type RunOptions,
  type SessionStore,
  toolEffectArgumentsHash,
} from "@arnilo/prism";
import { providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import type { AgentIdentity } from "../identity/index.js";
import governance, {
  type ApprovalAuthority,
  type ApprovalStore,
  createMemoryApprovalStore,
  type GovernanceApprovalsService,
  type GovernanceConfig,
  type GovernanceRule,
  type PolicyApproval,
  type PolicyDecisionRecord,
  type PolicyDecisionStore,
} from "../index.js";
import { testIdentity } from "./run-governed.js";

const PROD: JsonObject = { env: "prod" };
const LEADS: PolicyApproval = { requirements: [{ role: "lead", quorum: 2 }] };
const ONE_LEAD: PolicyApproval = { requirements: [{ role: "lead", quorum: 1 }] };
const quorumRule = (approval: PolicyApproval): GovernanceRule => ({ tools: ["deploy"], outcome: "approval", approval });
const config = (approval: PolicyApproval, more: GovernanceConfig = {}): GovernanceConfig => ({
  default: "allow",
  identity: { verifier: "service" },
  audit: { store: "memory" },
  rules: [quorumRule(approval)],
  ...more,
});

const person = (id: string, overrides: Partial<AgentIdentity> = {}): AgentIdentity =>
  testIdentity({ userId: id, principal: { kind: "user", id }, ...overrides });
/** Who a bearer token belongs to. `alice` asks; `ann`, `bob`, and `cid` are leads; `eve` has no role. */
const PEOPLE: Readonly<Record<string, AgentIdentity>> = {
  "t-alice": person("alice"),
  "t-ann": person("ann"),
  "t-bob": person("bob"),
  "t-cid": person("cid"),
  "t-eve": person("eve"),
  "t-boss": person("boss"),
  "t-other": person("bob", { tenantId: "other" }),
  "t-expired": person("ann", { expiresAt: "2020-01-01T00:00:00.000Z" }),
  // Another agent that acts for alice.
  "t-bot": person("alice", { principal: { kind: "agent", id: "bot" } }),
  // An agent alice sponsors, with no user of its own, and a second principal of ann's.
  "t-helper": person("helper", { principal: { kind: "agent", id: "helper" }, userId: undefined, sponsor: { kind: "user", id: "alice" } }),
  "t-ann-laptop": person("ann", { principal: { kind: "agent", id: "ann-laptop" } }),
  // Agents whose only link to a person is the principal that delegated to them, as `narrowIdentity` returns it.
  "t-alice-child": person("", {
    principal: { kind: "agent", id: "alice-child" },
    userId: undefined,
    delegatedFrom: { kind: "user", id: "alice" },
  }),
  "t-ann-child": person("", {
    principal: { kind: "agent", id: "ann-child" },
    userId: undefined,
    delegatedFrom: { kind: "user", id: "ann" },
  }),
  // Two people without a userId who have the same sponsor.
  "t-dan": person("dan", { userId: undefined, sponsor: { kind: "user", id: "manager" } }),
  "t-fay": person("fay", { userId: undefined, sponsor: { kind: "user", id: "manager" } }),
};
const LEAD_IDS = new Set(["alice", "ann", "bob", "cid", "boss", "bot", "helper", "ann-laptop", "alice-child", "ann-child", "dan", "fay"]);
const authority = (policyRevision = "r1"): ApprovalAuthority => ({
  policyRevision,
  resolveRoles: (identity) => (LEAD_IDS.has(identity.principal.id) ? [{ role: "lead" }, { role: "security" }] : []),
});

/** A session's principal is trusted, because the kernel sets it; a caller of `decide` must bring a token. */
const verify = (input: unknown): AgentIdentity => {
  const { principal, metadata } = input as { readonly principal?: Principal; readonly metadata?: { readonly bearer?: string } };
  const bearer = metadata?.bearer;
  const crowd = bearer?.startsWith("crowd:") ? person(bearer.slice(6)) : undefined;
  const known = bearer !== undefined ? (crowd ?? PEOPLE[bearer]) : principal && person(principal.id, { principal });
  if (!known) throw new Error("no usable token");
  // The requester's sponsor, for the separation test.
  return known.principal.id === "alice" ? { ...known, sponsor: { kind: "user", id: "boss" } } : known;
};

const collect = async (stream: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> => {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
};
const pendingIn = (events: readonly AgentEvent[]): readonly PendingDecision[] =>
  events.flatMap((event) => (event.type === "run.suspended" ? (event.interruption.pendingDecisions ?? []) : []));
const answers = (pending: readonly PendingDecision[], outcome: Decision["outcome"] = "allow_once"): Decision[] =>
  pending.map(({ approvalId }) => ({ approvalId, outcome }));

interface World {
  readonly config: GovernanceConfig;
  readonly sessions?: SessionStore;
  /** Provided as `governance.approval-store`, from a package set up after governance. */
  readonly approvals?: ApprovalStore;
  readonly authority?: ApprovalAuthority | null;
  /** Arguments per model turn; a turn past the list ends the run. */
  readonly calls?: readonly JsonObject[];
  readonly fails?: boolean;
  readonly loop?: LoopStrategy;
  readonly before?: (prism: PackageAPI) => void;
  readonly after?: (prism: PackageAPI) => void;
}

/** One agent of alice's with a `deploy` tool, and a host UI that approves whatever it is asked. */
async function start(world: World) {
  const executed: JsonObject[] = [];
  const prompts: string[] = [];
  const settled: JsonObject[] = [];
  let approvals: GovernanceApprovalsService | undefined;
  let ledger: PolicyDecisionStore | undefined;
  let turn = 0;
  const calls = world.calls ?? [PROD];
  const ui = {
    async request(request: { readonly detail?: string }) {
      prompts.push(request.detail ?? "");
      return { status: "answered", value: true };
    },
  } as unknown as HostUi;
  const agent = await createAgent({
    id: "quorum",
    model: { provider: "mock", model: "m" },
    principal: { kind: "user", id: "alice" },
    host: { ui },
    slots: { store: world.sessions ?? createMemorySessionStore(), ...(world.loop ? { loop: world.loop } : {}) },
    packages: [
      definePackage({
        name: "@test/host",
        version: "0.0.0",
        requires: { api: 2 },
        setup(prism) {
          prism.providers.register({
            id: "mock",
            async *generate() {
              const args = calls[turn];
              turn += 1;
              yield args ? providerToolCall(toolCallContent(`call-${turn}`, "deploy", args)) : providerTextDelta("done");
              yield providerDone();
            },
          });
          prism.services.provide("identity.verifier", { verify });
          if (world.authority !== null) prism.services.provide("governance.approval-authority", world.authority ?? authority());
          world.before?.(prism);
        },
      }),
      governance(world.config),
      definePackage({
        name: "@test/later",
        version: "0.0.0",
        requires: { api: 2 },
        setup(prism) {
          if (world.approvals) prism.services.provide("governance.approval-store", world.approvals);
          approvals = prism.services.consume<GovernanceApprovalsService>("governance.approvals");
          ledger = prism.services.consume<{ store: PolicyDecisionStore }>("governance.audit")?.store;
          prism.hooks.on("package.event", (event) => {
            if (event.name === "governance.approval.settled") settled.push(event.data as JsonObject);
          });
          world.after?.(prism);
        },
      }),
    ],
    tools: {
      add: [
        {
          name: "deploy",
          effects: ["external"],
          parameters: { type: "object" },
          execute: (args: JsonObject, context: { readonly toolCallId: string }) => {
            executed.push(args);
            const base = { toolCallId: context.toolCallId, name: "deploy" };
            return world.fails ? { ...base, error: { message: "deploy failed" } } : { ...base, value: "deployed" };
          },
        },
      ],
    },
  });
  const session = async () => agent.session({ id: "s", create: true });
  const service = (): GovernanceApprovalsService => {
    assert.ok(approvals, "governance.approvals is provided");
    return approvals;
  };
  return {
    agent,
    executed,
    prompts,
    settled,
    service,
    hasService: () => approvals !== undefined,
    run: async (options?: RunOptions) => collect((await session()).stream("go", options)),
    resume: async (pending: readonly PendingDecision[], outcome: Decision["outcome"] = "allow_once", options?: RunOptions) =>
      collect((await session()).resume(answers(pending, outcome), options)),
    resumeWith: async (decisions: readonly Decision[], options?: RunOptions) => collect((await session()).resume(decisions, options)),
    open: () => service().pending({ tenantId: "acme", sessionId: "s" }),
    vote: async (bearer: string, decision: "approve" | "reject" = "approve", role = "lead") => {
      const [request] = await service().pending({ tenantId: "acme", sessionId: "s" });
      assert.ok(request, "a request is open");
      return service().decide({ tenantId: "acme", requestId: request.id, role, decision, approver: { metadata: { bearer } } });
    },
    /** Observers are not awaited by a run, so give their appends a moment. */
    records: async (): Promise<readonly PolicyDecisionRecord[]> => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return (await ledger?.query({ tenantId: "acme", scope: "tenant" }))?.items ?? [];
    },
  };
}

type Started = Awaited<ReturnType<typeof start>>;
const closes = async (world: Started) => (await world.records()).filter((record) => record.target.kind === "tool_approval");
const refusal = (events: readonly AgentEvent[]): string =>
  events.flatMap((event) => (event.type === "tool.completed" && event.status === "blocked" ? [event.reason ?? ""] : [])).join("\n");
const done = (events: readonly AgentEvent[]) => assert.equal(events.at(-1)?.type, "run.completed");
/** The one call that is still held. */
function held(events: readonly AgentEvent[]): readonly PendingDecision[] {
  const pending = pendingIn(events);
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0]?.heldBy, ["@arnilo/prism-extensions/governance"]);
  return pending;
}
const code = (expected: string) => (error: { code?: string }) => {
  assert.equal(error.code, expected);
  return true;
};

describe("governance quorum approvals (plan 271 Task 7)", () => {
  it("quorum_rule_holds_until_two_leads_approve", async () => {
    const world = await start({ config: config(LEADS) });
    let pending = held(await world.run());
    assert.match(pending[0]?.reason ?? "", /waiting for approval by lead \(0 of 2\)/);
    const [request] = await world.open();
    assert.equal(request?.action.digest, pending[0]?.scope.argumentsHash, "bound to what the host is shown");
    assert.equal(request?.action.kind, "tool:deploy");
    assert.deepEqual(request?.subject?.callId, pending[0]?.toolCallId);
    assert.equal(request?.requester.principalId, "alice");
    const day = Date.parse(request?.expiresAt ?? "") - Date.parse(request?.createdAt ?? "");
    assert.ok(Math.abs(day - 86_400_000) < 1000, "24 hours unless the rule says otherwise");

    // The requester's own UI says yes to everything, now and for the run.
    for (const outcome of ["allow_once", "allow_for_run"] as const) pending = held(await world.resume(pending, outcome));
    await world.vote("t-ann");
    await world.vote("t-ann"); // the same person twice is one approval
    pending = held(await world.resume(pending));
    assert.match(pending[0]?.reason ?? "", /lead \(1 of 2\)/);
    assert.deepEqual(world.executed, []);
    assert.deepEqual(world.settled, []);
    assert.equal((await world.open()).length, 1, "checking again opens no second request");
    assert.deepEqual(await closes(world), [], "a check is not recorded as a resolved approval");

    assert.equal((await world.vote("t-bob")).status, "approved");
    assert.deepEqual(world.settled, [
      { requestId: request?.id, toolCallId: pending[0]?.toolCallId, sessionId: "s", runId: request?.subject?.runId, status: "approved" },
    ]);
    done(await world.resume(pending));
    assert.deepEqual(world.executed, [PROD]);
    assert.deepEqual(world.prompts, []);
    const [close, ...rest] = await closes(world);
    assert.deepEqual(rest, []);
    assert.equal(close?.outcome, "allow");
    assert.equal(close?.actor.principalId, "alice");
    assert.deepEqual(close?.evidenceRefs, [
      `tool_call:s/${pending[0]?.toolCallId}`,
      `args_sha256:${toolEffectArgumentsHash(PROD)}`,
      `approval:${request?.id}`,
      "approver:user:ann",
      "approver:user:bob",
    ]);
    await world.agent.dispose();
  });

  it("requester_cannot_approve_with_separation_of_duties", async () => {
    // Separation is on unless the rule turns it off. An agent's user and sponsor count as the requester.
    const world = await start({ config: config(ONE_LEAD) });
    const pending = held(await world.run());
    for (const bearer of ["t-alice", "t-boss", "t-bot", "t-helper"]) {
      await assert.rejects(world.vote(bearer), /separation of duties/, bearer);
    }
    held(await world.resume(pending));
    assert.deepEqual(world.executed, []);
    await world.agent.dispose();

    const open = await start({ config: config({ ...ONE_LEAD, separateFromRequester: false }) });
    const own = held(await open.run());
    await open.vote("t-alice");
    done(await open.resume(own));
    assert.deepEqual(open.executed, [PROD]);
    await open.agent.dispose();
  });

  it("two_principals_of_one_person_are_one_approval", async () => {
    const world = await start({ config: config(LEADS) });
    const pending = held(await world.run());
    await world.vote("t-ann");
    assert.equal((await world.vote("t-ann-laptop")).status, "pending");
    assert.match(held(await world.resume(pending))[0]?.reason ?? "", /lead \(1 of 2\)/);
    assert.deepEqual(world.executed, []);
    assert.equal((await world.vote("t-bob")).status, "approved");
    await world.agent.dispose();
  });

  it("a_principal_and_the_one_that_delegated_to_it_are_one_person", async () => {
    const world = await start({ config: config(LEADS) });
    held(await world.run());
    await assert.rejects(world.vote("t-alice-child"), code("ERR_PRISM_POLICY_AUTHORITY"));
    await world.vote("t-ann");
    assert.equal((await world.vote("t-ann-child")).status, "pending");
    assert.equal((await world.vote("t-bob")).status, "approved");
    await world.agent.dispose();
  });

  it("two_people_with_one_sponsor_are_two_approvals", async () => {
    const world = await start({ config: config(LEADS) });
    held(await world.run());
    assert.equal((await world.vote("t-dan")).status, "pending");
    assert.equal((await world.vote("t-fay")).status, "approved");
    await world.agent.dispose();
  });

  it("someone_with_a_long_id_may_resume_an_approved_call", async () => {
    const world = await start({ config: config(ONE_LEAD) });
    const pending = held(await world.run());
    await world.vote("t-ann");
    done(await world.resumeWith(answers(pending), { principal: { kind: "service", id: `spiffe://acme/${"x".repeat(200)}` } }));
    assert.deepEqual(world.executed, [PROD]);
    await world.agent.dispose();
  });

  it("whoever_resumes_cannot_choose_the_arguments_and_approve_them", async () => {
    const world = await start({ config: config(ONE_LEAD) });
    const [first] = held(await world.run());
    const events = await world.resumeWith(
      [{ approvalId: first?.approvalId ?? "", outcome: "allow_once", modifiedArguments: { env: "bobs-choice" } }],
      { principal: { kind: "user", id: "bob" } },
    );
    assert.match(refusal(events), /only the requester may change the arguments/);
    assert.deepEqual(world.executed, []);
    assert.deepEqual(await world.open(), []);
    await world.agent.dispose();
  });

  it("only_the_requester_or_a_role_holder_may_revoke", async () => {
    for (const bearer of ["t-alice", "t-bob"]) {
      const world = await start({ config: config(ONE_LEAD) });
      const pending = held(await world.run());
      const { id: requestId } = await world.vote("t-ann");
      const revoke = (by: string) => world.service().revoke({ tenantId: "acme", requestId, approver: { metadata: { bearer: by } } });
      await assert.rejects(revoke("t-eve"), code("ERR_PRISM_POLICY_AUTHORITY"));
      assert.equal((await revoke(bearer)).status, "revoked");
      assert.match(refusal(await world.resume(pending)), /approval revoked/);
      const [close] = await closes(world);
      assert.deepEqual(close?.evidenceRefs.slice(3), [`revoked_by:user:${bearer.slice(2)}`, "approver:user:ann"]);
      await world.agent.dispose();
    }
  });

  it("a_call_rewritten_to_need_no_quorum_withdraws_its_request", async () => {
    const world = await start({
      config: config(ONE_LEAD, { rules: [{ ...quorumRule(ONE_LEAD), when: [{ arg: "/env", equals: "prod" }] }] }),
      before: (prism) => prism.hooks.on("tool.call", ({ args }) => (args.env === "prod" ? { rewrite: { env: "staging" } } : undefined)),
    });
    done(await world.run());
    assert.deepEqual(world.executed, [{ env: "staging" }]);
    assert.deepEqual(await closes(world), [], "the call never needed the approval"); // also waits for the observers
    assert.deepEqual(await world.open(), []);
    await world.agent.dispose();
  });

  it("rejected_quorum_denies_on_resume", async () => {
    const world = await start({ config: config(LEADS) });
    const pending = held(await world.run());
    await world.vote("t-ann");
    assert.equal((await world.vote("t-bob", "reject")).status, "rejected");
    assert.equal(world.settled[0]?.status, "rejected");
    await assert.rejects(world.vote("t-cid"), /a request is open/);
    const events = await world.resume(pending);
    done(events);
    assert.match(refusal(events), /approval rejected/);
    assert.deepEqual(world.executed, []);
    const [close, ...rest] = await closes(world);
    assert.deepEqual(rest, []);
    assert.equal(close?.outcome, "deny");
    assert.deepEqual(close?.evidenceRefs.slice(3), ["approver:user:ann", "rejected_by:user:bob"]);
    await world.agent.dispose();
  });

  it("revoked_and_expired_requests_deny", async () => {
    const world = await start({ config: config(ONE_LEAD) });
    const pending = held(await world.run());
    const { id } = await world.vote("t-ann");
    const revoke = (bearer: string) => world.service().revoke({ tenantId: "acme", requestId: id, approver: { metadata: { bearer } } });
    await assert.rejects(revoke("nobody"), code("ERR_PRISM_POLICY_AUTHORITY"));
    assert.equal((await revoke("t-bob")).status, "revoked", "an approval that was not used yet can be withdrawn");
    assert.match(refusal(await world.resume(pending)), /approval revoked/);
    assert.deepEqual(world.executed, []);
    await world.agent.dispose();

    const late = await start({ config: config({ ...ONE_LEAD, expiresInMs: 300 }) });
    const waiting = held(await late.run());
    await late.vote("t-ann");
    await new Promise((resolve) => setTimeout(resolve, 320));
    assert.deepEqual(await late.open(), []);
    assert.match(refusal(await late.resume(waiting)), /approval expired/);
    assert.deepEqual(late.executed, []);
    await late.agent.dispose();
  });

  it("rewritten_arguments_after_approval_are_denied_by_digest", async () => {
    // Changed by the host that resumes.
    const world = await start({ config: config(ONE_LEAD) });
    const [first] = held(await world.run());
    await world.vote("t-ann");
    const events = await world.resumeWith([
      { approvalId: first?.approvalId ?? "", outcome: "allow_once", modifiedArguments: { env: "prod", force: true } },
    ]);
    assert.match(refusal(events), /ERR_PRISM_POLICY_DIGEST_MISMATCH/);
    assert.deepEqual(world.executed, []);
    assert.deepEqual(
      (await closes(world)).map((record) => record.outcome),
      ["deny"],
    );
    await world.agent.dispose();

    // Changed by another package's gate that starts to rewrite after the approval.
    let rewriting = false;
    const other = await start({
      config: config(ONE_LEAD),
      after: (prism) => prism.hooks.on("tool.call", ({ args }) => (rewriting ? { rewrite: { ...args, force: true } } : undefined)),
    });
    const pending = held(await other.run());
    await other.vote("t-ann");
    rewriting = true;
    assert.match(refusal(await other.resume(pending)), /ERR_PRISM_POLICY_DIGEST_MISMATCH/);
    assert.deepEqual(other.executed, []);
    await other.agent.dispose();
  });

  it("changed_arguments_before_approval_need_a_new_request", async () => {
    const world = await start({ config: config(LEADS) });
    const [first] = held(await world.run());
    await world.vote("t-ann");
    const changed = { env: "staging" };
    const pending = held(
      await world.resumeWith([{ approvalId: first?.approvalId ?? "", outcome: "allow_once", modifiedArguments: changed }]),
    );
    const open = await world.open();
    assert.deepEqual(
      open.map((request) => [request.action.digest, request.decisions.length]),
      [[toolEffectArgumentsHash(changed), 0]],
      "ann's vote was for other arguments",
    );
    await world.vote("t-ann");
    await world.vote("t-bob");
    done(await world.resume(pending));
    assert.deepEqual(world.executed, [changed]);
    await world.agent.dispose();
  });

  it("consumed_approval_does_not_release_a_second_call", async () => {
    // The model repeats the very same call, after a success and after a failure.
    for (const fails of [false, true]) {
      const world = await start({ config: config(ONE_LEAD), calls: [PROD, PROD], fails });
      const pending = held(await world.run());
      await world.vote("t-ann");
      const again = held(await world.resume(pending, "allow_for_run"));
      assert.equal(world.executed.length, 1);
      held(await world.resume(again));
      assert.equal(world.executed.length, 1);
      assert.equal((await world.open()).length, 1, "the second call has its own request");
      await world.agent.dispose();
    }
  });

  it("approval_rule_without_authority_service_fails_create_agent", async () => {
    await assert.rejects(start({ config: config(LEADS), authority: null }), code("missing_service"));
    const invalid = async (bad: GovernanceConfig, path: string) =>
      assert.rejects(start({ config: bad }), (error: { code?: string; path?: string }) => {
        assert.deepEqual([error.code, error.path], ["config_invalid", path]);
        return true;
      });
    await invalid(config(LEADS, { identity: undefined }), "/rules/0/approval");
    await invalid(config(LEADS, { rules: [{ tools: ["deploy"], outcome: "allow", approval: LEADS }] }), "/rules/0/approval");
    await invalid(config(LEADS, { opa: { url: "https://opa.internal" } }), "/rules/0/approval");
    await invalid(config(LEADS, { rules: [{ on: "run", outcome: "approval", approval: LEADS }] }), "/rules/0/approval");
    const twice = { requirements: [...LEADS.requirements, { role: "lead", quorum: 1 }] };
    await invalid(config(twice), "/rules/0/approval");
  });

  it("decide_verifies_the_approver_identity", async () => {
    const world = await start({ config: config(ONE_LEAD) });
    held(await world.run());
    for (const bearer of ["nobody", "t-other", "t-expired", "t-eve"]) {
      await assert.rejects(world.vote(bearer), code("ERR_PRISM_POLICY_AUTHORITY"), bearer);
    }
    // The verifier trusts a session's principal, so one the caller made up must not reach it.
    const [request] = await world.open();
    const spoofed = { metadata: {}, principal: { kind: "user", id: "bob" } } as { metadata: Record<string, unknown> };
    const vote = { tenantId: "acme", requestId: request?.id ?? "", role: "lead", decision: "approve", approver: spoofed } as const;
    await assert.rejects(world.service().decide(vote), code("ERR_PRISM_POLICY_AUTHORITY"));
    await assert.rejects(world.service().revoke(vote), code("ERR_PRISM_POLICY_AUTHORITY"));
    // Another tenant's person cannot reach the request at all.
    await assert.rejects(
      world.service().decide({ ...vote, tenantId: "other", approver: { metadata: { bearer: "t-other" } } }),
      code("ERR_PRISM_POLICY_OWNERSHIP"),
    );
    assert.equal((await world.open())[0]?.decisions.length, 0);
    await world.agent.dispose();
  });

  it("plain_approval_close_records_digest_and_resolver", async () => {
    // The host UI answers inline as alice; without `approval` one answer is enough.
    const world = await start({ config: config(LEADS, { rules: [{ tools: ["deploy"], outcome: "approval" }] }) });
    done(await world.run());
    assert.deepEqual(world.executed, [PROD]);
    assert.equal(world.hasService(), false);
    const [close, ...rest] = await closes(world);
    assert.deepEqual(rest, []);
    assert.deepEqual(close?.resolvedBy, { kind: "user", id: "alice" });
    assert.deepEqual(close?.evidenceRefs.slice(1), [`args_sha256:${toolEffectArgumentsHash(PROD)}`, "approver:user:alice"]);
    assert.doesNotMatch(JSON.stringify(await world.records()), /prod/, "the digest, never the arguments");
    await world.agent.dispose();
  });

  it("a_large_quorum_still_closes_with_a_bounded_record", async () => {
    const crowd = Array.from({ length: 20 }, (_, index) => `lead-${index}`);
    const world = await start({
      config: config({ requirements: [{ role: "lead", quorum: crowd.length }] }),
      authority: { policyRevision: "r1", resolveRoles: () => [{ role: "lead" }] },
    });
    const pending = held(await world.run());
    for (const id of crowd) await world.vote(`crowd:${id}`);
    done(await world.resume(pending));
    assert.deepEqual(world.executed, [PROD]);
    const [close] = await closes(world);
    assert.equal(close?.outcome, "allow");
    assert.equal(close?.evidenceRefs.length, 16, "the ledger's own limit");
    assert.match(close?.evidenceRefs[2] ?? "", /^approval:/);
    await world.agent.dispose();
  });

  it("two_leads_vote_at_once", async () => {
    // A slow authority makes both votes start from the same revision.
    const slow: ApprovalAuthority = {
      policyRevision: "r1",
      async resolveRoles(identity, request) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return authority().resolveRoles(identity, request);
      },
    };
    const world = await start({ config: config(LEADS), authority: slow });
    const pending = held(await world.run());
    const votes = await Promise.all([world.vote("t-ann"), world.vote("t-bob")]);
    assert.deepEqual(votes.map((record) => record.status).sort(), ["approved", "pending"]);
    assert.equal(world.settled.length, 1, "settled once");
    done(await world.resume(pending));
    assert.deepEqual(world.executed, [PROD]);
    await world.agent.dispose();
  });

  it("a_new_process_finds_the_votes_in_the_store", async () => {
    const shared = { sessions: createMemorySessionStore(), approvals: createMemoryApprovalStore({ authority: authority() }) };
    const first = await start({ config: config(LEADS), ...shared });
    held(await first.run());
    await first.vote("t-ann");
    await first.agent.dispose();

    // The next process ends the run instead of calling the tool again: its provider starts from the top.
    const second = await start({ config: config(LEADS), calls: [], ...shared });
    const session = await second.agent.session({ id: "s" });
    const [stored] = await second.open();
    assert.equal(stored?.decisions.length, 1);
    const entry = await loadSuspendedRunEntry(shared.sessions, "s");
    const waiting = entry?.state.pendingCalls?.map(({ approvalId }) => ({ approvalId, outcome: "allow_once" as const })) ?? [];
    const pending = held(await collect(session.resume(waiting)));
    await second.vote("t-bob");
    done(await second.resume(pending));
    assert.deepEqual(second.executed, [PROD]);
    assert.deepEqual(
      (await closes(second)).map((record) => record.outcome),
      ["allow"],
    );
    await second.agent.dispose();
  });

  it("raised_requirements_ask_again", async () => {
    for (const change of ["rule", "revision"] as const) {
      const sessions = createMemorySessionStore();
      const rules = { current: authority("r1") };
      const live: ApprovalAuthority = {
        get policyRevision() {
          return rules.current.policyRevision;
        },
        resolveRoles: (identity, request) => rules.current.resolveRoles(identity, request),
      };
      const approvals = createMemoryApprovalStore({ authority: live });
      const before = await start({ config: config(ONE_LEAD), sessions, approvals, authority: live });
      const pending = held(await before.run());
      await before.vote("t-ann");
      await before.agent.dispose();
      if (change === "revision") rules.current = authority("r2");
      const after = await start({ config: config(change === "rule" ? LEADS : ONE_LEAD), calls: [], sessions, approvals, authority: live });
      const again = held(await after.resume(pending));
      const open = await after.open();
      assert.deepEqual(
        open.map((request) => request.decisions.length),
        [0],
        "a new request, with no votes",
      );
      assert.deepEqual(after.executed, []);
      if (change === "rule") await after.vote("t-ann");
      await after.vote("t-bob");
      done(await after.resume(again));
      assert.deepEqual(after.executed, [PROD]);
      await after.agent.dispose();
    }
  });

  it("dropping_the_last_quorum_rule_does_not_release_a_held_call", async () => {
    for (const next of [config(LEADS, { mode: "observe" }), config(LEADS, { rules: [] })]) {
      const sessions = createMemorySessionStore();
      const before = await start({ config: config(LEADS), sessions });
      const pending = held(await before.run());
      await before.agent.dispose();
      const after = await start({ config: next, calls: [], sessions });
      await assert.rejects(after.resume(pending), /fingerprint mismatch/);
      assert.deepEqual(after.executed, []);
      await after.agent.dispose();
    }
  });

  it("another_packages_rewrite_is_what_gets_approved", async () => {
    const rewritten = { env: "prod", region: "eu" };
    const world = await start({
      config: config(ONE_LEAD),
      before: (prism) => prism.hooks.on("tool.call", ({ args }) => (args.region ? undefined : { rewrite: { ...args, region: "eu" } })),
    });
    const pending = held(await world.run());
    const open = await world.open();
    assert.deepEqual(
      open.map((request) => request.action.digest),
      [toolEffectArgumentsHash(rewritten)],
      "the request for the first gate round is withdrawn",
    );
    await world.vote("t-ann");
    done(await world.resume(pending));
    assert.deepEqual(world.executed, [rewritten]);
    await world.agent.dispose();
  });

  it("another_packages_ask_does_not_use_up_the_approval", async () => {
    let asking = false;
    const world = await start({
      config: config(ONE_LEAD),
      after: (prism) => prism.hooks.on("tool.call", () => (asking ? { ask: "also ask the user" } : undefined)),
    });
    const pending = held(await world.run());
    await world.vote("t-ann");
    asking = true;
    // Not interactive: the new ask suspends the approved call once more, now with nobody holding it.
    const asked = pendingIn(await world.resume(pending, "allow_once", { interactive: false }));
    assert.equal(asked[0]?.heldBy, undefined);
    assert.deepEqual(world.executed, []);
    done(await world.resume(asked));
    assert.deepEqual(world.executed, [PROD]);
    assert.equal((await closes(world)).filter((record) => record.evidenceRefs.some((ref) => ref.startsWith("approval:"))).length, 1);
    await world.agent.dispose();
  });

  it("another_packages_ask_is_answered_after_the_hold_and_is_not_recorded_as_the_approval", async () => {
    const world = await start({
      config: config(ONE_LEAD),
      after: (prism) => prism.hooks.on("tool.call", () => ({ ask: "also ask the user" })),
    });
    const events = await world.resume(held(await world.run()));
    const pending = held(events);
    assert.deepEqual(world.prompts, [], "the host is asked once the call is free");
    assert.deepEqual(await closes(world), []);
    await world.vote("t-ann");
    const last = await world.resume(pending);
    done(last);
    assert.equal(world.prompts.length, 1);
    assert.ok(last.some((event) => event.type === "decision.resolved"));
    assert.deepEqual(world.executed, [PROD]);
    const [close, ...rest] = await closes(world);
    assert.deepEqual(rest, []);
    assert.equal(close?.reason, "approval quorum met");
    await world.agent.dispose();
  });

  it("revoked_between_the_gate_and_the_tool_does_not_run", async () => {
    let requestId = "";
    let world: Started | undefined;
    world = await start({
      config: config(ONE_LEAD),
      before: (prism) =>
        prism.hooks.on("tool.execute", async (payload, next) => {
          await world?.service().revoke({ tenantId: "acme", requestId, approver: { metadata: { bearer: "t-bob" } } });
          return next(payload);
        }),
    });
    const pending = held(await world.run());
    requestId = (await world.vote("t-ann")).id;
    done(await world.resume(pending));
    assert.deepEqual(world.executed, []);
    assert.deepEqual(
      (await closes(world)).map((record) => record.outcome),
      ["deny"],
    );
    await world.agent.dispose();
  });

  it("host_reject_withdraws_the_request", async () => {
    const world = await start({ config: config(LEADS) });
    const pending = held(await world.run());
    await world.vote("t-ann");
    done(await world.resume(pending, "reject_once"));
    const [close, ...rest] = await closes(world);
    assert.deepEqual(rest, []);
    assert.equal(close?.outcome, "deny");
    assert.deepEqual(close?.resolvedBy, { kind: "user", id: "alice" });
    assert.deepEqual(await world.open(), [], "leads are no longer asked");
    await world.agent.dispose();

    const headless = await start({ config: config(LEADS) });
    assert.match(refusal(await headless.run({ approvals: "deny" })), /non_interactive.*waiting for approval by lead/);
    assert.deepEqual(
      (await closes(headless)).map((record) => record.outcome),
      ["deny"],
    );
    assert.deepEqual(await headless.open(), []);
    await headless.agent.dispose();
  });

  it("whoever_resumes_does_not_become_the_requester", async () => {
    const sessions = createMemorySessionStore();
    const approvals = createMemoryApprovalStore({ authority: authority() });
    const before = await start({ config: config(ONE_LEAD), sessions, approvals });
    const pending = held(await before.run());
    await before.agent.dispose();
    // Bob resumes after the rule was raised, so a new request is opened in his run.
    const after = await start({ config: config(LEADS), calls: [], sessions, approvals });
    held(await after.resume(pending, "allow_once", { principal: { kind: "user", id: "bob" } }));
    assert.equal((await after.open())[0]?.requester.principalId, "alice");
    await assert.rejects(after.vote("t-alice"), /separation of duties/);
    await after.agent.dispose();
  });

  it("observing_creates_no_request_and_holds_nothing", async () => {
    let created = 0;
    const store = createMemoryApprovalStore({ authority: authority() });
    const approvals: ApprovalStore = {
      ...store,
      create: (input) => {
        created += 1;
        return store.create(input);
      },
    };
    for (const observed of [config(LEADS, { mode: "observe" }), config(LEADS, { rules: [{ ...quorumRule(LEADS), observe: true }] })]) {
      const world = await start({ config: observed, approvals, authority: null });
      done(await world.run());
      assert.deepEqual(world.executed, [PROD]);
      assert.equal(world.hasService(), false);
      const shadow = (await world.records()).filter((record) => record.enforced === false);
      assert.deepEqual(
        shadow.map((record) => record.outcome),
        ["approval"],
      );
      await world.agent.dispose();
    }
    assert.equal(created, 0);
  });

  it("a_store_that_drops_the_subject_denies", async () => {
    const store = createMemoryApprovalStore({ authority: authority() });
    const approvals: ApprovalStore = { ...store, create: ({ subject: _subject, ...input }) => store.create(input) };
    const world = await start({ config: config(LEADS), approvals });
    assert.match(refusal(await world.run()), /the approval check failed/);
    assert.deepEqual(world.executed, []);
    assert.match(JSON.stringify(world.agent.inspect().statusNotes), /must keep the request's subject/);
    await world.agent.dispose();
  });

  it("external_agents_own_tool_waits_for_the_quorum", async () => {
    const decisions: ExternalToolDecision[] = [];
    let args: JsonObject = PROD;
    let asks = 1;
    /** A driver whose vendor runs `shell` itself and only asks first. */
    const loop: LoopStrategy = {
      name: "driver",
      revision: "1",
      snapshot: () => null,
      restore: () => {},
      run: async (run) => {
        for (let index = 0; index < asks; index += 1) {
          decisions.push(await run.ask({ toolCallId: "v1", name: "shell", args, effects: ["execute"] }));
        }
      },
    };
    const world = await start({ config: config(ONE_LEAD, { rules: [{ ...quorumRule(ONE_LEAD), tools: ["shell"] }] }), loop });
    let pending = held(await world.run());
    pending = held(await world.resume(pending));
    assert.equal(JSON.stringify(decisions).includes('"allow":true'), false);
    assert.equal((await world.open()).length, 1);
    await world.vote("t-ann");
    decisions.length = 0;
    asks = 2;
    // The replay spends the approval, the agent's own ask then passes once, and a second ask is a new request.
    held(await world.resume(pending));
    assert.deepEqual(decisions, [{ allow: true }, { allow: false, reason: "approval_pending" }]);
    assert.deepEqual(
      (await closes(world)).map((record) => record.outcome),
      ["allow"],
    );
    await world.agent.dispose();

    // Approved while the agent's process is still running: it asks again, and the approval is spent at the gate.
    decisions.length = 0;
    let live: Started | undefined;
    const retrying: LoopStrategy = {
      ...loop,
      run: async (run) => {
        const ask = () => run.ask({ toolCallId: "v1", name: "shell", args, effects: ["execute"] });
        decisions.push(await ask());
        await live?.vote("t-ann");
        args = { env: "prod", force: true };
        decisions.push(await ask());
        args = PROD;
        decisions.push(await ask(), await ask());
      },
    };
    live = await start({ config: config(ONE_LEAD, { rules: [{ ...quorumRule(ONE_LEAD), tools: ["shell"] }] }), loop: retrying });
    await live.run();
    assert.deepEqual(
      decisions.map((decision) => "allow" in decision && decision.allow),
      [false, false, true, false],
      "other arguments are not covered, and one approval is one call",
    );
    await live.agent.dispose();
  });

  /** A driver whose vendor makes these `ask`s, each time under the call id `v1`. */
  const vendor = (asks: () => readonly string[], decisions: ExternalToolDecision[]): LoopStrategy => ({
    name: "driver",
    revision: "1",
    snapshot: () => null,
    restore: () => {},
    run: async (run) => {
      for (const name of asks()) decisions.push(await run.ask({ toolCallId: "v1", name, args: PROD, effects: ["execute"] }));
    },
  });

  it("external_agents_approval_does_not_release_another_tool", async () => {
    const decisions: ExternalToolDecision[] = [];
    let name = "shell";
    const dbas: PolicyApproval = { requirements: [{ role: "dba", quorum: 5 }] };
    const rules: GovernanceRule[] = [
      { tools: ["shell"], outcome: "approval", approval: ONE_LEAD },
      { tools: ["delete_db"], outcome: "approval", approval: dbas },
    ];
    const world = await start({ config: config(ONE_LEAD, { rules }), loop: vendor(() => [name], decisions) });
    const pending = held(await world.run());
    await world.vote("t-ann");
    name = "delete_db";
    held(await world.resume(pending));
    assert.deepEqual(decisions.at(-1), { allow: false, reason: "approval_pending" });
    assert.deepEqual(
      (await world.open()).map((request) => [request.action.kind, request.requirements]),
      [["tool:delete_db", dbas.requirements]],
    );
    await world.agent.dispose();
  });

  it("external_agents_refused_call_is_closed_once", async () => {
    const decisions: ExternalToolDecision[] = [];
    let asks = ["shell"];
    const rules: GovernanceRule[] = [{ tools: ["shell"], outcome: "approval", approval: ONE_LEAD }];
    const world = await start({ config: config(ONE_LEAD, { rules }), loop: vendor(() => asks, decisions) });
    const pending = held(await world.run());
    await world.vote("t-ann", "reject");
    asks = ["shell", "shell", "shell"];
    await world.resume(pending);
    assert.deepEqual(decisions.slice(1), Array(3).fill({ allow: false, reason: "shell denied: approval rejected" }));
    assert.equal((await closes(world)).length, 1);
    await world.agent.dispose();
  });

  it("external_agents_rewritten_call_is_matched_on_the_second_round", async () => {
    const decisions: ExternalToolDecision[] = [];
    const loop: LoopStrategy = {
      name: "driver",
      revision: "1",
      snapshot: () => null,
      restore: () => {},
      run: async (run) => {
        decisions.push(await run.ask({ toolCallId: "v1", name: "shell", args: PROD, effects: ["execute"] }, { rewrite: true }));
      },
    };
    const world = await start({
      config: config(ONE_LEAD, { rules: [{ ...quorumRule(ONE_LEAD), tools: ["shell"] }] }),
      loop,
      before: (prism) => prism.hooks.on("tool.call", ({ args }) => (args.region ? undefined : { rewrite: { ...args, region: "eu" } })),
    });
    const pending = held(await world.run());
    const digest = pending[0]?.scope.argumentsHash;
    const request = (await world.open()).find((open) => open.action.digest === digest);
    await world.service().decide({
      tenantId: "acme",
      requestId: request?.id ?? "",
      role: "lead",
      decision: "approve",
      approver: { metadata: { bearer: "t-ann" } },
    });
    done(await world.resume(pending));
    assert.deepEqual(decisions.at(-1), { allow: true, args: { env: "prod", region: "eu" } });
    await world.agent.dispose();
  });

  it("cedar_requirements_hold_the_call", async () => {
    const deploy = 'permit(principal, action == Prism::Action::"tool:deploy", resource)';
    const policies = `@id("leads") @outcome("approval") @requirements("lead:1") ${deploy};
      @id("prod") @outcome("approval") @requirements("lead:2, security:1") ${deploy}
        when { context.arguments has "/env" && context.arguments["/env"] == "prod" };`;
    const cedar = { default: "deny" as const, rules: [], cedar: { policies, input: { arguments: ["/env"] } } };
    const world = await start({ config: config(LEADS, cedar) });
    const pending = held(await world.run());
    const [request] = await world.open();
    assert.deepEqual(
      [...(request?.requirements ?? [])].sort((a, b) => a.role.localeCompare(b.role)),
      [
        { role: "lead", quorum: 2 },
        { role: "security", quorum: 1 },
      ],
    );
    assert.equal(request?.separateFromRequester, true);
    await world.vote("t-ann");
    await world.vote("t-bob");
    held(await world.resume(pending));
    await world.vote("t-bob", "approve", "security");
    assert.equal(world.executed.length, 0);
    await world.agent.dispose();

    await assert.rejects(start({ config: config(LEADS, { ...cedar, identity: undefined }) }), code("config_invalid"));
    await assert.rejects(start({ config: config(LEADS, cedar), authority: null }), code("missing_service"));
    await assert.rejects(start({ config: config(LEADS, { ...cedar, rules: [quorumRule(LEADS)] }) }), code("config_invalid"));
  });
});

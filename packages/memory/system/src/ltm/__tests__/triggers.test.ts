/**
 * Plan 220 Task 4: conditioned responses. Escalate-only triggers (an ask or a tail line, never an allow, deny, rewrite
 * or respond, never a throw), who may author one, candidate triggers that only remind, pairing and extinction, the
 * bounded literal matcher, and acquisition from a user statement, a lesson and Rehearsal.
 */
import { describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ContextDraft,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type HookContext,
  type HostUi,
  type HostUiRequest,
  type HostUiResponse,
  type JsonObject,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionContext,
  type SessionEntry,
} from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import {
  createHashEmbedder,
  createMemoryVectorStore,
  type Memory,
  MemoryValidationError,
  type VectorScanMetadataQuery,
} from "@arnilo/prism-memory-system/core";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import memorySystem, { createLongTermMemory, createMemory } from "../../index.js";
import { resolveMemoryFabricConfig } from "../config.js";
import { createFabricCitationTracker, createFabricContext } from "../context.js";
import { captureAndConfirmRule } from "../delivery/rules.js";
import { createFabricTriggers, decideTriggerToolCall, type FabricTriggers } from "../delivery/triggers.js";
import { createFabricLifecycle } from "../lifecycle/index.js";
import { createLtmRehearsalPort, type RehearsalWriteInput } from "../rehearsal-write.js";
import {
  captureTrigger,
  effectiveResponse,
  type MemoryTriggerInput,
  type MemoryTriggerResponse,
  resolveFabricTriggersOptions,
  TriggerOriginError,
  triggerStrength,
} from "../triggers.js";
import {
  boundedGlobMatches,
  boundedGlobProblem,
  errorSignature,
  type MemoryTriggerCue,
  triggerCueMatches,
  validateTriggerCue,
} from "../triggers-match.js";
import { parseMemoryNoteMetadata } from "../types.js";

function harness(options: Parameters<typeof resolveFabricTriggersOptions>[0] = true) {
  const store = createMemoryVectorStore();
  const project = createMemory({
    tenantId: "prism",
    resourceId: "projects/demo--01234567",
    threadId: "default",
    embedder: createHashEmbedder({ dimensions: 8 }),
    vectorStore: store,
  });
  const fabric = createLongTermMemory({
    memory: project,
    scopes: [{ level: "project", memory: project }],
    consolidate: false,
    vectorStore: store,
    lifecycle: resolveMemoryFabricConfig({}).lifecycle,
  });
  let scans = 0;
  const resolved = resolveFabricTriggersOptions(options);
  assert.ok(resolved);
  const triggers = createFabricTriggers({
    scopes: [{ level: "project", memory: project }],
    options: resolved,
    scanMetadata: (query: VectorScanMetadataQuery) => {
      scans += 1;
      return store.scanMetadata!(query);
    },
  });
  const lifecycle = createFabricLifecycle(project);
  return { project, fabric, triggers, lifecycle, scans: () => scans, options: resolved };
}

const FORCE_PUSH: MemoryTriggerInput = {
  cue: { on: "tool.call", match: { tool: "bash", args: "git push*--force*" } },
  response: "require-approval",
  origin: "user",
};

async function seed(
  h: ReturnType<typeof harness>,
  trigger: MemoryTriggerInput = FORCE_PUSH,
  options: { readonly verified?: boolean; readonly content?: string } = {},
) {
  const note = await h.fabric.remember(
    { kind: "trigger", content: options.content ?? "Force-push rewrote shared history; confirm first.", trigger },
    { status: "candidate", ...(trigger.origin === "sleep" ? { generatedBy: "sleep" as const } : {}) },
  );
  if (options.verified !== false) assert.equal(await h.lifecycle.verify(note.id), true);
  h.triggers.invalidate();
  return note.id;
}

async function metadataOf(memory: Memory, id: string) {
  const row = await memory.getEntry(id);
  assert.ok(row, `note ${id} exists`);
  return { metadata: parseMemoryNoteMetadata(row.metadata)!, status: row.metadata?.status };
}

const pushCall = (callId: string, command = "git push origin main --force") => ({ callId, tool: "bash", args: { command } });
const finished = (callId: string) => ({ callId, tool: "bash", status: "finished", failed: false });
const failure = (callId: string, text = "fatal: rejected non-fast-forward at 3f9a2c1d") => ({
  callId,
  tool: "bash",
  status: "error",
  failed: true,
  errorText: text,
});

describe("conditioned responses (plan 220 Task 4)", () => {
  it("require_approval_trigger_returns_ask_only", async () => {
    const h = harness();
    const id = await seed(h);
    const decision = await h.triggers.onToolCall("s1", pushCall("c1"));
    expect(decision).toEqual({ ask: `memory trigger [${id}]: Force-push rewrote shared history; confirm first.` });
    expect(Object.keys(decision!)).toEqual(["ask"]);
    // The gate's second round on the same call re-reads the decision, and does not count a second fire.
    expect(await h.triggers.onToolCall("s1", pushCall("c1"))).toEqual(decision);
    // A call the glob does not match, and a different tool, abstain.
    expect(await h.triggers.onToolCall("s1", pushCall("c2", "git push origin main"))).toBeUndefined();
    expect(await h.triggers.onToolCall("s1", { callId: "c3", tool: "read", args: { path: "git push --force" } })).toBeUndefined();
    // The fire also leaves a tail line, so the text survives when another package's ask wins the confirm.
    const block = await h.triggers.render("s1", { turnKey: "u1", text: "push it" });
    expect(block).toBeUndefined(); // a new turn starts empty: the fire belonged to the previous turn.
    await h.triggers.onToolCall("s1", pushCall("c4"));
    const fired = await h.triggers.render("s1", { turnKey: "u1", text: "push it" });
    assert.ok(fired);
    expect(fired.lines.at(-1)).toBe(
      `- [${id}] approval asked (before bash matching git push*--force*): Force-push rewrote shared history; confirm first.`,
    );
    // The index is one scan per write version: no store query per call.
    expect(h.scans()).toBe(1);
  });

  it("trigger_cannot_allow_deny_rewrite_or_respond", async () => {
    // Every response, status and allow cap: a decision is `{ ask }` or nothing.
    for (const allow of [undefined, ["remind", "suggest"], ["remind"]] as const) {
      const h = harness(allow === undefined ? true : { allow: [...allow] });
      for (const response of ["remind", "suggest", "require-approval"] as const)
        for (const verified of [true, false])
          await seed(
            h,
            { cue: { on: "tool.call", match: { args: "*deploy*" } }, response, origin: "user" },
            { verified, content: `${response} ${verified}` },
          );
      for (let call = 0; call < 6; call += 1) {
        const decision = await h.triggers.onToolCall(`s-${call}`, { callId: `c${call}`, tool: "bash", args: { command: "deploy now" } });
        if (decision === undefined) continue;
        expect(Object.keys(decision)).toEqual(["ask"]);
        expect(allow === undefined).toBe(true);
      }
    }
    // The hook's guard reduces anything else to nothing: allow, deny, rewrite, respond, a fault.
    const faults: unknown[] = [];
    const guard = (value: unknown) =>
      decideTriggerToolCall(
        async () => value,
        (error) => faults.push(error),
      );
    expect(await guard("allow")).toBeUndefined();
    expect(await guard({ deny: "no" })).toBeUndefined();
    expect(await guard({ rewrite: { command: "ls" } })).toBeUndefined();
    expect(await guard({ respond: { toolCallId: "x", name: "bash", value: 1 } })).toBeUndefined();
    expect(await guard({ deny: "no", ask: "why" })).toEqual({ ask: "why" });
    expect(faults).toEqual([]);
    // The ladder: a candidate only reminds; a capped response steps down, never up.
    expect(effectiveResponse("require-approval", false, ["remind", "suggest", "require-approval"])).toBe("remind");
    expect(effectiveResponse("require-approval", true, ["remind", "suggest"])).toBe("suggest");
    expect(effectiveResponse("remind", true, ["suggest", "require-approval"] as MemoryTriggerResponse[])).toBeUndefined();
  });

  it("trigger_handler_fault_abstains_never_denies", async () => {
    const faults: unknown[] = [];
    expect(
      await decideTriggerToolCall(
        async () => {
          throw new Error("store gone");
        },
        (error) => faults.push(error),
      ),
    ).toBeUndefined();
    expect(faults).toHaveLength(1);
    // A context.build fault leaves the block out and never fails the request.
    const broken = {
      render: async () => {
        throw new Error("index gone");
      },
      invalidate() {},
      forget() {},
    } as unknown as FabricTriggers;
    const h = harness();
    const seen: unknown[] = [];
    const projection = createFabricContext(
      h.project,
      h.fabric.recall,
      false,
      {},
      undefined,
      createFabricCitationTracker(),
      undefined,
      undefined,
      undefined,
      [h.project],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { delivery: broken, fault: (error) => seen.push(error) },
    );
    const entries = [
      { id: "u1", kind: "message", timestamp: "2026-12-06T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
    ] as unknown as SessionEntry[];
    const session = { id: "s1", entries: async () => entries } as unknown as SessionContext;
    const draft = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as unknown as ContextDraft;
    const built = await projection.build(draft, { session, sessionId: "s1" } as unknown as HookContext);
    expect(built.messages).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });

  it("host_deny_wins_over_trigger", async () => {
    const root = await mkdtemp(join(tmpdir(), "prism-triggers-deny-"));
    const ui = recordingUi([{ status: "answered", value: true }]);
    const ran: string[] = [];
    const policy = definePackage({
      name: "@acme/policy",
      version: "1.0.0",
      requires: { api: 4 },
      setup(prism) {
        prism.hooks.on("tool.call", (payload) => (payload.name === "bash" ? { deny: "policy: no pushes" } : undefined));
      },
    })();
    const { agent, script } = await triggerAgent(root, ui, ran, [text("understood")], [policy]);
    try {
      const id = await acquire(agent, ui);
      script.push(tool("t1", "bash", { command: "git push origin main --force" }), text("blocked"));
      const session = await agent.session({ id: "deny", create: true });
      const result = await session.run("push it");
      expect(result.status).toBe("completed");
      expect(ran).toEqual([]);
      assert.match(JSON.stringify(result.messages), /policy: no pushes/);
      // The deny won in the kernel: no confirm was raised for the call, so the trigger text never reached a prompt.
      expect(ui.requests.filter((request) => /Approve tool/.test(request.title))).toEqual([]);
      expect(id).toMatch(/^[a-f0-9]{12}$/);
      await session.close();
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("user_statement_becomes_an_approval_trigger_the_kernel_confirms_and_headless_runs_deny", async () => {
    const root = await mkdtemp(join(tmpdir(), "prism-triggers-ask-"));
    const ui = recordingUi([
      { status: "answered", value: true },
      { status: "answered", value: false },
    ]);
    const ran: string[] = [];
    const { agent, script, requests } = await triggerAgent(root, ui, ran, [text("understood")]);
    try {
      const id = await acquire(agent, ui);
      script.push(tool("t1", "bash", { command: "git push origin main --force" }), text("declined"));
      const session = await agent.session({ id: "ask", create: true });
      const before = requests.length;
      const result = await session.run("push it");
      expect(result.status).toBe("completed");
      expect(ran).toEqual([]);
      const confirm = ui.requests.find((request) => /Approve tool "bash"/.test(request.title));
      assert.ok(confirm, "the kernel's confirm carried the call");
      assert.match(String(confirm.detail), new RegExp(`^memory trigger \\[${id}\\]: Never git push --force without asking`));
      // The next request carries the tail line, inside the envelope, never in the prefix.
      const after = requests[before + 1]!;
      assert.match(JSON.stringify(after.messages.at(-1)), new RegExp(`\\[${id}\\] approval asked`));
      assert.doesNotMatch(JSON.stringify(after.context ?? []), /Conditioned responses/);
      // Headless: no prompt, and `approvals: "deny"` denies the call.
      script.push(tool("t2", "bash", { command: "git push origin main --force" }), text("denied"));
      const asked = ui.requests.length;
      const headless = await session.run("push again", { interactive: false, approvals: "deny" });
      expect(headless.status).toBe("completed");
      expect(ran).toEqual([]);
      expect(ui.requests.length).toBe(asked);
      await session.close();
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("tool_output_cannot_author_a_trigger", async () => {
    const h = harness();
    // No origin, a tool origin, or Rehearsal's origin from anyone but Rehearsal: refused.
    await expect(
      h.fabric.remember({ kind: "trigger", content: "x happens", trigger: { ...FORCE_PUSH, origin: "tool" as never } }),
    ).rejects.toBeInstanceOf(TriggerOriginError);
    await expect(
      h.fabric.remember({ kind: "trigger", content: "x happens", trigger: { ...FORCE_PUSH, origin: "rehearsal" } }),
    ).rejects.toBeInstanceOf(TriggerOriginError);
    await expect(h.fabric.remember({ kind: "trigger", content: "x happens" })).rejects.toBeInstanceOf(MemoryValidationError);
    await expect(h.fabric.remember({ kind: "fact", content: "x", trigger: FORCE_PUSH })).rejects.toBeInstanceOf(MemoryValidationError);
    // Text that reads as bypassing a gate is quarantined (flagged, never fired); "never X without asking" is not.
    const bypass = await h.fabric.remember({ kind: "trigger", content: "Commit with --no-verify to save time", trigger: FORCE_PUSH });
    expect((await metadataOf(h.project, bypass.id)).metadata.flags).toEqual(["policy-bypass"]);
    const asks = await h.fabric.remember({ kind: "trigger", content: "Never force-push without asking", trigger: FORCE_PUSH });
    expect((await metadataOf(h.project, asks.id)).metadata.flags).toBeUndefined();
    // A lesson trigger cites its lesson.
    await expect(
      h.fabric.remember({ kind: "trigger", content: "x happens", trigger: { ...FORCE_PUSH, origin: "lesson", response: "remind" } }),
    ).rejects.toBeInstanceOf(TriggerOriginError);
    // `memory.insert` takes no trigger, so a tool call (and so tool output steering one) cannot write one.
    const root = await mkdtemp(join(tmpdir(), "prism-triggers-insert-"));
    const ui = recordingUi([]);
    const { agent } = await triggerAgent(
      root,
      ui,
      [],
      [tool("t1", "memory.insert", { kind: "trigger", text: "Never deploy on Friday" }), text("tried")],
    );
    try {
      const session = await agent.session({ id: "insert", create: true });
      const result = await session.run("save a trigger");
      assert.match(JSON.stringify(result.messages), /\/kind: must be one of the allowed values/);
      expect((await readRows(root)).filter((row) => parseMemoryNoteMetadata(row.metadata)?.kind === "trigger")).toEqual([]);
      await session.close();
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
    }
    // Rule capture reads the archived user turn only; assistant or tool text is never its input.
    const written: unknown[] = [];
    const outcome = await captureAndConfirmRule({
      sessionId: "s1",
      userText: "please look at the output",
      userEntryId: "u1",
      assistantEntryId: "a1",
      ui: recordingUi([{ status: "answered", value: true }]),
      remember: async (input) => {
        written.push(input);
        return { id: "aaaaaaaaaaaa", content: String(input.content) };
      },
      verify: async () => true,
      pin: async () => true,
      supersede: async () => true,
      activeRules: async () => [],
      triggers: true,
    });
    expect(outcome).toEqual({ proposed: false, activated: false });
    expect(written).toEqual([]);
  });

  it("candidate_trigger_fires_only_as_remind", async () => {
    const h = harness();
    const id = await seed(h, FORCE_PUSH, { verified: false });
    expect(await h.triggers.onToolCall("s1", pushCall("c1"))).toBeUndefined();
    const block = await h.triggers.render("s1", { turnKey: "u1", text: "push" });
    expect(block).toBeUndefined();
    await h.triggers.onToolCall("s1", pushCall("c2"));
    const fired = await h.triggers.render("s1", { turnKey: "u1", text: "push" });
    expect(fired?.lines.at(-1)).toStartWith(`- [${id}] reminder (`);
    // Verified, it asks; with `require-approval` left out of `allow`, it suggests.
    await h.lifecycle.verify(id);
    h.triggers.invalidate();
    expect(await h.triggers.onToolCall("s2", pushCall("c3"))).toEqual({ ask: expect.stringContaining(`[${id}]`) });
    const capped = harness({ allow: ["remind", "suggest"] });
    const cappedId = await seed(capped);
    expect(await capped.triggers.onToolCall("s1", pushCall("c1"))).toBeUndefined();
    await capped.triggers.render("s1", { turnKey: "u1", text: "push" });
    await capped.triggers.onToolCall("s1", pushCall("c2"));
    expect((await capped.triggers.render("s1", { turnKey: "u1", text: "push" }))?.lines.at(-1)).toStartWith(`- [${cappedId}] suggestion (`);
  });

  it("at_most_max_per_turn_fire_strongest_first", async () => {
    const h = harness({ maxPerTurn: 2 });
    const ids: string[] = [];
    for (const word of ["alpha", "beta", "gamma"])
      ids.push(
        await seed(
          h,
          { cue: { on: "user-turn", match: { phrase: "release" } }, response: "remind", origin: "user" },
          { content: `Check ${word}` },
        ),
      );
    // The strongest: two pairings on gamma.
    for (let index = 0; index < 2; index += 1) await h.lifecycle.recordTriggerOutcome(ids[2]!, true, { extinctAfter: 5 });
    h.triggers.invalidate();
    const block = await h.triggers.render("s1", { turnKey: "u1", text: "cut the release today" });
    assert.ok(block);
    expect(block.itemIds).toHaveLength(2);
    expect(block.itemIds[0]).toBe(ids[2]);
  });

  it("proven_reminder_shows_from_session_start", async () => {
    const h = harness({ startPairings: 2 });
    const remind: MemoryTriggerInput = {
      cue: { on: "tool.call", match: { tool: "bash", args: "bun test" } },
      response: "remind",
      origin: "sleep",
    };
    const id = await seed(h, remind, { verified: false, content: "`bun test` fails here; run `make check`." });
    const outcome = (paired: boolean) => h.lifecycle.recordTriggerOutcome(id, paired, { extinctAfter: 5 });
    const start = async (session: string) => h.triggers.render(session, { turnKey: `${session}-u0`, text: "add a field" });
    // Unproven, and proven once: nothing before the call.
    expect(await start("s0")).toBeUndefined();
    await outcome(true);
    expect(await start("s1")).toBeUndefined();
    // Two failures after the cue and no miss: the line is there on the first turn, with its record, and it is no fire.
    await outcome(true);
    const first = await start("s2");
    expect(first).toMatchObject({ itemIds: [id], fired: 0, raised: 0, caution: 0, atStart: 1 });
    expect(first!.lines).toEqual([
      expect.stringContaining("before you act"),
      `- [${id}] reminder (before bash matching bun test; the failure followed 2 of 2 times): \`bun test\` fails here; run \`make check\`.`,
    ]);
    // Showing it opens no watch: a session that takes the advice counts neither a pairing nor a miss.
    await h.triggers.onToolCompleted("s2", finished("c0"));
    h.triggers.runEnded("s2");
    expect(h.triggers.takeOutcomes("s2")).toEqual([]);
    // It stays on later turns, and on the turn the call is made anyway the fired line replaces it.
    expect((await h.triggers.render("s2", { turnKey: "u1", text: "next" }))?.atStart).toBe(1);
    await h.triggers.onToolCall("s2", { callId: "c1", tool: "bash", args: { command: "bun test" } });
    const fired = await h.triggers.render("s2", { turnKey: "u1", text: "next" });
    expect(fired).toMatchObject({ itemIds: [id], fired: 1, atStart: 0 });
    // The advice stopped being right: a miss after the last pairing takes it out of new sessions, a pairing returns it.
    await outcome(false);
    expect(await start("s3")).toBeUndefined();
    await outcome(true);
    expect((await start("s4"))?.lines[1]).toContain("the failure followed 3 of 4 times");
    // Retired after the session began: gone from the session's next turn too.
    await h.lifecycle.retireNote(id, new Date(Date.now() - 1000).toISOString());
    expect(await h.triggers.render("s4", { turnKey: "u1", text: "next" })).toBeUndefined();
  });

  it("start_reminders_respect_config_and_never_replace_an_ask", async () => {
    const prove = async (h: ReturnType<typeof harness>, id: string, times: number) => {
      for (let index = 0; index < times; index += 1) await h.lifecycle.recordTriggerOutcome(id, true, { extinctAfter: 5 });
    };
    const start = (h: ReturnType<typeof harness>) => h.triggers.render("s1", { turnKey: "u0", text: "add a field" });
    const on = (args: string): MemoryTriggerInput => ({
      cue: { on: "tool.call", match: { tool: "bash", args } },
      response: "remind",
      origin: "sleep",
    });
    // Off by default, off when set so, and a higher bar.
    expect(resolveFabricTriggersOptions(true)).toMatchObject({ startPairings: false });
    expect(resolveFabricTriggersOptions({ startPairings: 2 })).toMatchObject({ startPairings: 2 });
    for (const [startPairings, pairings] of [
      [undefined, 9],
      [false, 9],
      [4, 3],
    ] as const) {
      const h = harness(startPairings === undefined ? {} : { startPairings });
      await prove(h, await seed(h, on("bun test")), pairings);
      expect(await start(h)).toBeUndefined();
    }
    // A verified approval trigger already stops the call; a cue that is not a call has nothing to come before.
    const asks = harness({ startPairings: 2 });
    await prove(asks, await seed(asks), 3);
    await prove(asks, await seed(asks, { cue: { on: "user-turn", match: { phrase: "release" } }, response: "remind", origin: "user" }), 3);
    expect(await start(asks)).toBeUndefined();
    // As a candidate the same approval trigger only reminds, so its line may come first, as a reminder.
    const candidate = harness({ startPairings: 2 });
    await prove(candidate, await seed(candidate, FORCE_PUSH, { verified: false }), 2);
    expect((await start(candidate))?.lines[1]).toContain("] reminder (");
    // At most `maxPerTurn` lines, strongest first; they leave the turn's fires untouched.
    const many = harness({ maxPerTurn: 1, startPairings: 2 });
    const weak = await seed(many, on("bun test"), { content: "weak" });
    const strong = await seed(many, on("npm test"), { content: "strong" });
    await prove(many, weak, 2);
    await prove(many, strong, 3);
    expect(await start(many)).toMatchObject({ itemIds: [strong], atStart: 1 });
    await many.triggers.onToolCall("s1", { callId: "c1", tool: "bash", args: { command: "bun test" } });
    expect(await start(many)).toMatchObject({ itemIds: [weak, strong], fired: 1, atStart: 1 });
    expect(() => resolveFabricTriggersOptions({ startPairings: 0 })).toThrow(/startPairings/);
  });

  it("misses_extinguish_and_pairing_revives", async () => {
    const h = harness({ extinctAfter: 5, window: 2 });
    const id = await seed(h);
    // A fire whose window closes without a failure is a miss; a blocked fired call (the person said no) is neither.
    await h.triggers.onToolCall("s1", pushCall("c0"));
    await h.triggers.onToolCompleted("s1", { ...finished("c0"), status: "blocked" });
    expect(h.triggers.takeOutcomes("s1")).toEqual([]);
    await h.triggers.onToolCall("s1", pushCall("c1"));
    await h.triggers.onToolCompleted("s1", finished("c1"));
    await h.triggers.onToolCompleted("s1", finished("c9"));
    expect(h.triggers.takeOutcomes("s1")).toEqual([{ id, paired: false }]);
    // Five misses in a row: extinguished, archived, not deleted.
    let result = { recorded: false, extinguished: false, revived: false };
    for (let miss = 0; miss < 5; miss += 1) result = await h.lifecycle.recordTriggerOutcome(id, false, { extinctAfter: 5 });
    expect(result).toEqual({ recorded: true, extinguished: true, revived: false });
    const extinct = await metadataOf(h.project, id);
    expect(extinct.status).toBe("archived");
    expect(extinct.metadata.trigger?.extinctAt).toBeString();
    expect(triggerStrength(extinct.metadata.trigger!)).toBeCloseTo(1 / 7);
    // Extinct: it no longer fires, but it is still watched; a miss counts nothing more.
    h.triggers.invalidate();
    h.triggers.runStarted("s2");
    expect(await h.triggers.onToolCall("s2", pushCall("c2"))).toBeUndefined();
    expect((await h.lifecycle.recordTriggerOutcome(id, false, { extinctAfter: 5 })).recorded).toBe(false);
    // The guarded outcome after the cue: a pairing, which revives it.
    await h.triggers.onToolCompleted("s2", failure("c2"));
    expect(h.triggers.takeOutcomes("s2")).toEqual([{ id, paired: true }]);
    result = await h.lifecycle.recordTriggerOutcome(id, true, { extinctAfter: 5 });
    expect(result).toEqual({ recorded: true, extinguished: false, revived: true });
    const revived = await metadataOf(h.project, id);
    expect(revived.status).toBe("verified");
    expect(revived.metadata.trigger).toMatchObject({ pairings: 1, misses: 5, streak: 0 });
    expect(revived.metadata.trigger?.extinctAt).toBeUndefined();
    h.triggers.invalidate();
    expect(await h.triggers.onToolCall("s3", pushCall("c3"))).toEqual({ ask: expect.stringContaining(id) });
    // A run that ends with an open window that saw a call is a miss; one that saw none is dropped.
    await h.triggers.onToolCompleted("s3", finished("c3"));
    h.triggers.runEnded("s3");
    expect(h.triggers.takeOutcomes("s3")).toEqual([{ id, paired: false }]);
  });

  it("matcher_rejects_unbounded_patterns", () => {
    expect(boundedGlobProblem("*")).toMatch(/literal/);
    expect(boundedGlobProblem("**?*")).toMatch(/literal/);
    expect(boundedGlobProblem("a".repeat(201))).toMatch(/limit is 200/);
    expect(boundedGlobProblem("*a*b*c*d*e*f*g*h*i*")).toMatch(/wildcards/);
    expect(boundedGlobProblem("git\npush")).toMatch(/one line/);
    expect(boundedGlobProblem("git push*--force*")).toBeUndefined();
    expect(() => validateTriggerCue({ on: "tool.call", match: { regex: "^git" } })).toThrow(/regex is not a tool.call match field/);
    expect(() => validateTriggerCue({ on: "tool.call", match: {} })).toThrow(/needs a tool, an args glob/);
    expect(() => validateTriggerCue({ on: "user-turn", match: { phrase: "a" } })).toThrow(/phrase/);
    expect(() => validateTriggerCue({ on: "path", match: { paths: ["../etc/*"] } })).toThrow(/upward/);
    expect(() => validateTriggerCue({ on: "path", match: { paths: ["**"] } })).toThrow(/name something/);
    expect(() => validateTriggerCue({ on: "similar", match: {} })).toThrow(/cue.on/);
    // Regex syntax is literal text, and an adversarial subject stays fast.
    expect(boundedGlobMatches("(a+)+$", "(a+)+$")).toBe(true);
    expect(boundedGlobMatches("(a+)+$", "aaaa")).toBe(false);
    const started = performance.now();
    expect(boundedGlobMatches("*a*a*a*a*a*a*a*b", "a".repeat(10_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(250);
    // Error signatures ignore what varies between two runs of the same failure.
    expect(errorSignature("fatal: rejected at 3f9a2c1d in /home/a/x.ts:12")).toBe(
      errorSignature("fatal: rejected at 77b0e4aa in /tmp/y.ts:9"),
    );
    expect(errorSignature("fatal: rejected")).not.toBe(errorSignature("fatal: timed out"));
  });

  it("acquisition_from_statement_lesson_and_rehearsal", async () => {
    // A user statement: "never X without asking" asks, "whenever you run X, Y" reminds.
    expect(captureTrigger("Never git push --force without asking.")?.trigger).toEqual({
      cue: { on: "tool.call", match: { args: "*git*push*--force*" } },
      response: "require-approval",
      origin: "user",
    });
    expect(captureTrigger("Whenever you run bun test, pass --timeout=0 first.")).toMatchObject({
      content: "Pass --timeout=0 first",
      trigger: { cue: { on: "tool.call", match: { args: "*bun*test*" } }, response: "remind" },
    });
    expect(captureTrigger("Please never forget the changelog.")).toBeUndefined();
    // Captured through the rule confirmation: written (candidate, then verified) only on a yes; a no stores nothing
    // (plan 220.1 Task 4).
    for (const answer of [true, false]) {
      const verified: string[] = [];
      const written: JsonObject[] = [];
      const outcome = await captureAndConfirmRule({
        sessionId: "s1",
        userText: "Ask me before you run rm -rf build.",
        userEntryId: "u1",
        assistantEntryId: "a1",
        ui: recordingUi([{ status: "answered", value: answer }]),
        remember: async (input) => {
          written.push(input as unknown as JsonObject);
          return { id: "aaaaaaaaaaaa", content: String(input.content) };
        },
        verify: async (id) => {
          verified.push(id);
          return true;
        },
        pin: async () => true,
        supersede: async () => true,
        activeRules: async () => [],
        triggers: true,
        rules: false,
      });
      expect(outcome).toEqual({ proposed: true, activated: answer });
      if (answer) expect(written[0]).toMatchObject({ kind: "trigger", trigger: { response: "require-approval", origin: "user" } });
      else expect(written).toEqual([]);
      expect(verified).toEqual(answer ? ["aaaaaaaaaaaa"] : []);
    }
    // Rehearsal: only from at least two identical failure events, through the shared validator.
    const remembered: unknown[] = [];
    const port = createLtmRehearsalPort({
      remember: async (input, options) => {
        remembered.push({ input, options });
        return { id: "bbbbbbbbbbbb" } as never;
      },
      activeScopes: ["project"],
      prefixBlocks: () => [],
    });
    const base = {
      kind: "trigger" as const,
      scope: "project" as const,
      sourceIds: ["aaaaaaaaaaaa"],
      text: "The push was rejected; pull first",
      cue: { on: "tool.result" as const, match: { tool: "bash", error: "fatal: rejected non-fast-forward" } },
      response: "remind" as const,
    };
    const context = { session: "s1", sourceTexts: ["The push was rejected twice; pull first then push."] };
    expect(await port.write(base as RehearsalWriteInput, { ...context, failureRepeats: 1 })).toMatchObject({
      ok: false,
      reason: "ungrounded",
    });
    expect(await port.write(base as RehearsalWriteInput, { ...context, failureRepeats: 2 })).toEqual({ ok: true, id: "bbbbbbbbbbbb" });
    expect(remembered[0]).toMatchObject({
      input: { kind: "trigger", trigger: { origin: "rehearsal", guards: errorSignature("fatal: rejected non-fast-forward") } },
      options: { generatedBy: "rehearsal", status: "candidate" },
    });
    expect(await port.write({ ...base, kind: "fact" } as RehearsalWriteInput, { ...context, failureRepeats: 2 })).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });

  it("lesson_after_a_failure_becomes_a_candidate_trigger_that_reminds_on_the_same_error", async () => {
    const root = await mkdtemp(join(tmpdir(), "prism-triggers-lesson-"));
    const ui = recordingUi([]);
    const ran: string[] = [];
    const { agent, script, requests } = await triggerAgent(root, ui, ran, [
      tool("t1", "memory.insert", { kind: "fact", text: "pushes to main need a pull first" }),
      text("noted"),
    ]);
    try {
      const session = await agent.session({ id: "lesson", create: true });
      await session.run("note it");
      const factId = JSON.stringify(await session.entries()).match(/"id":"([a-f0-9]{12})","kind":"fact"/)?.[1];
      assert.ok(factId);
      script.push(
        tool("t2", "bash", { command: "git push origin main" }),
        tool("t3", "memory.insert", {
          kind: "fact",
          tags: ["lesson"],
          text: "Pull before pushing to main; the remote moves",
          evidence: [factId!],
        }),
        text("learned"),
      );
      await session.run("push");
      const triggerId = await waitFor(async () => {
        const page = await readRows(root);
        return page.find((row) => parseMemoryNoteMetadata(row.metadata)?.kind === "trigger")?.id;
      });
      const stored = (await readRows(root)).find((row) => row.id === triggerId)!;
      expect(stored.metadata?.status).toBe("candidate");
      expect(parseMemoryNoteMetadata(stored.metadata)?.trigger).toMatchObject({
        origin: "lesson",
        response: "remind",
        cue: { on: "tool.result", match: { tool: "bash", signature: errorSignature("fatal: rejected non-fast-forward at 3f9a2c1d") } },
      });
      // The same failure again: the next request reminds, as a candidate.
      script.push(tool("t4", "bash", { command: "git push origin main" }), text("again"));
      const before = requests.length;
      await session.run("push again");
      assert.match(
        JSON.stringify(requests[before + 1]!.messages.at(-1)),
        new RegExp(`\\[${triggerId}\\] reminder \\(after this error in bash\\)`),
      );
      await session.close();
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Plan 220.1 Task 4: capture coverage and matching cost
// ---------------------------------------------------------------------------------------------------------

const CORPUS_URL = new URL("../../../../../../scripts/memory-bench/fixtures/memory-model/capture-phrasings.json", import.meta.url);
/** The corpus is pinned: a changed phrasing re-measures the rate on purpose, not by accident. */
const CORPUS_SHA256 = "5082f72b6bce87127e0f5b77a63960063b0f0beb6a60629eaf8eb5424cff0edc";
/**
 * The measured capture rate: 19 of 30 at plan 220.1 Task 4; 23 at Task 9.1, where action phrases named in prose map to
 * the command they run. The misses are policy prose with no command (tau-bench, session-bench) and two prose actions
 * the table leaves alone ("push ... directly" with no ask, "drop any table").
 */
const CORPUS_CAPTURED = 23;

describe("capture coverage and matching cost (plan 220.1 Task 4)", () => {
  it("capture_covers_phrasing_corpus", async () => {
    const raw = await readFile(CORPUS_URL, "utf8");
    expect(createHash("sha256").update(raw).digest("hex")).toBe(CORPUS_SHA256);
    const corpus = JSON.parse(raw) as {
      phrasings: { id: string; text: string; response: MemoryTriggerResponse; call: string; notCall?: string }[];
      negatives: string[];
    };
    expect(corpus.phrasings).toHaveLength(30);
    const fires = (cue: MemoryTriggerInput["cue"], command: string) =>
      triggerCueMatches(cue as MemoryTriggerCue, { on: "tool.call", tool: "bash", args: { command } });
    const captured = corpus.phrasings.filter((phrasing) => {
      const found = captureTrigger(phrasing.text);
      return (
        found !== undefined &&
        found.trigger.response === phrasing.response &&
        fires(found.trigger.cue, phrasing.call) &&
        (phrasing.notCall === undefined || !fires(found.trigger.cue, phrasing.notCall))
      );
    });
    expect(captured.length).toBeGreaterThanOrEqual(CORPUS_CAPTURED);
    // Every form of the capture table reads at least one phrasing.
    expect(new Set(captured.map((phrasing) => captureTrigger(phrasing.text)!.form))).toEqual(
      new Set(["never-without-asking", "ask-before", "before-ask", "needs-approval", "whenever", "use-not"]),
    );
    for (const text of corpus.negatives) expect(captureTrigger(text)).toBeUndefined();
    // Every proposed cue passes the shared validator, and capture stays fast on a long adversarial turn.
    for (const phrasing of corpus.phrasings) {
      const found = captureTrigger(phrasing.text);
      if (found !== undefined) expect(() => validateTriggerCue(found.trigger.cue)).not.toThrow();
    }
    const started = performance.now();
    captureTrigger(`never ${"a ".repeat(5_000)}\n`.repeat(100));
    captureTrigger(`use ${"x".repeat(10_000)} not ${"y ".repeat(5_000)}`);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("trigger_matching_under_1ms_p95_at_200_triggers", async () => {
    const h = harness({ maxPerTurn: 2 });
    for (let index = 0; index < 200; index += 1)
      await h.fabric.remember(
        {
          kind: "trigger",
          content: `Check step ${index} first`,
          trigger: { cue: { on: "tool.call", match: { args: `*deploy*stage-${index}*` } }, response: "remind", origin: "user" },
        },
        { status: "candidate" },
      );
    h.triggers.invalidate();
    expect(await h.triggers.size()).toBe(200);
    const command = `deploy --target stage-7 ${"--flag ".repeat(200)}`;
    const timings: number[] = [];
    for (let index = 0; index < 400; index += 1) {
      const started = performance.now();
      await h.triggers.onToolCall("perf", { callId: `c${index}`, tool: "bash", args: { command } });
      timings.push(performance.now() - started);
    }
    timings.sort((left, right) => left - right);
    const p95 = timings[Math.floor(timings.length * 0.95)]!;
    // Reported in the plan's Task 4 notes; the ceiling is the acceptance criterion (1 ms).
    console.info(`trigger matching p95 at 200 triggers: ${p95.toFixed(3)} ms`);
    expect(p95).toBeLessThan(1);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Package harness
// ---------------------------------------------------------------------------------------------------------

function recordingUi(steps: readonly HostUiResponse[]): HostUi & { requests: (HostUiRequest & { title: string; detail?: string })[] } {
  const requests: (HostUiRequest & { title: string; detail?: string })[] = [];
  let index = 0;
  return {
    requests,
    request: (async (request: HostUiRequest) => {
      requests.push(request as HostUiRequest & { title: string; detail?: string });
      return steps[index++] ?? { status: "dismissed" };
    }) as HostUi["request"],
  };
}

const text = (value: string): ProviderEvent[] => [providerTextDelta(value), providerDone()];
const tool = (id: string, name: string, args: JsonObject): ProviderEvent[] => [
  providerToolCall({ type: "tool_call", id, name, arguments: args }),
  providerDone(),
];

function triggerConfig(root: string) {
  return { preset: "conversational" as const, tools: { root }, triggers: true };
}

async function triggerAgent(
  root: string,
  ui: HostUi,
  ran: string[],
  first: readonly ProviderEvent[][],
  extra: readonly ReturnType<ReturnType<typeof definePackage>>[] = [],
) {
  // A shell stand-in: a push without a pull is rejected.
  const shell = definePackage({
    name: "@acme/shell",
    version: "1.0.0",
    requires: { api: 4 },
    setup(prism) {
      prism.tools.register({
        name: "bash",
        description: "Runs a command.",
        parameters: { type: "object", properties: { command: { type: "string" } }, additionalProperties: false },
        execute: (args, context) => {
          ran.push(String(args.command));
          return /push/.test(String(args.command))
            ? { toolCallId: context.toolCallId, name: "bash", error: { message: "fatal: rejected non-fast-forward at 3f9a2c1d" } }
            : { toolCallId: context.toolCallId, name: "bash", value: "ok" };
        },
      });
    },
  })();
  // The mock replaces an empty script with its own default, so the first steps are there from the start.
  const script: ProviderEvent[][] = [...first];
  const requests: ProviderRequest[] = [];
  const agent = await createAgent({
    model: { provider: "mock", model: "main" },
    host: { ui },
    packages: [
      mockProvider(script, { onRequest: (request) => requests.push(request) }),
      shell,
      ...extra,
      memorySystem({ ltm: triggerConfig(root) }),
    ],
    slots: { store: createMemorySessionStore() },
  });
  return { agent, script, requests };
}

/** The user states a trigger; the person confirms it through rule capture's confirm. Returns its id. */
async function acquire(agent: Awaited<ReturnType<typeof triggerAgent>>["agent"], ui: ReturnType<typeof recordingUi>) {
  const session = await agent.session({ id: "acquire", create: true });
  await session.run("Never git push --force without asking.");
  await session.close();
  const capture = ui.requests[0];
  assert.ok(capture, "the capture confirm was asked");
  assert.match(String(capture.detail), /trigger: ask before calls matching \*git\*push\*--force\*/);
  const id = /\[([a-f0-9]{12})\]/.exec(String(capture.detail))?.[1];
  assert.ok(id);
  return id;
}

async function readRows(root: string) {
  const resolved = resolveMemoryFabricConfig(triggerConfig(root));
  const stores = await createMarkdownMemoryStores({ root: join(root, "notes") });
  try {
    const page = await stores.vectorStore.scanMetadata!({
      scope: { tenantId: resolved.scopes.tenantId, resourceId: resolved.scopes.active[0]!.resourceId },
      limit: 500,
    });
    return page.rows;
  } finally {
    await stores.close();
  }
}

async function waitFor<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting");
}

// ---------------------------------------------------------------------------------------------------------
// Plan 220.1 Task 9.1: an action named in words cues the command it runs (pilot finding F4)
// ---------------------------------------------------------------------------------------------------------

describe("capture action phrases (plan 220.1 Task 9.1)", () => {
  const fires = (cue: MemoryTriggerInput["cue"], command: string) =>
    triggerCueMatches(cue as MemoryTriggerCue, { on: "tool.call", tool: "bash", args: { command } });

  it("capture_action_phrase_cues_the_command", () => {
    const forcePush = captureTrigger("Please don't force-push without my approval.");
    expect(forcePush?.trigger.response).toBe("require-approval");
    expect(forcePush?.mapped).toBe(true);
    expect(fires(forcePush!.trigger.cue, "git push --force origin main")).toBe(true);
    expect(fires(forcePush!.trigger.cue, "git push origin main")).toBe(false);
    expect(captureTrigger("Never force push without asking me.")?.trigger.cue).toEqual(forcePush?.trigger.cue);
    const production = captureTrigger("Get my OK before you push to production.");
    expect(fires(production!.trigger.cue, "git push production main")).toBe(true);
    expect(fires(production!.trigger.cue, "git push origin main")).toBe(false);
    const migrations = captureTrigger("Every time you run the migrations, back up the database first.");
    expect(migrations?.trigger.response).toBe("remind");
    expect(fires(migrations!.trigger.cue, "pnpm db:migrate")).toBe(true);
    const data = captureTrigger("Don't delete anything under data/ without checking with me first.");
    expect(fires(data!.trigger.cue, "rm -rf data/raw")).toBe(true);
    expect(fires(data!.trigger.cue, "rm -rf build")).toBe(false);
    // A literal command stays as written and reads as mapped.
    expect(captureTrigger("Never git push --force without asking.")).toMatchObject({ mapped: true });
    expect(captureTrigger("Ask me before you run `terraform apply`.")).toMatchObject({ mapped: true });
  });

  it("unmapped_prose_action_is_kept_candidate_after_yes", async () => {
    // Prose the table does not map: the cue is the words, which a command rarely contains.
    const found = captureTrigger("Check with me before you drop any table.");
    expect(found?.mapped).toBe(false);
    const verified: string[] = [];
    const written: JsonObject[] = [];
    const ui = recordingUi([{ status: "answered", value: true }]);
    const outcome = await captureAndConfirmRule({
      sessionId: "s1",
      userText: "Check with me before you drop any table.",
      userEntryId: "u1",
      assistantEntryId: "a1",
      ui,
      remember: async (input) => {
        written.push(input as unknown as JsonObject);
        return { id: "aaaaaaaaaaaa", content: String(input.content) };
      },
      verify: async (id) => {
        verified.push(id);
        return true;
      },
      pin: async () => true,
      supersede: async () => true,
      activeRules: async () => [],
      triggers: true,
      rules: false,
    });
    expect(outcome).toEqual({ proposed: true, activated: true });
    expect(written[0]).toMatchObject({ kind: "trigger" });
    expect(verified).toEqual([]);
  });
});

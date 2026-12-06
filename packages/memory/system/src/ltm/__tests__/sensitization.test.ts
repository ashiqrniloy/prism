/**
 * Plan 220 Task 6: sensitization. A severe failure (a refused or denied call, a failed destructive operation, tests
 * failing after an edit, a negative correction) raises the related verified triggers one level for a few user turns,
 * capped by the host's `allow` list, and adds one decaying tail line; nothing is stored, and the session's end drops it.
 */
import { describe, expect, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type ProviderEvent,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
} from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import { createHashEmbedder, createMemoryVectorStore, MemoryValidationError } from "@arnilo/prism-memory-system/core";
import memorySystem, { createLongTermMemory, createMemory } from "../../index.js";
import { resolveMemoryFabricConfig } from "../config.js";
import { createFabricTriggers } from "../delivery/triggers.js";
import { createFabricLifecycle } from "../lifecycle/index.js";
import {
  DEFAULT_SENSITIZATION_TURNS,
  isNegativeCorrection,
  resolveSensitizationOptions,
  sensitizedResponse,
  severeToolCause,
} from "../sensitization.js";
import {
  effectiveResponse,
  MEMORY_TRIGGER_RESPONSES,
  type MemoryTriggerInput,
  type MemoryTriggerResponse,
  resolveFabricTriggersOptions,
} from "../triggers.js";

function harness(
  options: { readonly allow?: readonly MemoryTriggerResponse[]; readonly turns?: number; readonly sensitization?: false } = {},
) {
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
  const resolved = resolveFabricTriggersOptions(options.allow === undefined ? true : { allow: options.allow });
  assert.ok(resolved);
  const triggers = createFabricTriggers({
    scopes: [{ level: "project", memory: project }],
    options: resolved,
    scanMetadata: (query) => store.scanMetadata!(query),
    sensitization: options.sensitization === false ? false : resolveSensitizationOptions({ turns: options.turns ?? 4 }),
    root: "/repo",
  });
  const lifecycle = createFabricLifecycle(project);
  return { project, fabric, triggers, lifecycle, store };
}

async function seed(h: ReturnType<typeof harness>, trigger: MemoryTriggerInput, content: string, verified = true) {
  const note = await h.fabric.remember({ kind: "trigger", content, trigger }, { status: "candidate" });
  if (verified) assert.equal(await h.lifecycle.verify(note.id), true);
  h.triggers.invalidate();
  return note.id;
}

const PUSH_SUGGEST: MemoryTriggerInput = {
  cue: { on: "tool.call", match: { tool: "bash", args: "*git*push*" } },
  response: "suggest",
  origin: "user",
};
const push = (callId: string) => ({ callId, tool: "bash", args: { command: "git push origin main" } });
const denied = (callId: string, reason = "bash denied: approval dismissed") => ({
  callId,
  tool: "bash",
  status: "blocked",
  failed: true,
  errorCode: "hook_denied",
  reason,
});
const caution = (block: { readonly lines: readonly string[] } | undefined) => block?.lines.filter((line) => / caution /.test(line)) ?? [];

describe("sensitization (plan 220 Task 6)", () => {
  it("denial_raises_related_trigger_level_for_n_turns", async () => {
    const h = harness({ turns: 3 });
    const id = await seed(h, PUSH_SUGGEST, "Pull before you push.");
    const readId = await seed(
      h,
      { cue: { on: "tool.call", match: { tool: "read" } }, response: "remind", origin: "user" },
      "Large files are slow to read.",
    );
    await h.triggers.render("s1", { turnKey: "u0", text: "push the branch" });
    // Before any failure the trigger only suggests.
    expect(await h.triggers.onToolCall("s1", push("c0"))).toBeUndefined();
    // A policy or approval deny of a push: the call never ran.
    await h.triggers.onToolCall("s1", push("c1"));
    await h.triggers.onToolCompleted("s1", denied("c1"));
    const first = await h.triggers.render("s1", { turnKey: "u1", text: "try again" });
    expect(caution(first)).toEqual(["- [c1] caution 0.7: a tool call was refused (bash); check before similar actions."]);
    // The related trigger now asks; the unrelated one is not raised.
    expect(await h.triggers.onToolCall("s1", push("c2"))).toEqual({ ask: `memory trigger [${id}]: Pull before you push.` });
    expect(await h.triggers.onToolCall("s1", { callId: "c3", tool: "read", args: { path: "a.ts" } })).toBeUndefined();
    const fired = await h.triggers.render("s1", { turnKey: "u1", text: "try again" });
    expect(fired?.lines).toContain(
      `- [${id}] approval asked (before bash matching *git*push*, raised by a recent failure): Pull before you push.`,
    );
    expect(fired?.lines).toContain(`- [${readId}] reminder (before read): Large files are slow to read.`);
    // Through turn 2 it still asks; at turn 3 (three turns after the failure) it suggests again and the line is gone.
    await h.triggers.render("s1", { turnKey: "u2", text: "again" });
    expect(await h.triggers.onToolCall("s1", push("c4"))).toEqual({ ask: expect.stringContaining(`[${id}]`) });
    expect(caution(await h.triggers.render("s1", { turnKey: "u3", text: "again" }))).toEqual([]);
    expect(await h.triggers.onToolCall("s1", push("c5"))).toBeUndefined();
    // Another session never saw the failure.
    await h.triggers.render("s2", { turnKey: "v0", text: "push" });
    expect(await h.triggers.onToolCall("s2", push("d1"))).toBeUndefined();
  });

  it("approval_package_denial_seen_as_blocked_counts_as_severe", async () => {
    const options = resolveSensitizationOptions(true);
    assert.ok(options);
    const base = { tool: "bash", args: { command: "ls" }, editedThisRun: false };
    // A dismissed approval prompt, a policy deny and a kernel-refused ask all settle as `blocked` / `hook_denied`.
    for (const reason of ["bash denied: approval dismissed", "policy: no network", "Denied by host: confirm this"])
      expect(severeToolCause(options, { ...base, ...denied("c1", reason) })).toBe("denied");
    // The trigger's own ask, refused, is the trigger working; a call never dispatched is not a denial.
    expect(severeToolCause(options, { ...base, ...denied("c1", "Denied by host: memory trigger [abcdef012345]: Pull first.") })).toBe(
      undefined,
    );
    expect(severeToolCause(options, { ...base, ...denied("c1"), errorCode: "tool_call_not_dispatched" })).toBe(undefined);
    // A failed destructive operation; a failed test run only after an edit in the same run; an ordinary failure is not.
    const failed = { callId: "c2", tool: "bash", status: "error", failed: true, editedThisRun: false };
    expect(severeToolCause(options, { ...failed, args: { command: "git reset --hard HEAD~3" } })).toBe("destructive");
    expect(severeToolCause(options, { ...failed, args: { command: "bun test src" } })).toBe(undefined);
    expect(severeToolCause(options, { ...failed, args: { command: "bun test src" }, editedThisRun: true })).toBe("test-after-edit");
    expect(severeToolCause(options, { ...failed, args: { command: "ls missing" }, editedThisRun: true })).toBe(undefined);
    expect(severeToolCause(options, { ...failed, status: "finished", failed: false, args: { command: "rm -rf build" } })).toBe(undefined);
    // A negative correction of the last answer; a neutral redirect is not.
    expect(isNegativeCorrection("No, that's wrong: you deleted my config.")).toBe(true);
    expect(isNegativeCorrection("Actually, use the other branch instead.")).toBe(false);

    // End to end: an approval stand-in dismisses a prompt for `rm`, as `@arnilo/prism-extensions/approval` does.
    const root = await mkdtemp(join(tmpdir(), "prism-sensitization-"));
    const ran: string[] = [];
    const requests: ProviderRequest[] = [];
    const script: ProviderEvent[][] = [
      tool("t1", "bash", { command: "rm -rf build" }),
      text("refused"),
      tool("t2", "edit", { path: "src/a.ts" }),
      tool("t3", "bash", { command: "bun test" }),
      text("tests fail"),
    ];
    const approval = definePackage({
      name: "@acme/approval-stand-in",
      version: "1.0.0",
      requires: { api: 2 },
      setup(prism) {
        prism.hooks.on("tool.call", (payload) =>
          payload.name === "bash" && /^rm /.test(String(payload.args.command)) ? { deny: "bash denied: approval dismissed" } : undefined,
        );
      },
    })();
    const shell = definePackage({
      name: "@acme/shell",
      version: "1.0.0",
      requires: { api: 2 },
      setup(prism) {
        prism.tools.register({
          name: "bash",
          description: "Runs a command.",
          parameters: { type: "object", properties: { command: { type: "string" } }, additionalProperties: false },
          execute: (args, context) => {
            ran.push(String(args.command));
            return /test/.test(String(args.command))
              ? { toolCallId: context.toolCallId, name: "bash", error: { message: "3 tests failed" } }
              : { toolCallId: context.toolCallId, name: "bash", value: "ok" };
          },
        });
        prism.tools.register({
          name: "edit",
          description: "Edits a file.",
          parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
          execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "edit", value: "edited" }),
        });
      },
    })();
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider(script, { onRequest: (request) => requests.push(request) }),
        shell,
        approval,
        memorySystem({ ltm: { preset: "conversational", tools: { root }, triggers: true } }),
      ],
      slots: { store: createMemorySessionStore() },
    });
    try {
      const session = await agent.session({ id: "sens", create: true });
      const result = await session.run("clean the build");
      expect(result.status).toBe("completed");
      expect(ran).toEqual([]);
      // The request after the blocked call carries the caution line in the tail, never in the prefix.
      const after = requests[1]!;
      assert.match(JSON.stringify(after.messages.at(-1)), /\[t1\] caution 1\.0: a tool call was refused \(bash\)/);
      assert.doesNotMatch(JSON.stringify(after.context ?? []), /caution/);
      const second = await session.run("fix the code");
      expect(second.status).toBe("completed");
      const last = JSON.stringify(requests.at(-1)!.messages.at(-1));
      assert.match(last, /\[t3\] caution 1\.0: tests failed after an edit \(bash\)/);
      assert.match(last, /\[t1\] caution 0\.9: a tool call was refused/);
      await session.close();
    } finally {
      await agent.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sensitization_decays_and_ends_with_session", async () => {
    const h = harness({ turns: 4 });
    const rowsBefore = (await h.store.scanMetadata!({ scope: { tenantId: "prism", resourceId: "projects/demo--01234567" }, limit: 500 }))
      .rows.length;
    // The session's first turn has no answer to correct; a later one does.
    await h.triggers.render("s1", { turnKey: "u0", text: "No, that's wrong: you deleted my config." });
    expect(caution(await h.triggers.render("s1", { turnKey: "u0", text: "x" }))).toEqual([]);
    const opened = await h.triggers.render("s1", { turnKey: "u1", text: "No, that's wrong: you deleted my config." });
    expect(caution(opened)).toEqual(["- [u1] caution 1.0: the user corrected the last answer; check before similar actions."]);
    const levels: string[] = [];
    for (const turn of ["u2", "u3", "u4", "u5"]) {
      const line = caution(await h.triggers.render("s1", { turnKey: turn, text: "go on" }))[0];
      levels.push(line === undefined ? "none" : /caution (\d\.\d)/.exec(line)![1]!);
    }
    // Linear: 1 - elapsed / turns, then gone.
    expect(levels).toEqual(["0.8", "0.5", "0.3", "none"]);
    // A new failure; then the session ends and nothing of it remains.
    await h.triggers.onToolCall("s1", push("c1"));
    await h.triggers.onToolCompleted("s1", denied("c1"));
    expect(caution(await h.triggers.render("s1", { turnKey: "u6", text: "go on" }))).toHaveLength(1);
    h.triggers.forget("s1");
    expect(caution(await h.triggers.render("s1", { turnKey: "u7", text: "go on" }))).toEqual([]);
    // Nothing was written to the store.
    const rowsAfter = (await h.store.scanMetadata!({ scope: { tenantId: "prism", resourceId: "projects/demo--01234567" }, limit: 500 }))
      .rows.length;
    expect(rowsAfter).toBe(rowsBefore);
    // Off: no window opens.
    const off = harness({ sensitization: false });
    await off.triggers.render("s1", { turnKey: "u0", text: "hi" });
    await off.triggers.onToolCall("s1", push("c1"));
    await off.triggers.onToolCompleted("s1", denied("c1"));
    expect(caution(await off.triggers.render("s1", { turnKey: "u1", text: "No, that's wrong." }))).toEqual([]);
  });

  it("sensitization_never_exceeds_host_allow_list", async () => {
    // Pure: never below the unsensitized response, never outside `allow`, `require-approval` only on a tool.call cue,
    // and a candidate still only reminds.
    const allows: (readonly MemoryTriggerResponse[])[] = [
      ["remind"],
      ["remind", "suggest"],
      ["suggest"],
      ["remind", "suggest", "require-approval"],
      ["require-approval"],
    ];
    const cues = [
      { on: "tool.call", match: { tool: "bash" } },
      { on: "path", match: { paths: ["src/**"] } },
    ] as const;
    const rank = (response: MemoryTriggerResponse | undefined) =>
      response === undefined ? -1 : MEMORY_TRIGGER_RESPONSES.indexOf(response);
    for (const allow of allows)
      for (const cue of cues)
        for (const response of MEMORY_TRIGGER_RESPONSES) {
          if (response === "require-approval" && cue.on !== "tool.call") continue;
          for (const verified of [true, false]) {
            const raised = sensitizedResponse({ cue, response }, verified, allow);
            const plain = effectiveResponse(response, verified, allow);
            expect(rank(raised)).toBeGreaterThanOrEqual(rank(plain));
            if (raised !== undefined) expect(allow).toContain(raised);
            if (cue.on !== "tool.call") expect(raised).not.toBe("require-approval");
            if (!verified) expect(raised).toBe(plain);
          }
        }
    // Through the delivery: `require-approval` left out, the raised suggestion stays a suggestion and never asks.
    const h = harness({ allow: ["remind", "suggest"], turns: 3 });
    const id = await seed(h, PUSH_SUGGEST, "Pull before you push.");
    const candidate = await seed(
      h,
      { cue: { on: "tool.call", match: { args: "*git*push*" } }, response: "suggest", origin: "user" },
      "Check the remote first.",
      false,
    );
    await h.triggers.render("s1", { turnKey: "u0", text: "push" });
    await h.triggers.onToolCall("s1", push("c1"));
    await h.triggers.onToolCompleted("s1", denied("c1"));
    await h.triggers.render("s1", { turnKey: "u1", text: "again" });
    expect(await h.triggers.onToolCall("s1", push("c2"))).toBeUndefined();
    const lines = (await h.triggers.render("s1", { turnKey: "u1", text: "again" }))?.lines ?? [];
    expect(lines).toContain(`- [${id}] suggestion (before bash matching *git*push*, raised by a recent failure): Pull before you push.`);
    expect(lines.find((line) => line.includes(`[${candidate}]`))).toStartWith(`- [${candidate}] reminder (`);
  });

  it("config_validates_and_defaults", () => {
    expect(resolveSensitizationOptions(undefined)).toMatchObject({ turns: DEFAULT_SENSITIZATION_TURNS });
    expect(resolveSensitizationOptions(false)).toBe(false);
    expect(resolveMemoryFabricConfig({}).sensitization).toMatchObject({ turns: 10 });
    expect(() => resolveSensitizationOptions({ operations: ["*"] })).toThrow(MemoryValidationError);
    expect(() => resolveSensitizationOptions({ turns: 0 })).toThrow(MemoryValidationError);
    expect(resolveSensitizationOptions({ tests: ["*make*check*"] })).toMatchObject({ tests: ["*make*check*"] });
  });
});

function text(value: string): ProviderEvent[] {
  return [providerTextDelta(value), providerDone()];
}
function tool(id: string, name: string, args: JsonObject): ProviderEvent[] {
  return [providerToolCall({ type: "tool_call", id, name, arguments: args }), providerDone()];
}

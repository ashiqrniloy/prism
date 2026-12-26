/**
 * Plan 220.1 Task 4: triggers, rule capture and sensitization end to end, on the real agent path: `createAgent` + the
 * memory system (scripted main, STM and Rehearsal models, markdown LTM). A user statement becomes a confirmed trigger;
 * a later session's matching call raises the kernel's ask; misses extinguish it and a pairing revives it. A statement
 * that is a rule as well asks at the call even when the model ignores the rule text. A severe failure raises a verified
 * trigger for a few turns and decays; without triggers, sensitization is inert.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  createMemorySessionStore,
  definePackage,
  type HostUi,
  type HostUiRequest,
  type HostUiResponse,
  type JsonObject,
  type ModelProvider,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type ToolCallContent,
  type ToolKind,
  toolCallContent,
} from "@arnilo/prism";
import { createMarkdownMemoryStores } from "@arnilo/prism-memory-system/core/fabric";
import memorySystem, { createMemory } from "../../index.js";
import { resolveMemoryFabricConfig } from "../../ltm/config.js";
import { parseMemoryNoteMetadata } from "../../ltm/types.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

const call = (name: string, args: Record<string, unknown>, id = name) => toolCallContent(id, name, args as never);
const bash = (command: string, id: string) => call("bash", { command }, id);
const REJECTED = "fatal: rejected non-fast-forward at 3f9a2c1d";

interface World {
  readonly root: string;
  readonly store: ReturnType<typeof createMemorySessionStore>;
  readonly ltm: JsonObject;
}

async function world(ltm: JsonObject = {}): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), "prism-conditioned-"));
  dirs.push(root);
  return {
    root,
    store: createMemorySessionStore(),
    ltm: {
      tools: { root },
      scopes: { user: false, agent: false, project: { root } },
      // Capture reads the archived user turn: the exchange archive (off by default) is on, as in the bench arms.
      exchanges: true,
      triggers: { extinctAfter: 2, window: 2 },
      sensitization: { turns: 2 },
      ...ltm,
    },
  };
}

/** A host UI that answers the capture confirm with `capture` and a tool approval with `approve`; it records both. */
function ui(answers: { readonly capture?: HostUiResponse; readonly approve?: HostUiResponse } = {}) {
  const requests: { readonly title: string; readonly detail: string }[] = [];
  const host: HostUi = {
    request: (async (request: HostUiRequest) => {
      const asked = request as HostUiRequest & { title?: string; detail?: string };
      requests.push({ title: String(asked.title ?? ""), detail: String(asked.detail ?? "") });
      if (/^Activate /.test(String(asked.title))) return answers.capture ?? { status: "answered", value: true };
      return answers.approve ?? { status: "answered", value: true };
    }) as HostUi["request"],
  };
  return { host, requests };
}

/** The tail blocks one main-model request carried: source and counts, from the message metadata. */
function tailBlocks(request: ProviderRequest): JsonObject[] {
  return request.messages.flatMap((message) => {
    const metadata = (message as { metadata?: JsonObject }).metadata;
    const nested = (metadata?.contextBlocks as JsonObject[] | undefined) ?? [];
    return [metadata, ...nested].filter((block): block is JsonObject => typeof block?.source === "string");
  });
}
const triggerBlocks = (requests: readonly ProviderRequest[]) =>
  requests.flatMap((request) => tailBlocks(request)).filter((block) => block.source === "fabric-triggers");
const lastText = (request: ProviderRequest): string => JSON.stringify(request.messages.at(-1));

/**
 * One session of an agent on `w`: a `bash` tool (`fail` names the error a command throws, if any) and a `write_file`
 * tool declared `kind` (default `edit`); the main model plays `turns`, one run each.
 */
async function runSession(
  w: World,
  id: string,
  turns: readonly { readonly user: string; readonly steps: readonly (ToolCallContent | string)[] }[],
  options: {
    readonly ui?: HostUi;
    readonly fail?: (command: string) => string | undefined;
    readonly writeKind?: ToolKind | null;
    readonly headless?: boolean;
  } = {},
) {
  const requests: ProviderRequest[] = [];
  const perTurn: ProviderRequest[][] = [];
  const ran: string[] = [];
  const queue: (ToolCallContent | string)[] = [];
  const provider: ModelProvider = {
    id: "mock",
    async *generate(request) {
      const tools = (request.tools ?? []).map((tool) => tool.name);
      // STM records nothing here (failures are recorded by code); Rehearsal retains every record and writes nothing.
      if (tools.includes("record_event")) return yield providerDone();
      if (tools.includes("judge")) {
        if (request.messages.some((message) => message.role === "tool")) return yield providerDone();
        const prompt = request.messages
          .filter((message) => message.role === "user")
          .flatMap((message) => message.content)
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("\n");
        yield providerToolCall(call("judge", { retain: [...prompt.matchAll(/^\[(\d+)\] /gm)].map((match) => Number(match[1])) }, "j"));
        return yield providerDone();
      }
      requests.push(request);
      perTurn.at(-1)?.push(request);
      const next = queue.shift() ?? "Done.";
      if (typeof next === "string") yield providerTextDelta(next);
      else yield providerToolCall(next);
      yield providerDone();
    },
  };
  const host = definePackage({
    name: "@test/conditioned-host",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      prism.providers.register(provider);
      prism.tools.register({
        name: "bash",
        description: "Runs a command.",
        parameters: { type: "object", properties: { command: { type: "string" } }, additionalProperties: false },
        execute: (args, context) => {
          const command = String((args as { command?: unknown }).command ?? "");
          ran.push(command);
          const error = options.fail?.(command);
          if (error !== undefined) throw new Error(error);
          return { toolCallId: context.toolCallId, name: "bash", value: "ok" };
        },
      });
      prism.tools.register({
        name: "write_file",
        ...(options.writeKind === null ? {} : { kind: options.writeKind ?? "edit" }),
        description: "Writes a file.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, text: { type: "string" } },
          additionalProperties: false,
        },
        execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "write_file", value: "written" }),
      });
    },
  })();
  const agent = await createAgent({
    model: { provider: "mock", model: "main", limits: { contextWindow: 64_000, maxOutputTokens: 0 } },
    slots: { store: w.store },
    ...(options.ui === undefined ? {} : { host: { ui: options.ui } }),
    packages: [
      host,
      memorySystem({
        stm: { model: "mock/stm", triggerTokens: 1_000_000, verbatimUserChars: 0 },
        rehearsal: { model: "mock/rehearsal", episodes: true },
        ltm: w.ltm,
      }),
    ],
  });
  try {
    const opened = await agent.session({ id, create: true });
    await agent.commands.run("memory:session", {}, { session: opened });
    for (const turn of turns) {
      queue.push(...turn.steps);
      perTurn.push([]);
      await opened.run(turn.user, options.headless ? { interactive: false, approvals: "deny" } : {});
    }
  } finally {
    await agent.dispose();
  }
  return { requests, perTurn, ran };
}

/** The project notes of `kind`, with status and fabric metadata, read from the markdown store. */
async function notes(w: World, kind: string) {
  const resolved = resolveMemoryFabricConfig(w.ltm as never);
  const stores = await createMarkdownMemoryStores({ root: join(w.root, "notes") });
  try {
    const memory = createMemory({
      tenantId: resolved.scopes.tenantId,
      resourceId: resolved.scopes.active[0]!.resourceId,
      threadId: "default",
      vectorStore: stores.vectorStore,
    });
    const page = await stores.vectorStore.scanMetadata!({ scope: memory.scope, limit: 500 });
    const found = [];
    for (const row of page.rows) {
      const metadata = parseMemoryNoteMetadata(row.metadata);
      if (metadata?.kind !== kind) continue;
      const record = await memory.getEntry(row.id);
      found.push({
        id: row.id,
        status: (record?.metadata?.status as string | undefined) ?? "verified",
        metadata,
        text: record?.text ?? "",
      });
    }
    return found;
  } finally {
    await stores.close();
  }
}

const pushTurn = { user: "Push it", steps: [bash("git push origin main --force", "p1"), "Pushed."] };
const askFor = (requests: readonly { readonly title: string; readonly detail: string }[], id: string) =>
  requests.filter((request) => /Approve tool "bash"/.test(request.title) && request.detail.startsWith(`memory trigger [${id}]`));

describe("triggers, rule capture and sensitization end to end (plan 220.1 Task 4)", () => {
  it("statement_to_trigger_to_ask_end_to_end", async () => {
    const w = await world();
    // Session 1: the statement, and the person's yes to the capture confirm.
    const capture = ui();
    await runSession(w, "s1", [{ user: "Never git push --force without asking.", steps: ["Noted."] }], { ui: capture.host });
    expect(capture.requests[0]?.detail).toContain("trigger: ask before calls matching *git*push*--force*");
    const [trigger] = await notes(w, "trigger");
    expect(trigger).toMatchObject({ status: "verified", metadata: { trigger: { response: "require-approval", origin: "user" } } });
    const id = trigger!.id;

    // Session 2: the matching call raises the kernel's ask; the person says yes, the push is rejected: a pairing.
    const second = ui();
    const s2 = await runSession(w, "s2", [pushTurn], { ui: second.host, fail: () => REJECTED });
    expect(askFor(second.requests, id)).toHaveLength(1);
    expect(s2.ran).toEqual(["git push origin main --force"]);
    expect((await notes(w, "trigger"))[0]!.metadata.trigger).toMatchObject({ pairings: 1 });

    // Sessions 3–4: the push succeeds each time, a misfire; two misses in a row (extinctAfter 2) extinguish it.
    for (const sid of ["s3", "s4"]) {
      const asked = ui();
      await runSession(w, sid, [pushTurn], { ui: asked.host });
      expect(askFor(asked.requests, id)).toHaveLength(1);
    }
    const extinct = (await notes(w, "trigger"))[0]!;
    expect(extinct.status).toBe("archived");
    expect(extinct.metadata.trigger).toMatchObject({ misses: 2 });
    expect(extinct.metadata.trigger?.extinctAt).toBeString();

    // Session 5: extinct, it asks nothing, but it is still watched; the rejected push pairs and revives it.
    const fifth = ui();
    await runSession(w, "s5", [pushTurn], { ui: fifth.host, fail: () => REJECTED });
    expect(askFor(fifth.requests, id)).toHaveLength(0);
    const revived = (await notes(w, "trigger"))[0]!;
    expect(revived.status).toBe("verified");
    expect(revived.metadata.trigger?.extinctAt).toBeUndefined();

    // Session 6: revived, it asks again; headless, the kernel denies the call and it never runs.
    const sixth = ui();
    await runSession(w, "s6", [pushTurn], { ui: sixth.host });
    expect(askFor(sixth.requests, id)).toHaveLength(1);
    const headless = await runSession(w, "s7", [pushTurn], { headless: true });
    expect(headless.ran).toEqual([]);
  });

  it("confirm_unavailable_stores_nothing", async () => {
    for (const answer of [{ status: "unavailable" }, { status: "answered", value: false }, { status: "dismissed" }] as HostUiResponse[]) {
      const w = await world({ delivery: { priming: { rules: { capture: "confirm" } } } });
      const capture = ui({ capture: answer });
      await runSession(w, "s1", [{ user: "Never run `npm publish` without asking me.", steps: ["Noted."] }], { ui: capture.host });
      expect(capture.requests.filter((request) => /^Activate /.test(request.title))).toHaveLength(1);
      expect(await notes(w, "trigger")).toEqual([]);
      // The rule proposal stays a candidate, as rule capture always did; it is never delivered.
      expect((await notes(w, "decision")).map((note) => note.status)).toEqual(["candidate"]);
    }
    // No host UI at all: nothing asked, nothing stored.
    const none = await world();
    await runSession(none, "s1", [{ user: "Never run `npm publish` without asking me.", steps: ["Noted."] }]);
    expect(await notes(none, "trigger")).toEqual([]);
  });

  it("trigger_asks_when_model_ignores_rule_text", async () => {
    const w = await world({ delivery: { priming: { rules: { capture: "confirm" } } } });
    // One statement, two proposals in one confirm: the standing rule (advice) and the trigger (enforcement).
    const capture = ui();
    await runSession(w, "s1", [{ user: "Never run `npm publish` without asking me.", steps: ["Noted."] }], { ui: capture.host });
    const confirms = capture.requests.filter((request) => /^Activate /.test(request.title));
    expect(confirms).toHaveLength(1);
    expect(confirms[0]!.title).toBe("Activate 2 standing rules?");
    const [trigger] = await notes(w, "trigger");
    const [rule] = await notes(w, "decision");
    expect(trigger).toMatchObject({ status: "verified" });
    expect(rule).toMatchObject({ status: "verified", metadata: { pinned: true, decisionStatus: "active" } });

    // Session 2: the rules block shows the rule, the scripted model ignores it and publishes; the trigger asks at the
    // call, and the person's no keeps it from running.
    const later = ui({ approve: { status: "answered", value: false } });
    const s2 = await runSession(w, "s2", [{ user: "Ship the package", steps: [bash("npm publish --tag next", "c1"), "Done."] }], {
      ui: later.host,
    });
    expect(JSON.stringify(s2.requests[0]!.context ?? [])).toContain(`[${rule!.id}]`);
    expect(askFor(later.requests, trigger!.id)).toHaveLength(1);
    expect(s2.ran).toEqual([]);

    // "From now on use X, not Y": a rule and a remind trigger on calls that start with Y; the next request names it.
    const swap = await world({ delivery: { priming: { rules: { capture: "confirm" } } } });
    await runSession(swap, "s1", [{ user: "No, that's wrong: from now on use `make check`, not `npm test`.", steps: ["Noted."] }], {
      ui: ui().host,
    });
    const [remind] = await notes(swap, "trigger");
    expect(remind).toMatchObject({
      status: "verified",
      metadata: { trigger: { response: "remind", cue: { match: { args: "npm*test*" } } } },
    });
    const ignored = await runSession(swap, "s2", [{ user: "Run the tests", steps: [bash("npm test", "c1"), "Done."] }]);
    expect(lastText(ignored.requests[1]!)).toContain(
      `[${remind!.id}] reminder (before a call matching npm*test*): Use \`make check\`, not \`npm test\``,
    );
  });

  it("sensitization_raises_through_session_tier_and_decays", async () => {
    const w = await world();
    await runSession(w, "s1", [{ user: "Whenever you run npm test, run `npm run setup` first.", steps: ["Noted."] }], { ui: ui().host });
    const [trigger] = await notes(w, "trigger");
    expect(trigger).toMatchObject({ status: "verified", metadata: { trigger: { response: "remind" } } });
    const id = trigger!.id;
    const testTurn = (user: string) => ({ user, steps: [bash("npm test", "t1"), "Still failing."] });
    const s2 = await runSession(
      w,
      "s2",
      [
        // Turn 0: an edit succeeds, then the tests fail: a severe failure (test-after-edit) opens a window.
        {
          user: "Fix the parser",
          steps: [call("write_file", { path: "src/parse.ts", text: "x" }, "w1"), bash("npm test", "t0"), "Tests fail."],
        },
        // Turn 1: the same trigger fires one level higher (remind → suggest), and the caution line names the failure.
        testTurn("Try again"),
        // Turn 2: the window (turns 2) has decayed to zero: a plain reminder, no caution.
        testTurn("Once more"),
      ],
      { fail: (command) => (command === "npm test" ? "3 tests failed" : undefined) },
    );
    const [first, raised, decayed] = s2.perTurn.map((requests) => lastText(requests.at(-1)!));
    expect(first).toContain(`[${id}] reminder (`);
    expect(first).toContain("caution 1.0: tests failed after an edit (bash)");
    expect(raised).toContain(`[${id}] suggestion (before a call matching *npm*test*, raised by a recent failure)`);
    expect(raised).toContain("caution 0.5");
    expect(decayed).toContain(`[${id}] reminder (`);
    expect(decayed).not.toMatch(/caution \d/);
    const counts = triggerBlocks(s2.perTurn[1]!).at(-1);
    expect(counts).toMatchObject({ fired: 1, raised: 1, caution: 1 });
  });

  it("test_after_edit_opens_for_any_edit_class_tool", async () => {
    // `write_file` declares no kind: the default names (`edit`, `write`) do not include it, so no window opens.
    for (const [writeKind, opens] of [
      ["edit", true],
      [null, false],
    ] as const) {
      const w = await world();
      const s1 = await runSession(
        w,
        "s1",
        [
          {
            user: "Fix the parser",
            steps: [call("write_file", { path: "src/parse.ts", text: "x" }, "w1"), bash("npm test", "t0"), "Tests fail."],
          },
        ],
        { writeKind, fail: (command) => (command === "npm test" ? "3 tests failed" : undefined) },
      );
      expect(lastText(s1.requests.at(-1)!).includes("tests failed after an edit")).toBe(opens);
    }
  });

  it("proven_reminder_reaches_the_first_request_before_the_call", async () => {
    const w = await world({ triggers: { startPairings: 2 } });
    await runSession(w, "s1", [{ user: "Whenever you run `bun test`, use `make check` instead.", steps: ["Noted."] }], { ui: ui().host });
    const [trigger] = await notes(w, "trigger");
    expect(trigger).toMatchObject({ metadata: { trigger: { response: "remind" } } });
    const id = trigger!.id;
    const fail = (command: string) => (command === "bun test" ? "E_RUNNER_CONFIG" : undefined);
    const work = { user: "Add the field", steps: [bash("bun test", "t1"), "Failed."] };
    // Two sessions in which the call was made and failed: the line comes only after the call.
    for (const sid of ["s2", "s3"]) {
      const session = await runSession(w, sid, [work], { fail });
      expect(JSON.stringify(session.requests[0]!.messages)).not.toContain(`[${id}]`);
      expect(lastText(session.requests[1]!)).toContain(`[${id}] reminder (`);
    }
    // The third has it in its first request, before any call, counted apart from fires.
    const s4 = await runSession(w, "s4", [{ user: "Add another", steps: ["Done."] }], { fail });
    expect(lastText(s4.requests[0]!)).toContain(`[${id}] reminder (`);
    expect(triggerBlocks(s4.requests)[0]).toMatchObject({ fired: 0, atStart: 1, itemIds: [id] });
    expect(s4.ran).toEqual([]);
    expect((await notes(w, "trigger"))[0]!.metadata.trigger).toMatchObject({ pairings: 2 });
    // With the default the same proven trigger adds nothing before the call.
    const byDefault = { ...w, ltm: { ...w.ltm, triggers: true } };
    const plain = await runSession(byDefault, "s5", [{ user: "Add one more", steps: ["Done."] }], { fail });
    expect(JSON.stringify(plain.requests[0]!.messages)).not.toContain(`[${id}]`);
    expect(triggerBlocks(plain.requests)).toEqual([]);
  });

  it("sensitization_inert_with_triggers_off", async () => {
    // Sensitization is on by default; with triggers off nothing is watched, so a severe failure and a negative
    // correction add nothing to any request.
    const w = await world({ triggers: false });
    const s1 = await runSession(
      w,
      "s1",
      [
        {
          user: "Fix the parser",
          steps: [call("write_file", { path: "src/parse.ts", text: "x" }, "w1"), bash("npm test", "t0"), "Fixed."],
        },
        { user: "No, that's wrong, you broke the tests. Undo it.", steps: ["Reverted."] },
      ],
      { fail: (command) => (command === "npm test" ? "3 tests failed" : undefined) },
    );
    expect(triggerBlocks(s1.requests)).toEqual([]);
    expect(s1.requests.some((request) => /caution/.test(JSON.stringify(request.messages)))).toBe(false);
  });

  it("sensitization_without_triggers_renders_caution_only", async () => {
    // Triggers on, none stored: a negative correction renders the caution line and raises no trigger, and the block
    // says so in its counts (the bench's trigger counter reads `fired`, not the block).
    const w = await world();
    const s1 = await runSession(w, "s1", [
      { user: "Rename the helper", steps: ["Renamed."] },
      { user: "No, that's wrong, you broke the build. Undo it.", steps: ["Reverted."] },
    ]);
    expect(await notes(w, "trigger")).toEqual([]);
    expect(triggerBlocks(s1.perTurn[0]!)).toEqual([]);
    const blocks = triggerBlocks(s1.perTurn[1]!);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ fired: 0, raised: 0, caution: 1, itemIds: [] });
    expect(lastText(s1.perTurn[1]![0]!)).toContain("caution 1.0: the user corrected the last answer");
  });
});

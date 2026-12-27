/**
 * Plan 260.2 Task 4: the linked-session harness. A conductor agent with the memory system and a host package (the
 * reader service), and a role agent without memory writing into the same store.
 */
import { expect } from "bun:test";
import {
  type Agent,
  createAgent,
  createMemorySessionStore,
  definePackage,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type PackageAPI,
  type ProviderRequest,
  providerDone,
  providerTextDelta,
  providerToolCall,
  type SessionContext,
  type SessionStore,
  type ToolDefinition,
  toolCallContent,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import memorySystem, {
  foldObservationalMemoryLedger,
  MEMORY_SESSION_READER_SERVICE,
  MEMORY_SYSTEM_SERVICE,
  type MemorySessionReader,
  type MemorySystemConfig,
  type MemorySystemService,
} from "../../index.js";
import { recordData } from "../ledger.js";

/** The value, or a thrown test failure when it is absent (in place of a non-null assertion). */
export function must<T>(value: T | null | undefined, what = "value"): T {
  if (value === null || value === undefined) throw new Error(`expected a ${what}`);
  return value;
}

export const MODEL = { provider: "main", model: "main-model", limits: { contextWindow: 64_000, maxOutputTokens: 0 } };
export const LABEL = "T6 implementer";
export const SERDE_ERROR = "serde: missing field `id` at line 1 column 42";

export const userText = (request: ProviderRequest): string =>
  request.messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content)
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");

export interface Script {
  /** The first request of each STM pass. */
  stmRequests: string[];
  /** The requests a pass sent after a reply with a single call: the same text again, with the call and its result. */
  stmFollowUps: string[];
  mainRequests: ProviderRequest[];
  /** Held STM calls: each waits for its gate before answering. */
  gate?: Promise<void>;
}

/**
 * The main model calls `run_fail` on "fail it" and `run_build` on "build it"; otherwise it answers "ok". The STM worker
 * records one `result` per batch citing every entry of it, and a task state when the batch says "plan the fix".
 */
export function scriptedProvider(script: Script): ModelProvider {
  let calls = 0;
  return {
    id: "main",
    async *generate(request) {
      calls += 1;
      if ((request.tools ?? []).some((tool) => tool.name === "record_event")) {
        const text = userText(request);
        (request.messages.some((message) => message.role === "tool") ? script.stmFollowUps : script.stmRequests).push(text);
        if (script.gate) await script.gate;
        if (!request.messages.some((message) => message.role === "tool")) {
          const ids = [...text.matchAll(/^\[[^\]]+\] \[([^\]]+)\]/gm)].map((match) => match[1] ?? "");
          const linked = text.includes("entries of the linked session");
          // Unique per batch (its first entry), so habituation never folds two batches into one record.
          const description = `${linked ? "Linked" : "Own"} batch of ${ids.length} entries from ${ids[0] ?? "none"}${text.includes("BUILD-OK") ? " with BUILD-OK" : ""}`;
          yield providerToolCall(
            toolCallContent(`e${calls}`, "record_event", { kind: "result", description, sourceEntryIds: ids } as never),
          );
          if (text.includes("plan the fix"))
            yield providerToolCall(toolCallContent(`t${calls}`, "record_task_state", { goal: "Fix the serde error" } as never));
        }
        yield providerDone();
        return;
      }
      script.mainRequests.push(request);
      const answered = request.messages.at(-1)?.role === "tool";
      const last = userText(request).split("\n").at(-1) ?? "";
      if (!answered && last.includes("fail it")) yield providerToolCall(toolCallContent(`f${calls}`, "run_fail", {}));
      else if (!answered && last.includes("build it")) yield providerToolCall(toolCallContent(`b${calls}`, "run_build", {}));
      else yield providerTextDelta("ok");
      yield providerDone();
    },
  };
}

export const roleTools = definePackage({
  name: "@test/role-tools",
  version: "0.0.0",
  requires: { api: 4 },
  setup(prism) {
    const failing: ToolDefinition = {
      name: "run_fail",
      description: "Runs the failing step.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: () => {
        throw new Error(SERDE_ERROR);
      },
    };
    const build: ToolDefinition = {
      name: "run_build",
      description: "Runs the build.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: (_args, context) => ({
        toolCallId: context.toolCallId,
        name: "run_build",
        value: "BUILD-OK",
        content: [{ type: "text", text: "BUILD-OK" }],
      }),
    };
    prism.tools.register(failing);
    prism.tools.register(build);
  },
})();

/** A host reader over the shared store: the whole session, oldest first. `reads` records every session id asked for. */
export function storeReader(store: SessionStore, reads: string[] = []): MemorySessionReader {
  return {
    async read(sessionId, options) {
      reads.push(sessionId);
      const all = await store.list(sessionId);
      const start = options.afterEntryId === undefined ? 0 : all.findIndex((entry) => entry.id === options.afterEntryId) + 1;
      return { entries: all.slice(start, start + options.limit), more: start + options.limit < all.length };
    },
    async get(sessionId, ids) {
      const wanted = new Set(ids);
      return (await store.list(sessionId)).filter((entry) => wanted.has(entry.id));
    },
  };
}

/**
 * The host package: provides the reader (when given), hands the test the `memory.system` service, and captures the
 * kernel's `SessionContext` through a command (the service takes the context a hook, tool or command receives).
 */
export function hostPackage(reader: MemorySessionReader | undefined, handle: { prism?: PackageAPI; context?: SessionContext }) {
  return definePackage({
    name: "@test/host",
    version: "0.0.0",
    requires: { api: 4 },
    // The service runs with the caller's session context: reading the branch, and a background pass without `wait`.
    capabilities: ["session-state", "background"],
    setup(prism) {
      handle.prism = prism as unknown as PackageAPI;
      if (reader) prism.services.provide(MEMORY_SESSION_READER_SERVICE, reader);
      prism.commands.register({
        name: "test:context",
        description: "Captures the session context.",
        run: (_args, context) => {
          handle.context = context.session;
          return { ok: true };
        },
      });
    },
  })();
}

export interface Harness {
  store: SessionStore;
  owner: Agent;
  role: Agent;
  conductor: Awaited<ReturnType<Agent["session"]>>;
  script: Script;
  events: { name?: string; data?: JsonObject }[];
  reads: string[];
  service: () => MemorySystemService;
  /** A registered tool, as the agent lists it (plan 260.2 Task 6 compares `memory.recall` with the host's recall). */
  tool(name: string): ToolDefinition;
  /** The conductor's kernel `SessionContext`, as a host package receives it. */
  context(): Promise<SessionContext>;
  roleRun(id: string, input: string): Promise<void>;
  link(args: JsonObject): Promise<JsonObject>;
  observe(args?: JsonObject): Promise<JsonObject>;
  status(): Promise<JsonObject>;
  ledger(): Promise<ReturnType<typeof foldObservationalMemoryLedger>>;
  records(): Promise<JsonValue[]>;
  dispose(): Promise<void>;
}

export async function harness(
  options: { config?: MemorySystemConfig; reader?: false | MemorySessionReader; store?: SessionStore; script?: Script } = {},
): Promise<Harness> {
  const store = options.store ?? createMemorySessionStore();
  const script = options.script ?? { stmRequests: [], stmFollowUps: [], mainRequests: [] };
  const reads: string[] = [];
  const reader = options.reader === false ? undefined : (options.reader ?? storeReader(store, reads));
  const handle: { prism?: PackageAPI; context?: SessionContext } = {};
  const events: { name?: string; data?: JsonObject }[] = [];
  const provider = () => providerPackage("main-provider", [scriptedProvider(script)]);
  const owner = await createAgent({
    model: MODEL,
    packages: [
      provider(),
      hostPackage(reader, handle),
      memorySystem(options.config ?? { enabled: true, stm: { triggerTokens: 1, verbatimUserChars: 0 } }),
    ],
    slots: { store },
    hooks: (hooks: { on: (name: "package.event", handler: (payload: unknown) => void) => void }) =>
      hooks.on("package.event", (payload) => events.push(payload as { name?: string; data?: JsonObject })),
  });
  const role = await createAgent({ model: MODEL, packages: [provider(), roleTools], slots: { store } });
  const conductor = await owner.session({ id: "conductor", create: true });
  const run = (name: string, args: JsonObject) => owner.commands.run(name, args, { session: conductor }) as Promise<JsonObject>;
  const self: Harness = {
    store,
    owner,
    role,
    conductor,
    script,
    events,
    reads,
    service: () => must(must(handle.prism).services.consume<MemorySystemService>(MEMORY_SYSTEM_SERVICE)),
    tool: (name) =>
      must(
        must(handle.prism)
          .tools.list()
          .find((tool) => tool.name === name),
        name,
      ),
    async context() {
      await run("test:context", {});
      return must(handle.context);
    },
    async roleRun(id, input) {
      const session = await role.session({ id, create: true });
      await session.run(input);
    },
    link: (args) => run("memory:session:link", args),
    observe: (args = { wait: true }) => run("memory:session:observe", args),
    status: () => run("memory:session:status", {}),
    async ledger() {
      return foldObservationalMemoryLedger(await self.records());
    },
    async records() {
      return (await conductor.entries()).map((entry) => recordData(entry) as JsonValue);
    },
    async dispose() {
      await owner.dispose();
      await role.dispose();
    },
  };
  return self;
}

export async function settle(h: Harness): Promise<void> {
  let idle = 0;
  for (let attempt = 0; attempt < 500 && idle < 3; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    idle = (await h.status()).inFlight ? 0 : idle + 1;
  }
  expect(idle).toBe(3);
}

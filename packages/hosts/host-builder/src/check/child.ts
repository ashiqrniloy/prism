/**
 * The check child: `bun child.ts <inspect|manifest|conformance|run> <resultFile> [<file> <export>] [--trust-project] [<inputFile>]`.
 * It runs inside the host project (the runner sets the cwd and a filtered environment), imports the host's own
 * code, and writes `{ ok, value | code, message }` to `resultFile`. Nothing here is imported by the server.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ignore } from "@arnilo/prism/util";
import { HostBuilderError } from "../errors.js";
import { type RunHostInput, type RunScriptTurn, validateRunHostInput } from "./script.js";

type Reported = { ok: true; value: unknown } | { ok: false; code?: string; message: string; value?: unknown };

function report(resultFile: string, value: Reported): void {
  writeFileSync(resultFile, JSON.stringify(value));
}

/** Resolves a kernel subpath from the host project, not from this package, so the check uses the host's install. */
async function kernel<T>(subpath?: string): Promise<T> {
  const spec = subpath === undefined ? "@arnilo/prism" : `@arnilo/prism/${subpath}`;
  return (await import(createRequire(join(process.cwd(), "noop.js")).resolve(spec))) as T;
}

async function exported(file: string, name: string): Promise<unknown> {
  const module = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  if (!(name in module)) throw new HostBuilderError("ERR_PRISM_HOST_BUILDER_ENTRY", `${file} has no export named "${name}".`);
  return module[name];
}

/** Outbound `fetch` during a check is a model call or its stand-in: refuse it and remember it. */
function guardFetch(): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url.replace(/[?#].*$/, ""));
    throw new Error("Outbound requests are refused while a host-builder check runs.");
  }) as typeof fetch;
  return calls;
}

interface ListedSession {
  readonly createdAt?: unknown;
  readonly updatedAt?: unknown;
}

/**
 * Sessions the factory touched: those created or updated at or after `since`. `since` is floored to the whole
 * second, so a store that keeps coarser timestamps still counts a session the factory ran; a summary without a
 * readable timestamp counts too (it cannot be told apart from a new one). Sessions a store already held from
 * earlier runs are not counted, so an inspection against a used store passes.
 */
function touchedSince(items: readonly ListedSession[], since: number): number {
  const floor = Math.floor(since / 1000) * 1000;
  return items.filter((item) => {
    const times = [item.updatedAt, item.createdAt].map((value) => (typeof value === "string" ? Date.parse(value) : Number.NaN));
    const known = times.filter((time) => !Number.isNaN(time));
    return known.length === 0 || known.some((time) => time >= floor);
  }).length;
}

async function inspect(file: string, name: string): Promise<unknown> {
  const calls = guardFetch();
  const factory = await exported(file, name);
  if (typeof factory !== "function") throw new HostBuilderError("ERR_PRISM_HOST_BUILDER_ENTRY", `${name} in ${file} is not a function.`);
  const startedAt = Date.now();
  const agent = (await factory()) as {
    inspect?: () => unknown;
    dispose?: () => Promise<void>;
    sessions?: { list?: (query?: { order?: "desc"; limit?: number }) => Promise<{ items?: ListedSession[] }> };
  };
  if (typeof agent?.inspect !== "function" || typeof agent.dispose !== "function")
    throw new HostBuilderError("ERR_PRISM_HOST_BUILDER_ENTRY", `${name} in ${file} did not return an Agent (no inspect() or dispose()).`);
  try {
    const inspection = agent.inspect();
    let sessions = 0;
    try {
      // Newest-updated first, so the sessions the factory touched are on the first page.
      sessions = touchedSince((await agent.sessions?.list?.({ order: "desc", limit: 100 }))?.items ?? [], startedAt);
    } catch {
      // A store without `listSessions` cannot tell; the fetch guard still covers a real provider.
    }
    if (calls.length > 0 || sessions > 0)
      throw new HostBuilderError(
        "ERR_PRISM_HOST_BUILDER_CHECK_MODEL_CALL",
        calls.length > 0
          ? `The factory made an outbound request (${calls[0]}). An inspection factory must build the agent on the mock provider and run nothing.`
          : `The factory ran ${sessions} session(s). An inspection factory must build the agent on the mock provider and run nothing.`,
      );
    return inspection;
  } finally {
    await agent.dispose();
  }
}

async function conformance(file: string, name: string): Promise<unknown> {
  const input = await exported(file, name);
  if (input === undefined || input === null || (typeof input !== "function" && typeof input !== "object"))
    throw new HostBuilderError("ERR_PRISM_HOST_BUILDER_ENTRY", `${name} in ${file} is not a package definition or instance.`);
  const testing = await kernel<{ packageConformance: (input: unknown) => Promise<{ ok: boolean }> }>("testing");
  return await testing.packageConformance(input);
}

async function manifest(trustProject: boolean): Promise<unknown> {
  const { readPackagePolicy, verify } = await kernel<{
    readPackagePolicy: () => Promise<unknown>;
    verify: (options: unknown) => Promise<Array<{ ok: boolean }>>;
  }>("manifest");
  const results = await verify({ root: process.cwd(), trustProject: () => trustProject, policy: await readPackagePolicy() });
  return { ok: results.every((entry) => entry.ok), packages: results };
}

interface RunEvent {
  readonly type?: string;
  readonly name?: string;
  readonly status?: string;
  readonly reason?: string;
  readonly error?: { readonly message?: string };
  readonly result?: { readonly name?: string };
}

interface RunResult {
  readonly status: string;
  readonly pending?: readonly { readonly approvalId: string }[];
}

interface RunSession {
  subscribe(): AsyncIterable<RunEvent>;
  run(prompt: string): Promise<RunResult>;
}

interface RunAgent {
  session(): Promise<RunSession>;
  dispose(): Promise<void>;
}

interface TestingKernel {
  createMockProvider(
    events: readonly unknown[],
    options?: { id?: string },
  ): { readonly id: string; generate(request: unknown): AsyncIterable<unknown> };
  providerDone(): unknown;
  providerTextDelta(text: string): unknown;
  providerToolCall(call: unknown): unknown;
  toolCallContent(id: string, name: string, args?: Record<string, unknown>): unknown;
}

interface CoreKernel {
  createMemorySessionStore(): object;
}

function runProviderEvents(turn: RunScriptTurn, turnIndex: number, testing: TestingKernel): readonly unknown[] {
  const events: unknown[] = [];
  if (turn.text !== undefined && turn.text.length > 0) events.push(testing.providerTextDelta(turn.text));
  for (const [callIndex, call] of (turn.toolCalls ?? []).entries()) {
    events.push(testing.providerToolCall(testing.toolCallContent(`run-${turnIndex}-${callIndex}`, call.name, call.arguments)));
  }
  events.push(testing.providerDone());
  return events;
}

function createRunModel(input: RunHostInput, testing: TestingKernel) {
  const steps = input.script.map((turn, index) => runProviderEvents(turn, index, testing));
  let turn = 0;
  const provider = {
    id: "mock",
    async *generate(request: unknown) {
      const step = steps[turn++];
      if (step === undefined) {
        yield testing.providerDone();
        return;
      }
      yield* testing.createMockProvider(step, { id: "mock" }).generate(request);
    },
  };
  // A run factory may register `model` as a provider or pass it straight to createAgent as a model ref.
  return Object.assign(provider, { provider: provider.id, model: "host-builder" });
}

function outboundRefused(calls: readonly string[]): HostBuilderError {
  return new HostBuilderError(
    "ERR_PRISM_HOST_BUILDER_CHECK_MODEL_CALL",
    `The run check made an outbound request (${calls[0] ?? "unknown"}). A host-builder run check uses the mock model and refuses the network.`,
  );
}

function toolResultsOf(events: readonly RunEvent[]) {
  const results: { name: string; ok: boolean; denied: boolean; reason?: string }[] = [];
  for (const event of events) {
    if (event.type !== "tool.completed") continue;
    const name = event.name ?? event.result?.name ?? "tool";
    const denied = event.status === "blocked";
    const ok = event.status === "finished";
    const reason =
      event.status === "blocked" ? (event.reason ?? event.error?.message) : event.status === "error" ? event.error?.message : undefined;
    results.push({ name, ok, denied, ...(reason === undefined ? {} : { reason }) });
  }
  return results;
}

async function run(file: string, name: string, inputFile: string): Promise<unknown> {
  const calls = guardFetch();
  let agent: RunAgent | undefined;
  let pump: Promise<void> | undefined;
  try {
    const factory = await exported(file, name);
    if (typeof factory !== "function") throw new HostBuilderError("ERR_PRISM_HOST_BUILDER_ENTRY", `${name} in ${file} is not a function.`);
    const input = validateRunHostInput(JSON.parse(readFileSync(inputFile, "utf8")));
    const testing = await kernel<TestingKernel>("testing");
    const core = await kernel<CoreKernel>();
    const model = createRunModel(input, testing);
    const memory = core.createMemorySessionStore();
    let storeUsed = false;
    const store = new Proxy(memory, {
      get(target, property, receiver) {
        storeUsed = true;
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const built = (await factory({ model, store })) as unknown;
    if (calls.length > 0) throw outboundRefused(calls);
    if (
      typeof built !== "object" ||
      built === null ||
      typeof (built as RunAgent).session !== "function" ||
      typeof (built as RunAgent).dispose !== "function"
    ) {
      throw new HostBuilderError(
        "ERR_PRISM_HOST_BUILDER_ENTRY",
        `${name} in ${file} did not return an Agent with session() and dispose().`,
      );
    }
    agent = built as RunAgent;
    const session = await agent.session();
    const events: RunEvent[] = [];
    const subscription = session.subscribe();
    pump = (async () => {
      for await (const event of subscription) events.push(event);
    })();
    const result = await session.run(input.prompt);
    await pump;
    pump = undefined;
    if (calls.length > 0) throw outboundRefused(calls);
    const suspended = result.status === "suspended" ? (result.pending ?? []).map((pending) => pending.approvalId) : undefined;
    return {
      status: result.status,
      toolResults: toolResultsOf(events),
      ...(suspended === undefined ? {} : { suspended }),
      events: events.length,
      store: storeUsed ? "memory" : "factory",
    };
  } catch (error) {
    if (calls.length > 0) throw outboundRefused(calls);
    throw error;
  } finally {
    await agent?.dispose();
    await pump?.catch(ignore("a run check's event pump ends with the child cleanup"));
  }
}

async function main(argv: string[]): Promise<void> {
  const [kind, resultFile, file, name, inputFile] = argv;
  if (resultFile === undefined) throw new Error("child: missing result file");
  try {
    let value: unknown;
    if (kind === "inspect") value = await inspect(file as string, name as string);
    else if (kind === "conformance") value = await conformance(file as string, name as string);
    else if (kind === "manifest") value = await manifest(argv.includes("--trust-project"));
    else if (kind === "run") value = await run(file as string, name as string, inputFile as string);
    else throw new Error(`child: unknown check "${kind}"`);
    report(resultFile, { ok: true, value });
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    report(resultFile, {
      ok: false,
      ...(typeof code === "string" ? { code } : {}),
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

await main(process.argv.slice(2));
// Host code can leave handles open (timers, sockets); the result is written, so end the process here.
process.exit(0);

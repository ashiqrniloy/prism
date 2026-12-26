import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { createSecretRedactor, definePackage, type ExternalActivity, type PackageDefinition, type RunController } from "@arnilo/prism";
import {
  ALL_TOOL_EFFECTS,
  assertIsolation,
  buildChildEnv,
  createCallbackBroker,
  createRunDirectory,
  type DriverBinary,
  type DriverConfig,
  type DriverDefinition,
  DriverError,
  type DriverRunContext,
  defineDriver,
  driverPackage,
  type HookCodec,
  materializeSkills,
  probeBinary,
  redactedStderr,
  relayCommand,
  sweepDriverRuns,
} from "@arnilo/prism/driver-kit";
import { errorMessage, ignore } from "@arnilo/prism/util";
import { PROCESS_GROUPS, processShutdown } from "./abort.js";
import { type AgentAdapter, assertAdapter, type ProcessDriverConfig, quoteCommand } from "./adapter.js";
import { ProcessDriverError } from "./errors.js";
import { inspectDriver } from "./inspect.js";
import { processSession } from "./session.js";
import { jsonRpc } from "./transports/json-rpc.js";
import { jsonlStream } from "./transports/jsonl-stream.js";
import {
  assertLineLimits,
  DEFAULT_MAX_BUFFERED_FRAME_BYTES,
  defaultMaxLineBytes,
  MAX_LINE_BYTES_CEILING,
  resolveLineLimits,
} from "./transports/types.js";
import { createTurn } from "./turn.js";

const DEFAULT_HOOK_TIMEOUT_MS = 5000;
/** How long the vendor gets to read a run-ending tool result before its turn is interrupted. */
const END_RUN_SETTLE_MS = 200;

/** Resolves once a Prism-served tool returned an accepted `endRun` (the kernel drops an undeclared one). */
function endRunSignal() {
  let request: () => void = () => undefined;
  let requested = false;
  const promise = new Promise<void>((resolve) => {
    request = resolve;
  });
  return {
    promise,
    get requested() {
      return requested;
    },
    request() {
      requested = true;
      request();
    },
  };
}

/** The run as the vendor's tool calls see it: a result that ends the run also ends the vendor's turn. */
function watchEndRun(run: RunController, ending: ReturnType<typeof endRunSignal>): RunController {
  return {
    ...run,
    async executeTools(calls, options) {
      const results = await run.executeTools(calls, options);
      if (results.some((result) => result.endRun !== undefined)) ending.request();
      return results;
    },
  };
}

export function adapterDriver(adapter: AgentAdapter): DriverDefinition<ProcessDriverConfig> {
  assertAdapter(adapter);
  return defineDriver<ProcessDriverConfig>({
    name: adapter.name,
    revision: adapter.revision,
    vendor: adapter.descriptor.vendor,
    descriptor: adapter.descriptor,
    parseStatus: adapter.profile.parseStatus,
    config: {
      type: "object",
      properties: {
        ...(adapter.vendor ? { vendor: adapter.vendor } : {}),
        binary: { "x-prism-authority": true, examples: ["/usr/local/bin/agent"], type: "string", minLength: 1 },
        args: { "x-prism-authority": true, examples: [[]], type: "array", items: { type: "string" } },
        cwd: { "x-prism-authority": true, examples: ["/srv/repo"], type: "string", minLength: 1 },
        capture: { type: "string", enum: ["mapped", "all"], default: "mapped" },
        graceMs: { type: "integer", minimum: 1, default: 5000 },
        maxBufferedFrameBytes: { "x-prism-authority": true, type: "integer", minimum: 1024, default: DEFAULT_MAX_BUFFERED_FRAME_BYTES },
        maxLineBytes: {
          "x-prism-authority": true,
          type: "integer",
          minimum: 1024,
          maximum: MAX_LINE_BYTES_CEILING,
          default: defaultMaxLineBytes(adapter.transport),
        },
      },
    },
    start: {
      async probe(config) {
        const command = config.binary ?? adapter.binary.command[0] ?? "";
        const output = await probeBinary(command, [...adapter.binary.command.slice(1), ...(adapter.binary.versionArgs ?? ["--version"])], {
          env: { modes: adapter.descriptor.auth.modes },
        });
        const version = output === undefined ? undefined : adapter.binary.version(output);
        return version ? { path: command, version } : undefined;
      },
      run: (ctx) => runAdapter(adapter, ctx),
    },
  });
}

export function processDriver(adapter: AgentAdapter): PackageDefinition<DriverConfig<ProcessDriverConfig>> {
  const definition = adapterDriver(adapter);
  const pkg = driverPackage(definition);
  // The kit owns the loop and guard; the package adds its inspection service at setup.
  return definePackage({
    ...pkg,
    capabilities: [...(pkg.capabilities ?? []), ...(adapter.requests ? ["host-ui" as const] : [])],
    async setup(prism) {
      assertLineLimits(adapter.transport, prism.config);
      let binary: DriverBinary | undefined;
      await driverPackage({
        ...definition,
        start: {
          ...definition.start,
          async probe(config) {
            binary = await definition.start.probe(config);
            return binary;
          },
        },
      }).setup(prism);
      const inspection = inspectDriver(adapter, prism.config, binary);
      prism.services.provide(`driver-process:${adapter.name}`, { inspect: () => structuredClone(inspection) });
      // The note names the binary; the full inspection stays on the service (a note is cut at 1,024 characters).
      prism.status.note("info", binary ? `${adapter.name}: ${binary.path} ${binary.version}` : `${adapter.name}: binary not found`);
    },
  });
}

const noHooks: HookCodec = {
  decode() {
    throw new Error("adapter has no hook channel");
  },
  encode() {
    return { exitCode: 2, stdout: "" };
  },
};

/** One sweep per profile home in this process; it never rejects. */
const swept = new Map<string, Promise<unknown>>();

async function sweepNotice(profileHome: string): Promise<ExternalActivity | undefined> {
  try {
    const { stopped, removed, skipped } = await sweepDriverRuns({ profileHome });
    if (stopped + removed === 0) return undefined;
    const message = `stopped ${stopped}, removed ${removed}, skipped ${skipped}`;
    return { kind: "notice", level: "info", code: "driver_runs_swept", message };
  } catch (error) {
    return { kind: "notice", level: "warn", code: "driver_sweep_failed", message: errorMessage(error) };
  }
}

/**
 * Cleans up after hosts that died with this profile, before a run here writes anything: a stale overlay would
 * fail the run with `overlay_conflict`. Later runs wait for the same sweep; only the first one reports it.
 */
async function sweepOnce(profileHome: string, run: RunController): Promise<void> {
  const earlier = swept.get(profileHome);
  if (earlier !== undefined) {
    await earlier;
    return;
  }
  const sweep = sweepNotice(profileHome);
  swept.set(profileHome, sweep);
  const notice = await sweep;
  if (notice !== undefined) await run.observe(notice);
}

async function runAdapter(adapter: AgentAdapter, outer: DriverRunContext<ProcessDriverConfig>): Promise<void> {
  assertLineLimits(adapter.transport, outer.config);
  const ending = endRunSignal();
  const ctx: DriverRunContext<ProcessDriverConfig> = { ...outer, run: watchEndRun(outer.run, ending) };
  const { run, spec, config, lease } = ctx;
  if (!lease) throw new DriverError("profile_invalid", "process driver needs a profile lease");
  const bound = ctx.services
    .consume<{ worktree: { bound(id: string): { path: string } | undefined } }>("workspace")
    ?.worktree.bound(run.session.id);
  assertIsolation(adapter.descriptor, { isolation: spec.isolation, ...(bound ? { worktree: bound.path } : {}) });
  const cwd = resolve(bound?.path ?? config.cwd ?? process.cwd());
  let redact = <T>(value: T): T => value;
  const hooks = adapter.hooks;
  await sweepOnce(lease.home, run);
  const dir = await createRunDirectory(lease.home, randomUUID().slice(0, 8));
  try {
    const session = await processSession(adapter, ctx, { runDir: dir, home: lease.home, cwd }, (value) => redact(value));
    const turn = createTurn(adapter, ctx, (value) => redact(value), session.archive);
    if (session.resume.sessionId) turn.encoding.sessionId = session.resume.sessionId;
    const broker = await createCallbackBroker(
      {
        ...run,
        end: () => turn.enqueue(turn.end),
        ask: (request, support) => turn.enqueue(() => run.ask(request, support)),
        observe: (activity) => turn.enqueue(() => run.observe(redact(activity))),
      },
      {
        runDir: dir.path,
        hookCodec: hooks
          ? {
              decode: (stdin) => {
                const event = hooks.codec.decode(stdin);
                return event.kind === "pre-tool" && event.request.effects.length === 0
                  ? { ...event, request: { ...event.request, effects: ALL_TOOL_EFFECTS } }
                  : event;
              },
              encode: (answer) => hooks.codec.encode(answer),
            }
          : noHooks,
        failClosed: adapter.hooks?.failClosed ?? { exitCode: 2, stdout: "" },
        timeoutMs: adapter.hooks?.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
        ...(adapter.hooks?.decisionTimeoutMs === undefined ? {} : { decisionTimeoutMs: adapter.hooks.decisionTimeoutMs }),
        askSupport: { rewrite: adapter.descriptor.controls.rewrite },
      },
    );
    try {
      let served: Awaited<ReturnType<typeof import("@arnilo/prism-hosts/mcp-server").serveTools>> | undefined;
      try {
        if (spec.prismTools?.length || adapter.permissionTool) {
          const { serveTools } = await import("@arnilo/prism-hosts/mcp-server");
          served = await serveTools(run, {
            broker,
            tools: ctx.tools,
            allow: spec.prismTools ?? [],
            transport: "loopback-http",
            origin: { kind: "external", agent: spec.name, agentId: spec.name, vendor: adapter.descriptor.vendor, depth: 0 },
            ...(adapter.permissionTool
              ? { permissionTool: { name: adapter.permissionTool, rewrite: adapter.descriptor.controls.rewrite } }
              : {}),
          });
        }
        const skills = spec.skills === undefined ? undefined : await materializeSkills(dir, ctx.skills, spec.skills);
        const argv = [...relayCommand(), "relay", "hook", "--run", dir.path];
        const plan = await adapter.configure(spec, {
          runDir: dir,
          resume: session.resume,
          ...(session.resume.sessionId ? { sessionId: session.resume.sessionId } : {}),
          home: lease.home,
          cwd,
          hook: { argv, command: quoteCommand(argv) },
          ...(served ? { endpoint: served.endpoint } : {}),
          ...(skills ? { skills } : {}),
        });
        for (const file of plan.files ?? []) await dir.writeFile(file.path, file.content);
        if (plan.overlays?.length) await dir.overlay(cwd, plan.overlays);
        // Only declared secrets are needles: masking every env value would corrupt activities and stored ids.
        const planEnv = plan.env ?? {};
        for (const name of plan.secretEnv ?? [])
          if (!Object.hasOwn(planEnv, name))
            throw new DriverError("profile_invalid", `launch plan secretEnv names ${name}, which its env does not set`);
        const secrets = [
          broker.token,
          ...Object.values(served?.env ?? {}),
          ...(plan.secretEnv ?? []).map((name) => planEnv[name]),
          ...adapter.descriptor.auth.modes.flatMap((mode) => mode.protected.env.map((name) => process.env[name])),
        ];
        const redactor = createSecretRedactor(secrets);
        redact = (value) => redactor.redact(value);
        const env = buildChildEnv({
          modes: adapter.descriptor.auth.modes,
          paths: { ...plan.env, ...(lease.mode.homeEnv ? { [lease.mode.homeEnv]: lease.home } : {}), ...served?.env },
        });
        try {
          const completed = await converse(
            adapter,
            ctx,
            [...adapter.binary.command.slice(1), ...(config.args ?? []), ...(session.resume.args ?? []), ...(plan.args ?? [])],
            cwd,
            env,
            redactor,
            secrets,
            turn,
            session.resume,
            ending,
            (pid) => dir.trackVendor(pid),
          );
          if (completed && !run.signal.aborted) await session.archive(turn.encoding);
          // An abort that arrived before turnEnd ends the run aborted, not completed: the kernel records
          // `status: "aborted"` and `abortReason` only when the loop settles by throwing.
          else if (!completed && run.signal.aborted) throw run.signal.reason;
        } catch (error) {
          if (error instanceof Error) {
            error.message = redactor.redact(error.message);
            error.stack = redactor.redact(error.stack);
          }
          throw error;
        }
      } finally {
        await served?.close();
      }
    } finally {
      await broker.close();
    }
  } finally {
    await dir.dispose();
  }
}

async function converse(
  adapter: AgentAdapter,
  ctx: DriverRunContext<ProcessDriverConfig>,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  redactor: ReturnType<typeof createSecretRedactor>,
  secrets: readonly (string | undefined)[],
  turn: ReturnType<typeof createTurn>,
  resume: import("./adapter.js").ResumeContext,
  ending: ReturnType<typeof endRunSignal>,
  track: (pid: number) => Promise<void>,
): Promise<boolean> {
  const { run, binary, config, tools, spec } = ctx;
  if (run.signal.aborted) return false;
  // Its own process group (POSIX), so an abort also stops the shell tools it runs; not `unref`ed.
  const child: ChildProcessWithoutNullStreams = spawn(binary.path, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: PROCESS_GROUPS,
  });
  child.stdin.on("error", () => undefined);
  let spawnError: Error | undefined;
  child.on("error", (error) => {
    spawnError = error;
  });
  const exited = new Promise<void>((resolveExit) => child.once("close", () => resolveExit()));
  const stderr = redactedStderr(child.stderr, redactor, { maxBytes: 8192, secrets });
  const { encoding } = turn;
  const transport =
    adapter.transport === "json-rpc"
      ? jsonRpc(child, adapter, ctx, encoding, (value) => redactor.redact(value))
      : jsonlStream(child, (text) => redactor.redact(text), resolveLineLimits("jsonl-stream", config).maxLineBytes);
  const steers = run.steers()[Symbol.asyncIterator]();
  let steeringError: unknown;
  let finished = false;
  const shutdown = processShutdown(child, exited, adapter, transport, encoding, config.graceMs ?? 5000);
  if (child.pid !== undefined) void track(child.pid).catch(ignore("an unrecorded vendor is only missed by a later sweep"));
  let aborted = false;
  const abort = () => {
    aborted = true;
    void shutdown.abort();
  };
  run.signal.addEventListener("abort", abort, { once: true });
  // A Prism tool ended the run: let the vendor read the result, then end its turn with the ladder's first step.
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  void ending.promise.then(() => {
    if (finished) return;
    turn.requestEnd();
    settleTimer = setTimeout(() => void shutdown.interrupt(), END_RUN_SETTLE_MS);
  });
  try {
    for (const frame of adapter.open?.({
      ...encoding,
      resume,
      tools: tools.filter((tool) => spec.prismTools?.includes(tool.name)),
    }) ?? [])
      if (transport.open) {
        for (const result of (await transport.open(frame)) ?? []) {
          if (await turn.frame(result, transport.send)) return true;
        }
      } else await transport.send(frame);
    await transport.send(adapter.encode.prompt(run.input, encoding));
    const consumeSteers = async () => {
      while (!finished) {
        const next = await steers.next();
        if (next.done || finished) break;
        await turn.steer(next.value, transport.send);
      }
    };
    void consumeSteers().catch((error) => {
      steeringError = error;
      void shutdown.failure();
    });
    let ended = false;
    for await (const item of transport.frames) {
      if (run.signal.aborted) break;
      if (await turn.frame(item, transport.send)) {
        ended = true;
        break;
      }
    }
    if (steeringError) throw steeringError;
    // An interrupted turn may end with the process instead of `turnEnd`: the run still ended as the tool asked.
    if (!ended && ending.requested && !run.signal.aborted && !spawnError) ended = true;
    if (!ended && !run.signal.aborted) {
      await shutdown.failure();
      await stderr.done;
      throw new ProcessDriverError(
        "vendor_process_exited",
        `${spawnError ? "could not start process" : "process exited before turnEnd"}${stderr.text() ? `: ${stderr.text()}` : ""}`,
      );
    }
    return ended;
  } catch (error) {
    if (run.signal.aborted) return false;
    if (error instanceof ProcessDriverError && error.code === "vendor_limit") await shutdown.abort();
    else if (error instanceof DriverError && error.code === "jsonl_line_too_long") await shutdown.failure();
    throw error;
  } finally {
    finished = true;
    if (settleTimer !== undefined) clearTimeout(settleTimer);
    await steers.return?.();
    // A turn may finish while the process keeps listening; reap it before removing its files.
    if (aborted) await shutdown.abort();
    else await shutdown.graceful();
    await exited;
    run.signal.removeEventListener("abort", abort);
    await stderr.done;
    await transport.close();
    await turn.finish();
  }
}

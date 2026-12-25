import type { Agent, OwnershipScope, PackageInstance, Principal, Session } from "@arnilo/prism";
import { type AgUiHandler, createAgUiHandler } from "@arnilo/prism-hosts/ag-ui";
import { type DevtoolsServer, serveDevtools } from "@arnilo/prism-hosts/devtools";
import {
  bearerMatches,
  createHostLifecycle,
  type HostLifecycle,
  hostOriginGate,
  resolveTokenRef,
  TokenRefError,
} from "@arnilo/prism-hosts/kit";
import { type BunServer, serve } from "bun";
import { createCodingWorker } from "./coding.js";
import type { HostConfig, HostDeps, HostServeKey, ServeAgentName } from "./config.js";
import { createOrchestrator } from "./orchestrator.js";
import { createHostTelemetry, type HostTelemetry } from "./profile.js";
import { createResearchWorker } from "./research.js";
import { HostStartError, startAgent } from "./start.js";

export type { ServeAgentName } from "./config.js";

export const SERVE_AGENTS: readonly ServeAgentName[] = Object.freeze(["orchestrator", "coding", "research"]);
export const DEFAULT_SERVE_PORT = 8787;

/** The AG-UI route for one reference agent. */
export function serveRoute(agent: ServeAgentName): string {
  return `/ag-ui/${agent}`;
}

export interface ServeHostOptions extends Omit<HostDeps, "ownership" | "principal" | "packages"> {
  /** `--port`, overriding `serve.port`. Default 8787. */
  readonly port?: number;
  /** Test seam: one provider set for every agent, or one per agent. */
  readonly packages?: readonly PackageInstance[] | ((agent: ServeAgentName) => readonly PackageInstance[]);
  /** Where `env:` key refs resolve. Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Host telemetry setup; enterprise serve creates one when omitted. */
  readonly telemetry?: HostTelemetry;
  /** Shared host lifecycle; created when omitted. Serve drains it before closing the listener. */
  readonly lifecycle?: HostLifecycle;
}

export interface ServeHost {
  readonly server: BunServer;
  readonly hostname: string;
  readonly port: number;
  /** One shared agent per configured agent name. */
  readonly agents: Readonly<Record<ServeAgentName, Agent>>;
  readonly handlers: Readonly<Record<ServeAgentName, AgUiHandler>>;
  readonly telemetry: HostTelemetry;
  /** The shared lifecycle the AG-UI handlers and `close()` drain. */
  readonly lifecycle: HostLifecycle;
  /** Present when `profile: "enterprise"` configures `devtools`. */
  readonly devtools?: DevtoolsServer;
  close(): Promise<void>;
}

interface ResolvedKey {
  readonly token: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly agents: ReadonlySet<ServeAgentName>;
}

function isServeAgent(name: string): name is ServeAgentName {
  return (SERVE_AGENTS as readonly string[]).includes(name);
}

function assertPort(port: number): void {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new HostStartError("prism-agent serve port must be an integer from 0 to 65535");
  }
}

async function resolveKey(
  item: HostServeKey,
  index: number,
  env: Readonly<Record<string, string | undefined>> | undefined,
): Promise<ResolvedKey> {
  let token: string;
  try {
    token = await resolveTokenRef(item.key, env === undefined ? {} : { env });
  } catch (error) {
    if (error instanceof TokenRefError) {
      throw new HostStartError(`serve.keys.${index}.key: ${error.message}`, { cause: error });
    }
    throw error;
  }
  if (token.trim().length === 0) throw new HostStartError(`serve.keys.${index}.key resolved to an empty token`);
  if (item.tenantId.trim().length === 0 || item.userId.trim().length === 0) {
    throw new HostStartError(`serve.keys.${index} needs non-empty tenantId and userId`);
  }
  const agents = new Set<ServeAgentName>();
  for (const name of item.agents ?? SERVE_AGENTS) {
    if (!isServeAgent(name)) throw new HostStartError(`serve.keys.${index}.agents names unknown agent ${String(name)}`);
    agents.add(name);
  }
  return { token, tenantId: item.tenantId, userId: item.userId, agents };
}

/** Every key is compared, so a match's position does not shorten the loop. */
function matchKey(header: string | null | undefined, keys: readonly ResolvedKey[]): ResolvedKey | undefined {
  let matched: ResolvedKey | undefined;
  for (const entry of keys) {
    if (bearerMatches(header, entry.token) && matched === undefined) matched = entry;
  }
  return matched;
}

function authorize(request: Request, agent: ServeAgentName, keys: readonly ResolvedKey[]): { readonly ownership: OwnershipScope } | false {
  const entry = matchKey(request.headers.get("authorization"), keys);
  if (entry === undefined || !entry.agents.has(agent)) return false;
  return { ownership: { tenantId: entry.tenantId, userId: entry.userId } };
}

type PrincipalFor = (ownership: OwnershipScope | undefined) => Principal | undefined;

function withPrincipalOptions<O extends { readonly ownership?: OwnershipScope; readonly principal?: Principal } | undefined>(
  options: O,
  principalFor: PrincipalFor,
): O {
  if (options?.ownership === undefined || options.principal !== undefined) return options;
  const principal = principalFor(options.ownership);
  return principal === undefined ? options : ({ ...options, principal } as O);
}

/** AG-UI takes ownership from authorization; this fills the matched key's principal on each run and resume. */
function sessionWithPrincipal(session: Session, principalFor: PrincipalFor): Session {
  return new Proxy(session, {
    get(target, prop) {
      if (prop === "stream") {
        return (input: Parameters<Session["stream"]>[0], options?: Parameters<Session["stream"]>[1]) =>
          target.stream(input, withPrincipalOptions(options, principalFor));
      }
      if (prop === "resume") {
        return (decisions: Parameters<Session["resume"]>[0], options?: Parameters<Session["resume"]>[1]) =>
          target.resume(decisions, withPrincipalOptions(options, principalFor));
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function agentWithPrincipal(agent: Agent, principalFor: PrincipalFor): Agent {
  return new Proxy(agent, {
    get(target, prop) {
      if (prop === "session") {
        return async (options?: Parameters<Agent["session"]>[0]) => sessionWithPrincipal(await target.session(options), principalFor);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function bindRequestTenant(request: Request, key: ResolvedKey, telemetry: HostTelemetry): Promise<void> {
  if (request.method !== "POST" || !request.headers.get("content-type")?.toLowerCase().includes("application/json")) return;
  try {
    const body = (await request.clone().json()) as { readonly threadId?: unknown } | undefined;
    if (typeof body?.threadId === "string" && body.threadId.length > 0) telemetry.bindSession(body.threadId, key.tenantId);
  } catch {
    // Malformed JSON is rejected by the AG-UI handler; there is no thread id to bind.
  }
}

function failure(status: number, code: string, message: string, headers?: Readonly<Record<string, string>>): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function loopbackHostname(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

async function createNamedAgent(name: ServeAgentName, config: HostConfig, deps: HostDeps): Promise<Agent> {
  if (name === "coding") return createCodingWorker(config, deps);
  if (name === "research") return createResearchWorker(config, deps);
  return createOrchestrator(config, deps);
}

/**
 * One shared agent per agent name on `Bun.serve`, each behind its own `/ag-ui/<agent>` route. A bearer
 * key ref resolves to an ownership scope and principal; agents carry no agent-level ownership so
 * per-request authorization scopes sessions.
 */
export async function startServeHost(config: HostConfig, options: ServeHostOptions = {}): Promise<ServeHost> {
  const spec = config.serve;
  if (spec === undefined) throw new HostStartError("prism-agent serve needs a serve block in the config");
  if (spec.keys.length === 0) throw new HostStartError("prism-agent serve needs at least one key in serve.keys");
  const port = options.port ?? spec.port ?? DEFAULT_SERVE_PORT;
  assertPort(port);
  const hostname = spec.hostname ?? "127.0.0.1";
  if (hostname.trim().length === 0) throw new HostStartError("serve.hostname must be a non-empty string");
  const lifecycle = options.lifecycle ?? createHostLifecycle();

  const keys: ResolvedKey[] = [];
  for (const [index, item] of spec.keys.entries()) keys.push(await resolveKey(item, index, options.env));

  const principalFor: PrincipalFor = (ownership) => {
    if (ownership === undefined) return undefined;
    const entry = keys.find((key) => key.tenantId === ownership.tenantId && key.userId === ownership.userId);
    return entry === undefined ? undefined : { kind: "user", id: entry.userId };
  };

  const telemetry = options.telemetry ?? createHostTelemetry();
  const { port: _port, env: _env, packages: packageOption, telemetry: _telemetry, ...baseDeps } = options;
  const agents: Partial<Record<ServeAgentName, Agent>> = {};
  const handlers: Partial<Record<ServeAgentName, AgUiHandler>> = {};
  try {
    for (const name of SERVE_AGENTS) {
      const packages = typeof packageOption === "function" ? packageOption(name) : (packageOption ?? []);
      const deps: HostDeps = { ...baseDeps, packages, ownership: null, principal: null, telemetry };
      agents[name] = await startAgent(() => createNamedAgent(name, config, deps));
    }
    for (const name of SERVE_AGENTS) {
      const agent = agents[name] as Agent;
      const handler = createAgUiHandler(agentWithPrincipal(agent, principalFor), {
        authorize: ({ request }) => authorize(request, name, keys),
        lifecycle,
      });
      handlers[name] = handler;
    }
  } catch (error) {
    await Promise.allSettled([
      ...Object.values(handlers).map((handler) => handler?.close()),
      ...Object.values(agents).map((agent) => agent?.dispose()),
    ]);
    throw error;
  }

  const routes = new Map<string, ServeAgentName>();
  for (const name of SERVE_AGENTS) {
    routes.set(serveRoute(name), name);
    routes.set(`/${name}/ag-ui`, name);
  }
  const serverAgents = agents as Record<ServeAgentName, Agent>;
  const serverHandlers = handlers as Record<ServeAgentName, AgUiHandler>;
  let gate: ReturnType<typeof hostOriginGate> | undefined;
  let server!: BunServer;
  server = serve({
    hostname,
    port,
    async fetch(request) {
      if (gate?.(request) !== undefined) return new Response("Forbidden", { status: 403 });
      const probe = await lifecycle.respond(request);
      if (probe !== undefined) return probe;
      const url = new URL(request.url);
      if (url.pathname === "/healthz" || url.pathname === "/readyz") return new Response("Method not allowed", { status: 405 });
      const agent = routes.get(url.pathname);
      if (agent === undefined) return new Response("Not found", { status: 404 });
      const key = matchKey(request.headers.get("authorization"), keys);
      if (key === undefined) {
        return failure(401, "ERR_PRISM_AG_UI_FORBIDDEN", "Unauthorized", { "www-authenticate": "Bearer" });
      }
      if (!key.agents.has(agent)) return failure(403, "ERR_PRISM_AG_UI_FORBIDDEN", "Forbidden");
      await bindRequestTenant(request, key, telemetry);
      return serverHandlers[agent](request);
    },
  });
  gate = loopbackHostname(hostname) ? hostOriginGate({ loopback: { port: server.port } }) : undefined;

  let devtools: DevtoolsServer | undefined;
  if (config.profile === "enterprise" && config.devtools !== undefined) {
    const { agent: devtoolsAgent = "coding", ...devtoolsOptions } = config.devtools;
    try {
      devtools = serveDevtools(serverAgents[devtoolsAgent], devtoolsOptions);
    } catch (error) {
      await server.stop(true);
      await Promise.allSettled([
        ...SERVE_AGENTS.map((name) => serverHandlers[name].close()),
        ...SERVE_AGENTS.map((name) => serverAgents[name].dispose()),
      ]);
      throw new HostStartError(error instanceof Error ? error.message : String(error), { cause: error });
    }
  }

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      try {
        try {
          await lifecycle.drain();
          await devtools?.close();
        } finally {
          try {
            await server.stop(true);
          } finally {
            try {
              await Promise.all(SERVE_AGENTS.map((name) => serverHandlers[name].close()));
            } finally {
              await Promise.all(SERVE_AGENTS.map((name) => serverAgents[name].dispose()));
            }
          }
        }
      } finally {
        devtools = undefined;
      }
    })());

  return {
    server,
    hostname: server.hostname,
    port: server.port,
    agents: serverAgents,
    handlers: serverHandlers,
    telemetry,
    lifecycle,
    ...(devtools === undefined ? {} : { devtools }),
    close,
  };
}

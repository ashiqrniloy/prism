import { type Agent, type ModelRef, type OwnershipScope, type Principal, redactSecrets, type SecretRedactor } from "@arnilo/prism";
import { type HostLifecycle, hostErrorBody, hostOriginGate, principalKeyOf } from "@arnilo/prism-hosts/kit";
import { chatCompletion } from "./chat.js";
import { Conversations, ownerOf } from "./conversations.js";
import { OpenAIHostConfigError, ReplacedResponseError, RequestError, responseNotFound } from "./errors.js";
import { type OpenAILimitOptions, type ResolvedOpenAILimits, resolveOpenAILimits } from "./limits.js";
import { modelList, servedModels } from "./models.js";
import { type Caller, closedError, RequestRuns } from "./request-run.js";
import { ResponseIds } from "./response-id.js";
import { createResponse, type ResponseStorage, storedResponse } from "./responses.js";
import { parseResponseRequest, requirePlainRetrieve } from "./responses-wire.js";
import { jsonResponse, parseChatRequest, type RequestPolicy, readJsonBody } from "./wire.js";

export interface OpenAIAuthorizeInput {
  /** The request, with its body unread. Do not read the body here. */
  readonly request: Request;
  readonly signal: AbortSignal;
}

/** Who is calling and which ownership scope their sessions get. */
export interface OpenAIAuthorization {
  readonly principal: Principal;
  /** Default: `{ userId: principalKey }`, or no field when the agent's own `ownership` sets `userId`. */
  readonly ownership?: OwnershipScope;
}

export interface CreateOpenAIHandlerOptions {
  /** Verifies the caller, usually from the `Authorization` header. Required. `false` or a throw answers 401. */
  readonly authorize: (input: OpenAIAuthorizeInput) => OpenAIAuthorization | false | Promise<OpenAIAuthorization | false>;
  /** The model ids clients may name, and what each runs. Default: one id, `prism`, for the agent's own model. */
  readonly models?: Readonly<Record<string, ModelRef>>;
  /** Exact `Host` values to accept (port included). Default: loopback names on any port. */
  readonly allowedHosts?: readonly string[];
  /** Exact `Origin` values to accept from browsers. Default: not checked. No CORS headers are sent. */
  readonly allowedOrigins?: readonly string[];
  /** Pass a client's `system` / `developer` text to the model as a user message. Default `false`: refused with 400. */
  readonly allowClientSystem?: boolean;
  /** Pass `temperature` and `top_p` on through `providerOptions.extra`. Default `false`: checked, then ignored. */
  readonly allowSamplingParams?: boolean;
  /**
   * Let clients of the Responses API store conversations (`store: true`) and go on from them. Each is one session in
   * the agent's store. Default `false`: `store: true` and `previous_response_id` are refused. Needs `responseIdKey`.
   */
  readonly store?: boolean;
  /** The secret that signs response ids: an `env:` or `keyring:` reference to at least 32 characters. Changing it ends every id. */
  readonly responseIdKey?: string;
  /** Let a client delete its stored conversations with `DELETE /v1/responses/{id}`. Default `false`: refused with 403. */
  readonly allowDelete?: boolean;
  /** Leave the session of each request that is not stored in the store. Default `false`: it is deleted when the request ends. */
  readonly keepSessions?: boolean;
  /** Replaces the agent's redactor for these runs. */
  readonly redactor?: SecretRedactor;
  readonly limits?: OpenAILimitOptions;
  /** Health and readiness probes, refusal of new requests while draining, and tracked runs. */
  readonly lifecycle?: HostLifecycle;
}

export interface OpenAIHandler {
  (request: Request): Promise<Response>;
  /** Stops running requests (after the lifecycle's drain, when set) and waits for their cleanup; later requests answer 503. */
  close(): Promise<void>;
}

type Endpoint = "models" | "chat" | "responses" | "response";

interface Route {
  readonly endpoint: Endpoint;
  readonly methods: readonly string[];
  readonly responseId?: string;
}

const ROUTES: ReadonlyMap<string, Route> = new Map<string, Route>([
  ["/v1/models", { endpoint: "models", methods: ["GET"] }],
  ["/v1/chat/completions", { endpoint: "chat", methods: ["POST"] }],
  ["/v1/responses", { endpoint: "responses", methods: ["POST"] }],
]);

const RESPONSE_PATH = /^\/v1\/responses\/([^/]+)$/;

function routeOf(pathname: string): Route | undefined {
  const responseId = RESPONSE_PATH.exec(pathname)?.[1];
  return responseId === undefined ? ROUTES.get(pathname) : { endpoint: "response", methods: ["GET", "DELETE"], responseId };
}

/**
 * Serves one `Agent` to clients of the OpenAI API: `GET /v1/models`, `POST /v1/chat/completions` and
 * `/v1/responses`. Each request is one run, in a session of its own unless it continues a stored response. The
 * agent's tools run on the server under its own policies.
 */
export function createOpenAIHandler(agent: Agent, options: CreateOpenAIHandlerOptions): OpenAIHandler {
  if (typeof options?.authorize !== "function") {
    throw new OpenAIHostConfigError("ERR_PRISM_OPENAI_AUTHORIZE_REQUIRED", "createOpenAIHandler requires authorize");
  }
  const limits = resolveOpenAILimits(options.limits);
  const keepSessions = options.keepSessions === true;
  if ((!keepSessions || options.allowDelete === true) && !agent.inspect().store?.capabilities.includes("deleteSession")) {
    throw new OpenAIHostConfigError(
      "ERR_PRISM_OPENAI_SESSION_DELETE",
      "The agent's store cannot delete a session; use one that can, or set keepSessions: true and leave allowDelete off",
    );
  }
  const models = servedModels(agent, options.models);
  const created = Math.floor(Date.now() / 1000);
  const policy: RequestPolicy = {
    models,
    allowClientSystem: options.allowClientSystem === true,
    allowSamplingParams: options.allowSamplingParams === true,
    maxMessages: limits.maxMessages,
  };
  const gate = hostOriginGate({
    ...(options.allowedHosts ? { allowedHosts: options.allowedHosts } : { loopback: "any-port" as const }),
    ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}),
    hostFromUrl: true,
  });
  const storage = responseStorage(agent, options, limits, keepSessions);
  const runs = new RequestRuns({ agent, limits, keepSessions, ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}) });

  async function route(request: Request): Promise<Response> {
    if (runs.closed) throw closedError();
    const refusal = gate(request);
    if (refusal) throw new RequestError(403, refusal, "The request's Host or Origin is not allowed");
    const url = new URL(request.url);
    const target = routeOf(url.pathname);
    if (!target) throw new RequestError(404, "not_found", "There is no such endpoint");
    if (!target.methods.includes(request.method)) {
      throw new RequestError(405, "method_not_allowed", "Method not allowed", { headers: { allow: target.methods.join(", ") } });
    }
    const caller = await authorizeCall(agent, options, request);
    if (target.endpoint === "models") return jsonResponse(modelList(models, created));
    // Read before any run starts: the runs' redactor must know the key.
    await storage?.ids.ready();
    if (target.responseId !== undefined) return storedRoute(request, url, target.responseId, caller);
    return runRoute(request, caller, target.endpoint === "responses");
  }

  async function runRoute(request: Request, caller: Caller, responses: boolean): Promise<Response> {
    const run = runs.start(request, caller);
    try {
      const body = await readJsonBody(request, limits.maxRequestBytes, run.signal);
      const redactor = runRedactor(agent, options.redactor, storage?.ids.secret);
      const context = {
        run,
        keepAliveMs: limits.keepAliveMs,
        errorBody: (error: unknown) => describe(error).body,
        ...(redactor ? { redactor } : {}),
      };
      let stream: boolean;
      let response: Response;
      if (responses) {
        const parsed = parseResponseRequest(body, { ...policy, allowStore: storage !== undefined });
        ({ stream } = parsed);
        response = await createResponse({ ...context, request: parsed, ...(storage ? { storage } : {}) });
      } else {
        const parsed = parseChatRequest(body, policy);
        ({ stream } = parsed);
        response = await chatCompletion({ ...context, request: parsed });
      }
      // A streamed response finishes its run when the stream ends.
      if (!stream) await run.finish();
      return response;
    } catch (error) {
      const stopped = run.stopped();
      await run.finish();
      throw error instanceof ReplacedResponseError ? error : (stopped ?? error);
    }
  }

  /** `GET` and `DELETE /v1/responses/{id}`. Neither runs the agent, but each may load a whole conversation, so it takes a slot. */
  async function storedRoute(request: Request, url: URL, id: string, caller: Caller): Promise<Response> {
    const ref = storage?.ids.decode(id, ownerOf(caller));
    if (!storage || !ref) throw responseNotFound();
    const reads = request.method === "GET";
    if (reads) requirePlainRetrieve(url.searchParams);
    else if (options.allowDelete !== true) {
      throw new RequestError(403, "delete_not_allowed", "This endpoint does not let clients delete responses", { noRetry: true });
    }
    const slot = runs.start(request, caller);
    try {
      if (reads) return jsonResponse(storedResponse(id, ref, await storage.conversations.read(caller, ref)));
      await storage.conversations.delete(caller, ref);
      return jsonResponse({ id, object: "response.deleted", deleted: true });
    } finally {
      await slot.finish();
    }
  }

  /** The error object of a failure, with its status. Only a `RequestError` keeps its own message. */
  function describe(error: unknown): {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: object;
  } {
    if (error instanceof ReplacedResponseError) {
      const failed = describe(error.cause);
      return { ...failed, body: { ...failed.body, latest_response_id: error.latestId } };
    }
    if (error instanceof RequestError) {
      return {
        status: error.status,
        headers: error.headers,
        body: { ...errorBody(error.status, error.code, error.message, error.param), ...error.details },
      };
    }
    const { correlationId, message } = hostErrorBody(error, {
      ...(agent.config?.host?.log ? { logger: agent.config.host.log } : {}),
      context: "openai.request",
    });
    const id = correlationId ?? "";
    return {
      status: 500,
      headers: { "x-should-retry": "false", "x-request-id": id },
      body: { ...errorBody(500, "internal_error", message), correlation_id: id },
    };
  }

  const handler = async (request: Request): Promise<Response> => {
    const probe = await options.lifecycle?.respond(request);
    if (probe) return probe;
    try {
      return await route(request);
    } catch (error) {
      const { status, headers, body } = describe(error);
      return jsonResponse({ error: body }, status, headers);
    }
  };
  const close = async () => {
    await runs.close();
    await storage?.conversations.closeAll();
  };
  return Object.assign(handler, { close });
}

function responseStorage(
  agent: Agent,
  options: CreateOpenAIHandlerOptions,
  limits: ResolvedOpenAILimits,
  keepSessions: boolean,
): ResponseStorage | undefined {
  if (options.store !== true) return undefined;
  const ids = new ResponseIds(options.responseIdKey);
  return { ids, conversations: new Conversations({ agent, limits, ids, keepSessions }) };
}

/** The runs' redactor: the host's or the agent's, plus the key that signs response ids. */
function runRedactor(agent: Agent, own: SecretRedactor | undefined, secret: string | undefined): SecretRedactor | undefined {
  if (secret === undefined) return own;
  const base = own ?? agent.config?.redactor;
  return {
    redact: (value) => {
      const masked = redactSecrets(value, [secret]);
      return base ? base.redact(masked) : masked;
    },
  };
}

async function authorizeCall(agent: Agent, options: CreateOpenAIHandlerOptions, request: Request): Promise<Caller> {
  let result: OpenAIAuthorization | false;
  try {
    result = await options.authorize({ request, signal: request.signal });
  } catch {
    // The reason is the host's own; a caller learns only that the key was not accepted.
    result = false;
  }
  const principal = result ? result.principal : undefined;
  if (!result || !principal || typeof principal.kind !== "string" || typeof principal.id !== "string" || principal.id === "") {
    throw new RequestError(401, "invalid_api_key", "Unauthorized", { headers: { "www-authenticate": "Bearer" } });
  }
  const derived = agent.config?.ownership?.userId !== undefined ? {} : { userId: principalKeyOf(principal) };
  return { principal, ownership: result.ownership ?? derived };
}

function errorBody(status: number, code: string, message: string, param?: string) {
  return { message, type: errorType(status), param: param ?? null, code };
}

/** The API's `error.type` for a status. */
function errorType(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 429) return "rate_limit_error";
  return status >= 500 ? "server_error" : "invalid_request_error";
}

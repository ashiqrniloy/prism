import { type Agent, createAgent, providerDone, providerTextDelta, type Session } from "@arnilo/prism";
import { mockProvider } from "@arnilo/prism/testing";
import {
  BodyReadError,
  bearerMatches,
  createSessionRegistry,
  createSseWriter,
  hostErrorBody,
  hostOriginGate,
  parseSseStream,
  principalKeyOf,
  RegistryError,
  readBoundedBody,
  resolveTokenRef,
} from "@arnilo/prism-hosts/kit";

// A custom HTTP host built from `@arnilo/prism-hosts/kit`: the Host/Origin gate, a bearer token read from a
// secret ref, the bounded body reader, the session registry and the SSE writer around one agent. The
// handler takes a web-standard `Request`, so `Bun.serve({ fetch: host.fetch })` or any fetch-style server
// can serve it; the demo calls it in-process (no socket, mock provider, dummy token).

export interface KitHostOptions {
  /** Exact `Host` header values the host answers. Never empty in production: an empty list refuses everything. */
  readonly allowedHosts: readonly string[];
  /** An `env:` or `keyring:` ref; a literal token is refused. */
  readonly tokenRef: string;
  readonly maxBodyBytes?: number;
}

export async function createKitHost(agent: Agent, options: KitHostOptions) {
  const gate = hostOriginGate({ allowedHosts: options.allowedHosts });
  const token = await resolveTokenRef(options.tokenRef);
  const maxBodyBytes = options.maxBodyBytes ?? 16_384;
  // One token, one principal; a host with several callers maps each token or identity to its own principal.
  const principal = principalKeyOf({ kind: "bearer", id: "default" });
  const sessions = createSessionRegistry<string, Session>({
    idleMs: 900_000,
    maxOpen: 256,
    maxPerPrincipal: 32,
    close: async (session, { held }) => {
      if (held) session.abort("closed");
      await session.close();
    },
  });

  const json = (status: number, body: unknown) => Response.json(body, { status });

  async function fetch(request: Request): Promise<Response> {
    // 1. Host/Origin before anything else, then the bearer.
    const refused = gate(request);
    if (refused) return json(403, { code: refused, message: "Forbidden" });
    if (!bearerMatches(request.headers.get("authorization"), token)) return json(401, { code: "unauthorized", message: "Unauthorized" });
    if (request.method !== "POST" || new URL(request.url).pathname !== "/chat")
      return json(404, { code: "not_found", message: "Not found" });

    // 2. A bounded body: a declared or streamed size over the cap never reaches JSON.parse.
    let input: { sessionId?: unknown; prompt?: unknown };
    try {
      input = JSON.parse(new TextDecoder().decode(await readBoundedBody(request, maxBodyBytes, request.signal)));
    } catch (error) {
      if (error instanceof BodyReadError && error.reason === "too_large")
        return json(413, { code: "too_large", message: "Body too large" });
      return json(400, { code: "invalid_params", message: "Body must be JSON" });
    }
    if (typeof input.sessionId !== "string" || typeof input.prompt !== "string") {
      return json(400, { code: "invalid_params", message: "sessionId and prompt are strings" });
    }
    const { sessionId, prompt } = input;

    // 3. One open session per id, held for this request; idle sessions close after idleMs.
    let session: Session;
    try {
      session = await sessions.acquire(sessionId, principal, () => agent.session({ id: sessionId, create: true }));
    } catch (error) {
      if (error instanceof RegistryError) return json(error.reason === "full" ? 429 : 409, { code: "busy", message: error.reason });
      return json(500, hostErrorBody(error, { logger: agent.config.host?.log, context: "kit-host.open" }));
    }

    // 4. Stream the run as SSE, pulled at the client's pace; the session goes back to the registry when it ends.
    async function* frames() {
      for await (const event of session.stream(prompt, { signal: request.signal })) {
        yield { event: event.type, data: JSON.stringify(event) };
      }
    }
    return createSseWriter({
      source: frames(),
      signal: request.signal,
      onError: (error) => ({
        event: "error",
        data: JSON.stringify(hostErrorBody(error, { logger: agent.config.host?.log, context: "kit-host.run" })),
      }),
      onClose: async (sourceEnded) => {
        try {
          await sourceEnded;
        } finally {
          sessions.release(sessionId, session);
        }
      },
    }).response();
  }

  return { fetch, sessions, close: () => sessions.closeAll() };
}

export async function demo() {
  process.env.HOST_KIT_DEMO_TOKEN ??= "host-kit-demo-dummy";
  const agent = await createAgent({
    model: { provider: "mock", model: "demo" },
    packages: [
      mockProvider([
        [providerTextDelta("Hello from the kit host."), providerDone()],
        [providerTextDelta("Same session, second turn."), providerDone()],
      ]),
    ],
  });
  const host = await createKitHost(agent, {
    allowedHosts: ["agent.example.test"],
    tokenRef: "env:HOST_KIT_DEMO_TOKEN",
    maxBodyBytes: 1_024,
  });
  const token = process.env.HOST_KIT_DEMO_TOKEN;
  const post = (body: string, headers: Record<string, string> = {}) =>
    host.fetch(
      new Request("http://agent.example.test/chat", {
        method: "POST",
        headers: { host: "agent.example.test", authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
        body,
      }),
    );
  const chat = async (prompt: string) => {
    const response = await post(JSON.stringify({ sessionId: "s-1", prompt }));
    const events: string[] = [];
    let text = "";
    for await (const frame of parseSseStream(response.body as ReadableStream<Uint8Array>, { maxFrameBytes: 65_536 })) {
      events.push(frame.event ?? "message");
      const event = JSON.parse(frame.data) as { type: string; content?: { type: string; text?: string } };
      if (event.type === "message.delta" && event.content?.type === "text") text += event.content.text ?? "";
    }
    return { status: response.status, contentType: response.headers.get("content-type"), events, text };
  };

  const foreignHost = (await post("{}", { host: "evil.example.test" })).status;
  const noBearer = (await post("{}", { authorization: "Bearer wrong" })).status;
  const tooLarge = (await post(JSON.stringify({ sessionId: "s-1", prompt: "x".repeat(2_048) }))).status;
  const first = await chat("Hi");
  const second = await chat("Again");
  const openSessions = host.sessions.size;
  await host.close();
  return {
    foreignHost,
    noBearer,
    tooLarge,
    firstStatus: first.status,
    contentType: first.contentType,
    completed: first.events.includes("run.completed") && second.events.includes("run.completed"),
    firstText: first.text,
    secondText: second.text,
    openSessions,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo()));

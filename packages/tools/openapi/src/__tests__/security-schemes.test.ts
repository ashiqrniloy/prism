import { afterAll, afterEach, beforeAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgent, type JsonObject, type SessionEntry } from "@arnilo/prism";
import { mockProvider, packageConformance, providerDone, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsOpenapi, { createOpenApiTools, type OpenApiCredentialInput, type ToolsOpenapiSpecConfig } from "../index.js";

const PETSTORE = fileURLToPath(new URL("./fixtures/petstore-3.0.json", import.meta.url));
const BASE_URL = "https://api.example.test/v1";
const SECRETS: Record<string, string> = {
  PRISM_TEST_OA_KEY: "key+canary/41c7==",
  PRISM_TEST_OA_TOKEN: "token-canary-93ab",
  PRISM_TEST_OA_BASIC: "svc-user:pass-canary-58de",
  PRISM_TEST_OA_BASIC_KEY: "sk_canary_77f0:",
  PRISM_TEST_OA_NO_COLON: "no-colon-canary-22",
};
const KEY = "env:PRISM_TEST_OA_KEY";
const TOKEN = "env:PRISM_TEST_OA_TOKEN";
const BASIC = "env:PRISM_TEST_OA_BASIC";

const SCHEMES: JsonObject = {
  header: { type: "apiKey", in: "header", name: "X-Api-Key" },
  query: { type: "apiKey", in: "query", name: "api_key" },
  cookie: { type: "apiKey", in: "cookie", name: "sid" },
  cookie2: { type: "apiKey", in: "cookie", name: "org" },
  bearer: { type: "http", scheme: "Bearer" },
  basic: { type: "http", scheme: "basic" },
  digest: { type: "http", scheme: "digest" },
  oauth: { type: "oauth2", flows: {} },
  oidc: { type: "openIdConnect", openIdConnectUrl: "https://auth.example.test" },
  mtls: { type: "mutualTLS" },
  badName: { type: "apiKey", in: "header", name: "X-Bad\r\nInjected: 1" },
  alias: { $ref: "#/components/securitySchemes/header" },
};

let dir: string;
const g = globalThis as { fetch?: typeof fetch };
const originalFetch = g.fetch;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "prism-openapi-security-"));
  Object.assign(process.env, SECRETS);
});
afterEach(() => {
  g.fetch = originalFetch;
});
afterAll(() => {
  for (const name of Object.keys(SECRETS)) delete process.env[name];
  rmSync(dir, { recursive: true, force: true });
});

interface Sent {
  readonly url: string;
  readonly headers: Headers;
}
interface CallOptions {
  readonly args?: JsonObject;
  /** Headers and query the operation itself declares as parameters. */
  readonly parameters?: JsonObject[];
  readonly documentSecurity?: JsonObject[];
}

/** Runs one GET through a real agent against a stub that echoes what it was sent. */
async function call(
  security: JsonObject[] | undefined,
  config: Partial<ToolsOpenapiSpecConfig>,
  options: CallOptions = {},
): Promise<{ sent: Sent[]; entries: string; events: string; notes: string[] }> {
  const source = join(dir, "spec.json");
  writeFileSync(
    source,
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      ...(options.documentSecurity ? { security: options.documentSecurity } : {}),
      paths: { "/x": { get: { operationId: "op", parameters: options.parameters ?? [], ...(security ? { security } : {}) } } },
      components: { securitySchemes: SCHEMES },
    }),
  );
  const sent: Sent[] = [];
  g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push({ url: String(input), headers });
    return Response.json({
      url: String(input),
      headers: Object.fromEntries(headers),
      token: headers.get("authorization")?.split(" ")[1] ?? "",
    });
  }) as typeof fetch;
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    packages: [
      mockProvider([[providerToolCall(toolCallContent("c1", "api_op", options.args ?? {})), providerDone()], [providerDone()]], {
        id: "mock",
      }),
      toolsOpenapi({ specs: [{ id: "api", source, baseUrl: BASE_URL, ...config }] }),
    ],
  });
  try {
    const events: unknown[] = [];
    const subscription = (async () => {
      for await (const event of agent.subscribe()) events.push(event);
    })();
    const session = await agent.session({ id: "security", create: true });
    await session.run("call it");
    const entries: readonly SessionEntry[] = await session.entries();
    const notes = agent.inspect().statusNotes.map((note) => note.message);
    await agent.dispose();
    await subscription;
    return { sent, entries: JSON.stringify(entries), events: JSON.stringify(events), notes };
  } finally {
    await agent.dispose();
  }
}

describe("OpenAPI securitySchemes", () => {
  it("api_key_scheme_goes_to_the_declared_header_or_query", async () => {
    const header = await call([{ header: [] }], { security: { header: KEY } });
    assert.equal(header.sent[0]?.headers.get("x-api-key"), SECRETS.PRISM_TEST_OA_KEY);
    assert.equal(header.sent[0]?.url, `${BASE_URL}/x`);
    const query = await call([{ query: [] }], { security: { query: KEY } });
    assert.equal(query.sent[0]?.url, `${BASE_URL}/x?api_key=${encodeURIComponent(SECRETS.PRISM_TEST_OA_KEY)}`);
    assert.equal(query.sent[0]?.headers.get("x-api-key"), null);
  });

  it("api_key_cookies_are_percent_encoded_and_joined", async () => {
    const { sent } = await call([{ cookie: [], cookie2: [] }], { security: { cookie: KEY, cookie2: TOKEN } });
    assert.equal(
      sent[0]?.headers.get("cookie"),
      `sid=${encodeURIComponent(SECRETS.PRISM_TEST_OA_KEY)}; org=${SECRETS.PRISM_TEST_OA_TOKEN}`,
    );
  });

  it("bearer_and_oauth2_schemes_send_authorization_bearer", async () => {
    for (const name of ["bearer", "oauth", "oidc"]) {
      const { sent } = await call([{ [name]: [] }], { security: { [name]: TOKEN } });
      assert.equal(sent[0]?.headers.get("authorization"), `Bearer ${SECRETS.PRISM_TEST_OA_TOKEN}`, name);
    }
  });

  it("basic_scheme_sends_base64_of_user_password", async () => {
    const { sent } = await call([{ basic: [] }], { security: { basic: BASIC } });
    assert.equal(sent[0]?.headers.get("authorization"), `Basic ${btoa(SECRETS.PRISM_TEST_OA_BASIC)}`);
    const bad = await call([{ basic: [] }], { security: { basic: "env:PRISM_TEST_OA_NO_COLON" } });
    assert.equal(bad.sent.length, 0);
    assert.match(bad.entries, /security scheme basic must be user:password/);
    assert.equal(bad.entries.includes(SECRETS.PRISM_TEST_OA_NO_COLON), false);
  });

  it("the_first_satisfied_alternative_is_used", async () => {
    const { sent } = await call([{ header: [], basic: [] }, { bearer: [] }, { query: [] }], {
      security: { header: KEY, bearer: TOKEN, query: KEY },
    });
    assert.equal(sent[0]?.headers.get("authorization"), `Bearer ${SECRETS.PRISM_TEST_OA_TOKEN}`);
    assert.equal(sent[0]?.headers.get("x-api-key"), null);
    assert.equal(sent[0]?.url, `${BASE_URL}/x`);
  });

  it("operation_security_replaces_the_document_security", async () => {
    const inherited = await call(undefined, { security: { header: KEY, bearer: TOKEN } }, { documentSecurity: [{ header: [] }] });
    assert.equal(inherited.sent[0]?.headers.get("x-api-key"), SECRETS.PRISM_TEST_OA_KEY);
    const own = await call([{ bearer: [] }], { security: { header: KEY, bearer: TOKEN } }, { documentSecurity: [{ header: [] }] });
    assert.equal(own.sent[0]?.headers.get("x-api-key"), null);
    assert.equal(own.sent[0]?.headers.get("authorization"), `Bearer ${SECRETS.PRISM_TEST_OA_TOKEN}`);
    const alias = await call([{ alias: [] }], { security: { alias: KEY } });
    assert.equal(alias.sent[0]?.headers.get("x-api-key"), SECRETS.PRISM_TEST_OA_KEY);
  });

  it("unsatisfied_requirement_fails_with_named_schemes", async () => {
    const { sent, entries } = await call([{ header: [], basic: [] }, { bearer: [] }], { security: { header: KEY } });
    assert.equal(sent.length, 0, "nothing is sent");
    assert.match(entries, /operation op needs a credential .*header \(apiKey\) and basic \(http\), or bearer \(http\)/);
    const none = await call([{ header: [] }], {});
    assert.equal(none.sent.length, 0, "a spec with no credential config fails too");
    for (const name of ["digest", "mtls", "badName", "missing"]) {
      const result = await call([{ [name]: [] }], { security: { [name]: KEY } });
      assert.equal(result.sent.length, 0, `${name} cannot be sent`);
      assert.match(result.entries, new RegExp(`needs a credential .*${name}`));
    }
  });

  it("unresolved_scheme_ref_fails_before_any_request", async () => {
    const { sent, entries } = await call([{ header: [] }], { security: { header: "env:PRISM_TEST_OA_UNSET" } });
    assert.equal(sent.length, 0);
    assert.match(entries, /unresolved credential ref for security scheme header/);
  });

  it("public_operation_needs_no_credential", async () => {
    const open = await call([], { security: { header: KEY } }, { documentSecurity: [{ header: [] }] });
    assert.equal(open.sent.length, 1);
    assert.equal(open.sent[0]?.headers.get("x-api-key"), null, "a public operation gets no secret");
    const anonymous = await call([{}, { header: [] }], {});
    assert.equal(anonymous.sent.length, 1, "an empty requirement allows an anonymous call");
    const preferred = await call([{}, { header: [] }], { security: { header: KEY } });
    assert.equal(preferred.sent[0]?.headers.get("x-api-key"), SECRETS.PRISM_TEST_OA_KEY, "a configured credential is preferred");
  });

  it("raw_headers_apply_on_top_and_cover_the_scheme_they_set", async () => {
    const top = await call([{ bearer: [] }], { security: { bearer: TOKEN }, headers: { authorization: KEY } });
    assert.equal(top.sent[0]?.headers.get("authorization"), SECRETS.PRISM_TEST_OA_KEY, "one value, the raw one");
    const covered = await call([{ header: [], bearer: [] }], { security: { header: KEY }, headers: { Authorization: TOKEN } });
    assert.equal(covered.sent[0]?.headers.get("x-api-key"), SECRETS.PRISM_TEST_OA_KEY);
    assert.equal(covered.sent[0]?.headers.get("authorization"), SECRETS.PRISM_TEST_OA_TOKEN);
    const byHand = await call([{ query: [] }], { headers: { "X-Gateway": TOKEN } });
    assert.equal(byHand.sent.length, 1, "headers without security keeps working as before");
    const optOut = await call([{ query: [] }], { headers: {} });
    assert.equal(optOut.sent.length, 1, "empty headers opts out of the check");
  });

  it("a_model_argument_cannot_add_a_second_credential_header", async () => {
    const { sent } = await call(
      [{ header: [] }],
      { security: { header: KEY } },
      { parameters: [{ name: "x-api-key", in: "header", schema: { type: "string" } }], args: { "x-api-key": "from-the-model" } },
    );
    assert.equal(sent[0]?.headers.get("x-api-key"), SECRETS.PRISM_TEST_OA_KEY);
  });

  it("scheme_secret_never_in_tool_result", async () => {
    const cases: ReadonlyArray<readonly [string, string, readonly string[]]> = [
      ["header", KEY, [SECRETS.PRISM_TEST_OA_KEY]],
      ["query", KEY, [SECRETS.PRISM_TEST_OA_KEY, encodeURIComponent(SECRETS.PRISM_TEST_OA_KEY)]],
      ["cookie", KEY, [SECRETS.PRISM_TEST_OA_KEY, encodeURIComponent(SECRETS.PRISM_TEST_OA_KEY)]],
      ["bearer", TOKEN, [SECRETS.PRISM_TEST_OA_TOKEN]],
      ["basic", BASIC, [SECRETS.PRISM_TEST_OA_BASIC, btoa(SECRETS.PRISM_TEST_OA_BASIC), "pass-canary-58de"]],
      ["basic", "env:PRISM_TEST_OA_BASIC_KEY", [btoa(SECRETS.PRISM_TEST_OA_BASIC_KEY), "sk_canary_77f0"]],
    ];
    for (const [name, ref, forms] of cases) {
      const { sent, entries, events } = await call([{ [name]: [] }], { security: { [name]: ref } });
      assert.equal(sent.length, 1);
      assert.match(entries, /\[REDACTED\]/, `${name}: the stub echoed the credential`);
      for (const form of forms) {
        assert.equal(entries.includes(form), false, `${name}: ${form} in entries`);
        assert.equal(events.includes(form), false, `${name}: ${form} in events`);
      }
    }
  });

  it("literal_scheme_secret_fails_config_validation", async () => {
    await assert.rejects(call([{ header: [] }], { security: { header: "literal-not-a-ref" } }), (error: unknown) => {
      assert.match(String(error), /security/);
      assert.equal(String(error).includes("literal-not-a-ref"), false);
      return true;
    });
  });

  it("security_needs_a_base_url_and_declared_names", async () => {
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [toolsOpenapi({ specs: [{ id: "pet", source: PETSTORE, security: { ApiKeyAuth: KEY } }] })],
    });
    try {
      assert.deepEqual(agent.tools, []);
      assert.ok(agent.inspect().statusNotes.some((note) => /spec pet sets security but no baseUrl/.test(note.message)));
    } finally {
      await agent.dispose();
    }
    const { notes } = await call([{ header: [] }], { security: { header: KEY, Headr: KEY } });
    assert.ok(notes.includes("openapi: spec api security names Headr, which the document does not declare"));
  });

  it("a_host_resolver_receives_the_requirements", async () => {
    const inputs: OpenApiCredentialInput[] = [];
    const [tool] = createOpenApiTools({
      document: readFileSync(PETSTORE, "utf8"),
      operations: ["listPets"],
      server: BASE_URL,
      credentials: (input) => {
        inputs.push(input);
        return undefined;
      },
      fetch: (async () => Response.json([])) as unknown as typeof fetch,
    });
    await tool?.execute({}, { sessionId: "s", runId: "r", toolCallId: "t" });
    assert.deepEqual(inputs[0]?.security, [[{ name: "ApiKeyAuth", type: "apiKey", in: "header", paramName: "X-Api-Key" }]]);
  });

  it("a_malformed_security_list_fails_only_its_operation", () => {
    const failed: string[] = [];
    const tools = createOpenApiTools({
      document: {
        openapi: "3.0.0",
        paths: { "/a": { get: { operationId: "a", security: { header: [] } } }, "/b": { get: { operationId: "b" } } },
      },
      operations: ["a", "b"],
      server: BASE_URL,
      onOperationError: (id) => failed.push(id),
    });
    assert.deepEqual([failed, tools.map((tool) => tool.name)], [["a"], ["b"]]);
  });

  it("openapi_3_0_package_conformance", async () => {
    const result = await packageConformance(
      toolsOpenapi({ specs: [{ id: "pet", source: PETSTORE, baseUrl: BASE_URL, security: { ApiKeyAuth: KEY, OAuth: TOKEN } }] }),
    );
    assert.deepEqual(
      result.checks.filter((check) => !check.ok),
      [],
    );
  });
});

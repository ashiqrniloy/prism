import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { JsonObject, ToolExecutionContext } from "@arnilo/prism";
import type { CompiledParameter } from "../compile.js";
import { serializeParameter } from "../execute.js";
import { createOpenApiTools, OpenApiToolError, resolveOpenApiLimits } from "../index.js";
import { loadSpecDocument, selectOperations } from "../specs.js";

const SERVER = "https://api.example.com";

function context(): ToolExecutionContext {
  return { sessionId: "s", runId: "r", toolCallId: "t1" };
}

function document(parameters: JsonObject[], path = "/repos/{owner}/{repo}"): JsonObject {
  return {
    openapi: "3.1.0",
    info: { title: "styles", version: "1" },
    servers: [{ url: SERVER }],
    paths: { [path]: { get: { operationId: "getRepo", parameters } } },
  };
}

const OWNER_REPO: JsonObject[] = [
  { name: "owner", in: "path", required: true, schema: { type: "string" } },
  { name: "repo", in: "path", required: true, schema: { type: "string" } },
];

/** Compiles `getRepo`, calls it once with `args`, and returns the request URL and headers. */
async function call(parameters: JsonObject[], args: JsonObject, path?: string): Promise<{ url: string; headers: Headers }> {
  let seen: { url: string; headers: Headers } | undefined;
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen = { url: String(url), headers: new Headers(init?.headers) };
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;
  const [tool] = createOpenApiTools({ document: document(parameters, path), operations: ["getRepo"], server: SERVER, fetch });
  await tool.execute(args, context());
  assert.ok(seen, "fetch was called");
  return seen;
}

function param(overrides: Partial<CompiledParameter>): CompiledParameter {
  return { name: "tags", location: "query", required: false, schema: {}, style: "form", explode: true, ...overrides };
}

function compileErrors(parameters: JsonObject[]): string[] {
  const reported: string[] = [];
  const tools = createOpenApiTools({
    document: document(parameters),
    operations: ["getRepo"],
    server: SERVER,
    onOperationError: (operationId, error) => reported.push(`${operationId}: ${(error as Error).message}`),
  });
  assert.equal(tools.length, 0, "the operation is skipped");
  return reported;
}

describe("openapi parameter serialization", () => {
  it("array_query_explodes_by_default", async () => {
    // tools-work OA-1 probe: before, `?tags=x%2Cy&filter=%5Bobject+Object%5D`.
    const { url } = await call(
      [
        ...OWNER_REPO,
        { name: "tags", in: "query", schema: { type: "array", items: { type: "string" } } },
        { name: "filter", in: "query", schema: { type: "object" } },
      ],
      { owner: "a", repo: "b", tags: ["x", "y"], filter: { a: 1 } },
    );
    assert.equal(url, `${SERVER}/repos/a/b?tags=x&tags=y&a=1`);
  });

  it("object_query_form_explode", async () => {
    const exploded = await call([...OWNER_REPO, { name: "filter", in: "query", schema: { type: "object" } }], {
      owner: "a",
      repo: "b",
      filter: { a: 1, b: "two words" },
    });
    assert.equal(exploded.url, `${SERVER}/repos/a/b?a=1&b=two%20words`);
    const flat = await call([...OWNER_REPO, { name: "filter", in: "query", explode: false, schema: { type: "object" } }], {
      owner: "a",
      repo: "b",
      filter: { a: 1, b: 2 },
    });
    assert.equal(flat.url, `${SERVER}/repos/a/b?filter=a,1,b,2`);
  });

  it("array_query_form_without_explode_keeps_the_delimiter_literal", async () => {
    const { url } = await call([...OWNER_REPO, { name: "tags", in: "query", explode: false, schema: { type: "array" } }], {
      owner: "a",
      repo: "b",
      tags: ["x,1", "y"],
    });
    assert.equal(url, `${SERVER}/repos/a/b?tags=x%2C1,y`, "a comma inside a value is encoded; the delimiter is not");
  });

  it("deep_object_query", async () => {
    const { url } = await call(
      [...OWNER_REPO, { name: "filter", in: "query", style: "deepObject", explode: true, schema: { type: "object" } }],
      {
        owner: "a",
        repo: "b",
        filter: { a: 1, "b c": true },
      },
    );
    assert.equal(url, `${SERVER}/repos/a/b?filter[a]=1&filter[b%20c]=true`);
  });

  it("delimited_query_arrays", async () => {
    const parameters: JsonObject[] = [
      ...OWNER_REPO,
      { name: "s", in: "query", style: "spaceDelimited", schema: { type: "array" } },
      { name: "p", in: "query", style: "pipeDelimited", explode: false, schema: { type: "array" } },
    ];
    const { url } = await call(parameters, { owner: "a", repo: "b", s: ["x", "y"], p: ["x", "y|z"] });
    assert.equal(url, `${SERVER}/repos/a/b?s=x%20y&p=x|y%7Cz`);
  });

  it("simple_path_array", async () => {
    const arrayPath = await call(
      [{ name: "ids", in: "path", required: true, schema: { type: "array" } }],
      { ids: ["x", "y/z"] },
      "/items/{ids}",
    );
    assert.equal(arrayPath.url, `${SERVER}/items/x,y%2Fz`, "each item is encoded; one segment");
    const objectPath = await call(
      [{ name: "key", in: "path", required: true, explode: true, schema: { type: "object" } }],
      { key: { a: 1, b: 2 } },
      "/items/{key}",
    );
    assert.equal(objectPath.url, `${SERVER}/items/a=1,b=2`);
  });

  it("simple_header_values", async () => {
    const { headers } = await call(
      [
        ...OWNER_REPO,
        { name: "X-Ids", in: "header", schema: { type: "array" } },
        { name: "X-Pair", in: "header", schema: { type: "object" } },
      ],
      { owner: "a", repo: "b", "X-Ids": ["1", "2"], "X-Pair": { a: 1, b: 2 } },
    );
    assert.equal(headers.get("x-ids"), "1,2");
    assert.equal(headers.get("x-pair"), "a,1,b,2");
  });

  it("nested_values_are_refused_before_any_request", async () => {
    let fetched = false;
    const fetch = (async () => {
      fetched = true;
      return new Response("{}");
    }) as unknown as typeof globalThis.fetch;
    const [tool] = createOpenApiTools({
      document: document([...OWNER_REPO, { name: "tags", in: "query", schema: { type: "array" } }]),
      operations: ["getRepo"],
      server: SERVER,
      fetch,
    });
    await assert.rejects(
      async () => tool.execute({ owner: "a", repo: "b", tags: [{ a: 1 }] }, context()),
      (error: unknown) => {
        assert.ok(error instanceof OpenApiToolError);
        assert.equal(error.code, "ERR_PRISM_OPENAPI_SCHEMA_BOUNDS");
        assert.match(error.message, /tags .*primitive/);
        return true;
      },
    );
    assert.equal(fetched, false);
  });

  it("serialize_parameter_table", () => {
    assert.deepEqual(serializeParameter(param({}), ["x", "y"]), [
      ["tags", "x"],
      ["tags", "y"],
    ]);
    assert.deepEqual(serializeParameter(param({}), []), [["tags", ""]]);
    assert.deepEqual(serializeParameter(param({ explode: false }), { a: 1, b: 2 }), [["tags", "a,1,b,2"]]);
    assert.deepEqual(serializeParameter(param({ location: "header", style: "simple", explode: false, name: "X-A" }), ["a b", "c"]), [
      ["X-A", "a b,c"],
    ]);
    assert.deepEqual(serializeParameter(param({}), 3), [["tags", "3"]]);
    assert.throws(() => serializeParameter(param({ style: "deepObject" }), ["x"]), OpenApiToolError);
    assert.throws(() => serializeParameter(param({ style: "pipeDelimited", explode: false }), { a: 1 }), OpenApiToolError);
  });

  it("unsupported_style_skips_operation", () => {
    for (const [parameter, reason] of [
      [
        { name: "owner", in: "path", required: true, style: "matrix", schema: { type: "string" } },
        /owner .*style matrix is unsupported in path/,
      ],
      [{ name: "q", in: "query", style: "label", schema: { type: "string" } }, /q .*style label is unsupported in query/],
      [{ name: "h", in: "header", style: "form", schema: { type: "string" } }, /h .*style form is unsupported in header/],
      [
        { name: "q", in: "query", style: "spaceDelimited", explode: true, schema: { type: "array" } },
        /spaceDelimited requires explode: false/,
      ],
      [{ name: "q", in: "query", style: "deepObject", explode: false, schema: { type: "object" } }, /deepObject requires explode: true/],
      [
        { name: "q", in: "query", style: "deepObject", schema: { type: "object", properties: { inner: { type: "object" } } } },
        /deepObject supports objects of primitive values only/,
      ],
    ] as const) {
      const parameters: JsonObject[] = parameter.in === "path" ? [parameter, OWNER_REPO[1]] : [...OWNER_REPO, parameter];
      const reported = compileErrors(parameters);
      assert.equal(reported.length, 1);
      assert.match(reported[0], /^getRepo: /);
      assert.match(reported[0], reason);
    }
  });

  it("credential_and_pagination_query_keep_literal_delimiters", async () => {
    const urls: string[] = [];
    const fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      const page = urls.length === 1 ? { items: [1], next: "p 2" } : { items: [2] };
      return new Response(JSON.stringify(page), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof globalThis.fetch;
    const [tool] = createOpenApiTools({
      document: document([
        ...OWNER_REPO,
        { name: "tags", in: "query", explode: false, schema: { type: "array" } },
        { name: "page", in: "query", schema: { type: "string" } },
      ]),
      operations: ["getRepo"],
      server: SERVER,
      fetch,
      credentials: async () => ({ query: { key: "k,1" } }),
      pagination: { pageParam: "page" },
    });
    await tool.execute({ owner: "a", repo: "b", tags: ["x", "y"], page: "p1" }, context());
    assert.deepEqual(urls, [`${SERVER}/repos/a/b?tags=x,y&page=p1&key=k%2C1`, `${SERVER}/repos/a/b?tags=x,y&key=k%2C1&page=p%202`]);
  });

  it("exclude_applies_with_include", () => {
    const doc: JsonObject = {
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: { "/a": { get: { operationId: "a" }, post: { operationId: "b" } } },
    };
    assert.deepEqual(selectOperations(doc, { id: "s", source: "x", include: ["a", "b"], exclude: ["b"] }), ["a"]);
    assert.deepEqual(selectOperations(doc, { id: "s", source: "x", exclude: ["a"] }), ["b"]);
  });

  it("http_source_needs_allow_http_and_a_loopback_host", async () => {
    const limits = resolveOpenApiLimits(undefined);
    await assert.rejects(
      loadSpecDocument({ id: "local", source: "http://127.0.0.1:1/spec.json" }, limits),
      /must be https: \(set allowHttp/,
    );
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ openapi: "3.1.0" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const loaded = await loadSpecDocument({ id: "local", source: `http://127.0.0.1:${port}/spec.json`, allowHttp: true }, limits);
      assert.deepEqual(loaded, { openapi: "3.1.0" });
      await assert.rejects(
        loadSpecDocument({ id: "remote", source: "http://api.example.com/spec.json", allowHttp: true }, limits),
        /loopback/,
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

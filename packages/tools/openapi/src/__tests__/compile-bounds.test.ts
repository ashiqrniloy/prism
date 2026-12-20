import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, type JsonObject } from "@arnilo/prism";
import { compileOpenApiDocument } from "../compile.js";
import toolsOpenapi, { createOpenApiTools, OpenApiToolError, resolveOpenApiLimits } from "../index.js";

const SERVER = "https://api.example.com";

/** tools-work OA-S2 probe `blowup`: L levels, four `$ref`s to the next level per schema. */
function fanOutDocument(levels: number): JsonObject {
  const schemas: Record<string, JsonObject> = {};
  for (let i = 0; i < levels; i++) {
    const last = i === levels - 1;
    const properties: Record<string, JsonObject> = {};
    for (let p = 0; p < 4; p++) properties[`p${p}`] = last ? { type: "string" } : { $ref: `#/components/schemas/S${i + 1}` };
    schemas[`S${i}`] = { type: "object", properties };
  }
  return {
    openapi: "3.1.0",
    info: { title: "blowup", version: "1" },
    servers: [{ url: SERVER }],
    paths: {
      "/x": {
        post: {
          operationId: "postX",
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/S0" } } } },
        },
      },
    },
    components: { schemas },
  };
}

/** tools-work OA-S2 probe: recursive `Node`, with an unrelated `getOk`. */
function recursiveDocument(): JsonObject {
  return {
    openapi: "3.1.0",
    info: { title: "tree", version: "1" },
    servers: [{ url: SERVER }],
    paths: {
      "/ok": { get: { operationId: "getOk" } },
      "/n": {
        post: {
          operationId: "postNode",
          requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Node" } } } },
        },
      },
    },
    components: {
      schemas: {
        Node: {
          type: "object",
          properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#/components/schemas/Node" } } },
        },
      },
    },
  };
}

function schemaError(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof OpenApiToolError);
    assert.equal(error.code, "ERR_PRISM_OPENAPI_SCHEMA_BOUNDS");
    assert.match(error.message, pattern);
    return true;
  });
}

describe("openapi schema compile bounds", () => {
  it("fan_out_refs_are_bounded", () => {
    const document = fanOutDocument(11);
    assert.ok(JSON.stringify(document).length < 2_600, "the probe document is about 2.3 KB");
    const started = performance.now();
    schemaError(
      () => compileOpenApiDocument({ document, operations: ["postX"], server: SERVER, limits: resolveOpenApiLimits() }),
      /maxSchemaBytes/,
    );
    assert.ok(performance.now() - started < 100, "fails in under 100 ms");
  });

  it("fan_out_under_the_byte_cap_compiles_and_shares_resolutions", () => {
    const [operation] = compileOpenApiDocument({
      document: fanOutDocument(4),
      operations: ["postX"],
      server: SERVER,
      limits: resolveOpenApiLimits(),
    });
    const body = (operation.parameters.properties as JsonObject).body as JsonObject;
    const p0 = (body.properties as JsonObject).p0 as JsonObject;
    assert.equal(((p0.properties as JsonObject).p3 as JsonObject).type, "object");
    assert.ok(Buffer.byteLength(JSON.stringify(operation.parameters)) <= resolveOpenApiLimits().maxSchemaBytes);
  });

  it("max_schema_bytes_is_exact_on_the_serialized_parameters", () => {
    const limits = resolveOpenApiLimits();
    const [operation] = compileOpenApiDocument({ document: fanOutDocument(4), operations: ["postX"], server: SERVER, limits });
    const size = Buffer.byteLength(JSON.stringify(operation.parameters));
    const tight = resolveOpenApiLimits({ maxSchemaBytes: size });
    assert.equal(compileOpenApiDocument({ document: fanOutDocument(4), operations: ["postX"], server: SERVER, limits: tight }).length, 1);
    schemaError(
      () =>
        compileOpenApiDocument({
          document: fanOutDocument(4),
          operations: ["postX"],
          server: SERVER,
          limits: resolveOpenApiLimits({ maxSchemaBytes: size - 1 }),
        }),
      /maxSchemaBytes/,
    );
  });

  it("max_refs_counts_every_resolution_in_the_operation", () => {
    // L = 3: S0 has 4 refs to S1 and S1 has 4 refs to S2, plus the body ref: 9 per operation.
    // Counted along one path (the old rule) it never exceeds 3.
    const compile = (maxRefs: number) =>
      compileOpenApiDocument({
        document: fanOutDocument(3),
        operations: ["postX"],
        server: SERVER,
        limits: resolveOpenApiLimits({ maxRefs }),
      });
    assert.equal(compile(9).length, 1);
    schemaError(() => compile(8), /maxRefs/);
  });

  it("recursive_schema_compiles_open", () => {
    const compiled = compileOpenApiDocument({
      document: recursiveDocument(),
      operations: ["getOk", "postNode"],
      server: SERVER,
      limits: resolveOpenApiLimits(),
    });
    assert.deepEqual(
      compiled.map((operation) => operation.operationId),
      ["getOk", "postNode"],
    );
    const body = ((compiled[1].parameters.properties as JsonObject).body as JsonObject).properties as JsonObject;
    assert.deepEqual(body.name, { type: "string" });
    assert.deepEqual((body.children as JsonObject).items, {
      description: "recursive #/components/schemas/Node; any value of that shape",
    });
  });

  it("deep_non_recursive_schema_still_fails_max_schema_depth", () => {
    schemaError(
      () =>
        compileOpenApiDocument({
          document: fanOutDocument(6),
          operations: ["postX"],
          server: SERVER,
          limits: resolveOpenApiLimits({ maxSchemaDepth: 6 }),
        }),
      /maxSchemaDepth/,
    );
  });

  it("memoized_ref_reused_deeper_is_depth_checked", () => {
    // `Leaf` is three levels tall; resolved first at depth 2 and then reused under `Wrap` at depth 4.
    const document: JsonObject = {
      openapi: "3.1.0",
      info: { title: "d", version: "1" },
      servers: [{ url: SERVER }],
      paths: {
        "/d": {
          post: {
            operationId: "postD",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { a: { $ref: "#/components/schemas/Leaf" }, b: { $ref: "#/components/schemas/Wrap" } },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Leaf: { type: "object", properties: { x: { type: "object", properties: { y: { type: "string" } } } } },
          Wrap: { type: "object", properties: { w: { $ref: "#/components/schemas/Leaf" } } },
        },
      },
    };
    const compile = (maxSchemaDepth: number) =>
      compileOpenApiDocument({ document, operations: ["postD"], server: SERVER, limits: resolveOpenApiLimits({ maxSchemaDepth }) });
    // Leaf first: deepest level 4. Leaf reused under Wrap: deepest level 6.
    assert.equal(compile(6).length, 1);
    schemaError(() => compile(5), /maxSchemaDepth/);
  });

  it("on_operation_error_skips_and_reports", () => {
    const reported: string[] = [];
    const tools = createOpenApiTools({
      document: fanOutDocument(11),
      operations: ["postX"],
      server: SERVER,
      onOperationError: (operationId, error) => {
        assert.ok(error instanceof OpenApiToolError);
        reported.push(`${operationId}: ${(error as Error).message}`);
      },
    });
    assert.equal(tools.length, 0);
    assert.equal(reported.length, 1);
    assert.match(reported[0], /^postX: .*maxSchemaBytes/);
  });

  it("without_on_operation_error_the_first_error_throws", () => {
    assert.throws(() => createOpenApiTools({ document: fanOutDocument(11), operations: ["postX"], server: SERVER }), OpenApiToolError);
  });

  it("bad_operation_skipped_others_registered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-openapi-bounds-"));
    try {
      const document = recursiveDocument();
      // Make postNode fail another way: a cookie parameter is unsupported.
      const postNode = ((document.paths as JsonObject)["/n"] as JsonObject).post as Record<string, unknown>;
      postNode.parameters = [{ name: "sid", in: "cookie" }];
      const source = join(dir, "tree.json");
      writeFileSync(source, JSON.stringify(document));
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [toolsOpenapi({ specs: [{ id: "tree", source }] })],
      });
      try {
        assert.deepEqual(
          agent.tools.map((tool) => tool.name),
          ["tree_getOk"],
        );
        const notes = agent.inspect().statusNotes.filter((note) => note.level === "warn");
        assert.ok(
          notes.some((note) => /^openapi: spec tree operation postNode skipped: .*cookie/.test(note.message)),
          JSON.stringify(notes),
        );
      } finally {
        await agent.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spec_with_no_compiled_operation_is_skipped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-openapi-bounds-"));
    try {
      const source = join(dir, "blowup.json");
      writeFileSync(source, JSON.stringify(fanOutDocument(11)));
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [toolsOpenapi({ specs: [{ id: "blow", source }] })],
      });
      try {
        assert.deepEqual(agent.tools, []);
        const messages = agent
          .inspect()
          .statusNotes.filter((note) => note.level === "warn")
          .map((note) => note.message);
        assert.ok(messages.some((message) => message.startsWith("openapi: spec blow operation postX skipped:")));
        assert.ok(messages.some((message) => message === "openapi: spec blow skipped: no operation compiled"));
      } finally {
        await agent.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

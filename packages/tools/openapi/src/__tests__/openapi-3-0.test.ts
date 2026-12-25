import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { JsonObject } from "@arnilo/prism";
import { createOpenApiTools, OpenApiToolError } from "../index.js";

const PETSTORE = readFileSync(fileURLToPath(new URL("./fixtures/petstore-3.0.json", import.meta.url)), "utf8");
const SERVER = "https://api.example.test/v1";

/** The compiled `body` argument schema of one 3.0 operation with this body schema. */
function compileBody(schema: JsonObject, schemas: JsonObject = {}, openapi = "3.0.3"): unknown {
  const [tool] = createOpenApiTools({
    document: {
      openapi,
      info: { title: "t", version: "1" },
      paths: { "/x": { post: { operationId: "op", requestBody: { content: { "application/json": { schema } } } } } },
      components: { schemas },
    },
    operations: ["op"],
    server: SERVER,
  });
  return ((tool.parameters as JsonObject).properties as JsonObject).body;
}

describe("OpenAPI 3.0 documents", () => {
  it("openapi_3_0_document_compiles", () => {
    const tools = createOpenApiTools({ document: PETSTORE, operations: ["listPets", "createPet", "health"], server: SERVER });
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["listPets", "createPet", "health"],
    );
    assert.deepEqual((tools[0].parameters as JsonObject).properties, {
      limit: { type: "integer", exclusiveMinimum: 0, maximum: 100 },
    });
    assert.deepEqual(((tools[1].parameters as JsonObject).properties as JsonObject).body, {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        tag: { type: ["string", "null"] },
        // A property that happens to be called "example" is a property, not the keyword.
        example: { type: "string" },
        owner: { type: ["object", "null"], properties: { email: { type: "string" } } },
      },
      additionalProperties: false,
    });
  });

  const table: ReadonlyArray<readonly [name: string, input: JsonObject, expected: JsonObject]> = [
    ["nullable_becomes_a_null_type_union", { type: "string", nullable: true }, { type: ["string", "null"] }],
    ["nullable_false_is_dropped", { type: "string", nullable: false }, { type: "string" }],
    ["nullable_enum_gains_null", { type: "string", nullable: true, enum: ["a"] }, { type: ["string", "null"], enum: ["a", null] }],
    [
      "nullable_enum_keeps_its_null",
      { type: "string", nullable: true, enum: ["a", null] },
      { type: ["string", "null"], enum: ["a", null] },
    ],
    [
      "nullable_without_type_becomes_any_of",
      { allOf: [{ type: "string", nullable: true }], nullable: true },
      { anyOf: [{ allOf: [{ type: ["string", "null"] }] }, { type: "null" }] },
    ],
    [
      "boolean_exclusive_bounds_become_numeric",
      { type: "number", minimum: 1, exclusiveMinimum: true, maximum: 9, exclusiveMaximum: true },
      { type: "number", exclusiveMinimum: 1, exclusiveMaximum: 9 },
    ],
    [
      "false_exclusive_bounds_are_dropped",
      { type: "number", minimum: 1, exclusiveMinimum: false, exclusiveMaximum: true },
      { type: "number", minimum: 1 },
    ],
    ["example_and_extensions_are_dropped", { type: "string", example: "a", "x-go-name": "A" }, { type: "string" }],
    [
      "literal_values_are_untouched",
      { type: "object", default: { nullable: true, example: 1 }, properties: { nullable: { type: "boolean" } } },
      { type: "object", default: { nullable: true, example: 1 }, properties: { nullable: { type: "boolean" } } },
    ],
    [
      "nested_schemas_are_normalized",
      { type: "array", items: { type: "object", additionalProperties: { type: "integer", nullable: true } } },
      { type: "array", items: { type: "object", additionalProperties: { type: ["integer", "null"] } } },
    ],
  ];
  for (const [name, input, expected] of table) it(name, () => assert.deepEqual(compileBody(input), expected));

  it("ref_targets_are_normalized_once_and_ref_siblings_are_ignored", () => {
    const schemas: JsonObject = {
      Node: { type: "object", nullable: true, properties: { next: { $ref: "#/components/schemas/Node" } } },
    };
    const ref = { $ref: "#/components/schemas/Node", nullable: true };
    const node = {
      type: ["object", "null"],
      properties: { next: { description: "recursive #/components/schemas/Node; any value of that shape" } },
    };
    assert.deepEqual(compileBody({ type: "object", properties: { a: ref, b: ref } }, schemas), {
      type: "object",
      properties: { a: node, b: node },
    });
  });

  it("the_caller_document_is_not_changed_and_3_1_is_not_normalized", () => {
    const schema: JsonObject = { type: "string", nullable: true };
    compileBody(schema);
    assert.deepEqual(schema, { type: "string", nullable: true });
    assert.deepEqual(compileBody(schema, {}, "3.1.0"), schema);
  });

  it("a_deep_3_0_schema_fails_on_depth_not_on_the_stack", () => {
    let schema: JsonObject = { type: "string" };
    for (let i = 0; i < 2_000; i += 1) schema = { type: "array", items: schema };
    assert.throws(() => compileBody(schema), /maxSchemaDepth/);
  });

  it("unsupported_versions_are_refused_with_their_version", () => {
    const refused: ReadonlyArray<readonly [JsonObject, string]> = [
      [{ swagger: "2.0" }, "2.0"],
      [{ openapi: "2.0" }, "2.0"],
      [{ openapi: "3.0.5" }, "3.0.5"],
      [{ openapi: "3.10.0" }, "3.10.0"],
      [{ openapi: "3.2.0" }, "3.2.0"],
      [{}, "no version"],
    ];
    for (const [head, version] of refused) {
      assert.throws(
        () => createOpenApiTools({ document: { ...head, paths: {} }, operations: [], server: SERVER }),
        (error: unknown) =>
          error instanceof OpenApiToolError &&
          error.code === "ERR_PRISM_OPENAPI_DOCUMENT_BOUNDS" &&
          error.message.includes(`(found ${version})`),
      );
    }
  });
});

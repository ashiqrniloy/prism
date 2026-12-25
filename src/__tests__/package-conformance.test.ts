// Plan 147 Task 2: the `@arnilo/prism/testing` package conformance suite's own checks. The loop
// half is exercised by `hook-catalog-coverage.test.ts` and `hook-invariants.test.ts`, which import
// the promoted harness from the subpath module.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { definePackage } from "../index.js";
import { bindManifestInstance } from "../packages/define.js";
import { loopConformance, type PackageConformanceResult, packageConformance } from "../testing/index.js";

const check = (result: PackageConformanceResult, name: string) => result.checks.find((entry) => entry.name === name);

describe("packageConformance", () => {
  it("conformance_passes_for_a_well_behaved_package", async () => {
    const started = Date.now();
    const result = await packageConformance(
      definePackage<{ apiKey: string; level: "info" | "warn" }>({
        name: "@acme/well-behaved",
        version: "1.0.0",
        requires: { api: 3 },
        capabilities: ["credentials", "session-state"],
        config: {
          type: "object",
          properties: {
            apiKey: { type: "string", "x-prism-secret": true, default: "env:PRISM_CONF_WELL_BEHAVED" },
            level: { type: "string", enum: ["info", "warn"], default: "info" },
          },
          required: ["apiKey"],
        },
        setup(prism) {
          const counter = prism.state.agent("runs", 0);
          prism.commands.register({
            name: "ping",
            description: "ping",
            run: () => counter.get(),
          });
          prism.hooks.on("run.input", (messages) => messages);
          void prism.credentials.resolve(prism.config.apiKey).then((credential) => {
            if (credential === undefined) prism.status.note("warn", "credential did not resolve");
          });
          prism.status.note("info", "loaded");
        },
      }),
      { config: { apiKey: "env:PRISM_CONF_WELL_BEHAVED" } },
    );
    const elapsed = Date.now() - started;
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    assert.ok(elapsed < 1000, `conformance run took ${elapsed}ms (budget: 1000ms)`);
  });

  it("conformance_passes_for_a_tool_source_package", async () => {
    // Plan 234 Task 4: source tools appear in inspect() while loaded and leave with the package.
    const result = await packageConformance(
      definePackage({
        name: "@acme/tool-source",
        version: "1.0.0",
        requires: { api: 3 },
        setup(prism) {
          prism.tools.source(() => [
            {
              name: "sourced",
              parameters: {},
              effects: ["read"],
              execute: (_args, context) => ({ toolCallId: context.toolCallId, name: "sourced" }),
            },
          ]);
        },
      }),
    );
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
  });

  it("conformance_needs_a_sample_for_each_marked_key", async () => {
    const marked = (sampled: boolean) =>
      definePackage<{ roots?: string[] }>({
        name: "@acme/authority-conformance",
        version: "1.0.0",
        config: {
          type: "object",
          properties: {
            roots: {
              type: "array",
              items: { type: "string" },
              "x-prism-authority": true,
              ...(sampled ? { examples: [["/srv"]] } : {}),
            },
          },
        },
        setup() {},
      });
    const missing = check(await packageConformance(marked(false)), "authority_fields_refused_from_project");
    assert.equal(missing?.ok, false);
    assert.match(missing?.message ?? "", /roots needs a default or examples/);
    assert.equal(check(await packageConformance(marked(true)), "authority_fields_refused_from_project")?.ok, true);
  });

  it("conformance_catches_leak", async () => {
    const result = await packageConformance(
      definePackage({
        name: "@acme/leaky",
        version: "1.0.0",
        requires: { api: 3 },
        setup(prism) {
          const hooks = prism.hooks;
          // Keeps the registrar and registers a hook after teardown has run.
          prism.onDispose(() => {
            setTimeout(() => hooks.on("run.input", (messages) => messages), 0);
          });
        },
      }),
    );
    const leak = check(result, "no_leaks_after_dispose");
    assert.equal(leak?.ok, false, JSON.stringify(result.checks, null, 2));
    assert.match(leak?.message ?? "", /hook run\.input/);
  });

  it("conformance_catches_undeclared_capability", async () => {
    const result = await packageConformance(
      definePackage({
        name: "@acme/undeclared-slot",
        version: "1.0.0",
        requires: { api: 3 },
        setup(prism) {
          prism.slots.loop.provide(prism.slots.loop.default);
        },
      }),
    );
    const capability = check(result, "capabilities_cover_usage");
    assert.equal(capability?.ok, false, JSON.stringify(result.checks, null, 2));
    assert.match(capability?.message ?? "", /slot:loop/);
  });

  it("conformance_flags_undeclared_credentials_store", async () => {
    // Plan 256 Task 18: the recording proxy sees credentials.store/delete, models.decisions and state.log.
    const result = await packageConformance(
      definePackage({
        name: "@acme/undeclared-store",
        version: "1.0.0",
        requires: { api: 3 },
        capabilities: ["credentials"],
        setup(prism) {
          void prism.credentials.store;
          void prism.models.decisions;
        },
      }),
    );
    const capability = check(result, "capabilities_cover_usage");
    assert.equal(capability?.ok, false, JSON.stringify(result.checks, null, 2));
    assert.match(capability?.message ?? "", /credentials:write/);
    assert.match(capability?.message ?? "", /models/);
    assert.doesNotMatch(capability?.message ?? "", /used credentials[,\s]/);
  });

  it("conformance_flags_undeclared_state_log", async () => {
    const result = await packageConformance(
      definePackage({
        name: "@acme/undeclared-log",
        version: "1.0.0",
        requires: { api: 3 },
        setup(prism) {
          void prism.state.log;
        },
      }),
    );
    const capability = check(result, "capabilities_cover_usage");
    assert.equal(capability?.ok, false, JSON.stringify(result.checks, null, 2));
    assert.match(capability?.message ?? "", /session-state/);
  });

  it("conformance_disposes_agent_on_failure", async () => {
    let setups = 0;
    let disposes = 0;
    const result = await packageConformance(
      definePackage({
        name: "@acme/untyped-command",
        version: "1.0.0",
        requires: { api: 3 },
        setup(prism) {
          setups++;
          prism.onDispose(() => {
            disposes++;
          });
          // An untyped throw fails the unavailable_fails_closed leg after its agent is up.
          prism.commands.register({
            name: "boom",
            description: "boom",
            run: () => {
              throw new Error("untyped");
            },
          });
        },
      }),
    );
    assert.equal(check(result, "unavailable_fails_closed")?.ok, false, JSON.stringify(result.checks, null, 2));
    assert.ok(setups > 0);
    assert.equal(disposes, setups, "every agent conformance created was disposed");
  });

  it("conformance_tests_the_narrowed_package", async () => {
    // Plan 256 Task 2: the conformance wrapper keeps `capabilitiesFor`, so the package runs with the narrowed set.
    const result = await packageConformance(
      definePackage<{ ui: boolean }>({
        name: "@acme/narrowed",
        version: "1.0.0",
        requires: { api: 3 },
        capabilities: ["credentials", "host-ui"],
        capabilitiesFor: (config) => (config.ui ? ["credentials", "host-ui"] : ["credentials"]),
        config: { type: "object", properties: { ui: { type: "boolean", default: false } } },
        setup(prism) {
          void prism.host.ui;
        },
      }),
    );
    const capability = check(result, "capabilities_cover_usage");
    assert.equal(capability?.ok, false, JSON.stringify(result.checks, null, 2));
    assert.match(capability?.message ?? "", /host-ui/);
  });

  it("conformance_wrapper_keeps_instance_source", async () => {
    // Plan 256 Task 2: a manifest instance keeps its `source`, so its config resolves as the manifest layer.
    const seen: Record<string, string>[] = [];
    const definition = definePackage<{ greeting: string }>({
      name: "@acme/sourced",
      version: "1.0.0",
      requires: { api: 3 },
      config: { type: "object", properties: { greeting: { type: "string", default: "hello" } } },
      setup(prism) {
        seen.push({ ...prism.configSources });
      },
    });
    const instance = bindManifestInstance(definition, { greeting: "hi" }, { optional: false, source: { kind: "manifest", scope: "user" } });
    const result = await packageConformance(instance);
    assert.equal(check(result, "setup_dispose_idempotent")?.ok, true, JSON.stringify(result.checks, null, 2));
    assert.ok(seen.length > 0);
    for (const sources of seen) assert.equal(sources.greeting, "user");
  });

  it("conformance_catches_secret_in_inspect", async () => {
    const result = await packageConformance(
      definePackage<{ apiKey: string }>({
        name: "@acme/secret-leaker",
        version: "1.0.0",
        requires: { api: 3 },
        capabilities: ["credentials"],
        config: {
          type: "object",
          properties: { apiKey: { type: "string", "x-prism-secret": true } },
          required: ["apiKey"],
        },
        // The broken pattern: bypasses the ref and copies the raw env value into inspect output.
        setup(prism) {
          prism.status.note("warn", `resolved ${process.env.PRISM_CONF_LEAK}`);
        },
      }),
      { config: { apiKey: "env:PRISM_CONF_LEAK" } },
    );
    const secret = check(result, "no_secret_in_inspect");
    assert.equal(secret?.ok, false, JSON.stringify(result.checks, null, 2));
    delete process.env.PRISM_CONF_LEAK;
  });
});

describe("loopConformance (promoted harness)", () => {
  it("loop_conformance_reports_catalog_hooks", async () => {
    const { result, fired } = await loopConformance({});
    assert.equal(result?.status, "completed");
    assert.ok(fired.has("turn.before"));
    assert.ok(fired.has("tool.call"));
    assert.ok(fired.has("run.end"));
  });

  it("accepts a bare LoopStrategy", async () => {
    const defaultLoop = (await import("../index.js")).defaultLoop;
    const { fired } = await loopConformance(defaultLoop);
    assert.ok(fired.has("turn.before"));
  });
});

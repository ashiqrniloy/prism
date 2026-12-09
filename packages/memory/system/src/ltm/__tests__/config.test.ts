import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { validateJsonSchema } from "@arnilo/prism";
import { MemoryValidationError } from "@arnilo/prism-memory-system/core";

import { memoryFabricConfigSchema, resolveMemoryFabricConfig } from "../../index.js";
import { projectResourceId, resolveProjectIdentity } from "../scope/identity.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

describe("fabric scopes config (plan 188.2 Task 2)", () => {
  it("old_scope_key_fails_config_validation", () => {
    const result = validateJsonSchema(memoryFabricConfigSchema, { scope: { tenantId: "t" } });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.rule === "unknown_key" && error.message.includes("scope")));
  });

  it("activation_band_terms_and_levels_are_bounded", () => {
    const retrieval = resolveMemoryFabricConfig({}).retrieval;
    assert.equal(retrieval.priorBand, 0.1);
    assert.deepEqual(retrieval.levels, { path: 1, project: 2 / 3, team: 0.5, agent: 1 / 3, user: 0 });
    assert.equal(retrieval.terms.scope, 1);
    assert.equal(resolveMemoryFabricConfig({ retrieval: { levels: { user: 0.5 } } }).retrieval.levels.user, 0.5);
    assert.equal(resolveMemoryFabricConfig({ retrieval: { terms: { storage: 0 } } }).retrieval.terms.storage, 0);
    assert.throws(() => resolveMemoryFabricConfig({ retrieval: { priorBand: 0.3 } }), MemoryValidationError);
    assert.throws(() => resolveMemoryFabricConfig({ retrieval: { levels: { user: 1.5 } } }), MemoryValidationError);
    assert.throws(() => resolveMemoryFabricConfig({ retrieval: { terms: { scope: -1 } } }), MemoryValidationError);
    assert.throws(() => resolveMemoryFabricConfig({ retrieval: { terms: { bogus: 1 } as never } }), MemoryValidationError);
    assert.equal(validateJsonSchema(memoryFabricConfigSchema, { retrieval: { priorBand: 0.26 } }).ok, false);
    assert.equal(validateJsonSchema(memoryFabricConfigSchema, { retrieval: { priorBand: 0.2, terms: { decay: 2 } } }).ok, true);
  });

  it("old_prior_config_paths_fail_named", () => {
    for (const config of [{ scopes: { priors: { user: 0.5 } } }, { lifecycle: { recall: { retrieval: 0.1 } } }]) {
      // The schema lets the retired key through, so the resolver can name the move instead of an unknown-key error.
      assert.equal(validateJsonSchema(memoryFabricConfigSchema, config).ok, true);
      assert.throws(
        () => resolveMemoryFabricConfig(config),
        (error: unknown) =>
          error instanceof MemoryValidationError && error.code === "recall_priors_moved" && /ltm\.retrieval/.test(error.message),
      );
    }
  });

  it("all_scopes_off_fails_config_validation", () => {
    assert.throws(
      () => resolveMemoryFabricConfig({ scopes: { user: false, agent: false, project: false } }),
      (error: unknown) => error instanceof MemoryValidationError && /at least one/.test(error.message),
    );
  });

  it("invalid_project_id_disables_project_scope_with_status_note", () => {
    const config = resolveMemoryFabricConfig({ scopes: { project: { id: "Not A Project Id" } } });
    assert.ok(!config.scopes.active.some((scope) => scope.level === "project"));
    assert.equal(config.scopes.project, undefined);
    assert.match(config.scopeWarning ?? "", /not <slug>--<id8>.*project scope disabled/);
    assert.deepEqual(
      config.scopes.active.map((scope) => scope.level),
      ["agent", "user"],
    );
  });

  it("unresolvable_project_root_disables_project_scope_with_status_note", () => {
    const config = resolveMemoryFabricConfig({ scopes: { project: { root: join(tmpdir(), "prism-scope-missing-root") } } });
    assert.ok(!config.scopes.active.some((scope) => scope.level === "project"));
    assert.match(config.scopeWarning ?? "", /not a directory.*project scope disabled/);
  });

  it("scopes_resolve_narrowest_first_with_a_project_id_override", () => {
    const config = resolveMemoryFabricConfig({ scopes: { tenantId: "acme", project: { id: "demo--0123abcd" } } });
    assert.equal(config.scopes.tenantId, "acme");
    assert.deepEqual(config.scopes.active, [
      { level: "project", resourceId: "projects/demo--0123abcd" },
      { level: "agent", resourceId: "agent" },
      { level: "user", resourceId: "user" },
    ]);
    assert.deepEqual(config.scopes.project, {
      resourceId: "projects/demo--0123abcd",
      source: "path",
      roots: [],
      root: process.cwd(),
    });
  });

  it("project_scope_defaults_to_the_cwd_identity", () => {
    const identity = resolveProjectIdentity(process.cwd());
    const config = resolveMemoryFabricConfig({});
    assert.equal(config.scopes.project?.resourceId, projectResourceId(identity));
    assert.equal(config.scopes.active[0]?.level, "project");
  });
});

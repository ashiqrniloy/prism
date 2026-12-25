// Plan 267 Task 5: dead and duplicate exports stay gone.
//
// - Shared kernel constants and guards have one definition (plan 255 Task 14 removed the copies).
// - Store open applies migrations and checks the schema shape. It does not re-read the applied list
//   twice and compare the reads (`verifyMigrationIdempotency`, removed): that proved nothing.
//   Idempotency is proven by the persistence-schema conformance case that applies migrations twice.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "bun:test";

const ROOT = join(import.meta.dirname, "..");

function definitions(pattern) {
  let out = "";
  try {
    out = execFileSync(
      "git",
      ["grep", "-nE", pattern, "--", "src", "packages", "apps", ":!**/__tests__/**", ":!packages/hosts/host-builder/data/**"],
      { cwd: ROOT, encoding: "utf8" },
    );
  } catch (error) {
    if (error.status !== 1) throw error; // 1 = no match
  }
  return out.split("\n").filter(Boolean);
}

test("single_definition_of_shared_constants", () => {
  for (const [name, pattern] of [
    ["ALL_TOOL_CAPABILITY_KINDS", "(const|let|var) ALL_TOOL_CAPABILITY_KINDS\\b"],
    ["isCompactionEntryData", "function isCompactionEntryData\\b|(const|let) isCompactionEntryData\\b"],
  ]) {
    const found = definitions(pattern);
    assert.equal(found.length, 1, `${name} must have exactly one definition:\n${found.join("\n")}`);
  }
});

test("store_open_does_not_call_removed_idempotency_check", () => {
  for (const store of ["store-sqlite", "store-postgres"]) {
    for (const file of ["persistence.ts", "migrations.ts", "index.ts"]) {
      const text = readFileSync(join(ROOT, "packages/extensions", store, "src", file), "utf8");
      assert.doesNotMatch(text, /verifyMigrationIdempotency/, `${store}/src/${file} must not define or call verifyMigrationIdempotency`);
    }
    const open = readFileSync(join(ROOT, "packages/extensions", store, "src/persistence.ts"), "utf8");
    assert.match(open, /assert(Sqlite|Postgres)SchemaReady\(/, `${store} open still checks the schema shape`);
  }
});

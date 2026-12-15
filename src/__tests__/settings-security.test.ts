import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "bun:test";
import {
  assertPermission,
  assertTrusted,
  createSecretRedactor,
  createStaticPermissionPolicy,
  createStaticTrustPolicy,
  createToolRegistry,
  dispatchToolCall,
  loadTextResource,
  type CredentialResolver,
} from "../index.js";
import { resolveContainedPath } from "../node/contained-path.js";
import { createPathTrustPolicy, isPathInside } from "../node/trust.js";

const tmp = () => mkdtemp(join(tmpdir(), "prism-test-"));

describe("settings auth trust security", () => {
  it("stores and deletes credentials through a name-keyed resolver", async () => {
    const records = new Map<string, { readonly type: "api_key"; readonly value: string }>();
    const store: CredentialResolver = {
      resolve: (ref) => records.get(ref),
      store: (ref, secret) => void records.set(ref, secret as { readonly type: "api_key"; readonly value: string }),
      delete: (ref) => void records.delete(ref),
    };

    await store.store?.("keyring:demo", { type: "api_key", value: "token-value" }, {});
    assert.equal((await store.resolve("keyring:demo", {}))?.value, "token-value");
    await store.delete?.("keyring:demo", {});
    assert.equal(await store.resolve("keyring:demo", {}), undefined);
  });

  it("denies trust permissions and resource loads before side effects", async () => {
    await assert.rejects(() => assertTrusted(createStaticTrustPolicy(false), { kind: "resource", target: "x" }), /Untrusted/);
    await assert.rejects(
      () =>
        assertPermission(createStaticPermissionPolicy({ allow: ["tool:echo:execute"] }), {
          kind: "tool",
          target: "other",
          action: "execute",
        }),
      /Permission/,
    );

    let loaded = false;
    await assert.rejects(
      () =>
        loadTextResource(
          {
            load: async (uri) => {
              loaded = true;
              return { uri, text: "x" };
            },
          },
          "memory:x",
          { permission: createStaticPermissionPolicy(false) },
        ),
      /Permission denied/,
    );
    assert.equal(loaded, false);
  });

  it("checks normalized path trust roots", async () => {
    const dir = await tmp();
    const root = join(dir, "root");
    const file = join(root, "file");
    await mkdir(root, { recursive: true });
    await writeFile(file, "");

    assert.equal(isPathInside(root, file), true);
    assert.equal(isPathInside(root, join(root, "..", "sibling")), false);
    assert.equal((await createPathTrustPolicy({ trustedRoots: [root] }).check({ kind: "resource", target: file })).trusted, true);
  });

  it("rejects symlink escape from trusted root", async () => {
    const dir = await tmp();
    const root = join(dir, "root");
    const outside = join(dir, "outside");
    const link = join(root, "escape");
    await mkdir(root, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(outside, link);

    const target = join(link, "secret.txt");
    assert.equal(isPathInside(root, target), true);
    assert.equal((await resolveContainedPath(target, { roots: [root] })).ok, false);
    const decision = await createPathTrustPolicy({ trustedRoots: [root] }).check({ kind: "resource", target });
    assert.equal(decision.trusted, false);
  });

  it("accepts realpath inside trusted root through symlinked root", async () => {
    const dir = await tmp();
    const root = join(dir, "root");
    const file = join(root, "file");
    await mkdir(root, { recursive: true });
    await writeFile(file, "");
    const link = join(dir, "link");
    await symlink(root, link);

    assert.equal((await resolveContainedPath(file, { roots: [link] })).ok, true);
    assert.equal((await createPathTrustPolicy({ trustedRoots: [link] }).check({ kind: "resource", target: file })).trusted, true);
  });

  it("fails closed when trusted root cannot be resolved", async () => {
    const contained = await resolveContainedPath("/nonexistent/root/file", { roots: ["/nonexistent/root"] });
    assert.deepEqual(contained, { ok: false, reason: "root_unresolvable", input: "/nonexistent/root/file" });
    assert.equal(
      (await createPathTrustPolicy({ trustedRoots: ["/nonexistent/root"] }).check({ kind: "resource", target: "/nonexistent/root/file" }))
        .trusted,
      false,
    );
  });

  it("path_trust_policy_checks_a_missing_target_against_its_nearest_ancestor", async () => {
    const dir = await tmp();
    const root = join(dir, "root");
    const outside = join(dir, "outside");
    await mkdir(root, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(root, "dirlink"));
    const policy = createPathTrustPolicy({ trustedRoots: [root] });
    // Two missing levels under an in-root directory: trusted (the parent-only rule refused this).
    assert.equal((await policy.check({ kind: "resource", target: join(root, "new", "deeper", "f") })).trusted, true);
    // Two missing levels under a link to the outside: the nearest ancestor is outside.
    assert.equal((await policy.check({ kind: "resource", target: join(root, "dirlink", "new", "f") })).trusted, false);
  });

  it("blocks an untrusted tool before validation and execution", async () => {
    let validated = false;
    let executed = false;
    const result = await dispatchToolCall({
      call: { type: "tool_call", id: "c1", name: "echo", arguments: {} },
      registry: createToolRegistry([
        {
          name: "echo",
          execute: () => {
            executed = true;
            return { toolCallId: "c1", name: "echo" };
          },
        },
      ]),
      context: { sessionId: "s1", runId: "r1", toolCallId: "c1" },
      trust: createStaticTrustPolicy(false),
      validate: () => {
        validated = true;
      },
    });

    assert.equal(result.error?.code, "ERR_PRISM_UNTRUSTED");
    assert.equal(validated, false);
    assert.equal(executed, false);
  });

  it("redacts known secrets through redactor helper", () => {
    const redactor = createSecretRedactor(["token-value"]);
    assert.deepEqual(redactor.redact({ text: "token-value" }), { text: "[REDACTED]" });
  });
});

describe("createStaticPermissionPolicy closed allow list (plan 257 Task 13)", () => {
  const request = { kind: "tool", target: "echo", action: "execute" } as const;

  it("empty_allow_list_denies_everything", async () => {
    const decision = await createStaticPermissionPolicy({ allow: [] }).check(request);
    assert.deepEqual(decision, { allowed: false, reason: "Permission not allowed: tool:echo:execute" });
    await assert.rejects(() => assertPermission(createStaticPermissionPolicy({ allow: [], deny: [] }), request), /Permission not allowed/);
  });

  it("absent_allow_list_allows_what_is_not_denied", async () => {
    assert.equal((await createStaticPermissionPolicy({}).check(request)).allowed, true);
    assert.equal((await createStaticPermissionPolicy({ deny: ["tool:other:execute"] }).check(request)).allowed, true);
    assert.deepEqual(await createStaticPermissionPolicy({ deny: ["tool:echo:execute"] }).check(request), {
      allowed: false,
      reason: "Permission denied: tool:echo:execute",
    });
  });

  it("deny_wins_over_allow", async () => {
    const policy = createStaticPermissionPolicy({ allow: ["tool:echo:execute"], deny: ["tool:echo:execute"] });
    assert.deepEqual(await policy.check(request), { allowed: false, reason: "Permission denied: tool:echo:execute" });
    const listed = createStaticPermissionPolicy({ allow: ["tool:echo:execute"] });
    assert.deepEqual(await listed.check(request), { allowed: true });
  });
});

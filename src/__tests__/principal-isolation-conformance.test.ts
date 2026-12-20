import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { type Principal, SessionNotFoundError } from "../index.js";
import {
  PRINCIPAL_ISOLATION_OPERATIONS,
  type PrincipalIsolationAdapter,
  principalIsolationConformance,
} from "../testing/index.js";

interface FakeSession {
  readonly id: string;
  readonly owner: string;
  readonly text: string;
  resumed: boolean;
  deleted: boolean;
}

function ownerKey(principal: Principal): string {
  return `${principal.kind}:${principal.id}`;
}

function makeFakeSurface(
  bugs: {
    readonly leakList?: boolean;
    readonly leakSearch?: boolean;
    readonly leakRead?: boolean;
    readonly forbiddenOnRead?: boolean;
    readonly forbiddenStatusOnResume?: boolean;
    readonly distinguishableMessageOnDelete?: boolean;
    readonly mutateOnForeignRead?: boolean;
    readonly omitOptionalOps?: boolean;
  } = {},
): PrincipalIsolationAdapter {
  const sessions = new Map<string, FakeSession>();
  let seq = 0;

  return {
    surface: "fake-surface",
    snapshot: async (id) => {
      const s = sessions.get(id);
      return s ? { ...s } : null;
    },
    open(principal) {
      const me = ownerKey(principal);
      const client = {
        async create({ marker }: { readonly marker: string }) {
          const id = `sess-${++seq}`;
          sessions.set(id, { id, owner: me, text: `hello ${marker}`, resumed: false, deleted: false });
          return id;
        },
        async createSuspended({ marker }: { readonly marker: string }) {
          const id = `susp-${++seq}`;
          sessions.set(id, { id, owner: me, text: `pending ${marker}`, resumed: false, deleted: false });
          return id;
        },
        async list() {
          return [...sessions.values()]
            .filter((s) => !s.deleted && (bugs.leakList || s.owner === me))
            .map((s) => s.id);
        },
        async read(id: string) {
          const s = sessions.get(id);
          if (!s || s.deleted) throw new SessionNotFoundError(id);
          if (s.owner !== me) {
            if (bugs.mutateOnForeignRead) s.resumed = true;
            if (bugs.leakRead) return { id: s.id, text: s.text };
            if (bugs.forbiddenOnRead) {
              throw Object.assign(new Error("Forbidden"), { code: "FORBIDDEN", status: 403 });
            }
            throw new SessionNotFoundError(id);
          }
          return { id: s.id, text: s.text, resumed: s.resumed };
        },
        async resume(id: string) {
          const s = sessions.get(id);
          if (!s || s.deleted) throw new SessionNotFoundError(id);
          if (s.owner !== me) {
            if (bugs.forbiddenStatusOnResume) {
              throw Object.assign(new Error("not allowed"), { status: 403 });
            }
            throw new SessionNotFoundError(id);
          }
          s.resumed = true;
          return { id: s.id, resumed: true };
        },
        ...(bugs.omitOptionalOps
          ? {}
          : {
              async search(query: string) {
                return [...sessions.values()]
                  .filter((s) => !s.deleted && s.text.includes(query) && (bugs.leakSearch || s.owner === me))
                  .map((s) => s.id);
              },
              async fork(id: string) {
                const s = sessions.get(id);
                if (!s || s.deleted || s.owner !== me) throw new SessionNotFoundError(id);
                const forkedId = `fork-${++seq}`;
                sessions.set(forkedId, { id: forkedId, owner: me, text: s.text, resumed: false, deleted: false });
                return forkedId;
              },
              async delete(id: string) {
                const s = sessions.get(id);
                if (!s || s.deleted) throw new SessionNotFoundError(id);
                if (s.owner !== me) {
                  if (bugs.distinguishableMessageOnDelete) {
                    throw new Error("cannot remove session owned elsewhere");
                  }
                  throw new SessionNotFoundError(id);
                }
                s.deleted = true;
              },
            }),
      };
      return client;
    },
  };
}

describe("principalIsolationConformance", () => {
  it("passes_a_properly_isolated_surface_in_both_directions", async () => {
    const result = await principalIsolationConformance(makeFakeSurface());
    assert.equal(result.ok, true, JSON.stringify(result.failures));
    assert.equal(result.surface, "fake-surface");
    assert.equal(result.failures.length, 0);
    assert.equal(result.skipped.length, 0);
    const passed = result.checks.filter((c) => c.status === "passed");
    // 6 operations + owner_integrity in both directions = 14 checks.
    assert.equal(passed.length, 14);
  });

  it("kit_fails_a_leaky_surface", async () => {
    const leakyList = await principalIsolationConformance(makeFakeSurface({ leakList: true }));
    assert.equal(leakyList.ok, false);
    assert.ok(leakyList.failures.some((f) => f.operation === "list" && f.message?.includes("fake-surface")));

    const leakySearch = await principalIsolationConformance(makeFakeSurface({ leakSearch: true }));
    assert.equal(leakySearch.ok, false);
    assert.ok(leakySearch.failures.some((f) => f.operation === "search" && f.message?.includes("fake-surface")));

    const leakyRead = await principalIsolationConformance(makeFakeSurface({ leakRead: true }));
    assert.equal(leakyRead.ok, false);
    assert.ok(leakyRead.failures.some((f) => f.operation === "read" && f.message?.includes("fake-surface")));

    const mutatingRead = await principalIsolationConformance(makeFakeSurface({ mutateOnForeignRead: true }));
    assert.equal(mutatingRead.ok, false);
    assert.ok(mutatingRead.failures.some((f) => f.operation === "read" && f.message?.includes("mutated")));
  });

  it("kit_fails_on_forbidden_instead_of_not_found", async () => {
    const forbiddenRead = await principalIsolationConformance(makeFakeSurface({ forbiddenOnRead: true }));
    assert.equal(forbiddenRead.ok, false);
    const readFailure = forbiddenRead.failures.find((f) => f.operation === "read");
    assert.ok(readFailure, "expected a read failure");
    assert.match(readFailure.message ?? "", /fake-surface/);
    assert.match(readFailure.message ?? "", /forbidden/i);

    const forbiddenResume = await principalIsolationConformance(makeFakeSurface({ forbiddenStatusOnResume: true }));
    assert.equal(forbiddenResume.ok, false);
    const resumeFailure = forbiddenResume.failures.find((f) => f.operation === "resume");
    assert.ok(resumeFailure, "expected a resume failure");
    assert.match(resumeFailure.message ?? "", /forbidden/i);

    const distinguishableDelete = await principalIsolationConformance(
      makeFakeSurface({ distinguishableMessageOnDelete: true }),
    );
    assert.equal(distinguishableDelete.ok, false);
    const deleteFailure = distinguishableDelete.failures.find((f) => f.operation === "delete");
    assert.ok(deleteFailure, "expected a delete failure");
    assert.match(deleteFailure.message ?? "", /distinguishable/i);
  });

  it("kit_reports_skipped_operations", async () => {
    const partial = await principalIsolationConformance(
      {
        ...makeFakeSurface({ omitOptionalOps: true }),
        skipReasons: {
          search: "wire has no search endpoint",
          fork: "wire has no fork endpoint",
          delete: "wire has no delete endpoint",
        },
      },
      { surface: "partial-wire" },
    );
    assert.equal(partial.ok, true, JSON.stringify(partial.failures));
    assert.equal(partial.surface, "partial-wire");
    const skippedOps = new Set(partial.skipped.map((c) => c.operation));
    assert.deepEqual([...skippedOps].sort(), ["delete", "fork", "search"]);
    assert.ok(partial.skipped.every((c) => c.status === "skipped" && typeof c.reason === "string"));
    // Skipped operations must never appear as passed.
    for (const op of ["search", "fork", "delete"] as const) {
      assert.equal(
        partial.checks.some((c) => c.operation === op && c.status === "passed"),
        false,
      );
    }

    // Single-principal wire: skipped across the whole surface.
    const singlePrincipal = await principalIsolationConformance({
      surface: "single-principal-wire",
      skipped: "single-principal wire",
    });
    assert.equal(singlePrincipal.ok, true);
    assert.equal(singlePrincipal.failures.length, 0);
    assert.equal(singlePrincipal.skipped.length, PRINCIPAL_ISOLATION_OPERATIONS.length + 1);
    assert.ok(singlePrincipal.skipped.every((c) => c.reason === "single-principal wire"));
  });

  it("rejects_invalid_arguments", async () => {
    await assert.rejects(() => principalIsolationConformance({}), TypeError);
    await assert.rejects(
      () =>
        principalIsolationConformance(makeFakeSurface(), {
          principals: [
            { kind: "user", id: "same" },
            { kind: "user", id: "same" },
          ],
        }),
      TypeError,
    );
  });
});

import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAgent, PackageLoadError } from "@arnilo/prism";
import { bindManifestInstance, mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { createMemoryCheckpointStore } from "@arnilo/prism-extensions/workflows";
import { createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { driveAccess } from "../connectors/from-config.js";
import ragDefinition, {
  createMemoryIngestionStatusStore,
  type KnowledgeChange,
  type KnowledgeConnector,
  type RagConfig,
  type RagConnectorConfig,
  type RagGoogleDriveConnectorConfig,
} from "../index.js";
import {
  cleanup,
  commit,
  connectorSyncer,
  found,
  provides,
  ragAgent,
  repository,
  STAFF,
  scope,
  staffOnly,
  storedIds,
  tempDir,
} from "./connector-fixtures.js";

const SECRET = "super-secret-token-value";

afterEach(async () => {
  delete process.env.PRISM_TEST_CONNECTOR_TOKEN;
  await cleanup();
});

async function waitFor(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const upsert = (sourceId: string, text: string, groupIds: readonly string[] = ["staff"]): KnowledgeChange => ({
  kind: "upsert",
  sourceId,
  text,
  contentHash: Buffer.from(text.padEnd(16, ".")).toString("hex").slice(0, 128),
  grants: { sourceId, groupIds, accessVersion: 1 },
});

/** Serves `script[n]` for cursor `n`; past the end nothing changes. */
function scripted(script: readonly (readonly KnowledgeChange[])[]): KnowledgeConnector {
  return {
    async listChanges({ cursor }) {
      const at = Number(cursor ?? 0);
      return { changes: script[at] ?? [], resumeCursor: String(Math.min(at + 1, script.length)), done: at + 1 >= script.length };
    },
  };
}

const s3: RagConnectorConfig = { id: "s3", kind: "service", service: "acme.s3" };

function drive(extra: Partial<RagGoogleDriveConnectorConfig> = {}): RagGoogleDriveConnectorConfig {
  return {
    id: "drive",
    kind: "google-drive",
    token: "env:PRISM_TEST_CONNECTOR_TOKEN",
    access: { users: { "Alice@corp.example": "alice" }, groups: { "eng@corp.example": "eng" }, domains: { "corp.example": "staff" } },
    ...extra,
  };
}

describe("connectors from config", () => {
  it("service_connector_is_consumed_by_name", async () => {
    const { sync, status } = await ragAgent({ connectors: [s3] }, { authorizationFor: staffOnly }, [
      provides({ "acme.s3": scripted([[upsert("reports/q1.md", "The first quarter policy.")]]) }),
    ]);
    const [report] = await sync({ id: "s3" });
    assert.deepEqual([report?.id, report?.state, report?.upserted], ["s3", "indexed", 1]);
    assert.deepEqual(
      (await status()).sources.map(({ id, kind, files, chunks }) => ({ id, kind, files, chunks })),
      [{ id: "s3", kind: "service", files: 1, chunks: 1 }],
    );
    await assert.rejects(sync({ id: "other" }), /no connector is configured as "other"/);
  });

  it("missing_service_skips_the_connector_with_one_note", async () => {
    const { sync, notes } = await ragAgent({ connectors: [s3] }, { authorizationFor: staffOnly });
    assert.deepEqual(
      (await sync()).map(({ state, code }) => [state, code]),
      [["skipped", "service_missing"]],
    );
    await sync();
    assert.equal(notes().filter((note) => /"s3" skipped/.test(note)).length, 1);
  });

  it("service_ids_cannot_replace_another_connectors_or_a_local_file", async () => {
    const root = await tempDir();
    await writeFile(join(root, "a.md"), "The local policy.");
    const { agent, sync } = await ragAgent(
      { sources: [{ path: root }], connectors: [s3, { id: "gcs", kind: "service", service: "acme.gcs" }] },
      { authorizationFor: staffOnly },
      [
        provides({
          "acme.s3": scripted([[upsert("a.md", "The bucket policy.")]]),
          "acme.gcs": scripted([
            [upsert("a.md", "The other policy."), upsert("a b.md", "Spaced policy.")],
            [{ kind: "delete", sourceId: "a b.md" }],
          ]),
        }),
      ],
    );
    const result = (await agent.commands.run("rag:reindex", {})) as { readonly files: number; readonly deleted: number };
    assert.deepEqual([result.files, result.deleted], [1, 0]);
    assert.deepEqual(
      (await sync()).map(({ upserted, deleted }) => [upserted, deleted]),
      [
        [0, 0],
        [0, 0],
      ],
    );
    const second = (await agent.commands.run("rag:reindex", {})) as { readonly deleted: number };
    assert.equal(second.deleted, 0, "the purge of missing local files leaves connector documents alone");
  });

  it("connectors_without_authorizationFor_are_skipped", async () => {
    let calls = 0;
    const service: KnowledgeConnector = {
      listChanges: async () => {
        calls += 1;
        return { changes: [], resumeCursor: "1", done: true };
      },
    };
    const { sync, notes, status } = await ragAgent({ connectors: [s3] }, {}, [provides({ "acme.s3": service })]);
    assert.ok(notes().some((note) => /"s3" skipped: pass authorizationFor/.test(note)));
    assert.equal((await status()).sources[0]?.state, "skipped");
    assert.equal((await sync())[0]?.code, "authorization_missing");
    assert.equal(calls, 0);
  });

  it("non_acl_store_skips_connectors_with_a_note", async () => {
    const store = { ...createMemoryVectorStore(), authorization: undefined, checkSourceAccess: undefined };
    const { sync, notes } = await ragAgent({ connectors: [s3] }, { store });
    assert.ok(notes().some((note) => /"s3" skipped: the vector store does not enforce access grants/.test(note)));
    assert.equal((await sync())[0]?.code, "store_without_acl");
  });

  it("connectors_refused_from_project_manifest", async () => {
    const instance = bindManifestInstance(
      ragDefinition,
      { embeddings: { service: "embeddings" }, connectors: [s3] },
      { optional: false, source: { kind: "manifest", scope: "project", scopes: { connectors: "project" } } },
    );
    await assert.rejects(
      () =>
        createAgent({
          model: { provider: "mock", model: "main" },
          packages: [mockProvider([[providerTextDelta("ok"), providerDone()]]), instance],
        }),
      (error: unknown) => error instanceof PackageLoadError && error.code === "config_scope_denied" && /connectors/.test(error.message),
    );
  });

  it("bad_connector_config_fails_setup", async () => {
    const git = { id: "docs", kind: "git", path: "/srv/docs", grants: STAFF } as const;
    const cases: readonly [readonly unknown[], RegExp][] = [
      [[git, git], /configured twice/],
      [[{ ...git, grants: {} }], /grants nobody/],
      [[{ ...git, path: "docs" }], /absolute path/],
      [[{ ...git, id: "Docs/One" }], /connectors/],
      [[{ ...drive(), token: "literal-token" }], /connectors\/0\/token.*literal/i],
      [[{ ...git, intervalMs: 1_000 }], /connectors\/0\/intervalMs/],
      [[{ ...git, grants: undefined }], /of kind git needs grants/],
      [[{ ...git, token: "env:TOKEN" }], /of kind git does not take token/],
    ];
    for (const [connectors, expected] of cases) {
      await assert.rejects(ragAgent({ connectors } as unknown as RagConfig, { authorizationFor: staffOnly }), (error: Error) => {
        assert.match(error.message, expected);
        assert.equal(error.message.includes("literal-token"), false, "the literal is not repeated");
        return true;
      });
    }
  });

  it("failing_connector_does_not_fail_rag_search", async () => {
    const root = await repository({ "a.md": "Alpha policy." });
    const broken: KnowledgeConnector = {
      listChanges: async () => {
        throw new Error("bucket says: The merger closes in May");
      },
    };
    const { agent, status, notes } = await ragAgent(
      { connectors: [s3, { id: "docs", kind: "git", path: root, grants: STAFF }] },
      { authorizationFor: staffOnly },
      [provides({ "acme.s3": broken })],
    );
    await agent.commands.run("rag:reindex", {});
    const { state, sources } = await status();
    assert.equal(state, "ready");
    assert.deepEqual(
      sources.map((source) => [source.id, source.state, source.code]),
      [
        ["s3", "failed", "index_failed"],
        ["docs", "indexed", undefined],
      ],
    );
    assert.equal(JSON.stringify([sources, notes()]).includes("merger"), false, "a connector's message may hold a document");
  });

  it("connector_tokens_never_appear_in_status_or_events", async () => {
    process.env.PRISM_TEST_CONNECTOR_TOKEN = SECRET;
    const rows = createMemoryIngestionStatusStore();
    // Both servers refuse the request in the way most likely to echo it. The hosts are private, so nothing leaves the process.
    const { agent, sync, status, notes } = await ragAgent(
      {
        connectors: [
          {
            id: "wiki",
            kind: "confluence",
            baseUrl: "https://127.0.0.1",
            token: "env:PRISM_TEST_CONNECTOR_TOKEN",
            spaceKeys: ["ENG"],
            grants: STAFF,
          },
        ],
      },
      { authorizationFor: staffOnly },
      [provides({ "rag.status": rows })],
    );
    const events: unknown[] = [];
    const session = await agent.session({ id: "tokens", create: true });
    const reading = (async () => {
      for await (const event of session.subscribe()) events.push(event);
    })();
    const reports = await sync();
    assert.equal(reports[0]?.state, "failed");
    await session.run("hello");
    await waitFor("the run's events", () => JSON.stringify(events).includes("run.completed"));
    const seen = JSON.stringify([reports, await status(), notes(), events, agent.inspect(), await rows.list(scope, { limit: 10 })]);
    assert.equal(seen.includes(SECRET), false);
    await session.close();
    await reading;

    const echo = (async (_url: unknown, init?: RequestInit) =>
      new Response(`denied ${new Headers(init?.headers).get("authorization")}`, { status: 500 })) as unknown as typeof globalThis.fetch;
    for (const connector of [
      drive(),
      {
        id: "wiki",
        kind: "confluence",
        baseUrl: "https://corp.atlassian.net",
        token: "env:PRISM_TEST_CONNECTOR_TOKEN",
        spaceKeys: ["ENG"],
        grants: STAFF,
      } as const,
    ]) {
      const host = await connectorSyncer(connector, echo);
      const report = await host.sync();
      assert.equal(report.state, "failed");
      assert.equal(JSON.stringify([report, host.progress, host.agent.inspect()]).includes(SECRET), false);
    }
  });

  it("unresolved_token_fails_without_a_request", async () => {
    let requests = 0;
    const fetch = (async () => {
      requests += 1;
      return Response.json({});
    }) as unknown as typeof globalThis.fetch;
    const { sync } = await connectorSyncer(drive(), fetch);
    const report = await sync();
    assert.equal(report.state, "failed");
    assert.match(String(report.message), /"env:PRISM_TEST_CONNECTOR_TOKEN" did not resolve/);
    assert.equal(requests, 0);
  });

  it("host_store_needs_checkpoints_for_drive_and_service", async () => {
    const service = scripted([[upsert("a.md", "The bucket policy.")]]);
    const without = await ragAgent({ connectors: [s3] }, { authorizationFor: staffOnly, store: createMemoryVectorStore() }, [
      provides({ "acme.s3": service }),
    ]);
    assert.equal((await without.sync())[0]?.code, "checkpoints_missing");

    const store = createMemoryVectorStore();
    const checkpoints = createMemoryCheckpointStore();
    const withCheckpoints = await ragAgent({ connectors: [s3] }, { authorizationFor: staffOnly, store }, [
      provides({ "acme.s3": service, checkpoints }),
    ]);
    assert.equal((await withCheckpoints.sync())[0]?.upserted, 1);
    assert.deepEqual(await found(store, "policy"), ["service:s3/a.md"]);
    const saved = (await checkpoints.listCheckpoints({ tenantId: "prism" })).items;
    assert.deepEqual(
      saved.map(({ namespace, key }) => [namespace, key.replace(/[0-9a-f]{16}$/, "#")]),
      [["rag-sync", "s3:#"]],
    );
  });

  it("memory_store_does_not_use_durable_checkpoints", async () => {
    const checkpoints = createMemoryCheckpointStore();
    const { sync } = await ragAgent({ connectors: [s3] }, { authorizationFor: staffOnly }, [
      provides({ "acme.s3": scripted([[upsert("a.md", "The bucket policy.")]]), "rag.checkpoints": checkpoints }),
    ]);
    await sync();
    assert.equal((await checkpoints.listCheckpoints({ tenantId: "prism" })).items.length, 0, "a saved cursor would outlive the index");
  });

  it("endless_connector_fails_instead_of_blocking_the_index", async () => {
    const { sync } = await ragAgent({ connectors: [s3] }, { authorizationFor: staffOnly }, [
      provides({ "acme.s3": { listChanges: async () => ({ changes: [], resumeCursor: "same", done: false }) } }),
    ]);
    assert.equal((await sync())[0]?.state, "failed");
  });
});

describe("google-drive connector from config", () => {
  const FILES = {
    team: { mimeType: "text/plain", permissions: [{ type: "domain", domain: "CORP.example" }] },
    alice: { mimeType: "text/plain", permissions: [{ type: "user", emailAddress: "alice@corp.example" }] },
    public: { mimeType: "text/plain", permissions: [{ type: "anyone" }] },
    partner: {
      mimeType: "text/plain",
      permissions: [
        { type: "domain", domain: "partner.example" },
        { type: "group", emailAddress: "eng@corp.example" },
      ],
    },
  };

  function fakeDrive() {
    const files = new Map<string, object>(Object.entries(FILES));
    const state = { files, tokenExpired: false, listings: 0 };
    const fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/changes/startPageToken")) return Response.json({ startPageToken: "1" });
      if (url.pathname.endsWith("/changes")) {
        if (state.tokenExpired) {
          state.tokenExpired = false;
          return new Response("", { status: 410 });
        }
        return Response.json({ changes: [], newStartPageToken: "1" });
      }
      if (url.pathname.endsWith("/files")) {
        state.listings += 1;
        return Response.json({ files: [...files].map(([id, file]) => ({ id, ...file })) });
      }
      return new Response(`The policy of ${url.pathname.split("/").at(-1)}`);
    }) as typeof globalThis.fetch;
    return { ...state, state, fetch };
  }

  it("drive_unmapped_permission_withholds_the_file", async () => {
    process.env.PRISM_TEST_CONNECTOR_TOKEN = SECRET;
    const { fetch } = fakeDrive();
    const { sync, store } = await connectorSyncer(drive(), fetch);
    const report = await sync();
    assert.deepEqual([report.upserted, report.withheld], [2, 2]);
    assert.deepEqual(
      await found(store, "policy", ["staff"]),
      ["drive:drive/alice", "drive:drive/team"],
      "alice reads her own file and the team's",
    );
    assert.deepEqual(
      await found(store, "policy", ["eng"]),
      ["drive:drive/alice"],
      "an unmapped domain withholds the file from a mapped group too",
    );
  });

  it("drive_expired_cursor_lists_again_and_deletes_missing_files", async () => {
    process.env.PRISM_TEST_CONNECTOR_TOKEN = SECRET;
    const { fetch, state } = fakeDrive();
    const { sync, store, embeds } = await connectorSyncer(drive(), fetch);
    await sync();
    assert.equal((await sync()).deleted, 0, "a sync without changes deletes nothing");
    assert.deepEqual(await storedIds(store), ["drive:drive/alice", "drive:drive/team"]);
    state.files.delete("team");
    state.tokenExpired = true;
    const before = embeds();
    assert.equal((await sync()).deleted, 1);
    assert.deepEqual(await storedIds(store), ["drive:drive/alice"]);
    assert.equal(embeds(), before);
    assert.equal(state.listings, 2);
  });

  it("two_drive_connectors_keep_their_own_copies", async () => {
    process.env.PRISM_TEST_CONNECTOR_TOKEN = SECRET;
    const { fetch } = fakeDrive();
    const store = createMemoryVectorStore();
    await (await connectorSyncer(drive({ id: "one" }), fetch, { store })).sync();
    await (await connectorSyncer(drive({ id: "two" }), fetch, { store })).sync();
    assert.deepEqual(await storedIds(store), ["drive:one/alice", "drive:one/team", "drive:two/alice", "drive:two/team"]);
  });

  it("drive_access_never_maps_an_unlisted_permission", () => {
    const resolve = driveAccess({ users: { "a@x.example": "a" }, domains: { "x.example": "x" } });
    assert.deepEqual(resolve({ type: "user", emailAddress: "A@X.example" }), { principalId: "a" });
    assert.deepEqual(resolve({ type: "domain", domain: "x.example" }), { groupId: "x" });
    for (const permission of [
      { type: "user", emailAddress: "constructor" },
      { type: "user" },
      { type: "group", emailAddress: "a@x.example" },
      { type: "anyone", domain: "x.example" },
      { type: "domain" },
    ]) {
      assert.equal(resolve(permission), undefined, JSON.stringify(permission));
    }
  });
});

describe("connectors and the index scheduler", () => {
  it("lazy_pass_stops_at_max_pages_and_sync_finishes", async () => {
    const script = [1, 2, 3, 4].map((n) => [upsert(`${n}.md`, `Policy number ${n}.`)]);
    const { agent, sync, status } = await ragAgent({ connectors: [{ ...s3, maxPages: 2 }] }, { authorizationFor: staffOnly }, [
      provides({ "acme.s3": scripted(script) }),
    ]);
    await agent.commands.run("rag:reindex", {});
    const [partial] = (await status()).sources;
    assert.deepEqual([partial?.state, partial?.code, partial?.files], ["partial", "more_pages", 2]);
    assert.deepEqual(
      (await sync()).map(({ state, upserted }) => [state, upserted]),
      [["indexed", 2]],
    );
  });

  it("background_reads_the_rest_after_the_first_pass", async () => {
    const script = [1, 2, 3, 4].map((n) => [upsert(`${n}.md`, `Policy number ${n}.`)]);
    let calls = 0;
    const inner = scripted(script);
    const { status } = await ragAgent({ connectors: [{ ...s3, maxPages: 1 }], indexing: "background" }, { authorizationFor: staffOnly }, [
      provides({
        "acme.s3": {
          listChanges: (input: Parameters<KnowledgeConnector["listChanges"]>[0]) => {
            calls += 1;
            return inner.listChanges(input);
          },
        },
      }),
    ]);
    await waitFor("the whole corpus", async () => (await status()).sources[0]?.state === "indexed");
    assert.equal(calls, 4);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(calls, 4, "without an interval nothing is read again");
  });

  it("each_connector_runs_at_its_own_interval", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realNow = Date.now;
    let offset = 0;
    let fire: (() => void) | undefined;
    const delays: number[] = [];
    Date.now = () => realNow() + offset;
    globalThis.setTimeout = ((callback: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === undefined || ms < 20_000) return realSetTimeout(callback, ms, ...(args as []));
      delays.push(Math.round(ms / 1_000));
      const handle = realSetTimeout(() => {}, ms);
      fire = () => {
        clearTimeout(handle);
        fire = undefined;
        offset += ms;
        callback();
      };
      return handle;
    }) as unknown as typeof globalThis.setTimeout;
    try {
      const calls = { fast: 0, slow: 0 };
      const counting = (name: keyof typeof calls): KnowledgeConnector => ({
        listChanges: async () => {
          calls[name] += 1;
          return { changes: [], resumeCursor: "1", done: true };
        },
      });
      await ragAgent(
        {
          connectors: [
            { id: "fast", kind: "service", service: "acme.fast", intervalMs: 60_000 },
            { id: "slow", kind: "service", service: "acme.slow" },
          ],
          indexing: "background",
          intervalMs: 150_000,
        },
        { authorizationFor: staffOnly },
        [provides({ "acme.fast": counting("fast"), "acme.slow": counting("slow") })],
      );
      const seen: (readonly [number, number])[] = [];
      for (let step = 0; step < 4; step += 1) {
        await waitFor("the timer", () => fire !== undefined);
        seen.push([calls.fast, calls.slow]);
        fire?.();
      }
      assert.deepEqual(seen, [
        [1, 1],
        [2, 1],
        [3, 1],
        [3, 2],
      ]);
      assert.deepEqual(delays.slice(0, 3), [60, 60, 30], "one timer, armed for whatever is due next");
    } finally {
      globalThis.setTimeout = realSetTimeout;
      Date.now = realNow;
    }
  });

  it("dispose_aborts_a_running_sync", async () => {
    let aborted = false;
    let started: () => void = () => {};
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hanging: KnowledgeConnector = {
      listChanges: ({ signal }) =>
        new Promise((_, reject) => {
          started();
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(signal.reason);
          });
        }),
    };
    const { agent, sync } = await ragAgent({ connectors: [s3] }, { authorizationFor: staffOnly }, [provides({ "acme.s3": hanging })]);
    const settled = sync().then(
      () => "resolved",
      () => "rejected",
    );
    await running;
    await agent.dispose();
    assert.equal(aborted, true);
    assert.equal(await settled, "rejected");
  });

  it("rag_sync_is_registered_only_with_connectors", async () => {
    const { agent } = await ragAgent({}, { authorizationFor: staffOnly });
    assert.equal(
      agent.commands.list().some((command) => command.name === "rag:sync"),
      false,
    );
  });

  it("deleted_file_leaves_no_status_row", async () => {
    const root = await repository({ "a.md": "Alpha policy.", "b.md": "Beta policy." });
    const rows = createMemoryIngestionStatusStore();
    const { sync } = await ragAgent(
      { connectors: [{ id: "docs", kind: "git", path: root, grants: STAFF }] },
      { authorizationFor: staffOnly },
      [provides({ "rag.status": rows })],
    );
    await sync();
    await rm(join(root, "b.md"));
    await commit(root, {});
    await sync();
    assert.deepEqual(
      (await rows.list(scope, { limit: 10 })).entries.map(({ sourceId, state }) => [sourceId, state]),
      [["git:docs/a.md", "indexed"]],
    );
  });
});

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "bun:test";

import {
  createAgent,
  type EmbeddingsProvider,
  type OwnershipScope,
  PackageLoadError,
  type Principal,
  type ProviderRequest,
  type SessionContext,
} from "@arnilo/prism";
import {
  createHashEmbedder,
  createMemoryVectorStore,
  type Embedder,
  type RagAccessConstraint,
} from "@arnilo/prism-memory-system/core";
import { bindManifestInstance, mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";

import ragDefinition, { chunkText, indexChunks, memoryRag, type RagConfig, type TransactionalVectorStore } from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-rag-session-scope-"));
  dirs.push(dir);
  return dir;
}

const EMBEDDING_MODEL = { provider: "mock", model: "text-embedding", capabilities: { embeddings: true } } as const;

function embeddingsFixture(): {
  readonly embedder: Embedder;
  readonly provider: EmbeddingsProvider;
  readonly calls: () => number;
} {
  const embedder = createHashEmbedder({ dimensions: 8, id: "fake-embeddings/text-embedding" });
  let calls = 0;
  const provider: EmbeddingsProvider = {
    id: "fake-embeddings",
    async embedMany({ inputs }) {
      calls += 1;
      const vectors = await embedder.embed([...inputs]);
      return { vectors, usage: {}, dimensions: embedder.dimensions };
    },
  };
  return { embedder, provider, calls: () => calls };
}

function searchScript(query: string) {
  return [
    [providerToolCall(toolCallContent("c1", "rag_search", { query })), providerDone()],
    [providerTextDelta("answered"), providerDone()],
  ] as const;
}

function requestText(requests: readonly ProviderRequest[]): string {
  return JSON.stringify(requests.at(-1)?.messages ?? []);
}

function baseConfig(overrides: Partial<RagConfig> = {}): RagConfig {
  return {
    embeddings: { model: EMBEDDING_MODEL as never, dimensions: 8 },
    ...overrides,
  };
}

describe("@arnilo/prism-knowledge/rag session scoping and host ACL (plan 254 Task 9)", () => {
  it("two_tenants_search_their_own_corpus", async () => {
    const { embedder, provider } = embeddingsFixture();
    const store = createMemoryVectorStore();
    await indexChunks({
      chunks: chunkText("Acme quarterly bonus policy is confidential to Acme engineers.", { sourceId: "doc:acme" }),
      embedder,
      store,
      scope: { tenantId: "acme", resourceId: "docs", corpusId: "handbook" },
    });
    await indexChunks({
      chunks: chunkText("Globex quarterly bonus policy is confidential to Globex engineers.", { sourceId: "doc:globex" }),
      embedder,
      store,
      scope: { tenantId: "globex", resourceId: "docs", corpusId: "handbook" },
    });

    const requests: ProviderRequest[] = [];
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider(
          [
            ...searchScript("quarterly bonus policy"),
            ...searchScript("quarterly bonus policy"),
          ],
          { embeddings: provider, onRequest: (request) => requests.push(request) },
        ),
        memoryRag(
          baseConfig({
            context: true,
            scope: { tenantFrom: "session", resourceId: "docs", corpusId: "handbook" },
          }),
          { store },
        ),
      ],
    });

    const sessionA = await agent.session({ id: "s-acme", create: true, ownership: { tenantId: "acme", userId: "alice" } });
    await sessionA.run("What is our quarterly bonus policy?");
    const acmeContextReq = JSON.stringify(requests[0]?.messages ?? []);
    const acmeToolReq = JSON.stringify(requests[1]?.messages ?? []);
    assert.match(acmeContextReq, /confidential to Acme engineers/);
    assert.doesNotMatch(acmeContextReq, /Globex/);
    assert.match(acmeToolReq, /confidential to Acme engineers/);
    assert.doesNotMatch(acmeToolReq, /Globex/);
    await sessionA.close();

    const sessionB = await agent.session({ id: "s-globex", create: true, ownership: { tenantId: "globex", userId: "bob" } });
    await sessionB.run("What is our quarterly bonus policy?");
    const globexContextReq = JSON.stringify(requests[2]?.messages ?? []);
    const globexToolReq = JSON.stringify(requests[3]?.messages ?? []);
    assert.match(globexContextReq, /confidential to Globex engineers/);
    assert.doesNotMatch(globexContextReq, /Acme/);
    assert.match(globexToolReq, /confidential to Globex engineers/);
    assert.doesNotMatch(globexToolReq, /Acme/);
    await sessionB.close();

    await agent.dispose();
  });

  it("session_without_tenant_gets_no_results", async () => {
    const { embedder, provider, calls } = embeddingsFixture();
    const store = createMemoryVectorStore();
    await indexChunks({
      chunks: chunkText("Default prism tenant handbook entry.", { sourceId: "doc:default" }),
      embedder,
      store,
      scope: { tenantId: "prism", resourceId: "rag", corpusId: "default" },
    });

    const requests: ProviderRequest[] = [];
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider(
          [
            ...searchScript("handbook entry"),
            ...searchScript("handbook entry"),
          ],
          { embeddings: provider, onRequest: (request) => requests.push(request) },
        ),
        memoryRag(
          baseConfig({
            context: true,
            scope: { tenantFrom: "session" },
          }),
          { store },
        ),
      ],
    });

    // Unscoped session
    const unscoped = await agent.session({ id: "s-unscoped", create: true });
    await unscoped.run("Find handbook entry");
    const unscopedToolText = requestText(requests);
    assert.match(unscopedToolText, /no knowledge scope for this session/);
    assert.doesNotMatch(unscopedToolText, /Default prism tenant handbook/);
    assert.equal(calls(), 0, "no embedding call is made without a session tenant");
    await unscoped.close();

    // Session with userId only (no tenantId)
    const userOnly = await agent.session({ id: "s-user-only", create: true, ownership: { userId: "u1" } });
    await userOnly.run("Find handbook entry");
    const userOnlyToolText = requestText(requests);
    assert.match(userOnlyToolText, /no knowledge scope for this session/);
    assert.doesNotMatch(userOnlyToolText, /Default prism tenant handbook/);
    assert.equal(calls(), 0, "no embedding call is made when ownership omits tenantId");
    await userOnly.close();

    await agent.dispose();
  });

  it("authorization_for_reaches_retrieve", async () => {
    const { embedder, provider } = embeddingsFixture();
    const baseStore = createMemoryVectorStore();
    const scope = { tenantId: "acme", resourceId: "docs", corpusId: "handbook" };
    await indexChunks({
      chunks: [
        ...chunkText("Engineering deployment checklist and runbook.", { sourceId: "doc:eng" }),
        ...chunkText("Executive compensation plan and board minutes.", { sourceId: "doc:exec" }),
      ],
      embedder,
      store: baseStore,
      scope,
    });
    await baseStore.setSourceAccess(
      { tenantId: scope.tenantId, resourceId: scope.resourceId, threadId: scope.corpusId },
      [
        { sourceId: "doc:eng", groupIds: ["eng"], accessVersion: 1 },
        { sourceId: "doc:exec", principalIds: ["ceo"], accessVersion: 1 },
      ],
    );

    const seenConstraints: RagAccessConstraint[] = [];
    const spiedStore: TransactionalVectorStore = {
      ...baseStore,
      async checkSourceAccess(scopeInput, sourceId, authorization, options) {
        seenConstraints.push(authorization);
        return baseStore.checkSourceAccess(scopeInput, sourceId, authorization, options);
      },
    };

    const groupsByUser = new Map<string, readonly string[]>([
      ["alice", ["eng"]],
      ["bob", ["sales"]],
    ]);
    const authorizationFor = (session: SessionContext): RagAccessConstraint | undefined => {
      const tenantId = session.ownership?.tenantId;
      const principalId = session.principal?.id;
      if (!tenantId || !principalId) return undefined;
      return { principalId, tenantId, groupIds: groupsByUser.get(principalId) ?? [] };
    };

    const requests: ProviderRequest[] = [];
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider(
          [
            ...searchScript("deployment checklist compensation plan"),
            ...searchScript("deployment checklist compensation plan"),
          ],
          { embeddings: provider, onRequest: (request) => requests.push(request) },
        ),
        memoryRag(
          baseConfig({
            context: true,
            scope: { tenantFrom: "session", resourceId: "docs", corpusId: "handbook" },
          }),
          { store: spiedStore, authorizationFor },
        ),
      ],
    });

    const alicePrincipal: Principal = { kind: "user", id: "alice" };
    const bobPrincipal: Principal = { kind: "user", id: "bob" };
    const acmeOwnership: OwnershipScope = { tenantId: "acme", userId: "alice" };

    const aliceSession = await agent.session({ id: "s-alice", create: true, ownership: acmeOwnership });
    await aliceSession.run("show deployment checklist and compensation plan", { principal: alicePrincipal });
    const aliceContextReq = JSON.stringify(requests[0]?.messages ?? []);
    const aliceToolReq = JSON.stringify(requests[1]?.messages ?? []);
    assert.match(aliceContextReq, /Engineering deployment checklist/);
    assert.doesNotMatch(aliceContextReq, /Executive compensation plan/);
    assert.match(aliceToolReq, /Engineering deployment checklist/);
    assert.doesNotMatch(aliceToolReq, /Executive compensation plan/);
    assert.ok(
      seenConstraints.some((c) => c.principalId === "alice" && c.tenantId === "acme" && c.groupIds?.includes("eng")),
      "ACL check received Alice's verified constraint",
    );
    await aliceSession.close();

    const bobSession = await agent.session({ id: "s-bob", create: true, ownership: { tenantId: "acme", userId: "bob" } });
    await bobSession.run("show deployment checklist and compensation plan", { principal: bobPrincipal });
    const bobContextReq = JSON.stringify(requests[2]?.messages ?? []);
    const bobToolReq = JSON.stringify(requests[3]?.messages ?? []);
    assert.doesNotMatch(bobContextReq, /Engineering deployment checklist/);
    assert.doesNotMatch(bobContextReq, /Executive compensation plan/);
    assert.doesNotMatch(bobToolReq, /Engineering deployment checklist/);
    assert.doesNotMatch(bobToolReq, /Executive compensation plan/);
    await bobSession.close();

    await agent.dispose();
  });

  it("authorization_for_denies_when_undefined_or_tenant_mismatch", async () => {
    const { embedder, provider, calls } = embeddingsFixture();
    const store = createMemoryVectorStore();
    const scope = { tenantId: "acme", resourceId: "docs", corpusId: "handbook" };
    await indexChunks({
      chunks: chunkText("Acme restricted runbook content.", { sourceId: "doc:acme" }),
      embedder,
      store,
      scope,
    });
    await store.setSourceAccess(
      { tenantId: scope.tenantId, resourceId: scope.resourceId, threadId: scope.corpusId },
      [{ sourceId: "doc:acme", principalIds: ["alice", "mallory"], accessVersion: 1 }],
    );

    const requests: ProviderRequest[] = [];
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider(
          [
            ...searchScript("restricted runbook"),
            ...searchScript("restricted runbook"),
            ...searchScript("restricted runbook"),
          ],
          { embeddings: provider, onRequest: (request) => requests.push(request) },
        ),
        memoryRag(
          baseConfig({
            context: true,
            scope: { tenantFrom: "session", resourceId: "docs", corpusId: "handbook" },
          }),
          {
            store,
            authorizationFor: (session) => {
              if (session.principal?.id === "none") return undefined;
              if (session.principal?.id === "throws") throw new Error("idp unreachable");
              if (session.principal?.id === "wrong-tenant") return { principalId: "alice", tenantId: "globex" };
              return { principalId: session.principal?.id ?? "", tenantId: "acme" };
            },
          },
        ),
      ],
    });

    // 1. Callback returns undefined -> fail closed (no results, no embed/store call)
    const sNone = await agent.session({ id: "s-none", create: true, ownership: { tenantId: "acme", userId: "none" } });
    await sNone.run("get runbook", { principal: { kind: "user", id: "none" } });
    assert.doesNotMatch(JSON.stringify(requests), /Acme restricted runbook/);
    assert.match(requestText(requests), /denied/i);
    await sNone.close();

    // 2. Callback throws -> fail closed
    const sThrows = await agent.session({ id: "s-throws", create: true, ownership: { tenantId: "acme", userId: "throws" } });
    await sThrows.run("get runbook", { principal: { kind: "user", id: "throws" } });
    assert.doesNotMatch(JSON.stringify(requests), /Acme restricted runbook/);
    assert.match(requestText(requests), /denied/i);
    await sThrows.close();

    // 3. Callback returns constraint with different tenantId than effective scope -> fail closed
    const sWrong = await agent.session({ id: "s-wrong", create: true, ownership: { tenantId: "acme", userId: "wrong-tenant" } });
    await sWrong.run("get runbook", { principal: { kind: "user", id: "wrong-tenant" } });
    assert.doesNotMatch(JSON.stringify(requests), /Acme restricted runbook/);
    assert.match(requestText(requests), /denied/i);
    await sWrong.close();

    assert.equal(calls(), 0, "denied retrievals make no embedding calls");
    await agent.dispose();
  });

  it("acl_without_acl_store_fails_setup", async () => {
    const { provider } = embeddingsFixture();
    const baseStore = createMemoryVectorStore();
    const nonAclStore: TransactionalVectorStore = {
      ...baseStore,
      authorization: undefined,
      checkSourceAccess: undefined,
    };

    await assert.rejects(
      () =>
        createAgent({
          model: { provider: "mock", model: "main" },
          packages: [
            mockProvider([[providerTextDelta("ok"), providerDone()]], { embeddings: provider }),
            memoryRag(baseConfig(), {
              store: nonAclStore,
              authorizationFor: (session) =>
                session.principal && session.ownership?.tenantId
                  ? { principalId: session.principal.id, tenantId: session.ownership.tenantId }
                  : undefined,
            }),
          ],
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /authorization.*acl/i);
        return true;
      },
    );
  });

  it("configured_sources_keep_configured_indexing_scope_and_config_default_unchanged", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "guide.md"), "# Guide\n\nConfigured source lives under the configured tenant scope.");
    const { provider } = embeddingsFixture();
    const store = createMemoryVectorStore();
    const requests: ProviderRequest[] = [];

    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider(searchScript("configured source"), {
          embeddings: provider,
          onRequest: (request) => requests.push(request),
        }),
        memoryRag(
          baseConfig({
            sources: [{ path: root }],
            scope: { tenantId: "shared-org", resourceId: "docs", corpusId: "guide" },
          }),
          { store },
        ),
      ],
    });

    // Default tenantFrom is "config", so even an unscoped session retrieves from configured scope.
    const session = await agent.session({ id: "s-default-mode", create: true });
    await session.run("find configured source");
    assert.match(requestText(requests), /Configured source lives under the configured tenant scope/);
    const indexed = await store.getByThread({ tenantId: "shared-org", resourceId: "docs", threadId: "guide" });
    assert.ok(indexed.length > 0, "configured sources indexed into the configured scope");
    await session.close();
    await agent.dispose();
  });

  it("scope_with_tenantFrom_is_refused_from_project_manifest", async () => {
    const { provider } = embeddingsFixture();
    const projectInstance = bindManifestInstance(
      ragDefinition,
      baseConfig({ scope: { tenantFrom: "config", tenantId: "other" } }) as unknown as Record<string, unknown>,
      {
        optional: false,
        source: {
          kind: "manifest",
          scope: "project",
          scopes: { scope: "project" },
        },
      },
    );

    await assert.rejects(
      () =>
        createAgent({
          model: { provider: "mock", model: "main" },
          packages: [
            mockProvider([[providerTextDelta("ok"), providerDone()]], { embeddings: provider }),
            projectInstance,
          ],
        }),
      (error: unknown) => {
        assert.ok(error instanceof PackageLoadError);
        assert.equal(error.code, "config_scope_denied");
        assert.equal(error.path, "/scope");
        return true;
      },
    );
  });

  it("authorization_for_denies_tenant_mismatch_in_config_scope_mode", async () => {
    const { embedder, provider, calls } = embeddingsFixture();
    const store = createMemoryVectorStore();
    const scope = { tenantId: "configured-org", resourceId: "docs", corpusId: "handbook" };
    await indexChunks({
      chunks: chunkText("Configured org restricted content.", { sourceId: "doc:cfg" }),
      embedder,
      store,
      scope,
    });
    await store.setSourceAccess(
      { tenantId: scope.tenantId, resourceId: scope.resourceId, threadId: scope.corpusId },
      [{ sourceId: "doc:cfg", principalIds: ["alice"], accessVersion: 1 }],
    );

    const requests: ProviderRequest[] = [];
    const agent = await createAgent({
      model: { provider: "mock", model: "main" },
      packages: [
        mockProvider(searchScript("restricted content"), {
          embeddings: provider,
          onRequest: (request) => requests.push(request),
        }),
        memoryRag(
          baseConfig({
            context: true,
            scope: { tenantFrom: "config", tenantId: "configured-org", resourceId: "docs", corpusId: "handbook" },
          }),
          {
            store,
            authorizationFor: () => ({ principalId: "alice", tenantId: "different-org" }),
          },
        ),
      ],
    });

    const session = await agent.session({ id: "s-cfg-mismatch", create: true, ownership: { tenantId: "different-org", userId: "alice" } });
    await session.run("show restricted content", { principal: { kind: "user", id: "alice" } });
    assert.doesNotMatch(JSON.stringify(requests), /Configured org restricted content/);
    assert.match(requestText(requests), /denied/i);
    assert.equal(calls(), 0, "mismatched tenant in config mode makes no embedding call");
    await session.close();
    await agent.dispose();
  });

  it("acl_store_without_checkSourceAccess_fails_setup", async () => {
    const { provider } = embeddingsFixture();
    const baseStore = createMemoryVectorStore();
    const partialStore: TransactionalVectorStore = {
      ...baseStore,
      authorization: "acl",
      checkSourceAccess: undefined,
    };

    await assert.rejects(
      () =>
        createAgent({
          model: { provider: "mock", model: "main" },
          packages: [
            mockProvider([[providerTextDelta("ok"), providerDone()]], { embeddings: provider }),
            memoryRag(baseConfig(), {
              store: partialStore,
              authorizationFor: () => ({ principalId: "alice", tenantId: "prism" }),
            }),
          ],
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /checkSourceAccess/);
        return true;
      },
    );
  });
});

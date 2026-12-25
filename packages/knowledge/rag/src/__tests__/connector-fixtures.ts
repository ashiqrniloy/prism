import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createAgent, definePackage, type JsonObject, type PackageAPI, type PackageInstance, type ProviderRequest } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { createHashEmbedder, createMemoryVectorStore } from "@arnilo/prism-memory-system/core";
import { SAFE_GIT_CONFIG_ARGS, SAFE_GIT_ENV } from "@arnilo/prism-tools/coding";
import { type ConnectorSyncer, type ConnectorTarget, createConnectorSyncer } from "../connector-sync.js";
import { checkConnectors } from "../connectors/config.js";
import {
  memoryRag,
  type RagConfig,
  type RagConnectorConfig,
  type RagIndexStatus,
  type RagPackageOptions,
  retrieveContext,
  type TransactionalVectorStore,
} from "../index.js";
import { gatedEmbeddings } from "./gated-embeddings.js";

export const scope = { tenantId: "prism", resourceId: "rag", corpusId: "default" };
export const STAFF = { groupIds: ["staff"] };

const MODEL = { provider: "mock", model: "text-embedding", capabilities: { embeddings: true } } as const;
const cleanups: (() => Promise<void> | void)[] = [];

export async function cleanup(): Promise<void> {
  for (const run of cleanups.splice(0).reverse()) await run();
}

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-rag-connector-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("/usr/bin/git", [...SAFE_GIT_CONFIG_ARGS, ...args], {
    cwd,
    env: {
      ...SAFE_GIT_ENV,
      GIT_AUTHOR_NAME: "Prism",
      GIT_AUTHOR_EMAIL: "prism@example.com",
      GIT_COMMITTER_NAME: "Prism",
      GIT_COMMITTER_EMAIL: "prism@example.com",
    },
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout.trim();
}

/** Writes `files` and commits the whole tree. */
export async function commit(root: string, files: Readonly<Record<string, string | Uint8Array>>): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", "change");
  return git(root, "rev-parse", "HEAD");
}

export async function repository(files: Readonly<Record<string, string | Uint8Array>>): Promise<string> {
  const root = await tempDir();
  git(root, "init", "-q", "-b", "main");
  await commit(root, files);
  return root;
}

export function provides(services: Readonly<Record<string, unknown>>): PackageInstance {
  return definePackage({
    name: "@acme/services",
    version: "0.0.0",
    requires: { api: 2 },
    setup(prism) {
      for (const [name, service] of Object.entries(services)) prism.services.provide(name, service);
    },
  })();
}

/** Grants the constraint of a member of `staff` to every session. */
export const staffOnly: NonNullable<RagPackageOptions["authorizationFor"]> = () => ({
  principalId: "alice",
  tenantId: scope.tenantId,
  groupIds: ["staff"],
});

export interface ConnectorReport {
  readonly id: string;
  readonly state: string;
  readonly upserted?: number;
  readonly deleted?: number;
  readonly skipped?: number;
  readonly withheld?: number;
  readonly pages?: number;
  readonly code?: string;
  readonly message?: string;
}

export async function ragAgent(config: RagConfig, options: RagPackageOptions = {}, packages: readonly PackageInstance[] = []) {
  const embeddings = gatedEmbeddings();
  const requests: ProviderRequest[] = [];
  const agent = await createAgent({
    model: { provider: "mock", model: "main" },
    packages: [
      mockProvider([[providerTextDelta("ok"), providerDone()]], {
        embeddings: embeddings.provider,
        onRequest: (request) => requests.push(request),
      }),
      ...packages,
      memoryRag({ embeddings: { model: MODEL as never, dimensions: 8 }, ...config }, options),
    ],
  });
  cleanups.push(() => agent.dispose());
  return {
    agent,
    /** What the main model was sent. */
    requests,
    embeddings,
    sync: async (args: JsonObject = {}) =>
      ((await agent.commands.run("rag:sync", args)) as { readonly connectors: readonly ConnectorReport[] }).connectors,
    status: async () => (await agent.commands.run("rag:status", {})) as unknown as RagIndexStatus,
    notes: () => agent.inspect().statusNotes.map((note) => note.message),
  };
}

/** The source ids `query` finds for a member of `groupIds`. */
export async function found(store: TransactionalVectorStore, query: string, groupIds: readonly string[] = ["staff"]): Promise<string[]> {
  const result = await retrieveContext(query, {
    embedder: createHashEmbedder({ dimensions: 8, id: "fake-embeddings/text-embedding" }),
    store,
    scope,
    topK: 20,
    authorization: { principalId: "alice", tenantId: scope.tenantId, groupIds },
  });
  return [...new Set(result.hits.map((hit) => hit.sourceId))].sort();
}

/** Every stored source id, whoever may read it. */
export async function storedIds(store: TransactionalVectorStore): Promise<string[]> {
  const page = await store.listByThread?.({
    tenantId: scope.tenantId,
    resourceId: scope.resourceId,
    threadId: scope.corpusId,
    limit: 1000,
  });
  const ids = (page?.records ?? []).map((record) => record.id.replace(/#\d+$/, ""));
  return [...new Set(ids)].sort();
}

/** A connector syncer inside a real package, over a memory store, with every request answered by `fetch`. */
export async function connectorSyncer(
  config: RagConnectorConfig,
  fetch: typeof globalThis.fetch,
  overrides: Partial<ConnectorTarget> = {},
  packages: readonly PackageInstance[] = [],
) {
  const embedder = createHashEmbedder({ dimensions: 8, id: "fake-embeddings/text-embedding" });
  let embeds = 0;
  const target: ConnectorTarget = {
    embedder: {
      id: embedder.id,
      dimensions: embedder.dimensions,
      embed: (texts) => {
        embeds += 1;
        return embedder.embed(texts);
      },
    },
    store: createMemoryVectorStore(),
    scope,
    durable: false,
    authorized: true,
    ...overrides,
  };
  let syncer: ConnectorSyncer | undefined;
  const progress: unknown[] = [];
  const host = definePackage({
    name: "@acme/connector-host",
    version: "0.0.0",
    requires: { api: 2 },
    capabilities: ["credentials"],
    setup(prism) {
      const report = (id: string, change: unknown) => progress.push({ id, change });
      syncer = createConnectorSyncer(prism as PackageAPI<RagConfig>, checkConnectors([config]), target, report, { fetch });
    },
  })();
  const agent = await createAgent({
    model: { provider: "mock", model: "main" },
    packages: [mockProvider([[providerTextDelta("ok"), providerDone()]]), ...packages, host],
  });
  cleanups.push(() => agent.dispose());
  return {
    agent,
    store: target.store,
    progress,
    embeds: () => embeds,
    sync: async (toEnd = true) => {
      const [report] = (await syncer?.sync({ toEnd, signal: new AbortController().signal })) ?? [];
      return { ...report?.progress, ...report?.counts };
    },
  };
}

/** Builds the connector a `connectors` entry describes. Nothing is read, resolved or requested before the first sync. */
import type { SourceAccessGrant } from "@arnilo/prism-memory-system/core";
import { RagValidationError } from "../errors.js";
import type { KnowledgeChange, KnowledgeConnector } from "../sync.js";
import type {
  RagConfluenceConnectorConfig,
  RagConnectorConfig,
  RagConnectorKind,
  RagDriveAccessConfig,
  RagGitConnectorConfig,
  RagGoogleDriveConnectorConfig,
  RagServiceConnectorConfig,
} from "./config.js";
import { createConfluenceConnector } from "./confluence.js";
import { type ConnectorSource, ConnectorUnavailableError, connectorSourceId, type StoredHash } from "./contract.js";
import { createGitConnector } from "./git.js";
import { createDriveSource, type DriveAccessMapping, type DrivePermission } from "./google-drive.js";
import type { ConnectorTransportOptions } from "./http.js";

export interface ConnectorFactoryDeps extends ConnectorTransportOptions {
  /** Resolves a token ref to its value, or `undefined`. */
  readonly secret: (ref: string) => Promise<string | undefined>;
  readonly service: (name: string) => KnowledgeConnector | undefined;
  readonly storedHash: StoredHash;
}

export function connectorFromConfig(config: RagConnectorConfig, deps: ConnectorFactoryDeps): ConnectorSource {
  switch (config.kind) {
    case "google-drive":
      return driveSource(config, deps);
    case "git":
      return gitSource(config, deps);
    case "confluence":
      return confluenceSource(config, deps);
    case "service":
      return serviceSource(config, deps);
  }
}

/** Every source id of a connector starts with this, so no two connectors, and no local file, can share one. */
function sourcePrefix(kind: RagConnectorKind, id: string): string {
  return `${kind === "google-drive" ? "drive" : kind}:${id}/`;
}

/** The token's current value, resolved per request so a rotated one is used. */
function tokenOf(ref: string, deps: ConnectorFactoryDeps): () => Promise<string> {
  return async () => {
    const value = await deps.secret(ref);
    if (!value) throw new RagValidationError(`token ref ${JSON.stringify(ref)} did not resolve`);
    return value;
  };
}

function gitSource(config: RagGitConnectorConfig, deps: ConnectorFactoryDeps): ConnectorSource {
  return createGitConnector({
    prefix: sourcePrefix(config.kind, config.id),
    path: config.path,
    ...(config.ref === undefined ? {} : { ref: config.ref }),
    ...(config.glob === undefined ? {} : { glob: config.glob }),
    grants: config.grants,
    storedHash: deps.storedHash,
    runner: loadGitRunner,
  });
}

/** The runner lives in an optional peer package and is loaded only when a git connector syncs. */
async function loadGitRunner() {
  const { createBoundGitRunner } = await import("@arnilo/prism-tools/coding").catch(() => {
    throw new ConnectorUnavailableError("git_runner_missing", "a git connector needs the @arnilo/prism-tools package");
  });
  return createBoundGitRunner();
}

function confluenceSource(config: RagConfluenceConnectorConfig, deps: ConnectorFactoryDeps): ConnectorSource {
  return createConfluenceConnector({
    ...transportOf(deps, config.requestTimeoutMs),
    prefix: sourcePrefix(config.kind, config.id),
    baseUrl: config.baseUrl,
    token: tokenOf(config.token, deps),
    ...(config.email === undefined ? {} : { email: config.email }),
    spaceKeys: config.spaceKeys,
    grants: config.grants,
    ...(config.fullListEvery === undefined ? {} : { fullListEvery: config.fullListEvery }),
    storedHash: deps.storedHash,
  });
}

function driveSource(config: RagGoogleDriveConnectorConfig, deps: ConnectorFactoryDeps): ConnectorSource {
  const connector = createDriveSource({
    ...transportOf(deps, config.requestTimeoutMs),
    tokenProvider: tokenOf(config.token, deps),
    resolveAccess: driveAccess(config.access),
    ...(config.driveId === undefined ? {} : { driveId: config.driveId }),
    ...(config.folderId === undefined ? {} : { folderId: config.folderId }),
    ...(config.fullListEvery === undefined ? {} : { fullListEvery: config.fullListEvery }),
  });
  const prefix = sourcePrefix(config.kind, config.id);
  return {
    async listChanges(input) {
      const page = await connector.listChanges(input);
      return {
        ...page,
        changes: page.changes.map((change) => renamed(change, connectorSourceId(prefix, change.sourceId.replace(/^drive:/, "")))),
      };
    },
  };
}

function transportOf(deps: ConnectorFactoryDeps, requestTimeoutMs: number | undefined): ConnectorTransportOptions {
  return {
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.ssrf ? { ssrf: deps.ssrf } : {}),
    ...(deps.allowLoopback === undefined ? {} : { allowLoopback: deps.allowLoopback }),
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
  };
}

/** Maps a Drive permission through the configured tables. Unlisted means `undefined`, which never grants anything. */
export function driveAccess(access: RagDriveAccessConfig): (permission: DrivePermission) => DriveAccessMapping | undefined {
  const table = (entries: Readonly<Record<string, string>> = {}) =>
    new Map(Object.entries(entries).map(([name, id]) => [name.toLowerCase(), id]));
  const users = table(access.users);
  const groups = table(access.groups);
  const domains = table(access.domains);
  return ({ type, emailAddress, domain }) => {
    const principalId = type === "user" ? users.get(emailAddress?.toLowerCase() ?? "") : undefined;
    if (principalId !== undefined) return { principalId };
    const groupId =
      type === "group"
        ? groups.get(emailAddress?.toLowerCase() ?? "")
        : type === "domain"
          ? domains.get(domain?.toLowerCase() ?? "")
          : undefined;
    return groupId === undefined ? undefined : { groupId };
  };
}

function serviceSource(config: RagServiceConnectorConfig, deps: ConnectorFactoryDeps): ConnectorSource {
  const prefix = sourcePrefix(config.kind, config.id);
  return {
    async listChanges(input) {
      // Looked up per call: the package that provides it may be set up after this one.
      const connector = deps.service(config.service);
      if (typeof connector?.listChanges !== "function") {
        throw new ConnectorUnavailableError(
          "service_missing",
          `no package provides the ${JSON.stringify(config.service)} connector service`,
        );
      }
      const page = await connector.listChanges(input);
      return { ...page, changes: page.changes.map((change) => renamed(change, connectorSourceId(prefix, change.sourceId))) };
    },
  };
}

function renamed(change: KnowledgeChange, sourceId: string): KnowledgeChange {
  if (change.kind === "delete" || change.kind === "withhold") return { ...change, sourceId };
  const grants: SourceAccessGrant | undefined = change.grants && { ...change.grants, sourceId };
  return { ...change, sourceId, ...(grants ? { grants } : {}) } as KnowledgeChange;
}

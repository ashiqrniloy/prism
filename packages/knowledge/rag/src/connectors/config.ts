/** Config types and schema of `connectors`: knowledge sources synced incrementally, each with its own access grants. */
import { isAbsolute } from "node:path";
import type { JsonSchema } from "@arnilo/prism";
import {
  assertAccessConstraint,
  MemoryLimitError,
  MemoryValidationError,
  type RagAccessConstraint,
} from "@arnilo/prism-memory-system/core";
import { RagValidationError } from "../errors.js";

/** Who may retrieve a connector's documents. At least one id; ids are the ones `authorizationFor` returns. */
export interface RagConnectorGrants {
  readonly principalIds?: readonly string[];
  readonly groupIds?: readonly string[];
}

interface RagConnectorBase {
  /** Lowercase letters, digits and `-`, at most 32. Part of every source id, so renaming a connector re-indexes it. */
  readonly id: string;
  /** Background mode only: milliseconds between two syncs of this connector, at least 60,000. Default the package's `intervalMs`. */
  readonly intervalMs?: number;
  /** Changes read per page. Default 50. The cursor is saved after each page. */
  readonly pageSize?: number;
  /** Pages one index pass reads while retrieval waits for it. Default 8. Timed passes and `rag:sync` read to the end. */
  readonly maxPages?: number;
}

/** How Google Drive permissions map to principals and groups. Email addresses and domains match case-insensitively. */
export interface RagDriveAccessConfig {
  /** Email address of a `user` permission to principal id. */
  readonly users?: Readonly<Record<string, string>>;
  /** Email address of a `group` permission to group id. */
  readonly groups?: Readonly<Record<string, string>>;
  /** Domain of a `domain` permission to group id. An unmapped domain withholds the file. */
  readonly domains?: Readonly<Record<string, string>>;
}

/** Files of a Google Drive, each readable by the principals its own permissions map to. */
export interface RagGoogleDriveConnectorConfig extends RagConnectorBase {
  readonly kind: "google-drive";
  /** OAuth access token ref, resolved again for every request. */
  readonly token: string;
  /** The shared drive to index. Files of a shared drive are withheld without it: Drive then does not report who left the drive. */
  readonly driveId?: string;
  /** Index only the direct children of this folder. */
  readonly folderId?: string;
  readonly access: RagDriveAccessConfig;
  /**
   * Every how many syncs the drive is listed again, to find access Drive does not report, such as a changed folder of a
   * shared drive. Default 24 with `driveId`; without it, never.
   */
  readonly fullListEvery?: number;
  /** Milliseconds one request may take, its body included; past it the sync fails. Default 30,000. */
  readonly requestTimeoutMs?: number;
}

/** Committed files of one local git repository. Nothing is fetched: the host keeps the clone up to date. */
export interface RagGitConnectorConfig extends RagConnectorBase {
  readonly kind: "git";
  /** Absolute path of the repository's top level, or of a bare repository. */
  readonly path: string;
  /** Branch, tag or commit to index. Default `HEAD`. */
  readonly ref?: string;
  /** Which committed files to index. Default the glob of a `sources` directory. */
  readonly glob?: string;
  readonly grants: RagConnectorGrants;
}

/** Current pages of Confluence Cloud spaces. */
export interface RagConfluenceConnectorConfig extends RagConnectorBase {
  readonly kind: "confluence";
  /** `https://<site>.atlassian.net`, or `https://api.atlassian.com/ex/confluence/<cloudId>`. A trailing `/wiki` is accepted. */
  readonly baseUrl: string;
  /** API token or OAuth access token ref, resolved again for every request. */
  readonly token: string;
  /** The API token's account. Set: Basic authentication. Unset: `token` is sent as a Bearer token. */
  readonly email?: string;
  readonly spaceKeys: readonly string[];
  readonly grants: RagConnectorGrants;
  /** A sync that lists every page id, to find deleted pages, runs after this many syncs. Default 24. */
  readonly fullListEvery?: number;
  /** Milliseconds one request may take, its body included; past it the sync fails. Default 30,000. */
  readonly requestTimeoutMs?: number;
}

/** A `KnowledgeConnector` another package provides as a service. */
export interface RagServiceConnectorConfig extends RagConnectorBase {
  readonly kind: "service";
  /** The service's name. */
  readonly service: string;
}

export type RagConnectorConfig =
  | RagGoogleDriveConnectorConfig
  | RagGitConnectorConfig
  | RagConfluenceConnectorConfig
  | RagServiceConnectorConfig;

export type RagConnectorKind = RagConnectorConfig["kind"];

const text: JsonSchema = { type: "string", minLength: 1 };
const count: JsonSchema = { type: "integer", minimum: 1 };
const idList: JsonSchema = { type: "array", items: text };
const idMap: JsonSchema = { type: "object", additionalProperties: text };

/** The keys each kind takes besides the shared ones, and whether it needs them. */
const KIND_KEYS: Readonly<Record<RagConnectorKind, Readonly<Record<string, "required" | "optional">>>> = {
  "google-drive": {
    token: "required",
    access: "required",
    driveId: "optional",
    folderId: "optional",
    fullListEvery: "optional",
    requestTimeoutMs: "optional",
  },
  git: { path: "required", grants: "required", ref: "optional", glob: "optional" },
  confluence: {
    baseUrl: "required",
    token: "required",
    spaceKeys: "required",
    grants: "required",
    email: "optional",
    fullListEvery: "optional",
    requestTimeoutMs: "optional",
  },
  service: { service: "required" },
};
const SHARED_KEYS: ReadonlySet<string> = new Set(["id", "kind", "intervalMs", "pageSize", "maxPages"]);

/**
 * The schema of the `connectors` key. `secret` and `interval` are the package's own secret-ref and `intervalMs`
 * schemas (a request timeout has the same upper bound). One object holds the keys of every kind, so an error names the key, and a literal token is reported as one;
 * a `oneOf` would only say that no shape matched. {@link checkConnectors} checks which keys belong to which kind.
 */
export function connectorsSchema(secret: JsonSchema, interval: JsonSchema): JsonSchema {
  return {
    "x-prism-authority": true,
    examples: [[]],
    type: "array",
    items: {
      type: "object",
      additionalProperties: false,
      required: ["id", "kind"],
      properties: {
        id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,31}$" },
        kind: { enum: Object.keys(KIND_KEYS) },
        intervalMs: interval,
        pageSize: count,
        maxPages: count,
        token: secret,
        driveId: text,
        folderId: text,
        access: { type: "object", additionalProperties: false, properties: { users: idMap, groups: idMap, domains: idMap } },
        path: text,
        ref: text,
        glob: text,
        baseUrl: text,
        email: text,
        spaceKeys: { type: "array", minItems: 1, items: text },
        fullListEvery: count,
        requestTimeoutMs: { ...interval, minimum: 1 },
        grants: { type: "object", additionalProperties: false, properties: { principalIds: idList, groupIds: idList } },
        service: text,
      },
    },
  };
}

/** Refuses what the schema cannot express: a missing or foreign key, duplicate ids, grants that name nobody, a relative path. */
export function checkConnectors(connectors: readonly RagConnectorConfig[]): readonly RagConnectorConfig[] {
  const ids = new Set<string>();
  for (const connector of connectors) {
    const label = `connector ${JSON.stringify(connector.id)}`;
    if (ids.has(connector.id)) throw new RagValidationError(`${label} is configured twice`);
    ids.add(connector.id);
    checkKeys(connector, label);
    if ("grants" in connector && !connector.grants.principalIds?.length && !connector.grants.groupIds?.length) {
      throw new RagValidationError(`${label} grants nobody access; set grants.principalIds or grants.groupIds`);
    }
    if ("grants" in connector) checkIds(connector.grants, label);
    if ("access" in connector) {
      const { users = {}, groups = {}, domains = {} } = connector.access;
      for (const id of Object.values(users)) checkIds({ principalIds: [id] }, label);
      for (const id of [...Object.values(groups), ...Object.values(domains)]) checkIds({ groupIds: [id] }, label);
    }
    if (connector.kind === "git" && !isAbsolute(connector.path)) throw new RagValidationError(`${label} needs an absolute path`);
  }
  return connectors;
}

/** Refuses at setup what the vector store would refuse later, which would withhold every document. */
function checkIds({ principalIds = [], groupIds = [] }: RagConnectorGrants, label: string): void {
  const check = (constraint: Omit<RagAccessConstraint, "tenantId">) => assertAccessConstraint({ ...constraint, tenantId: "config" });
  try {
    for (const principalId of principalIds) check({ principalId });
    check({ principalId: "config", groupIds });
  } catch (error) {
    if (!(error instanceof MemoryLimitError) && !(error instanceof MemoryValidationError)) throw error;
    throw new RagValidationError(`${label} has grants no vector store accepts: ${error.message}`);
  }
}

function checkKeys(connector: RagConnectorConfig, label: string): void {
  const keys = KIND_KEYS[connector.kind];
  const given = new Set(Object.entries(connector).flatMap(([key, value]) => (value === undefined ? [] : [key])));
  for (const [key, need] of Object.entries(keys)) {
    if (need === "required" && !given.has(key)) throw new RagValidationError(`${label} of kind ${connector.kind} needs ${key}`);
  }
  for (const key of given) {
    if (!SHARED_KEYS.has(key) && !Object.hasOwn(keys, key)) {
      throw new RagValidationError(`${label} of kind ${connector.kind} does not take ${key}`);
    }
  }
}

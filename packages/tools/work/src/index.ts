/**
 * `@arnilo/prism-tools/work` — the first-party work tools as a package.
 *
 * The default export registers the `office_*` document tools, `work_exec` inside the host-injected
 * `work.sandbox` service, and the `m365_*` / `gws_*` connector tools when a ref-only credential
 * is available at setup or can resolve for the caller; a connector write tool registers only when the host provides the `work.idempotency`,
 * `work.approval` or `work.drafts`, and (for mail send and file share) `work.recipients` services. The bounded document reader is provided as the `work.reader` service, and the vendored
 * Hermes productivity skills are added from `vendor/`. A missing optional parser, an unresolved
 * connector credential, or a missing sandbox writes a `warn` status note and registers less.
 *
 * The document, spreadsheet, diagram, reader, extraction, connector, sandbox, skill, and tool
 * libraries stay importable as subpaths (`@arnilo/prism-tools/work/documents`, `/sheets`,
 * `/connectors`, …) because the family shares type names (`validateByteCap`, `CellValue`) that a
 * single flat barrel cannot re-export unambiguously. The 0.12 factory names stay exported.
 *
 * ```ts
 * import toolsWork from "@arnilo/prism-tools/work";
 * import { createAgent } from "@arnilo/prism";
 *
 * const agent = await createAgent({
 *   model,
 *   packages: [toolsWork({ root: process.cwd(), connectors: { microsoft365: { credential: "keyring:m365", configDir, identity } } })],
 * });
 * ```
 */

import { isAbsolute } from "node:path";
import { definePackage, type JsonObject, type PackageAPI, type PackageInstance, type ToolDefinition } from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };
import { resolveCommand } from "./command.js";
import { type ToolsWorkConfig, toolsWorkConfigSchema } from "./config.js";
import { createGoogleWorkspaceCliAdapter } from "./connectors/google-workspace.js";
import { createGoogleWorkspaceHttpAdapter } from "./connectors/google-workspace-http.js";
import { type AgentIdentity } from "./connectors/identity.js";
import { createMicrosoft365CliAdapter } from "./connectors/microsoft365.js";
import { createMicrosoft365HttpAdapter } from "./connectors/microsoft365-http.js";
import { createWorkTools, writeToolRequirements } from "./connectors/tools.js";
import type {
  ExternalRecipientPolicy,
  GoogleWorkspaceAdapter,
  GoogleWorkspaceOp,
  IdempotencyStore,
  Microsoft365Adapter,
  Microsoft365Op,
  WorkApprovalGate,
  WorkDraftStore,
  WorkTokenProvider,
  WorkToolsOptions,
} from "./connectors/types.js";
import {
  createDocumentReader,
  createDocxParser,
  createOoxmlParser,
  createPdfParser,
  type DocumentParser,
  type DocumentReader,
} from "./document-reader/index.js";
import { createMistralOcrParser } from "./document-reader/mistral-ocr.js";
import { acquireWorkerPool } from "./runtime/worker-pool.js";
import { createWorkComposition, type WorkSandbox } from "./sandbox/composition.js";
import { loadWorkSkills } from "./skills/index.js";
import type { WorkSandboxFilesystem } from "./tools/filesystem.js";
import { createLocalWorkFilesystem } from "./tools/local-filesystem.js";
import { createOfficeTools } from "./tools/office.js";

export type {
  ToolsWorkConfig,
  ToolsWorkConnectorConfig,
  ToolsWorkConnectorsConfig,
  ToolsWorkOfficeConfig,
  ToolsWorkReaderConfig,
} from "./config.js";
export { toolsWorkConfigSchema } from "./config.js";
export { createWorkTools, WORK_MUTATING_TOOL_NAMES } from "./connectors/tools.js";
export { createDocumentReader, type DocumentReader } from "./document-reader/index.js";
// A curated flat surface; the group libraries stay behind their subpaths (see the file doc comment).
export { createWorkComposition, type WorkComposition, type WorkSandbox } from "./sandbox/composition.js";
export { loadWorkSkills, type WorkSkillName } from "./skills/index.js";
export { createLocalWorkFilesystem } from "./tools/local-filesystem.js";
export { createOfficeTools, type OfficeToolsOptions } from "./tools/office.js";

const READER_FORMATS = ["pdf", "docx", "xlsx", "pptx"] as const;

/** The env name a non-JSON credential value is placed under; the HTTP adapters read the token from it. */
const ACCESS_ENV_VAR = { microsoft365: "M365_ACCESSTOKEN", "google-workspace": "GOOGLE_ACCESS_TOKEN" } as const;

function identityFrom(json: JsonObject): AgentIdentity {
  return { ...json, verified: true } as unknown as AgentIdentity;
}

/**
 * The token provider for a connector credential. A JSON object value is treated as the env map to
 * inject; any other value becomes the provider's default access-token variable. The value is never
 * logged, returned, or placed in argv.
 */
function tokenProviderFrom(
  provider: "microsoft365" | "google-workspace",
  prism: PackageAPI<ToolsWorkConfig>,
  ref: string,
): WorkTokenProvider {
  const fallback = ACCESS_ENV_VAR[provider];
  return {
    tokenEnv: async (_identity, _signal, caller) => {
      const secret = await prism.credentials.resolve(ref, caller);
      if (!secret) return undefined;
      try {
        const parsed: unknown = JSON.parse(secret.value);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const out: Record<string, string> = {};
          for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") out[key] = value;
          if (Object.keys(out).length > 0) return out;
        }
      } catch {
        // Not JSON: fall through to the provider's default variable.
      }
      return { [fallback]: secret.value };
    },
  };
}

/** Build the reader service. A missing optional peer drops only its formats, with one note. */
async function buildReader(prism: PackageAPI<ToolsWorkConfig>): Promise<DocumentReader | undefined> {
  const config = prism.config.reader;
  if (config === undefined) return undefined;
  const formats = new Set(config.formats ?? READER_FORMATS);
  const parsers: DocumentParser[] = [];
  const dropped: string[] = [];

  if (formats.has("pdf")) {
    if (config.ocr) {
      const secret = await prism.credentials.resolve(config.ocr.apiKey);
      if (secret) {
        parsers.push(
          createMistralOcrParser({
            apiKey: secret.value,
            ...(config.ocr.baseUrl ? { baseUrl: config.ocr.baseUrl } : {}),
            ...(config.ocr.model ? { model: config.ocr.model } : {}),
          }),
        );
      } else {
        dropped.push("pdf (ocr credential unresolved)");
      }
    } else {
      try {
        parsers.push(await createPdfParser());
      } catch {
        dropped.push("pdf (pdf-parse)");
      }
    }
  }
  if (formats.has("docx")) {
    try {
      parsers.push(await createDocxParser());
    } catch {
      dropped.push("docx (mammoth)");
    }
  }
  for (const [format, kind, part] of [
    ["xlsx", "sheet", "xl/workbook.xml"],
    ["pptx", "deck", "ppt/presentation.xml"],
  ] as const) {
    if (!formats.has(format)) continue;
    try {
      await import("./documents/parse.js");
      parsers.push(createOoxmlParser(format, kind, part));
    } catch {
      dropped.push(`${format} (install @office-open/docx, @office-open/pptx, @office-open/xlsx, @office-open/xml and ajv)`);
    }
  }

  if (dropped.length > 0) {
    prism.status.note("warn", `work: dropped reader formats: ${dropped.join(", ")}`);
  }
  if (parsers.length === 0) return undefined;
  return await createDocumentReader({
    parsers,
    ...(config.maxBytes !== undefined ? { maxBytes: config.maxBytes } : {}),
    ...(config.maxPages !== undefined ? { maxPages: config.maxPages } : {}),
    ...(config.maxTextBytes !== undefined ? { maxTextBytes: config.maxTextBytes } : {}),
    ...(config.extractTimeoutMs !== undefined ? { extractTimeoutMs: config.extractTimeoutMs } : {}),
  });
}

/** Check the unscoped ref once. A keyring slot may resolve it only for a live caller. */
async function connectorCredentialAvailable(prism: PackageAPI<ToolsWorkConfig>, name: string, ref: string): Promise<boolean> {
  if (await prism.credentials.resolve(ref)) return true;
  const canResolveForCaller = ref.startsWith("keyring:");
  const action = canResolveForCaller ? "the credential must resolve for the caller" : `registering no ${name} tools`;
  prism.status.note("warn", `work: ${name} credential did not resolve; ${action}`);
  return canResolveForCaller;
}

/** Build the connector adapters from host config. */
async function buildConnectors(
  prism: PackageAPI<ToolsWorkConfig>,
  services: ConnectorServices,
  filesystem: WorkSandboxFilesystem,
): Promise<WorkToolsOptions | undefined> {
  const config = prism.config.connectors;
  if (config === undefined) return undefined;

  let microsoft365: Microsoft365Adapter | undefined;
  let googleWorkspace: GoogleWorkspaceAdapter | undefined;

  const m365 = config.microsoft365;
  if (m365 && (await connectorCredentialAvailable(prism, "microsoft365", m365.credential))) {
    const http = m365.transport === "http";
    if (!m365.identity || (!http && !m365.configDir)) {
      prism.status.note(
        "warn",
        `work: microsoft365 needs ${http ? "identity" : "configDir and identity"}; registering no microsoft365 tools`,
      );
    } else if (http) {
      microsoft365 = createMicrosoft365HttpAdapter({
        identity: identityFrom(m365.identity),
        tokenProvider: tokenProviderFrom("microsoft365", prism, m365.credential),
        accessEnvVar: ACCESS_ENV_VAR.microsoft365,
        ...(m365.allowedOps ? { allowedOps: m365.allowedOps as readonly Microsoft365Op[] } : {}),
        ...(services.drafts ? { draftStore: services.drafts } : {}),
        filesystem,
      });
    } else {
      const binary = resolveCommand(m365.binary ?? "m365");
      if (!binary) {
        prism.status.note(
          "warn",
          `work: microsoft365 binary "${m365.binary ?? "m365"}" not found on PATH; registering no microsoft365 tools`,
        );
      } else {
        microsoft365 = createMicrosoft365CliAdapter({
          binary,
          configDir: m365.configDir as string,
          identity: identityFrom(m365.identity),
          ...(m365.allowedOps ? { allowedOps: m365.allowedOps as readonly Microsoft365Op[] } : {}),
          ...(services.drafts ? { draftStore: services.drafts } : {}),
          filesystem,
          tokenProvider: tokenProviderFrom("microsoft365", prism, m365.credential),
        });
      }
    }
  }

  const google = config.google;
  if (google && (await connectorCredentialAvailable(prism, "google", google.credential))) {
    const http = google.transport === "http";
    if (!google.identity || (!http && !google.configDir)) {
      prism.status.note("warn", `work: google needs ${http ? "identity" : "configDir and identity"}; registering no google tools`);
    } else if (http) {
      googleWorkspace = createGoogleWorkspaceHttpAdapter({
        identity: identityFrom(google.identity),
        tokenProvider: tokenProviderFrom("google-workspace", prism, google.credential),
        accessEnvVar: ACCESS_ENV_VAR["google-workspace"],
        ...(google.allowedOps ? { allowedOps: google.allowedOps as readonly GoogleWorkspaceOp[] } : {}),
        ...(services.drafts ? { draftStore: services.drafts } : {}),
        filesystem,
      });
    } else {
      const binary = resolveCommand(google.binary ?? "gws");
      if (!binary) {
        prism.status.note("warn", `work: google binary "${google.binary ?? "gws"}" not found on PATH; registering no google tools`);
      } else {
        googleWorkspace = createGoogleWorkspaceCliAdapter({
          binary,
          configDir: google.configDir as string,
          identity: identityFrom(google.identity),
          ...(google.allowedOps ? { allowedOps: google.allowedOps as readonly GoogleWorkspaceOp[] } : {}),
          ...(services.drafts ? { draftStore: services.drafts } : {}),
          filesystem,
          tokenProvider: tokenProviderFrom("google-workspace", prism, google.credential),
        });
      }
    }
  }

  if (!microsoft365 && !googleWorkspace) return undefined;
  return {
    ...(microsoft365 ? { microsoft365 } : {}),
    ...(googleWorkspace ? { googleWorkspace } : {}),
    ...(services.approval ? { approval: services.approval } : {}),
    ...(services.idempotency ? { idempotencyStore: services.idempotency } : {}),
    ...(services.recipients ? { externalRecipients: services.recipients } : {}),
  };
}

/** Host services the connector write tools need; consumed at setup. */
interface ConnectorServices {
  readonly approval?: WorkApprovalGate;
  readonly idempotency?: IdempotencyStore;
  readonly recipients?: ExternalRecipientPolicy;
  readonly drafts?: WorkDraftStore;
}

/**
 * Drop each connector write tool whose host services are missing, so the model is never offered a
 * write that can only return `pending_approval`, deny every recipient, or fail on idempotency.
 * Writes one `info` note naming the missing services.
 */
function dropUnservedWriteTools(
  prism: PackageAPI<ToolsWorkConfig>,
  tools: readonly ToolDefinition[],
  services: ConnectorServices,
): ToolDefinition[] {
  const present = {
    "work.idempotency": services.idempotency !== undefined,
    "work.approval_or_drafts": services.approval !== undefined || services.drafts !== undefined,
    "work.recipients": services.recipients !== undefined,
  } as const;
  const missing = new Set<string>();
  let writes = 0;
  const kept = tools.filter((tool) => {
    const needs = writeToolRequirements(tool.name);
    if (needs === undefined) return true;
    writes += 1;
    const unmet = needs.filter((need) => !present[need]);
    for (const need of unmet) missing.add(need === "work.approval_or_drafts" ? "work.approval or work.drafts" : need);
    return unmet.length === 0;
  });
  const dropped = tools.length - kept.length;
  if (dropped > 0) {
    const tail = dropped === writes ? "registering read tools only" : "registering the write tools they allow";
    prism.status.note(
      "info",
      `work: connector write tools need the host services ${[...missing].join(", ")}; ${tail} (${dropped} write tools dropped)`,
    );
  }
  return kept;
}

const definition = definePackage<ToolsWorkConfig>({
  name: "@arnilo/prism-tools/work",
  version: manifest.version,
  description:
    "Office document, spreadsheet, diagram, connector, and bounded reader tools with declared effects, ref-only credentials, and an injected work sandbox.",
  requires: { api: 2 },
  capabilities: ["credentials"],
  config: toolsWorkConfigSchema,
  setup: async (prism) => {
    const root = prism.config.root;
    if (typeof root !== "string" || root.length === 0) {
      throw new Error("prism-tools-work: config needs root (the absolute workspace root the file tools operate in)");
    }
    if (!isAbsolute(root)) {
      throw new Error("prism-tools-work: root must be an absolute path");
    }

    const filesystem = createLocalWorkFilesystem(root);
    const officeConfig = prism.config.office;
    const officeOptions = {
      filesystem,
      ...(officeConfig?.maxBytes !== undefined ? { caps: { maxBytes: officeConfig.maxBytes } } : {}),
    };

    const reader = await buildReader(prism);
    if (reader) prism.services.provide("work.reader", reader);

    const connectorServices: ConnectorServices = {
      approval: prism.services.consume<WorkApprovalGate>("work.approval"),
      idempotency: prism.services.consume<IdempotencyStore>("work.idempotency"),
      recipients: prism.services.consume<ExternalRecipientPolicy>("work.recipients"),
      drafts: prism.services.consume<WorkDraftStore>("work.drafts"),
    };
    const connectors = await buildConnectors(prism, connectorServices, filesystem);
    let officeEnabled = officeConfig?.enabled !== false;
    const officePeers = ["@office-open/docx", "@office-open/pptx", "@office-open/xlsx", "@office-open/xml", "ajv", "fast-xml-parser"];
    const missingPeers = officePeers.filter((peer) => {
      try {
        import.meta.resolve(peer);
        return false;
      } catch {
        return true;
      }
    });
    if (missingPeers.length > 0) {
      prism.status.note(
        "warn",
        `work: optional peers missing: ${missingPeers.join(", ")}; install them to enable Office tools and OOXML reading`,
      );
      officeEnabled = false;
    }
    const workEnabled = prism.config.work?.enabled !== false;
    const sandbox = prism.services.consume<WorkSandbox>("work.sandbox");

    const tools: ToolDefinition[] = [];
    if (sandbox && workEnabled) {
      const workConfig = prism.config.work;
      const composed = createWorkComposition({
        sandbox,
        exec: {
          ...(workConfig?.maxOutputBytes !== undefined ? { maxOutputBytes: workConfig.maxOutputBytes } : {}),
          ...(workConfig?.timeoutMs !== undefined ? { timeoutMs: workConfig.timeoutMs } : {}),
        },
        ...(officeEnabled ? { office: officeOptions } : {}),
        ...(connectors ? { connectors } : {}),
        ...(reader ? { reader } : {}),
        filesystem,
        ...(prism.config.env ? { env: prism.config.env } : {}),
      });
      tools.push(...composed.tools.filter((tool) => officeEnabled || !tool.name.startsWith("office_")));
    } else {
      if (officeEnabled) tools.push(...createOfficeTools(officeOptions));
      if (connectors) tools.push(...createWorkTools({ ...connectors, filesystem }));
      if (workEnabled && !sandbox) {
        prism.status.note("warn", "work: work_exec needs the host work.sandbox service; registering office and connector tools only");
      }
    }

    for (const tool of dropUnservedWriteTools(prism, tools, connectorServices)) prism.tools.register(tool);

    const skillsRoot = prism.config.work?.skillsRoot;
    for (const skill of loadWorkSkills(skillsRoot !== undefined ? { skillsRoot } : {})) prism.skills.register(skill);

    // One hold per package instance: disposing this agent releases it, and the pool closes only
    // when no other agent in the process still holds it (plan 265 Task 10).
    prism.onDispose(acquireWorkerPool());
  },
});

/** The package definition. Pass config through `packageConfig` or use {@link toolsWork}. */
export default definition;

/** The package with config baked in, for `packages: [toolsWork({ root })]`. */
export function toolsWork(config: ToolsWorkConfig): PackageInstance {
  return definition(config);
}

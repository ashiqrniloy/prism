/**
 * `@arnilo/prism-tools/work` — the first-party work tools as a package.
 *
 * The default export registers the `office_*` document tools and `sheet_read`, `work_exec` inside the host-injected
 * `work.sandbox` service, and the `m365_*` / `gws_*` connector tools when a ref-only credential
 * is available at setup or can resolve for the caller. A connector write tool registers only when the host provides the
 * `work.idempotency`, `work.approval` or `work.drafts`, and (for mail send and file share) `work.recipients` services; with
 * `connectors.approval: "kernel"` the kernel's own ask replaces all of them but `work.recipients`. The bounded document reader is provided as the `work.reader` service, and the vendored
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
import { definePackage, type PackageAPI, type PackageInstance, type ToolDefinition } from "@arnilo/prism";
import manifest from "../../package.json" with { type: "json" };
import { type ToolsWorkConfig, toolsWorkConfigSchema } from "./config.js";
import { buildConnectors, type ConnectorServices, registerConnectorTools } from "./connector-setup.js";
import type { WorkOutboundInspector } from "./connectors/outbound.js";
import type {
  ExternalRecipientPolicy,
  IdempotencyStore,
  WorkApprovalGate,
  WorkDraftStore,
  WorkFileArtifactStore,
  WorkInboundScan,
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

const definition = definePackage<ToolsWorkConfig>({
  name: "@arnilo/prism-tools/work",
  version: manifest.version,
  description:
    "Office document, spreadsheet, diagram, connector, and bounded reader tools with declared effects, ref-only credentials, and an injected work sandbox.",
  requires: { api: 2 },
  capabilities: ["credentials", "session-state"],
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
      ...(officeConfig?.maxSheetRows !== undefined ? { maxSheetRows: officeConfig.maxSheetRows } : {}),
    };

    const reader = await buildReader(prism);
    if (reader) prism.services.provide("work.reader", reader);

    const connectorServices: ConnectorServices = {
      approval: prism.services.consume<WorkApprovalGate>("work.approval"),
      idempotency: prism.services.consume<IdempotencyStore>("work.idempotency"),
      recipients: prism.services.consume<ExternalRecipientPolicy>("work.recipients"),
      drafts: prism.services.consume<WorkDraftStore>("work.drafts"),
      outbound: prism.services.consume<WorkOutboundInspector>("work.outbound"),
      scanInbound: prism.services.consume<WorkInboundScan>("work.scanInbound"),
      artifacts: prism.services.consume<WorkFileArtifactStore>("work.artifacts"),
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
        office: officeEnabled ? officeOptions : false,
        ...(reader ? { reader } : {}),
        filesystem,
        ...(prism.config.env ? { env: prism.config.env } : {}),
      });
      tools.push(...composed.tools);
    } else {
      if (officeEnabled) tools.push(...createOfficeTools(officeOptions));
      if (workEnabled && !sandbox) {
        prism.status.note("warn", "work: work_exec needs the host work.sandbox service; registering office and connector tools only");
      }
    }

    for (const tool of tools) prism.tools.register(tool);
    if (connectors) registerConnectorTools(prism, connectors, connectorServices);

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

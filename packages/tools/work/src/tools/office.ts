import { Buffer } from "node:buffer";
import { extname, isAbsolute } from "node:path";
import { JsonObject, SecretRedactor, ToolDefinition, ToolExecutionContext, ToolResult, UNTRUSTED_EXTERNAL_TRUST } from "@arnilo/prism";
import { type ArtifactBodyRef, ArtifactBodyStore } from "@arnilo/prism/artifacts";
import { WorkToolError } from "../connectors/errors.js";
import { resolveDocumentCaps, validateByteCap } from "../documents/caps.js";
import { DocumentsError } from "../documents/errors.js";
import type { DocumentCaps, DocumentFormat, DocumentKind, DocumentModel, DocumentPatch, ImportFidelityReport } from "../documents/index.js";
import { SheetsError } from "../sheets/errors.js";
import { resolveSandboxPath, type WorkSandboxFilesystem } from "./filesystem.js";
import { DEFAULT_MAX_SHEET_ROWS, DEFAULT_SHEET_ROWS, readSheetPage, sheetFormat } from "./sheet-read.js";

const NO_EFFECT = { kind: "none", idempotency: "none" } as const;
const EXTERNAL_MUTATION = { kind: "external_mutation", idempotency: "unsupported" } as const;
const READ_EFFECTS = ["read"] as const;
const WRITE_EFFECTS = ["write"] as const;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export type OfficeFilesystem = WorkSandboxFilesystem;

export interface OfficeArtifactStore {
  readonly bodies: ArtifactBodyStore;
  /** Host owns artifact naming and ownership; tools only supply verified byte metadata. */
  createRef(input: {
    readonly context: ToolExecutionContext;
    readonly format: DocumentFormat;
    readonly mime: string;
    readonly byteLength: number;
    readonly contentHash: string;
  }): ArtifactBodyRef;
}

export interface OfficeToolsOptions {
  /** Document caps. `sheet_read` uses `maxBytes`, `maxSheets`, `maxCells` (its default is 5,000,000), `maxUncompressedBytes` and `maxCompressionRatio`. */
  readonly caps?: DocumentCaps;
  /** Applied to text read from a file, before it reaches a result or an error. A file `office_patch` writes keeps the text of its source. */
  readonly redactor?: SecretRedactor;
  /** Most rows one `sheet_read` call returns. Default 2,000; the host value is the cap. */
  readonly maxSheetRows?: number;
  readonly filesystem?: OfficeFilesystem;
  readonly artifacts?: OfficeArtifactStore;
}

function objectSchema(properties: JsonObject, required: readonly string[]): JsonObject {
  return { type: "object", properties, required: [...required], additionalProperties: false };
}

const UNTRUSTED = { trust: UNTRUSTED_EXTERNAL_TRUST } as const;

function errorResult(name: string, context: ToolExecutionContext, error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof WorkToolError || error instanceof DocumentsError || error instanceof SheetsError ? error.code : undefined;
  return {
    toolCallId: context.toolCallId,
    name,
    content: [{ type: "text", text: message }],
    error: code === undefined ? { message } : { message, code },
  };
}

/** An error of a tool that reads a file: a parser message can quote the file, such as a sheet name. */
function fileErrorResult(name: string, context: ToolExecutionContext, error: unknown, redactor: SecretRedactor | undefined): ToolResult {
  const result = errorResult(name, context, error);
  const message = redactor?.redact(result.error?.message ?? "") ?? result.error?.message ?? "";
  return { ...result, content: [{ type: "text", text: message }], error: { ...result.error, message }, metadata: UNTRUSTED };
}

function stringArg(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function documentModel(value: unknown): DocumentModel {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("model must be an object");
  const model = value as DocumentModel;
  const validateDocumentModel: typeof import("../documents/model-schema.js").validateDocumentModel =
    require("../documents/model-schema.js").validateDocumentModel;
  validateDocumentModel(model);
  return model;
}

function documentPatches(value: unknown): readonly DocumentPatch[] {
  if (!Array.isArray(value)) throw new TypeError("patches must be an array");
  return value as readonly DocumentPatch[];
}

function documentKind(value: unknown): "doc" | "sheet" | "deck" {
  if (value === "doc" || value === "sheet" || value === "deck") return value;
  throw new TypeError("kind must be doc, sheet, or deck");
}

function documentFormat(value: unknown): DocumentFormat {
  if (value === "docx" || value === "xlsx" || value === "pptx") return value;
  throw new TypeError("format must be docx, xlsx, or pptx");
}

function decodeBase64(value: string, maxBytes: number): Buffer {
  const maxEncodedBytes = Math.ceil(maxBytes / 3) * 4;
  if (Buffer.byteLength(value, "ascii") > maxEncodedBytes || value.length % 4 !== 0 || !BASE64.test(value)) {
    throw new TypeError(`bytesBase64 exceeds the ${maxBytes} byte limit or is invalid base64`);
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value || bytes.byteLength > maxBytes) {
    throw new TypeError(`bytesBase64 exceeds the ${maxBytes} byte limit or is invalid base64`);
  }
  return bytes;
}

async function inputBytes(
  args: JsonObject,
  options: OfficeToolsOptions,
  maxBytes: number,
  context: ToolExecutionContext,
): Promise<Uint8Array> {
  const bytesBase64 = stringArg(args, "bytesBase64");
  const path = stringArg(args, "path");
  if ((bytesBase64 === undefined) === (path === undefined)) throw new TypeError("provide exactly one of bytesBase64 or path");
  if (bytesBase64 !== undefined) return decodeBase64(bytesBase64, maxBytes);
  if (path === undefined) throw new TypeError("path is required");
  return pathBytes(path, options, maxBytes, context);
}

/** The bytes of a file under the filesystem root, bounded before they are read. */
async function pathBytes(path: string, options: OfficeToolsOptions, maxBytes: number, context: ToolExecutionContext): Promise<Uint8Array> {
  if (!options.filesystem) throw new TypeError("path requires a configured filesystem");
  const target = await resolveSandboxPath(options.filesystem, path);
  const bytes = await options.filesystem.readFile(target, { maxBytes, signal: context.signal });
  validateByteCap(bytes.byteLength, { ...resolveDocumentCaps(options.caps), maxBytes });
  return bytes;
}

const KINDS: Readonly<Record<string, readonly [DocumentKind, DocumentFormat]>> = {
  ".docx": ["doc", "docx"],
  ".xlsx": ["sheet", "xlsx"],
  ".pptx": ["deck", "pptx"],
};

/** A model given by value, or read from a file; only a file has a format and a fidelity report. */
interface ModelSource {
  readonly model: DocumentModel;
  readonly file?: { readonly format: DocumentFormat; readonly fidelity: ImportFidelityReport };
}

/** The document of a file, redacted with `options.redactor`. */
async function modelFromPath(path: string, options: OfficeToolsOptions, context: ToolExecutionContext): Promise<ModelSource> {
  const known = KINDS[extname(path).toLowerCase()];
  if (!known) throw new TypeError("path must name a .docx, .xlsx or .pptx file");
  const [kind, format] = known;
  const { importDocument } = await import("../documents/index.js");
  const bytes = await pathBytes(path, options, resolveDocumentCaps(options.caps).maxBytes, context);
  const { model, fidelity } = await importDocument(bytes, { kind, caps: options.caps, redactor: options.redactor });
  return { model, file: { format, fidelity } };
}

/** The document of a tool that takes exactly one of `path` or `model`. */
async function modelSource(args: JsonObject, options: OfficeToolsOptions, context: ToolExecutionContext): Promise<ModelSource> {
  if ((args.path === undefined) === (args.model === undefined)) throw new TypeError("provide exactly one of path or model");
  if (args.path === undefined) return { model: documentModel(args.model) };
  const path = stringArg(args, "path");
  if (path === undefined) throw new TypeError("path must be a non-empty string");
  return modelFromPath(path, options, context);
}

/** Whether a side of `office_diff` is `{ path }`; an object without a `path` key is always a model. */
function isPathSide(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && Object.hasOwn(value, "path");
}

/** One side of `office_diff`: a model, or `{ path }` with nothing beside it. */
async function diffSide(
  side: "from" | "to",
  value: unknown,
  options: OfficeToolsOptions,
  context: ToolExecutionContext,
): Promise<DocumentModel> {
  if (!isPathSide(value)) return documentModel(value);
  const path = stringArg(value, "path");
  if (path === undefined || Object.keys(value).length !== 1) {
    throw new TypeError(`${side} must be a document model, or { path } alone`);
  }
  return (await modelFromPath(path, options, context)).model;
}

function outputRequested(args: JsonObject): boolean {
  return stringArg(args, "outputPath") !== undefined || args.artifact === true;
}

function outputFormat(args: JsonObject): DocumentFormat | undefined {
  const value = args.format;
  return value === undefined ? undefined : documentFormat(value);
}

function mime(format: DocumentFormat): string {
  return format === "docx"
    ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    : format === "xlsx"
      ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      : "application/vnd.openxmlformats-officedocument.presentationml.presentation";
}

async function writeOutput(
  bytes: Uint8Array,
  contentHash: string,
  format: DocumentFormat,
  args: JsonObject,
  options: OfficeToolsOptions,
  context: ToolExecutionContext,
): Promise<{ readonly path?: string; readonly artifact?: ArtifactBodyRef }> {
  const outputPath = stringArg(args, "outputPath");
  const artifact = args.artifact === true;
  if (outputPath !== undefined && artifact) throw new TypeError("provide only one of outputPath or artifact");
  if (outputPath !== undefined) {
    if (!options.filesystem) throw new TypeError("outputPath requires a configured filesystem");
    const target = await resolveSandboxPath(options.filesystem, outputPath);
    await options.filesystem.writeFile(target, bytes, { maxBytes: resolveDocumentCaps(options.caps).maxBytes, signal: context.signal });
    return { path: target };
  }
  if (artifact) {
    if (!options.artifacts) throw new TypeError("artifact requires a configured artifact store");
    const ref = options.artifacts.createRef({ context, format, mime: mime(format), byteLength: bytes.byteLength, contentHash });
    await options.artifacts.bodies.put(ref, bytes, { signal: context.signal });
    return { artifact: ref };
  }
  return {};
}

function generatedValue(
  format: DocumentFormat,
  contentHash: string,
  byteLength: number,
  target: { readonly path?: string; readonly artifact?: ArtifactBodyRef },
) {
  return { format, contentHash, byteLength, ...target };
}

const MODEL = { type: "object", description: "Validated Prism document model" } as JsonObject;
const SOURCE_PATH = { type: "string", description: "Sandbox-relative path of a .docx, .xlsx or .pptx file" } as JsonObject;
const DIFF_SIDE = {
  type: "object",
  description: "Validated Prism document model, or { path } of a .docx, .xlsx or .pptx file",
} as JsonObject;
const PATCHES = { type: "array", items: { type: "object" }, description: "Prism document patch operations" } as JsonObject;
const INPUT = {
  kind: { type: "string", enum: ["doc", "sheet", "deck"] },
  bytesBase64: { type: "string", description: "Bounded OOXML bytes as canonical base64" },
  path: { type: "string", description: "Sandbox-relative OOXML path" },
} as JsonObject;
const OUTPUT = {
  outputPath: { type: "string", description: "Sandbox-relative output path" },
  artifact: { type: "boolean", description: "Store bytes through the configured host artifact body store" },
} as JsonObject;

/** Thin, bounded tool facade over the Prism document primitives. */
export function createOfficeTools(options: OfficeToolsOptions = {}): readonly ToolDefinition[] {
  const caps = resolveDocumentCaps(options.caps);
  const maxSheetRows = options.maxSheetRows ?? DEFAULT_MAX_SHEET_ROWS;
  if (!Number.isSafeInteger(maxSheetRows) || maxSheetRows < 1) throw new TypeError("maxSheetRows must be a positive integer");
  if (options.filesystem && !isAbsolute(options.filesystem.root)) throw new TypeError("filesystem.root must be absolute");

  const observe = NO_EFFECT;
  const mutation = (args: JsonObject) => (outputRequested(args) ? EXTERNAL_MUTATION : NO_EFFECT);

  return [
    {
      name: "office_parse",
      kind: "read",
      effect: observe,
      effects: READ_EFFECTS,
      description: "Parse bounded OOXML bytes into a Prism document model. Parsed content is untrusted.",
      parameters: objectSchema(INPUT, ["kind"]),
      async execute(args, context) {
        try {
          const { parseDocument } = await import("../documents/index.js");
          const model = await parseDocument(await inputBytes(args, options, caps.maxBytes, context), {
            kind: documentKind(args.kind),
            caps: options.caps,
            redactor: options.redactor,
          });
          return { toolCallId: context.toolCallId, name: "office_parse", value: { model }, metadata: UNTRUSTED };
        } catch (error) {
          return fileErrorResult("office_parse", context, error, options.redactor);
        }
      },
    },
    {
      name: "office_import",
      kind: "read",
      effect: observe,
      effects: READ_EFFECTS,
      description: "Import bounded OOXML bytes with a fidelity report. Imported content is untrusted.",
      parameters: objectSchema(INPUT, ["kind"]),
      async execute(args, context) {
        try {
          const { importDocument } = await import("../documents/index.js");
          const imported = await importDocument(await inputBytes(args, options, caps.maxBytes, context), {
            kind: documentKind(args.kind),
            caps: options.caps,
            redactor: options.redactor,
          });
          return { toolCallId: context.toolCallId, name: "office_import", value: imported, metadata: UNTRUSTED };
        } catch (error) {
          return fileErrorResult("office_import", context, error, options.redactor);
        }
      },
    },
    {
      name: "office_generate",
      kind: "edit",
      effect: mutation,
      effects: WRITE_EFFECTS,
      description: "Generate OOXML from a validated model. Returns only hash/size; optionally writes sandbox or artifact bytes.",
      parameters: objectSchema({ format: { type: "string", enum: ["docx", "xlsx", "pptx"] }, model: MODEL, ...OUTPUT }, [
        "format",
        "model",
      ]),
      async execute(args, context) {
        try {
          const { generateDocument } = await import("../documents/index.js");
          const format = documentFormat(args.format);
          const generated = await generateDocument(documentModel(args.model), { format, caps: options.caps });
          const target = await writeOutput(generated.bytes, generated.contentHash, format, args, options, context);
          return {
            toolCallId: context.toolCallId,
            name: "office_generate",
            value: generatedValue(format, generated.contentHash, generated.bytes.byteLength, target),
          };
        } catch (error) {
          return errorResult("office_generate", context, error);
        }
      },
    },
    {
      name: "office_patch",
      kind: "edit",
      effect: mutation,
      effects: WRITE_EFFECTS,
      description:
        "Apply validated document patches to a file (path) or a model; give exactly one. Without an output it returns the patched model. With outputPath or artifact it writes the file; a path source then returns the hash and size without the model. fidelity lists what the file holds that a written copy loses.",
      parameters: objectSchema(
        { path: SOURCE_PATH, model: MODEL, patches: PATCHES, format: { type: "string", enum: ["docx", "xlsx", "pptx"] }, ...OUTPUT },
        ["patches"],
      ),
      async execute(args, context) {
        try {
          const { patchDocument, generateDocument } = await import("../documents/index.js");
          // A written file keeps its source's text, and the model is then not returned; the redactor covers what is.
          const written = outputRequested(args);
          const source = await modelSource(args, written ? { ...options, redactor: undefined } : options, context);
          const { file } = source;
          const model = patchDocument(source.model, documentPatches(args.patches));
          const fidelity = file ? { fidelity: file.fidelity } : {};
          const metadata = file ? { metadata: UNTRUSTED } : {};
          const format = outputFormat(args) ?? file?.format;
          if (!written) {
            return { toolCallId: context.toolCallId, name: "office_patch", value: { model, ...fidelity }, ...metadata };
          }
          if (!format) throw new TypeError("format is required when writing patched bytes");
          const generated = await generateDocument(model, { format, caps: options.caps });
          const target = await writeOutput(generated.bytes, generated.contentHash, format, args, options, context);
          return {
            toolCallId: context.toolCallId,
            name: "office_patch",
            value: {
              // A path source exists to keep the document out of the conversation, so it is not returned either.
              ...(file ? {} : { model }),
              ...generatedValue(format, generated.contentHash, generated.bytes.byteLength, target),
              ...fidelity,
            },
            ...metadata,
          };
        } catch (error) {
          return args.path === undefined
            ? errorResult("office_patch", context, error)
            : fileErrorResult("office_patch", context, error, options.redactor);
        }
      },
    },
    {
      name: "office_diff",
      kind: "read",
      effect: observe,
      effects: READ_EFFECTS,
      description:
        "Return a bounded structural diff between two documents. from and to are each a Prism document model, or { path } of a file. Parts of a file the model cannot hold are not compared.",
      parameters: objectSchema({ from: DIFF_SIDE, to: DIFF_SIDE }, ["from", "to"]),
      async execute(args, context) {
        const fromFile = isPathSide(args.from) || isPathSide(args.to);
        try {
          const { diffDocument } = await import("../documents/index.js");
          const from = await diffSide("from", args.from, options, context);
          const to = await diffSide("to", args.to, options, context);
          return {
            toolCallId: context.toolCallId,
            name: "office_diff",
            value: diffDocument(from, to),
            ...(fromFile ? { metadata: UNTRUSTED } : {}),
          };
        } catch (error) {
          return fromFile ? fileErrorResult("office_diff", context, error, options.redactor) : errorResult("office_diff", context, error);
        }
      },
    },
    {
      name: "office_preview",
      kind: "read",
      effect: observe,
      effects: READ_EFFECTS,
      description: "Render a bounded, inert HTML preview of a file (path) or a validated Prism document model; give exactly one.",
      parameters: objectSchema({ path: SOURCE_PATH, model: MODEL }, []),
      async execute(args, context) {
        try {
          const { renderPreviewHtml } = await import("../documents/index.js");
          const { model, file } = await modelSource(args, options, context);
          return {
            toolCallId: context.toolCallId,
            name: "office_preview",
            value: { html: renderPreviewHtml(model) },
            ...(file ? { metadata: UNTRUSTED } : {}),
          };
        } catch (error) {
          return args.path === undefined
            ? errorResult("office_preview", context, error)
            : fileErrorResult("office_preview", context, error, options.redactor);
        }
      },
    },
    {
      name: "sheet_read",
      kind: "read",
      effect: observe,
      effects: READ_EFFECTS,
      description:
        "Read rows of an .xlsx, .csv or .tsv file as typed cells with inferred columns, one page at a time. A header row is in columns, not in rows or totalRows. When nextOffset is present, pass it as offset for the next page. Cell content is untrusted.",
      parameters: objectSchema(
        {
          path: { type: "string", description: "Sandbox-relative path of the file" },
          sheet: { type: "string", description: "Sheet name; default the first sheet. A CSV or TSV file has one sheet" },
          range: {
            type: "string",
            description:
              'A1 notation, "A1:F200" or whole columns "A:F", by the row numbers of the sheet. In a CSV file a row is a record: blank lines count, a line break inside quotes does not',
          },
          offset: { type: "integer", minimum: 0, description: "Data rows to skip, counted inside range; default 0" },
          limit: {
            type: "integer",
            minimum: 1,
            description: `Rows to return; default ${Math.min(DEFAULT_SHEET_ROWS, maxSheetRows)}, at most ${maxSheetRows}. A page of wide rows can be shorter`,
          },
        },
        ["path"],
      ),
      async execute(args, context) {
        try {
          const path = stringArg(args, "path");
          if (path === undefined) throw new TypeError("path must be a non-empty string");
          const format = sheetFormat(path);
          const bytes = await pathBytes(path, options, caps.maxBytes, context);
          const value = await readSheetPage(bytes, format, args, { caps: options.caps, maxRows: maxSheetRows, redactor: options.redactor });
          return { toolCallId: context.toolCallId, name: "sheet_read", value, metadata: UNTRUSTED };
        } catch (error) {
          return fileErrorResult("sheet_read", context, error, options.redactor);
        }
      },
    },
  ];
}

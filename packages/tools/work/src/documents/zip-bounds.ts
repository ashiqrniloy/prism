import { inflateRawSync } from "node:zlib";
import type { ResolvedDocumentCaps } from "./caps.js";
import { DocumentsCapError, DocumentsParseError } from "./errors.js";
import { HARD_ZIP_ENTRIES, readCentralDirectory, type ZipCentralEntry } from "./fidelity.js";
import type { DocumentKind } from "./types.js";

/** Parts at or under this declared size are exempt from the compression-ratio check. */
const RATIO_EXEMPT_BYTES = 1024 * 1024;
const LOCAL_FILE_HEADER = 0x04034b50;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;

const WORKSHEET_PART = /^xl\/worksheets\/[^/]+\.xml$/;
const SLIDE_PART = /^ppt\/slides\/[^/]+\.xml$/;

/** The XML parts the parser reads for a kind: these are inflated and counted before the library parse. */
function isReadPart(kind: DocumentKind, name: string): boolean {
  switch (kind) {
    case "doc":
      return name === "word/document.xml";
    case "sheet":
      return name === "xl/sharedStrings.xml" || WORKSHEET_PART.test(name);
    case "deck":
      return SLIDE_PART.test(name);
    default:
      return false;
  }
}

function u16(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function u32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0;
}

function isXmlSpace(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

/**
 * Counts start tags `<tag` followed by whitespace, `>` or `/>` in one linear
 * pass. `tag` is ASCII (for example `c` or `w:p`).
 */
export function countStartTags(xml: Uint8Array, tag: string): number {
  const needle = new Uint8Array(tag.length + 1);
  needle[0] = 0x3c; // <
  for (let i = 0; i < tag.length; i += 1) needle[i + 1] = tag.charCodeAt(i);
  const buffer = Buffer.from(xml.buffer, xml.byteOffset, xml.byteLength);
  let count = 0;
  let from = 0;
  for (;;) {
    const at = buffer.indexOf(needle, from);
    if (at < 0) return count;
    const next = buffer[at + needle.length];
    if (next === 0x3e || next === 0x2f || isXmlSpace(next)) count += 1;
    from = at + needle.length;
  }
}

/** Inflates one part under its declared size; refuses a part that inflates past it. */
function inflatePart(bytes: Uint8Array, entry: ZipCentralEntry): Uint8Array {
  const local = entry.localHeaderOffset;
  if (local + 30 > bytes.length || u32(bytes, local) !== LOCAL_FILE_HEADER) {
    throw new DocumentsParseError(`invalid document package: part ${entry.name} has no local file header`);
  }
  const dataStart = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28);
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) {
    throw new DocumentsParseError(`invalid document package: part ${entry.name} runs past the end of the archive`);
  }
  const raw = bytes.subarray(dataStart, dataEnd);
  if (entry.method === METHOD_STORED) {
    if (raw.length !== entry.uncompressedSize) {
      throw new DocumentsCapError(`document part ${entry.name} stores ${raw.length} bytes but declares ${entry.uncompressedSize}`);
    }
    return raw;
  }
  if (entry.method !== METHOD_DEFLATE) {
    throw new DocumentsParseError(`invalid document package: part ${entry.name} uses unsupported compression method ${entry.method}`);
  }
  try {
    // maxOutputLength must be at least 1; a 0-byte part that inflates to 1 byte is caught below.
    const out = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    if (out.length !== entry.uncompressedSize) throw new RangeError("size mismatch");
    return out;
  } catch (err) {
    if (err instanceof RangeError || (err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      throw new DocumentsCapError(`document part ${entry.name} does not inflate to its declared ${entry.uncompressedSize} bytes`);
    }
    throw new DocumentsParseError(`invalid document package: part ${entry.name} does not inflate`);
  }
}

/**
 * Bounds an OOXML package before any library parse (plan 251 Task 5).
 *
 * 1. Central directory, no inflate: refuses ZIP64, more than {@link HARD_ZIP_ENTRIES}
 *    entries, a declared uncompressed total over `maxUncompressedBytes`, and a part over
 *    1 MiB whose declared uncompressed/compressed ratio exceeds `maxCompressionRatio`.
 * 2. Verify pass: inflates each XML part the parser reads under its declared size (so a
 *    lying size is caught) and counts worksheet cells (`maxCells`), document paragraphs
 *    (`maxBlocks + maxCells`: table-cell paragraphs are not blocks) and slides (`maxSlides`).
 *    Each inflated buffer is dropped before the next part, so the transient cost is one part.
 *
 * Throws {@link DocumentsCapError} naming the limit and the part.
 */
export function assertOoxmlBounds(bytes: Uint8Array, kind: DocumentKind, caps: ResolvedDocumentCaps): void {
  const directory = readCentralDirectory(bytes);
  if (directory.zip64) {
    throw new DocumentsCapError("document package uses ZIP64, which document parsing does not accept");
  }
  if (directory.declaredEntries > HARD_ZIP_ENTRIES) {
    throw new DocumentsCapError(`document package has ${directory.declaredEntries} entries, exceeding the ${HARD_ZIP_ENTRIES}-entry limit`);
  }

  let declaredTotal = 0;
  for (const entry of directory.entries) {
    if (entry.uncompressedSize > caps.maxUncompressedBytes) {
      throw new DocumentsCapError(
        `document part ${entry.name} declares ${entry.uncompressedSize} bytes, exceeding maxUncompressedBytes (${caps.maxUncompressedBytes})`,
      );
    }
    declaredTotal += entry.uncompressedSize;
    if (declaredTotal > caps.maxUncompressedBytes) {
      throw new DocumentsCapError(
        `document parts declare more than ${caps.maxUncompressedBytes} bytes in total (at ${entry.name}), exceeding maxUncompressedBytes`,
      );
    }
    if (entry.uncompressedSize > RATIO_EXEMPT_BYTES && entry.uncompressedSize > entry.compressedSize * caps.maxCompressionRatio) {
      const ratio = entry.compressedSize === 0 ? "unbounded" : String(Math.floor(entry.uncompressedSize / entry.compressedSize));
      throw new DocumentsCapError(
        `document part ${entry.name} has compression ratio ${ratio}, exceeding maxCompressionRatio (${caps.maxCompressionRatio})`,
      );
    }
  }

  const paragraphLimit = caps.maxBlocks + caps.maxCells;
  let inflatedTotal = 0;
  let cells = 0;
  let paragraphs = 0;
  let slides = 0;
  for (const entry of directory.entries) {
    if (!isReadPart(kind, entry.name)) continue;
    if (kind === "deck") {
      slides += 1;
      if (slides > caps.maxSlides) {
        throw new DocumentsCapError(
          `presentation slide part ${entry.name} is past slide ${caps.maxSlides}, exceeding maxSlides cap (${caps.maxSlides})`,
        );
      }
    }
    const xml = inflatePart(bytes, entry);
    inflatedTotal += xml.length;
    if (inflatedTotal > caps.maxUncompressedBytes) {
      throw new DocumentsCapError(
        `document parts inflate past ${caps.maxUncompressedBytes} bytes at ${entry.name}, exceeding maxUncompressedBytes`,
      );
    }
    if (kind === "sheet" && entry.name !== "xl/sharedStrings.xml") {
      cells += countStartTags(xml, "c");
      if (cells > caps.maxCells) {
        throw new DocumentsCapError(
          `worksheet ${entry.name} takes the workbook past ${caps.maxCells} cells, exceeding maxCells cap (${caps.maxCells})`,
        );
      }
    } else if (kind === "doc") {
      paragraphs = countStartTags(xml, "w:p");
      if (paragraphs > paragraphLimit) {
        throw new DocumentsCapError(
          `document part ${entry.name} has ${paragraphs} paragraphs, more than maxBlocks + maxCells (${paragraphLimit})`,
        );
      }
    }
  }
}

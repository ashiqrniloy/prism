import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { constants, crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { createDocxParser } from "../../document-reader/index.js";
import { resolveDocumentCaps } from "../caps.js";
import { readCentralDirectory } from "../fidelity.js";
import {
  type DeckModel,
  type DocModel,
  DocumentsCapError,
  generateDocument,
  importDocument,
  parseDocument,
  type SheetModel,
} from "../index.js";
import { assertOoxmlBounds, countStartTags } from "../zip-bounds.js";

const FIXTURES = fileURLToPath(new URL("../../../fixtures", import.meta.url));
const READER_FIXTURES = fileURLToPath(new URL("../../document-reader/__tests__/fixtures", import.meta.url));
const MiB = 1024 * 1024;
const enc = new TextEncoder();

interface ZipFile {
  readonly name: string;
  /** Deflated here when `raw` is absent. */
  readonly data?: Uint8Array;
  /** Pre-deflated bytes with their real size and CRC. */
  readonly raw?: { readonly bytes: Uint8Array; readonly size: number; readonly crc: number };
  /** Overrides the central directory's uncompressed size (a lying archive). */
  readonly declare?: number;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function zipDeflate(files: readonly ZipFile[], eocdEntries?: number): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = enc.encode(file.name);
    const data = file.data ?? new Uint8Array(0);
    const raw = file.raw ?? { bytes: deflateRawSync(data, { level: 9 }), size: data.length, crc: crc32(data) };
    const size = file.declare ?? raw.size;
    const local = new Uint8Array(30 + name.length + raw.bytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(14, raw.crc, true);
    lv.setUint32(18, raw.bytes.length, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    local.set(raw.bytes, 30 + name.length);
    locals.push(local);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(16, raw.crc, true);
    cv.setUint32(20, raw.bytes.length, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);
    offset += local.length;
  }
  const cd = concat(centrals);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, eocdEntries ?? files.length, true);
  ev.setUint16(10, eocdEntries ?? files.length, true);
  ev.setUint32(12, cd.length, true);
  ev.setUint32(16, offset, true);
  return concat([...locals, cd, eocd]);
}

/** Every part of an archive, inflated (fixtures only). */
function unzip(bytes: Uint8Array): Map<string, Uint8Array> {
  const parts = new Map<string, Uint8Array>();
  for (const entry of readCentralDirectory(bytes).entries) {
    const local = entry.localHeaderOffset;
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const raw = bytes.subarray(start, start + entry.compressedSize);
    parts.set(entry.name, entry.method === 0 ? raw : inflateRawSync(raw));
  }
  return parts;
}

/**
 * `prefix`, then `megabytes` MiB of spaces, then `suffix`, deflated as one raw stream without ever
 * holding the spaces: each 1 MiB segment is sync-flushed (no back-reference crosses it).
 */
function deflatedPadding(prefix: string, megabytes: number, suffix: string): ZipFile["raw"] {
  const flush = { level: 9, finishFlush: constants.Z_SYNC_FLUSH };
  const spaces = Buffer.alloc(MiB, 0x20);
  const segment = deflateRawSync(spaces, flush);
  const head = enc.encode(prefix);
  const tail = enc.encode(suffix);
  let crc = crc32(head);
  for (let i = 0; i < megabytes; i += 1) crc = crc32(spaces, crc);
  crc = crc32(tail, crc);
  const segments: Uint8Array[] = [deflateRawSync(head, flush)];
  for (let i = 0; i < megabytes; i += 1) segments.push(segment);
  segments.push(deflateRawSync(tail, { level: 9 }));
  return { bytes: concat(segments), size: head.length + megabytes * MiB + tail.length, crc };
}

function replacePart(source: Uint8Array, name: string, replacement: Omit<ZipFile, "name">): Uint8Array {
  const files: ZipFile[] = [];
  for (const [part, data] of unzip(source)) files.push(part === name ? { name, ...replacement } : { name: part, data });
  return zipDeflate(files);
}

function capError(pattern: RegExp) {
  return (err: unknown) => {
    assert.ok(err instanceof DocumentsCapError, `expected DocumentsCapError, got ${String(err)}`);
    assert.equal(err.code, "ERR_PRISM_DOCUMENTS_CAP");
    assert.match(err.message, pattern);
    return true;
  };
}

const minimalXlsx = new Uint8Array(readFileSync(join(FIXTURES, "xlsx/minimal.xlsx")));

function sheetBomb(): Uint8Array {
  const sheet = new TextDecoder().decode(unzip(minimalXlsx).get("xl/worksheets/sheet1.xml"));
  const at = sheet.indexOf("<sheetData");
  assert.ok(at > 0);
  const raw = deflatedPadding(`${sheet.slice(0, at)}<!--`, 256, `-->${sheet.slice(at)}`);
  return replacePart(minimalXlsx, "xl/worksheets/sheet1.xml", { raw });
}

function cellBomb(rows = 3_000, columns = 1_000): Uint8Array {
  const row = "<c><v>1</v></c>".repeat(columns);
  const sheetData = Array.from({ length: rows }, (_, i) => `<row r="${i + 1}">${row}</row>`).join("");
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetData}</sheetData></worksheet>`;
  return replacePart(minimalXlsx, "xl/worksheets/sheet1.xml", { data: enc.encode(xml) });
}

describe("OOXML bounds before inflate (plan 251 Task 5)", () => {
  it("zip_bomb_sheet_is_refused_before_inflate", async () => {
    const bomb = sheetBomb();
    assert.ok(bomb.length < 400 * 1024, `bomb is ${bomb.length} bytes`);
    (globalThis as { Bun?: { gc(force: boolean): void } }).Bun?.gc(true);
    const rss = process.memoryUsage().rss;
    const started = performance.now();
    await assert.rejects(
      parseDocument(bomb, { kind: "sheet" }),
      capError(/document part xl\/worksheets\/sheet1\.xml declares 2684\d{5} bytes, exceeding maxUncompressedBytes \(67108864\)/),
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 100, `refused in ${elapsed.toFixed(1)} ms`);
    assert.ok(process.memoryUsage().rss - rss < 10 * MiB, "RSS grew by 10 MiB or more");
  });

  it("cell_bomb_is_refused_before_the_library_parse", async () => {
    const bomb = cellBomb();
    assert.ok(bomb.length < 200 * 1024, `bomb is ${bomb.length} bytes`);
    // The probe file is caught first by its ratio (48 MB from ~100 KB) ...
    let started = performance.now();
    await assert.rejects(parseDocument(bomb, { kind: "sheet" }), capError(/exceeding maxCompressionRatio \(200\)/));
    assert.ok(performance.now() - started < 100);
    // ... and with the ratio check out of the way, by the cell count before the library parse.
    started = performance.now();
    await assert.rejects(
      parseDocument(bomb, { kind: "sheet", caps: { maxCompressionRatio: 1_000_000 } }),
      capError(/worksheet xl\/worksheets\/sheet1\.xml takes the workbook past 500000 cells, exceeding maxCells cap \(500000\)/),
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 500, `refused in ${elapsed.toFixed(1)} ms`);
  });

  it("lying_declared_size_is_caught_by_the_verify_pass", async () => {
    const bytes = replacePart(minimalXlsx, "xl/worksheets/sheet1.xml", {
      data: enc.encode(`<worksheet><!--${" ".repeat(2 * MiB)}--><sheetData/></worksheet>`),
      declare: 1024,
    });
    await assert.rejects(
      parseDocument(bytes, { kind: "sheet" }),
      capError(/document part xl\/worksheets\/sheet1\.xml does not inflate to its declared 1024 bytes/),
    );
  });

  it("zip64_is_refused", async () => {
    const parts = [...unzip(minimalXlsx)].map(([name, data]) => ({ name, data }));
    await assert.rejects(parseDocument(zipDeflate(parts, 0xffff), { kind: "sheet" }), capError(/ZIP64/));
    const entryMarker = zipDeflate([...parts.slice(0, -1), { ...parts.at(-1)!, declare: 0xffffffff }]);
    await assert.rejects(parseDocument(entryMarker, { kind: "sheet" }), capError(/ZIP64/));
  });

  it("high_ratio_entry_is_refused", async () => {
    const bytes = replacePart(minimalXlsx, "xl/styles.xml", { data: new Uint8Array(2 * MiB).fill(0x20) });
    await assert.rejects(
      parseDocument(bytes, { kind: "sheet" }),
      capError(/document part xl\/styles\.xml has compression ratio \d+, exceeding maxCompressionRatio \(200\)/),
    );
  });

  it("too_many_entries_are_refused", async () => {
    const files = [...unzip(minimalXlsx)].map(([name, data]) => ({ name, data }));
    for (let i = 0; i < 8_200; i += 1) files.push({ name: `x/${i}.bin`, data: new Uint8Array(0) });
    await assert.rejects(parseDocument(zipDeflate(files), { kind: "sheet" }), capError(/8\d{3} entries, exceeding the 8192-entry limit/));
  });

  it("uncompressed_total_and_caps_are_host_set", async () => {
    await assert.rejects(
      parseDocument(minimalXlsx, { kind: "sheet", caps: { maxUncompressedBytes: 512 } }),
      capError(/exceeding maxUncompressedBytes/),
    );
    assert.throws(() => resolveDocumentCaps({ maxCompressionRatio: 0 }), /maxCompressionRatio must be a positive integer/);
    assert.throws(() => resolveDocumentCaps({ maxUncompressedBytes: 1.5 }), /maxUncompressedBytes must be a positive integer/);
  });

  it("docx_reader_path_is_bounded", async () => {
    const doc: DocModel = { kind: "doc", modelVersion: 1, blocks: [{ type: "paragraph", text: "Hello." }] };
    const { bytes: docx } = await generateDocument(doc, { format: "docx" });
    const xml = new TextDecoder().decode(unzip(docx).get("word/document.xml"));
    const at = xml.indexOf("<w:body");
    const raw = deflatedPadding(`${xml.slice(0, at)}<!--`, 80, `-->${xml.slice(at)}`);
    const bomb = replacePart(docx, "word/document.xml", { raw });
    const parser = await createDocxParser();
    const started = performance.now();
    await assert.rejects(
      parser.extract(bomb, { maxPages: 10, maxTextBytes: 1024 }),
      capError(/document part word\/document\.xml declares \d+ bytes, exceeding maxUncompressedBytes/),
    );
    assert.ok(performance.now() - started < 100);
    // Paragraph count: maxBlocks + maxCells paragraphs before mammoth.
    // Distinct rsid values keep the part under the ratio cap, so the count is what refuses it.
    const paragraphs = Array.from({ length: 520_000 }, (_, i) => `<w:p w:rsidR="${((i * 2654435761) >>> 0).toString(16)}"/>`).join("");
    const many = `${xml.slice(0, at)}<w:body>${paragraphs}</w:body></w:document>`;
    const paragraphBomb = replacePart(docx, "word/document.xml", { data: enc.encode(many) });
    await assert.rejects(
      parser.extract(paragraphBomb, { maxPages: 10, maxTextBytes: 1024 }),
      (err: unknown) => err instanceof DocumentsCapError && /more than maxBlocks \+ maxCells \(510000\)/.test(err.message),
    );
  });

  it("start_tag_count_matches_only_the_element", () => {
    const xml = enc.encode('<cols><col min="1"/></cols><c r="A1"><v>1</v></c><c>\n</c><c/><c\tr="B2"/><cx/>');
    assert.equal(countStartTags(xml, "c"), 4);
    assert.equal(countStartTags(enc.encode("<w:p><w:pPr/></w:p><w:p w:rsid='1'/><w:proofErr/>"), "w:p"), 2);
  });

  it("golden_fixtures_still_parse", async () => {
    const caps = resolveDocumentCaps();
    for (const name of readdirSync(join(FIXTURES, "xlsx"))) {
      const bytes = new Uint8Array(readFileSync(join(FIXTURES, "xlsx", name)));
      assertOoxmlBounds(bytes, "sheet", caps);
      const { model } = await importDocument(bytes, { kind: "sheet" });
      assert.equal(model.kind, "sheet");
    }
    for (const name of readdirSync(READER_FIXTURES).filter((file) => file.endsWith(".docx"))) {
      assertOoxmlBounds(new Uint8Array(readFileSync(join(READER_FIXTURES, name))), "doc", caps);
    }
    const sheet: SheetModel = { kind: "sheet", modelVersion: 1, sheets: [{ name: "S", cells: [["a", 1]] }] };
    const deck: DeckModel = { kind: "deck", modelVersion: 1, slides: [{ layout: "title", title: "T" }] };
    const doc: DocModel = { kind: "doc", modelVersion: 1, blocks: [{ type: "paragraph", text: "P" }] };
    for (const model of [sheet, deck, doc]) {
      const format = model.kind === "sheet" ? "xlsx" : model.kind === "deck" ? "pptx" : "docx";
      const { bytes } = await generateDocument(model, { format });
      assert.equal((await parseDocument(bytes, { kind: model.kind })).kind, model.kind);
    }
  });
});

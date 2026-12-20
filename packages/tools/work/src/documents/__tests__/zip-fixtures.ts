import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { constants, crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { readCentralDirectory } from "../fidelity.js";

/** Hand-built OOXML packages for bounds tests (plan 251 Task 5; shared with the sheets reader, plan 265 Task 16). */
export const FIXTURES = fileURLToPath(new URL("../../../fixtures", import.meta.url));
export const MiB = 1024 * 1024;
const enc = new TextEncoder();

export interface ZipFile {
  readonly name: string;
  /** Deflated here when `raw` is absent. */
  readonly data?: Uint8Array;
  /** Pre-deflated bytes with their real size and CRC. */
  readonly raw?: { readonly bytes: Uint8Array; readonly size: number; readonly crc: number };
  /** Overrides the central directory's uncompressed size (a lying archive). */
  readonly declare?: number;
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function zipDeflate(files: readonly ZipFile[], eocdEntries?: number): Uint8Array {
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
export function unzip(bytes: Uint8Array): Map<string, Uint8Array> {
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
export function deflatedPadding(prefix: string, megabytes: number, suffix: string): ZipFile["raw"] {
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

export function replacePart(source: Uint8Array, name: string, replacement: Omit<ZipFile, "name">): Uint8Array {
  const files: ZipFile[] = [];
  for (const [part, data] of unzip(source)) files.push(part === name ? { name, ...replacement } : { name: part, data });
  return zipDeflate(files);
}

export const minimalXlsx = new Uint8Array(readFileSync(join(FIXTURES, "xlsx/minimal.xlsx")));

export function sheetBomb(): Uint8Array {
  const sheet = new TextDecoder().decode(unzip(minimalXlsx).get("xl/worksheets/sheet1.xml"));
  const at = sheet.indexOf("<sheetData");
  assert.ok(at > 0);
  const raw = deflatedPadding(`${sheet.slice(0, at)}<!--`, 256, `-->${sheet.slice(at)}`);
  return replacePart(minimalXlsx, "xl/worksheets/sheet1.xml", { raw });
}

export function cellBomb(rows = 3_000, columns = 1_000): Uint8Array {
  const row = "<c><v>1</v></c>".repeat(columns);
  const sheetData = Array.from({ length: rows }, (_, i) => `<row r="${i + 1}">${row}</row>`).join("");
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetData}</sheetData></worksheet>`;
  return replacePart(minimalXlsx, "xl/worksheets/sheet1.xml", { data: enc.encode(xml) });
}

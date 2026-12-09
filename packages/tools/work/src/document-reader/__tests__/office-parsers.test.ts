import { test } from "bun:test";
import assert from "node:assert/strict";
import { type DeckModel, generateDocument, type SheetModel } from "../../documents/index.js";
import { createDocumentReader } from "../index.js";

const sheet: SheetModel = {
  kind: "sheet",
  modelVersion: 1,
  sheets: [
    {
      name: "Revenue",
      cells: [
        ["Region", "Amount"],
        ["North", { type: "decimal", value: "1500000.00" }],
      ],
    },
  ],
};

const deck: DeckModel = {
  kind: "deck",
  modelVersion: 1,
  slides: [{ layout: "title-and-content", title: "Q4 plan", bullets: ["Ship reader", "Keep bytes bounded"] }],
};

test("reader extracts bounded TSV and slide outlines from OOXML", async () => {
  const reader = await createDocumentReader();
  const [xlsx, pptx] = await Promise.all([generateDocument(sheet, { format: "xlsx" }), generateDocument(deck, { format: "pptx" })]);

  // Plain Uint8Array for the sheet (the worker/structured-clone shape), Buffer for the deck.
  const sheetResult = await reader.extract({ buffer: xlsx.bytes, path: "revenue.xlsx" });
  assert.equal(sheetResult?.format, "xlsx");
  if (!sheetResult) throw new Error("xlsx reader returned no result");
  assert.match(sheetResult.text, /Revenue\nRegion\tAmount\nNorth\t1500000/);

  const deckResult = await reader.extract({ buffer: Buffer.from(pptx.bytes), path: "plan.pptx" });
  assert.equal(deckResult?.format, "pptx");
  if (!deckResult) throw new Error("pptx reader returned no result");
  assert.match(deckResult.text, /Q4 plan\nShip reader\nKeep bytes bounded/);
});

test("reader refuses an OOXML ZIP bomb with the documents cap error, through the pool too (plan 251 Task 5)", async () => {
  const { DocumentsCapError } = await import("../../documents/index.js");
  const { bytes: xlsx } = await generateDocument(sheet, { format: "xlsx" });
  // Rewrite the worksheet's central-directory size to 128 MiB: refused before any inflate.
  const bytes = new Uint8Array(xlsx);
  const view = new DataView(bytes.buffer);
  let eocd = bytes.length - 22;
  while (view.getUint32(eocd, true) !== 0x06054b50) eocd -= 1;
  let off = view.getUint32(eocd + 16, true);
  for (let i = 0; i < view.getUint16(eocd + 10, true); i += 1) {
    const nameLength = view.getUint16(off + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(off + 46, off + 46 + nameLength));
    if (name.startsWith("xl/worksheets/")) view.setUint32(off + 24, 128 * 1024 * 1024, true);
    off += 46 + nameLength + view.getUint16(off + 30, true) + view.getUint16(off + 32, true);
  }
  const reader = await createDocumentReader();
  await assert.rejects(reader.extract({ buffer: bytes, path: "bomb.xlsx" }), (err: unknown) => {
    assert.ok(err instanceof DocumentsCapError, String(err));
    assert.match((err as Error).message, /exceeding maxUncompressedBytes/);
    return true;
  });
  // Padded past the pool threshold, the same file takes the worker hop and the error class survives it.
  const padded = new Uint8Array(bytes.length + 4 * 1024 * 1024);
  padded.set(bytes.subarray(0, eocd));
  padded.set(bytes.subarray(eocd), padded.length - (bytes.length - eocd));
  await assert.rejects(reader.extract({ buffer: padded, path: "bomb.xlsx" }), (err: unknown) => err instanceof DocumentsCapError);
});

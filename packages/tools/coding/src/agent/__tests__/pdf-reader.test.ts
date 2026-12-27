import { afterEach, describe, test } from "bun:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createAgent, definePackage, type ToolExecutionContext, type ToolResult } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsCoding from "../../index.js";
import { createPdfDocumentReader, hasPdfParsePeer, parsePdfInWorker } from "../document-readers/pdf.js";
import { createReadTool, type ReadOperations } from "../read.js";

/** Peer-backed tests are skipped, and counted as skipped, when `pdf-parse` is not installed. */
const PEER = await hasPdfParsePeer();

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pdf-reader-"));
  dirs.push(dir);
  return dir;
}

let counter = 0;
const ctx = (signal?: AbortSignal): ToolExecutionContext => ({ sessionId: "s", runId: "r", toolCallId: `tc-${counter++}`, signal });
const textOf = (result: ToolResult): string => {
  const block = result.content?.[0];
  return block?.type === "text" ? block.text : "";
};

/** A minimal PDF with its text on each page (pdf.js drops text off the page, so long text needs lines). `count` forges the declared page count. */
function pdf(pages: readonly string[], options: { encrypted?: boolean; count?: number } = {}): Buffer {
  const kids = pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${options.count ?? pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  for (const [index, line] of pages.entries()) {
    const stream = line.length === 0 ? "" : `BT /F1 1 Tf 10 190 Td ${line.replace(/[^\n]+/g, "($&) Tj 0 -12 Td")} ET`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }
  const hex = "ab".repeat(32);
  let trailer = `/Size ${objects.length + 1} /Root 1 0 R`;
  if (options.encrypted)
    trailer += ` /ID [<${hex}> <${hex}>] /Encrypt << /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${hex}> /U <${hex}> >>`;
  let body = "%PDF-1.4\n";
  const offsets: string[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(body.length).padStart(10, "0")} 00000 n \n`);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${body}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< ${trailer} >>\nstartxref\n${body.length}\n%%EOF\n`,
    "latin1",
  );
}

/** A one-page PDF of `mib` MiB of text operators in one compressed stream. */
function bomb(mib: number): Buffer {
  const stream = deflateSync(Buffer.alloc(mib * 1024 * 1024, "() Tj          \n")).toString("latin1");
  const [head, tail] = pdf([""]).toString("latin1").split("<< /Length 0 >>\nstream\n\nendstream") as [string, string];
  // The offsets after it are now wrong; pdf.js rebuilds them.
  return Buffer.from(`${head}<< /Filter /FlateDecode /Length ${stream.length} >>\nstream\n${stream}\nendstream${tail}`, "latin1");
}

async function readPdf(bytes: Buffer, name = "a.pdf"): Promise<ToolResult> {
  const cwd = await tmp();
  await writeFile(join(cwd, name), bytes);
  return createReadTool(cwd, { documentReader: createPdfDocumentReader() }).execute({ path: name }, ctx());
}

describe("the PDF document reader", () => {
  test.skipIf(!PEER)("pdf_read_returns_text_when_enabled", async () => {
    const result = await readPdf(pdf(["Hello page one", "Second page"]));
    assert.equal(result.error, undefined);
    assert.match(textOf(result), /Hello page one[\s\S]*Second page/);
    assert.doesNotMatch(textOf(result), /%PDF/);
    assert.deepEqual(result.metadata, { document: { format: "pdf", pages: 2, truncatedBy: null } });
  });

  test("pdf_read_without_peer_notes_and_falls_back: the probe is false and read without a reader returns the raw page", async () => {
    const asked: string[] = [];
    assert.equal(
      await hasPdfParsePeer((name) => {
        asked.push(name);
        throw new Error("Cannot find package");
      }),
      false,
    );
    assert.deepEqual(asked, ["pdf-parse"]);
    const cwd = await tmp();
    await writeFile(join(cwd, "a.pdf"), pdf(["Hello"]));
    const result = await createReadTool(cwd).execute({ path: "a.pdf" }, ctx());
    assert.equal(result.error, undefined);
    assert.match(textOf(result), /^1\t%PDF-1\.4/);
  });

  test("a file that is not a PDF by name and header falls through to the text page", async () => {
    const reader = createPdfDocumentReader();
    assert.equal(await reader.extract({ buffer: pdf(["x"]), path: "/w/notes.txt" }), null);
    assert.equal(await reader.extract({ buffer: Buffer.from("plain text"), path: "/w/a.pdf" }), null);
    assert.equal(reader.accepts("/w/A.PDF"), true);
    assert.equal(reader.accepts("/w/a.ts"), false);
    assert.equal(textOf(await readPdf(Buffer.from("plain text"))), "1\tplain text");
  });

  test.skipIf(!PEER)("a corrupt PDF is a tool error and the next PDF still reads", async () => {
    const corrupt = await readPdf(Buffer.from("%PDF-1.7\nnot a pdf at all"));
    assert.match(corrupt.error?.message ?? "", /^Could not read PDF: /);
    assert.match(textOf(await readPdf(pdf(["fine"]))), /fine/);
  });

  test.skipIf(!PEER)("an encrypted PDF is a tool error that says so", async () => {
    const result = await readPdf(pdf(["secret"], { encrypted: true }));
    assert.equal(result.error?.message, "Could not read PDF: it is encrypted with a password.");
  });

  test.skipIf(!PEER)("text stops at the read tool's byte limit, on a whole character, with a notice", async () => {
    // \344 is a two-byte character in UTF-8, so the cut can land inside one.
    const result = await readPdf(pdf(Array.from({ length: 12 }, (_, index) => `p${index}\n${`${"\\344".repeat(200)}\n`.repeat(15)}`)));
    assert.equal(result.error, undefined);
    const text = textOf(result);
    assert.ok(Buffer.byteLength(text, "utf8") <= 50 * 1024, `${Buffer.byteLength(text, "utf8")} bytes`);
    assert.ok(Buffer.byteLength(text, "utf8") > 49 * 1024);
    assert.doesNotMatch(text, /\uFFFD/);
    assert.match(text, /\[PDF text stopped in page 9 of 12 \(50\.0KB text limit\)\./);
    assert.deepEqual(result.metadata, { document: { format: "pdf", pages: 12, truncatedBy: "bytes" } });
  });

  test.skipIf(!PEER)("a PDF without text says so instead of returning nothing", async () => {
    assert.match(textOf(await readPdf(pdf([""]))), /^\[PDF has 1 page\(s\) and no extractable text/);
  });

  test("a file that is not named .pdf is never loaded for the reader", async () => {
    const cwd = await tmp();
    await writeFile(join(cwd, "a.txt"), "plain text, longer than the limit\n");
    const tool = createReadTool(cwd, { documentReader: createPdfDocumentReader({ maxInputBytes: 8 }) });
    assert.match(textOf(await tool.execute({ path: "a.txt" }, ctx())), /plain text, longer than the limit/);
  });

  test.skipIf(!PEER)("read.documents.pdf turns the reader on through the package, and off is the raw page", async () => {
    const root = await tmp();
    await writeFile(join(root, "a.pdf"), pdf(["Hello page one"]));
    for (const documents of [{ pdf: true }, { pdf: false }, { pdf: true, maxInputBytes: 8 }]) {
      const results: ToolResult[] = [];
      const probe = definePackage({
        name: "pdf-probe",
        version: "1.0.0",
        requires: { api: 4 },
        setup: (prism) => void prism.hooks.on("tool.completed", (event) => void results.push(event.result as ToolResult)),
      });
      const provider = mockProvider(
        [
          [providerToolCall(toolCallContent("c", "read", { path: "a.pdf" })), providerDone()],
          [providerTextDelta("ok"), providerDone()],
        ],
        { id: "mock" },
      );
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [provider, toolsCoding({ root, read: { documents } }), probe],
      });
      try {
        await (await agent.session({ id: "s", create: true })).run("go");
      } finally {
        await agent.dispose();
      }
      const text = textOf(results[0] as ToolResult);
      if (documents.maxInputBytes !== undefined) assert.match(text, /Document is .* exceeds 8B limit/);
      else assert.deepEqual([/Hello page one/.test(text), /%PDF/.test(text)], documents.pdf ? [true, false] : [true, true]);
    }
  });

  test("a PDF over maxInputBytes is refused", async () => {
    const cwd = await tmp();
    await writeFile(join(cwd, "a.pdf"), pdf(["Hello"]));
    const result = await createReadTool(cwd, { documentReader: createPdfDocumentReader({ maxInputBytes: 64 }) }).execute(
      { path: "a.pdf" },
      ctx(),
    );
    assert.match(result.error?.message ?? "", /exceeds 64B limit/);
  });

  test("an aborted signal stops extraction", async () => {
    const signal = AbortSignal.abort();
    await assert.rejects(createPdfDocumentReader().extract({ buffer: pdf(["x"]), path: "/w/a.pdf", signal }), /Operation aborted/);
  });

  test.skipIf(!PEER)("a small PDF that inflates to 100 MiB is stopped by an abort and by the deadline, off the main thread", async () => {
    const bytes = bomb(100);
    assert.ok(bytes.length < 1024 * 1024);
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 20);
    try {
      const controller = new AbortController();
      const started = performance.now();
      const aborted = createPdfDocumentReader().extract({ buffer: bytes, path: "/w/a.pdf", signal: controller.signal });
      setTimeout(() => controller.abort(), 2000);
      await assert.rejects(aborted, /^Error: Operation aborted$/);
      const elapsed = performance.now() - started;
      assert.ok(ticks > 5, `${ticks} timer ticks in ${elapsed} ms`);
      await assert.rejects(parsePdfInWorker(bytes, undefined, 2000), /^Error: Could not read PDF: it took longer than 2 s\.$/);
      assert.ok(bytes.length > 0, "the caller's buffer is not detached");
    } finally {
      clearInterval(ticking);
    }
    assert.match(textOf(await readPdf(pdf(["fine"]))), /fine/);
  });

  test.skipIf(!PEER)("a forged page count neither hangs nor hides the real pages", async () => {
    const result = await readPdf(pdf(["only page"], { count: 2_000_000_000 }));
    assert.match(result.error?.message ?? textOf(result), /only page|Could not read PDF/);
  });

  test.skipIf(!PEER)("the reader works over a custom operations backend, as a sandbox passes", async () => {
    const bytes = pdf(["From the container"]);
    const unused = () => Promise.reject(new Error("readText must not run for a PDF"));
    const operations: ReadOperations = {
      access: async () => {},
      statFile: async () => ({ size: bytes.length }),
      readFile: async () => bytes,
      readText: unused,
    };
    const tool = createReadTool("/workspace", { operations, documentReader: createPdfDocumentReader() });
    const result = await tool.execute({ path: "a.pdf" }, ctx());
    assert.match(textOf(result), /From the container/);
  });

  test("the peer is imported on use only: no static import names it", async () => {
    for (const file of ["pdf.ts", "pdf-worker.ts"]) {
      const source = await readFile(new URL(`../document-readers/${file}`, import.meta.url), "utf8");
      assert.doesNotMatch(source, /^(?:import|export)[^;]*pdf-parse/m);
    }
  });
});

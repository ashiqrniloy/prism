import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAgent, definePackage } from "@arnilo/prism";
import toolsWeb, { type WebFetchService } from "../index.js";
import { createNativeFetch } from "../native/fetch.js";
import { createPdfReader, type PdfReader, type PdfReaderOptions } from "../native/pdf.js";
import type { WebDocument, WebLimits } from "../types.js";
import { buildPdf, IMAGE_PAGE, slowPdf, textPage } from "./pdf-fixtures.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const URL_ = "https://example.org/report.pdf";
const scratch = mkdtempSync(join(tmpdir(), "prism-web-pdf-"));
const readers: PdfReader[] = [];
afterAll(async () => {
  await Promise.all(readers.map((reader) => reader.close()));
  rmSync(scratch, { recursive: true, force: true });
});

function reader(options: PdfReaderOptions = {}): PdfReader {
  const created = createPdfReader(options);
  readers.push(created);
  return created;
}
const shared = reader();

function fetchPdf(
  bytes: Uint8Array,
  options: { reader?: PdfReader; type?: string | null; limits?: WebLimits; maxBytes?: number } = {},
): Promise<WebDocument> {
  const { type = "application/pdf" } = options;
  const adapter = createNativeFetch({
    userAgent: "Prism-Web-Fetch/test",
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    pdfReader: options.reader ?? shared,
    request: async () => new Response(bytes.slice(), { status: 200, headers: type === null ? {} : { "content-type": type } }),
  });
  return adapter.fetch(URL_, options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes });
}
function unreadable(pattern: RegExp) {
  return (error: { code?: string; message: string }) => {
    assert.equal(error.code, "ERR_PRISM_WEB_CONTENT_TYPE", error.message);
    assert.match(error.message, pattern);
    return true;
  };
}

/** The longest time the event loop was not free while `work` ran. */
async function worstGap(work: () => Promise<void>): Promise<number> {
  let last = performance.now();
  let worst = 0;
  const interval = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 10);
  try {
    await work();
  } finally {
    clearInterval(interval);
  }
  return worst;
}

describe("native fetch of PDF", () => {
  it("compressed_pdf_is_read_per_page", async () => {
    const file = buildPdf({ pages: [textPage("First page"), textPage("Second page")], title: "(Annual report)" });
    assert.equal(Buffer.from(file).includes("First page"), false, "the text is only in a compressed stream");
    const page = await fetchPdf(file);
    assert.equal(page.markdown, "## Page 1\n\nFirst page\n\n## Page 2\n\nSecond page");
    assert.equal(page.title, "Annual report");
    assert.equal(page.sourceTruncated, undefined);
    assert.equal(page.untrusted, true);
    assert.equal(page.evidence?.bytes, file.byteLength, "the body is copied to the worker, not taken from the evidence");
    assert.equal(page.evidence?.contentType, "application/pdf");
  });

  it("uncompressed_pdf_without_a_type_is_read", async () => {
    const page = await fetchPdf(buildPdf({ pages: [textPage("Plain")], compress: false }), { type: null });
    assert.equal(page.markdown, "## Page 1\n\nPlain");
    assert.equal(page.title, undefined);
  });

  it("page_limit_truncates_and_flags", async () => {
    const file = buildPdf({ pages: Array.from({ length: 300 }, (_, index) => textPage(`Body ${index + 1}`)) });
    const page = await fetchPdf(file);
    assert.equal(page.markdown.match(/^## Page /gmu)?.length, 200, "the default limit");
    assert.ok(page.markdown.endsWith("## Page 200\n\nBody 200"));
    assert.equal(page.sourceTruncated, true);
    const two = await fetchPdf(file, { reader: reader({ maxPdfPages: 2 }) });
    assert.equal(two.markdown, "## Page 1\n\nBody 1\n\n## Page 2\n\nBody 2");
    assert.equal(two.sourceTruncated, true);
  });

  it("text_limit_truncates_and_flags", async () => {
    const file = buildPdf({ pages: [textPage("alpha"), textPage("beta"), textPage("gamma")] });
    const page = await fetchPdf(file, { maxBytes: 22 });
    assert.equal(page.markdown, "## Page 1\n\nalpha\n\n## P");
    assert.equal(page.sourceTruncated, true);
    const blankFirst = await fetchPdf(buildPdf({ pages: [IMAGE_PAGE, textPage("later")] }), { maxBytes: 9 });
    assert.equal(blankFirst.markdown, "## Page 1", "a limit that stops before the text is not a missing text layer");
    assert.equal(blankFirst.sourceTruncated, true);
  });

  it("title_is_one_bounded_line", async () => {
    const title = `<feff${Buffer.from(`Q1\n\u202eevil\u0000 ${"é".repeat(500)}`, "utf16le")
      .swap16()
      .toString("hex")}>`;
    const page = await fetchPdf(buildPdf({ pages: [textPage("x")], title }));
    assert.equal(page.title, `Q1 evil ${"é".repeat(292)}`);
    assert.equal((await fetchPdf(buildPdf({ pages: [textPage("x")], title: "( \\n )" }))).title, undefined);
  });

  it("a_slow_parse_keeps_the_event_loop_free_and_stops_at_the_deadline", async () => {
    const file = slowPdf();
    assert.ok(file.byteLength < 10_000);
    const local = reader({ pdfTimeoutMs: 700 });
    await fetchPdf(buildPdf({ pages: [textPage("warm")] }), { reader: local });
    const gap = await worstGap(async () => {
      const started = performance.now();
      await assert.rejects(fetchPdf(file, { reader: local }), unreadable(/^PDF could not be read in time$/u));
      const elapsed = performance.now() - started;
      assert.ok(elapsed >= 650 && elapsed < 1500, `stopped after ${elapsed.toFixed(0)} ms`);
    });
    assert.ok(gap < 200, `the loop stalled for ${gap.toFixed(0)} ms`);
    // The next PDF gets a worker of its own at once: the stopped one is not still busy with the slow file.
    const next = await fetchPdf(buildPdf({ pages: [textPage("fresh")] }), { reader: local });
    assert.equal(next.markdown, "## Page 1\n\nfresh");
  }, 30_000);

  it("parse_deadline_terminates_the_worker", async () => {
    // A subprocess, so its CPU time is the parser's alone: it stops growing once the worker is gone.
    const script = [
      `const { createPdfReader } = await import(${JSON.stringify(join(REPO_ROOT, "packages/tools/web/src/native/pdf.ts"))});`,
      `const { slowPdf } = await import(${JSON.stringify(join(REPO_ROOT, "packages/tools/web/src/__tests__/pdf-fixtures.ts"))});`,
      "const file = slowPdf();",
      "const reader = createPdfReader({ pdfTimeoutMs: 500 });",
      "const code = await reader.read(file, { maxTextBytes: 1000 }).then(() => 'read', (error) => error.message);",
      "await Bun.sleep(300);",
      "const before = process.cpuUsage();",
      "await Bun.sleep(800);",
      "const used = process.cpuUsage(before);",
      "console.log(JSON.stringify({ code, cpuMs: (used.user + used.system) / 1000 }));",
      "process.exit(0);",
    ].join("\n");
    const result = spawnSync("bun", ["-e", script], { cwd: REPO_ROOT, encoding: "utf8", timeout: 25_000 });
    assert.equal(result.status, 0, result.stderr);
    const { code, cpuMs } = JSON.parse(result.stdout.trim()) as { code: string; cpuMs: number };
    assert.equal(code, "PDF could not be read in time");
    assert.ok(cpuMs < 400, `the process still used ${cpuMs.toFixed(0)} ms of CPU in 800 ms`);
  }, 30_000);

  it("abort_and_close_stop_a_running_parse", async () => {
    const file = slowPdf();
    const local = reader();
    await local.read(buildPdf({ pages: [textPage("warm")] }), { maxTextBytes: 1000 });
    const controller = new AbortController();
    const reason = new Error("caller gave up");
    const pending = local.read(file, { maxTextBytes: 1000, signal: controller.signal });
    const queued = local.read(buildPdf({ pages: [textPage("queued")] }), { maxTextBytes: 1000 });
    setTimeout(() => controller.abort(reason), 200);
    const started = performance.now();
    await assert.rejects(pending, (error) => error === reason);
    assert.ok(performance.now() - started < 1000, "the abort does not wait for the parse");
    assert.equal((await queued).markdown, "## Page 1\n\nqueued", "a waiting PDF is read next");

    const closing = local.read(file, { maxTextBytes: 1000 });
    setTimeout(() => void local.close(), 200);
    await assert.rejects(closing, /PDF reader closed/u);
  }, 30_000);

  it("encrypted_pdf_says_why", async () => {
    await assert.rejects(fetchPdf(buildPdf({ pages: [textPage("secret")], password: "hunter2" })), unreadable(/encrypted.*password/u));
    // Encrypted with an empty user password: every reader opens it, so it is read.
    assert.equal((await fetchPdf(buildPdf({ pages: [textPage("open")], password: "" }))).markdown, "## Page 1\n\nopen");
  });

  it("image_only_and_damaged_pdfs_say_why", async () => {
    await assert.rejects(fetchPdf(buildPdf({ pages: [IMAGE_PAGE, IMAGE_PAGE] })), unreadable(/no text layer; .*no OCR/u));
    await assert.rejects(
      fetchPdf(buildPdf({ pages: [IMAGE_PAGE, textPage("late")] }), { reader: reader({ maxPdfPages: 1 }) }),
      unreadable(/no text layer on its first 1 of 2 pages/u),
    );
    const mixed = await fetchPdf(buildPdf({ pages: [IMAGE_PAGE, textPage("text")] }));
    assert.equal(mixed.markdown, "## Page 1\n\n## Page 2\n\ntext");
    await assert.rejects(
      fetchPdf(new TextEncoder().encode("%PDF-1.7\nSECRET-BODY nothing else")),
      (error: { code?: string; message: string }) => {
        assert.equal(error.message.includes("SECRET-BODY"), false);
        return unreadable(/damaged/u)(error);
      },
    );
  });

  it("missing_peer_names_the_package", async () => {
    const file = buildPdf({ pages: [textPage("x")] });
    await assert.rejects(
      fetchPdf(file, { reader: reader({ peer: "pdf-parse-that-is-not-installed" }) }),
      unreadable(/^install pdf-parse to read PDF$/u),
    );
    const old = join(scratch, "v1.mjs");
    writeFileSync(old, "export default async function pdf() {}\n");
    await assert.rejects(
      fetchPdf(file, { reader: reader({ peer: pathToFileURL(old).href }) }),
      unreadable(/install pdf-parse version 2 or later/u),
    );
  });

  it("setup_notes_a_missing_peer_once_and_only_for_the_native_backend", () => {
    // A real install without the optional peer: the package's own files, with everything else it needs linked.
    const modules = join(scratch, "app", "node_modules");
    const root = join(modules, "@arnilo", "prism-tools");
    mkdirSync(root, { recursive: true });
    mkdirSync(join(modules, "@mozilla"), { recursive: true });
    // The subpaths `web` imports from.
    for (const name of ["web/src", "web/skills", "research/src", "work/src"])
      cpSync(join(REPO_ROOT, "packages/tools", name), join(root, name), { recursive: true, filter: (path) => !path.includes("__tests__") });
    cpSync(join(REPO_ROOT, "packages/tools/package.json"), join(root, "package.json"));
    symlinkSync(REPO_ROOT, join(modules, "@arnilo", "prism"));
    for (const name of ["linkedom", "turndown", "@mozilla/readability"])
      symlinkSync(join(REPO_ROOT, "node_modules", name), join(modules, name));
    writeFileSync(join(scratch, "report.pdf"), buildPdf({ pages: [textPage("x")] }));
    const script = join(scratch, "app", "probe.ts");
    writeFileSync(
      script,
      `import { createAgent } from "@arnilo/prism";
import toolsWeb, { createNativeFetch } from "@arnilo/prism-tools/web";
const notes = async (config) => {
  const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsWeb(config)] });
  const found = agent.inspect().statusNotes.filter((note) => note.message.includes("pdf-parse")).map((note) => note.level);
  await agent.dispose();
  return found;
};
process.env.KEY = "k";
const native = await notes({ backend: "native" });
const search = await notes({ backend: "brave", apiKey: "env:KEY" });
const hosted = await notes({ backend: "firecrawl", apiKey: "env:KEY" });
const off = await notes({ backend: "brave", apiKey: "env:KEY", fetch: { backend: "off" } });
const body = await Bun.file(process.argv[2]).bytes();
const fetch = createNativeFetch({ userAgent: "t", request: async () => new Response(body, { headers: { "content-type": "application/pdf" } }) });
const error = await fetch.fetch("https://example.org/a.pdf").then(() => undefined, (e) => ({ code: e.code, message: e.message }));
console.log(JSON.stringify({ native, search, hosted, off, error }));
process.exit(0);
`,
    );
    const result = spawnSync("bun", [script, join(scratch, "report.pdf")], {
      cwd: join(scratch, "app"),
      encoding: "utf8",
      timeout: 25_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim()), {
      native: ["info"],
      search: ["info"],
      hosted: [],
      off: [],
      error: { code: "ERR_PRISM_WEB_CONTENT_TYPE", message: "install pdf-parse to read PDF" },
    });
  }, 30_000);

  it("pdf_peer_not_loaded_until_a_pdf_is_fetched", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__") walk(path);
        } else if (/(?:from|import\()\s*["']pdf-parse/u.test(readFileSync(path, "utf8"))) offenders.push(path);
      }
    };
    walk(join(REPO_ROOT, "packages/tools/web/src"));
    assert.deepEqual(offenders, [], "only the worker loads the peer, through its workerData");

    writeFileSync(join(scratch, "probe.pdf"), buildPdf({ pages: [textPage("Body")] }));
    const script = [
      'import { createAgent } from "@arnilo/prism";',
      'import toolsWeb, { createNativeFetch } from "@arnilo/prism-tools/web";',
      'const seen = () => Object.keys(require.cache ?? {}).some((key) => key.includes("pdf-parse") || key.includes("pdfjs-dist"));',
      'const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsWeb({ backend: "native" })] });',
      "const setup = seen();",
      `const pdf = await Bun.file(${JSON.stringify(join(scratch, "probe.pdf"))}).bytes();`,
      'const fetch = (type, body) => createNativeFetch({ userAgent: "t", request: async () => new Response(body, { headers: { "content-type": type } }) }).fetch("https://example.org/x");',
      'await fetch("text/plain", "x");',
      "const text = seen();",
      'const page = await fetch("application/pdf", pdf);',
      "const parsed = seen();",
      `await import(${JSON.stringify(join(REPO_ROOT, "node_modules/pdf-parse/dist/pdf-parse/esm/index.js"))});`,
      "console.log(JSON.stringify({ setup, text, parsed, control: seen(), markdown: page.markdown }));",
      "process.exit(0);",
    ].join("\n");
    const result = spawnSync("bun", ["-e", script], { cwd: REPO_ROOT, encoding: "utf8", timeout: 25_000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim()), {
      setup: false,
      text: false,
      parsed: false,
      control: true,
      markdown: "## Page 1\n\nBody",
    });
  }, 30_000);

  it("package_dispose_stops_a_running_parse", async () => {
    const file = slowPdf();
    let served = 0;
    const server = createServer((_request, response) => {
      served++;
      response.writeHead(200, { "content-type": "application/pdf" }).end(file);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    let service: WebFetchService | undefined;
    const probe = definePackage<Record<string, never>>({
      name: "test-pdf-dispose-probe",
      version: "0.0.0",
      requires: { api: 3 },
      setup: (prism) => {
        service = prism.services.consume<WebFetchService>("web.fetch");
      },
    });
    try {
      const agent = await createAgent({
        model: { provider: "mock", model: "m" },
        packages: [toolsWeb({ backend: "native", egress: { allowLoopback: true } }), probe],
      });
      assert.ok(service);
      assert.deepEqual(
        agent.inspect().statusNotes.filter((note) => note.message.includes("pdf-parse")),
        [],
        "no note when the peer is installed",
      );
      const pending = service.fetch(`http://127.0.0.1:${port}/slow.pdf`).then(
        () => "read",
        (error: Error) => error.message,
      );
      while (served === 0) await sleep(10);
      await sleep(300);
      const started = performance.now();
      await agent.dispose();
      assert.match(await pending, /PDF reader closed/u);
      assert.ok(performance.now() - started < 1000, "dispose does not wait for the parse");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 30_000);
});

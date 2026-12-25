#!/usr/bin/env node
/**
 * Minimal fake LSP server for network-free tests.
 * Env:
 *   FAKE_LSP_CRASH_AFTER_INIT=1 — exit after initialized
 *   FAKE_LSP_DIAG_DIALECT=alt — alternate diagnostic shape (still LSP-valid)
 *   FAKE_LSP_PID_FILE=/path — write this process pid there (tests that kill the server)
 *   FAKE_LSP_LOG=/path — append `<method> <json params>` per message received
 *   FAKE_LSP_RESPONSES=/path — JSON object `method → result` that replaces an answer; `{ rpcError }` answers
 *     with that error, `{ hang: true }` never answers
 *   FAKE_LSP_BAD=1 — one error per line holding BAD, instead of the fixed diagnostics; ` LATE`
 *     in the document delays the publish by 400 ms, after the old version's diagnostics are sent again
 *   FAKE_LSP_SILENT=1 — never publish diagnostics
 *   FAKE_LSP_QUIET=1 — do not publish an empty set after an empty set, as typescript-language-server
 *   FAKE_LSP_CLOSE_PUBLISH=1 — publish an empty set when a document closes
 *   FAKE_LSP_STAGED=1 — publish an empty set first, the full one 40 ms later, or 2 s for a text with ` SLOW`
 *   FAKE_LSP_ENCODE=1 — publish URIs with `@`, `(` and `)` escaped, as servers built on vscode-uri
 *   FAKE_LSP_PUSH_MS=n — with FAKE_LSP_PULL: pulls answer an empty set and the errors are pushed after n ms
 *   FAKE_LSP_CANCEL=n — answer the first n pulls with ServerCancelled
 *   FAKE_LSP_INIT_DELAY_MS=n — answer initialize late
 *   FAKE_LSP_SERVER_REQUEST=1 — after initialized, send requests whose ids equal the client's
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

if (process.env.FAKE_LSP_PID_FILE) writeFileSync(process.env.FAKE_LSP_PID_FILE, String(process.pid));

let buf = Buffer.alloc(0);
const rootUri = process.env.FAKE_LSP_ROOT_URI ?? pathToFileURL(process.cwd()).href;
const crashAfterInit = process.env.FAKE_LSP_CRASH_AFTER_INIT === "1";
const diagDialect = process.env.FAKE_LSP_DIAG_DIALECT ?? "default";
const diagCount = Number(process.env.FAKE_LSP_DIAG_COUNT ?? "1");
const pullDiags = process.env.FAKE_LSP_PULL === "1";
let initDelayed = false;
/** @type {Map<string, string>} */
const openDocs = new Map();
/** @type {Map<string, number>} */
const docVersions = new Map();
/** Length of the last set published per document. @type {Map<string, number>} */
const lastPublished = new Map();
let cancels = Number(process.env.FAKE_LSP_CANCEL ?? "0");

function badLines(text) {
  return text.split("\n").flatMap((line, i) =>
    line.includes("BAD")
      ? [
          {
            range: { start: { line: i, character: 0 }, end: { line: i, character: 3 } },
            severity: 1,
            message: line.trim(),
            source: "fake",
          },
        ]
      : [],
  );
}

function publish(uri, before) {
  if (process.env.FAKE_LSP_SILENT === "1") return;
  const sendSet = (diagnostics) => {
    if (process.env.FAKE_LSP_QUIET === "1" && diagnostics.length === 0 && lastPublished.get(uri) === 0) return;
    lastPublished.set(uri, diagnostics.length);
    const encode = (c) => `%${c.charCodeAt(0).toString(16)}`;
    notify("textDocument/publishDiagnostics", {
      uri: process.env.FAKE_LSP_ENCODE === "1" ? uri.replace(/[@()]/g, encode) : uri,
      diagnostics,
    });
  };
  const send = () => sendSet(buildDiags(uri));
  if (process.env.FAKE_LSP_PUSH_MS) return void setTimeout(send, Number(process.env.FAKE_LSP_PUSH_MS));
  if (process.env.FAKE_LSP_STAGED === "1") {
    sendSet([]);
    return void setTimeout(send, openDocs.get(uri).includes(" SLOW") ? 2000 : 40);
  }
  if (before !== undefined && openDocs.get(uri).includes(" LATE")) {
    notify("textDocument/publishDiagnostics", { uri, version: docVersions.get(uri) - 1, diagnostics: badLines(before) });
    setTimeout(send, 400);
  } else send();
}

function buildDiags(uri) {
  if (process.env.FAKE_LSP_BAD === "1") return badLines(openDocs.get(uri) ?? "");
  const version = docVersions.get(uri) ?? 1;
  if (diagDialect === "alt") {
    return [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        severity: 2,
        message: `alt-warning-v${version}`,
        source: "fake-alt",
        code: "A1",
      },
    ];
  }
  return Array.from({ length: diagCount }, (_, i) => ({
    range: { start: { line: i, character: 0 }, end: { line: i, character: 3 } },
    severity: 1,
    message:
      diagCount === 1
        ? version === 1
          ? "fake-error"
          : `fake-error-v${version}`
        : version === 1
          ? `fake-error-${i}`
          : `fake-error-v${version}-${i}`,
    source: "fake",
    code: 101,
  }));
}

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  if (method === undefined) return; // an answer to one of our own requests
  if (process.env.FAKE_LSP_LOG) appendFileSync(process.env.FAKE_LSP_LOG, `${method} ${JSON.stringify(params)}\n`);
  if (process.env.FAKE_LSP_RESPONSES && id !== undefined) {
    const responses = JSON.parse(readFileSync(process.env.FAKE_LSP_RESPONSES, "utf8"));
    if (responses[method]?.hang) return;
    if (responses[method]?.rpcError) {
      send({ jsonrpc: "2.0", id, error: responses[method].rpcError });
      return;
    }
    if (method in responses) {
      respond(id, responses[method]);
      return;
    }
  }

  if (method === "initialize") {
    const delay = Number(process.env.FAKE_LSP_INIT_DELAY_MS ?? "0");
    if (delay > 0 && !initDelayed) {
      initDelayed = true;
      setTimeout(() => handle(msg), delay);
      return;
    }
    respond(id, {
      capabilities: {
        workspaceSymbolProvider: true,
        definitionProvider: true,
        referencesProvider: true,
        hoverProvider: true,
        documentSymbolProvider: true,
        renameProvider: true,
        textDocumentSync: 1,
        ...(pullDiags ? { diagnosticProvider: { identifier: "fake", interFileDependencies: false, workspaceDiagnostics: false } } : {}),
      },
    });
    return;
  }

  if (method === "initialized") {
    if (crashAfterInit) {
      process.exit(1);
    }
    if (process.env.FAKE_LSP_SERVER_REQUEST === "1") {
      for (let i = 1; i < 6; i++) send({ jsonrpc: "2.0", id: i, method: "workspace/configuration", params: { items: [] } });
    }
    return;
  }

  if (method === "shutdown") {
    respond(id, null);
    return;
  }
  if (method === "exit") {
    process.exit(0);
  }

  if (method === "textDocument/didOpen") {
    const doc = params?.textDocument;
    if (doc?.uri && typeof doc.text === "string") {
      openDocs.set(doc.uri, doc.text);
      docVersions.set(doc.uri, doc.version ?? 1);
      publish(doc.uri);
    }
    return;
  }

  if (method === "textDocument/didChange") {
    const doc = params?.textDocument;
    const changes = params?.contentChanges;
    if (doc?.uri) {
      const version = doc.version ?? (docVersions.get(doc.uri) ?? 1) + 1;
      docVersions.set(doc.uri, version);
      const before = openDocs.get(doc.uri) ?? "";
      const last = Array.isArray(changes) ? changes[changes.length - 1] : undefined;
      if (last && typeof last.text === "string") openDocs.set(doc.uri, last.text);
      publish(doc.uri, before);
    }
    return;
  }

  if (method === "textDocument/didClose") {
    const uri = params?.textDocument?.uri;
    lastPublished.delete(uri);
    if (process.env.FAKE_LSP_CLOSE_PUBLISH === "1") notify("textDocument/publishDiagnostics", { uri, diagnostics: [] });
    return;
  }

  if (method === "textDocument/diagnostic") {
    if (cancels > 0) {
      cancels--;
      send({ jsonrpc: "2.0", id, error: { code: -32802, message: "server cancelled the request" } });
      return;
    }
    const uri = params?.textDocument?.uri;
    if (!uri || !pullDiags) {
      respond(id, null);
      return;
    }
    const version = docVersions.get(uri) ?? 1;
    const resultId = `rid-${version}`;
    if (params?.previousResultId === resultId) {
      respond(id, { kind: "unchanged", resultId });
      return;
    }
    respond(id, process.env.FAKE_LSP_PUSH_MS ? { kind: "full", items: [] } : { kind: "full", items: buildDiags(uri), resultId });
    return;
  }

  if (method === "workspace/symbol") {
    const uri = [...openDocs.keys()][0] ?? `${rootUri}/src/a.ts`;
    respond(id, [
      {
        name: params?.query ? `sym:${params.query}` : "sym",
        kind: 12,
        location: { uri, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } } },
      },
    ]);
    return;
  }

  if (method === "textDocument/definition" || method === "textDocument/references") {
    const uri = params?.textDocument?.uri ?? `${rootUri}/src/a.ts`;
    const loc = {
      uri,
      range: {
        start: { line: params?.position?.line ?? 0, character: params?.position?.character ?? 0 },
        end: { line: params?.position?.line ?? 0, character: (params?.position?.character ?? 0) + 1 },
      },
    };
    respond(id, method === "textDocument/references" ? [loc, loc] : loc);
    return;
  }

  if (method === "textDocument/hover") {
    respond(id, { contents: { kind: "plaintext", value: "hover:fake" } });
    return;
  }

  if (method === "textDocument/rename") {
    const uri = params?.textDocument?.uri;
    const newName = params?.newName ?? "renamed";
    if (!uri || !openDocs.has(uri)) {
      respond(id, { changes: {} });
      return;
    }
    const text = openDocs.get(uri);
    // Rename first identifier-like token "foo" if present, else char at position.
    const idx = text.indexOf("foo");
    if (idx >= 0) {
      const before = text.slice(0, idx);
      const line = before.split("\n").length - 1;
      const character = before.length - (before.lastIndexOf("\n") + 1);
      respond(id, {
        changes: {
          [uri]: [
            {
              range: {
                start: { line, character },
                end: { line, character: character + 3 },
              },
              newText: newName,
            },
          ],
        },
      });
      return;
    }
    respond(id, {
      changes: {
        [uri]: [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 1 },
            },
            newText: newName,
          },
        ],
      },
    });
    return;
  }

  if (id !== undefined) {
    respond(id, null);
  }
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const sep = buf.indexOf("\r\n\r\n");
    if (sep < 0) break;
    const header = buf.subarray(0, sep).toString("ascii");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) {
      process.stderr.write("bad header\n");
      process.exit(2);
    }
    const len = Number(match[1]);
    const start = sep + 4;
    if (buf.length < start + len) break;
    const body = buf.subarray(start, start + len).toString("utf8");
    buf = buf.subarray(start + len);
    try {
      handle(JSON.parse(body));
    } catch (e) {
      process.stderr.write(`${String(e)}\n`);
    }
  }
});

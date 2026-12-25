/** Run by `editing-wiring.test.ts` in its own process: `mock.module` leaks to later files of the same one. */
import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "@arnilo/prism";
import * as pdf from "../agent/document-readers/pdf.js";

test("pdf_read_without_peer_notes_and_falls_back, and a junit check without its peer is named", async () => {
  mock.module("../agent/document-readers/pdf.js", () => ({ ...pdf, hasPdfParsePeer: async () => false }));
  mock.module("fast-xml-parser", () => {
    throw new Error("Cannot find package 'fast-xml-parser'");
  });
  const { default: toolsCoding } = await import("../index.js");
  const root = await mkdtemp(join(tmpdir(), "missing-peers-"));
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    packages: [
      toolsCoding({
        root,
        read: { documents: { pdf: true } },
        checks: { unit: { file: "/bin/true", args: [], report: { format: "junit", path: "r.xml" } } },
      }),
    ],
  });
  try {
    const notes = agent.inspect().statusNotes.filter((note) => note.level === "info");
    assert.ok(notes.some((note) => note.message === "read.documents.pdf needs the optional pdf-parse peer"));
    assert.ok(notes.some((note) => /^checks unit: junit reports need the optional fast-xml-parser peer/.test(note.message)));
    assert.ok(agent.tools.some((tool) => tool.name === "read") && agent.tools.some((tool) => tool.name === "coding_check"));
  } finally {
    await agent.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

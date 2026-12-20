/**
 * Plan 253 Task 8: the markdown wiki store reads only its own source extracts. A `source.json` names its extract by a
 * path, and a checked-in wiki directory controls that file, so the path is held to the one shape the store writes
 * (`sources/<dir>/extract.md`, `<dir>` being the directory the record was read from) and the extract is read only
 * through the kernel's contained-path resolver.
 */

import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMarkdownWikiStore, type WikiSourceRecord, wikiSourceId } from "../store.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const DIR = "20261210-120000-notes";
const ID = wikiSourceId(`sources/${DIR}`);

function record(path: string, id = ID): WikiSourceRecord {
  return { id, path, title: "Notes", keywords: [], contentHash: "h", createdAt: "2026-12-10T00:00:00.000Z" };
}

function stage(root: string, dir: string, json: WikiSourceRecord, extract?: string): void {
  mkdirSync(join(root, "sources", dir), { recursive: true });
  writeFileSync(join(root, "sources", dir, "source.json"), JSON.stringify(json));
  if (extract !== undefined) writeFileSync(join(root, "sources", dir, "extract.md"), extract);
}

describe("markdown wiki store sources", () => {
  it("reads_its_own_extract", async () => {
    const root = temp("prism-wiki-sources-");
    stage(root, DIR, record(`sources/${DIR}/extract.md`), "own extract");
    const store = createMarkdownWikiStore({ root });
    assert.equal(await store.sourceText(ID), "own extract");
  });

  it("traversal_path_in_source_json_is_skipped", async () => {
    const root = join(temp("prism-wiki-sources-"), "a", "b", "wiki");
    const outside = join(root, "..", "..", "..", "hostname");
    mkdirSync(root, { recursive: true });
    writeFileSync(outside, "host secret");
    stage(root, DIR, record("../../../../hostname"));
    const warnings: string[] = [];
    const store = createMarkdownWikiStore({ root, warn: (message) => warnings.push(message) });
    assert.equal(await store.sourceText(ID), undefined);
    assert.deepEqual(await store.sources(), []);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]?.includes(DIR), "the warning names the directory");
    assert.ok(!warnings[0]?.includes("hostname"), "the warning never repeats the path value");
  });

  it("a_path_into_another_source_directory_is_skipped", async () => {
    const root = temp("prism-wiki-sources-");
    stage(root, "other", record("sources/other/extract.md", wikiSourceId("sources/other")), "other extract");
    stage(root, DIR, record("sources/other/extract.md"));
    stage(root, "third", record("sources/third/../other/extract.md", wikiSourceId("sources/third")));
    const warnings: string[] = [];
    const store = createMarkdownWikiStore({ root, warn: (message) => warnings.push(message) });
    assert.deepEqual(
      (await store.sources()).map((source) => source.id),
      [wikiSourceId("sources/other")],
    );
    assert.equal(warnings.length, 1, "one warning per load");
    assert.ok(warnings[0]?.includes(DIR) && warnings[0]?.includes("third"));
  });

  it("put_source_refuses_dot_dot", async () => {
    const root = temp("prism-wiki-sources-");
    const store = createMarkdownWikiStore({ root });
    for (const path of [
      "sources/../../x/extract.md",
      "sources/../extract.md",
      "sources/a/b/extract.md",
      "/etc/extract.md",
      "sources//extract.md",
    ]) {
      await assert.rejects(store.putSource(record(path), ""), /sources\/<id>\/extract\.md/, path);
    }
    await store.putSource(record(`sources/${DIR}/extract.md`), "");
    assert.deepEqual(
      (await store.sources()).map((source) => source.path),
      [`sources/${DIR}/extract.md`],
    );
  });

  it("linked_extract_outside_the_wiki_is_not_read", async () => {
    const root = temp("prism-wiki-sources-");
    const elsewhere = temp("prism-wiki-elsewhere-");
    writeFileSync(join(elsewhere, "secret.md"), "outside");
    stage(root, DIR, record(`sources/${DIR}/extract.md`));
    symlinkSync(join(elsewhere, "secret.md"), join(root, "sources", DIR, "extract.md"));
    const store = createMarkdownWikiStore({ root });
    assert.equal((await store.sources()).length, 1, "the record itself is well formed");
    assert.equal(await store.sourceText(ID), undefined);
  });

  it("linked_source_directory_outside_the_wiki_is_not_read", async () => {
    const root = temp("prism-wiki-sources-");
    const elsewhere = temp("prism-wiki-elsewhere-");
    writeFileSync(join(elsewhere, "extract.md"), "outside");
    writeFileSync(join(elsewhere, "source.json"), JSON.stringify(record(`sources/${DIR}/extract.md`)));
    mkdirSync(join(root, "sources"), { recursive: true });
    symlinkSync(elsewhere, join(root, "sources", DIR));
    const store = createMarkdownWikiStore({ root });
    assert.equal(await store.sourceText(ID), undefined);
  });
});

/**
 * Plan 278 Task 7: `security/audit-ignores.json` accepts six advisories against the `domutils` 3.x that linkedom's
 * htmlparser2 brings. That is sound only while (a) no other copy is vulnerable, because `bun audit --ignore` hides an
 * advisory for every version, and (b) the conversion worker, which reads HTML from the web, never calls that copy.
 */
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

const root = new URL("../../../../../", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), "utf8");

/** Runs pages through the shipped conversion worker and counts calls into `domutils` 3.x. */
async function countCalls(
  pages: readonly string[],
  control = false,
): Promise<{ calls: number; files: number; functions: number; replies: unknown[] }> {
  const calls = new SharedArrayBuffer(12);
  const worker = new Worker(fileURLToPath(new URL("./fixtures/domutils-probe-worker.ts", import.meta.url)), {
    env: {},
    workerData: { calls, control },
  });
  const replies: unknown[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      worker.once("error", reject);
      worker.on("message", (message: { ready?: boolean; id?: number; reply?: unknown }) => {
        if (message.ready !== true) replies.push(message.reply);
        if (replies.length === pages.length * 2) return resolve();
        const next = replies.length;
        const html = pages[next >> 1];
        worker.postMessage({ id: next, request: { kind: next % 2 === 0 ? "page" : "links", html, sourceUrl: "https://example.com/a" } });
      });
    });
  } finally {
    await worker.terminate();
  }
  const counters = new Int32Array(calls);
  return { calls: Atomics.load(counters, 0), files: Atomics.load(counters, 1), functions: Atomics.load(counters, 2), replies };
}

const article = readFileSync(new URL("./fixtures/article.html", import.meta.url), "utf8");
const PAGES = [
  article,
  "",
  "plain text",
  `${"<div>".repeat(300)}deep <b id=x class=y>node</b>${"</div>".repeat(300)}`,
  `<table>${"<tr><td>cell<td><a href=/x>link</a>".repeat(400)}</table>`,
  `<ul>${"<li><img src=a.png alt=b><p>text ".repeat(400)}</ul>`,
  '<svg><title>t</title><path d="M0"/></svg><math><mi>x</mi></math><template><p>in</p></template><!-- c --><![CDATA[x]]>',
  // What `getFeed` reads: a page that is a feed.
  `<rss><channel><title>f</title>${"<item><title>i</title><media:content url=u /><link>https://a.b</link></item>".repeat(50)}</channel></rss>`,
  '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>1</id><summary>s</summary></entry></feed>',
];

describe("domutils advisories", () => {
  it("conversion_never_reaches_domutils_3", async () => {
    const { calls, files, functions, replies } = await countCalls(PAGES);
    assert.ok(files > 0 && functions > 20, `the 3.x copy is loaded and instrumented (${files} files, ${functions} functions)`);
    assert.ok(JSON.stringify(replies[0]).includes("Bun 1.4 release notes"), "the pages were really converted");
    assert.equal(calls, 0, "the conversion worker called into domutils 3.x: the advisories apply, see security/audit-ignores.json");
  });

  it("the probe counts a call when there is one", async () => {
    assert.ok((await countCalls(["<p>x</p>"], true)).calls > 0);
  });

  it("locked_domutils_4_is_patched", () => {
    const copies = [...read("bun.lock").matchAll(/^\s+"([^"]*domutils)": \["domutils@(\d+)\.(\d+)\.(\d+)"/gm)];
    assert.ok(copies.length > 0);
    for (const [, path, major, minor] of copies) {
      if (path === "htmlparser2/domutils" && major === "3") continue;
      assert.ok(
        Number(major) > 4 || (Number(major) === 4 && Number(minor) >= 1),
        `${path}@${major}.${minor} is covered by the ignored advisories`,
      );
    }
  });

  it("audit_ignores_match_the_workflow_and_are_dated", () => {
    const { ignores, revisit } = JSON.parse(read("security/audit-ignores.json")) as {
      revisit: string;
      ignores: { id: string; package: string; reason: string }[];
    };
    const workflow = read(".github/workflows/security.yml");
    assert.deepEqual([...workflow.matchAll(/--ignore=(\S+)/g)].map((match) => match[1]).sort(), ignores.map(({ id }) => id).sort());
    for (const { id, reason } of ignores) assert.ok(/^GHSA(-[a-z0-9]{4}){3}$/.test(id) && reason.length > 20, id);
    assert.match(revisit, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(
      Date.now() < Date.parse(revisit),
      `the ignored advisories were due for review on ${revisit}: see security/audit-ignores.json`,
    );
  });
});

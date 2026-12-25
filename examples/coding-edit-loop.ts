import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, createAgent, type JsonObject } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import { toolsCoding } from "@arnilo/prism-tools/coding";

/**
 * The coding package's edit loop (plan 275), on the mock provider and a temp workspace:
 * - `apply_patch` changes two files in one call, all hunks or none;
 * - with `staleWrites: "refuse"`, a `write` to a file that changed since the session read it is refused;
 * - the host command `coding:rewind` undoes the patch from its checkpoint;
 * - `repo_map` lists the files with their top-level declarations.
 * Imports only public package entry points and `@arnilo/prism/testing`; no credential, no network.
 * Run: bun examples/coding-edit-loop.ts
 */

const PATCH = `--- a/src/price.ts
+++ b/src/price.ts
@@ -1,3 +1,3 @@
 export function price(units: number) {
-  return units * 2;
+  return units * RATE;
 }
--- a/src/rate.ts
+++ b/src/rate.ts
@@ -1 +1 @@
-export const RATE = 2;
+export const RATE = 3;
`;

const call = (id: string, name: string, args: JsonObject) => [providerToolCall(toolCallContent(id, name, args)), providerDone()];
const say = (text: string) => [providerTextDelta(text), providerDone()];

/** The text of one tool call's result, from the run's events. */
function resultOf(events: readonly AgentEvent[], id: string): string {
  const event = events.find((item) => item.type === "tool.completed" && item.toolCallId === id);
  if (event?.type !== "tool.completed") return "";
  return (event.result?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
}

export async function demo(): Promise<Record<string, unknown>> {
  const root = await mkdtemp(join(tmpdir(), "prism-coding-edit-loop-"));
  const price = join(root, "src/price.ts");
  const rate = join(root, "src/rate.ts");
  try {
    await mkdir(join(root, "src"));
    await writeFile(price, "export function price(units: number) {\n  return units * 2;\n}\n");
    await writeFile(rate, "export const RATE = 2;\n");

    const agent = await createAgent({
      id: "coding-edit-loop",
      model: { provider: "mock", model: "demo" },
      ownership: { tenantId: "local" },
      principal: { kind: "user", id: "local" },
      packages: [
        mockProvider([
          call("patch", "apply_patch", { patch: PATCH }),
          call("read", "read", { path: "src/rate.ts" }),
          say("Patched."),
          call("stale", "write", { path: "src/rate.ts", content: "export const RATE = 4;\n" }),
          say("The file changed, so I will read it again."),
          call("map", "repo_map", {}),
          say("Done."),
        ]),
        toolsCoding({ root, staleWrites: "refuse", shell: { enabled: false } }),
      ],
    });
    const session = await agent.session();
    const run = async (prompt: string) => {
      const events: AgentEvent[] = [];
      for await (const event of session.stream(prompt)) events.push(event);
      return events;
    };
    try {
      // 1. One call edits both files.
      const patched = await run("Move the rate into its own constant");
      const bothFilesPatched = (await readFile(price, "utf8")).includes("RATE") && (await readFile(rate, "utf8")).includes("3");

      // 2. Someone else edits a file the session has read. The agent's write is refused and their text stays.
      await writeFile(rate, "export const RATE = 2.5; // set by finance\n");
      const stale = resultOf(await run("Set the rate to 4"), "stale");
      const otherEditKept = (await readFile(rate, "utf8")).includes("finance");

      // 3. The host rewinds the patch. The file someone else changed is refused, not overwritten.
      const rewind = await agent.commands.run("coding:rewind", { checkpointId: "patch" }, { session });

      // 4. The outline shows the workspace as it is now.
      const map = resultOf(await run("Map the repository"), "map");
      return { patch: resultOf(patched, "patch"), bothFilesPatched, stale, otherEditKept, rewind, map };
    } finally {
      await session.close();
      await agent.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await demo(), null, 2));

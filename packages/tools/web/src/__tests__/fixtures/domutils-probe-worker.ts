/**
 * Worker entry for `../domutils-reach.test.ts`: records every call into the `domutils` 3.x that htmlparser2 brings, then
 * runs the shipped conversion worker in this thread. `workerData.calls` is a shared counter, so a call made while the
 * worker is busy (or just before it is killed) still counts.
 */
import { readFileSync } from "node:fs";
import { workerData } from "node:worker_threads";

interface LoadBuilder {
  onLoad(options: { filter: RegExp }, load: (args: { path: string }) => { contents: string; loader: "js" }): void;
}
// Not `import … from "bun"`: that would add Bun's global types to the whole workspace.
const { plugin } = (globalThis as unknown as { Bun: { plugin(options: { name: string; setup(build: LoadBuilder): void }): void } }).Bun;

const { calls, control } = workerData as { calls: SharedArrayBuffer; control: boolean };
const counters = new Int32Array(calls);
(globalThis as Record<string, unknown>).__domutils3 = () => Atomics.add(counters, 0, 1);

plugin({
  name: "count-domutils-3",
  setup(build) {
    build.onLoad({ filter: /htmlparser2[\\/]node_modules[\\/]domutils[\\/]lib[\\/].*\.js$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      Atomics.add(counters, 1, 1);
      // Every declared function, exported or not, counts its calls.
      const contents = source.replace(/^((?:export )?function \w+\([^)]*\) \{)$/gm, (head) => {
        Atomics.add(counters, 2, 1);
        return `${head} globalThis.__domutils3();`;
      });
      return { contents, loader: "js" };
    });
  },
});

if (control) {
  const { DomUtils, parseDocument } = await import("htmlparser2");
  DomUtils.getElementById("x", parseDocument("<p id=x>y</p>").children);
}
await import("../../native/convert-worker.js");

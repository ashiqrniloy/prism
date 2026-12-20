import { test } from "bun:test";
import assert from "node:assert/strict";
import { createFetchCache, resolveFetchCache } from "../cache.js";
import { createDomainPolicy, type DomainPolicy } from "../domains.js";
import { packageFetchService } from "../service.js";
import type { WebDocument } from "../types.js";

const page = (url: string): WebDocument => ({
  citationId: "c",
  provider: "native",
  url,
  markdown: "# page",
  retrievedAt: "",
  untrusted: true,
});

/** Plan 264 Task 13: the package's `web.fetch` service checks the host domain policy exactly once per call. */
test("guard_service_runs_once", async () => {
  const policy = createDomainPolicy({ allow: ["example.com"] });
  const checked: string[] = [];
  const counting: DomainPolicy = {
    ...policy,
    assert: (url) => {
      checked.push(url);
      policy.assert(url);
    },
  };
  let calls = 0;
  const service = packageFetchService(
    {
      fetch: async (url) => {
        calls += 1;
        return page(url);
      },
    },
    counting,
    createFetchCache(resolveFetchCache(undefined)),
    100_000,
  );
  await service.fetch("https://example.com/a");
  await service.fetch("https://example.com/b");
  assert.deepEqual(checked, ["https://example.com/a", "https://example.com/b"], "one check per call");
  assert.equal(calls, 2);
  await assert.rejects(service.fetch("https://blocked.test/"), /does not permit blocked\.test/u);
  assert.equal(calls, 2, "a refused URL never reaches the backend");
});

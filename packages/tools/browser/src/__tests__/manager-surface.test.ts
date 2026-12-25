// Plan 264 Task 12: createBrowserManager is a factory over session-registry, action-queue and
// page-registry; the object it returns keeps the members it had before the split, and what was added since.

import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createBrowserManager } from "../manager.js";
import { FakeBrowser } from "./fake-playwright.js";

describe("browser manager split (plan 264 Task 12)", () => {
  it("manager_surface_is_unchanged", async () => {
    const manager = createBrowserManager({ browser: new FakeBrowser(), networkPolicy: { requireContainedProxy: false } });
    try {
      assert.deepEqual(Object.keys(manager).sort(), [
        "act",
        "close",
        "closeSession",
        "evaluate",
        "hasSession",
        "limits",
        "listDownloads",
        "observe",
        "open",
        "pendingEgress",
        "secretNames",
        "snapshot",
        "takeEgress",
      ]);
      const opened = await manager.open({ sessionId: "s1", runId: "r1" });
      assert.equal(opened.sessionId, "s1");
      assert.equal(manager.hasSession("s1"), true);
      await manager.closeSession("s1");
      assert.equal(manager.hasSession("s1"), false);
    } finally {
      await manager.close();
    }
  });
});

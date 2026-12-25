import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilePolicyDecisionStore, createMemoryPolicyDecisionStore } from "../index.js";
import { describePolicyLedgerStore } from "./store-suite.js";

describePolicyLedgerStore("memory", { create: (options) => ({ store: createMemoryPolicyDecisionStore(options) }) });

describePolicyLedgerStore("file", {
  async create(options) {
    const dir = await mkdtemp(join(tmpdir(), "prism-ledger-suite-"));
    const open = () => createFilePolicyDecisionStore({ ...options, path: join(dir, "decisions.jsonl") });
    return { store: open(), reopen: open, close: () => rm(dir, { recursive: true, force: true }) };
  },
});

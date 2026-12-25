import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, createAgent, type HostUi } from "@arnilo/prism";
import { mockProvider, providerDone, providerTextDelta } from "@arnilo/prism/testing";
import { recoverCommand } from "../cli/recover.js";
import { resumeCommand } from "../cli/resume.js";
import type { HostConfig } from "../host/config.js";
import { createExternalWorker } from "../host/external.js";
import { createResearchWorker } from "../host/research.js";
import { createHostScheduler, SCHEDULE_OWNERSHIP } from "../host/schedule.js";
import { sqlitePackage } from "../host/store.js";
import { DEFAULT_GATE_TIMEOUT_MS, runGateCommand } from "../host/workflow.js";

// Pass-through wrapper: count SQLite handles the host opens through the package entry point and how many it closes.
const sqlite = await import("@arnilo/prism-extensions/store-sqlite");
const realPersistence = sqlite.createSqlitePersistence;
const handles = { opened: 0, closed: 0 };
mock.module("@arnilo/prism-extensions/store-sqlite", () => ({
  ...sqlite,
  createSqlitePersistence: (options: Parameters<typeof realPersistence>[0]) => {
    const persistence = realPersistence(options);
    handles.opened++;
    const close = persistence.close.bind(persistence);
    return Object.assign(persistence, {
      close: () => {
        handles.closed++;
        close();
      },
    });
  },
}));

mock.module("playwright-core", () => ({
  chromium: {
    launch: async (): Promise<never> => {
      throw new Error("playwright-core is not installed");
    },
  },
}));

const MOCK = "mock/m";
const APPROVAL = "@arnilo/prism-extensions/approval";

function hostConfig(root: string, extra: Partial<HostConfig> = {}): HostConfig {
  return {
    models: { orchestrator: MOCK, coding: MOCK, research: MOCK },
    storePath: join(root, "sessions.db"),
    workspace: join(root, "workspace"),
    approval: "ask",
    web: { backend: "obscura" },
    ...extra,
  };
}

async function withRoot<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "prism-agent-wiring-"));
  mkdirSync(join(root, "workspace"));
  try {
    return await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("build_gate_runs_in_workspace", async () => {
  await withRoot(async (root) => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const before = process.cwd();
    process.chdir(elsewhere);
    try {
      const config = hostConfig(root, { gate: { command: ["sh", "-c", "pwd > gate-cwd.txt"] } });
      assert.deepEqual(await runGateCommand(config), { pass: true });
    } finally {
      process.chdir(before);
    }
    const recorded = readFileSync(join(root, "workspace", "gate-cwd.txt"), "utf8").trim();
    assert.equal(realpathSync(recorded), realpathSync(join(root, "workspace")));
    assert.equal(existsSync(join(elsewhere, "gate-cwd.txt")), false);
    const failing = await runGateCommand(hostConfig(root, { gate: { command: ["sh", "-c", "exit 3"] } }));
    assert.deepEqual(failing, { pass: false, reason: "exit_3" });
  });
});

test("build_gate_over_30s_passes_with_larger_timeout", async () => {
  // The fixed 30 s ceiling is gone: the default is ten minutes and `gate.timeoutMs` sets it. Scaled down here:
  // a gate longer than its timeout fails `timeout`, the same gate under a larger timeout passes, and the event
  // loop keeps running while it does (the old gate blocked it with `execFileSync`).
  assert.equal(DEFAULT_GATE_TIMEOUT_MS, 600_000);
  await withRoot(async (root) => {
    const slow = ["sh", "-c", "sleep 1.5"];
    const short = await runGateCommand(hostConfig(root, { gate: { command: slow, timeoutMs: 300 } }));
    assert.deepEqual(short, { pass: false, reason: "timeout" });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 50);
    try {
      assert.deepEqual(await runGateCommand(hostConfig(root, { gate: { command: slow, timeoutMs: 10_000 } })), { pass: true });
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks >= 10, `event loop ran ${ticks} ticks during the gate`);
  });
});

test("build_gate_is_aborted_with_the_run", async () => {
  await withRoot(async (root) => {
    const pidFile = join(root, "workspace", "grandchild.pid");
    // The gate starts a grandchild in the background; killing the process group must take it too.
    const config = hostConfig(root, { gate: { command: ["sh", "-c", "sleep 30 & echo $! > grandchild.pid; wait"] } });
    const controller = new AbortController();
    const started = Date.now();
    const pending = runGateCommand(config, controller.signal);
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await sleep(20);
    const grandchild = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(alive(grandchild));
    controller.abort();
    assert.deepEqual(await pending, { pass: false, reason: "aborted" });
    assert.ok(Date.now() - started < 10_000);
    for (let i = 0; i < 50 && alive(grandchild); i++) await sleep(20);
    assert.equal(alive(grandchild), false, "the gate's process group is killed");
    // An already-aborted run never spawns the gate.
    assert.deepEqual(await runGateCommand(config, AbortSignal.abort()), { pass: false, reason: "aborted" });
  });
});

/** A config file outside the workspace, as `readHostConfig` requires. */
function writeConfig(root: string, extra: Record<string, unknown> = {}): string {
  const path = join(root, "prism-agent.json");
  writeFileSync(
    path,
    JSON.stringify({
      models: { orchestrator: MOCK, coding: MOCK, research: MOCK },
      storePath: join(root, "sessions.db"),
      workspace: join(root, "workspace"),
      approval: "ask",
      web: { backend: "obscura" },
      ...extra,
    }),
  );
  return path;
}

async function storeAgent(storePath: string): Promise<Agent> {
  return createAgent({
    name: "seed",
    ownership: { tenantId: "prism-agent", userId: "prism-agent" },
    model: MOCK,
    packages: [sqlitePackage(storePath), mockProvider(Array.from({ length: 21 }, () => [providerTextDelta("ok"), providerDone()]))],
  });
}

const capture = () => {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    io: {
      out: {
        async write(value: unknown) {
          lines.push(`${JSON.stringify(value)}\n`);
        },
        async end() {},
      },
      writeError: (text: string) => errors.push(text),
    },
  };
};

test("resume_finds_the_21st_newest_session", async () => {
  await withRoot(async (root) => {
    spawnSync("git", ["init", "-q"], { cwd: join(root, "workspace"), timeout: 10_000 });
    const config = writeConfig(root);
    const seed = await storeAgent(join(root, "sessions.db"));
    let oldest: string;
    try {
      const first = await seed.session({ actor: { kind: "prism", agent: "coding" } });
      await first.run("hello");
      oldest = first.id;
      for (let i = 0; i < 20; i++) {
        const later = await seed.session({ actor: { kind: "prism", agent: "research" } });
        await later.run("hello");
      }
    } finally {
      await seed.dispose();
    }
    const out = capture();
    const code = await resumeCommand({ command: "resume", config, session: oldest, decisions: [] }, out.io, {
      packages: [mockProvider([[providerTextDelta("ok"), providerDone()]])],
    });
    // Before the fix the 20-item first page missed the session and the command refused it (exit 2).
    assert.equal(
      out.errors.some((text) => text.includes("resume needs --agent")),
      false,
      out.errors.join("\n"),
    );
    assert.notEqual(code, 2, out.errors.join("\n"));
  });
});

test("edited_cron_is_applied_on_restart", async () => {
  await withRoot(async (root) => {
    const storePath = join(root, "sessions.db");
    const research = await createAgent({
      name: "research",
      ownership: SCHEDULE_OWNERSHIP,
      model: MOCK,
      packages: [sqlitePackage(storePath), mockProvider([])],
    });
    const notes: string[] = [];
    const start = async (cron: string, tz?: string) => {
      const scheduler = await createHostScheduler(
        hostConfig(root, { schedule: { ...(tz ? { tz } : {}), brief: { cron, prompt: "brief" } } }),
        {
          research,
          onUpdate: (note) => notes.push(note),
        },
      );
      const listed = await scheduler.list();
      scheduler.close();
      return listed.find((item) => item.id === "brief");
    };
    try {
      assert.equal((await start("0 9 * * *"))?.cron, "0 9 * * *");
      // Restart with the same cron: kept as is, no note.
      assert.equal((await start("0 9 * * *"))?.cron, "0 9 * * *");
      assert.deepEqual(notes, []);
      // Restart with an edited cron: replaced.
      const edited = await start("30 7 * * *");
      assert.equal(edited?.cron, "30 7 * * *");
      assert.equal(edited?.status, "active");
      assert.deepEqual(notes, ["prism-agent schedule brief updated: 0 9 * * * UTC → 30 7 * * * UTC"]);
      // An edited zone alone also replaces it.
      assert.equal((await start("30 7 * * *", "Europe/Berlin"))?.tz, "Europe/Berlin");
      assert.equal(notes.length, 2);
    } finally {
      await research.dispose();
    }
  });
});

test("research_and_external_get_deps_ui", async () => {
  await withRoot(async (root) => {
    const ui: HostUi = { request: async () => ({ kind: "unavailable" }) } as unknown as HostUi;
    const research = await createResearchWorker(hostConfig(root), { ui, packages: [mockProvider([])] });
    try {
      assert.equal(research.config.host?.ui, ui);
    } finally {
      await research.dispose();
    }
    const external = await createExternalWorker(hostConfig(root, { external: { binary: "/bin/true" } }), {
      ui,
      packages: [mockProvider([])],
    });
    try {
      assert.equal(external.config.host?.ui, ui);
    } finally {
      await external.dispose();
    }
  });
});

test("research_browser_and_web_get_the_same_egress", async () => {
  await withRoot(async (root) => {
    const web = {
      backend: "native",
      egress: { allow: ["*.corp.example"], proxies: { default: { url: "http://egress.test:3128" } } },
    } as const;
    const research = await createResearchWorker(hostConfig(root, { web }), { packages: [mockProvider([])] });
    try {
      for (const name of ["@arnilo/prism-tools/web", "@arnilo/prism-tools/browser"]) {
        const entry = research.inspect().packages.find((item) => item.name === name);
        assert.deepEqual((entry?.config as { egress?: unknown } | undefined)?.egress, web.egress, name);
      }
    } finally {
      await research.dispose();
    }
  });
});

test("research_honours_config_approval", async () => {
  await withRoot(async (root) => {
    for (const approval of ["ask", "deny", "auto"] as const) {
      const research = await createResearchWorker(hostConfig(root, { approval }), { packages: [mockProvider([])] });
      try {
        const entry = research.inspect().packages.find((item) => item.name === APPROVAL);
        const config = entry?.config as { mode?: string; rules?: { tool: string }[] } | undefined;
        assert.equal(config?.mode, approval);
        // The research allow-list rides along in every mode.
        assert.ok(config?.rules?.some((rule) => rule.tool === "web_fetch"));
      } finally {
        await research.dispose();
      }
    }
  });
});

test("cli_commands_close_store_handles", async () => {
  await withRoot(async (root) => {
    spawnSync("git", ["init", "-q"], { cwd: join(root, "workspace"), timeout: 10_000 });
    const storePath = join(root, "sessions.db");
    const config = writeConfig(root, { recovery: { olderThanMs: 0 } });
    const seed = await storeAgent(storePath);
    let sessionId: string;
    try {
      const session = await seed.session({ actor: { kind: "prism", agent: "research" } });
      await session.run("hello");
      sessionId = session.id;
    } finally {
      await seed.dispose();
    }
    const packages = () => [mockProvider([[providerTextDelta("ok"), providerDone()]])];
    // The run ledger is the worker's (agent-owned) handle; measure each command against `resume --agent research`,
    // which opens the same worker and no handle of its own.
    const leftOpen = async (command: () => Promise<number>) => {
      const before = handles.opened - handles.closed;
      await command();
      return handles.opened - handles.closed - before;
    };
    const resume = (agent?: "research") => () =>
      resumeCommand({ command: "resume", config, session: sessionId, decisions: [], ...(agent ? { agent } : {}) }, capture().io, {
        packages: packages(),
      });
    const baseline = await leftOpen(resume("research"));
    assert.equal(await leftOpen(resume()), baseline, "resume's session lookup closes its index");
    const recover = () => recoverCommand({ command: "recover", config, agent: "research" }, capture().io, { packages: packages() });
    assert.equal(await leftOpen(recover), baseline, "recover closes its persistence and index");
    assert.ok(handles.closed >= 3, "the commands' own handles were opened through the counted entry point");
  });
});

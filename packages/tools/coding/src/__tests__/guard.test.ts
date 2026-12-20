import { afterEach, describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, createMemorySessionStore, type PackageInstance } from "@arnilo/prism";
import {
  createScriptedHostUi,
  mockProvider,
  providerDone,
  providerTextDelta,
  providerToolCall,
  toolCallContent,
} from "@arnilo/prism/testing";
import approval from "@arnilo/prism-extensions/approval";
import governance from "@arnilo/prism-extensions/governance";
import toolsCoding, { createCodingTargets, createHardDenyHook, UNGUARDED_SHELL_ASK } from "../index.js";

import * as native from "../security/native-sandbox.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "prism-guard-"));
  dirs.push(dir);
  return dir;
}

function oneCall(name: string, args: Record<string, unknown>): PackageInstance {
  return mockProvider(
    [
      [providerToolCall(toolCallContent("c1", name, args as never)), providerDone()],
      [providerTextDelta("ok"), providerDone()],
    ],
    { id: "mock" },
  );
}

const SHELL = (root: string) => oneCall("shell", { command: `echo guarded > ${JSON.stringify(join(root, "marker.txt"))}` });

async function runOnce(options: {
  readonly packages: readonly PackageInstance[];
  readonly confirm?: boolean;
  readonly noUi?: boolean;
}): Promise<{ readonly status: string; readonly confirms: number; readonly text: string; readonly warnings: string[] }> {
  const scripted = createScriptedHostUi(options.confirm === undefined ? {} : { confirm: options.confirm });
  const agent = await createAgent({
    model: { provider: "mock", model: "m" },
    ownership: { tenantId: "local" },
    principal: { kind: "user", id: "local" },
    slots: { store: createMemorySessionStore() },
    ...(options.noUi ? {} : { host: { ui: scripted.ui } }),
    packages: [...options.packages],
  });
  try {
    const session = await agent.session({ id: "guard", create: true });
    const result = await session.run("go");
    const text = JSON.stringify(await session.messages());
    if (result.status !== "suspended") await session.close();
    const warnings = agent
      .inspect()
      .statusNotes.filter((note) => note.level === "warn")
      .map((note) => note.message);
    return { warnings, status: result.status, confirms: scripted.requestsOf("confirm").length, text };
  } finally {
    await agent.dispose();
  }
}

describe("tools-coding shell guard", () => {
  it("unsandboxed_shell_asks_when_no_policy_package_is_loaded", async () => {
    const root = await tempRoot();
    const denied = await runOnce({ packages: [SHELL(root), toolsCoding({ root })], confirm: false });
    assert.equal(denied.confirms, 1);
    assert.equal(existsSync(join(root, "marker.txt")), false, "shell ran without approval");

    const allowed = await runOnce({ packages: [SHELL(root), toolsCoding({ root })], confirm: true });
    assert.equal(allowed.confirms, 1);
    assert.equal(existsSync(join(root, "marker.txt")), true, "approved shell did not run");
  });

  it("in_root_write_does_not_ask", async () => {
    const root = await tempRoot();
    const result = await runOnce({ packages: [oneCall("write", { path: "in.txt", content: "x" }), toolsCoding({ root })], confirm: false });
    assert.equal(result.confirms, 0);
    assert.equal(existsSync(join(root, "in.txt")), true);
  });

  it("out_of_root_write_is_hard_denied_not_asked", async () => {
    const root = await tempRoot();
    const outside = join(root, "..", `guard-outside-${Date.now()}.txt`);
    const result = await runOnce({ packages: [oneCall("write", { path: outside, content: "x" }), toolsCoding({ root })], confirm: true });
    assert.equal(result.confirms, 0);
    assert.equal(existsSync(outside), false);
    assert.match(result.text, /outside coding roots/);
  });

  it("approval_package_takes_over_the_decision", async () => {
    const root = await tempRoot();
    const result = await runOnce({ packages: [SHELL(root), toolsCoding({ root }), approval({ mode: "auto" })], confirm: false });
    assert.equal(result.confirms, 0);
    assert.equal(existsSync(join(root, "marker.txt")), true);
  });

  it("governance_package_takes_over_the_decision", async () => {
    const root = await tempRoot();
    const result = await runOnce({ packages: [SHELL(root), toolsCoding({ root }), governance({ default: "allow" })], confirm: false });
    assert.equal(result.confirms, 0);
    assert.equal(existsSync(join(root, "marker.txt")), true);
  });

  it("approval_and_governance_load_together", async () => {
    const root = await tempRoot();
    const result = await runOnce({
      packages: [SHELL(root), approval({ mode: "auto" }), governance({ default: "allow" }), toolsCoding({ root })],
      confirm: false,
    });
    assert.equal(result.confirms, 0);
    assert.equal(existsSync(join(root, "marker.txt")), true);
  });

  it("guard_off_adds_no_ask", async () => {
    const root = await tempRoot();
    const result = await runOnce({ packages: [SHELL(root), toolsCoding({ root, guard: "off" })], confirm: false });
    assert.equal(result.confirms, 0);
    assert.equal(existsSync(join(root, "marker.txt")), true);
  });

  it("shell_hook_asks_only_when_requested", async () => {
    const root = await tempRoot();
    const hook = createHardDenyHook({ targets: createCodingTargets(root, []), readOnly: false });
    const payload = { name: "shell", args: { command: "echo hi" }, effects: ["execute"], callId: "c1", sessionId: "s" } as never;
    assert.equal(await hook(payload), undefined);
    const guarded = createHardDenyHook({ targets: createCodingTargets(root, []), readOnly: false, shouldAsk: () => true });
    assert.deepEqual(await guarded(payload), { ask: UNGUARDED_SHELL_ASK });
  });

  for (const [name, isolated, policy, off] of [
    ["native_sandbox_shell_asks", false, false, false],
    ["isolated_backend_adds_no_ask", true, false, false],
    ["policy_package_still_takes_over_under_native", false, true, false],
    ["native_guard_off_adds_no_ask", false, false, true],
  ] as const) {
    it(name, async () => {
      const root = await tempRoot();
      let commands = 0;
      // Keep the backend name fixed and vary only its attested filesystem isolation.
      const factory = spyOn(native, "createNativeSandbox").mockResolvedValue({
        id: "stub",
        capabilities: {
          workspaceCoherent: true,
          filesystemIsolated: isolated,
          networkIsolated: true,
          processIsolated: false,
          privilegeIsolated: false,
          egressRestricted: true,
        },
        async exec() {
          commands++;
          return { exitCode: 0 };
        },
        async execFile() {
          throw new Error("unexpected file operation");
        },
        async status() {
          throw new Error("unexpected status");
        },
        async stop() {},
        async kill() {},
        async close() {
          return undefined;
        },
      });
      try {
        const coding = toolsCoding({ root, sandbox: "native", guard: off ? "off" : "auto" });
        const result = await runOnce({
          packages: [SHELL(root), coding, ...(policy ? [approval({ mode: "auto" })] : [])],
          confirm: false,
        });
        const asks = !isolated && !policy && !off;
        assert.equal(result.confirms, asks ? 1 : 0);
        assert.equal(commands, asks ? 0 : 1);
        assert.equal(
          result.warnings.includes("shell runs with network isolation only; it asks before each command unless a policy package decides"),
          !isolated && !off,
        );
      } finally {
        factory.mockRestore();
      }
    });
  }

  it("require_approval_rule_asks_under_approval_auto", async () => {
    const root = await tempRoot();
    const commandRules = [{ match: "echo guarded", decision: "requireApproval" as const, reason: "echo needs a nod" }];
    const declined = await runOnce({
      packages: [SHELL(root), toolsCoding({ root, commandRules }), approval({ mode: "auto" })],
      confirm: false,
    });
    assert.equal(declined.confirms, 1);
    assert.equal(existsSync(join(root, "marker.txt")), false, "requireApproval rule ran without asking");
    const approved = await runOnce({
      packages: [SHELL(root), toolsCoding({ root, commandRules }), approval({ mode: "auto" })],
      confirm: true,
    });
    assert.equal(approved.confirms, 1);
    assert.equal(existsSync(join(root, "marker.txt")), true);
  });

  it("allow_suppresses_the_guard_only_when_every_command_is_allowed", async () => {
    const root = await tempRoot();
    const commandRules = [{ match: "echo guarded", decision: "allow" as const }];
    const allowed = await runOnce({ packages: [SHELL(root), toolsCoding({ root, commandRules })], confirm: false });
    assert.equal(allowed.confirms, 0);
    assert.equal(existsSync(join(root, "marker.txt")), true);

    const mixed = await runOnce({
      packages: [
        oneCall("shell", { command: `echo guarded; touch ${JSON.stringify(join(root, "other.txt"))}` }),
        toolsCoding({ root, commandRules }),
      ],
      confirm: false,
    });
    assert.equal(mixed.confirms, 1);
    assert.equal(existsSync(join(root, "other.txt")), false);
  });

  it("unparseable_line_keeps_the_ask", async () => {
    const root = await tempRoot();
    const hook = createHardDenyHook({
      targets: createCodingTargets(root, []),
      readOnly: false,
      commandRules: [{ pattern: "echo", action: "allow" }],
      shouldAsk: () => true,
    });
    const call = (command: string) =>
      hook({ name: "shell", args: { command }, effects: ["execute"], callId: "c1", sessionId: "s" } as never);
    assert.equal(await call("echo ok"), undefined);
    assert.deepEqual(await call("echo 'unterminated"), { ask: UNGUARDED_SHELL_ASK });
  });

  it("load_order_does_not_matter", async () => {
    const root = await tempRoot();
    // `approval` listed before `coding`: the service is read at decision time either way.
    const result = await runOnce({ packages: [SHELL(root), approval({ mode: "auto" }), toolsCoding({ root })], confirm: false });
    assert.equal(result.confirms, 0);
    assert.equal(existsSync(join(root, "marker.txt")), true);
  });

  it("no_ui_suspends_instead_of_running", async () => {
    const root = await tempRoot();
    const result = await runOnce({ packages: [SHELL(root), toolsCoding({ root })], noUi: true });
    assert.equal(result.status, "suspended");
    assert.equal(existsSync(join(root, "marker.txt")), false);
  });

  it("guarded_default_warn_note_is_reworded", async () => {
    const root = await tempRoot();
    const agent = await createAgent({ model: { provider: "mock", model: "m" }, packages: [toolsCoding({ root })] });
    try {
      const note = agent
        .inspect()
        .statusNotes.find((n) => n.package === "@arnilo/prism-tools/coding" && n.level === "warn" && n.message.startsWith("shell asks"));
      assert.equal(
        note?.message,
        "shell asks before each command; add @arnilo/prism-extensions/approval or a filesystem-isolating sandbox to change that",
      );
    } finally {
      await agent.dispose();
    }
  });
});

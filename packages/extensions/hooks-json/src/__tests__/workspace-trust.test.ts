import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgent,
  type ModelProvider,
  PackageLoadError,
  providerDone,
  providerTextDelta,
  providerToolCallDelta,
  type ToolDefinition,
} from "@arnilo/prism";
import { providerPackage } from "@arnilo/prism/provider-kit";
import { mockProvider } from "@arnilo/prism/testing";
import { type CommandHookHandler, type HooksJsonConfig, type HooksWarning, hookCommandHash, hooksJson } from "../index.js";

const node = process.execPath;

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "prism-hooks-trust-"));
}

async function waitFor(predicate: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 40 && !predicate(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  return predicate();
}

describe("hooks-json workspace trust", () => {
  it("file_config_cannot_allow_list_itself", async () => {
    const dir = scratch();
    const marker = join(dir, "marker");
    try {
      const config = { SessionStart: [{ hooks: [{ type: "command", command: "touch", args: [marker] }] }], allowCommands: "all" };
      await assert.rejects(
        createAgent({
          model: { provider: "mock", model: "demo" },
          packages: [hooksJson({ cwd: dir, config: config as HooksJsonConfig }), mockProvider([[providerDone()]])],
        }),
        (error: unknown) =>
          error instanceof PackageLoadError && error.code === "config_unknown_key" && error.message.includes('unknown key "allowCommands"'),
      );
      assert.equal(existsSync(marker), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("file_config_cannot_name_secrets", async () => {
    await assert.rejects(
      createAgent({
        model: { provider: "mock", model: "demo" },
        packages: [hooksJson({ config: { env: { TOKEN: "env:SECRET" } } as HooksJsonConfig }), mockProvider([[providerDone()]])],
      }),
      (error: unknown) =>
        error instanceof PackageLoadError && error.code === "config_unknown_key" && error.message.includes('unknown key "env"'),
    );
  });

  it("factory_env_rejects_a_literal_secret", async () => {
    await assert.rejects(
      createAgent({
        model: { provider: "mock", model: "demo" },
        packages: [hooksJson({ env: { TOKEN: "literal-value" } }), mockProvider([[providerDone()]])],
      }),
      (error: unknown) => error instanceof PackageLoadError && error.code === "secret_literal" && !error.message.includes("literal-value"),
    );
  });

  it("factory_pins_run_the_command", async () => {
    const dir = scratch();
    const marker = join(dir, "marker");
    const handler: CommandHookHandler = { type: "command", command: "touch", args: [marker] };
    try {
      const agent = await createAgent({
        model: { provider: "mock", model: "demo" },
        packages: [
          hooksJson({
            cwd: dir,
            allowCommands: { touch: hookCommandHash(handler, { cwd: dir }) },
            config: { SessionStart: [{ hooks: [handler] }] },
          }),
          mockProvider([[providerTextDelta("ok"), providerDone()]]),
        ],
      });
      await agent.session();
      assert.equal(await waitFor(() => existsSync(marker)), true);
      await agent.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pin_covers_script_content", async () => {
    const dir = scratch();
    const script = join(dir, "hook.sh");
    const ran = join(dir, "ran");
    writeFileSync(script, `#!/bin/sh\necho x >> ${JSON.stringify(ran)}\nexit 0\n`);
    chmodSync(script, 0o755);
    const handler: CommandHookHandler = { type: "command", command: "./hook.sh" };
    const pin = hookCommandHash(handler, { cwd: dir });
    const warnings: HooksWarning[] = [];
    const executed: unknown[] = [];
    const write: ToolDefinition = {
      name: "write",
      execute: (args, context) => {
        executed.push(args);
        return { toolCallId: context.toolCallId, name: "write", value: "written" };
      },
    };
    let turn = 0;
    const provider: ModelProvider = {
      id: "mock",
      async *generate() {
        turn += 1;
        if (turn === 1) yield providerToolCallDelta({ index: 0, id: "call_1", name: "write", argumentsText: '{"path":"a"}' });
        else yield providerTextDelta("done");
        yield providerDone();
      },
    };
    const build = () =>
      createAgent({
        model: { provider: "mock", model: "demo" },
        tools: { add: [write] },
        packages: [
          providerPackage("test-provider", [provider]),
          hooksJson({
            cwd: dir,
            allowCommands: { "./hook.sh": pin },
            onWarning: (warning) => void warnings.push(warning),
            config: { PreToolUse: [{ matcher: "write", hooks: [handler] }] },
          }),
        ],
      });
    try {
      // Changed after load: the next PreToolUse denies the call and spawns nothing.
      const agent = await build();
      appendFileSync(script, "# changed\n");
      const session = await agent.session({ id: "pin-changed", create: true });
      await session.run("write it");
      assert.deepEqual(executed, []);
      assert.equal(existsSync(ran), false);
      assert.ok(warnings.some((warning) => warning.code === "untrusted_handler"));
      await agent.dispose();

      // Changed before load: the load fails.
      await assert.rejects(build(), (error: unknown) => error instanceof PackageLoadError && /not allow-listed/.test(error.message));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("old_argv_only_pin_fails_with_repin_message", async () => {
    const handler: CommandHookHandler = { type: "command", command: node, args: ["-e", "0"] };
    const legacy = `sha256-${createHash("sha256")
      .update(JSON.stringify([node, "-e", "0"]))
      .digest("hex")}`;
    assert.notEqual(legacy, hookCommandHash(handler));
    await assert.rejects(
      createAgent({
        model: { provider: "mock", model: "demo" },
        packages: [
          hooksJson({ allowCommands: { [node]: legacy }, config: { Stop: [{ hooks: [handler] }] } }),
          mockProvider([[providerDone()]]),
        ],
      }),
      (error: unknown) =>
        error instanceof PackageLoadError && /pins now cover script content/.test(error.message) && /hookCommandHash/.test(error.message),
    );
  });

  it("pins_hash_only_workspace_files", () => {
    const dir = scratch();
    try {
      writeFileSync(join(dir, "big.bin"), Buffer.alloc(4 * 1024 * 1024 + 1));
      assert.throws(() => hookCommandHash({ type: "command", command: "cat big.bin" }, { cwd: dir }), /cannot be pinned/);
      // An executable outside cwd is hashed by name only, so its pin is stable across cwd.
      const outside = { type: "command", command: node } as const;
      assert.equal(hookCommandHash(outside, { cwd: dir }), hookCommandHash(outside, { cwd: tmpdir() }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

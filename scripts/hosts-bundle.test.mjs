import { test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPackedConsumer } from "./fixtures/packed-consumer.mjs";

test("hosts_headless_import_loads_no_protocol_sdk", () => {
  const result = spawnSync(
    "bun",
    [
      "-e",
      `
    await import("@arnilo/prism-hosts/headless");
    console.log(JSON.stringify(Object.keys(require.cache)));
  `,
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const loaded = JSON.parse(result.stdout);
  assert.ok(loaded.some((path) => path.includes("/hosts/headless/src/index.ts")));
  assert.deepEqual(
    loaded.filter((path) => /node_modules\/(?:@agentclientprotocol|@ag-ui|@modelcontextprotocol|zod)\//.test(path)),
    [],
  );
});

test("independent_packages_exclude_lockstep_bundles", () => {
  const bundles = JSON.parse(readFileSync("scripts/bundles.json", "utf8")).bundles;
  const independent = JSON.parse(readFileSync("scripts/independent-packages.json", "utf8"));
  assert.equal(bundles.find((bundle) => bundle.name === "@arnilo/prism-hosts").line, "lockstep");
  for (const bundle of bundles.filter((bundle) => bundle.line === "lockstep")) {
    assert.ok(![...independent.packages, ...independent.experimental].includes(bundle.name));
  }
});

test("hosts_bundle_bins_resolve_from_packed_tarball", () => {
  const fixture = createPackedConsumer([
    { dir: "packages/extensions", name: "@arnilo/prism-extensions" },
    { dir: "packages/hosts", name: "@arnilo/prism-hosts" },
  ]);
  try {
    assert.equal(fixture.installStatus, 0, fixture.installOut);
    for (const bin of ["prism-devtools", "prism-host-builder"]) {
      const result = spawnSync(join(fixture.consumer, "node_modules/.bin", bin), bin === "prism-devtools" ? [] : ["--help"], {
        cwd: fixture.consumer,
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(result.status, bin === "prism-devtools" ? 1 : 0, result.stderr);
      assert.match(result.stdout + result.stderr, new RegExp(bin));
      if (bin === "prism-devtools") assert.match(result.stderr, /--model is required/);
    }
    for (const peer of ["@agentclientprotocol/sdk", "@ag-ui/core", "@modelcontextprotocol/server", "zod"]) {
      assert.equal(existsSync(join(fixture.consumer, "node_modules", peer)), false, peer);
    }
    writeFileSync(
      join(fixture.consumer, "check.ts"),
      `
      import assert from "node:assert/strict";
      import { loadHostBuilderIndex } from "@arnilo/prism-hosts/host-builder";
      assert.ok((await loadHostBuilderIndex("api")).packages.length > 0);
      const manifest = await Bun.file("node_modules/@arnilo/prism-hosts/package.json").json();
      for (const sub of ["acp", "ag-ui", "ag-ui/renderer", "ag-ui/widget", "mcp-server"]) {
        await assert.rejects(() => import("@arnilo/prism-hosts/" + sub), /Cannot find (?:module|package)/);
      }
      for (const path of Object.keys(manifest.exports).filter((path) => !["./acp", "./ag-ui", "./ag-ui/renderer", "./ag-ui/widget", "./mcp-server"].includes(path))) {
        const module = await import("@arnilo/prism-hosts" + path.slice(1));
        assert.ok(Object.keys(module).length > 0, path);
      }
    `,
    );
    const result = spawnSync("bun", ["check.ts"], { cwd: fixture.consumer, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fixture.cleanup();
  }
});

test("reducer_subpath_is_packed_and_importable", () => {
  const fixture = createPackedConsumer([{ dir: "packages/hosts", name: "@arnilo/prism-hosts" }], {});
  try {
    assert.equal(fixture.installStatus, 0, fixture.installOut);
    const result = spawnSync(
      "bun",
      [
        "-e",
        `
    const reducer = await import("@arnilo/prism-hosts/reducer");
    let view = reducer.initialAgentView();
    view = reducer.reduceAgentEvent(view, {
      type: "message.completed", sessionId: "s", runId: "r",
      message: { role: "assistant", content: [{ type: "text", text: "packed" }] },
    });
    console.log(JSON.stringify({ text: view.sessions.s.messages[0].text, loaded: Object.keys(require.cache) }));
  `,
      ],
      { cwd: fixture.consumer, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const { text, loaded } = JSON.parse(result.stdout);
    assert.equal(text, "packed");
    assert.ok(loaded.some((path) => path.includes("/reducer/src/index.ts")));
    assert.deepEqual(
      loaded.filter((path) => /node_modules\/(?:@agentclientprotocol|@ag-ui|@modelcontextprotocol|zod)\//.test(path)),
      [],
    );
  } finally {
    fixture.cleanup();
  }
});

test("ag_ui_widget_subpath_is_packed_and_importable", () => {
  const fixture = createPackedConsumer([{ dir: "packages/hosts", name: "@arnilo/prism-hosts" }], { "@ag-ui/core": "1.0.4" });
  try {
    assert.equal(fixture.installStatus, 0, fixture.installOut);
    const result = spawnSync(
      "bun",
      [
        "-e",
        `
    const widget = await import("@arnilo/prism-hosts/ag-ui/widget");
    console.log(JSON.stringify({ mount: typeof widget.mountPrismChat, loaded: Object.keys(require.cache) }));
  `,
      ],
      { cwd: fixture.consumer, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const { mount, loaded } = JSON.parse(result.stdout);
    assert.equal(mount, "function");
    assert.ok(loaded.some((path) => path.includes("/ag-ui/src/widget/index.ts")));
    assert.deepEqual(
      loaded.filter((path) => /node_modules\/(?:@agentclientprotocol|@modelcontextprotocol|zod)\//.test(path)),
      [],
    );
  } finally {
    fixture.cleanup();
  }
});

for (const [subpath, connect] of [
  ["google-chat", "connectGoogleChat"],
  ["twilio", "connectTwilio"],
  ["email", "connectEmail"],
]) {
  test(`${subpath.replace("-", "_")}_subpath_is_packed_and_importable`, () => {
    const fixture = createPackedConsumer([{ dir: "packages/hosts", name: "@arnilo/prism-hosts" }], {});
    try {
      assert.equal(fixture.installStatus, 0, fixture.installOut);
      const result = spawnSync(
        "bun",
        [
          "-e",
          `const channel = await import("@arnilo/prism-hosts/channels/" + "${subpath}");
           console.log(JSON.stringify({ connect: typeof channel.${connect}, mail: Object.keys(require.cache).some((path) => path.includes("/postal-mime/")) }));`,
        ],
        { cwd: fixture.consumer, encoding: "utf8", timeout: 30_000 },
      );
      assert.equal(result.status, 0, result.stderr);
      const { connect: kind, mail } = JSON.parse(result.stdout);
      assert.equal(kind, "function");
      if (subpath !== "email") assert.equal(mail, false, "only the email channel loads the mail parser");
    } finally {
      fixture.cleanup();
    }
  });
}

test("hosts_protocol_subpaths_resolve_with_explicit_peers", () => {
  const peers = Object.fromEntries(
    Object.entries(JSON.parse(readFileSync("packages/hosts/package.json", "utf8")).peerDependencies).filter(
      ([name]) => name !== "@arnilo/prism",
    ),
  );
  const fixture = createPackedConsumer([{ dir: "packages/hosts", name: "@arnilo/prism-hosts" }], peers);
  try {
    assert.equal(fixture.installStatus, 0, fixture.installOut);
    const result = spawnSync(
      "bun",
      ["-e", 'for (const sub of ["acp", "ag-ui", "mcp-server"]) await import("@arnilo/prism-hosts/" + sub)'],
      { cwd: fixture.consumer, encoding: "utf8", timeout: 30000 },
    );
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fixture.cleanup();
  }
});

// Plan 262 Task 2: the host kit ships in the packed tarball, imports with no protocol peer installed,
// and loads no protocol SDK (it is shared by headless-safe hosts such as remote and devtools).
test("kit_subpath_is_packed_and_importable", () => {
  const fixture = createPackedConsumer([{ dir: "packages/hosts", name: "@arnilo/prism-hosts" }], {});
  try {
    assert.equal(fixture.installStatus, 0, fixture.installOut);
    const result = spawnSync(
      "bun",
      [
        "-e",
        `
    const kit = await import("@arnilo/prism-hosts/kit");
    const gate = kit.hostOriginGate({ allowedHosts: [] });
    console.log(JSON.stringify({ refusal: gate(new Request("http://x/", { headers: { host: "x" } })), loaded: Object.keys(require.cache) }));
  `,
      ],
      { cwd: fixture.consumer, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const { refusal, loaded } = JSON.parse(result.stdout);
    assert.equal(refusal, "forbidden_host");
    assert.ok(loaded.some((path) => path.includes("/kit/src/index.ts")));
    assert.deepEqual(
      loaded.filter((path) => /node_modules\/(?:@agentclientprotocol|@ag-ui|@modelcontextprotocol|zod)\//.test(path)),
      [],
    );
  } finally {
    fixture.cleanup();
  }
});

// Plan 270 Task 9: the OpenAI-compatible endpoint needs no optional peer and no OpenAI SDK.
test("openai_subpath_is_packed_and_importable", () => {
  const fixture = createPackedConsumer([{ dir: "packages/hosts", name: "@arnilo/prism-hosts" }], {});
  try {
    assert.equal(fixture.installStatus, 0, fixture.installOut);
    const result = spawnSync(
      "bun",
      [
        "-e",
        `
    const { createOpenAIHandler } = await import("@arnilo/prism-hosts/openai");
    let code;
    try { createOpenAIHandler({}, {}); } catch (error) { code = error.code; }
    console.log(JSON.stringify({ code, loaded: Object.keys(require.cache) }));
  `,
      ],
      { cwd: fixture.consumer, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const { code, loaded } = JSON.parse(result.stdout);
    assert.equal(code, "ERR_PRISM_OPENAI_AUTHORIZE_REQUIRED");
    assert.ok(loaded.some((path) => path.includes("/openai/src/index.ts")));
    assert.deepEqual(
      loaded.filter((path) => /node_modules\/(?:openai|@agentclientprotocol|@ag-ui|@modelcontextprotocol|zod)\//.test(path)),
      [],
    );
  } finally {
    fixture.cleanup();
  }
});

// Plan 268 Task 4: the host CLI kit ships in the packed tarball, imports with no protocol peer
// installed, and loads no protocol SDK.
test("cli_subpath_is_packed_and_importable", () => {
  const fixture = createPackedConsumer([{ dir: "packages/hosts", name: "@arnilo/prism-hosts" }], {});
  try {
    assert.equal(fixture.installStatus, 0, fixture.installOut);
    const result = spawnSync(
      "bun",
      [
        "-e",
        `
    const cli = await import("@arnilo/prism-hosts/cli");
    console.log(JSON.stringify({
      ok: cli.HOST_EXIT_CODES.ok,
      decisions: cli.parseDecisionArgs(["a1=allow-run"]),
      loaded: Object.keys(require.cache),
    }));
  `,
      ],
      { cwd: fixture.consumer, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const { ok, decisions, loaded } = JSON.parse(result.stdout);
    assert.equal(ok, 0);
    assert.deepEqual(decisions, [{ approvalId: "a1", outcome: "allow_for_run" }]);
    assert.ok(loaded.some((path) => path.includes("/cli/src/index.ts")));
    assert.deepEqual(
      loaded.filter((path) => /node_modules\/(?:@agentclientprotocol|@ag-ui|@modelcontextprotocol|zod)\//.test(path)),
      [],
    );
  } finally {
    fixture.cleanup();
  }
});

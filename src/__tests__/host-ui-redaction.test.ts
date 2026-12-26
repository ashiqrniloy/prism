import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHookBus } from "../hooks/index.js";
import {
  type CredentialResolver,
  createAgent,
  createSecretRedactor,
  createSlotDefaults,
  createSlotRegistry,
  definePackage,
  type HostUi,
  type HostUiRequest,
  type PackageInput,
  providerDone,
  providerTextDelta,
  toolCallContent,
} from "../index.js";
import { loadPackages } from "../packages/loader.js";
import { providerPackage } from "../provider-kit/index.js";

/** Plan 256 Task 5: package `host.ui` display text passes the agent's redactor; data the host acts on is kept. */

const KEY = "sk-test-123456";
const RUN_KEY = "rk-run-resolved-0987654321";

type Setup = (api: any) => void | Promise<void>;
const pkg = (name: string, setup: Setup, capabilities: string[] = ["host-ui"]): PackageInput =>
  definePackage<any>({ name, version: "1.0.0", requires: { api: 3 }, capabilities, setup } as never) as PackageInput;

function recordingUi(seen: HostUiRequest[]): HostUi {
  return {
    async request(request: HostUiRequest) {
      seen.push(request);
      if (request.kind === "confirm") return { status: "answered", value: true };
      if (request.kind === "select") return { status: "answered", value: request.options[0]?.value ?? "" };
      return { status: "answered", value: undefined };
    },
  } as HostUi;
}

async function ask(
  request: HostUiRequest,
  credentials: CredentialResolver = { resolve: () => undefined },
  extraSetup?: Setup,
): Promise<{ seen: HostUiRequest[]; answer: unknown }> {
  const seen: HostUiRequest[] = [];
  const bus = createHookBus({ onEvent: () => {} });
  const slots = createSlotRegistry({ ...createSlotDefaults(), credentials });
  let answer: unknown;
  let done!: () => void;
  const settled = new Promise<void>((resolve) => (done = resolve));
  await loadPackages({
    inputs: [
      pkg(
        "asker",
        (api) => {
          void (async () => {
            await extraSetup?.(api);
            answer = await api.host.ui.request(request);
            done();
          })();
        },
        ["host-ui", "credentials"],
      ),
    ],
    bus,
    slots,
    kernelVersion: "0.12.1",
    secrets: [],
    redactor: createSecretRedactor([KEY]),
    host: { ui: recordingUi(seen) },
  } as unknown as Parameters<typeof loadPackages>[0]);
  await settled;
  return { seen, answer };
}

describe("host.ui redaction (plan 256 Task 5)", () => {
  it("package_confirm_title_is_redacted", async () => {
    const { seen, answer } = await ask({ kind: "confirm", title: `Use key ${KEY}?`, detail: `key=${KEY}` });
    assert.equal(seen.length, 1);
    const shown = seen[0] as Extract<HostUiRequest, { kind: "confirm" }>;
    assert.equal(shown.title.includes(KEY), false);
    assert.ok(shown.title.startsWith("Use key ") && shown.title.endsWith("?"));
    assert.equal(shown.detail?.includes(KEY), false);
    assert.equal(shown.package, "asker");
    assert.deepEqual(answer, { status: "answered", value: true });
  });

  it("package_select_labels_redacted_values_kept", async () => {
    const { seen, answer } = await ask({
      kind: "select",
      title: "Pick",
      options: [{ value: `v-${KEY}`, label: `label ${KEY}` }, { value: "plain" }],
    });
    const shown = seen[0] as Extract<HostUiRequest, { kind: "select" }>;
    assert.equal(shown.options[0]?.value, `v-${KEY}`, "an option value is data the host returns");
    assert.equal(shown.options[0]?.label?.includes(KEY), false);
    assert.deepEqual(shown.options[1], { value: "plain" });
    assert.deepEqual(answer, { status: "answered", value: `v-${KEY}` });
  });

  it("open_url_is_not_altered", async () => {
    const url = `https://login.example/?state=${KEY}`;
    const { seen } = await ask({ kind: "open-url", title: `Sign in ${KEY}`, url });
    const shown = seen[0] as Extract<HostUiRequest, { kind: "open-url" }>;
    assert.equal(shown.url, url);
    assert.equal(shown.title.includes(KEY), false);
  });

  it("input_placeholder_and_notify_message_are_redacted_value_kept", async () => {
    const input = await ask({ kind: "input", title: "Name", placeholder: `e.g. ${KEY}`, value: KEY });
    const shownInput = input.seen[0] as Extract<HostUiRequest, { kind: "input" }>;
    assert.equal(shownInput.placeholder?.includes(KEY), false);
    assert.equal(shownInput.value, KEY, "a prefilled value is data");
    const notify = await ask({ kind: "notify", level: "warn", message: `leaked ${KEY}` });
    assert.equal((notify.seen[0] as Extract<HostUiRequest, { kind: "notify" }>).message.includes(KEY), false);
  });

  it("secret_request_title_and_detail_are_redacted", async () => {
    const credentials: CredentialResolver = { resolve: () => undefined, store: () => {} };
    const { seen } = await ask({ kind: "secret", title: `Replace ${KEY}`, detail: `old ${KEY}`, ref: "keyring:acme" }, credentials);
    const shown = seen[0] as Extract<HostUiRequest, { kind: "secret" }>;
    assert.equal(shown.title.includes(KEY), false);
    assert.equal(shown.detail?.includes(KEY), false);
    assert.equal(shown.ref, "keyring:acme");
  });

  it("run_resolved_secret_is_redacted_in_a_later_prompt", async () => {
    const credentials: CredentialResolver = { resolve: () => ({ type: "api_key", value: RUN_KEY }) };
    const { seen } = await ask({ kind: "confirm", title: `Use ${RUN_KEY}?` }, credentials, async (api) => {
      await api.credentials.resolve("env:RUN_KEY");
    });
    assert.equal((seen[0] as Extract<HostUiRequest, { kind: "confirm" }>).title.includes(RUN_KEY), false);
  });

  it("kernel_confirm_reason_is_redacted", async () => {
    const seen: HostUiRequest[] = [];
    let turn = 0;
    const agent = await createAgent({
      id: "reason-redaction",
      model: { provider: "mock", model: "demo" },
      redactor: createSecretRedactor([KEY]),
      host: { ui: recordingUi(seen) },
      hooks: (hooks) => hooks.on("tool.call", () => ({ ask: `Uses key ${KEY}` })),
      packages: [
        providerPackage("test-provider", [
          {
            id: "mock",
            async *generate() {
              turn += 1;
              if (turn === 1) {
                yield { type: "tool_call" as const, call: toolCallContent("call-1", "shell", { command: "ls" }) };
                yield providerDone();
                return;
              }
              yield providerTextDelta("finished");
              yield providerDone();
            },
          },
        ]),
      ],
      tools: { add: [{ name: "shell", parameters: {}, execute: () => ({ toolCallId: "call-1", name: "shell", value: "ok" }) }] },
    });
    const result = await (await agent.session()).run("go");
    assert.equal(result.status, "completed");
    const shown = seen[0] as Extract<HostUiRequest, { kind: "confirm" }>;
    assert.equal(shown.kind, "confirm");
    assert.equal(shown.detail?.includes(KEY), false, "the hook reason is redacted");
    assert.ok(shown.detail?.startsWith("Uses key "));
    assert.ok(shown.detail?.includes('"command": "ls"'), "the argument preview is still shown");
  });
});

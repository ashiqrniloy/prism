import { describe, expect, test } from "bun:test";
import { bindRemoteHostUi } from "../host-ui.js";
import { remoteHostUi } from "../index.js";
import { connectTestClient, gatedAgent } from "./helpers.js";

describe("remoteHostUi", () => {
  test("unbound_answers_unavailable", async () => {
    const ui = remoteHostUi();
    expect(await ui.request({ kind: "confirm", title: "x" })).toEqual({ status: "unavailable" });
  });

  test("wrong_answer_kind_is_unavailable", async () => {
    const ui = remoteHostUi();
    bindRemoteHostUi(ui, { canSecret: true, ask: async () => ({ status: "answered", value: true }) as never });
    expect(await ui.request({ kind: "input", title: "name" })).toEqual({ status: "unavailable" });
    expect(await ui.request({ kind: "confirm", title: "ok" })).toEqual({ status: "answered", value: true });
  });

  test("failed_ask_is_unavailable", async () => {
    const ui = remoteHostUi();
    bindRemoteHostUi(ui, { canSecret: true, ask: async () => Promise.reject(new Error("gone")) });
    expect(await ui.request({ kind: "confirm", title: "ok" })).toEqual({ status: "unavailable" });
  });

  test("detach_unbinds", async () => {
    const ui = remoteHostUi();
    const detach = bindRemoteHostUi(ui, { canSecret: true, ask: async () => ({ status: "answered", value: true }) });
    detach();
    expect(await ui.request({ kind: "confirm", title: "ok" })).toEqual({ status: "unavailable" });
  });

  test("bind_rejects_foreign_ui", () => {
    expect(() =>
      bindRemoteHostUi(
        { request: async () => ({ status: "unavailable" }) },
        { canSecret: false, ask: async () => ({ status: "unavailable" }) },
      ),
    ).toThrow();
  });

  test("secret_requires_capability", async () => {
    const ui = remoteHostUi();
    const { build } = gatedAgent({ gate: false, ui });
    const agent = await build();
    const asked: unknown[] = [];
    const { client, served } = await connectTestClient(agent, ui, (params) => {
      asked.push(params);
      return { status: "answered", value: "s3cret-value" };
    });
    expect(await ui.request({ kind: "secret", title: "key", ref: "keyring:k" })).toEqual({ status: "unavailable" });
    expect(asked).toHaveLength(0);
    expect(client.frames.join("\n")).not.toContain("keyring:k");
    await served.close();

    const ui2 = remoteHostUi();
    const agent2 = await gatedAgent({ gate: false, ui: ui2 }).build();
    const withSecret = await connectTestClient(agent2, ui2, () => ({ status: "answered" }), { hostUi: true, "hostUi.secret": true });
    expect(await ui2.request({ kind: "secret", title: "key", ref: "keyring:k" })).toEqual({ status: "answered" } as never);
    await withSecret.served.close();
  });
});

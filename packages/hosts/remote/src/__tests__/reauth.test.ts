import { describe, expect, test } from "bun:test";
import { connectAgent, type RemoteAuthorizeInput, remoteHostUi, serveAgent } from "../index.js";
import { gatedAgent, holdingAgent, networkClient, refusalOf, sleep, type Tokens, tokenAuth, until } from "./helpers.js";

for (const kind of ["websocket", "http"] as const) {
  describe(`remote credential expiry over ${kind}`, () => {
    async function serve(tokens: Tokens) {
      const held = await holdingAgent();
      const asked: RemoteAuthorizeInput[] = [];
      const served = serveAgent(held.agent, {
        transport: { kind, port: 0 },
        authenticate: tokenAuth(tokens),
        authorize: (input) => {
          asked.push(input);
          return true;
        },
      });
      await served.ready;
      return {
        ...held,
        asked,
        url: served.url ?? "",
        async stop() {
          held.release();
          await served.close();
          await held.agent.dispose();
        },
      };
    }

    test("connection_closes_at_credential_expiry_with_reauth_notice", async () => {
      const expiresAt = Date.now() + 1000;
      const server = await serve({ short: { id: "a", expiresAt } });
      try {
        const client = await networkClient(server.url, kind, "short");
        expect(client.initialized.capabilities["auth.refresh"]).toBe(true);
        await until(() => client.isClosed());
        expect(Date.now()).toBeGreaterThanOrEqual(expiresAt - 20);
        expect(client.notices).toHaveLength(1);
        expect(client.notices[0]?.expiresAt).toBe(new Date(expiresAt).toISOString());
        // Sent ahead of the expiry, so there is time to refresh.
        expect(client.notices[0]?.at).toBeLessThan(expiresAt - 100);
      } finally {
        await server.stop();
      }
    });

    test("an_unreadable_or_past_expiry_is_refused", async () => {
      const server = await serve({ past: { id: "a", expiresAt: Date.now() - 1000 } });
      try {
        await expect(networkClient(server.url, kind, "past")).rejects.toThrow("remote connection failed");
      } finally {
        await server.stop();
      }
    });

    test("auth_refresh_extends_expiry_for_same_principal", async () => {
      const first = Date.now() + 1000;
      const tokens: Tokens = { one: { id: "a", expiresAt: first }, two: { id: "a", expiresAt: first + 60_000 } };
      const server = await serve(tokens);
      try {
        let refreshed = 0;
        const proxy = await connectAgent(
          { kind, url: server.url, token: "one" },
          {
            refreshToken: () => {
              refreshed += 1;
              return "two";
            },
          },
        );
        await sleep(1200);
        expect(refreshed).toBe(1);
        server.release();
        // A new request after the first credential expired: the HTTP client carries the new bearer.
        expect((await (await proxy.session()).run("go")).status).toBe("completed");
        const refresh = server.asked.find((input) => input.method === "auth.refresh");
        expect(refresh?.params).toEqual({});
        await proxy.dispose();
      } finally {
        await server.stop();
      }
    });

    test("auth_refresh_with_other_principal_closes", async () => {
      const server = await serve({ one: { id: "a", expiresAt: Date.now() + 60_000 }, other: { id: "b" } });
      try {
        for (const token of ["other", "unknown", "not a header\nvalue"]) {
          const client = await networkClient(server.url, kind, "one");
          // Over HTTP the reply and the close travel apart, so the close can overtake the refusal.
          const refused = await refusalOf(client.call("auth.refresh", { token }));
          expect(kind === "http" ? ["unauthorized", "disconnected"] : ["unauthorized"]).toContain(refused ?? "accepted");
          await until(() => client.isClosed());
        }
      } finally {
        await server.stop();
      }
    });

    test("run_in_flight_at_expiry_settles_before_close", async () => {
      const expiresAt = Date.now() + 1000;
      const server = await serve({ short: { id: "a", expiresAt } });
      try {
        const client = await networkClient(server.url, kind, "short");
        const { runId } = await client.run();
        await sleep(expiresAt - Date.now() + 100);
        expect(client.isClosed()).toBe(false);
        expect(client.settled).toHaveLength(0);
        server.release();
        await until(() => client.isClosed());
        expect(client.settled.map((frame) => [frame.runId, frame.result.status])).toEqual([[runId, "completed"]]);
      } finally {
        await server.stop();
      }
    });
  });
}

test("an_expired_websocket_authorises_nothing_while_its_run_finishes", async () => {
  const held = await holdingAgent();
  const expiresAt = Date.now() + 1000;
  const served = serveAgent(held.agent, {
    transport: { kind: "websocket", port: 0 },
    authenticate: tokenAuth({ short: { id: "a", expiresAt }, next: { id: "a" } }),
  });
  await served.ready;
  try {
    const client = await networkClient(served.url ?? "", "websocket", "short");
    const { sessionId } = await client.run();
    await sleep(expiresAt - Date.now() + 100);
    expect(await refusalOf(client.call("sessions.messages", { sessionId }))).toBe("unauthorized");
    expect(await refusalOf(client.call("abort", { sessionId }))).toBe("unauthorized");
    expect(await refusalOf(client.call("auth.refresh", { token: "next" }))).toBe("unauthorized");
    held.release();
    await until(() => client.isClosed());
    expect(client.settled[0]?.result.status).toBe("completed");
  } finally {
    held.release();
    await served.close();
    await held.agent.dispose();
  }
});

test("a_question_unanswered_at_expiry_is_unavailable_and_the_run_suspends", async () => {
  const ui = remoteHostUi();
  const gated = gatedAgent({ ui });
  const agent = await gated.build();
  const served = serveAgent(agent, {
    transport: { kind: "websocket", port: 0 },
    hostUi: ui,
    authenticate: tokenAuth({ short: { id: "a", expiresAt: Date.now() + 1000 } }),
  });
  await served.ready;
  try {
    let asked = 0;
    const never = () => {
      asked += 1;
      return new Promise<never>(() => undefined);
    };
    const proxy = await connectAgent({ kind: "websocket", url: served.url ?? "", token: "short" }, { host: { ui: { request: never } } });
    expect((await (await proxy.session()).run("go")).status).toBe("suspended");
    expect(asked).toBe(1);
    expect(gated.executed).toEqual([]);
    await proxy.dispose();
  } finally {
    await served.close();
    await agent.dispose();
  }
});

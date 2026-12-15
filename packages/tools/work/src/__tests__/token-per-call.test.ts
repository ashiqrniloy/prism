import { it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent, type CredentialContext } from "@arnilo/prism";
import { createKeyringCredentialResolver, openEncryptedCredentialStore } from "@arnilo/prism-extensions/keyring";
import { mockProvider, providerDone, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import toolsWork from "../index.js";

const ref = "keyring:work-test";
const alice = { principal: { kind: "user", id: "alice" } };
const bob = { principal: { kind: "user", id: "bob" } };

for (const [connector, tool, envVar, pageKey] of [
  ["microsoft365", "m365_mail_list", "M365_ACCESSTOKEN", "value"],
  ["google", "gws_mail_list", "GOOGLE_ACCESS_TOKEN", "messages"],
] as const) {
  it(`${connector} resolves once per call, sees refreshed and principal-scoped tokens, and fails closed`, async () => {
    const root = await mkdtemp(join(tmpdir(), "prism-work-token-"));
    const binary = join(root, connector);
    const log = join(root, "operations");
    let agent: Awaited<ReturnType<typeof createAgent>> | undefined;
    try {
      await writeFile(
        binary,
        `#!/bin/sh
if [ "$1" = version ] || [ "$1" = --version ]; then
  echo '"10.0.0"'
  exit 0
fi
case "$${envVar}" in
  fixture-first) mailbox=alice-first-mailbox ;;
  fixture-refreshed) mailbox=alice-refreshed-mailbox ;;
  fixture-bob) mailbox=bob-mailbox ;;
  *) exit 1 ;;
esac
echo called >> "${log}"
printf '{"${pageKey}":[{"id":"%s","subject":"%s"}]}\n' "$mailbox" "$mailbox"
`,
        { mode: 0o700 },
      );
      const store = await openEncryptedCredentialStore({
        path: join(root, "vault.enc"),
        getPassphrase: () => "fixture-passphrase",
        scrypt: { N: 16_384 },
      });
      const resolver = createKeyringCredentialResolver({ store, namespace: "principal" });
      assert.ok(resolver.store && resolver.delete);
      await resolver.store(ref, { type: "api_key", value: "fixture-first" }, alice);
      await resolver.store(ref, { type: "api_key", value: JSON.stringify({ [envVar]: "fixture-bob" }) }, bob);

      const calls: CredentialContext[] = [];
      agent = await createAgent({
        model: "mock/demo",
        slots: {
          credentials: {
            resolve(secretRef, context) {
              calls.push(context);
              return resolver.resolve(secretRef, context);
            },
          },
        },
        packages: [
          mockProvider(
            ["first", "bob", "refreshed", "missing"].flatMap((id) => [
              [providerToolCall(toolCallContent(id, tool, {})), providerDone()],
              [providerDone()],
            ]),
          ),
          toolsWork({
            root,
            connectors: {
              [connector]: {
                credential: ref,
                binary,
                configDir: root,
                identity: {
                  tenantId: "test",
                  principal: { kind: "service", id: "work" },
                  scopes: ["work.read"],
                  issuedAt: new Date().toISOString(),
                },
              },
            },
          }),
        ],
      });

      assert.deepEqual(calls, [{ package: "@arnilo/prism-tools/work" }]);
      assert.ok(agent.inspect().statusNotes.some((note) => note.level === "warn" && note.message.includes("credential did not resolve")));
      const aliceSession = await agent.session({ id: "alice-session", create: true });
      const bobSession = await agent.session({ id: "bob-session", create: true });
      async function run(session: typeof aliceSession, options: typeof alice, expected: string, count: number) {
        assert.equal((await session.run("list mail", options)).status, "completed");
        assert.ok(JSON.stringify(await session.entries()).includes(expected), expected);
        assert.equal(calls.length, count + 1);
        assert.equal(calls[count]?.package, "@arnilo/prism-tools/work");
        assert.equal(calls[count]?.sessionId, session.id);
        assert.deepEqual(calls[count]?.principal, options.principal);
        assert.ok(calls[count]?.signal instanceof AbortSignal);
      }

      await run(aliceSession, alice, "alice-first-mailbox", 1);
      await run(bobSession, bob, "bob-mailbox", 2);
      await resolver.store(ref, { type: "api_key", value: "fixture-refreshed" }, alice);
      await run(aliceSession, alice, "alice-refreshed-mailbox", 3);
      await resolver.delete(ref, bob);
      await run(bobSession, bob, "Connector credential unavailable", 4);
      assert.equal(await readFile(log, "utf8"), "called\ncalled\ncalled\n");
    } finally {
      await agent?.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
}

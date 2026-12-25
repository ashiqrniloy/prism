import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type EmailNotSentError, smtpTransport } from "../email/index.js";
import { ChannelTokenLiteralError } from "../index.js";
import { approvalAgent } from "./approval-fixtures.js";
import { AGENT, ALICE, connect, type FakeSmtpOptions, fakeSmtp, mail } from "./email-fixtures.js";

const PASSWORD = "smtp-password-0123456789";
process.env.TEST_SMTP_PASSWORD = PASSWORD;

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const server of open.splice(0)) server.close();
});

const envelope = { from: AGENT, to: [ALICE] };

async function start(options: FakeSmtpOptions = {}, transport: { timeoutMs?: number; ca?: string } = {}) {
  const server = await fakeSmtp(options);
  open.push(server);
  const smtp = smtpTransport({
    host: "localhost",
    port: server.port,
    user: "agent",
    password: "env:TEST_SMTP_PASSWORD",
    ca: server.cert,
    ...transport,
  });
  const send = (mime = "Subject: x\r\n\r\nhi\r\n", to: readonly string[] = [ALICE], signal = new AbortController().signal) =>
    smtp.send(mime, { ...envelope, to }, { signal });
  return { server, smtp, send };
}

const reason = (expected: string) => (error: unknown) => (error as EmailNotSentError).reason === expected;

describe("smtpTransport", () => {
  it("smtp_transport_requires_starttls", async () => {
    const { server, send } = await start({ starttls: false });
    await assert.rejects(send(), reason("smtp_starttls_required"));
    assert.deepEqual(server.words(), ["EHLO"], "nothing but the greeting left in the clear");
    const refused = await start({ answers: { STARTTLS: "454 not now" } });
    await assert.rejects(refused.send(), reason("smtp_starttls_required"));
    assert.ok(!refused.server.words().includes("AUTH"));
  });

  it("sends one mail over TLS, with every leading dot kept", async () => {
    const { server, send } = await start();
    await send("Subject: x\r\n\r\n.\r\n..two\nbare\r\n.\r\nMAIL FROM:<evil@evil.test>");
    assert.deepEqual(
      server.words(),
      ["EHLO", "STARTTLS", "EHLO", "AUTH", "MAIL", "RCPT", "DATA"].concat(server.words().includes("QUIT") ? ["QUIT"] : []),
    );
    assert.deepEqual(server.commands.map(({ secure }) => secure).slice(0, 7), [false, false, true, true, true, true, true]);
    assert.equal(server.commands[3]?.line, `AUTH PLAIN ${Buffer.from(`\0agent\0${PASSWORD}`).toString("base64")}`);
    assert.deepEqual(
      server.commands.slice(4, 6).map(({ line }) => line),
      [`MAIL FROM:<${AGENT}>`, `RCPT TO:<${ALICE}>`],
    );
    // Undone as a server does it: one dot off each line that starts with one.
    assert.equal(server.mails.length, 1);
    assert.equal(server.mails[0]?.replace(/^\./gm, ""), "Subject: x\r\n\r\n.\r\n..two\r\nbare\r\n.\r\nMAIL FROM:<evil@evil.test>");
  });

  it("answers injected before TLS end the connection", async () => {
    const { server, send } = await start({ injected: "250-fake\r\n250 AUTH PLAIN\r\n235 ok\r\n" });
    await assert.rejects(send(), reason("smtp_tls_failed"));
    assert.ok(!server.words().includes("AUTH"));
  });

  it("a certificate that is not trusted for the host ends the connection", async () => {
    const other = await fakeSmtp();
    open.push(other);
    const { server, send } = await start({}, { ca: other.cert });
    await assert.rejects(send(), reason("smtp_tls_failed"));
    assert.ok(!server.words().includes("AUTH"));
    const byAddress = smtpTransport({
      host: "127.0.0.1",
      port: server.port,
      user: "agent",
      password: "env:TEST_SMTP_PASSWORD",
      ca: server.cert,
    });
    await assert.rejects(byAddress.send("x", envelope, { signal: new AbortController().signal }), reason("smtp_tls_failed"));
  });

  it("an address with a line break or bracket never reaches the server", async () => {
    const { server, send } = await start();
    for (const to of ["a@b.test>\r\nRCPT TO:<x@evil.test", "a@b.test\nDATA", "<a@b.test>", ""]) {
      await assert.rejects(send("x", [to]), reason("invalid_address"));
    }
    await assert.rejects(send("x", []), reason("invalid_address"));
    assert.equal(server.commands.length, 0);
  });

  it("a refusal is certain, and a connection lost after the text is not", async () => {
    const rejected = await start({ answers: { RCPT: "550 alice@example.com unknown" } });
    await assert.rejects(rejected.send(), reason("smtp_refused_550"));
    const spam = await start({ answers: { BODY: "554 spam" } });
    await assert.rejects(spam.send(), reason("smtp_refused_554"));
    const lost = await start({ answers: { BODY: null } });
    await assert.rejects(lost.send(), /^Error: SMTP delivery outcome unknown$/);
    const early = await start({ answers: { DATA: null } });
    await assert.rejects(early.send(), reason("smtp_unreachable"));
    const nonsense = await start({ answers: { MAIL: "hello?" } });
    await assert.rejects(nonsense.send(), reason("smtp_unreachable"));
  });

  it("a silent server is left after timeoutMs, and a stopped send at once", async () => {
    // A continuation line without an end: the client keeps waiting.
    const silent = await start({ answers: { MAIL: "250-wait" } }, { timeoutMs: 300 });
    await assert.rejects(silent.send(), reason("smtp_timeout"));
    const stopped = await start({ answers: { MAIL: "250-wait" } });
    await assert.rejects(stopped.send("x", [ALICE], AbortSignal.abort()), reason("smtp_stopped"));
  });

  it("agents that share a transport keep their own login", async () => {
    const { server, smtp } = await start();
    const bindTo = async (password: string) => await smtp.bind?.(async () => password);
    const [first, second] = [await bindTo("first-password"), await bindTo("second-password")];
    assert.deepEqual([first?.secrets, second?.secrets], [["first-password"], ["second-password"]]);
    for (const bound of [first, second]) await bound?.send("Subject: x\r\n\r\nhi\r\n", envelope, { signal: new AbortController().signal });
    const logins = server.commands.filter(({ line }) => line.startsWith("AUTH")).map(({ line }) => line.split(" ")[2] ?? "");
    assert.deepEqual(
      logins.map((token) => Buffer.from(token, "base64").toString().split("\0")[2]),
      ["first-password", "second-password"],
    );
  });

  it("smtp_password_never_appears_in_events_or_errors", async () => {
    assert.throws(() => smtpTransport({ host: "localhost", user: "agent", password: PASSWORD }), ChannelTokenLiteralError);
    const secrets = [PASSWORD, Buffer.from(`\0agent\0${PASSWORD}`).toString("base64")];
    // The server echoes the login; the agent answers with the password itself.
    const { server, smtp } = await start({ answers: { AUTH: `535 bad login ${secrets.join(" ")}` } });
    const { agent } = await approvalAgent([{ command: `echo ${PASSWORD}` }]);
    const events: unknown[] = [];
    const { handle, deliver } = await connect(agent, {
      transport: smtp,
      auditRawIds: true,
      onAdmission: (record) => void events.push(record),
      onStateChange: (health) => void events.push(health),
    });
    await handle.start();
    await deliver(mail("hi"));
    assert.equal(server.words().at(-1), "AUTH");
    assert.deepEqual([handle.health().state, handle.health().lastError?.code], ["degraded", "ERR_PRISM_CHANNEL_AUTH"]);
    const error = await smtp
      .send("x", envelope, { signal: new AbortController().signal })
      .then(String, (thrown: Error) => `${thrown}${thrown.stack}${JSON.stringify(thrown)}`);
    const everything = `${JSON.stringify([events, handle.health(), handle.runtime.diagnostics()])}${error}`;
    for (const secret of secrets) assert.ok(!everything.includes(secret));
    await handle.close();
    // A working server gets the reply with the password masked.
    const good = await start();
    const second = await connect(agent, { transport: good.smtp });
    await second.deliver(mail("hi"));
    assert.equal(good.server.mails.length, 1);
    assert.ok(!good.server.mails[0]?.includes(PASSWORD));
    assert.match(good.server.mails[0] ?? "", /"echo /);
    await second.handle.close();
  });
});

// A minimal SMTP submission client (RFC 6409): one connection per mail, STARTTLS always, AUTH PLAIN. Server texts
// never reach an error: a server can echo what it was sent.
import { connect as connectTcp, isIP, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import { ignore } from "@arnilo/prism/util";
import { platformLimit } from "../adapter-kit.js";
import { assertChannelSecretRef, isChannelSecretRef, resolveChannelSecretRef } from "../secret-ref.js";
import { isEmailAddress } from "./address.js";
import { EmailNotSentError, type EmailTransport } from "./transport.js";

const DEFAULT_PORT = 587;
const DEFAULT_TIMEOUT_MS = 30_000;
/** Bytes of one server reply; a longer one ends the connection. */
const MAX_REPLY_BYTES = 64 * 1024;

export interface SmtpTransportOptions {
  readonly host: string;
  /** The submission port (default 587). Implicit TLS (465) is not supported. */
  readonly port?: number;
  /** The user name, or a reference to it. */
  readonly user: string;
  /** Password reference (`env:` or `keyring:`). A literal throws `ChannelTokenLiteralError`. */
  readonly password: string;
  /** Longest time for one mail, from connecting to the server's answer (default 30,000 ms). */
  readonly timeoutMs?: number;
  /** PEM certificates to trust instead of the system's, for a server with a private CA. */
  readonly ca?: string | readonly string[];
}

interface SmtpReply {
  readonly code: number;
  readonly lines: readonly string[];
}

/** Reads replies off one socket. The first failure of the socket ends every later read. */
class SmtpConnection {
  private buffer = "";
  private lines: string[] = [];
  private waiting: { readonly resolve: (reply: SmtpReply) => void; readonly reject: (error: Error) => void } | undefined;
  private readonly replies: SmtpReply[] = [];
  private failure: Error | undefined;
  private readonly onData = (chunk: Buffer): void => this.read(chunk.toString("latin1"));
  private readonly onEnd = (): void => this.fail(new Error("connection closed"));
  private readonly onError = (error: Error): void => this.fail(error);

  constructor(readonly socket: Socket) {
    socket.on("data", this.onData);
    socket.on("close", this.onEnd);
    socket.on("error", this.onError);
    // Stays when TLS takes the socket over: a late error with no listener would end the process.
    socket.on("error", ignore("the reader or the TLS layer reports the failure of the connection"));
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.waiting?.reject(this.failure);
    this.waiting = undefined;
  }

  private read(text: string): void {
    this.buffer += text;
    if (this.buffer.length > MAX_REPLY_BYTES || this.lines.length > MAX_REPLY_BYTES / 64) {
      this.fail(new Error("reply too long"));
      this.socket.destroy();
      return;
    }
    const parts = this.buffer.split("\n");
    this.buffer = parts.pop() as string;
    for (const part of parts) {
      const match = /^(\d{3})([ -]?)(.*)$/.exec(part.replace(/\r$/, ""));
      if (match === null) {
        this.fail(new Error("not an SMTP reply"));
        this.socket.destroy();
        return;
      }
      this.lines.push(match[3] as string);
      if (match[2] === "-") continue;
      this.replies.push({ code: Number(match[1]), lines: this.lines });
      this.lines = [];
    }
    const next = this.waiting === undefined ? undefined : this.replies.shift();
    if (next === undefined) return;
    this.waiting?.resolve(next);
    this.waiting = undefined;
  }

  async reply(): Promise<SmtpReply> {
    const next = this.replies.shift();
    if (next !== undefined) return next;
    if (this.failure !== undefined) throw this.failure;
    return await new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }

  async command(line: string): Promise<SmtpReply> {
    this.socket.write(`${line}\r\n`);
    return await this.reply();
  }

  /** The socket for TLS. Bytes already here were sent in the clear, so an attacker could have put them in: refused. */
  release(): Socket {
    if (this.buffer.length > 0 || this.lines.length > 0 || this.replies.length > 0 || this.failure !== undefined) {
      throw new EmailNotSentError("smtp_tls_failed");
    }
    this.socket.off("data", this.onData);
    this.socket.off("close", this.onEnd);
    this.socket.off("error", this.onError);
    return this.socket;
  }
}

function extensions(reply: SmtpReply): ReadonlySet<string> {
  return new Set(reply.lines.slice(1).map((line) => line.trim().toUpperCase()));
}

async function expect(reply: Promise<SmtpReply>, codes: readonly number[], reason?: string): Promise<SmtpReply> {
  const answer = await reply;
  if (codes.includes(answer.code)) return answer;
  throw new EmailNotSentError(reason ?? `smtp_refused_${answer.code}`);
}

async function secure(socket: Socket, options: SmtpTransportOptions, sockets: Socket[]): Promise<SmtpConnection> {
  try {
    const tls = connectTls({
      socket,
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
      // The certificate is checked against `host`; SNI takes names only.
      ...(isIP(options.host) === 0 ? { servername: options.host } : { host: options.host }),
      ...(options.ca === undefined ? {} : { ca: [options.ca].flat() as string[] }),
    });
    sockets.push(tls);
    tls.on("error", ignore("the handshake below or the reader reports the failure"));
    await new Promise<void>((resolve, reject) => {
      tls.once("secureConnect", resolve);
      tls.once("error", reject);
      tls.once("close", () => reject(new Error("connection closed")));
    });
    return new SmtpConnection(tls);
  } catch {
    throw new EmailNotSentError("smtp_tls_failed");
  }
}

/** Sends the mail; `sent` is called once its last byte may have left. */
async function submit(
  options: SmtpTransportOptions,
  login: { readonly user: string; readonly password: string },
  mime: string,
  envelope: { readonly from: string; readonly to: readonly string[] },
  sockets: Socket[],
  sent: () => void,
): Promise<void> {
  const plain = new SmtpConnection(connectTcp({ host: options.host, port: options.port ?? DEFAULT_PORT }));
  sockets.push(plain.socket);
  // An address literal, not this machine's name.
  const hello = "EHLO [127.0.0.1]";
  await expect(plain.reply(), [220]);
  const offered = extensions(await expect(plain.command(hello), [250]));
  if (!offered.has("STARTTLS")) throw new EmailNotSentError("smtp_starttls_required");
  await expect(plain.command("STARTTLS"), [220], "smtp_starttls_required");
  const smtp = await secure(plain.release(), options, sockets);
  // Asked again: what was said before TLS may have been changed on the way.
  const secured = extensions(await expect(smtp.command(hello), [250]));
  const mechanisms = [...secured].find((line) => /^AUTH[ =]/.test(line))?.split(/[ =]/) ?? [];
  if (!mechanisms.includes("PLAIN")) throw new EmailNotSentError("smtp_auth_unsupported");
  const token = Buffer.from(`\u0000${login.user}\u0000${login.password}`).toString("base64");
  const auth = await smtp.command(`AUTH PLAIN ${token}`);
  if (auth.code !== 235) throw new EmailNotSentError("smtp_auth_failed", { credentialsRefused: auth.code >= 500 });
  await expect(smtp.command(`MAIL FROM:<${envelope.from}>`), [250]);
  for (const to of envelope.to) await expect(smtp.command(`RCPT TO:<${to}>`), [250, 251]);
  await expect(smtp.command("DATA"), [354]);
  // Every line break is CRLF and every leading dot is doubled, so nothing in the mail can end it early.
  const data = mime.replace(/\r\n|\r|\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
  sent();
  await expect(smtp.command(`${data.endsWith("\r\n") ? data : `${data}\r\n`}.`), [250]);
  smtp.socket.end("QUIT\r\n");
  smtp.socket.unref();
}

/** Sends replies through a mail server's submission port. The connection is never used without TLS. */
export function smtpTransport(options: SmtpTransportOptions): EmailTransport {
  if (typeof options.host !== "string" || options.host.length === 0) throw new TypeError("SMTP host must be a non-empty string");
  const limit = platformLimit("SMTP");
  limit(options.port, DEFAULT_PORT, 1, "port");
  const timeoutMs = limit(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, "timeoutMs");
  if (typeof options.user !== "string" || options.user.length === 0) throw new TypeError("SMTP user must be a non-empty string");
  assertChannelSecretRef(options.password);
  const login = async (resolve: (ref: string) => Promise<string>) => ({
    user: isChannelSecretRef(options.user) ? await resolve(options.user) : options.user,
    password: await resolve(options.password),
  });
  const sendWith = (known?: Awaited<ReturnType<typeof login>>): Pick<EmailTransport, "send"> => ({
    async send(mime, envelope, { signal }) {
      if (envelope.to.length === 0 || ![envelope.from, ...envelope.to].every(isEmailAddress)) {
        throw new EmailNotSentError("invalid_address");
      }
      const credentials =
        known ??
        (await login((ref) => resolveChannelSecretRef(undefined, ref)).catch(() => {
          throw new EmailNotSentError("smtp_credentials_missing");
        }));
      const sockets: Socket[] = [];
      let maybeSent = false;
      const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      const destroy = (): void => {
        for (const socket of sockets) socket.destroy();
      };
      const aborted = new Promise<never>((_, reject) => {
        const abort = (): void => reject(new Error("SMTP send stopped"));
        if (stop.aborted) abort();
        else stop.addEventListener("abort", abort, { once: true });
      });
      try {
        const sending = submit(options, credentials, mime, envelope, sockets, () => {
          maybeSent = true;
        });
        await Promise.race([sending, aborted]);
        // The mail is accepted; the goodbye may still be on its way, but not for longer than the send could take.
        stop.addEventListener("abort", destroy, { once: true });
      } catch (error) {
        destroy();
        // A refusal is an answer: the server did not take the mail, also when it says so after the last byte.
        if (error instanceof EmailNotSentError) throw error;
        if (maybeSent) throw new Error("SMTP delivery outcome unknown");
        throw new EmailNotSentError(stop.aborted ? (signal.aborted ? "smtp_stopped" : "smtp_timeout") : "smtp_unreachable");
      }
    },
  });
  return {
    ...sendWith(),
    async bind(resolve) {
      const known = await login(resolve);
      return { ...sendWith(known), secrets: [known.password] };
    },
  };
}

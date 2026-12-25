// Shared by the email tests: mails, a transport that records what it was given, and a fake SMTP server with its own
// certificate.
import { createSign, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
import type { Agent } from "@arnilo/prism";
import PostalMime, { type Email } from "postal-mime";
import { connectEmail, type EmailConnectOptions, type EmailEnvelope, type VerifiedEmail } from "../email/index.js";
import type { ChannelAdmission } from "../types.js";
import { grant } from "./approval-fixtures.js";

export const AGENT = "agent@agent.test";
export const ALICE = "alice@example.com";
export const MX = "mx.agent.test";
export const PASS = { dmarc: "pass" } as const;

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/email/${name}.eml`, import.meta.url), "utf8").replaceAll("\n", "\r\n");
}

let counter = 0;

/** A small text mail; `headers` replaces the defaults by name, and `undefined` leaves one out. */
export function mail(body: string, headers: Readonly<Record<string, string | undefined>> = {}): string {
  counter += 1;
  const all = { From: ALICE, To: AGENT, Subject: "Hello", "Message-ID": `<m${counter}@example.com>`, ...headers };
  const lines = Object.entries(all).flatMap(([name, value]) => (value === undefined ? [] : [`${name}: ${value}`]));
  return `${lines.join("\r\n")}\r\n\r\n${body.replaceAll("\n", "\r\n")}\r\n`;
}

/** A `multipart/mixed` mail; a part is its headers, an empty line and its body. */
export function mixed(parts: readonly string[], headers: Readonly<Record<string, string | undefined>> = {}): string {
  const body = `${parts.map((part) => `--mix\n${part}\n`).join("")}--mix--`;
  return mail(body, { "MIME-Version": "1.0", "Content-Type": 'multipart/mixed; boundary="mix"', ...headers });
}

export interface SentMail {
  readonly mime: string;
  readonly envelope: EmailEnvelope;
}

export function recordingTransport(onSend: () => void = () => {}) {
  const sent: SentMail[] = [];
  const send = async (mime: string, envelope: EmailEnvelope) => {
    onSend();
    sent.push({ mime, envelope });
  };
  return { sent, transport: { send }, parsed: async (index: number): Promise<Email> => await PostalMime.parse(sent.at(index)?.mime ?? "") };
}

export function headerOf(email: Email, name: string): string | undefined {
  return email.headers.find((header) => header.key === name)?.value;
}

/** An agent on `AGENT`'s address that only Alice may talk to. */
export async function connect(agent: Agent, options: Partial<EmailConnectOptions> = {}) {
  const { sent, transport, parsed } = recordingTransport();
  const handle = await connectEmail(agent, {
    address: AGENT,
    transport,
    authorize: (input) => (input.externalActorId === ALICE ? grant("alice") : false),
    ...options,
  });
  const deliver = async (raw: string, authenticated: VerifiedEmail["authenticated"] = PASS) => {
    const admission = (await handle.handleVerified({ raw, authenticated })) as ChannelAdmission | undefined;
    await handle.drain();
    return admission;
  };
  return { handle, deliver, sent, parsed };
}

function der(tag: number, ...parts: readonly Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const size = body.length;
  const length = size < 128 ? [size] : size < 256 ? [0x81, size] : [0x82, size >> 8, size & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

/** A self-signed certificate for `localhost`, made here so that no private key is stored in the repository. */
function selfSigned(): { readonly key: string; readonly cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const bytes = (...values: number[]) => Uint8Array.from(values);
  const host = Buffer.from("localhost");
  const algorithm = der(0x30, der(0x06, bytes(0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2)));
  const name = der(0x30, der(0x31, der(0x30, der(0x06, bytes(0x55, 4, 3)), der(0x0c, host))));
  const time = (offset: number) => {
    const digits = new Date(Date.now() + offset).toISOString().replace(/[-:T]/g, "");
    return der(0x17, Buffer.from(`${digits.slice(2, 14)}Z`));
  };
  const altName = der(0xa3, der(0x30, der(0x30, der(0x06, bytes(0x55, 0x1d, 0x11)), der(0x04, der(0x30, der(0x82, host))))));
  const signed = der(
    0x30,
    der(0xa0, der(0x02, bytes(2))),
    der(0x02, bytes(1)),
    algorithm,
    name,
    der(0x30, time(-86_400_000), time(86_400_000)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    altName,
  );
  const signature = createSign("sha256").update(signed).sign(privateKey);
  const base64 = der(0x30, signed, algorithm, der(0x03, bytes(0), signature)).toString("base64");
  return {
    key: String(privateKey.export({ type: "pkcs8", format: "pem" })),
    cert: `-----BEGIN CERTIFICATE-----\n${base64.replace(/.{64}/g, "$&\n")}\n-----END CERTIFICATE-----\n`,
  };
}

export interface FakeSmtpOptions {
  readonly starttls?: boolean;
  /** Written in the clear right behind the answer to STARTTLS. */
  readonly injected?: string;
  /** The answer to a command, by its first word (`BODY` is the end of the data); `null` closes the connection. */
  readonly answers?: Readonly<Record<string, string | null | undefined>>;
}

/** A submission server on a free local port. `commands` holds each line with whether it came over TLS. */
export async function fakeSmtp(options: FakeSmtpOptions = {}) {
  const { key, cert } = selfSigned();
  const commands: Array<{ readonly line: string; readonly secure: boolean }> = [];
  const mails: string[] = [];
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  };

  function serve(socket: Socket, secure: boolean): void {
    let buffer = "";
    let data: string[] | undefined;
    const ehlo = secure
      ? "250-fake\r\n250-AUTH LOGIN PLAIN\r\n250 8BITMIME"
      : options.starttls === false
        ? "250 fake"
        : "250-fake\r\n250 STARTTLS";
    const defaults: Record<string, string> = { EHLO: ehlo, STARTTLS: "220 go", AUTH: "235 ok", DATA: "354 go", QUIT: "221 bye" };
    const answer = (word: string): boolean => {
      const text = options.answers?.[word] === undefined ? (defaults[word] ?? "250 ok") : options.answers[word];
      if (text === null) socket.destroy();
      else socket.write(`${text}\r\n${word === "STARTTLS" ? (options.injected ?? "") : ""}`);
      return text !== null && /^[23]/.test(text);
    };
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString("latin1");
      for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data !== undefined) {
          if (line !== ".") data.push(line);
          else {
            mails.push(data.join("\r\n"));
            data = undefined;
            answer("BODY");
          }
          continue;
        }
        commands.push({ line, secure });
        const word = line.split(" ", 1)[0] ?? "";
        const accepted = answer(word);
        if (word === "DATA" && accepted) data = [];
        if (word === "STARTTLS" && accepted) {
          socket.off("data", onData);
          const tls = new TLSSocket(socket, { isServer: true, key, cert });
          track(tls);
          serve(tls, true);
          return;
        }
      }
    };
    socket.on("data", onData);
  }

  const server = createServer((socket) => {
    track(socket);
    socket.write("220 fake ESMTP\r\n");
    serve(socket, false);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    cert,
    commands,
    mails,
    words: () => commands.map(({ line }) => line.split(" ", 1)[0]),
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

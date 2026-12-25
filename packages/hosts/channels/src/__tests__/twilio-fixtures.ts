// Shared by the Twilio tests: a fake Twilio that records every request, and signed webhooks.
import { twilioSignature } from "../twilio/signature.js";

const hex = (seed: string) => seed.repeat(32).slice(0, 32);
export const ACCOUNT = `AC${hex("0a")}`;
export const TOKEN = "twilio-auth-token-0123456789";
export const WEBHOOK = "https://bot.example.test/twilio";
export const WA_SENDER = "whatsapp:+15550001111";
export const SMS_SENDER = "+15550002222";
export const ALICE = "whatsapp:+15551230001";
export const MEDIA_SID = `ME${hex("0c")}`;
export const API = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}`;
process.env.TEST_TWILIO_TOKEN = TOKEN;

export const sid = (n: number) => `SM${String(n).padStart(32, "0")}`;

type Fields = Record<string, string>;

export interface Call {
  readonly url: string;
  readonly auth: string | null;
  readonly redirect: RequestInit["redirect"];
  readonly body: Fields;
}

/** Answers every send with the next message id, unless `respond` answers instead. */
export function fakeTwilio(respond?: (call: Call, sends: number) => Response | undefined) {
  const calls: Call[] = [];
  const sends: Fields[] = [];
  const fetch = (async (input: unknown, init?: RequestInit) => {
    const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    const call = { url: String(input), auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect, body };
    calls.push(call);
    if (init?.method === "POST") sends.push(body);
    return respond?.(call, sends.length) ?? Response.json({ sid: sid(sends.length), status: "queued" }, { status: 201 });
  }) as typeof globalThis.fetch;
  return { fetch, calls, sends };
}

let inbound = 0;

export function message(text: string, extra: Fields = {}): Fields {
  inbound += 1;
  return {
    AccountSid: ACCOUNT,
    MessageSid: `SM${hex("ab").slice(8)}${String(inbound).padStart(8, "0")}`,
    SmsStatus: "received",
    From: ALICE,
    To: WA_SENDER,
    Body: text,
    NumMedia: "0",
    ...extra,
  };
}

export function report(messageSid: string, status: string, extra: Fields = {}): Fields {
  return { AccountSid: ACCOUNT, MessageSid: messageSid, MessageStatus: status, From: WA_SENDER, To: ALICE, ...extra };
}

export function request(fields: Fields, options: { readonly signature?: string | null; readonly url?: string } = {}): Request {
  const params = new URLSearchParams(fields);
  const signature = options.signature === undefined ? twilioSignature(TOKEN, WEBHOOK, params) : options.signature;
  return new Request(options.url ?? WEBHOOK, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(signature === null ? {} : { "x-twilio-signature": signature }),
    },
    body: params.toString(),
  });
}

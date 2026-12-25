import { createHmac, timingSafeEqual } from "node:crypto";

/** The header that carries a push notification's signature: `t=<unix seconds>,v1=<hex HMAC-SHA256>`. */
export const A2A_PUSH_SIGNATURE_HEADER = "x-prism-signature";
const SIGNATURE = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/;

function mac(key: string, timestamp: string, body: string | Uint8Array): Buffer {
  return createHmac("sha256", key).update(`${timestamp}.`).update(body).digest();
}

export function signPush(body: string, key: string): string {
  const timestamp = String(Math.floor(Date.now() / 1000));
  return `t=${timestamp},v1=${mac(key, timestamp, body).toString("hex")}`;
}

export interface VerifyA2APushSignatureOptions {
  /** Seconds the signature's time may differ from this clock, either way. Default 300. */
  readonly toleranceSeconds?: number;
}

/**
 * For a webhook that receives `serveA2A` push notifications: true when `header` (the `X-Prism-Signature` value)
 * is a fresh signature of `body` made with `key`. Pass the body exactly as received, before parsing it.
 */
export function verifyA2APushSignature(
  header: string | null | undefined,
  body: string | Uint8Array,
  key: string,
  { toleranceSeconds = 300 }: VerifyA2APushSignatureOptions = {},
): boolean {
  const match = SIGNATURE.exec(header ?? "");
  if (!match || !key) return false;
  const [, timestamp = "", signature = ""] = match;
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) <= toleranceSeconds)) return false;
  return timingSafeEqual(Buffer.from(signature, "hex"), mac(key, timestamp, body));
}

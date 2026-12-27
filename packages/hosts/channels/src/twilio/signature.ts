// Twilio's webhook signature: base64 HMAC-SHA1, keyed by the auth token, over the public URL followed by every POST
// parameter's name and value.
import { createHmac } from "node:crypto";
import { constantTimeEqual } from "../adapter-kit.js";

/**
 * The signature Twilio sends for `params` posted to `url`. Names are sorted, and so are a repeated name's values, each
 * counted once: Twilio's own libraries sign repeated parameters that way.
 */
export function twilioSignature(authToken: string, url: string, params: URLSearchParams): string {
  const fields = [...new Set(params.keys())].sort().flatMap((name) => {
    return [...new Set(params.getAll(name))].sort().map((value) => name + value);
  });
  return createHmac("sha1", authToken)
    .update(url + fields.join(""), "utf8")
    .digest("base64");
}

/** The URL as Twilio may have signed it: Twilio's libraries accept it with and without its port. */
function signedUrls(webhookUrl: string): readonly string[] {
  // The fragment holds Twilio's connection overrides (`#rc=2&rp=5xx`), which are not signed.
  const url = webhookUrl.split("#", 1)[0] as string;
  if (url.slice(0, 8).toLowerCase() !== "https://") return [url, ":443"];
  let authorityEnd = 8;
  while (authorityEnd < url.length) {
    const ch = url.charAt(authorityEnd);
    if (ch === "/" || ch === "?" || ch === ":") break;
    authorityEnd += 1;
  }
  const authority = url.slice(0, authorityEnd);
  const after = url.slice(authorityEnd);
  let portLength = 0;
  if (after.startsWith(":")) {
    portLength = 1;
    while (portLength < after.length) {
      const code = after.charCodeAt(portLength);
      if (code < 48 || code > 57) break;
      portLength += 1;
    }
    if (portLength === 1) portLength = 0;
  }
  const rest = portLength > 0 ? after.slice(portLength) : after;
  return portLength > 0 ? [url, authority + rest] : [url, `${authority}:443${rest}`];
}

/** Checks the `X-Twilio-Signature` header against the URL the host configured, never one built from the request. */
export function verifyTwilioSignature(authToken: string, webhookUrl: string, params: URLSearchParams, header: string | null): boolean {
  return signedUrls(webhookUrl).some((url) => constantTimeEqual(twilioSignature(authToken, url, params), header));
}

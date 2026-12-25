// Inbound pictures. Twilio's media URL needs the account's credentials and answers with a redirect to a signed,
// short-lived URL on its storage host, which must never see them.
import { defaultResolver, requestPinned, resolvePinnedAddress } from "@arnilo/prism/net";
import { ignore } from "@arnilo/prism/util";
import { readBody } from "../adapter-kit.js";
import type { ChannelAttachmentBytes, ChannelAttachmentRef } from "../types.js";
import { TWILIO_API_HOST } from "./webhook.js";

const MEDIA_ID = /^((?:SM|MM)[0-9a-f]{32})\/(ME[0-9a-f]{32})$/i;
const MEDIA_TIMEOUT_MS = 30_000;
const ERROR_PREFIX = "Twilio media";

/** Where Twilio keeps media: its CDN, and its bucket on S3 for accounts without signed media URLs. */
function storageUrl(location: string | null): URL | undefined {
  const url = location !== null && URL.canParse(location) ? new URL(location) : undefined;
  if (url === undefined || url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return undefined;
  const isCdn = url.hostname === "twiliocdn.com" || url.hostname.endsWith(".twiliocdn.com");
  const isBucket = url.hostname === "s3-external-1.amazonaws.com" && url.pathname.startsWith("/media.twiliocdn.com/");
  if (!isCdn && !isBucket) return undefined;
  url.hash = "";
  return url;
}

export interface TwilioMediaOptions {
  readonly accountSid: string;
  /** The `Authorization` header for `api.twilio.com`. */
  readonly authorization: () => Promise<string>;
  readonly maxBytes: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly signal: AbortSignal;
}

/** One request that follows no redirect: the caller checks where it leads. */
async function get(
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
  fetcher: TwilioMediaOptions["fetch"],
): Promise<Response> {
  if (fetcher !== undefined) return await fetcher(url, { headers, redirect: "manual", signal });
  const address = await resolvePinnedAddress(url, defaultResolver, signal, false, undefined, ERROR_PREFIX);
  return await requestPinned(url, address, { headers, signal }, ERROR_PREFIX);
}

/** The bytes behind a reference of an admitted event, or `undefined`: too large, gone, or somewhere else than at Twilio. */
export async function fetchTwilioMedia(
  ref: ChannelAttachmentRef,
  options: TwilioMediaOptions,
): Promise<ChannelAttachmentBytes | undefined> {
  const id = MEDIA_ID.exec(ref.transportFileId);
  if (id === null) return undefined;
  const discard = async (response: Response): Promise<void> => {
    await response.body?.cancel().catch(ignore("the body of a refused media response is not needed"));
  };
  try {
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(MEDIA_TIMEOUT_MS)]);
    const url = new URL(`https://${TWILIO_API_HOST}/2010-04-01/Accounts/${options.accountSid}/Messages/${id[1]}/Media/${id[2]}`);
    let response = await get(url, { authorization: await options.authorization() }, signal, options.fetch);
    if (response.status >= 300 && response.status < 400) {
      const target = storageUrl(response.headers.get("location"));
      await discard(response);
      if (target === undefined) return undefined;
      response = await get(target, {}, signal, options.fetch);
    }
    if (!response.ok) {
      await discard(response);
      return undefined;
    }
    const bytes = await readBody(response, options.maxBytes);
    return { bytes: new Uint8Array(bytes), ...(ref.mimeType === undefined ? {} : { mimeType: ref.mimeType }) };
  } catch (error) {
    ignore("an unreadable attachment is answered as one the agent cannot process")(error);
    return undefined;
  }
}

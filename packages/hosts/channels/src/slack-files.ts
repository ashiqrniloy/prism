// Plan 270 Task 2: Slack's external upload, one file per message: ask for an upload URL, post the bytes to it,
// then share the file in the reply's channel and thread. The bot needs the `files:write` scope.

import { pinnedFetch } from "@arnilo/prism/net";
import { asRecord } from "@arnilo/prism/util";
import type { SlackApi } from "./slack-wire.js";
import { SlackApiError } from "./slack-wire.js";
import type { ChannelReplyFile } from "./types.js";

/** The one host upload bytes go to; Slack's answer naming any other is refused. */
const UPLOAD_HOST = "files.slack.com";

function uploadUrl(value: unknown): URL {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined;
  if (url?.protocol !== "https:" || url.hostname !== UPLOAD_HOST || url.port !== "" || url.username !== "" || url.password !== "") {
    throw new SlackApiError({ kind: "response" });
  }
  return url;
}

export async function sendSlackFile(
  input: {
    readonly api: SlackApi;
    readonly retry: <T>(send: () => Promise<T>) => Promise<T>;
    /** The host's `fetch` option; without it the upload is DNS-pinned (`pinnedFetch`). */
    readonly fetch?: typeof globalThis.fetch;
    readonly channel: string;
    readonly threadTs?: string;
    readonly signal: AbortSignal;
  },
  file: ChannelReplyFile,
): Promise<string | undefined> {
  const { api, retry, signal } = input;
  const ticket = await retry(() =>
    api.form("files.getUploadURLExternal", { filename: file.fileName, length: String(file.bytes.byteLength) }, signal),
  );
  const url = uploadUrl(ticket.upload_url);
  if (typeof ticket.file_id !== "string") throw new SlackApiError({ kind: "response" });
  // No token goes along: the upload URL is its own credential.
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: new Uint8Array(file.bytes),
    redirect: "error",
    signal,
  };
  const response =
    input.fetch === undefined
      ? await pinnedFetch(url, init, { errorPrefix: "Slack upload", ssrf: { allowedHostnames: [UPLOAD_HOST] } })
      : await input.fetch(url, init);
  await response.body?.cancel();
  if (!response.ok) throw new SlackApiError({ kind: "api", status: response.status });
  const shared = await retry(() =>
    api.call(
      "files.completeUploadExternal",
      {
        files: [{ id: ticket.file_id, title: file.fileName }],
        channel_id: input.channel,
        ...(input.threadTs === undefined ? {} : { thread_ts: input.threadTs }),
      },
      signal,
    ),
  );
  const id = Array.isArray(shared.files) ? asRecord(shared.files[0])?.id : undefined;
  return typeof id === "string" ? id : undefined;
}

import type { ContentBlock, ToolResult } from "@arnilo/prism";
import { raceAbort } from "@arnilo/prism/net";
import { ignore } from "@arnilo/prism/util";
import { acceptDeviceChunk, type ResolvedDevicePolicy } from "./devices.js";

/** One encoded image, as the binary or the host's downscaler produced it. */
export interface ComputerUseImage {
  readonly bytes: Uint8Array;
  /** `image/png`, `image/jpeg`, `image/webp` or `image/gif`. */
  readonly mimeType: string;
}

/**
 * The host's image reducer: returns `image` encoded in at most `maxBytes` bytes (before base64).
 * Prefer re-encoding at the same width and height, because the model clicks by the size the binary reported.
 */
export type ComputerUseDownscale = (image: ComputerUseImage, maxBytes: number, signal?: AbortSignal) => Promise<ComputerUseImage>;

const IMAGE_MIME_TYPE = /^image\/(png|jpeg|webp|gif)$/;
/** The longest type {@link IMAGE_MIME_TYPE} accepts, to measure the room before the hook has chosen one. */
const LONGEST_MIME_TYPE = "image/jpeg";

/** Serialized bytes of what the model receives: content and value, so an image counts as base64. */
export function resultBytes(result: ToolResult): number {
  try {
    const json = JSON.stringify({ content: result.content, value: result.value });
    return Buffer.byteLength(json ?? "", "utf8");
  } catch (error) {
    ignore("an unserializable result counts as over any limit")(error);
    return Number.MAX_SAFE_INTEGER;
  }
}

interface OnlyImage {
  readonly index: number;
  readonly image: ComputerUseImage;
}

/** The result's image when it has exactly one, inline and typed; two could not share one byte limit. */
function onlyImage(content: readonly ContentBlock[]): OnlyImage | undefined {
  const index = content.findIndex((block) => block.type === "image");
  const block = content[index];
  if (block?.type !== "image" || typeof block.data !== "string" || typeof block.mimeType !== "string") return undefined;
  if (content.slice(index + 1).some((later) => later.type === "image")) return undefined;
  return { index, image: { bytes: new Uint8Array(Buffer.from(block.data, "base64")), mimeType: block.mimeType } };
}

/** `raw` with its image replaced, and one text block telling the model what happened to it. */
function withImage(
  raw: ToolResult,
  index: number,
  mimeType: string,
  data: string,
  sizes: { fromBytes: number; toBytes: number },
): ToolResult {
  const content = [...(raw.content ?? [])];
  content[index] = { type: "image", mimeType, data };
  content.push({
    type: "text",
    text: `Image reduced by the host from ${sizes.fromBytes} to ${sizes.toBytes} bytes; coordinates refer to the original width and height.`,
  });
  return { ...raw, content, metadata: { ...raw.metadata, downscaled: sizes } };
}

function isImage(value: unknown): value is ComputerUseImage {
  if (typeof value !== "object" || value === null) return false;
  const { bytes, mimeType } = value as Partial<ComputerUseImage>;
  return bytes instanceof Uint8Array && bytes.length > 0 && typeof mimeType === "string" && IMAGE_MIME_TYPE.test(mimeType);
}

/**
 * Asks the host once to reduce the image of an oversized result. `undefined` when there is not
 * exactly one image, no image could fit, the hook fails, or its image still does not fit: the caller
 * then drops the result. Rejects only when `signal` aborts, also under a hook that ignores it.
 */
export async function downscaleResult(
  raw: ToolResult,
  policy: ResolvedDevicePolicy,
  downscale: ComputerUseDownscale,
  signal: AbortSignal | undefined,
): Promise<ToolResult | undefined> {
  const found = onlyImage(raw.content ?? []);
  if (found === undefined) return undefined;
  const { index, image } = found;
  const fromBytes = image.bytes.length;
  // The policy limit covers the whole serialized result; what is left after the rest is base64, 4 characters per 3 bytes.
  const rest = resultBytes(withImage(raw, index, LONGEST_MIME_TYPE, "", { fromBytes, toBytes: fromBytes }));
  const maxBytes = Math.floor((policy.maxChunkBytes - rest) / 4) * 3;
  if (maxBytes <= 0) return undefined;
  signal?.throwIfAborted();
  let reduced: unknown;
  try {
    // Started inside a promise, so a hook that throws at once fails like any other.
    const pending = Promise.resolve().then(() => downscale(image, maxBytes, signal));
    reduced = await raceAbort(pending, signal);
  } catch (error) {
    signal?.throwIfAborted();
    ignore("a failed downscaler leaves the marker result, as if the host had set none")(error);
    return undefined;
  }
  if (!isImage(reduced)) return undefined;
  const data = Buffer.from(reduced.bytes).toString("base64");
  const result = withImage(raw, index, reduced.mimeType, data, { fromBytes, toBytes: reduced.bytes.length });
  return acceptDeviceChunk(policy, resultBytes(result)).accepted ? result : undefined;
}

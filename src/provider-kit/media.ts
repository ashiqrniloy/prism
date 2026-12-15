import { createHash } from "node:crypto";
import {
  assertMediaBlocksWithinBounds,
  assertMessagesSupportModelCapabilities,
  contentBlockInputModality,
  DEFAULT_MAX_MEDIA_ITEM_BYTES,
  DEFAULT_MAX_MEDIA_ITEMS_PER_REQUEST,
  DEFAULT_MAX_MEDIA_REQUEST_BYTES,
  estimateInlineMediaBytes,
  type MediaContentBlock,
  type MediaContentBounds,
  MediaContentError,
  type ModelInputCapability,
  type ResolvedMediaContent,
  type ResolveMediaContentOptions,
  resolveMediaContentBlocks,
  UnsupportedModalityError,
} from "../content.js";
import type { ContentBlock, JsonObject, Message, ModelCapabilities, ModelConfig } from "../contracts.js";

/** Default upload-cache entry cap per provider media session. */
export const DEFAULT_PROVIDER_UPLOAD_CACHE_ENTRIES = 32;

export interface ProviderMediaScope {
  readonly sessionId?: string;
  readonly runId?: string;
  readonly tenantId?: string;
}

export interface BoundedUploadCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  keys(): readonly string[];
  clear(): void;
}

export function assertProviderMediaCapability(modality: ModelInputCapability, capabilities: ModelCapabilities, model: ModelConfig): void {
  const supported = capabilities.input;
  if (supported?.length && !supported.includes(modality)) {
    throw new UnsupportedModalityError(modality, model);
  }
}

export function rejectProviderMediaBlock(part: ContentBlock, capabilities: ModelCapabilities, model: ModelConfig): never {
  const modality = contentBlockInputModality(part);
  if (modality) assertProviderMediaCapability(modality, capabilities, model);
  throw new Error(`Provider ${model.provider} does not support ${part.type} content blocks`);
}

export function createBoundedUploadCache<T>(maxEntries = DEFAULT_PROVIDER_UPLOAD_CACHE_ENTRIES): BoundedUploadCache<T> {
  const map = new Map<string, T>();
  return {
    get(key) {
      return map.get(key);
    },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      else if (map.size >= maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(key, value);
    },
    keys() {
      return [...map.keys()];
    },
    clear() {
      map.clear();
    },
  };
}

export function providerUploadCacheKey(scope: ProviderMediaScope, fingerprint: string): string {
  const prefix = [scope.tenantId, scope.sessionId, scope.runId].filter((value): value is string => !!value).join(":");
  return prefix ? `${prefix}:${fingerprint}` : fingerprint;
}

export function mediaFingerprint(mediaType: string, bytes: Uint8Array, name?: string): string {
  const hash = createHash("sha256").update(bytes).digest("hex");
  return `${mediaType}:${name ?? ""}:${hash}`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export function isPdfMediaType(mediaType: string): boolean {
  const normalized = mediaType.toLowerCase();
  return normalized === "application/pdf" || normalized.endsWith("+pdf");
}

export function serializePdfDocumentWireBlock(options: {
  readonly mediaType: string;
  readonly data: string;
  readonly title?: string;
}): JsonObject {
  if (!isPdfMediaType(options.mediaType)) {
    throw new Error(`PDF document blocks require application/pdf media type, got ${options.mediaType}`);
  }
  return {
    type: "document",
    source: { type: "base64", media_type: options.mediaType, data: options.data },
    ...(options.title ? { title: options.title } : {}),
  };
}

/**
 * A provider instance's media resolutions (plan 257 Task 10). `data` keeps a data block's resolution for as
 * long as the session hands the codec the same block object; `urls` keeps a URL block's first fetch per
 * session (bounded, oldest out), so a remote image is fetched once per session and keeps its first bytes.
 */
export interface ProviderMediaCache {
  readonly data: WeakMap<MediaContentBlock, ResolvedMediaContent>;
  readonly urls: BoundedUploadCache<ResolvedMediaContent>;
}

/** One cache per provider instance; `maxUrlEntries` defaults to `DEFAULT_PROVIDER_UPLOAD_CACHE_ENTRIES` (32). */
export function createProviderMediaCache(maxUrlEntries = DEFAULT_PROVIDER_UPLOAD_CACHE_ENTRIES): ProviderMediaCache {
  return { data: new WeakMap(), urls: createBoundedUploadCache(maxUrlEntries) };
}

export interface ResolveProviderMediaOptions extends ResolveMediaContentOptions {
  /** Reuse resolutions across requests; without it every block resolves on every request. */
  readonly cache?: ProviderMediaCache;
  /** URL entries are cached only with a `sessionId`, and are keyed by it (and `tenantId`). */
  readonly scope?: ProviderMediaScope;
}

/** Resolve every media block once and enforce aggregate request bounds before provider I/O. */
export async function resolveProviderMediaMessages(
  messages: readonly Message[],
  model: ModelConfig,
  options: ResolveProviderMediaOptions = {},
): Promise<ReadonlyMap<MediaContentBlock, ResolvedMediaContent>> {
  assertMessagesSupportModelCapabilities(model, messages);
  const { cache, scope, ...resolveOptions } = options;
  const blocks: MediaContentBlock[] = [];
  for (const message of messages) for (const block of message.content) if (isMediaContentBlock(block)) blocks.push(block);
  if (!cache) {
    const resolved = await resolveMediaContentBlocks(blocks, resolveOptions);
    return new Map(blocks.map((block, index) => [block, resolved[index]!]));
  }

  const bounds = resolveOptions.bounds ?? {};
  const maxItemBytes = bounds.maxItemBytes ?? DEFAULT_MAX_MEDIA_ITEM_BYTES;
  const maxRequestBytes = bounds.maxRequestBytes ?? DEFAULT_MAX_MEDIA_REQUEST_BYTES;
  assertMediaBlocksWithinBounds(blocks, bounds);
  const result = new Map<MediaContentBlock, ResolvedMediaContent>();
  const misses = new Map<MediaContentBlock, string | undefined>();
  for (const block of blocks) {
    if (result.has(block) || misses.has(block)) continue;
    const urlKey = providerMediaUrlKey(block, scope);
    const hit = isDataOnly(block) ? cache.data.get(block) : urlKey ? cache.urls.get(urlKey) : undefined;
    if (!hit) {
      misses.set(block, urlKey);
      continue;
    }
    if (hit.bytes.byteLength > maxItemBytes) throw new MediaContentError("item_too_large", `Media item exceeded ${maxItemBytes} bytes`);
    result.set(block, hit);
  }

  const missed = [...misses.keys()];
  const resolved = await resolveMediaContentBlocks(missed, resolveOptions);
  missed.forEach((block, index) => {
    const item = resolved[index]!;
    result.set(block, item);
    const urlKey = misses.get(block);
    if (urlKey) cache.urls.set(urlKey, item);
    else if (isDataOnly(block)) cache.data.set(block, item);
  });

  let requestBytes = 0;
  for (const block of blocks) requestBytes += result.get(block)!.bytes.byteLength;
  if (requestBytes > maxRequestBytes) {
    throw new MediaContentError("request_too_large", `Media request budget exceeded ${maxRequestBytes} bytes`);
  }
  return result;
}

function isDataOnly(block: MediaContentBlock): boolean {
  return "data" in block && !!block.data && !("url" in block && block.url) && !("resourceUri" in block && block.resourceUri);
}

function providerMediaUrlKey(block: MediaContentBlock, scope: ProviderMediaScope | undefined): string | undefined {
  if (!scope?.sessionId) return undefined;
  if (!("url" in block) || !block.url || ("data" in block && block.data) || ("resourceUri" in block && block.resourceUri)) return undefined;
  return providerUploadCacheKey({ tenantId: scope.tenantId, sessionId: scope.sessionId }, `url:${block.url}`);
}

export interface BudgetProviderMediaOptions {
  /** Item and byte budgets; defaults are `DEFAULT_MAX_MEDIA_ITEMS_PER_REQUEST` and `DEFAULT_MAX_MEDIA_REQUEST_BYTES`. */
  readonly bounds?: Pick<MediaContentBounds, "maxItems" | "maxRequestBytes">;
}

/**
 * Fits a request's media into its budget by replacing the oldest media blocks (any role,
 * tool results included) with a one-line text note, in steps of `max(1, floor(maxItems / 4))`
 * blocks, so the omitted set only changes when the history grows by another step and the cached
 * prefix changes once per step, not once per turn. Returns `messages` itself when everything fits.
 * The result is a provider view: the caller's messages are not changed. Per-item checks
 * (`maxItemBytes`, MIME, URL fetch budget) still run in `resolveProviderMediaMessages`.
 */
export function budgetProviderMedia(messages: readonly Message[], options: BudgetProviderMediaOptions = {}): readonly Message[] {
  const maxItems = Math.max(0, options.bounds?.maxItems ?? DEFAULT_MAX_MEDIA_ITEMS_PER_REQUEST);
  const maxRequestBytes = options.bounds?.maxRequestBytes ?? DEFAULT_MAX_MEDIA_REQUEST_BYTES;
  const sizes: number[] = [];
  for (const message of messages) {
    for (const block of message.content) if (isMediaContentBlock(block)) sizes.push(estimateInlineMediaBytes(block));
  }
  let bytes = sizes.reduce((sum, size) => sum + size, 0);
  if (sizes.length <= maxItems && bytes <= maxRequestBytes) return messages;

  const step = Math.max(1, Math.floor(maxItems / 4));
  let omit = 0;
  while (omit < sizes.length && (sizes.length - omit > maxItems || bytes > maxRequestBytes)) {
    const next = Math.min(sizes.length, omit + step);
    for (let index = omit; index < next; index += 1) bytes -= sizes[index]!;
    omit = next;
  }

  let seen = 0;
  return messages.map((message) => {
    if (seen >= omit || !message.content.some(isMediaContentBlock)) return message;
    const content = message.content.map((block): ContentBlock => {
      if (!isMediaContentBlock(block) || seen >= omit) return block;
      seen += 1;
      return { type: "text", text: `[${block.type} omitted: older than this request's media budget]` };
    });
    return { ...message, content } as Message;
  });
}

function isMediaContentBlock(block: ContentBlock): block is MediaContentBlock {
  return contentBlockInputModality(block) !== undefined;
}

export function defaultProviderFilename(block: MediaContentBlock, fallback: string): string {
  if ("name" in block && block.name) return block.name;
  if (block.type === "document") return "document.pdf";
  if (block.type === "audio") return `audio.${audioFormatExtension(declaredMediaType(block))}`;
  return fallback;
}

function audioFormatExtension(mediaType: string): string {
  const normalized = mediaType.toLowerCase();
  if (normalized.includes("wav")) return "wav";
  if (normalized.includes("mpeg") || normalized.includes("mp3")) return "mp3";
  if (normalized.includes("ogg")) return "ogg";
  if (normalized.includes("flac")) return "flac";
  if (normalized.includes("webm")) return "webm";
  if (normalized.includes("m4a") || normalized.includes("mp4")) return "m4a";
  return "wav";
}

function declaredMediaType(block: MediaContentBlock): string {
  if ("mediaType" in block && block.mediaType) return block.mediaType;
  if (block.type === "image" && block.mimeType) return block.mimeType;
  return "application/octet-stream";
}

export const DEFAULT_PROVIDER_MEDIA_ITEM_BYTES = DEFAULT_MAX_MEDIA_ITEM_BYTES;

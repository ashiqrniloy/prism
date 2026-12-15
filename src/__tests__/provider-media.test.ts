import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { MediaUrlRequest } from "../content.js";
import { MediaContentError } from "../content.js";
import type { ImageContent, Message, ModelConfig } from "../contracts.js";
import { anthropicMessagesBody } from "../provider-kit/codecs/anthropic-messages.js";
import {
  bytesToBase64,
  createBoundedUploadCache,
  createProviderMediaCache,
  isPdfMediaType,
  mediaFingerprint,
  providerUploadCacheKey,
  rejectProviderMediaBlock,
  resolveProviderMediaMessages,
  serializePdfDocumentWireBlock,
} from "../provider-kit/media.js";

describe("provider media primitives", () => {
  it("serializes Anthropic PDF documents and rejects non-pdf", () => {
    assert.deepEqual(
      serializePdfDocumentWireBlock({
        mediaType: "application/pdf",
        data: "abc",
        title: "report.pdf",
      }),
      {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "abc" },
        title: "report.pdf",
      },
    );
    assert.throws(() => serializePdfDocumentWireBlock({ mediaType: "text/plain", data: "abc" }), /application\/pdf/);
  });

  it("bounded upload cache evicts oldest entries", () => {
    const cache = createBoundedUploadCache<string>(2);
    cache.set("a", "1");
    cache.set("b", "2");
    cache.set("c", "3");
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("b"), "2");
    assert.equal(cache.get("c"), "3");
  });

  it("scopes upload cache keys by session and fingerprint", () => {
    const bytes = Uint8Array.from([1, 2, 3]);
    const fingerprint = mediaFingerprint("application/pdf", bytes, "report.pdf");
    assert.match(providerUploadCacheKey({ sessionId: "s1" }, fingerprint), /^s1:/);
    assert.equal(bytesToBase64(bytes), Buffer.from(bytes).toString("base64"));
    assert.equal(isPdfMediaType("application/pdf"), true);
  });

  it("rejectProviderMediaBlock throws for undeclared modalities", () => {
    const model = { provider: "demo", model: "text-only", capabilities: { input: ["text"] } };
    assert.throws(
      () => rejectProviderMediaBlock({ type: "audio", mediaType: "audio/wav", data: "abc" }, model.capabilities ?? {}, model),
      /does not support audio input/,
    );
  });
});

// Plan 257 Task 10: media blocks are resolved once per session.
const PNG = (marker: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, marker]);
const model: ModelConfig = { provider: "demo", model: "vision" };
const user = (...content: ImageContent[]): Message => ({ role: "user", content });
const urlImage = (url: string): ImageContent => ({ type: "image", mimeType: "image/png", url });
const resolveHostname = async () => [{ address: "93.184.216.34", family: 4 as const }];

function countingTransport(bytesFor: (request: MediaUrlRequest, call: number) => Uint8Array = () => PNG(1)) {
  const calls: string[] = [];
  return {
    calls,
    requestUrl: async (request: MediaUrlRequest) => {
      calls.push(request.url.href);
      return bytesFor(request, calls.length);
    },
  };
}

describe("provider media cache", () => {
  it("data_block_is_decoded_once_across_requests", async () => {
    const block: ImageContent = { type: "image", mimeType: "image/png", data: bytesToBase64(PNG(7)) };
    const cache = createProviderMediaCache();
    const first = await resolveProviderMediaMessages([user(block)], model, { cache });
    const second = await resolveProviderMediaMessages([user(block)], model, { cache });
    // The same resolved bytes object: the block was not decoded again.
    assert.equal(second.get(block)!.bytes, first.get(block)!.bytes);
    assert.equal(cache.data.has(block), true);
    // Without a cache every request decodes again.
    const uncached = await resolveProviderMediaMessages([user(block)], model);
    assert.notEqual(uncached.get(block)!.bytes, first.get(block)!.bytes);
  });

  it("url_block_is_fetched_once_per_session", async () => {
    const cache = createProviderMediaCache();
    const transport = countingTransport();
    const options = { cache, scope: { sessionId: "s1" }, resolveHostname, requestUrl: transport.requestUrl };
    // A store re-read hands new block objects; the URL key still hits.
    await resolveProviderMediaMessages([user(urlImage("https://media.example.test/a.png"))], model, options);
    await resolveProviderMediaMessages([user(urlImage("https://media.example.test/a.png"))], model, options);
    assert.deepEqual(transport.calls, ["https://media.example.test/a.png"]);
  });

  it("changed_remote_image_keeps_the_first_bytes", async () => {
    const cache = createProviderMediaCache();
    const transport = countingTransport((_request, call) => PNG(call));
    const options = { cache, scope: { sessionId: "s1" }, resolveHostname, requestUrl: transport.requestUrl };
    const block = urlImage("https://media.example.test/live.png");
    const first = await resolveProviderMediaMessages([user(block)], model, options);
    const second = await resolveProviderMediaMessages([user(block)], model, options);
    assert.deepEqual([...second.get(block)!.bytes], [...PNG(1)]);
    assert.deepEqual(second.get(block)!.bytes, first.get(block)!.bytes);
  });

  it("url_cache_is_scoped_by_session", async () => {
    const cache = createProviderMediaCache();
    const transport = countingTransport();
    const block = urlImage("https://media.example.test/a.png");
    const base = { cache, resolveHostname, requestUrl: transport.requestUrl };
    await resolveProviderMediaMessages([user(block)], model, { ...base, scope: { sessionId: "s1" } });
    await resolveProviderMediaMessages([user(block)], model, { ...base, scope: { sessionId: "s2" } });
    assert.equal(transport.calls.length, 2);
    // Without a session id a URL entry is one request's scope.
    await resolveProviderMediaMessages([user(block)], model, base);
    await resolveProviderMediaMessages([user(block)], model, base);
    assert.equal(transport.calls.length, 4);
    assert.deepEqual(cache.urls.keys(), ["s1:url:https://media.example.test/a.png", "s2:url:https://media.example.test/a.png"]);
  });

  it("url_fetches_run_with_parallelism_4", async () => {
    let inFlight = 0;
    let peak = 0;
    const blocks = Array.from({ length: 7 }, (_, index) => urlImage(`https://media.example.test/${index}.png`));
    const data: ImageContent = { type: "image", mimeType: "image/png", data: bytesToBase64(PNG(99)) };
    const resolved = await resolveProviderMediaMessages([user(blocks[0]!, data, ...blocks.slice(1))], model, {
      resolveHostname,
      requestUrl: async ({ url }) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return PNG(Number(url.pathname.slice(1, -4)));
      },
    });
    assert.equal(peak, 4);
    // Results stay attached to their own blocks.
    for (const [index, block] of blocks.entries()) assert.equal(resolved.get(block)!.bytes[8], index);
    assert.equal(resolved.get(data)!.bytes[8], 99);
  });

  it("a failed URL fetch aborts the fetches still in flight", async () => {
    const aborted: string[] = [];
    const blocks = Array.from({ length: 4 }, (_, index) => urlImage(`https://media.example.test/${index}.png`));
    await assert.rejects(
      resolveProviderMediaMessages([user(...blocks)], model, {
        resolveHostname,
        requestUrl: async ({ url, signal }) => {
          if (url.pathname === "/0.png") throw new MediaContentError("fetch_failed", "boom");
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          aborted.push(url.pathname);
          throw signal.reason;
        },
      }),
      /boom/,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(aborted.length, 3);
  });

  it("aggregate_bounds_still_apply", async () => {
    const cache = createProviderMediaCache();
    const blocks = [0, 1, 2].map((marker): ImageContent => ({ type: "image", mimeType: "image/png", data: bytesToBase64(PNG(marker)) }));
    await resolveProviderMediaMessages([user(...blocks)], model, { cache });
    // Every block hits the cache; the request-wide bounds still run over the whole set.
    await assert.rejects(
      resolveProviderMediaMessages([user(...blocks)], model, { cache, bounds: { maxRequestBytes: 20 } }),
      (error: unknown) => error instanceof MediaContentError && error.code === "request_too_large",
    );
    await assert.rejects(
      resolveProviderMediaMessages([user(...blocks)], model, { cache, bounds: { maxItems: 2 } }),
      (error: unknown) => error instanceof MediaContentError && error.code === "too_many_items",
    );
    const remote = urlImage("https://media.example.test/big.png");
    const urlCache = { cache, scope: { sessionId: "s1" }, resolveHostname, requestUrl: async () => PNG(1) };
    await resolveProviderMediaMessages([user(remote)], model, urlCache);
    await assert.rejects(
      resolveProviderMediaMessages([user(remote)], model, { ...urlCache, bounds: { maxItemBytes: 4 } }),
      (error: unknown) => error instanceof MediaContentError && error.code === "item_too_large",
    );
  });

  it("the Messages codec resolves through the route's media cache", async () => {
    const block: ImageContent = { type: "image", mimeType: "image/png", data: bytesToBase64(PNG(3)) };
    const mediaCache = createProviderMediaCache();
    await anthropicMessagesBody({ model, messages: [user(block)], options: { sessionId: "s1" } }, { mediaCache });
    assert.equal(mediaCache.data.has(block), true);
  });
});

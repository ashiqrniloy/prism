import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  type ContentBlock,
  createAgent,
  definePackage,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolResult,
} from "@arnilo/prism";
import { mockProvider, providerDone, providerToolCall, toolCallContent } from "@arnilo/prism/testing";
import type { McpToolBridge } from "@arnilo/prism-extensions/mcp";
import { type ComputerUseLinuxToolsOptions, createComputerUseLinuxTools } from "../create.js";
import toolsComputerUse, { type ComputerUseDownscale } from "../index.js";

const LIMIT = 2_000;
const DEVICE = { enabled: true, requireApproval: true, sandbox: "test-desktop", limits: { maxChunkBytes: LIMIT } } as const;
const RUN_LIMITS = { maxTurns: 8, maxToolCalls: 20 } as const;
/** 3,000 bytes, over the limit before and after base64. */
const SHOT = new Uint8Array(3_000).fill(7);
const IMAGE_BLOCK: ContentBlock = { type: "image", mimeType: "image/png", data: Buffer.from(SHOT).toString("base64") };
const META_BLOCK: ContentBlock = { type: "text", text: "width=1920 height=1080" };

function screenshotTool(content: readonly ContentBlock[], rest: Partial<ToolResult> = {}): ToolDefinition {
  return {
    name: "screenshot",
    parameters: { type: "object", additionalProperties: true },
    execute: async (_args, ctx) => ({ toolCallId: ctx.toolCallId, name: "screenshot", content, ...rest }),
  };
}

function bridge(tool: ToolDefinition): McpToolBridge {
  return { tools: [tool], refresh: async () => {}, close: async () => {} };
}

function context(signal?: AbortSignal): ToolExecutionContext {
  return { sessionId: "s", runId: "r", toolCallId: "t1", ...(signal === undefined ? {} : { signal }) };
}

async function take(
  tool: ToolDefinition,
  downscale: ComputerUseDownscale | undefined,
  options: Partial<ComputerUseLinuxToolsOptions> = {},
  signal?: AbortSignal,
): Promise<ToolResult> {
  const desktop = await createComputerUseLinuxTools({
    platform: "linux",
    device: { kind: "desktop-control", ...DEVICE },
    runLimits: RUN_LIMITS,
    connect: async () => bridge(tool),
    ...(downscale === undefined ? {} : { downscale }),
    ...options,
  });
  const [screenshot] = desktop.tools;
  assert.ok(screenshot);
  return screenshot.execute({}, context(signal));
}

function assertMarker(result: ToolResult): void {
  assert.deepEqual(result.content, [{ type: "text", text: "dropped_oversize" }]);
  assert.equal((result.value as { marker: string }).marker, "dropped_oversize");
  assert.equal(result.metadata?.device, "dropped_oversize");
  assert.equal(result.metadata?.trust, "untrusted_external");
  assert.equal(result.metadata?.downscaled, undefined);
}

function sentBytes(result: ToolResult): number {
  return Buffer.byteLength(JSON.stringify({ content: result.content, value: result.value }), "utf8");
}

describe("computer-use downscale hook", () => {
  it("oversized_screenshot_is_downscaled_by_the_hook", async () => {
    const calls: Array<{ bytes: Uint8Array; mimeType: string; maxBytes: number }> = [];
    const small = new Uint8Array(900).fill(9);
    const result = await take(
      screenshotTool([META_BLOCK, IMAGE_BLOCK], { value: { scale: 1 }, metadata: { mcp: { server: "x" } } }),
      async (image, maxBytes) => {
        calls.push({ ...image, maxBytes });
        return { bytes: small, mimeType: "image/jpeg" };
      },
    );
    assert.equal(calls.length, 1);
    assert.deepEqual(new Uint8Array(calls[0].bytes), SHOT);
    assert.equal(calls[0].mimeType, "image/png");
    assert.deepEqual(result.content, [
      META_BLOCK,
      { type: "image", mimeType: "image/jpeg", data: Buffer.from(small).toString("base64") },
      {
        type: "text",
        text: "Image reduced by the host from 3000 to 900 bytes; coordinates refer to the original width and height.",
      },
    ]);
    assert.deepEqual(result.value, { scale: 1 });
    assert.deepEqual(result.metadata, {
      mcp: { server: "x" },
      downscaled: { fromBytes: 3_000, toBytes: 900 },
      trust: "untrusted_external",
    });
  });

  it("hook_limit_is_decoded_bytes_and_a_result_at_it_is_accepted", async () => {
    let limit = 0;
    const result = await take(screenshotTool([META_BLOCK, IMAGE_BLOCK], { value: { scale: 1 } }), async (_image, maxBytes) => {
      limit = maxBytes;
      return { bytes: new Uint8Array(maxBytes), mimeType: "image/jpeg" };
    });
    assert.deepEqual(result.metadata?.downscaled, { fromBytes: 3_000, toBytes: limit });
    assert.ok(sentBytes(result) <= LIMIT, `sent ${sentBytes(result)}`);
    assert.ok(sentBytes(result) > LIMIT - 16, "the limit leaves no room unused");
  });

  it("a_screenshot_within_the_limit_does_not_reach_the_hook", async () => {
    let calls = 0;
    const content: ContentBlock[] = [{ type: "image", mimeType: "image/png", data: "AAAA" }];
    const result = await take(screenshotTool(content), async (image) => {
      calls += 1;
      return image;
    });
    assert.deepEqual(result.content, content);
    assert.equal(calls, 0);
  });

  it("no_hook_returns_the_marker", async () => {
    assertMarker(await take(screenshotTool([IMAGE_BLOCK]), undefined));
  });

  it("hook_failure_returns_the_marker", async () => {
    const failures: ComputerUseDownscale[] = [
      async () => {
        throw new Error("codec failed");
      },
      () => {
        throw new Error("codec failed synchronously");
      },
    ];
    for (const downscale of failures) assertMarker(await take(screenshotTool([IMAGE_BLOCK]), downscale));
  });

  it("a_malformed_hook_result_returns_the_marker", async () => {
    const outputs: unknown[] = [
      undefined,
      {},
      { bytes: new Uint8Array(0), mimeType: "image/png" },
      { bytes: "AAAA", mimeType: "image/png" },
      { bytes: new Uint8Array(3), mimeType: "text/html" },
      { bytes: new Uint8Array(3), mimeType: "image/svg+xml" },
      { bytes: new Uint8Array(3) },
    ];
    for (const output of outputs) {
      assertMarker(await take(screenshotTool([IMAGE_BLOCK]), (async () => output) as unknown as ComputerUseDownscale));
    }
  });

  it("still_oversized_result_returns_the_marker", async () => {
    let calls = 0;
    const result = await take(screenshotTool([IMAGE_BLOCK]), async (_image, maxBytes) => {
      calls += 1;
      return { bytes: new Uint8Array(maxBytes + 3), mimeType: "image/jpeg" };
    });
    assertMarker(result);
    assert.equal(calls, 1, "the hook is asked once");
  });

  it("oversized_result_without_an_image_skips_the_hook", async () => {
    let calls = 0;
    const hook: ComputerUseDownscale = async () => {
      calls += 1;
      return { bytes: new Uint8Array(3), mimeType: "image/png" };
    };
    const long: ContentBlock = { type: "text", text: "x".repeat(LIMIT) };
    // No image, two images, an image given by URL, and text that leaves no room for any image.
    for (const content of [
      [long],
      [IMAGE_BLOCK, IMAGE_BLOCK],
      [long, { type: "image", url: "https://x.test/a.png" }],
      [long, IMAGE_BLOCK],
    ]) {
      assertMarker(await take(screenshotTool(content as ContentBlock[]), hook));
    }
    assert.equal(calls, 0);
  });

  it("the_reduced_result_is_redacted", async () => {
    const result = await take(
      screenshotTool([{ type: "text", text: "title SECRET" }, IMAGE_BLOCK]),
      async () => ({ bytes: new Uint8Array(3), mimeType: "image/png" }),
      { redactor: { redact: (value) => JSON.parse(JSON.stringify(value).replaceAll("SECRET", "[REDACTED]")) } },
    );
    assert.deepEqual(result.content?.[0], { type: "text", text: "title [REDACTED]" });
    assert.equal(result.metadata?.trust, "untrusted_external");
  });

  it("abort_during_the_hook_rejects", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const pending = take(
      screenshotTool([IMAGE_BLOCK]),
      // Ignores its signal: the call must still end.
      (_image, _maxBytes, signal) => {
        seen = signal;
        setTimeout(() => controller.abort(new Error("run cancelled")), 5);
        return new Promise(() => {});
      },
      {},
      controller.signal,
    );
    await assert.rejects(pending, /run cancelled/);
    assert.equal(seen, controller.signal);
  });

  it("abort_before_the_hook_rejects_without_calling_it", async () => {
    const controller = new AbortController();
    const shot = screenshotTool([IMAGE_BLOCK]);
    let calls = 0;
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      const pending = take(
        // The run is cancelled, but the binary still answers.
        {
          ...shot,
          execute: (args, ctx) => {
            controller.abort(new Error("run cancelled"));
            return shot.execute(args, ctx);
          },
        },
        async (_image, _maxBytes, signal) => {
          calls += 1;
          signal?.throwIfAborted();
          return { bytes: new Uint8Array(30), mimeType: "image/jpeg" };
        },
        {},
        controller.signal,
      );
      await assert.rejects(pending, /run cancelled/);
      await new Promise((resolve) => setTimeout(resolve, 5));
    } finally {
      process.off("unhandledRejection", record);
    }
    assert.equal(calls, 0);
    assert.deepEqual(unhandled, []);
  });

  it("a_hook_that_fails_as_the_run_is_cancelled_leaves_no_unhandled_rejection", async () => {
    const controller = new AbortController();
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      const pending = take(
        screenshotTool([IMAGE_BLOCK]),
        () => {
          controller.abort(new Error("run cancelled"));
          throw new Error("codec stopped");
        },
        {},
        controller.signal,
      );
      await assert.rejects(pending, /run cancelled/);
      await new Promise((resolve) => setTimeout(resolve, 5));
    } finally {
      process.off("unhandledRejection", record);
    }
    assert.deepEqual(unhandled, []);
  });

  it("a_package_supplies_the_hook_as_a_service", async () => {
    let calls = 0;
    const hook: ComputerUseDownscale = async () => {
      calls += 1;
      return { bytes: new Uint8Array(30), mimeType: "image/jpeg" };
    };
    const host = definePackage<Record<string, never>>({
      name: "test-host-image-codec",
      version: "0.0.0",
      requires: { api: 3 },
      setup: (prism) => {
        prism.services.provide("computer-use.mcp", async () => bridge(screenshotTool([IMAGE_BLOCK])));
        prism.services.provide("computer-use.downscale", hook);
      },
    });
    const agent = await createAgent({
      model: { provider: "mock", model: "m" },
      packages: [
        mockProvider([[providerToolCall(toolCallContent("c1", "screenshot", {})), providerDone()], [providerDone()]], { id: "mock" }),
        host,
        toolsComputerUse({ command: process.execPath, device: DEVICE, runLimits: RUN_LIMITS }),
      ],
    });
    try {
      const session = await agent.session({ id: "computer-use-downscale", create: true });
      await session.run("look at the screen");
      await session.close();
      const entries = JSON.stringify(await session.entries());
      assert.equal(calls, 1);
      assert.match(entries, /Image reduced by the host from 3000 to 30 bytes/);
      assert.doesNotMatch(entries, /dropped_oversize/);
    } finally {
      await agent.dispose();
    }
  });
});

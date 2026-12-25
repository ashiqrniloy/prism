// Image format, width limit and the smaller retries of the screenshot action.
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { ToolExecutionContext } from "@arnilo/prism";
import { readImageSize } from "../image-size.js";
import { type BrowserActRequest, type CreateBrowserManagerOptions, createBrowserManager, createBrowserTools } from "../index.js";
import { FakeBrowser, type FakeContext, type FakePage, fakeImage } from "./fake-playwright.js";

const owner = { sessionId: "s", runId: "r" };

async function setup(options: Partial<CreateBrowserManagerOptions> = {}) {
  const browser = new FakeBrowser();
  const manager = createBrowserManager({
    browser,
    networkPolicy: { requireContainedProxy: false },
    ...options,
    limits: { closeGraceMs: 20, ...options.limits },
  });
  await manager.open(owner);
  const context = browser.contexts[0] as FakeContext;
  const page = context.pages()[0] as unknown as FakePage;
  const playwright: unknown[] = [];
  page.screenshotHook = (asked) => {
    playwright.push(asked);
    return fakeImage(asked.type ?? "png", page.layout.width, page.layout.height);
  };
  const shoot = (request: Omit<BrowserActRequest, "action"> = {}) => manager.act(owner, { action: "screenshot", ...request });
  const cdpCaptures = () =>
    (context.cdpSessions.get(page)?.sent ?? []).filter(({ method }) => method === "Page.captureScreenshot").map(({ params }) => params);
  return { manager, context, page, shoot, playwright, cdpCaptures };
}

describe("format and quality", () => {
  it("jpeg_screenshot_has_jpeg_mime_and_dimensions", async () => {
    const { manager, shoot, playwright, cdpCaptures } = await setup();
    const { image } = await shoot({ format: "jpeg", quality: 70 });
    assert.equal(image?.mimeType, "image/jpeg");
    assert.deepEqual([image?.metadata?.width, image?.metadata?.height, image?.metadata?.downscaled], [1280, 720, undefined]);
    await shoot({ format: "jpeg" });
    const png = await shoot();
    assert.equal(png.image?.mimeType, "image/png");
    assert.deepEqual(
      (playwright as { type: string; quality?: number }[]).map(({ type, quality }) => [type, quality]),
      [
        ["jpeg", 70],
        ["jpeg", 80],
        ["png", undefined],
      ],
    );
    assert.equal(cdpCaptures().length, 0, "Playwright takes a picture without maxWidth");
    await manager.close();
  });

  it("jpeg_dimensions_count_for_the_megapixel_cap", async () => {
    const { manager, page, shoot } = await setup({ limits: { maxScreenshotMegapixels: 1 } });
    page.screenshotHook = () => fakeImage("jpeg", 2_000, 1_000);
    await assert.rejects(shoot({ format: "jpeg" }), /maxScreenshotMegapixels 1/);
    await manager.close();
  });

  it("wrong_options_are_refused_before_queueing", async () => {
    const { manager, page, shoot } = await setup({ limits: { maxActions: 1 }, screenshot: { quality: 50 } });
    const input = { code: "ERR_PRISM_BROWSER_INPUT" };
    await assert.rejects(shoot({ quality: 70 }), /quality needs format jpeg/);
    await assert.rejects(shoot({ format: "png", quality: 70 }), input);
    for (const quality of [0, 101, 1.5]) await assert.rejects(shoot({ format: "jpeg", quality }), input);
    for (const maxWidth of [0, -1, 1.5]) await assert.rejects(shoot({ maxWidth }), input);
    assert.equal(page.actions.length, 0);
    // The host's default quality does not get in the way of a PNG.
    assert.equal((await shoot()).image?.mimeType, "image/png");
    await manager.close();
    assert.throws(() => createBrowserManager({ browser: new FakeBrowser(), screenshot: { quality: 0 } }), input);
  });

  it("the_hosts_defaults_apply_and_a_call_wins", async () => {
    const { manager, shoot, playwright, cdpCaptures } = await setup({ screenshot: { format: "jpeg", quality: 55, maxWidth: 640 } });
    const byDefault = await shoot();
    assert.deepEqual([byDefault.image?.mimeType, byDefault.image?.metadata?.width], ["image/jpeg", 640]);
    assert.equal(cdpCaptures().at(-1)?.quality, 55);
    const asked = await shoot({ format: "png", maxWidth: 320 });
    assert.deepEqual([asked.image?.mimeType, asked.image?.metadata?.width], ["image/png", 320]);
    assert.equal(playwright.length, 0);
    await manager.close();
  });
});

describe("maxWidth", () => {
  it("max_width_uses_cdp_clip_scale", async () => {
    const { manager, page, shoot, playwright, cdpCaptures } = await setup();
    page.layout = { ...page.layout, pageX: 5, pageY: 100 };
    const { image } = await shoot({ format: "jpeg", quality: 70, maxWidth: 320 });
    assert.deepEqual(cdpCaptures().at(-1), {
      format: "jpeg",
      quality: 70,
      clip: { x: 5, y: 100, width: 1280, height: 720, scale: 0.25 },
      captureBeyondViewport: false,
    });
    assert.deepEqual([image?.metadata?.width, image?.metadata?.height, image?.metadata?.downscaled], [320, 180, true]);
    assert.equal(playwright.length, 0);
    await manager.close();
  });

  it("the_image_is_never_wider_and_never_upscaled", async () => {
    const { manager, page, shoot } = await setup({ limits: { maxScreenshots: 100, maxActions: 200 } });
    for (const pixelRatio of [1, 1.25, 2, 2.625]) {
      page.layout = { ...page.layout, width: 1283, pixelRatio };
      for (const maxWidth of [3, 101, 777, 1280, 1283, 5_000]) {
        const { image } = await shoot({ maxWidth });
        const native = Math.round(1283 * pixelRatio);
        assert.equal(image?.metadata?.width, Math.min(maxWidth, native), `ratio ${pixelRatio}, maxWidth ${maxWidth}`);
        assert.equal(image?.metadata?.downscaled, maxWidth < native ? true : undefined);
      }
    }
    await manager.close();
  });

  it("full_page_and_clip_use_the_right_coordinates", async () => {
    const { manager, page, shoot, cdpCaptures } = await setup();
    page.layout = { ...page.layout, pageX: 0, pageY: 500, contentWidth: 2_000, contentHeight: 3_000 };
    const last = () => cdpCaptures().at(-1) as { clip: object; captureBeyondViewport: boolean };
    await shoot({ maxWidth: 500, fullPage: true });
    assert.deepEqual(last(), {
      format: "png",
      clip: { x: 0, y: 0, width: 2_000, height: 3_000, scale: 0.25 },
      captureBeyondViewport: true,
    });
    // A clip counts from the viewport's corner, and is cut to the viewport.
    await shoot({ maxWidth: 100, clip: { x: 1_080, y: 20, width: 400, height: 50 } });
    assert.deepEqual(last().clip, { x: 1_080, y: 520, width: 200, height: 50, scale: 0.5 });
    // With fullPage it counts from the document's.
    await shoot({ maxWidth: 100, fullPage: true, clip: { x: 1_900, y: 20, width: 400, height: 50 } });
    assert.deepEqual(last().clip, { x: 1_900, y: 20, width: 100, height: 50, scale: 1 });
    await assert.rejects(shoot({ maxWidth: 100, clip: { x: 3_000, y: 0, width: 10, height: 10 } }), /clip is outside the page/);
    // A mobile page shown at a quarter of its size: 390 screen pixels show 1560 page pixels.
    page.layout = { ...page.layout, width: 390, height: 844, pageY: 0, scale: 0.25 };
    await shoot({ maxWidth: 195 });
    assert.deepEqual(last().clip, { x: 0, y: 0, width: 1_560, height: 3_376, scale: 0.125 });
    await manager.close();
  });

  it("without_cdp_max_width_is_reported_not_applied", async () => {
    for (const how of ["mode off", "no CDP"]) {
      const { manager, context, shoot, playwright } = await setup(how === "mode off" ? { cdp: { mode: "off" } } : {});
      if (how === "no CDP") Object.assign(context, { newCDPSession: undefined });
      const { image } = await shoot({ maxWidth: 320 });
      assert.equal(image?.metadata?.downscaled, false);
      assert.equal(image?.metadata?.width, 1280);
      assert.equal((playwright[0] as { scale?: string }).scale, "css");
      const act = createBrowserTools({ manager }).find(({ name }) => name === "browser_act");
      const result = await act?.execute({ action: "screenshot", maxWidth: 320 }, { ...owner, toolCallId: "c" } as ToolExecutionContext);
      assert.match(JSON.stringify(result?.content?.filter(({ type }) => type === "text")), /maxWidth was not applied/);
      await manager.close();
    }
  });

  it("a_huge_or_empty_capture_is_refused_before_it_is_taken", async () => {
    const { manager, page, shoot, cdpCaptures } = await setup({ limits: { maxScreenshotMegapixels: 1 } });
    page.layout = { ...page.layout, contentHeight: 100_000 };
    await assert.rejects(shoot({ maxWidth: 1_000, fullPage: true }), /maxScreenshotMegapixels 1/);
    // Only the strip that measures the width.
    assert.deepEqual(
      cdpCaptures().map((params) => (params as { clip: { height: number } }).clip.height),
      [4],
    );
    // Chromium hangs on a picture that rounds to nothing.
    await assert.rejects(shoot({ maxWidth: 1, clip: { x: 0, y: 0, width: 1_000, height: 1 } }), /less than one pixel/);
    await assert.rejects(shoot({ maxWidth: 10, clip: { x: 0, y: 0, width: 0.1, height: 10 } }), /less than one pixel/);
    await manager.close();
  });

  it("a_page_that_does_not_answer_ends_at_the_deadline", async () => {
    const { manager, context, page, shoot } = await setup({ limits: { actionTimeoutMs: 30 } });
    await shoot({ maxWidth: 100 });
    context.cdpSessions.get(page)?.hang.add("Page.getLayoutMetrics");
    await assert.rejects(shoot({ maxWidth: 100 }), { code: "ERR_PRISM_BROWSER_TIMEOUT" });
    await manager.close();
  });
});

describe("a picture over the byte cap", () => {
  const limits = { maxScreenshotBytes: 1_000 };

  it("over_cap_capture_retries_smaller_then_refuses", async () => {
    const { manager, page, shoot, playwright, cdpCaptures } = await setup({ limits });
    // PNG too big; JPEG at 60 too big; half the width fits.
    page.screenshotHook = (asked) => {
      playwright.push(asked);
      return fakeImage(asked.type ?? "png", 1280, 720, 5_000);
    };
    page.cdpImageBytes = ({ width }) => (width <= 640 ? 900 : 5_000);
    const { image } = await shoot();
    assert.deepEqual(
      (playwright as { type: string; quality?: number }[]).map(({ type, quality }) => [type, quality]),
      [
        ["png", undefined],
        ["jpeg", 60],
      ],
    );
    const { format, quality, clip } = cdpCaptures().at(-1) as { format: string; quality: number; clip: { scale: number } };
    assert.deepEqual([format, quality, clip.scale], ["jpeg", 60, 0.5]);
    assert.deepEqual([image?.mimeType, image?.metadata?.width, image?.metadata?.downscaled], ["image/jpeg", 640, true]);

    page.cdpImageBytes = () => 5_000;
    playwright.length = 0;
    const before = cdpCaptures().length;
    await assert.rejects(shoot(), { code: "ERR_PRISM_BROWSER_LIMIT", message: "screenshot exceeds maxScreenshotBytes 1000" });
    assert.equal(playwright.length, 2);
    assert.equal(cdpCaptures().length - before, 2, "the measuring strip and one picture: no fourth");
    await manager.close();
  });

  it("the_retry_halves_max_width", async () => {
    const { manager, page, shoot } = await setup({ limits });
    page.cdpImageBytes = ({ width, format }) => (width <= 400 && format === "jpeg" ? 900 : 5_000);
    const { image } = await shoot({ maxWidth: 800 });
    assert.equal(image?.metadata?.width, 400);
    await manager.close();
  });

  it("a_coarse_jpeg_is_not_taken_twice", async () => {
    const { manager, page, shoot, playwright } = await setup({ limits });
    page.screenshotHook = (asked) => {
      playwright.push(asked);
      return fakeImage("jpeg", 1280, 720, 5_000);
    };
    assert.equal((await shoot({ format: "jpeg", quality: 40 })).image?.metadata?.width, 640);
    assert.equal(playwright.length, 1);
    await manager.close();
  });

  it("every_retry_counts_toward_max_screenshots", async () => {
    const { manager, page, shoot, playwright } = await setup({ limits: { ...limits, maxScreenshots: 4 } });
    page.screenshotHook = (asked) => {
      playwright.push(asked);
      return fakeImage(asked.type ?? "png", 1280, 720, 5_000);
    };
    await shoot();
    // One of four is left: the first picture takes it and nothing is retried.
    await assert.rejects(shoot(), /maxScreenshots 4 leaves no smaller retry/);
    assert.equal(playwright.length, 3);
    await assert.rejects(shoot(), /maxScreenshots 4 exceeded/);
    await manager.close();
  });

  it("without_cdp_the_ladder_ends_at_jpeg", async () => {
    const { manager, page, shoot, playwright } = await setup({ limits, cdp: { mode: "off" } });
    page.screenshotHook = (asked) => {
      playwright.push(asked);
      return fakeImage(asked.type ?? "png", 1280, 720, 5_000);
    };
    await assert.rejects(shoot(), { code: "ERR_PRISM_BROWSER_LIMIT" });
    assert.equal(playwright.length, 2);
    await manager.close();
  });
});

describe("readImageSize", () => {
  const bytes = (...values: number[]) => Buffer.from(values);
  const sof = (marker: number) => [0xff, marker, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x03];

  it("finds_the_frame_header_behind_other_segments", () => {
    for (const marker of [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]) {
      assert.deepEqual(readImageSize(bytes(0xff, 0xd8, ...sof(marker))), { width: 1280, height: 720 });
    }
    // APP0, a DHT whose marker lies among the frame headers, and fill bytes.
    const app0 = [0xff, 0xe0, 0x00, 0x04, 0x01, 0x02];
    const dht = [0xff, 0xc4, 0x00, 0x09, 0x08, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
    assert.deepEqual(readImageSize(bytes(0xff, 0xd8, ...app0, ...dht, 0xff, 0xff, ...sof(0xc2))), { width: 1280, height: 720 });
  });

  it("gives_undefined_for_anything_broken", () => {
    const whole = bytes(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x01, 0x02, ...sof(0xc0));
    for (let end = 0; end < whole.length - 1; end += 1) assert.equal(readImageSize(whole.subarray(0, end)), undefined, `cut at ${end}`);
    const broken = [
      [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00, ...sof(0xc0)],
      [0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0x00],
      [0xff, 0xd8, 0xff, 0xda, 0x00, 0x02, ...sof(0xc0)],
      [0xff, 0xd8, ...sof(0xc4)],
      [0xff, 0xd8, ...sof(0xc8)],
      [0xff, 0xd8, ...sof(0xcc)],
      [0xff, 0xd8, 0x00, 0x00, 0x00, 0x00],
      Array.from({ length: 64 }, () => 0xff),
      [0xff, 0xd8, ...Array.from({ length: 64 }, () => 0xff)],
      [0x89, 0x50, 0x4e, 0x47],
    ];
    for (const values of broken) assert.equal(readImageSize(bytes(...values)), undefined);
  });
});

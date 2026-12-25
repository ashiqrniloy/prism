/**
 * Bounded screenshot capture returning Prism ImageContent. Playwright takes the picture, except when it must be
 * narrower than the page: then the browser renders it smaller over CDP. An image over `maxScreenshotBytes` is taken
 * again, at most twice, before it is refused.
 */
import type { ImageContent } from "@arnilo/prism";
import { withDeadline } from "./deadline.js";
import { BrowserError, foreignErrorText } from "./errors.js";
import { type ImageSize, readImageSize } from "./image-size.js";
import type { ResolvedBrowserLimits } from "./limits.js";
import type { BrowserScreenshotOptions, PlaywrightCdpSession, PlaywrightPage } from "./types.js";

export interface ScreenshotBudget {
  count: number;
}

export function createScreenshotBudget(): ScreenshotBudget {
  return { count: 0 };
}

export interface CaptureScreenshotOptions extends BrowserScreenshotOptions {
  readonly page: PlaywrightPage;
  readonly limits: ResolvedBrowserLimits;
  readonly budget: ScreenshotBudget;
  readonly fullPage?: boolean;
  /** In CSS pixels: of the viewport, or of the document with `fullPage`. */
  readonly clip?: { x: number; y: number; width: number; height: number };
  readonly signal?: AbortSignal;
  /** Opens the page's CDP session when an image must be scaled down; undefined when the browser has none. */
  readonly cdp?: () => Promise<PlaywrightCdpSession | undefined>;
}

export interface ScreenshotResult {
  readonly image: ImageContent;
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
  readonly megapixels?: number;
}

const DEFAULT_JPEG_QUALITY = 80;
const RETRY_JPEG_QUALITY = 60;

/** What one capture asks of the browser. */
interface Attempt {
  readonly format: "png" | "jpeg";
  readonly quality?: number;
  readonly maxWidth?: number;
  /** Render at half the width that `maxWidth` and the page would give. */
  readonly halved?: true;
}

interface Captured {
  readonly buffer: Buffer;
  readonly attempt: Attempt;
  readonly size: ImageSize | undefined;
  /** True: rendered smaller. False: `maxWidth` was asked for and could not be applied. */
  readonly downscaled?: boolean;
}

function inputError(message: string): BrowserError {
  return new BrowserError("ERR_PRISM_BROWSER_INPUT", message);
}

function limitError(message: string): BrowserError {
  return new BrowserError("ERR_PRISM_BROWSER_LIMIT", message);
}

function assertFinitePositive(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) throw inputError(`${name} must be a positive finite number`);
}

/** Checks the values, and that `quality` has a JPEG to apply to. */
export function assertScreenshotOptions({ format, quality, maxWidth }: BrowserScreenshotOptions): void {
  if (format !== undefined && format !== "png" && format !== "jpeg") throw inputError("screenshot format must be png or jpeg");
  if (quality !== undefined && !(Number.isInteger(quality) && quality >= 1 && quality <= 100)) {
    throw inputError("screenshot quality must be an integer from 1 to 100");
  }
  if (maxWidth !== undefined && !(Number.isSafeInteger(maxWidth) && maxWidth >= 1)) {
    throw inputError("screenshot maxWidth must be a positive integer");
  }
}

/** One call's options over the host's defaults. A default `quality` is left out for a PNG; one that was asked for is refused. */
export function resolveScreenshotOptions(
  asked: BrowserScreenshotOptions,
  defaults: BrowserScreenshotOptions = {},
): BrowserScreenshotOptions {
  assertScreenshotOptions(asked);
  const format = asked.format ?? defaults.format ?? "png";
  const maxWidth = asked.maxWidth ?? defaults.maxWidth;
  if (format === "png" && asked.quality !== undefined) throw inputError("screenshot quality needs format jpeg");
  const quality = asked.quality ?? defaults.quality;
  return {
    format,
    ...(format === "jpeg" && quality !== undefined ? { quality } : {}),
    ...(maxWidth === undefined ? {} : { maxWidth }),
  };
}

export async function captureBoundedScreenshot(options: CaptureScreenshotOptions): Promise<ScreenshotResult> {
  const { limits } = options;
  const { format = "png", quality, maxWidth } = resolveScreenshotOptions(options);
  assertScreenshotLeft(options);
  if (typeof options.page.screenshot !== "function") throw new BrowserError("ERR_PRISM_BROWSER", "Page.screenshot is unavailable");
  if (options.clip) assertClip(options.clip);

  const width = maxWidth === undefined ? {} : { maxWidth };
  const first: Attempt = format === "jpeg" ? { format, quality: quality ?? DEFAULT_JPEG_QUALITY, ...width } : { format, ...width };
  const captured = await capture(options, first);
  if (captured.buffer.byteLength <= limits.maxScreenshotBytes) return toResult(captured);

  let smaller = captured;
  // A JPEG that was already this coarse would only come out the same.
  if (first.quality === undefined || first.quality > RETRY_JPEG_QUALITY) {
    smaller = await captureAgain(options, { ...first, format: "jpeg", quality: RETRY_JPEG_QUALITY });
    if (smaller.buffer.byteLength <= limits.maxScreenshotBytes) return toResult(smaller);
  }
  if ((await options.cdp?.()) === undefined) throw overBytes(limits);
  smaller = await captureAgain(options, { ...smaller.attempt, halved: true });
  if (smaller.buffer.byteLength <= limits.maxScreenshotBytes) return toResult(smaller);
  throw overBytes(limits);
}

function overBytes(limits: ResolvedBrowserLimits): BrowserError {
  return limitError(`screenshot exceeds maxScreenshotBytes ${limits.maxScreenshotBytes}`);
}

function assertScreenshotLeft({ budget, limits, signal }: CaptureScreenshotOptions): void {
  if (budget.count >= limits.maxScreenshots) throw limitError(`maxScreenshots ${limits.maxScreenshots} exceeded`);
  if (signal?.aborted) throw new BrowserError("ERR_PRISM_BROWSER", "screenshot aborted");
}

async function captureAgain(options: CaptureScreenshotOptions, attempt: Attempt): Promise<Captured> {
  const { budget, limits } = options;
  if (budget.count >= limits.maxScreenshots) {
    throw limitError(
      `screenshot exceeds maxScreenshotBytes ${limits.maxScreenshotBytes}, and maxScreenshots ${limits.maxScreenshots} leaves no smaller retry`,
    );
  }
  assertScreenshotLeft(options);
  return capture(options, attempt);
}

/** Takes one picture and counts it. The megapixel cap holds for the bytes that came back, whatever was planned. */
async function capture(options: CaptureScreenshotOptions, attempt: Attempt): Promise<Captured> {
  const { budget, limits } = options;
  let taken: { readonly buffer: Buffer; readonly downscaled?: boolean };
  try {
    const cdp = attempt.maxWidth === undefined && attempt.halved === undefined ? undefined : await options.cdp?.();
    taken = cdp === undefined ? await captureWithPlaywright(options, attempt) : await captureScaled(options, attempt, cdp);
  } catch (error) {
    if (error instanceof BrowserError) throw error;
    throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "screenshot failed", foreignErrorText(error));
  }
  budget.count += 1;
  const size = readImageSize(taken.buffer);
  if (size !== undefined) assertMegapixels(size, limits, "screenshot");
  return { ...taken, attempt, size };
}

function assertClip(clip: ScreenshotRect): void {
  assertFinitePositive("clip.width", clip.width);
  assertFinitePositive("clip.height", clip.height);
  if (!Number.isFinite(clip.x) || !Number.isFinite(clip.y)) throw inputError("clip.x and clip.y must be finite numbers");
}

function assertMegapixels({ width, height }: ImageSize, limits: ResolvedBrowserLimits, what: string): void {
  if ((width * height) / 1_000_000 > limits.maxScreenshotMegapixels) {
    throw limitError(`${what} exceeds maxScreenshotMegapixels ${limits.maxScreenshotMegapixels}`);
  }
}

async function captureWithPlaywright(options: CaptureScreenshotOptions, attempt: Attempt) {
  const { page, clip, limits } = options;
  if (clip) assertMegapixels(clip, limits, "screenshot clip");
  const raw = await page.screenshot?.({
    type: attempt.format,
    ...(attempt.quality === undefined ? {} : { quality: attempt.quality }),
    fullPage: options.fullPage === true,
    ...(clip ? { clip } : {}),
    // One image pixel per CSS pixel is as narrow as Playwright can make it.
    ...(attempt.maxWidth === undefined ? {} : { scale: "css" as const }),
    timeout: limits.actionTimeoutMs,
  });
  if (raw === undefined) throw new BrowserError("ERR_PRISM_BROWSER", "Page.screenshot is unavailable");
  return { buffer: Buffer.isBuffer(raw) ? raw : Buffer.from(raw), ...(attempt.maxWidth === undefined ? {} : { downscaled: false }) };
}

interface ScreenshotRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The part of the page to take, in CSS pixels of the document, and the scale at which the browser shows it. */
interface CaptureArea {
  readonly rect: ScreenshotRect;
  readonly scale: number;
  readonly beyondViewport: boolean;
}

interface LayoutMetrics {
  readonly cssVisualViewport: {
    readonly pageX: number;
    readonly pageY: number;
    readonly clientWidth: number;
    readonly clientHeight: number;
    readonly scale: number;
  };
  readonly cssContentSize: { readonly width: number; readonly height: number };
}

/** Height in image pixels of the strip that measures the page's native width. */
const PROBE_PIXELS = 4;

/** `Page.captureScreenshot` with `clip.scale`, so that the browser renders the smaller image itself. */
async function captureScaled(options: CaptureScreenshotOptions, attempt: Attempt, cdp: PlaywrightCdpSession) {
  const { limits, signal } = options;
  const endsAt = Date.now() + limits.actionTimeoutMs;
  // CDP calls have no timeout of their own, and a page behind a dialog does not answer.
  const send = <T>(method: string, params?: Record<string, unknown>) =>
    withDeadline(cdp.send<T>(method, params), Math.max(1, endsAt - Date.now()), signal, (reason) =>
      reason === "abort"
        ? new BrowserError("ERR_PRISM_BROWSER", "screenshot aborted")
        : new BrowserError("ERR_PRISM_BROWSER_TIMEOUT", `the screenshot did not settle within ${limits.actionTimeoutMs} ms`),
    );
  const shoot = async (area: CaptureArea, rect: ScreenshotRect, scale: number, format: Attempt["format"], quality?: number) => {
    const { data } = await send<{ data: string }>("Page.captureScreenshot", {
      format,
      ...(quality === undefined ? {} : { quality }),
      clip: { ...rect, scale },
      captureBeyondViewport: area.beyondViewport,
    });
    return Buffer.from(data, "base64");
  };

  const area = captureArea(await send<LayoutMetrics>("Page.getLayoutMetrics"), options);
  const native = await nativeSize(area, (rect) => shoot(area, rect, area.scale, "png"));
  const factor = scaleFactor(native.width, attempt);
  const planned = { width: native.width * factor, height: native.height * factor };
  // Chromium never answers a capture that rounds to no pixels.
  if (planned.width < 1 || planned.height < 1) throw inputError("the screenshot would be less than one pixel wide or high");
  assertMegapixels(planned, limits, "screenshot");
  const buffer = await shoot(area, area.rect, area.scale * factor, attempt.format, attempt.quality);
  return { buffer, ...(factor < 1 ? { downscaled: true } : {}) };
}

/** Never above 1: a small page is not blown up. */
function scaleFactor(nativeWidth: number, { maxWidth, halved }: Attempt): number {
  const fitting = maxWidth === undefined ? 1 : Math.min(1, maxWidth / nativeWidth);
  return halved ? fitting / 2 : fitting;
}

/**
 * The image's size at scale 1. Neither the layout metrics nor `devicePixelRatio` tell it: the device scale factor counts
 * or not, depending on which CDP session set it. So a strip of the page is taken and measured.
 */
async function nativeSize({ rect, scale }: CaptureArea, shoot: (rect: ScreenshotRect) => Promise<Buffer>): Promise<ImageSize> {
  if (rect.width * scale < 1 || rect.height * scale < 1) throw inputError("the screenshot area is less than one pixel wide or high");
  const strip = await shoot({ ...rect, height: Math.min(rect.height, Math.ceil(PROBE_PIXELS / scale)) });
  const width = readImageSize(strip)?.width;
  if (!width) throw new BrowserError("ERR_PRISM_BROWSER_ARTIFACT", "screenshot failed: the browser returned no readable image");
  return { width, height: (rect.height * width) / rect.width };
}

function captureArea({ cssVisualViewport: view, cssContentSize }: LayoutMetrics, options: CaptureScreenshotOptions): CaptureArea {
  const { clip, fullPage } = options;
  if (fullPage) {
    const rect = clip ? intersect(clip, cssContentSize) : { x: 0, y: 0, width: cssContentSize.width, height: cssContentSize.height };
    return { rect, scale: 1, beyondViewport: true };
  }
  // A mobile page can be shown zoomed out: the window is then larger in document pixels than on the screen.
  const { scale } = view;
  const visible = clip
    ? intersect(clip, { width: view.clientWidth * scale, height: view.clientHeight * scale })
    : { x: 0, y: 0, width: view.clientWidth * scale, height: view.clientHeight * scale };
  const rect = {
    x: view.pageX + visible.x / scale,
    y: view.pageY + visible.y / scale,
    width: visible.width / scale,
    height: visible.height / scale,
  };
  return { rect, scale, beyondViewport: false };
}

function intersect(clip: ScreenshotRect, size: ImageSize): ScreenshotRect {
  const x = Math.max(0, clip.x);
  const y = Math.max(0, clip.y);
  const width = Math.min(clip.x + clip.width, size.width) - x;
  const height = Math.min(clip.y + clip.height, size.height) - y;
  if (width <= 0 || height <= 0) throw inputError("clip is outside the page");
  return { x, y, width, height };
}

function toResult({ buffer, attempt, size, downscaled }: Captured): ScreenshotResult {
  const image: ImageContent = {
    type: "image",
    mimeType: attempt.format === "jpeg" ? "image/jpeg" : "image/png",
    data: buffer.toString("base64"),
    metadata: {
      bytes: buffer.byteLength,
      ...size,
      ...(downscaled === undefined ? {} : { downscaled }),
      source: "browser_screenshot",
    },
  };
  return {
    image,
    bytes: buffer.byteLength,
    ...(size === undefined ? {} : { ...size, megapixels: (size.width * size.height) / 1_000_000 }),
  };
}

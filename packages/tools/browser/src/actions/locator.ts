import { BrowserError } from "../errors.js";
import { keysReleased, sendKey } from "../held-keys.js";
import { assertPressKey } from "../press-keys.js";
import { normalizeTarget, requireUniqueLocator } from "../targets.js";
import type { BrowserActionName, BrowserActRequest, BrowserActResult, PlaywrightLocator } from "../types.js";
import { fillFromVault } from "../vault.js";
import type { ActionContext, ActionHandler, BrowserSession, ManagedPage } from "./types.js";

async function withLocator(
  ctx: ActionContext,
  session: BrowserSession,
  request: BrowserActRequest,
  action: BrowserActionName,
  run: (unique: PlaywrightLocator, timeout: number) => Promise<void>,
  signal: AbortSignal | undefined,
  meta: { readonly resource?: string; readonly key?: string } = {},
): Promise<BrowserActResult> {
  const page = ctx.resolvePage(session, request.pageId);
  if (!request.target) {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", `${action} requires target`);
  }
  const target = normalizeTarget(request.target);
  if ("ref" in target && !request.snapshotId) {
    throw new BrowserError("ERR_PRISM_BROWSER_TARGET", "ref actions require snapshotId");
  }
  await keysReleased(page, ctx.limits.actionTimeoutMs, signal);
  const locator = await ctx.resolveTargetForAction(session, page.page, target, request.snapshotId);
  const unique = await requireUniqueLocator(locator, { timeoutMs: ctx.limits.actionTimeoutMs, signal });
  ctx.chargeAction(session);
  await ctx.maybeSideEffect(session, action, { pageId: page.pageId, ...meta });
  await run(unique, ctx.limits.actionTimeoutMs);
  ctx.invalidateSnapshot(session);
  return ctx.resultFor(session, action, page);
}

function requireText(text: unknown): string {
  if (typeof text !== "string") {
    throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "text is required");
  }
  return text;
}

export const click: ActionHandler = (ctx, session, request, signal) =>
  withLocator(ctx, session, request, "click", (unique, timeout) => unique.click({ timeout }), signal);

export const fill: ActionHandler = (ctx, session, request, signal) =>
  request.secret === undefined ? fillText(ctx, session, request, signal) : fillSecret(ctx, session, request, request.secret, signal);

const fillText: ActionHandler = (ctx, session, request, signal) =>
  withLocator(
    ctx,
    session,
    request,
    "fill",
    async (unique, timeout) => {
      const text = requireText(request.text);
      ctx.assertInputBytes(text);
      await unique.fill(text, { timeout });
    },
    signal,
  );

/** Types a vault secret. The result names the secret; the session's scrubber keeps the value out of every later one. */
async function fillSecret(
  ctx: ActionContext,
  session: BrowserSession,
  request: BrowserActRequest,
  name: string,
  signal: AbortSignal | undefined,
): Promise<BrowserActResult> {
  const { vault } = ctx;
  if (vault === undefined) throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "no secrets are configured");
  if (request.text !== undefined) throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "fill takes text or secret, not both");
  const entry = vault.entry(name);
  // Also right before the write: a call that ran past its deadline can still reach it, behind a later evaluate.
  const assertLive = () => {
    ctx.throwIfAborted(signal);
    if (session.closed) throw new BrowserError("ERR_PRISM_BROWSER_CLOSED", "the browser context closed during the fill");
    if (session.evaluated) {
      // A script left in the page could pass the value on in a form that no scrubber recognises.
      throw new BrowserError(
        "ERR_PRISM_BROWSER_POLICY",
        "browser_evaluate already ran in this browser context; call browser_close and browser_open before filling a secret",
      );
    }
  };
  assertLive();
  const result = await withLocator(
    ctx,
    session,
    request,
    "fill",
    (unique, timeoutMs) =>
      fillFromVault(unique, {
        vault,
        context: session.context,
        entry,
        owner: ctx.owner,
        call: ctx.call,
        secrets: session.secrets,
        timeoutMs,
        assertLive,
      }),
    signal,
    { resource: `secret:${name}` },
  );
  return { ...result, filledSecret: name };
}

export const type: ActionHandler = (ctx, session, request, signal) =>
  withLocator(
    ctx,
    session,
    request,
    "type",
    async (unique, timeout) => {
      const text = requireText(request.text);
      ctx.assertInputBytes(text);
      if (unique.pressSequentially) await unique.pressSequentially(text, { timeout });
      else if (unique.type) await unique.type(text, { timeout });
      else await unique.fill(text, { timeout });
    },
    signal,
  );

export const select: ActionHandler = (ctx, session, request, signal) =>
  withLocator(
    ctx,
    session,
    request,
    "select",
    async (unique, timeout) => {
      const values = request.values;
      if (!values || values.length === 0) {
        throw new BrowserError("ERR_PRISM_BROWSER_INPUT", "select requires values");
      }
      for (const v of values) ctx.assertInputBytes(v);
      await unique.selectOption([...values], { timeout });
    },
    signal,
  );

export const check: ActionHandler = (ctx, session, request, signal) =>
  withLocator(ctx, session, request, "check", (unique, timeout) => unique.check({ timeout }), signal);

export const uncheck: ActionHandler = (ctx, session, request, signal) =>
  withLocator(ctx, session, request, "uncheck", (unique, timeout) => unique.uncheck({ timeout }), signal);

/** Does not call the host's side-effect hook (`classifyBrowserOperation`), but a menu can open, so the refs go stale. */
export const hover: ActionHandler = (ctx, session, request, signal) =>
  withLocator(
    ctx,
    session,
    request,
    "hover",
    async (unique, timeout) => {
      if (!unique.hover) throw new BrowserError("ERR_PRISM_BROWSER", "Locator.hover is unavailable");
      await unique.hover({ timeout });
    },
    signal,
  );

/** Presses a key on the target, or on whatever has the focus. It can submit a form, so the page is checked like after a navigation. */
export const press: ActionHandler = async (ctx, session, request, signal) => {
  const key = assertPressKey(request.key);
  const page = ctx.resolvePage(session, request.pageId);
  const result =
    request.target === undefined
      ? await pressFocused(ctx, session, page, key, signal)
      : await withLocator(
          ctx,
          session,
          request,
          "press",
          async (unique, timeout) => {
            const press = unique.press?.bind(unique);
            if (!press) throw new BrowserError("ERR_PRISM_BROWSER", "Locator.press is unavailable");
            await sendKey(page, key, () => press(key, { timeout }));
          },
          signal,
          { key },
        );
  await ctx.assertPageWithinPolicy(session, page);
  return result;
};

/** `Keyboard.press` has no timeout of its own: a dialog can hold it, and the queue's deadline then ends the action. */
async function pressFocused(
  ctx: ActionContext,
  session: BrowserSession,
  page: ManagedPage,
  key: string,
  signal: AbortSignal | undefined,
): Promise<BrowserActResult> {
  const { keyboard } = page.page;
  if (!keyboard) throw new BrowserError("ERR_PRISM_BROWSER", "Page.keyboard is unavailable");
  await keysReleased(page, ctx.limits.actionTimeoutMs, signal);
  ctx.chargeAction(session);
  await ctx.maybeSideEffect(session, "press", { pageId: page.pageId, key });
  try {
    await sendKey(page, key, () => keyboard.press(key));
  } finally {
    ctx.invalidateSnapshot(session);
  }
  return ctx.resultFor(session, "press", page);
}

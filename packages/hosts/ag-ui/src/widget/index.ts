import { type AGUIEvent, EventType, type Interrupt } from "@ag-ui/core";
import { ignore } from "@arnilo/prism/util";
import type { CreateA2UiRendererOptions } from "../renderer/index.js";
import { el } from "./dom.js";
import { createComposer } from "./input.js";
import { type ApprovalAnswer, renderApprovals } from "./interrupts.js";
import { readEvents } from "./stream.js";
import { createRunSurfaces, type RunSurfaces } from "./surfaces.js";
import { createView, type PrismChatTheme } from "./view.js";

export type { PrismChatTheme } from "./view.js";

export interface PrismChatOptions {
  /** URL of the page's own `createAgUiHandler` route. */
  readonly endpoint: string;
  /** Called before every request; the value is sent as `Authorization: Bearer <token>` and not kept. */
  readonly getToken?: () => string | undefined | Promise<string | undefined>;
  /** Heading over the messages. */
  readonly title?: string;
  /** Default `auto`, which follows the browser. */
  readonly theme?: PrismChatTheme;
  /** The conversation to continue. Default: a random id for each mount. Earlier messages are not loaded. */
  readonly threadId?: string;
  /** Receives a click in an A2UI surface. Without it such a click does nothing. */
  readonly onAction?: CreateA2UiRendererOptions["onAction"];
}

export interface PrismChat {
  /** Stops a running answer and removes the chat from the page. */
  dispose(): void;
}

const MAX_ERROR_CHARS = 300;

/** How one request ended: `refused` means the server did not start a run. */
type Settled = "done" | "refused" | "stale";

/** Shows a chat with the agent behind `endpoint` inside `element`, replacing what is there. */
export function mountPrismChat(element: HTMLElement, options: PrismChatOptions): PrismChat {
  const doc = element.ownerDocument;
  const threadId = options.threadId ?? `web-${randomId()}`;
  const view = createView(doc, element, options);
  let running: AbortController | undefined;
  let waiting = false;
  /** What the current run waits for. */
  let interrupts: readonly Interrupt[] = [];
  let disposed = false;

  const showApprovals = (asked: readonly Interrupt[]): void => {
    waiting = true;
    const card = view.place();
    card.appendChild(
      renderApprovals(doc, asked, (answers) => {
        waiting = false;
        void request({ messages: [], resume: answers }).then((settled) => {
          if (settled === "done" || disposed) return;
          card.replaceChildren();
          // The server still waits for the answer unless it no longer knows the request.
          if (settled === "refused") showApprovals(asked);
          composer.setState(waiting ? "waiting" : "idle");
        });
      }),
    );
  };

  const request = async (body: {
    readonly messages: readonly unknown[];
    readonly resume?: readonly ApprovalAnswer[];
  }): Promise<Settled> => {
    const controller = new AbortController();
    running = controller;
    composer.setState("busy");
    view.setStatus("Working…");
    interrupts = [];
    let status = "";
    let settled: Settled = "refused";
    try {
      const token = await Promise.race([aborted(controller.signal), options.getToken?.()]);
      const response = await fetch(options.endpoint, {
        method: "POST",
        // A redirect would carry the message to an address the page did not name.
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({ threadId, runId: randomId(), state: {}, tools: [], context: [], forwardedProps: {}, ...body }),
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) {
        if (response.status === 400 || response.status === 404) settled = "stale";
        status = await refusal(response);
      } else {
        settled = "done";
        status = await showRun(response.body);
      }
    } catch {
      // The error may quote the request, headers included, so its text is not shown.
      status = controller.signal.aborted ? "Stopped." : "The connection failed.";
    }
    if (disposed) return settled;
    view.endRun();
    running = undefined;
    // Only now: until the stream ends, the server refuses an answer because the thread is in use.
    if (interrupts.length > 0) {
      showApprovals(interrupts);
      status = "Waiting for your decision.";
    }
    view.setStatus(status);
    composer.setState(waiting ? "waiting" : "idle");
    return settled;
  };

  /** Shows one run and returns the closing status line. */
  const showRun = async (body: ReadableStream<Uint8Array>): Promise<string> => {
    let surfaces: RunSurfaces | undefined;
    let end: string | undefined;
    const show = (event: AGUIEvent): void => {
      switch (event.type) {
        case EventType.TEXT_MESSAGE_CONTENT:
          view.append(event.messageId, event.delta);
          break;
        case EventType.ACTIVITY_SNAPSHOT:
        case EventType.ACTIVITY_DELTA:
          surfaces ??= createRunSurfaces(doc, view.place, options.onAction);
          surfaces.push(event);
          break;
        case EventType.RUN_FINISHED:
          end = "";
          if (event.outcome?.type === "interrupt") interrupts = event.outcome.interrupts;
          break;
        case EventType.RUN_ERROR:
          end = `The agent stopped: ${event.message.slice(0, MAX_ERROR_CHARS)}`;
          break;
        case EventType.CUSTOM:
          // The provider is asked again from the start, so the text of the failed attempt goes.
          if (event.name === "prism.retry") view.discard((event.value as { discardMessageIds: string[] }).discardMessageIds);
          break;
        default:
      }
    };
    view.beginRun();
    for await (const events of readEvents(body)) {
      if (disposed) break;
      for (const event of events) show(event);
    }
    return end ?? "The answer was cut off.";
  };

  const composer = createComposer(doc, {
    send: (text) => {
      const shown = view.addUserMessage(text);
      void request({ messages: [{ id: randomId(), role: "user", content: text }] }).then((settled) => {
        if (settled === "done" || disposed) return;
        // The agent never got it: back into the box, or marked when the box holds a newer text.
        if (composer.restore(text)) shown.remove();
        else shown.appendChild(el(doc, "p", "note", {}, "Not sent"));
      });
    },
    stop: () => running?.abort(),
  });
  view.root.appendChild(composer.node);
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      running?.abort();
      view.dispose();
    },
  };
}

async function refusal(response: Response): Promise<string> {
  if (response.status === 401 || response.status === 403) return "You do not have access to this chat.";
  const body = (await response.json().catch(ignore("an error body that is no JSON has no message to show"))) as
    | { error?: { message?: unknown } }
    | undefined;
  const message = body?.error?.message;
  return typeof message === "string" ? message.slice(0, MAX_ERROR_CHARS) : `The request failed (${response.status}).`;
}

/** Rejects when `signal` aborts, so Stop also ends a `getToken` that never answers. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => signal.addEventListener("abort", reject, { once: true }));
}

/** `crypto.randomUUID` is missing on pages served without TLS. */
function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

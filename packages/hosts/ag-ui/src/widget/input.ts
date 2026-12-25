import { el } from "./dom.js";

/** `busy`: a run streams. `waiting`: the run waits for an approval, so a new message has nowhere to go. */
export type ComposerState = "idle" | "busy" | "waiting";

export interface Composer {
  readonly node: HTMLElement;
  setState(state: ComposerState): void;
  /** Puts an unsent message back; `false` when the box already holds other text. */
  restore(text: string): boolean;
}

export function createComposer(doc: Document, handlers: { readonly send: (text: string) => void; readonly stop: () => void }): Composer {
  let state: ComposerState = "idle";
  const box = el(doc, "textarea", "input", { rows: "2", "aria-label": "Message", placeholder: "Write a message" });
  const send = el(doc, "button", "send", { type: "button" }, "Send");
  const stop = el(doc, "button", "stop", { type: "button" }, "Stop");
  stop.hidden = true;
  const submit = (): void => {
    const text = box.value.trim();
    if (state !== "idle" || text.length === 0) return;
    box.value = "";
    handlers.send(text);
  };
  send.addEventListener("click", submit);
  stop.addEventListener("click", handlers.stop);
  box.addEventListener("keydown", (event) => {
    // Enter also confirms a word in an input method editor; that one is not a send.
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    submit();
  });
  const node = el(doc, "div", "composer");
  node.appendChild(box);
  node.appendChild(send);
  node.appendChild(stop);
  return {
    node,
    setState(next) {
      state = next;
      send.disabled = next !== "idle";
      send.hidden = next === "busy";
      stop.hidden = next !== "busy";
    },
    restore(text) {
      if (box.value.length > 0) return false;
      box.value = text;
      return true;
    },
  };
}

import { el } from "./dom.js";
import { parseMarkdown, type Run } from "./markdown.js";
import { STYLES } from "./styles.js";

export type PrismChatTheme = "auto" | "light" | "dark";

/** The least time between two repaints of streamed text. */
const PAINT_MS = 50;

interface Shown {
  readonly body: HTMLElement;
  /** Text not yet final: paragraphs before it are painted for good. */
  text: string;
  dirty: boolean;
  /** The nodes that show `text`. */
  open: Node[];
  /** The last run painted for good. */
  last?: Run;
}

export interface ChatView {
  readonly root: HTMLElement;
  addUserMessage(text: string): HTMLElement;
  /** Starts one run's messages: ids are only compared inside a run. */
  beginRun(): void;
  /** Adds text to the assistant message `id`, which is created on first use. Painted soon after. */
  append(id: string, delta: string): void;
  /** Takes messages of this run out again. */
  discard(ids: readonly string[]): void;
  /** Paints what is left; assistive technology reads the new messages now. */
  endRun(): void;
  /** Adds a node, or an empty block when none is given, at the end of the list. */
  place(node?: HTMLElement): HTMLElement;
  setStatus(text: string): void;
  dispose(): void;
}

export function createView(
  doc: Document,
  host: HTMLElement,
  options: { readonly title?: string; readonly theme?: PrismChatTheme },
): ChatView {
  const title = options.title;
  const root = el(doc, "section", "root", { "data-theme": options.theme ?? "auto", "aria-label": title ?? "Chat" });
  const list = el(doc, "div", "messages", { role: "log", "aria-live": "polite", tabindex: "0" });
  const status = el(doc, "p", "status", { role: "status" });
  if (title !== undefined) root.appendChild(el(doc, "header", "title", {}, title));
  root.appendChild(list);
  root.appendChild(status);
  host.replaceChildren(root);
  const removeStyles = adoptStyles(doc, host);
  let messages = new Map<string, Shown>();

  const place = (node: HTMLElement = el(doc, "div", "block")): HTMLElement => {
    // Follows new content only when the reader is already at the end.
    const follow = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    list.appendChild(node);
    if (follow) list.scrollTop = list.scrollHeight;
    return node;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pause = PAINT_MS;
  const paint = (): void => {
    clearTimeout(timer);
    timer = undefined;
    const started = performance.now();
    const follow = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    for (const shown of messages.values()) if (shown.dirty) paintMessage(doc, shown);
    if (follow) list.scrollTop = list.scrollHeight;
    // A long open block is slow to paint; the page keeps most of its time whatever the model writes.
    pause = Math.max(PAINT_MS, 4 * (performance.now() - started));
  };
  return {
    root,
    place,
    addUserMessage(text) {
      const message = place(el(doc, "div", "message", { "data-role": "user" }, text));
      list.scrollTop = list.scrollHeight;
      return message;
    },
    beginRun() {
      messages = new Map();
      list.setAttribute("aria-busy", "true");
    },
    append(id, delta) {
      let shown = messages.get(id);
      if (shown === undefined) {
        shown = { body: place(el(doc, "div", "message", { "data-role": "assistant" })), text: "", dirty: false, open: [] };
        messages.set(id, shown);
      }
      shown.text += delta;
      shown.dirty = true;
      timer ??= setTimeout(paint, pause);
    },
    discard(ids) {
      for (const id of ids) {
        messages.get(id)?.body.remove();
        messages.delete(id);
      }
    },
    endRun() {
      paint();
      list.setAttribute("aria-busy", "false");
    },
    setStatus(text) {
      status.textContent = text;
    },
    dispose() {
      clearTimeout(timer);
      root.remove();
      removeStyles();
    },
  };
}

/** Paints the new text of one message. What stands before a blank line outside a code fence is done and stays. */
function paintMessage(doc: Document, shown: Shown): void {
  for (const node of shown.open) (node as ChildNode).remove();
  const cut = shown.text.lastIndexOf("\n\n");
  if (cut > 0) {
    const runs = parseMarkdown(`${shown.text.slice(0, cut)}\n# x`, false);
    // Inside an open fence the added heading is code, and the block is not done.
    if (runs.at(-1)?.pre === undefined) {
      const done = parseMarkdown(shown.text.slice(0, cut), false);
      for (const node of renderRuns(doc, done, shown.last)) shown.body.appendChild(node);
      shown.last = done.at(-1) ?? shown.last;
      shown.text = shown.text.slice(cut);
    }
  }
  shown.open = renderRuns(doc, parseMarkdown(shown.text, false), shown.last);
  for (const node of shown.open) shown.body.appendChild(node);
  shown.dirty = false;
}

/** Parsed Markdown as DOM nodes; a stretch of quoted runs shares one `blockquote`. `before` is the run in front. */
function renderRuns(doc: Document, runs: readonly Run[], before?: Run): Node[] {
  const nodes: Node[] = [];
  let quote: HTMLElement | undefined;
  for (const [index, run] of runs.entries()) {
    const node = renderRun(doc, run, (runs[index - 1] ?? before)?.pre !== undefined, runs[index + 1]?.pre !== undefined);
    if (run.quote !== true) {
      quote = undefined;
      nodes.push(node);
      continue;
    }
    if (quote === undefined) {
      quote = el(doc, "blockquote");
      nodes.push(quote);
    }
    quote.appendChild(node);
  }
  return nodes;
}

function renderRun(doc: Document, run: Run, afterBlock: boolean, beforeBlock: boolean): Node {
  if (run.pre !== undefined) {
    const block = el(doc, "pre", "code");
    block.appendChild(el(doc, "code", undefined, {}, run.text));
    return block;
  }
  // A code block already starts and ends its own line.
  let text = run.text;
  if (afterBlock) text = text.replace(/^\n/, "");
  if (beforeBlock) text = text.replace(/\n$/, "");
  let node: Node = doc.createTextNode(text);
  const wrap = (outer: HTMLElement): void => {
    outer.appendChild(node);
    node = outer;
  };
  if (run.code === true) wrap(el(doc, "code"));
  if (run.italic === true) wrap(el(doc, "em"));
  if (run.bold === true) wrap(el(doc, "strong"));
  // The parser only makes web and mail links; this keeps it so for the page whatever the parser does.
  if (run.link !== undefined && /^(?:https?:\/\/|mailto:)/i.test(run.link)) {
    wrap(el(doc, "a", undefined, { href: run.link, target: "_blank", rel: "noopener noreferrer" }));
  }
  return node;
}

/** A constructed sheet: a strict `style-src` blocks `<style>` elements and `style` attributes, but not this. */
function adoptStyles(doc: Document, host: HTMLElement): () => void {
  const Sheet = doc.defaultView?.CSSStyleSheet;
  if (Sheet === undefined) return () => undefined;
  const sheet = new Sheet();
  sheet.replaceSync(STYLES);
  const root = host.getRootNode() as Partial<DocumentOrShadowRoot>;
  const target: DocumentOrShadowRoot = root.adoptedStyleSheets === undefined ? doc : (root as DocumentOrShadowRoot);
  target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet];
  return () => {
    target.adoptedStyleSheets = target.adoptedStyleSheets.filter((entry) => entry !== sheet);
  };
}

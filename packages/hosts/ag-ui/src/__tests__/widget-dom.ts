/** The renderer tests' in-memory DOM shim with the few extra members the chat widget uses. No browser, no jsdom. */
export class StubNode {
  textContent: string | null = null;
  children: StubNode[] = [];
  parent: StubNode | undefined;
  value = "";
  disabled = false;
  hidden = false;
  readonly attrs = new Map<string, string>();
  readonly listeners = new Map<string, (event: unknown) => void>();
  constructor(
    readonly tag: string,
    readonly ownerDocument: StubDocument,
  ) {}
  appendChild(child: StubNode): StubNode {
    child.remove();
    this.children.push(child);
    child.parent = this;
    return child;
  }
  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
  }
  replaceChildren(...children: StubNode[]): void {
    for (const child of this.children) child.parent = undefined;
    this.children = [];
    for (const child of children) this.appendChild(child);
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, listener);
  }
  getRootNode(): unknown {
    return this.ownerDocument;
  }
  get text(): string {
    if (this.tag === "#text") return this.textContent ?? "";
    return this.children.length === 0 ? (this.textContent ?? "") : this.children.map((child) => child.text).join("");
  }
  all(match: (node: StubNode) => boolean): StubNode[] {
    return this.children.flatMap((child) => [...(match(child) ? [child] : []), ...child.all(match)]);
  }
  byClass(name: string): StubNode[] {
    return this.all((node) => node.attrs.get("class") === `prism-chat-${name}`);
  }
  click(): void {
    this.listeners.get("click")?.({ type: "click" });
  }
}

export class StubDocument {
  adoptedStyleSheets: { css: string }[] = [];
  readonly created: StubNode[] = [];
  readonly defaultView = {
    CSSStyleSheet: class {
      css = "";
      replaceSync(css: string): void {
        this.css = css;
      }
    },
  };
  createElement(tag: string): StubNode {
    const node = new StubNode(tag, this);
    this.created.push(node);
    return node;
  }
  createTextNode(text: string): StubNode {
    const node = new StubNode("#text", this);
    node.textContent = text;
    return node;
  }
}

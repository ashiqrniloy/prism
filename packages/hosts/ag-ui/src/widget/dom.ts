/** One element with the widget's class. `text` is always a text node, so nothing the model writes becomes markup. */
export function el<Tag extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: Tag,
  name?: string,
  attributes: Readonly<Record<string, string>> = {},
  text?: string,
): HTMLElementTagNameMap[Tag] {
  const node = doc.createElement(tag);
  if (name !== undefined) node.setAttribute("class", `prism-chat-${name}`);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  if (text !== undefined) node.appendChild(doc.createTextNode(text));
  return node;
}

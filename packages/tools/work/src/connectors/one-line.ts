/**
 * Text from a model or a host service on one line: runs of control, invisible and white-space characters
 * become one space. With `maxChars` it is cut at that many characters, never inside one.
 */
export function oneLine(value: string, maxChars?: number): string {
  const line = value.replace(/[\p{C}\s]+/gu, " ").trim();
  return maxChars === undefined ? line : wellFormed(line.slice(0, maxChars));
}

/** `text` without lone surrogates: a cut can leave one, and a JSON column refuses it. */
export function wellFormed(text: string): string {
  return text.replace(/\p{Cs}/gu, "");
}

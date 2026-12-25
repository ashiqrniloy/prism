import { clipUtf8 } from "@arnilo/prism/util";

/**
 * The browser package's one marked UTF-8 cut (plan 264 Task 14; plan 267 Task 4 moved the cut onto
 * `clipUtf8`): `text` clipped to at most `maxBytes` UTF-8 bytes on a code-point boundary, with `marker`
 * appended when it was cut. The marker is not counted in `maxBytes`.
 */
export function clipWithMarker(text: string, maxBytes: number, marker = "…"): string {
  const clipped = clipUtf8(text, maxBytes);
  return clipped === text ? text : `${clipped}${marker}`;
}

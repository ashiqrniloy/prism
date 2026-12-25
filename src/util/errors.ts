/**
 * The message of a caught value: an `Error`'s `message` (even `""`); otherwise an object's string
 * `message` field; otherwise `String(value)`. Never throws: a value `String()` cannot convert (an
 * `Object.create(null)` object, a throwing `toString`) gives its `Object.prototype.toString` tag.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    try {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string") return message;
    } catch {
      // A throwing `message` getter falls through to the tag below.
    }
  }
  try {
    return String(error);
  } catch {
    return Object.prototype.toString.call(error);
  }
}

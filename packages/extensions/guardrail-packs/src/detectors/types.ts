/** A named content detector: a global, quantifier-bounded pattern plus an optional check on each match. */
export interface ContentDetector {
  readonly id: string;
  /** Global (`g`) pattern; every quantifier is bounded, or matches in linear time. Callers copy it before use (`lastIndex` is shared state). */
  readonly pattern: RegExp;
  /** Further check on the matched text (for example a checksum); a match it refuses is not a hit. */
  readonly accept?: (match: string) => boolean;
  /**
   * Entropy detectors only: the bits per character of an accepted match. The record carries the
   * detector's id and the highest value, never the match.
   */
  readonly entropy?: (match: string) => number | undefined;
  /**
   * The longest match, in characters of the normalized text. A streaming check holds text back until no
   * match can still be growing in it. Unset (a config `pattern`): the check uses `holdbackChars`.
   */
  readonly maxMatchChars?: number;
  /**
   * A match can be longer than `maxMatchChars` (an unlimited run of spaces). The streaming check holds
   * back `maxMatchChars` and checks the whole reply again when it ends, as it does for a config `pattern`.
   */
  readonly openEnded?: boolean;
  /**
   * The longest part of a match that ends in whitespace; 0 when a match holds none. With a small value,
   * prose is held back by about a word instead of by `maxMatchChars`. Defaults to `maxMatchChars`.
   */
  readonly maxSpacedPrefix?: number;
  /** How far before a match its lookbehinds read. Defaults to 1. */
  readonly maxLookbehind?: number;
}
